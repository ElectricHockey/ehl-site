// ═══════════════════════════════════════════════════════════════════════════
// db.js — PostgreSQL adapter for Supabase
//
// Provides a thin wrapper around `pg.Pool` that mimics the calling
// conventions of the original better-sqlite3 usage so that server.js
// changes are minimal.
//
// Key points:
//   • `db.prepare(sql)` returns a PreparedStatement with async get/all/run
//   • SQL `?` placeholders are auto-converted to PostgreSQL $1, $2, …
//   • Named params `@name` are auto-converted to $N
//   • `run()` auto-appends `RETURNING *` to INSERT statements
//   • `db.transaction(fn)` runs fn(txDb) inside BEGIN…COMMIT
// ═══════════════════════════════════════════════════════════════════════════

const { Pool, types } = require('pg');

// PostgreSQL returns BIGINT and NUMERIC as strings by default.
// Register type parsers so they come back as native JS numbers, avoiding
// string-concatenation bugs in += operations and .toFixed() errors.
types.setTypeParser(20, val => parseInt(val, 10));    // BIGINT  (OID 20)
types.setTypeParser(1700, val => parseFloat(val));     // NUMERIC (OID 1700)

// Accept either the app's own DATABASE_URL or the Vercel/Supabase integration
// names (POSTGRES_URL, POSTGRES_URL_NON_POOLING) so no manual env var setup is
// needed after linking the Supabase project in Vercel.
const DATABASE_URL = process.env.DATABASE_URL
  || process.env.POSTGRES_URL
  || process.env.POSTGRES_URL_NON_POOLING
  || '';

// Detect serverless environment to tune pool settings.
const IS_SERVERLESS = !!process.env.VERCEL || !!process.env.AWS_LAMBDA_FUNCTION_NAME;

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Supabase requires SSL; rejectUnauthorized must be false for their pooler
  // certificates. For self-hosted PostgreSQL over localhost, SSL is disabled.
  ssl: DATABASE_URL && !DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false,
  // Serverless functions need a small, short-lived pool to avoid connection leaks.
  ...(IS_SERVERLESS ? { max: 3, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 } : {}),
});

// Bump this whenever initSchema or seed data changes. The marker prevents every
// serverless cold start from replaying dozens of already-applied DDL statements.
const SCHEMA_VERSION = '2026-12-06.6';
// Use a different key from the legacy session lock, which can remain held by
// a pooled backend after its client disconnects.
const SCHEMA_LOCK_ID = 4540493;

// Critical: handle idle connection errors so they don't crash the process.
// Without this, Vercel functions get FUNCTION_INVOCATION_FAILED on stale connections.
pool.on('error', (err) => {
  console.error('[db] Unexpected pool error:', err.message);
});

// ── Placeholder conversion ─────────────────────────────────────────────────

/** Convert SQLite `?` placeholders to PostgreSQL $1, $2, … */
function convertPositional(sql) {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

/** Convert SQLite named params (@name) to $N; returns { sql, values }. */
function convertNamed(sql, obj) {
  const values = [];
  let idx = 0;
  const converted = sql.replace(/@(\w+)/g, (_, name) => {
    idx++;
    values.push(obj[name]);
    return `$${idx}`;
  });
  return { sql: converted, values };
}

/**
 * Normalise arguments to (pgSql, values[]) regardless of whether the
 * caller passed positional args or a single named-params object.
 */
function normalise(sql, args) {
  if (args.length === 1 && args[0] !== null && typeof args[0] === 'object' && !Array.isArray(args[0]) && /@\w+/.test(sql)) {
    return convertNamed(sql, args[0]);
  }
  return { sql: convertPositional(sql), values: args };
}

// ── PreparedStatement (mimics better-sqlite3 prepared statement) ─────────

function createPrepared(executor, rawSql) {
  return {
    /** Return first row or undefined */
    async get(...args) {
      const { sql, values } = normalise(rawSql, args);
      const result = await executor(sql, values);
      return result.rows[0] || undefined;
    },
    /** Return all rows as an array */
    async all(...args) {
      const { sql, values } = normalise(rawSql, args);
      const result = await executor(sql, values);
      return result.rows;
    },
    /** Execute a mutation; returns { changes, lastInsertRowid } */
    async run(...args) {
      const { sql, values } = normalise(rawSql, args);
      let finalSql = sql;
      // Auto-append RETURNING * to bare INSERTs so we can read lastInsertRowid
      if (/^\s*INSERT/i.test(finalSql) && !/RETURNING/i.test(finalSql)) {
        finalSql += ' RETURNING *';
      }
      const result = await executor(finalSql, values);
      return {
        changes: result.rowCount,
        lastInsertRowid: result.rows && result.rows[0] ? result.rows[0].id : null,
      };
    },
  };
}

// ── Public API ─────────────────────────────────────────────────────────────

const db = {
  /** Returns a PreparedStatement-like object with async get/all/run. */
  prepare(sql) {
    return createPrepared((s, v) => pool.query(s, v), sql);
  },

  /** Execute raw SQL (DDL, multi-statement). */
  async exec(sql) {
    await pool.query(sql);
  },

  /**
   * Run `fn(txDb)` inside a database transaction.
   * txDb has the same `.prepare()` interface but uses the transaction client.
   */
  async transaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const txDb = {
        prepare(sql) {
          return createPrepared((s, v) => client.query(s, v), sql);
        },
      };
      await fn(txDb);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  },
};

