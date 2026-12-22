'use strict';
const { rookieEligibility } = require('./rookie-eligibility');
// Voting for the judged awards. Admins open a ballot per season and award
// (optionally with a minimum-games rule and an auto-close time); team owners
// and GMs, game admins, and moderators vote from the Manager panel.

const SKATER = new Set(['C', 'LW', 'RW', 'F', 'W', 'D', 'LD', 'RD']);
const DEFENSE = new Set(['D', 'LD', 'RD']);

const COLS = {
  gp: ['GP', 'int'], goals: ['G', 'int'], assists: ['A', 'int'], points: ['P', 'int'], ppg: ['P/GP', 'dec2'],
  plus_minus: ['+/-', 'pm'], shots: ['SOG', 'int'], shooting_pct: ['SH%', 'pct1'], pp_goals: ['PPG', 'int'],
  gwg: ['GWG', 'int'], hits: ['HIT', 'int'], blocks: ['BLK', 'int'], takeaways: ['TK', 'int'],
  giveaways: ['GV', 'int'], interceptions: ['INT', 'int'], deflections: ['DEF', 'int'], faceoff_pct: ['FO%', 'pct1'],
  pim: ['PIM', 'int'], pim_pg: ['PIM/GP', 'dec2'], penalties_drawn: ['PD', 'int'],
  wins: ['W', 'int'], losses: ['L', 'int'], save_pct: ['SV%', 'pct3'], gaa: ['GAA', 'dec2'], saves: ['SV', 'int'],
  shots_against: ['SA', 'int'], goals_against: ['GA', 'int'], shutouts: ['SO', 'int'],
  team_record: ['Team W-L-OTL', 'text'], team_pts: ['Team PTS', 'int'], team_rank: ['Rank', 'rank'],
  transactions: ['Transactions', 'int'],
};
const GOALIE_KEYS = new Set(['wins', 'losses', 'save_pct', 'gaa', 'saves', 'shots_against', 'goals_against', 'shutouts']);
const SKATER_ONLY_KEYS = new Set(['goals', 'assists', 'points', 'ppg', 'plus_minus', 'shots', 'shooting_pct', 'pp_goals',
  'gwg', 'hits', 'blocks', 'takeaways', 'giveaways', 'interceptions', 'deflections', 'faceoff_pct', 'pim', 'pim_pg', 'penalties_drawn']);

const ALL_PLAYER = ['gp', 'goals', 'assists', 'points', 'ppg', 'plus_minus', 'shots', 'shooting_pct', 'pp_goals', 'gwg',
  'hits', 'blocks', 'takeaways', 'giveaways', 'pim', 'wins', 'losses', 'save_pct', 'gaa', 'saves', 'shots_against', 'shutouts'];

const VOTE_AWARDS = {
  hart: { scope: 'regular', pool: 'all', teamCols: true,
    criteria: 'MVP of the regular season. Every statistic is taken into account, relative to the standards between forwards, defensemen and goalies. Most valuable to team success.',
    columns: [...ALL_PLAYER, 'team_record', 'team_pts'] },
  norris: { scope: 'regular', pool: 'defense', teamCols: true,
    criteria: 'Top defenseman. Offensive stats, +/-, defensive stats and partially team standings.',
    columns: ['gp', 'goals', 'assists', 'points', 'ppg', 'shots', 'plus_minus', 'hits', 'blocks', 'takeaways', 'giveaways', 'interceptions', 'pim', 'team_record', 'team_pts'] },
  selke: { scope: 'regular', pool: 'forward',
    criteria: 'Top defensive forward. +/- and defensive stats.',
    columns: ['gp', 'plus_minus', 'hits', 'blocks', 'takeaways', 'giveaways', 'interceptions', 'deflections', 'faceoff_pct', 'goals', 'assists', 'points', 'pim'] },
  calder: { scope: 'regular', pool: 'rookie',
    criteria: 'Top rookie. Must not have played more than 5 games in any previous season (3\'s and 6\'s counted separately). All stats relative to forwards and defensemen.',
    columns: ['gp', 'goals', 'assists', 'points', 'ppg', 'plus_minus', 'shots', 'shooting_pct', 'pp_goals', 'gwg', 'hits', 'blocks', 'takeaways', 'giveaways', 'pim'] },
  vezina: { scope: 'regular', pool: 'goalie', teamCols: true,
    criteria: 'Top goalie. Save %, GAA and record.',
    columns: ['gp', 'wins', 'losses', 'save_pct', 'gaa', 'saves', 'shots_against', 'goals_against', 'shutouts', 'team_record'] },
  lady_byng: { scope: 'regular', pool: 'skater',
    criteria: 'Positive on-ice conduct. All stats relative to forwards and defensemen, PIM.',
    columns: ['gp', 'pim', 'pim_pg', 'penalties_drawn', 'goals', 'assists', 'points', 'ppg', 'plus_minus', 'hits', 'blocks', 'takeaways', 'giveaways'] },
  jack_adams: { scope: 'regular', pool: 'staff', teamCols: true,
    criteria: 'GM of the year. Transactions, conduct and team record.',
    columns: ['team_record', 'team_pts', 'transactions'] },
  ted_lindsay: { scope: 'regular', pool: 'all',
    criteria: 'Most outstanding player. Limited to statistics only; team success is not a factor.',
    columns: ALL_PLAYER },
  conn_smythe: { scope: 'playoff', pool: 'all',
    criteria: 'Playoff MVP. Most valuable to team success in the playoffs. Only players from the two finalists are eligible.',
    columns: ALL_PLAYER },
};
const VOTE_ORDER = Object.keys(VOTE_AWARDS);

