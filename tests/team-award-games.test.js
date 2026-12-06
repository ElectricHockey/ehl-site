const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Client } = require('pg');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('team award game counts are season-scoped and existing award displays are corrected', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE settings (key text, value text) ON COMMIT DROP;
      CREATE TEMP TABLE seasons (id integer PRIMARY KEY, name text, league_type text, sort_order integer, parent_season_id integer, is_playoff integer) ON COMMIT DROP;
      CREATE TEMP TABLE players (id integer, name text, team_id integer, is_rostered integer) ON COMMIT DROP;
      CREATE TEMP TABLE season_rosters (season_id integer, team_id integer, player_id integer) ON COMMIT DROP;
      CREATE TEMP TABLE games (id integer, season_id integer, playoff_series_id integer, status text) ON COMMIT DROP;
      CREATE TEMP TABLE game_player_stats (game_id integer, team_id integer, player_name text) ON COMMIT DROP;
      CREATE TEMP TABLE playoffs (id integer, season_id integer, playoff_season_id integer) ON COMMIT DROP;
      CREATE TEMP TABLE playoff_series (id integer, playoff_id integer) ON COMMIT DROP;
      CREATE TEMP TABLE award_defs (key text, name text, description text, image_url text, is_auto integer, sort_order integer) ON COMMIT DROP;
      CREATE TEMP TABLE season_award_teams (season_id integer, award_key text, team_id integer) ON COMMIT DROP;
      CREATE TEMP TABLE season_awards (id serial PRIMARY KEY, season_id integer, award_key text, player_name text, notes text, created_at timestamptz DEFAULT now(), UNIQUE (season_id, award_key, player_name)) ON COMMIT DROP;
      INSERT INTO seasons VALUES (1,'Season 1','sixes',1,NULL,0), (2,'Season 2','sixes',2,NULL,0),
        (3,'Season 1 Playoffs','sixes',3,1,1), (4,'Season 2 Playoffs','sixes',4,2,1),
        (5,'Unlinked Playoffs','sixes',5,NULL,1), (6,'Parent-only Playoffs','sixes',6,1,1);
      INSERT INTO players VALUES (1,'Player',10,1), (2,'Other',10,1);
      INSERT INTO season_rosters VALUES (1,10,1), (1,10,2);
      INSERT INTO settings VALUES ('award_champ_min_gp','4'), ('award_pres_min_gp','2');
      INSERT INTO playoffs VALUES (1,1,3), (2,2,4), (3,1,5);
      INSERT INTO playoff_series VALUES (1,1), (2,2), (3,3);
      INSERT INTO games VALUES
        (1,1,NULL,'complete'), (2,1,NULL,'complete'), (3,3,1,'complete'),
        (4,3,NULL,'complete'), (5,4,2,'complete'), (6,2,NULL,'complete'),
        (7,5,3,'complete'), (8,6,NULL,'complete'), (9,3,1,'scheduled'),
        (10,1,NULL,'complete'), (11,2,3,'complete');
      INSERT INTO game_player_stats VALUES
        (1,10,'Player'), (1,10,' player '), (2,10,'PLAYER'),
        (3,10,'Player'), (4,10,'Player'), (5,10,'Player'), (6,10,'Player'),
        (7,10,'Player'), (8,10,'Player'), (9,10,'Player'), (10,11,'Player'),
        (11,10,'Player'), (5,10,'Other');
      INSERT INTO award_defs VALUES
        ('champion','Champion','',NULL,1,1), ('presidents_trophy','Presidents','',NULL,1,2), ('vezina','Vezina','',NULL,0,3);
      INSERT INTO season_award_teams VALUES (1,'champion',10), (1,'presidents_trophy',10);
      INSERT INTO season_awards (season_id, award_key, player_name, notes) VALUES
        (1,'champion','Player','99 GP'), (1,'champion','Other','99 GP'),
        (1,'presidents_trophy','Player','99 GP'), (1,'vezina','Player','manual note');
    `);
    const db = { prepare(sql) {
      let n = 0;
      const query = sql.replace(/\?/g, () => `$${++n}`);
      return {
        async all(...args) { return (await client.query(query, args)).rows; },
        async get(...args) { return (await client.query(query, args)).rows[0]; },
        async run(...args) { return client.query(query, args); },
      };
    } };
    const handlers = {};
    const context = vm.createContext({ db, app: { get(path, fn) { handlers[path] = fn; } } });
    vm.runInContext(source.slice(source.indexOf('function teamAwardGameScope('), source.indexOf('// POST /api/admin/awards/season/:seasonId/team')), context);
    vm.runInContext(source.slice(source.indexOf('// GET /api/awards/season/:seasonId – get all award winners'), source.indexOf('// POST /api/admin/awards/season/:seasonId –')), context);
    const get = async (path, params) => {
      const res = { json(data) { this.body = data; } };
      await handlers[path]({ params }, res);
      return res.body;
    };
    const awards = await get('/api/players/awards/:name', { name: 'Player' });
    assert.equal(awards.find(a => a.award_key === 'champion').notes, '7 GP');
    assert.equal(awards.find(a => a.award_key === 'presidents_trophy').notes, '2 GP');
    assert.equal(awards.find(a => a.award_key === 'vezina').notes, 'manual note');
    const season = await get('/api/awards/season/:seasonId', { seasonId: 1 });
    assert.equal(season.find(a => a.award_key === 'champion' && a.player_name === 'Other').notes, '0 GP');
    assert.ok(season[0].id);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM season_awards')).rows[0].n, 4);
    assert.deepEqual(Array.from(await context.syncTeamAwardPlayers(1, 'champion', 10)), ['Player']);
    const saved = await client.query("SELECT player_name, notes FROM season_awards WHERE award_key = 'champion'");
    assert.deepEqual(saved.rows, [{ player_name: 'Player', notes: '7 GP' }]);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