// ── Seed teams ──────────────────────────────────────────────────────────────

const SEED_TEAMS = [];

/** Run seed upserts — called once at startup from server.js. */
async function seedTeams() {
  for (const t of SEED_TEAMS) {
    // DO NOTHING (not DO UPDATE) so that admin-deleted teams remain deleted across restarts.
    await pool.query(
      `INSERT INTO teams (name, conference, division, league_type, ea_club_id, color1, color2)
       VALUES ($1, '', '', $2, $3, $4, $5)
       ON CONFLICT (name) DO NOTHING`,
      [t.name, t.league_type || '', t.ea_club_id || null, t.color1 || '', t.color2 || '']
    );
  }
  console.log(`[db] Upserted ${SEED_TEAMS.length} seeded team(s).`);
}

/**
 * Create all tables / indexes if they don't already exist.
 * Inlined so it works on Vercel serverless (no filesystem dependency).
 * The canonical copy lives in supabase/schema.sql for reference.
 *
 * Each statement is executed individually so that:
 *   1. A failure in one statement doesn't roll back the rest (critical on
 *      Supabase's Supavisor pooler which runs multi-statement strings
 *      inside a single implicit transaction).
 *   2. The citext extension can fail gracefully without blocking tables.
 */
async function initSchema() {
  // ── 1. Enable citext (case-insensitive text) if possible ─────────────
  //    On Supabase this may already be enabled (via Dashboard) in the
  //    `extensions` schema, or the role may lack CREATE privileges.
  let hasCitext = false;

  // Try the most common creation variants
  for (const sql of [
    'CREATE EXTENSION IF NOT EXISTS citext',
    'CREATE EXTENSION IF NOT EXISTS citext SCHEMA public',
    'CREATE EXTENSION IF NOT EXISTS citext SCHEMA extensions',
  ]) {
    try { await pool.query(sql); hasCitext = true; break; } catch (_) { /* try next */ }
  }

  // Extension may already exist (enabled via Supabase Dashboard)
  if (!hasCitext) {
    try {
      await pool.query("SELECT 'x'::citext");
      hasCitext = true;
    } catch (_) {
      // Try with extensions schema in search_path (session-level so it
      // persists for subsequent queries on this connection from the pool).
      try {
        await pool.query("SET search_path TO public, extensions");
        await pool.query("SELECT 'x'::citext");
        hasCitext = true;
      } catch (_2) { /* truly unavailable */ }
    }
  }

  const usernameType = hasCitext ? 'CITEXT' : 'TEXT';
  if (!hasCitext) {
    console.warn('[db] citext extension unavailable — usernames will be case-sensitive.');
  }

  // ── 2. Create tables (one statement at a time) ───────────────────────
  const tables = [
    `CREATE TABLE IF NOT EXISTS seasons (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      is_active   INTEGER DEFAULT 0,
      league_type TEXT DEFAULT '',
      is_playoff  INTEGER DEFAULT 0,
      sort_order  INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS teams (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE,
      conference  TEXT NOT NULL DEFAULT '',
      division    TEXT NOT NULL DEFAULT '',
      ea_club_id  INTEGER,
      logo_url    TEXT,
      color1      TEXT DEFAULT '',
      color2      TEXT DEFAULT '',
      league_type TEXT DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      username      ${usernameType} NOT NULL UNIQUE,
      platform      TEXT NOT NULL DEFAULT 'xbox',
      password_hash TEXT,
      email         TEXT,
      position      TEXT,
      ip_hash       TEXT,
      discord       TEXT,
      discord_id    TEXT,
      role          TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS signing_offers (
      id          SERIAL PRIMARY KEY,
      team_id     INTEGER NOT NULL REFERENCES teams(id),
      user_id     INTEGER NOT NULL REFERENCES users(id),
      offered_by  INTEGER NOT NULL REFERENCES users(id),
      status      TEXT NOT NULL DEFAULT 'pending',
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS team_staff (
      id      SERIAL PRIMARY KEY,
      team_id INTEGER NOT NULL REFERENCES teams(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      role    TEXT NOT NULL DEFAULT 'owner',
      UNIQUE(team_id, user_id)
    )`,
    `CREATE TABLE IF NOT EXISTS players (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      team_id     INTEGER REFERENCES teams(id),
      position    TEXT,
      number      INTEGER,
      user_id     INTEGER,
      is_rostered INTEGER DEFAULT 1,
      discord     TEXT,
      discord_id  TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS pending_staff_roles (
      player_id INTEGER PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('game_admin', 'moderator'))
    )`,
    `CREATE TABLE IF NOT EXISTS games (
      id                SERIAL PRIMARY KEY,
      home_team_id      INTEGER NOT NULL REFERENCES teams(id),
      away_team_id      INTEGER NOT NULL REFERENCES teams(id),
      home_score        INTEGER NOT NULL DEFAULT 0,
      away_score        INTEGER NOT NULL DEFAULT 0,
      date              TEXT NOT NULL,
      ea_match_id       TEXT,
      status            TEXT DEFAULT 'scheduled',
      season_id         INTEGER,
      is_overtime       INTEGER DEFAULT 0,
      playoff_series_id INTEGER,
      series_game_number INTEGER DEFAULT NULL,
      is_forfeit        INTEGER DEFAULT 0,
      forfeit_winner    TEXT DEFAULT NULL,
      home_shots        INTEGER DEFAULT NULL,
      away_shots        INTEGER DEFAULT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS playoffs (
      id                  SERIAL PRIMARY KEY,
      season_id           INTEGER NOT NULL UNIQUE REFERENCES seasons(id) ON DELETE CASCADE,
      teams_qualify       INTEGER NOT NULL DEFAULT 8,
      min_games_played    INTEGER NOT NULL DEFAULT 0,
      series_length       INTEGER NOT NULL DEFAULT 7,
      playoff_season_id   INTEGER,
      created_at          TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS playoff_teams (
      id          SERIAL PRIMARY KEY,
      playoff_id  INTEGER NOT NULL REFERENCES playoffs(id) ON DELETE CASCADE,
      team_id     INTEGER NOT NULL REFERENCES teams(id),
      seed        INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS playoff_series (
      id              SERIAL PRIMARY KEY,
      playoff_id      INTEGER NOT NULL REFERENCES playoffs(id) ON DELETE CASCADE,
      round_number    INTEGER NOT NULL,
      series_number   INTEGER NOT NULL,
      high_seed_id    INTEGER REFERENCES teams(id),
      low_seed_id     INTEGER REFERENCES teams(id),
      high_seed_num   INTEGER,
      low_seed_num    INTEGER,
      high_seed_wins  INTEGER NOT NULL DEFAULT 0,
      low_seed_wins   INTEGER NOT NULL DEFAULT 0,
      winner_id       INTEGER REFERENCES teams(id)
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE TABLE IF NOT EXISTS game_player_stats (
      id                    SERIAL PRIMARY KEY,
      game_id               INTEGER NOT NULL REFERENCES games(id),
      team_id               INTEGER NOT NULL REFERENCES teams(id),
      player_name           TEXT NOT NULL,
      position              TEXT,
      overall_rating        INTEGER DEFAULT 0,
      offensive_rating      INTEGER DEFAULT 0,
      defensive_rating      INTEGER DEFAULT 0,
      team_play_rating      INTEGER DEFAULT 0,
      goals                 INTEGER DEFAULT 0,
      assists               INTEGER DEFAULT 0,
      shots                 INTEGER DEFAULT 0,
      shot_attempts         INTEGER DEFAULT 0,
      hits                  INTEGER DEFAULT 0,
      plus_minus            INTEGER DEFAULT 0,
      pim                   INTEGER DEFAULT 0,
      blocked_shots         INTEGER DEFAULT 0,
      takeaways             INTEGER DEFAULT 0,
      giveaways             INTEGER DEFAULT 0,
      possession_secs       INTEGER DEFAULT 0,
      pass_attempts         INTEGER DEFAULT 0,
      pass_completions      INTEGER DEFAULT 0,
      pass_pct              REAL,
      faceoff_wins          INTEGER DEFAULT 0,
      faceoff_losses        INTEGER DEFAULT 0,
      pp_goals              INTEGER DEFAULT 0,
      sh_goals              INTEGER DEFAULT 0,
      gwg                   INTEGER DEFAULT 0,
      penalties_drawn       INTEGER DEFAULT 0,
      deflections           INTEGER DEFAULT 0,
      interceptions         INTEGER DEFAULT 0,
      hat_tricks            INTEGER DEFAULT 0,
      toi                   INTEGER DEFAULT 0,
      saves                 INTEGER DEFAULT 0,
      save_pct              REAL,
      goals_against         INTEGER DEFAULT 0,
      shots_against         INTEGER DEFAULT 0,
      goalie_wins           INTEGER DEFAULT 0,
      goalie_losses         INTEGER DEFAULT 0,
      goalie_otw            INTEGER DEFAULT 0,
      goalie_otl            INTEGER DEFAULT 0,
      shutouts              INTEGER DEFAULT 0,
      penalty_shot_attempts INTEGER DEFAULT 0,
      penalty_shot_ga       INTEGER DEFAULT 0,
      breakaway_shots       INTEGER DEFAULT 0,
      breakaway_saves       INTEGER DEFAULT 0,
      saucer_passes         INTEGER DEFAULT 0,
      pk_clears             INTEGER DEFAULT 0,
      desperation_saves     INTEGER DEFAULT 0,
      poke_check_saves      INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS season_player_stats (
      id              SERIAL PRIMARY KEY,
      season_id       INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      team_id         INTEGER REFERENCES teams(id),
      player_name     TEXT NOT NULL,
      position        TEXT DEFAULT '',
      games_played    INTEGER DEFAULT 0,
      goals           INTEGER DEFAULT 0,
      assists         INTEGER DEFAULT 0,
      plus_minus      INTEGER DEFAULT 0,
      pim             INTEGER DEFAULT 0,
      shots           INTEGER DEFAULT 0,
      pp_goals        INTEGER DEFAULT 0,
      sh_goals        INTEGER DEFAULT 0,
      gwg             INTEGER DEFAULT 0,
      saves           INTEGER DEFAULT 0,
      save_pct        REAL,
      goals_against   INTEGER DEFAULT 0,
      goalie_wins     INTEGER DEFAULT 0,
      goalie_losses   INTEGER DEFAULT 0,
      shutouts        INTEGER DEFAULT 0,
      gaa             REAL,
      source          TEXT DEFAULT 'import'
    )`,
    `CREATE TABLE IF NOT EXISTS transactions (
      id          SERIAL PRIMARY KEY,
      type        TEXT NOT NULL,
      player_name TEXT NOT NULL,
      team_id     INTEGER REFERENCES teams(id) ON DELETE SET NULL,
      team_name   TEXT NOT NULL,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS name_change_requests (
      id           SERIAL PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      old_name     TEXT NOT NULL,
      new_name     TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending',
      created_at   TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE TABLE IF NOT EXISTS season_team_conf (
      id        SERIAL PRIMARY KEY,
      season_id INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      team_id   INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      conference TEXT NOT NULL DEFAULT '',
      division   TEXT NOT NULL DEFAULT '',
      UNIQUE(season_id, team_id)
    )`,
    `CREATE TABLE IF NOT EXISTS season_cutoffs (
      id         SERIAL PRIMARY KEY,
      season_id  INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      scope      TEXT NOT NULL DEFAULT 'league',
      scope_name TEXT NOT NULL DEFAULT '',
      cutoff     INTEGER NOT NULL DEFAULT 0,
      UNIQUE(season_id, scope, scope_name)
    )`,
    `CREATE TABLE IF NOT EXISTS season_rosters (
      id        SERIAL PRIMARY KEY,
      season_id INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
      team_id   INTEGER REFERENCES teams(id) ON DELETE SET NULL,
      UNIQUE(season_id, player_id)
    )`,
    `CREATE TABLE IF NOT EXISTS award_defs (
      key         TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      image_url   TEXT,
      is_auto     INTEGER DEFAULT 0,
      sort_order  INTEGER DEFAULT 0
    )`,
    `CREATE TABLE IF NOT EXISTS season_awards (
      id          SERIAL PRIMARY KEY,
      season_id   INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      award_key   TEXT NOT NULL,
      player_name TEXT NOT NULL,
      notes       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(season_id, award_key, player_name)
    )`,
    `CREATE TABLE IF NOT EXISTS season_award_teams (
      season_id   INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      award_key   TEXT NOT NULL,
      team_id     INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      notes       TEXT,
      PRIMARY KEY (season_id, award_key)
    )`,
    `CREATE TABLE IF NOT EXISTS award_ballots (
      season_id   INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      award_key   TEXT NOT NULL,
      is_open     INTEGER NOT NULL DEFAULT 1,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (season_id, award_key)
    )`,
    `CREATE TABLE IF NOT EXISTS award_vote_defaults (
      season_id INTEGER PRIMARY KEY REFERENCES seasons(id) ON DELETE CASCADE,
      min_gp INTEGER NOT NULL DEFAULT 0,
      closes_at TIMESTAMPTZ
    )`,
    `CREATE TABLE IF NOT EXISTS award_votes (
      id             SERIAL PRIMARY KEY,
      season_id      INTEGER NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
      award_key      TEXT NOT NULL,
      voter_user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      voter_team_id  INTEGER,
      player_name    TEXT NOT NULL,
      candidate_type TEXT,
      created_at     TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(season_id, award_key, voter_user_id)
    )`,
  ];

  for (const sql of tables) {
    try {
      await pool.query(sql);
    } catch (err) {
      // Log which table failed and re-throw
      const match = sql.match(/CREATE TABLE IF NOT EXISTS (\w+)/i);
      const name = match ? match[1] : '(unknown)';
      console.error(`[db] Failed to create table "${name}":`, err.message);
      throw err;
    }
  }

  // ── 3. Create indexes ────────────────────────────────────────────────
  const indexes = [
    'CREATE INDEX IF NOT EXISTS idx_games_season        ON games(season_id)',
    'CREATE INDEX IF NOT EXISTS idx_games_status         ON games(status)',
    'CREATE INDEX IF NOT EXISTS idx_games_season_status  ON games(season_id, status, date DESC)',
    "CREATE INDEX IF NOT EXISTS idx_games_complete_date  ON games(date DESC) WHERE status IN ('complete','forfeit')",
    'CREATE INDEX IF NOT EXISTS idx_games_home           ON games(home_team_id)',
    'CREATE INDEX IF NOT EXISTS idx_games_away           ON games(away_team_id)',
    'CREATE INDEX IF NOT EXISTS idx_games_playoff_series ON games(playoff_series_id)',
    'CREATE INDEX IF NOT EXISTS idx_gps_game             ON game_player_stats(game_id)',
    'CREATE INDEX IF NOT EXISTS idx_gps_team             ON game_player_stats(team_id)',
    'CREATE INDEX IF NOT EXISTS idx_gps_player           ON game_player_stats(player_name)',
    'CREATE INDEX IF NOT EXISTS idx_gps_team_position    ON game_player_stats(team_id, position, game_id)',
    'CREATE INDEX IF NOT EXISTS idx_gps_player_position  ON game_player_stats(player_name, position, game_id)',
    'CREATE INDEX IF NOT EXISTS idx_players_team          ON players(team_id)',
    'CREATE INDEX IF NOT EXISTS idx_players_user          ON players(user_id)',
    'CREATE INDEX IF NOT EXISTS idx_players_active_name   ON players(name, team_id) WHERE is_rostered = 1',
    'CREATE INDEX IF NOT EXISTS idx_sps_season            ON season_player_stats(season_id)',
    'CREATE INDEX IF NOT EXISTS idx_sps_player            ON season_player_stats(player_name)',
    'CREATE INDEX IF NOT EXISTS idx_sps_player_season     ON season_player_stats(player_name, season_id)',
    'CREATE INDEX IF NOT EXISTS idx_seasons_league_order  ON seasons(league_type, sort_order, id)',
    'CREATE INDEX IF NOT EXISTS idx_transactions_created ON transactions(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_season_awards_season  ON season_awards(season_id)',
    'CREATE INDEX IF NOT EXISTS idx_season_awards_player  ON season_awards(player_name)',
    'CREATE INDEX IF NOT EXISTS idx_season_award_teams_season ON season_award_teams(season_id)',
  ];

  for (const sql of indexes) {
    try { await pool.query(sql); } catch (err) {
      console.warn('[db] Index warning:', err.message);
    }
  }

  // ── 4. Migrations ───────────────────────────────────────────────────
  await pool.query('ALTER TABLE games ADD COLUMN IF NOT EXISTS forfeit_winner TEXT DEFAULT NULL');
  await pool.query('ALTER TABLE games ADD COLUMN IF NOT EXISTS series_game_number INTEGER DEFAULT NULL');
  await pool.query('ALTER TABLE award_ballots ADD COLUMN IF NOT EXISTS min_gp INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE award_ballots ADD COLUMN IF NOT EXISTS closes_at TIMESTAMPTZ DEFAULT NULL');
  await pool.query('ALTER TABLE award_votes ADD COLUMN IF NOT EXISTS candidate_type TEXT');
  await pool.query(`DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
                     AND table_name = 'award_ballots' AND column_name = 'min_gp_override') THEN
        ALTER TABLE award_ballots ADD COLUMN min_gp_override INTEGER;
        ALTER TABLE award_ballots ADD COLUMN closes_at_override TIMESTAMPTZ;
        UPDATE award_ballots SET min_gp_override = NULLIF(min_gp, 0), closes_at_override = closes_at;
      END IF;
    END $$`);
  // "Jim Gregory Award" is the existing jack_adams award; drop the duplicate.
  await pool.query("DELETE FROM award_votes WHERE award_key = 'jim_gregory'");
  await pool.query("DELETE FROM award_ballots WHERE award_key = 'jim_gregory'");
  await pool.query("DELETE FROM season_awards WHERE award_key = 'jim_gregory'");
  await pool.query("DELETE FROM award_defs WHERE key = 'jim_gregory'");
  await pool.query("UPDATE award_defs SET name = 'Jim Gregory Award', description = CASE WHEN description = 'Best Coach' THEN 'GM of the Year' ELSE description END WHERE key = 'jack_adams' AND name = 'Jack Adams Award'");
  // Make password_hash nullable (Discord-only auth, no password needed)
  try {
    await pool.query('ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL');
  } catch (err) {
    // Ignore if already nullable or column doesn't exist
    if (err.message && !err.message.includes('does not exist')) {
      console.warn('[db] Migration warning (password_hash nullable):', err.message);
    }
  }

  // Add sort_order column to seasons (for reordering)
  try {
    await pool.query('ALTER TABLE seasons ADD COLUMN sort_order INTEGER DEFAULT 0');
  } catch (err) {
    // Ignore if column already exists
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (seasons sort_order):', err.message);
    }
  }

  // Add game_time column to games (UTC time string HH:MM)
  try {
    await pool.query("ALTER TABLE games ADD COLUMN game_time TEXT DEFAULT NULL");
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (games game_time):', err.message);
    }
  }

  // Add secondary_position to users
  try {
    await pool.query("ALTER TABLE users ADD COLUMN secondary_position TEXT DEFAULT NULL");
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (users secondary_position):', err.message);
    }
  }

  // Add secondary_position to players
  try {
    await pool.query("ALTER TABLE players ADD COLUMN secondary_position TEXT DEFAULT NULL");
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (players secondary_position):', err.message);
    }
  }

  // Add abbreviation to teams
  try {
    await pool.query("ALTER TABLE teams ADD COLUMN abbreviation TEXT DEFAULT ''");
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (teams abbreviation):', err.message);
    }
  }

  // Add saucer_passes to game_player_stats
  try {
    await pool.query('ALTER TABLE game_player_stats ADD COLUMN saucer_passes INTEGER DEFAULT 0');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (game_player_stats saucer_passes):', err.message);
    }
  }

  // Add pk_clears to game_player_stats
  try {
    await pool.query('ALTER TABLE game_player_stats ADD COLUMN pk_clears INTEGER DEFAULT 0');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (game_player_stats pk_clears):', err.message);
    }
  }

  // Add desperation_saves to game_player_stats
  try {
    await pool.query('ALTER TABLE game_player_stats ADD COLUMN desperation_saves INTEGER DEFAULT 0');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (game_player_stats desperation_saves):', err.message);
    }
  }

  // Add poke_check_saves to game_player_stats
  try {
    await pool.query('ALTER TABLE game_player_stats ADD COLUMN poke_check_saves INTEGER DEFAULT 0');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (game_player_stats poke_check_saves):', err.message);
    }
  }

  // Add is_disabled to seasons (admin can hide a season from public)
  try {
    await pool.query('ALTER TABLE seasons ADD COLUMN is_disabled INTEGER DEFAULT 0');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (seasons is_disabled):', err.message);
    }
  }

  // Add playoff_cutoff to seasons (manual league-wide playoff line without a bracket)
  try {
    await pool.query('ALTER TABLE seasons ADD COLUMN playoff_cutoff INTEGER DEFAULT NULL');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (seasons playoff_cutoff):', err.message);
    }
  }

  // Add seeding_format to playoffs ('standard' | 'nhl_wildcard' | 'conference')
  try {
    await pool.query("ALTER TABLE playoffs ADD COLUMN seeding_format TEXT DEFAULT 'standard'");
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (playoffs seeding_format):', err.message);
    }
  }

  // Weekday/time slots (JSON, Eastern) used to schedule each playoff series
  try {
    await pool.query('ALTER TABLE playoffs ADD COLUMN series_schedule TEXT DEFAULT NULL');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (playoffs series_schedule):', err.message);
    }
  }

  // Add home_shots / away_shots to games (EA team-level shot totals)
  try {
    await pool.query('ALTER TABLE games ADD COLUMN home_shots INTEGER DEFAULT NULL');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (games home_shots):', err.message);
    }
  }
  try {
    await pool.query('ALTER TABLE games ADD COLUMN away_shots INTEGER DEFAULT NULL');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (games away_shots):', err.message);
    }
  }

  // Add role to season_rosters (per-season team Owner / GM designation)
  try {
    await pool.query('ALTER TABLE season_rosters ADD COLUMN role TEXT DEFAULT NULL');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (season_rosters role):', err.message);
    }
  }

  // Add parent_season_id to seasons (for linked playoff seasons)
  try {
    await pool.query('ALTER TABLE seasons ADD COLUMN parent_season_id INTEGER REFERENCES seasons(id) ON DELETE SET NULL');
  } catch (err) {
    if (!err.message || !err.message.includes('already exists')) {
      console.warn('[db] Migration warning (seasons parent_season_id):', err.message);
    }
  }

  // Seed default NHL award definitions (INSERT OR IGNORE so admin edits are preserved)
  const DEFAULT_AWARDS = [
    { key: 'hart',            name: 'Hart Trophy',                   description: 'Most Valuable Player',                                 is_auto: 0, sort_order: 1 },
    { key: 'ted_lindsay',     name: 'Ted Lindsay Award',             description: 'Most Outstanding Player',                              is_auto: 0, sort_order: 2 },
    { key: 'art_ross',        name: 'Art Ross Trophy',               description: 'Regular Season Points Leader',                         is_auto: 1, sort_order: 3 },
    { key: 'rocket_richard',  name: 'Maurice Richard Trophy',        description: 'Regular Season Goals Leader',                          is_auto: 1, sort_order: 4 },
    { key: 'vezina',          name: 'Vezina Trophy',                 description: 'Best Goaltender',                                      is_auto: 0, sort_order: 5 },
    { key: 'calder',          name: 'Calder Memorial Trophy',        description: 'Best Rookie',                                          is_auto: 0, sort_order: 6 },
    { key: 'norris',          name: 'James Norris Trophy',           description: 'Best Defenseman',                                      is_auto: 0, sort_order: 7 },
    { key: 'selke',           name: 'Frank J. Selke Trophy',         description: 'Best Defensive Forward',                               is_auto: 0, sort_order: 8 },
    { key: 'lady_byng',       name: 'Lady Byng Memorial Trophy',     description: 'Most Gentlemanly Player',                              is_auto: 0, sort_order: 9 },
    { key: 'conn_smythe',     name: 'Conn Smythe Trophy',            description: 'Playoff MVP',                                          is_auto: 0, sort_order: 10 },
    { key: 'jennings',        name: 'William M. Jennings Trophy',    description: 'Goaltender(s) on team allowing fewest goals',          is_auto: 1, sort_order: 11 },
    { key: 'jack_adams',      name: 'Jim Gregory Award',             description: 'GM of the Year',                                       is_auto: 0, sort_order: 12 },
    { key: 'champion',        name: 'Champion',                      description: 'Playoff Champion',                                     is_auto: 1, sort_order: 13 },
    { key: 'presidents_trophy', name: "President's Trophy",          description: 'Best Regular Season Record',                           is_auto: 1, sort_order: 14 },
  ];
  for (const a of DEFAULT_AWARDS) {
    try {
      await pool.query(
        `INSERT INTO award_defs (key, name, description, is_auto, sort_order)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (key) DO NOTHING`,
        [a.key, a.name, a.description, a.is_auto, a.sort_order]
      );
    } catch (err) {
      console.warn(`[db] Migration warning (award_defs seed ${a.key}):`, err.message);
    }
  }

  // Remove Bill Masterton award (no longer used)
  try {
    await pool.query(`DELETE FROM award_defs WHERE key = 'masterton'`);
  } catch (err) {
    console.warn('[db] Migration warning (delete masterton):', err.message);
  }

  console.log('[db] Schema initialised.');
}