const norm = s => String(s || '').trim().toLowerCase();
const columnsFor = key => VOTE_AWARDS[key].columns.map(k => ({ key: k, label: COLS[k][0], fmt: COLS[k][1] }));

function isOpen(ballot, now = Date.now()) {
  if (!ballot || !Number(ballot.is_open)) return false;
  return !(ballot.closes_at && new Date(ballot.closes_at).getTime() <= now);
}

async function calderEligible(db, season) {
  const setting = await db.prepare("SELECT value FROM settings WHERE key = 'award_calder_max_prior_gp'").get();
  const parsed = parseInt(setting ? setting.value : '6', 10);
  const maxPriorGP = Number.isNaN(parsed) ? 6 : parsed;
  const rows = await rookieEligibility(db, season.id, maxPriorGP);
  return { rows, maxPriorGP };
}

function gameScope(scope, seasonId) {
  const id = Number(seasonId);
  if (scope === 'playoff') {
    return `(gs.parent_season_id = ${id} OR EXISTS (
      SELECT 1 FROM playoffs vp
      WHERE vp.season_id = ${id}
        AND (g.season_id = vp.playoff_season_id OR EXISTS (
          SELECT 1 FROM playoff_series vps WHERE vps.id = g.playoff_series_id AND vps.playoff_id = vp.id))))`;
  }
  return `(g.season_id = ${id} AND g.playoff_series_id IS NULL AND COALESCE(gs.is_playoff, 0) = 0)`;
}

async function finalistTeams(db, seasonId) {
  const series = await db.prepare(`
    SELECT ps.round_number, ps.series_number, ps.high_seed_id, ps.low_seed_id, ps.winner_id
    FROM playoff_series ps JOIN playoffs p ON p.id = ps.playoff_id
    WHERE p.season_id = ? ORDER BY ps.round_number, ps.series_number
  `).all(seasonId);
  const first = series.filter(s => Number(s.round_number) === 1);
  if (!first.length) return [];
  const finalRound = Math.max(Math.ceil(Math.log2(first.length)) + 1, ...series.map(s => Number(s.round_number)));
  const finals = series.filter(s => Number(s.round_number) === finalRound);
  let teams;
  if (finals.length === 1) {
    teams = [finals[0].high_seed_id, finals[0].low_seed_id];
  } else if (finals.length === 0 && finalRound > 1) {
    const semifinals = series.filter(s => Number(s.round_number) === finalRound - 1);
    teams = semifinals.length === 2 ? semifinals.map(s => s.winner_id) : [];
  } else {
    return [];
  }
  if (teams.length !== 2 || teams.some(id => !Number.isInteger(Number(id)) || Number(id) <= 0) || Number(teams[0]) === Number(teams[1])) return [];
  return teams.map(Number);
}

// Regular-season record per team: 2 pts for a win, 1 for an overtime loss.
async function teamStandings(db, seasonId) {
  const games = await db.prepare(`
    SELECT home_team_id, away_team_id, home_score, away_score, is_overtime
    FROM games
    WHERE season_id = ? AND playoff_series_id IS NULL AND status IN ('complete', 'forfeit')
  `).all(seasonId);
  const teams = new Map();
  const row = id => {
    if (!teams.has(id)) teams.set(id, { w: 0, l: 0, otl: 0, pts: 0 });
    return teams.get(id);
  };
  for (const g of games) {
    const h = Number(g.home_score), a = Number(g.away_score);
    if (h === a) continue;
    const [winner, loser] = h > a ? [g.home_team_id, g.away_team_id] : [g.away_team_id, g.home_team_id];
    const w = row(winner), l = row(loser);
    w.w++; w.pts += 2;
    if (Number(g.is_overtime)) { l.otl++; l.pts += 1; } else l.l++;
  }
  const ranked = [...teams.entries()].sort((x, y) => y[1].pts - x[1].pts || y[1].w - x[1].w);
  ranked.forEach(([, v], i) => { v.rank = i + 1; });
  return teams;
}

function teamFields(standing) {
  if (!standing) return { team_record: null, team_pts: null, team_rank: null };
  return { team_record: `${standing.w}-${standing.l}-${standing.otl}`, team_pts: standing.pts, team_rank: standing.rank };
}

async function candidatesFor(db, season, awardKey) {
  const cfg = VOTE_AWARDS[awardKey];
  if (!cfg) return [];
  const finalists = awardKey === 'conn_smythe' ? await finalistTeams(db, season.id) : null;
  if (finalists && !finalists.length) return [];
  const standings = cfg.teamCols ? await teamStandings(db, season.id) : new Map();

  if (cfg.pool === 'staff') {
    const rows = await db.prepare(`
      SELECT p.name AS player_name, sr.role, sr.team_id, t.name AS team_name,
        (SELECT COUNT(*) FROM transactions tr WHERE tr.team_id = sr.team_id) AS transactions
      FROM season_rosters sr
      JOIN players p ON p.id = sr.player_id
      LEFT JOIN teams t ON t.id = sr.team_id
      WHERE sr.season_id = ? AND sr.role = 'owner'
      ORDER BY t.name, sr.role DESC, p.name
    `).all(season.id);
    return rankCandidates(rows.map(r => ({
      player_name: r.player_name, team_name: r.team_name || '', team_id: r.team_id,
      position: r.role === 'owner' ? 'Owner' : 'GM', candidate_type: 'staff', gp: null,
      stats: { ...teamFields(standings.get(Number(r.team_id))), transactions: Number(r.transactions) },
    })), awardKey, standings);
  }

  // Position-specific awards only count games played at that position.
  const posFilter = cfg.pool === 'defense' ? " AND UPPER(gps.position) IN ('D', 'LD', 'RD')"
    : cfg.pool === 'forward' ? " AND UPPER(gps.position) IN ('C', 'LW', 'RW', 'F', 'W')"
    : cfg.pool === 'goalie' ? " AND UPPER(gps.position) = 'G'"
    : cfg.pool === 'skater' || cfg.pool === 'rookie' ? " AND COALESCE(UPPER(gps.position), '') <> 'G'" : '';

  const rows = await db.prepare(`
    SELECT (ARRAY_AGG(BTRIM(gps.player_name) ORDER BY g.id DESC))[1] AS player_name,
      MODE() WITHIN GROUP (ORDER BY gps.position) AS position,
      (ARRAY_AGG(t.name ORDER BY g.id DESC))[1] AS team_name,
      (ARRAY_AGG(gps.team_id ORDER BY g.id DESC))[1] AS team_id,
      COUNT(DISTINCT g.id) AS gp,
      SUM(COALESCE(gps.goals, 0)) AS goals, SUM(COALESCE(gps.assists, 0)) AS assists,
      SUM(COALESCE(gps.plus_minus, 0)) AS plus_minus, SUM(COALESCE(gps.pim, 0)) AS pim,
      SUM(COALESCE(gps.shots, 0)) AS shots, SUM(COALESCE(gps.pp_goals, 0)) AS pp_goals,
      SUM(COALESCE(gps.gwg, 0)) AS gwg, SUM(COALESCE(gps.penalties_drawn, 0)) AS penalties_drawn,
      SUM(COALESCE(gps.hits, 0)) AS hits, SUM(COALESCE(gps.blocked_shots, 0)) AS blocks,
      SUM(COALESCE(gps.takeaways, 0)) AS takeaways, SUM(COALESCE(gps.giveaways, 0)) AS giveaways,
      SUM(COALESCE(gps.interceptions, 0)) AS interceptions, SUM(COALESCE(gps.deflections, 0)) AS deflections,
      SUM(COALESCE(gps.faceoff_wins, 0)) AS fo_wins, SUM(COALESCE(gps.faceoff_losses, 0)) AS fo_losses,
      SUM(COALESCE(gps.saves, 0)) AS saves, SUM(COALESCE(gps.shots_against, 0)) AS shots_against,
      SUM(COALESCE(gps.goals_against, 0)) AS goals_against, SUM(COALESCE(gps.shutouts, 0)) AS shutouts,
      SUM(COALESCE(gps.goalie_wins, 0) + COALESCE(gps.goalie_otw, 0)) AS wins,
      SUM(COALESCE(gps.goalie_losses, 0) + COALESCE(gps.goalie_otl, 0)) AS losses
    FROM game_player_stats gps
    JOIN games g ON g.id = gps.game_id
    LEFT JOIN seasons gs ON gs.id = g.season_id
    LEFT JOIN teams t ON t.id = gps.team_id
    WHERE g.status IN ('complete', 'forfeit') AND ${gameScope(cfg.scope, season.id)}${posFilter}${finalists ? ' AND gps.team_id IN (?, ?)' : ''}
    GROUP BY LOWER(BTRIM(gps.player_name)), (UPPER(gps.position) = 'G') IS TRUE
    ORDER BY LOWER(BTRIM(gps.player_name))
  `).all(...(finalists || []));

  let rookies = null;
  if (cfg.pool === 'rookie') {
    rookies = new Set((await calderEligible(db, season)).rows.map(r => norm(r.player_name)));
  }

  const mapped = rows.filter(r => {
    const pos = String(r.position || '').toUpperCase();
    const goalie = pos === 'G';
    switch (cfg.pool) {
      case 'goalie': return goalie;
      case 'defense': return DEFENSE.has(pos);
      case 'forward': return SKATER.has(pos) && !DEFENSE.has(pos);
      case 'skater': return !goalie;
      case 'rookie': return !goalie && rookies.has(norm(r.player_name));
      default: return true;
    }
  }).map(r => {
    const n = k => Number(r[k]) || 0;
    const gp = n('gp');
    const goalie = String(r.position || '').toUpperCase() === 'G';
    const foTotal = n('fo_wins') + n('fo_losses');
    const full = {
      gp,
      goals: n('goals'), assists: n('assists'), points: n('goals') + n('assists'),
      ppg: gp ? (n('goals') + n('assists')) / gp : null,
      plus_minus: n('plus_minus'), shots: n('shots'),
      shooting_pct: n('shots') ? (n('goals') / n('shots')) * 100 : null,
      pp_goals: n('pp_goals'), gwg: n('gwg'), hits: n('hits'), blocks: n('blocks'),
      takeaways: n('takeaways'), giveaways: n('giveaways'), interceptions: n('interceptions'),
      deflections: n('deflections'), faceoff_pct: foTotal ? (n('fo_wins') / foTotal) * 100 : null,
      pim: n('pim'), pim_pg: gp ? n('pim') / gp : null, penalties_drawn: n('penalties_drawn'),
      wins: n('wins'), losses: n('losses'),
      save_pct: n('shots_against') ? n('saves') / n('shots_against') : null,
      gaa: gp ? n('goals_against') / gp : null,
      saves: n('saves'), shots_against: n('shots_against'), goals_against: n('goals_against'), shutouts: n('shutouts'),
      ...teamFields(standings.get(Number(r.team_id))),
    };
    const stats = {};
    for (const k of cfg.columns) {
      const hidden = goalie ? SKATER_ONLY_KEYS.has(k) : GOALIE_KEYS.has(k);
      stats[k] = hidden ? null : (full[k] === undefined ? null : full[k]);
    }
    return { player_name: r.player_name, team_name: r.team_name || '', team_id: r.team_id, position: r.position || '',
      candidate_type: goalie ? 'goalie' : 'skater', gp, stats };
  });
  return rankCandidates(mapped, awardKey, standings);
}