async function readSchemaVersion(executor = pool) {
  try {
    const result = await executor.query("SELECT value FROM settings WHERE key = '_schema_version'");
    return result.rows[0] ? result.rows[0].value : null;
  } catch (err) {
    if (err && err.code === '42P01') return null;
    throw err;
  }
}

/**
 * Apply schema work once per schema version, even when several serverless
 * instances start together. Warm and subsequent cold starts perform one query.
 */
async function ensureSchema() {
  if (await readSchemaVersion() === SCHEMA_VERSION) return false;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '15s'");
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK_ID]);
    if (await readSchemaVersion(client) === SCHEMA_VERSION) {
      await client.query('COMMIT');
      return false;
    }

    await initSchema();
    await seedTeams();
    await client.query(
      `INSERT INTO settings (key, value) VALUES ('_schema_version', $1)
       ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`,
      [SCHEMA_VERSION]
    );
    await client.query('COMMIT');
    console.log(`[db] Schema version ${SCHEMA_VERSION} applied.`);
    return true;
  } catch (err) {
    try { await client.query('ROLLBACK'); }
    catch (rollbackErr) { console.error('[db] Schema lock rollback failed:', rollbackErr.message); }
    throw err;
  } finally {
    client.release();
  }
}

db.initSchema = initSchema;
db.seedTeams = seedTeams;
db.ensureSchema = ensureSchema;
db.pool = pool;

module.exports = db;