// Raw merit score per award, standardised within forwards / defensemen /
// goalies so positions are compared relative to their own peers.
function rawScore(key, s, goalie) {
  const gp = s.gp || 1;
  const pg = v => (Number(v) || 0) / gp;
  if (goalie) {
    const sv = s.save_pct == null ? 0 : s.save_pct * 100;
    return sv * 1 - (s.gaa || 0) * 3 + pg(s.wins) * 4 + pg(s.shutouts) * 2;
  }
  const offense = pg(s.points) + 0.15 * pg(s.goals);
  const defense = pg(s.blocks) * 0.5 + pg(s.takeaways) * 0.5 + pg(s.hits) * 0.25 + pg(s.interceptions) * 0.5 - pg(s.giveaways) * 0.25;
  switch (key) {
    case 'norris': return offense + 0.4 * pg(s.plus_minus) + 0.6 * defense;
    case 'selke': return 1.0 * pg(s.plus_minus) + defense;
    case 'lady_byng': return offense - 0.6 * pg(s.pim);
    default: return offense + 0.2 * pg(s.plus_minus) + 0.2 * defense;
  }
}

function rankCandidates(list, key, standings) {
  const cfg = VOTE_AWARDS[key];
  if (cfg.pool === 'staff') {
    return list.sort((a, b) => (b.stats.team_pts || 0) - (a.stats.team_pts || 0) || a.team_name.localeCompare(b.team_name) || a.player_name.localeCompare(b.player_name));
  }
  const groupOf = c => {
    const pos = String(c.position || '').toUpperCase();
    return pos === 'G' ? 'G' : DEFENSE.has(pos) ? 'D' : 'F';
  };
  const groups = {};
  for (const c of list) {
    c._raw = rawScore(key, { ...c.stats, gp: c.gp }, groupOf(c) === 'G');
    (groups[groupOf(c)] = groups[groupOf(c)] || []).push(c);
  }
  const teamCount = Math.max(standings.size, 1);
  for (const g of Object.values(groups)) {
    const mean = g.reduce((t, c) => t + c._raw, 0) / g.length;
    const sd = Math.sqrt(g.reduce((t, c) => t + (c._raw - mean) ** 2, 0) / g.length) || 1;
    for (const c of g) {
      c._score = (c._raw - mean) / sd;
      const st = standings.get(Number(c.team_id));
      if (cfg.teamCols && st) c._score += 0.4 * (teamCount - st.rank) / teamCount;
    }
  }
  list.sort((a, b) => b._score - a._score || a.player_name.localeCompare(b.player_name));
  list.forEach(c => { delete c._raw; delete c._score; });
  return list;
}

function register(app, { db, requireOwner, requirePlayer, isOwnerUser = () => false }) {
  const seasonId = v => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
  const fakeRes = { status: () => ({ json: () => {} }) };
  const effective = (ballot, defaults) => ({
    ...ballot,
    min_gp: ballot.min_gp_override == null ? Number(defaults.min_gp) || 0 : Number(ballot.min_gp_override),
    closes_at: ballot.closes_at_override || defaults.closes_at || null,
  });
  async function defaultsFor(sid) {
    return await db.prepare('SELECT min_gp, closes_at FROM award_vote_defaults WHERE season_id = ?').get(sid) || { min_gp: 0, closes_at: null };
  }

  // Admins and players share the panel. req.userId is set when a player token
  // is valid; req.isAdmin when an admin session is valid.
  async function viewer(req, res, next) {
    try {
      let adminOk = false;
      if (req.headers['x-admin-token'] || !req.headers['x-player-token']) {
        await requireOwner(req, fakeRes, err => { if (err) throw err; adminOk = true; });
      }
      let playerOk = false;
      if (req.headers['x-player-token']) {
        requirePlayer(req, fakeRes, () => { playerOk = true; });
      }
      if (!playerOk) delete req.userId;
      if (adminOk && (!playerOk || Number(req.adminSession.userId) === Number(req.userId))) req.isAdmin = true;
      if (playerOk || adminOk) return next();
      return res.status(401).json({ error: 'Player login required' });
    } catch (e) { return next(e); }
  }

  // Players already on the voter's season roster are also off limits.
  async function ownTeamNames(sid, teamIds) {
    if (!teamIds.length) return new Set();
    const rows = await db.prepare(`
      SELECT p.name FROM season_rosters sr JOIN players p ON p.id = sr.player_id
      WHERE sr.season_id = ? AND sr.team_id IN (${teamIds.map(() => '?').join(', ')})
    `).all(sid, ...teamIds);
    return new Set(rows.map(r => norm(r.name)));
  }

  async function votableFor(ctx) {
    let list = await candidatesFor(db, ctx.season, ctx.key);
    const minGp = Number(ctx.ballot && ctx.ballot.min_gp) || 0;
    if (minGp > 0 && VOTE_AWARDS[ctx.key].pool !== 'staff') list = list.filter(c => c.gp >= minGp);
    const own = await ownTeamNames(ctx.sid, ctx.teamIds);
    return list.slice(0, 5).map(c => ({
      ...c,
      can_vote: !((c.team_id != null && ctx.teamIds.includes(Number(c.team_id))) || own.has(norm(c.player_name))),
    }));
  }

  async function seatsFor(userId) {
    if (!userId) return [];
    return db.prepare(`
      SELECT s.id AS season_id, s.name AS season_name, s.league_type, sr.team_id, sr.role, t.name AS team_name
      FROM season_rosters sr
      JOIN players p ON p.id = sr.player_id
      JOIN seasons s ON s.id = sr.season_id
      LEFT JOIN teams t ON t.id = sr.team_id
      WHERE p.user_id = ? AND sr.role IN ('owner', 'gm')
        AND COALESCE(s.is_playoff, 0) = 0 AND s.parent_season_id IS NULL
        AND COALESCE(s.is_disabled, 0) = 0
      ORDER BY s.league_type, s.id
    `).all(userId);
  }

  async function seatFor(userId, sid) {
    return (await seatsFor(userId)).find(s => Number(s.season_id) === sid) || null;
  }

  async function voterRole(req) {
    if (!req.userId) return null;
    const user = await db.prepare('SELECT role, discord_id FROM users WHERE id = ?').get(req.userId);
    if (!user) return null;
    if (isOwnerUser(user)) return 'admin';
    return user.role === 'game_admin' || user.role === 'moderator' ? user.role : null;
  }

  async function rosterTeams(userId, sid, seat) {
    const rows = userId ? await db.prepare(`
      SELECT DISTINCT sr.team_id FROM season_rosters sr
      JOIN players p ON p.id = sr.player_id
      WHERE p.user_id = ? AND sr.season_id = ? AND sr.team_id IS NOT NULL
    `).all(userId, sid) : [];
    return [...new Set([...rows.map(r => Number(r.team_id)), ...(seat && seat.team_id ? [Number(seat.team_id)] : [])])];
  }

  async function ballotRow(sid, key) {
    const ballot = await db.prepare('SELECT is_open, min_gp_override, closes_at_override FROM award_ballots WHERE season_id = ? AND award_key = ?').get(sid, key);
    return ballot ? effective(ballot, await defaultsFor(sid)) : null;
  }

  // ── Manager panel ──────────────────────────────────────────────────────

  app.get('/api/manager/voting', viewer, async (req, res) => {
    const seats = await seatsFor(req.userId);
    const role = await voterRole(req);
    let list = seats;
    if (req.isAdmin || role) {
      const active = await db.prepare(`
        SELECT DISTINCT s.id AS season_id, s.name AS season_name, s.league_type FROM seasons s
        JOIN award_ballots b ON b.season_id = s.id
        WHERE COALESCE(s.is_playoff, 0) = 0 AND s.parent_season_id IS NULL
          AND COALESCE(s.is_disabled, 0) = 0
        ORDER BY s.league_type, s.id
      `).all();
      list = active.map(s => seats.find(x => Number(x.season_id) === Number(s.season_id)) || { ...s, team_name: '', role: role || 'admin' });
    }
    const ballots = [];
    for (const seat of list) {
      const defaults = await defaultsFor(seat.season_id);
      const rows = await db.prepare(`
        SELECT b.award_key, b.is_open, b.min_gp_override, b.closes_at_override, ad.name, ad.image_url,
          v.player_name AS my_vote, v.candidate_type AS my_vote_type
        FROM award_ballots b
        JOIN award_defs ad ON ad.key = b.award_key
        LEFT JOIN award_votes v ON v.season_id = b.season_id AND v.award_key = b.award_key AND v.voter_user_id = ?
        WHERE b.season_id = ?
      `).all(req.userId || 0, seat.season_id);
      const byKey = new Map(rows.map(r => [r.award_key, effective(r, defaults)]));
      const awards = VOTE_ORDER.filter(k => byKey.has(k)).map(k => ({
          key: k, name: byKey.get(k).name, image_url: byKey.get(k).image_url,
          criteria: VOTE_AWARDS[k].criteria, is_open: isOpen(byKey.get(k)),
          min_gp: Number(byKey.get(k).min_gp) || 0,
          closes_at: byKey.get(k).closes_at ? new Date(byKey.get(k).closes_at).toISOString() : null,
          my_vote: byKey.get(k).my_vote || null,
          my_vote_type: byKey.get(k).my_vote_type || null,
        }));
      if (!awards.some(a => a.is_open)) continue;
      ballots.push({
        season_id: seat.season_id, season_name: seat.season_name, league_type: seat.league_type,
        team_name: seat.team_name, role: seat.role,
        awards,
      });
    }
    res.json({ eligible: !!(seats.length || role || req.isAdmin), is_admin: !!req.isAdmin, can_vote: !!req.userId, ballots });
  });

  async function guardBallot(req, res, requireOpen) {
    const sid = seasonId(req.params.seasonId);
    const key = req.params.awardKey;
    if (!sid || !VOTE_AWARDS[key]) { res.status(404).json({ error: 'Award not found' }); return null; }
    const seat = await seatFor(req.userId, sid);
    const role = await voterRole(req);
    if (!seat && !role && !req.isAdmin) { res.status(403).json({ error: 'Voting is limited to season managers, game admins, and moderators' }); return null; }
    if (requireOpen && !req.userId) { res.status(403).json({ error: 'Log in through the Player Portal to vote' }); return null; }
    const season = await db.prepare('SELECT * FROM seasons WHERE id = ?').get(sid);
    if (!season || Number(season.is_playoff) || season.parent_season_id || Number(season.is_disabled)) {
      res.status(403).json({ error: 'Voting is available only for visible regular seasons' }); return null;
    }
    const ballot = await ballotRow(sid, key);
    if (!ballot) { res.status(404).json({ error: 'Voting has not been set up for this award' }); return null; }
    if (requireOpen && !isOpen(ballot)) { res.status(409).json({ error: 'Voting is closed for this award' }); return null; }
    const teamIds = await rosterTeams(req.userId, sid, seat);
    return { sid, key, seat, season, ballot, teamIds };
  }

  app.get('/api/manager/voting/:seasonId/:awardKey/candidates', viewer, async (req, res) => {
    const ctx = await guardBallot(req, res, false);
    if (!ctx) return;
    res.json({ candidates: await votableFor(ctx), columns: columnsFor(ctx.key), min_gp: Number(ctx.ballot.min_gp) || 0 });
  });

  app.post('/api/manager/voting/:seasonId/:awardKey', viewer, async (req, res) => {
    const ctx = await guardBallot(req, res, true);
    if (!ctx) return;
    const wanted = norm(req.body && req.body.player_name);
    const type = req.body && req.body.candidate_type;
    const matches = (await votableFor(ctx)).filter(c => norm(c.player_name) === wanted);
    if (!type && matches.length > 1) return res.status(400).json({ error: 'Choose the skater or goalie entry for this player' });
    const candidate = matches.find(c => !type || c.candidate_type === type);
    if (!candidate) return res.status(400).json({ error: 'That player is not among your eligible top five candidates' });
    if (!candidate.can_vote) return res.status(403).json({ error: 'You cannot vote for a player on your own team' });
    const inserted = await db.transaction(async tx => {
      const ballot = await tx.prepare('SELECT is_open, min_gp_override, closes_at_override FROM award_ballots WHERE season_id = ? AND award_key = ? FOR UPDATE').get(ctx.sid, ctx.key);
      const defaults = await tx.prepare('SELECT min_gp, closes_at FROM award_vote_defaults WHERE season_id = ?').get(ctx.sid) || { min_gp: 0, closes_at: null };
      if (!ballot || !isOpen(effective(ballot, defaults))) return { closed: true };
      const vote = await tx.prepare(`
      INSERT INTO award_votes (season_id, award_key, voter_user_id, voter_team_id, player_name, candidate_type)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (season_id, award_key, voter_user_id) DO NOTHING
      RETURNING id
    `).get(ctx.sid, ctx.key, req.userId, ctx.teamIds[0] || null, candidate.player_name, candidate.candidate_type);
      return { vote };
    });
    if (inserted.closed) return res.status(409).json({ error: 'Voting is closed for this award' });
    if (!inserted.vote) return res.status(409).json({ error: 'You already voted for this award. Ask an admin to remove your vote to vote again.' });
    res.json({ ok: true, player_name: candidate.player_name, candidate_type: candidate.candidate_type });
  });

  // ── Admin ──────────────────────────────────────────────────────────────

  app.get('/api/admin/award-votes/season/:seasonId', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    const season = sid && await db.prepare('SELECT id, name, is_active FROM seasons WHERE id = ?').get(sid);
    if (!season) return res.status(404).json({ error: 'Season not found' });
    const [defs, ballots, votes, voters, defaults] = await Promise.all([
      db.prepare('SELECT key, name FROM award_defs').all(),
      db.prepare('SELECT award_key, is_open, min_gp_override, closes_at_override FROM award_ballots WHERE season_id = ?').all(sid),
      db.prepare(`
        SELECT v.id, v.award_key, v.player_name, v.candidate_type, u.username, t.name AS team_name
        FROM award_votes v LEFT JOIN users u ON u.id = v.voter_user_id LEFT JOIN teams t ON t.id = v.voter_team_id
        WHERE v.season_id = ? ORDER BY v.created_at
      `).all(sid),
      db.prepare(`
        SELECT COUNT(DISTINCT p.user_id) AS n FROM season_rosters sr JOIN players p ON p.id = sr.player_id
        WHERE sr.season_id = ? AND sr.role IN ('owner', 'gm') AND p.user_id IS NOT NULL
      `).get(sid),
      defaultsFor(sid),
    ]);
    const names = new Map(defs.map(d => [d.key, d.name]));
    const byKey = new Map(ballots.map(b => [b.award_key, b]));
    res.json({
      season: { id: season.id, name: season.name, is_active: !!Number(season.is_active) },
      voter_count: Number(voters.n),
      defaults,
      awards: VOTE_ORDER.map(key => {
        const mine = votes.filter(v => v.award_key === key);
        const tally = new Map();
        for (const v of mine) {
          const entry = tally.get(v.player_name) || { player_name: v.player_name, votes: 0, voters: [] };
          entry.votes++;
          entry.voters.push({ id: v.id, candidate_type: v.candidate_type || null, name: `${v.username || 'Unknown'}${v.team_name ? ` (${v.team_name})` : ''}` });
          tally.set(v.player_name, entry);
        }
        const b = byKey.get(key);
        const rules = b ? effective(b, defaults) : null;
        return {
          key, name: names.get(key) || key, criteria: VOTE_AWARDS[key].criteria,
          has_ballot: !!b, is_open: isOpen(rules), manually_open: !!b && !!Number(b.is_open),
          min_gp_override: b && b.min_gp_override != null ? Number(b.min_gp_override) : null,
          closes_at_override: b && b.closes_at_override ? new Date(b.closes_at_override).toISOString() : null,
          vote_count: mine.length,
          tally: [...tally.values()].sort((a, c) => c.votes - a.votes || a.player_name.localeCompare(c.player_name)),
        };
      }),
    });
  });

  app.post('/api/admin/award-votes/season/:seasonId/defaults', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    const season = sid && await db.prepare('SELECT id FROM seasons WHERE id = ?').get(sid);
    if (!season) return res.status(404).json({ error: 'Season not found' });
    const body = req.body || {};
    const min = body.min_gp === null || body.min_gp === '' || body.min_gp === undefined ? NaN : Number(body.min_gp);
    if (!Number.isInteger(min) || min < 0 || min > 999) return res.status(400).json({ error: 'Minimum games must be a whole number between 0 and 999' });
    const close = body.closes_at ? new Date(body.closes_at) : null;
    if (close && Number.isNaN(close.getTime())) return res.status(400).json({ error: 'Invalid close date' });
    await db.prepare(`INSERT INTO award_vote_defaults (season_id, min_gp, closes_at) VALUES (?, ?, ?)
      ON CONFLICT (season_id) DO UPDATE SET min_gp = EXCLUDED.min_gp, closes_at = EXCLUDED.closes_at`)
      .run(sid, min, close ? close.toISOString() : null);
    res.json({ ok: true });
  });

  // Create/open/close a ballot and/or change its rules. `open` is optional
  // when updating; `min_gp` and `closes_at` (null clears) apply only if sent.
  app.post('/api/admin/award-votes/season/:seasonId', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    const season = sid && await db.prepare('SELECT id FROM seasons WHERE id = ?').get(sid);
    if (!season) return res.status(404).json({ error: 'Season not found' });
    const body = req.body || {};
    const keys = body.award_key === 'all' ? VOTE_ORDER : [body.award_key];
    if (!keys.every(k => VOTE_AWARDS[k])) return res.status(400).json({ error: 'Unknown award' });

    let closesAt;
    if (Object.prototype.hasOwnProperty.call(body, 'closes_at')) {
      if (body.closes_at === null || body.closes_at === '') closesAt = null;
      else {
        const d = new Date(body.closes_at);
        if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid close date' });
        closesAt = d.toISOString();
      }
    }
    let minGp;
    if (Object.prototype.hasOwnProperty.call(body, 'min_gp')) {
      minGp = body.min_gp === null || body.min_gp === '' ? null : Number(body.min_gp);
      if (minGp !== null && (!Number.isInteger(minGp) || minGp < 0 || minGp > 999)) return res.status(400).json({ error: 'Minimum games must be a whole number between 0 and 999' });
    }

    for (const key of keys) {
      const existing = await ballotRow(sid, key);
      const open = body.open === undefined ? (existing ? Number(existing.is_open) : 1) : (body.open === false ? 0 : 1);
      const min = minGp !== undefined ? minGp : (existing ? existing.min_gp_override : null);
      const closes = closesAt !== undefined ? closesAt : (existing && existing.closes_at_override ? new Date(existing.closes_at_override).toISOString() : null);
      await db.prepare(`
        INSERT INTO award_ballots (season_id, award_key, is_open, min_gp_override, closes_at_override) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (season_id, award_key) DO UPDATE
          SET is_open = EXCLUDED.is_open, min_gp_override = EXCLUDED.min_gp_override, closes_at_override = EXCLUDED.closes_at_override
      `).run(sid, key, open, min, closes);
    }
    res.json({ ok: true });
  });

  app.delete('/api/admin/award-votes/season/:seasonId/:awardKey/vote/:voteId', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    const voteId = seasonId(req.params.voteId);
    if (!sid || !voteId || !VOTE_AWARDS[req.params.awardKey]) return res.status(404).json({ error: 'Vote not found' });
    const removed = await db.prepare('DELETE FROM award_votes WHERE season_id = ? AND award_key = ? AND id = ? RETURNING id')
      .get(sid, req.params.awardKey, voteId);
    if (!removed) return res.status(404).json({ error: 'Vote not found' });
    res.json({ ok: true });
  });

  app.delete('/api/admin/award-votes/season/:seasonId/:awardKey', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    if (!sid || !VOTE_AWARDS[req.params.awardKey]) return res.status(404).json({ error: 'Award not found' });
    await db.transaction(async tx => {
      await tx.prepare('DELETE FROM award_votes WHERE season_id = ? AND award_key = ?').run(sid, req.params.awardKey);
      await tx.prepare('DELETE FROM award_ballots WHERE season_id = ? AND award_key = ?').run(sid, req.params.awardKey);
    });
    res.json({ ok: true });
  });

  app.post('/api/admin/award-votes/season/:seasonId/finalize', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    if (!sid || !await db.prepare('SELECT id FROM seasons WHERE id = ?').get(sid)) {
      return res.status(404).json({ error: 'Season not found' });
    }
    const result = await db.transaction(async tx => {
      const ballots = await tx.prepare(`UPDATE award_ballots SET is_open = 0
        WHERE season_id = ? AND award_key = ANY(?) RETURNING award_key`).all(sid, VOTE_ORDER);
      const votes = await tx.prepare(`SELECT award_key, player_name, COUNT(*) AS votes FROM award_votes
        WHERE season_id = ? AND award_key = ANY(?) GROUP BY award_key, player_name`).all(sid, ballots.map(b => b.award_key));
      const winners = [], noVotes = [];
      for (const ballot of ballots) {
        const tally = votes.filter(v => v.award_key === ballot.award_key);
        if (!tally.length) { noVotes.push(ballot.award_key); continue; }
        const total = tally.reduce((sum, v) => sum + Number(v.votes), 0);
        const max = Math.max(...tally.map(v => Number(v.votes)));
        const leaders = tally.filter(v => Number(v.votes) === max).sort((a, b) => a.player_name.localeCompare(b.player_name));
        await tx.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ?').run(sid, ballot.award_key);
        for (const leader of leaders) {
          const percent = Math.round(1000 * Number(leader.votes) / total) / 10;
          await tx.prepare('INSERT INTO season_awards (season_id, award_key, player_name, notes) VALUES (?, ?, ?, ?)')
            .run(sid, ballot.award_key, leader.player_name, `${percent}% of votes`);
          winners.push({ award_key: ballot.award_key, player_name: leader.player_name, votes: Number(leader.votes), total, percent });
        }
      }
      return { winners, no_votes: noVotes, closed: ballots.length };
    });
    res.json({ ok: true, ...result });
  });

  app.post('/api/admin/award-votes/season/:seasonId/:awardKey/apply', requireOwner, async (req, res) => {
    const sid = seasonId(req.params.seasonId);
    const key = req.params.awardKey;
    if (!sid || !VOTE_AWARDS[key]) return res.status(404).json({ error: 'Award not found' });
    const leaders = await db.prepare(`
      WITH tally AS (
        SELECT player_name, COUNT(*) AS votes FROM award_votes
        WHERE season_id = ? AND award_key = ? GROUP BY player_name
      )
      SELECT player_name, votes FROM tally WHERE votes = (SELECT MAX(votes) FROM tally) ORDER BY player_name
    `).all(sid, key);
    if (!leaders.length) return res.status(409).json({ error: 'No votes have been cast for this award' });
    await db.transaction(async tx => {
      await tx.prepare('DELETE FROM season_awards WHERE season_id = ? AND award_key = ?').run(sid, key);
      for (const l of leaders) {
        await tx.prepare('INSERT INTO season_awards (season_id, award_key, player_name, notes) VALUES (?, ?, ?, ?)')
          .run(sid, key, l.player_name, `${l.votes} vote${Number(l.votes) === 1 ? '' : 's'}`);
      }
    });
    res.json({ ok: true, winners: leaders.map(l => l.player_name) });
  });
}

module.exports = { VOTE_AWARDS, VOTE_ORDER, calderEligible, candidatesFor, isOpen, register };
