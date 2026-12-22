const test = require('node:test');
const assert = require('node:assert');
const { register, candidatesFor } = require('../award-voting');

function setup(handlers) {
  const routes = {};
  const app = {};
  for (const m of ['get', 'post', 'delete']) app[m] = (path, ...fns) => { routes[`${m} ${path}`] = fns[fns.length - 1]; };
  const db = {
    prepare(sql) {
      const h = handlers.find(x => x.match.test(sql));
      return { get: async (...a) => h && h.get ? h.get(...a) : undefined, all: async (...a) => h && h.all ? h.all(...a) : [], run: async (...a) => { (handlers.runs = handlers.runs || []).push([sql, a]); } };
    },
    transaction: fn => fn(db),
  };
  register(app, { db, requireOwner: () => {}, requirePlayer: (req, _res, next) => next() });
  return routes;
}
const res = () => { const r = { code: 200 }; r.status = c => { r.code = c; return r; }; r.json = b => { r.body = b; return r; }; return r; };

test('eligible season owner or GM sees open ballots', async () => {
  const seat = { season_id: 1, season_name: 'S1', league_type: 'threes', team_id: 2, role: 'gm', team_name: 'T' };
  const routes = setup([
    { match: /FROM season_rosters sr/, all: () => [seat] },
    { match: /FROM award_ballots b/, all: () => [{ award_key: 'hart', is_open: 1, name: 'Hart', my_vote: 'A' }] },
  ]);
  const r = res();
  await routes['get /api/manager/voting']({ userId: 5, headers: { 'x-player-token': 't' } }, r);
  assert.strictEqual(r.body.eligible, true);
  assert.strictEqual(r.body.ballots[0].awards[0].my_vote, 'A');

  const none = setup([]);
  const r2 = res();
  await none['get /api/manager/voting']({ userId: 5, headers: { 'x-player-token': 't' } }, r2);
  assert.strictEqual(r2.body.eligible, false);
});

test('voting is rejected without a seat, on closed ballots, and for invalid candidates', async () => {
  const req = { userId: 5, headers: { 'x-player-token': 't' }, params: { seasonId: '1', awardKey: 'hart' }, body: { player_name: 'Nobody' } };
  const seat = { season_id: 1, team_id: 2, role: 'owner' };

  let r = res();
  await setup([])['post /api/manager/voting/:seasonId/:awardKey'](req, r);
  assert.strictEqual(r.code, 403);

  r = res();
  await setup([{ match: /FROM season_rosters sr/, all: () => [seat] }, { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) }, { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 0 }) }])['post /api/manager/voting/:seasonId/:awardKey'](req, r);
  assert.strictEqual(r.code, 409);

  r = res();
  await setup([
    { match: /FROM season_rosters sr/, all: () => [seat] },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1 }) },
    { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) },
    { match: /FROM game_player_stats gps/, all: () => [{ player_name: 'Real', position: 'C', gp: 3, goals: 1, assists: 1 }] },
  ])['post /api/manager/voting/:seasonId/:awardKey'](req, r);
  assert.strictEqual(r.code, 400);
});

test('apply writes all tied leaders', async () => {
  const handlers = [{ match: /WITH tally/, all: () => [{ player_name: 'A', votes: 2 }, { player_name: 'B', votes: 2 }] }];
  const routes = setup(handlers);
  const r = res();
  await routes['post /api/admin/award-votes/season/:seasonId/:awardKey/apply']({ params: { seasonId: '1', awardKey: 'hart' } }, r);
  assert.deepStrictEqual(r.body.winners, ['A', 'B']);
  assert.strictEqual(handlers.runs.filter(x => /INSERT INTO season_awards/.test(x[0])).length, 2);
});

test('finalize closes all ballots, applies tied leaders with percentages, and preserves awards without votes', async () => {
  const handlers = [
    { match: /SELECT id FROM seasons/, get: () => ({ id: 1 }) },
    { match: /UPDATE award_ballots SET is_open = 0/, all: () => [
      { award_key: 'hart' }, { award_key: 'norris' }, { award_key: 'selke' },
    ] },
    { match: /SELECT award_key, player_name, COUNT/, all: () => [
      { award_key: 'hart', player_name: 'A', votes: 2 },
      { award_key: 'hart', player_name: 'B', votes: 1 },
      { award_key: 'norris', player_name: 'C', votes: 1 },
      { award_key: 'norris', player_name: 'D', votes: 1 },
    ] },
  ];
  const routes = setup(handlers), r = res();
  await routes['post /api/admin/award-votes/season/:seasonId/finalize']({ params: { seasonId: '1' } }, r);
  assert.strictEqual(r.body.closed, 3);
  assert.deepStrictEqual(r.body.no_votes, ['selke']);
  assert.deepStrictEqual(r.body.winners.map(w => [w.player_name, w.percent]), [['A', 66.7], ['C', 50], ['D', 50]]);
  const deletes = handlers.runs.filter(([sql]) => sql.includes('DELETE FROM season_awards'));
  assert.deepStrictEqual(deletes.map(([, args]) => args), [[1, 'hart'], [1, 'norris']]);
  const inserts = handlers.runs.filter(([sql]) => sql.includes('INSERT INTO season_awards'));
  assert.deepStrictEqual(inserts.map(([, args]) => args[3]), ['66.7% of votes', '50% of votes', '50% of votes']);
});

test('manager voting lists open voting seasons rather than the active season', async () => {
  const handlers = [
    { match: /SELECT role, discord_id FROM users/, get: () => ({ role: 'game_admin' }) },
    { match: /SELECT s.id AS season_id/, all: () => [] },
    { match: /SELECT DISTINCT s.id AS season_id/, all: () => [
      { season_id: 1, season_name: 'Old season', league_type: 'sixes' },
      { season_id: 2, season_name: 'Active season', league_type: 'sixes' },
      { season_id: 3, season_name: 'Other open season', league_type: 'threes' },
    ] },
    { match: /FROM award_ballots b/, all: (_userId, id) => [
      { award_key: 'hart', name: 'Hart', is_open: id === 2 ? 0 : 1 },
    ] },
  ];
  const r = res();
  await setup(handlers)['get /api/manager/voting']({ userId: 5 }, r);
  assert.deepStrictEqual(r.body.ballots.map(b => b.season_name), ['Old season', 'Other open season']);
});

test('vote is rejected if the ballot closes before its locked insert', async () => {
  const handlers = [
    { match: /SELECT s.id AS season_id/, all: () => [{ season_id: 1, team_id: 2, role: 'owner' }] },
    { match: /SELECT p.name FROM season_rosters/, all: () => [] },
    { match: /FROM award_ballots WHERE.*FOR UPDATE/, get: () => ({ is_open: 0 }) },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1 }) },
    { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) },
    { match: /FROM game_player_stats gps/, all: () => [{ player_name: 'Other', position: 'C', team_id: 3, gp: 3 }] },
  ];
  const r = res();
  await setup(handlers)['post /api/manager/voting/:seasonId/:awardKey']({
    userId: 5, params: { seasonId: '1', awardKey: 'hart' }, body: { player_name: 'Other' },
  }, r);
  assert.strictEqual(r.code, 409);
  assert.match(r.body.error, /closed/i);
});

test('own-team candidates remain visible but cannot receive a vote', async () => {
  const req = { userId: 5, headers: { 'x-player-token': 't' }, params: { seasonId: '1', awardKey: 'hart' }, body: { player_name: 'Mine' } };
  const r = res();
  const routes = setup([
    { match: /FROM season_rosters sr\s+JOIN players p ON p.id = sr.player_id\s+JOIN seasons/, all: () => [{ season_id: 1, team_id: 2, role: 'owner' }] },
    { match: /SELECT p.name FROM season_rosters/, all: () => [{ name: 'Rostered' }] },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1 }) },
    { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) },
    { match: /FROM game_player_stats gps/, all: () => [
      { player_name: 'Mine', position: 'C', team_id: 2, gp: 3, goals: 1, assists: 1 },
      { player_name: 'Rostered', position: 'C', team_id: 3, gp: 3 },
      { player_name: 'Other', position: 'C', team_id: 3, gp: 3 },
    ] },
  ]);
  await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](req, r);
  assert.strictEqual(r.body.candidates.find(c => c.player_name === 'Mine').can_vote, false);
  assert.strictEqual(r.body.candidates.find(c => c.player_name === 'Rostered').can_vote, false);
  assert.strictEqual(r.body.candidates.find(c => c.player_name === 'Other').can_vote, true);
  for (const player_name of ['Mine', 'Rostered']) {
    const rejected = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...req, body: { player_name } }, rejected);
    assert.strictEqual(rejected.code, 403);
  }
});

test('game admins and moderators can vote in both active leagues but not for their roster teams', async () => {
  for (const role of ['game_admin', 'moderator']) {
    let active = true;
    let currentRole = role;
    const votes = [];
    const handlers = [
      { match: /SELECT role, discord_id FROM users/, get: () => ({ role: currentRole }) },
      { match: /SELECT s.id AS season_id/, all: () => [] },
      { match: /SELECT DISTINCT s.id AS season_id/, all: () => [
        { season_id: 1, season_name: '3s', league_type: 'threes' },
        { season_id: 2, season_name: '6s', league_type: 'sixes' },
      ] },
      { match: /SELECT DISTINCT sr.team_id/, all: (_userId, sid) => sid === 1 ? [{ team_id: 2 }, { team_id: 4 }] : [] },
      { match: /SELECT p.name FROM season_rosters/, all: () => [{ name: 'Rostered' }] },
      { match: /FROM award_ballots b/, all: () => [{ award_key: 'hart', is_open: 1, name: 'Hart' }] },
      { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1 }) },
      { match: /FROM seasons WHERE/, get: sid => ({ id: sid, is_active: active ? 1 : 0, is_playoff: 0 }) },
      { match: /FROM game_player_stats gps/, all: () => [
        { player_name: 'Mine', position: 'C', team_id: 4, gp: 3 },
        { player_name: 'Rostered', position: 'C', team_id: 9, gp: 3 },
        { player_name: 'Other', position: 'C', team_id: 3, gp: 3 },
      ] },
      { match: /INSERT INTO award_votes/, get: (...args) => { votes.push(args); return { id: 1 }; } },
    ];
    const routes = setup(handlers);
    let r = res();
    await routes['get /api/manager/voting']({ userId: 5 }, r);
    assert.deepStrictEqual(r.body.ballots.map(b => b.league_type), ['threes', 'sixes']);
    const req = { userId: 5, params: { seasonId: '1', awardKey: 'hart' } };
    r = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](req, r);
    assert.strictEqual(r.body.candidates.find(c => c.player_name === 'Mine').can_vote, false);
    assert.strictEqual(r.body.candidates.find(c => c.player_name === 'Rostered').can_vote, false);
    for (const player_name of ['Mine', 'Rostered']) {
      r = res();
      await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...req, body: { player_name } }, r);
      assert.strictEqual(r.code, 403);
    }
    for (const seasonId of ['1', '2']) {
      r = res();
      await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...req, params: { ...req.params, seasonId }, body: { player_name: 'Other' } }, r);
      assert.strictEqual(r.code, 200);
    }
    assert.strictEqual(votes[0][3], 2);
    assert.strictEqual(votes[1][3], null);
    active = false;
    r = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...req, body: { player_name: 'Other' } }, r);
    assert.strictEqual(r.code, 200);
    active = true;
    currentRole = null;
    r = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...req, body: { player_name: 'Other' } }, r);
    assert.strictEqual(r.code, 403);
  }
});

test('owner session cannot grant voting access to a different player account', async () => {
  const routes = {};
  const app = {};
  for (const method of ['get', 'post', 'delete']) app[method] = (path, ...fns) => { routes[`${method} ${path}`] = fns; };
  const db = { prepare: () => ({ get: async () => undefined, all: async () => [] }) };
  register(app, {
    db,
    requireOwner: async (req, _res, next) => { req.adminSession = { userId: 7 }; next(); },
    requirePlayer: (req, _res, next) => { req.userId = 8; next(); },
  });
  const [viewer, list] = routes['get /api/manager/voting'];
  const req = { headers: { 'x-admin-token': 'owner', 'x-player-token': 'player' } };
  const response = res();
  await viewer(req, response, () => {});
  await list(req, response);
  assert.notStrictEqual(req.isAdmin, true);
  assert.strictEqual(response.body.eligible, false);
});

test('top five include own team after minimum games, and only eligible candidates can receive a vote', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    player_name: `Player ${i}`, position: 'C', team_id: i === 0 ? 2 : 3,
    gp: i === 1 ? 2 : 10, goals: 8 - i, assists: 0,
  }));
  const handlers = [
    { match: /FROM season_rosters sr\s+JOIN players p ON p.id = sr.player_id\s+JOIN seasons/, all: () => [{ season_id: 1, team_id: 2, role: 'owner' }] },
    { match: /SELECT p.name FROM season_rosters/, all: () => [] },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1, min_gp_override: null }) },
    { match: /FROM award_vote_defaults/, get: () => ({ min_gp: 5, closes_at: null }) },
    { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) },
    { match: /FROM game_player_stats gps/, all: () => rows },
  ];
  const routes = setup(handlers);
  const req = { userId: 5, params: { seasonId: '1', awardKey: 'hart' } };
  const r = res();
  await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](req, r);
  assert.deepStrictEqual(r.body.candidates.map(c => c.player_name), ['Player 0', 'Player 2', 'Player 3', 'Player 4', 'Player 5']);
  assert.strictEqual(r.body.candidates[0].can_vote, false);
  assert.strictEqual(r.body.candidates[1].can_vote, true);
  const rejected = res();
  await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...req, body: { player_name: 'Player 7' } }, rejected);
  assert.strictEqual(rejected.code, 400);
});

test('vote is immutable until an admin removes it, then can be cast again', async () => {
  let vote = null;
  const handlers = [
    { match: /FROM season_rosters sr\s+JOIN players p ON p.id = sr.player_id\s+JOIN seasons/, all: () => [{ season_id: 1, team_id: 2, role: 'owner' }] },
    { match: /SELECT p.name FROM season_rosters/, all: () => [] },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1 }) },
    { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) },
    { match: /FROM game_player_stats gps/, all: () => [{ player_name: 'Other', position: 'C', team_id: 3, gp: 3 }] },
    { match: /INSERT INTO award_votes/, get: () => { if (vote) return undefined; vote = { id: 8 }; return vote; } },
    { match: /DELETE FROM award_votes WHERE season_id = \? AND award_key = \? AND id = \?/, get: (_sid, _key, id) => {
      if (!vote || id !== vote.id) return undefined;
      const removed = vote; vote = null; return removed;
    } },
  ];
  const routes = setup(handlers);
  const req = { userId: 5, params: { seasonId: '1', awardKey: 'hart' }, body: { player_name: 'Other' } };
  const post = routes['post /api/manager/voting/:seasonId/:awardKey'];
  let r = res(); await post(req, r); assert.strictEqual(r.code, 200);
  r = res(); await post(req, r); assert.strictEqual(r.code, 409);
  assert.strictEqual(routes['delete /api/manager/voting/:seasonId/:awardKey'], undefined);
  r = res(); await routes['delete /api/admin/award-votes/season/:seasonId/:awardKey/vote/:voteId']({ params: { ...req.params, voteId: '8' } }, r);
  assert.strictEqual(r.code, 200);
  r = res(); await post(req, r); assert.strictEqual(r.code, 200);
});

test('season defaults apply unless individual rules override them', async () => {
  const seat = { season_id: 1, season_name: 'S', team_id: 2, role: 'owner' };
  const future = new Date(Date.now() + 86400000).toISOString();
  const past = new Date(Date.now() - 86400000).toISOString();
  const routes = setup([
    { match: /FROM season_rosters sr/, all: () => [seat] },
    { match: /FROM award_vote_defaults/, get: () => ({ min_gp: 12, closes_at: past }) },
    { match: /FROM award_ballots b/, all: () => [
      { award_key: 'hart', is_open: 1, name: 'Hart', min_gp_override: null, closes_at_override: null },
      { award_key: 'norris', is_open: 1, name: 'Norris', min_gp_override: 0, closes_at_override: future },
    ] },
  ]);
  const r = res();
  await routes['get /api/manager/voting']({ userId: 5 }, r);
  const [hart, norris] = r.body.ballots[0].awards;
  assert.strictEqual(hart.min_gp, 12); assert.strictEqual(hart.is_open, false);
  assert.strictEqual(norris.min_gp, 0); assert.strictEqual(norris.is_open, true);
});

test('owner candidates are ranked before choosing the top five', async () => {
  const owners = Array.from({ length: 6 }, (_, i) => ({ player_name: `Owner ${i}`, team_name: `Team ${i}`, team_id: i + 1, role: 'owner', transactions: 0 }));
  const routes = setup([
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 1 }) },
    { match: /FROM seasons WHERE/, get: () => ({ id: 1 }) },
    { match: /FROM games\s+WHERE season_id/, all: () => [{ home_team_id: 6, away_team_id: 1, home_score: 2, away_score: 0 }] },
    { match: /SELECT p.name AS player_name/, all: () => owners },
  ]);
  const r = res();
  await routes['get /api/manager/voting/:seasonId/:awardKey/candidates']({ isAdmin: true, params: { seasonId: '1', awardKey: 'jack_adams' } }, r);
  assert.strictEqual(r.body.candidates.length, 5);
  assert.strictEqual(r.body.candidates[0].player_name, 'Owner 5');
  assert.ok(r.body.candidates.every(c => c.can_vote));
});

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('manager sees inactive seasons with open voting in PostgreSQL', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE seasons (id int, name text, league_type text, is_playoff int, parent_season_id int, is_disabled int, is_active int) ON COMMIT DROP;
      CREATE TEMP TABLE users (id int, role text, discord_id text) ON COMMIT DROP;
      CREATE TEMP TABLE players (id int, name text, user_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_rosters (player_id int, season_id int, team_id int, role text) ON COMMIT DROP;
      CREATE TEMP TABLE teams (id int, name text) ON COMMIT DROP;
      CREATE TEMP TABLE award_ballots (season_id int, award_key text, is_open int, min_gp_override int, closes_at_override timestamptz) ON COMMIT DROP;
      CREATE TEMP TABLE award_vote_defaults (season_id int, min_gp int, closes_at timestamptz) ON COMMIT DROP;
      CREATE TEMP TABLE award_defs (key text, name text, image_url text) ON COMMIT DROP;
      CREATE TEMP TABLE award_votes (season_id int, award_key text, voter_user_id int, player_name text, candidate_type text) ON COMMIT DROP;
      INSERT INTO seasons VALUES (1,'Old season','sixes',0,NULL,0,0), (2,'Active season','sixes',0,NULL,0,1);
      INSERT INTO users VALUES (5,'moderator',NULL);
      INSERT INTO award_defs VALUES ('hart','Hart',NULL);
      INSERT INTO award_ballots VALUES (1,'hart',1,NULL,NULL), (2,'hart',0,NULL,NULL);
    `);
    const db = { prepare(sql) {
      let n = 0;
      const converted = sql.replace(/\?/g, () => `$${++n}`);
      return {
        get: async (...args) => (await client.query(converted, args)).rows[0],
        all: async (...args) => (await client.query(converted, args)).rows,
      };
    } };
    const routes = {}, app = {};
    for (const method of ['get', 'post', 'delete']) app[method] = (path, ...fns) => { routes[`${method} ${path}`] = fns.at(-1); };
    register(app, { db, requireOwner: () => {}, requirePlayer: () => {} });
    const r = res();
    await routes['get /api/manager/voting']({ userId: 5 }, r);
    assert.deepStrictEqual(r.body.ballots.map(b => b.season_name), ['Old season']);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('finalization persists closed ballots and winners together in PostgreSQL', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE seasons (id int) ON COMMIT DROP;
      CREATE TEMP TABLE award_ballots (season_id int, award_key text, is_open int) ON COMMIT DROP;
      CREATE TEMP TABLE award_votes (season_id int, award_key text, player_name text) ON COMMIT DROP;
      CREATE TEMP TABLE season_awards (season_id int, award_key text, player_name text, notes text) ON COMMIT DROP;
      INSERT INTO seasons VALUES (1), (2);
      INSERT INTO award_ballots VALUES (1,'hart',1), (1,'norris',1), (1,'selke',1), (2,'hart',1);
      INSERT INTO award_votes VALUES (1,'hart','A'),(1,'hart','A'),(1,'hart','B'),
        (1,'norris','C'),(1,'norris','D'),(2,'hart','Other');
      INSERT INTO season_awards VALUES (1,'hart','Old','old'),(1,'selke','Keep','existing'),(2,'hart','Other','existing');
    `);
    const db = { prepare(sql) {
      let n = 0;
      const converted = sql.replace(/\?/g, () => `$${++n}`);
      return {
        get: async (...args) => (await client.query(converted, args)).rows[0],
        all: async (...args) => (await client.query(converted, args)).rows,
        run: async (...args) => client.query(converted, args),
      };
    } };
    db.transaction = fn => fn(db);
    const routes = {}, app = {};
    for (const method of ['get', 'post', 'delete']) app[method] = (path, ...fns) => { routes[`${method} ${path}`] = fns.at(-1); };
    register(app, { db, requireOwner: () => {}, requirePlayer: () => {} });
    const r = res();
    await routes['post /api/admin/award-votes/season/:seasonId/finalize']({ params: { seasonId: '1' } }, r);
    assert.strictEqual(r.body.closed, 3);
    const ballots = (await client.query('SELECT season_id, is_open FROM award_ballots ORDER BY season_id, award_key')).rows;
    assert.deepStrictEqual(ballots.map(b => b.is_open), [0, 0, 0, 1]);
    const awards = (await client.query('SELECT season_id, award_key, player_name, notes FROM season_awards ORDER BY season_id, award_key, player_name')).rows;
    assert.deepStrictEqual(awards.map(a => [a.season_id, a.award_key, a.player_name, a.notes]), [
      [1, 'hart', 'A', '66.7% of votes'], [1, 'norris', 'C', '50% of votes'],
      [1, 'norris', 'D', '50% of votes'], [1, 'selke', 'Keep', 'existing'], [2, 'hart', 'Other', 'existing'],
    ]);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('Jim Gregory migration updates the old default but preserves custom award names', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const source = require('fs').readFileSync(require.resolve('../db.js'), 'utf8');
  const migration = source.match(/pool\.query\("(UPDATE award_defs SET name = 'Jim Gregory Award'[^"]+)"\)/);
  assert.ok(migration);
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE award_defs (key text, name text, description text) ON COMMIT DROP');
    await client.query("INSERT INTO award_defs VALUES ('jack_adams', 'Jack Adams Award', 'Best Coach')");
    await client.query(migration[1]);
    let rows = (await client.query('SELECT name, description FROM award_defs')).rows;
    assert.deepStrictEqual(rows, [{ name: 'Jim Gregory Award', description: 'GM of the Year' }]);
    await client.query("UPDATE award_defs SET name = 'Custom Award', description = 'Custom description'");
    await client.query(migration[1]);
    rows = (await client.query('SELECT name, description FROM award_defs')).rows;
    assert.deepStrictEqual(rows, [{ name: 'Custom Award', description: 'Custom description' }]);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('awards separate goalie and skater games, stats, eligibility and vote choices', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE seasons (id int, is_playoff int, parent_season_id int, league_type text, name text, is_active int, sort_order int DEFAULT 0, is_disabled int DEFAULT 0) ON COMMIT DROP;
      CREATE TEMP TABLE games (id int, season_id int, playoff_series_id int, status text, home_team_id int,
        away_team_id int, home_score int, away_score int, is_overtime int) ON COMMIT DROP;
      CREATE TEMP TABLE teams (id int, name text) ON COMMIT DROP;
      CREATE TEMP TABLE users (id int, username text, role text, discord_id text) ON COMMIT DROP;
      CREATE TEMP TABLE players (id int, name text, user_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_rosters (player_id int, season_id int, team_id int, role text) ON COMMIT DROP;
      CREATE TEMP TABLE settings (key text, value text) ON COMMIT DROP;
      CREATE TEMP TABLE playoffs (id int, season_id int, playoff_season_id int) ON COMMIT DROP;
      CREATE TEMP TABLE playoff_series (id int, playoff_id int, round_number int, series_number int, high_seed_id int, low_seed_id int, winner_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_player_stats (season_id int, player_name text, games_played int) ON COMMIT DROP;
      CREATE TEMP TABLE award_ballots (season_id int, award_key text, is_open int, min_gp_override int, closes_at_override timestamptz) ON COMMIT DROP;
      CREATE TEMP TABLE award_vote_defaults (season_id int, min_gp int, closes_at timestamptz) ON COMMIT DROP;
      CREATE TEMP TABLE award_votes (id serial, season_id int, award_key text, voter_user_id int, voter_team_id int,
        player_name text, candidate_type text, UNIQUE (season_id, award_key, voter_user_id)) ON COMMIT DROP;
      CREATE TEMP TABLE game_player_stats (game_id int, team_id int, player_name text, position text,
        goals int, assists int, plus_minus int, pim int, shots int, pp_goals int, gwg int, penalties_drawn int,
        hits int, blocked_shots int, takeaways int, giveaways int, interceptions int, deflections int,
        faceoff_wins int, faceoff_losses int, saves int, shots_against int, goals_against int, shutouts int,
        goalie_wins int, goalie_otw int, goalie_losses int, goalie_otl int) ON COMMIT DROP;
      INSERT INTO seasons (id, is_playoff, parent_season_id, league_type, name, is_active) VALUES (1, 0, NULL, 'threes', 'Season', 1), (2, 1, 1, 'threes', 'Playoffs', 1);
      INSERT INTO teams VALUES (1, 'Team');
      INSERT INTO users VALUES (7, 'Admin', NULL, NULL), (8, 'Moderator', 'moderator', NULL);
      INSERT INTO games VALUES
        (1,1,NULL,'complete',1,2,2,1,0), (2,1,NULL,'complete',1,2,2,1,0),
        (3,1,NULL,'complete',1,2,2,1,0), (4,1,NULL,'complete',1,2,2,1,0),
        (5,2,NULL,'complete',1,2,2,1,0), (6,2,NULL,'complete',1,2,2,1,0);
      INSERT INTO game_player_stats (game_id, team_id, player_name, position, saves, shots_against, goals_against, goalie_wins, goals) VALUES
        (1,1,'Dual','G',9,10,1,1,0), (2,1,'Dual','G',8,10,2,1,0), (3,1,'Dual','g',10,10,0,1,0),
        (1,1,'Dual','C',99,99,99,0,2), (4,1,'Dual','C',99,99,99,0,3), (4,1,'Skater','C',0,0,0,0,1),
        (5,1,'Dual','G',8,10,2,1,0), (6,1,'Dual','C',0,0,0,0,4);
      INSERT INTO award_ballots VALUES (1, 'vezina', 1, 3, NULL), (1, 'hart', 1, 2, NULL);
    `);
    const db = { prepare(sql) {
      let n = 0;
      const converted = sql.replace(/\?/g, () => `$${++n}`);
      return {
        get: async (...args) => (await client.query(converted, args)).rows[0],
        all: async (...args) => (await client.query(converted, args)).rows,
      };
    } };
    db.transaction = fn => fn(db);
    const routes = {}, app = {};
    for (const method of ['get', 'post', 'delete']) app[method] = (path, ...fns) => { routes[`${method} ${path}`] = fns.at(-1); };
    register(app, { db, requireOwner: () => {}, requirePlayer: () => {} });
    const request = { isAdmin: true, params: { seasonId: '1', awardKey: 'vezina' } };
    let response = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](request, response);
    assert.strictEqual(response.body.candidates.length, 1);
    const candidate = response.body.candidates[0];
    assert.strictEqual(candidate.player_name, 'Dual');
    assert.strictEqual(candidate.stats.gp, 3);
    assert.strictEqual(candidate.stats.saves, 27);
    assert.strictEqual(candidate.stats.shots_against, 30);
    assert.strictEqual(candidate.stats.gaa, 1);
    const mixed = await candidatesFor(db, { id: 1 }, 'ted_lindsay');
    const goalie = mixed.find(c => c.player_name === 'Dual' && c.candidate_type === 'goalie');
    const skater = mixed.find(c => c.player_name === 'Dual' && c.candidate_type === 'skater');
    assert.strictEqual(goalie.gp, 3);
    assert.strictEqual(goalie.stats.saves, 27);
    assert.strictEqual(skater.gp, 2);
    assert.strictEqual(skater.stats.goals, 5);
    assert.strictEqual((await candidatesFor(db, { id: 1 }, 'lady_byng')).find(c => c.player_name === 'Dual').gp, 2);
    assert.strictEqual((await candidatesFor(db, { id: 1, league_type: 'threes' }, 'calder')).find(c => c.player_name === 'Dual').gp, 2);
    await client.query(`
      INSERT INTO playoffs VALUES (1,1,2);
      INSERT INTO playoff_series VALUES
        (1,1,1,1,1,3,1), (2,1,1,2,2,4,NULL);
      INSERT INTO teams VALUES (2, 'Other finalist'), (3, 'Eliminated team');
      INSERT INTO games VALUES (7,2,NULL,'complete',3,4,2,1,0), (8,2,NULL,'complete',1,2,2,1,0);
      INSERT INTO game_player_stats (game_id, team_id, player_name, position, goals) VALUES
        (7,3,'Eliminated','C',10), (7,3,'Dual','C',9), (8,2,'Finalist','C',1);
      INSERT INTO award_ballots VALUES (1, 'conn_smythe', 1, 0, NULL);
    `);
    assert.deepStrictEqual(await candidatesFor(db, { id: 1 }, 'conn_smythe'), []);
    await client.query('UPDATE playoff_series SET winner_id = 2 WHERE id = 2');
    const projected = await candidatesFor(db, { id: 1 }, 'conn_smythe');
    assert.strictEqual(projected.some(c => c.player_name === 'Eliminated'), false);
    assert.strictEqual(projected.some(c => c.player_name === 'Finalist'), true);
    const playoff = projected.filter(c => c.player_name === 'Dual');
    assert.strictEqual(playoff.length, 2);
    assert.strictEqual(playoff.find(c => c.candidate_type === 'goalie').stats.gp, 1);
    assert.strictEqual(playoff.find(c => c.candidate_type === 'skater').stats.goals, 4);
    const conn = { isAdmin: true, userId: 7, params: { seasonId: '1', awardKey: 'conn_smythe' } };
    response = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...conn, body: { player_name: 'Eliminated', candidate_type: 'skater' } }, response);
    assert.strictEqual(response.code, 400);
    await client.query('INSERT INTO playoff_series VALUES (3,1,2,1,1,2,NULL)');
    assert.strictEqual((await candidatesFor(db, { id: 1 }, 'conn_smythe')).filter(c => c.player_name === 'Dual').length, 2);
    await client.query('UPDATE playoff_series SET low_seed_id = NULL WHERE id = 3');
    assert.deepStrictEqual(await candidatesFor(db, { id: 1 }, 'conn_smythe'), []);
    await client.query('UPDATE playoff_series SET low_seed_id = 2 WHERE id = 3');
    const hart = { isAdmin: true, userId: 7, params: { seasonId: '1', awardKey: 'hart' } };
    response = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](hart, response);
    assert.deepStrictEqual(response.body.candidates.filter(c => c.player_name === 'Dual').map(c => c.candidate_type).sort(), ['goalie', 'skater']);
    response = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...hart, body: { player_name: 'Dual' } }, response);
    assert.strictEqual(response.code, 400);
    response = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...hart, body: { player_name: 'Dual', candidate_type: 'skater' } }, response);
    assert.strictEqual(response.body.candidate_type, 'skater');
    assert.strictEqual((await client.query('SELECT candidate_type FROM award_votes')).rows[0].candidate_type, 'skater');
    await client.query("UPDATE award_ballots SET min_gp_override = 3 WHERE award_key = 'hart'");
    response = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](hart, response);
    assert.deepStrictEqual(response.body.candidates.filter(c => c.player_name === 'Dual').map(c => c.candidate_type), ['goalie']);
    await client.query('UPDATE award_ballots SET min_gp_override = 4');
    response = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](request, response);
    assert.deepStrictEqual(response.body.candidates, []);
    await client.query(`
      INSERT INTO players VALUES (8, 'Moderator', 8);
      INSERT INTO season_rosters VALUES (8, 1, 1, NULL);
      UPDATE award_ballots SET min_gp_override = 0 WHERE award_key = 'conn_smythe';
    `);
    const moderator = { userId: 8, params: { seasonId: '1', awardKey: 'conn_smythe' } };
    response = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](moderator, response);
    assert.strictEqual(response.body.candidates.find(c => c.player_name === 'Dual').can_vote, false);
    assert.strictEqual(response.body.candidates.find(c => c.player_name === 'Finalist').can_vote, true);
    response = res();
    await routes['post /api/manager/voting/:seasonId/:awardKey']({ ...moderator, body: { player_name: 'Finalist', candidate_type: 'skater' } }, response);
    assert.strictEqual(response.code, 200);
    await client.query("UPDATE users SET role = NULL WHERE id = 8");
    response = res();
    await routes['get /api/manager/voting/:seasonId/:awardKey/candidates'](moderator, response);
    assert.strictEqual(response.code, 403);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('manager labels only duplicated candidates and records the selected role', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  let listener, submitted;
  const root = { innerHTML: '', addEventListener: (_name, fn) => { listener = fn; } };
  const response = body => ({ ok: true, json: async () => body });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const fetch = async (url, opts) => {
    if (opts.method === 'POST') {
      submitted = JSON.parse(opts.body);
      return response({ player_name: submitted.player_name, candidate_type: submitted.candidate_type });
    }
    if (url.endsWith('/candidates')) return response({ candidates: [
      { player_name: 'Dual', candidate_type: 'goalie', stats: {} },
      { player_name: 'Dual', candidate_type: 'skater', stats: {} },
      { player_name: 'Single', candidate_type: 'skater', can_vote: false, stats: {} },
    ], columns: [] });
    return response({ eligible: true, ballots: [{ season_id: 1, season_name: 'S', awards: [
      { key: 'hart', name: 'Hart', is_open: true },
    ] }] });
  };
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '..', 'public', 'manager.js'), 'utf8'), {
    document: { getElementById: () => root }, localStorage: { getItem: () => 'token' }, fetch, alert: () => {},
  });
  await tick();
  listener({ target: { closest: () => ({ dataset: { load: '1:hart' }, hasAttribute: () => false }) } });
  await tick();
  assert.match(root.innerHTML, /Dual \(Goalie\)/);
  assert.match(root.innerHTML, /Dual \(Skater\)/);
  assert.doesNotMatch(root.innerHTML, /Single \(Skater\)/);
  assert.match(root.innerHTML, /<td>Single<\/td>.*?Your team<\/td><\/tr>/);
  assert.doesNotMatch(root.innerHTML, /data-player="Single"/);
  assert.strictEqual((root.innerHTML.match(/data-vote=/g) || []).length, 2);
  listener({ target: { closest: () => ({ dataset: { vote: '1:hart', player: 'Dual', candidateType: 'skater' }, hasAttribute: () => false }) } });
  await tick();
  assert.deepStrictEqual(submitted, { player_name: 'Dual', candidate_type: 'skater' });
  assert.match(root.innerHTML, /Your vote: <strong>Dual \(Skater\)<\/strong>/);
  assert.strictEqual((root.innerHTML.match(/class="picked"/g) || []).length, 1);
});

test('manager switches only among available leagues and preserves selection on refresh', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  let listener;
  const root = { innerHTML: '', addEventListener: (_name, fn) => { listener = fn; } };
  let ballots = [
    { season_id: 1, season_name: 'Three season', league_type: 'threes', role: 'moderator', awards: [{ key: 'hart', name: 'Hart', is_open: true }] },
    { season_id: 2, season_name: 'Six season', league_type: 'sixes', awards: [] },
  ];
  const fetch = async () => ({ ok: true, json: async () => ({ eligible: true, is_admin: true, ballots }) });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '..', 'public', 'manager.js'), 'utf8'), {
    document: { getElementById: () => root },
    localStorage: { getItem: key => key === 'ehl_league_type' ? 'threes' : 'token' },
    fetch, alert: () => {},
  });
  await tick();
  assert.match(root.innerHTML, /data-league="threes" aria-pressed="true"/);
  assert.match(root.innerHTML, /Three season/);
  assert.match(root.innerHTML, /Moderator/);
  assert.doesNotMatch(root.innerHTML, /Six season/);
  listener({ target: { closest: () => ({ dataset: { league: 'sixes' }, hasAttribute: () => false }) } });
  assert.match(root.innerHTML, /data-league="sixes" aria-pressed="true"/);
  assert.match(root.innerHTML, /Six season/);
  assert.match(root.innerHTML, /No votes set up for this season/);
  assert.doesNotMatch(root.innerHTML, /Three season/);
  listener({ target: { closest: () => ({ dataset: {}, hasAttribute: () => true }) } });
  await tick();
  assert.match(root.innerHTML, /data-league="sixes" aria-pressed="true"/);
  ballots = [ballots[0]];
  listener({ target: { closest: () => ({ dataset: {}, hasAttribute: () => true }) } });
  await tick();
  assert.match(root.innerHTML, /Three season/);
  assert.doesNotMatch(root.innerHTML, /data-league=/);
  ballots = [{ season_id: 2, season_name: 'Six season', league_type: 'sixes', awards: [] }];
  listener({ target: { closest: () => ({ dataset: {}, hasAttribute: () => true }) } });
  await tick();
  assert.match(root.innerHTML, /Six season/);
  assert.doesNotMatch(root.innerHTML, /data-league=/);
});

test('admin tallies both roles for the player while retaining each vote role', async () => {
  const routes = setup([
    { match: /SELECT id, name, is_active FROM seasons/, get: () => ({ id: 1, name: 'S', is_active: 1 }) },
    { match: /SELECT key, name FROM award_defs/, all: () => [{ key: 'hart', name: 'Hart' }] },
    { match: /FROM award_votes v/, all: () => [
      { id: 1, award_key: 'hart', player_name: 'Dual', candidate_type: 'goalie', username: 'A' },
      { id: 2, award_key: 'hart', player_name: 'Dual', candidate_type: 'skater', username: 'B' },
      { id: 3, award_key: 'hart', player_name: 'Dual', candidate_type: null, username: 'C' },
    ] },
    { match: /COUNT\(DISTINCT p.user_id\)/, get: () => ({ n: 3 }) },
  ]);
  const r = res();
  await routes['get /api/admin/award-votes/season/:seasonId']({ params: { seasonId: '1' } }, r);
  const tally = r.body.awards.find(a => a.key === 'hart').tally;
  assert.strictEqual(tally.length, 1);
  assert.strictEqual(tally[0].votes, 3);
  assert.deepStrictEqual(tally[0].voters.map(v => v.candidate_type), ['goalie', 'skater', null]);
});

test('saving blank overrides restores inheritance without changing ballot status', async () => {
  const handlers = [
    { match: /SELECT id FROM seasons/, get: () => ({ id: 1 }) },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 0, min_gp_override: 8, closes_at_override: '2030-01-01T00:00:00Z' }) },
    { match: /FROM award_vote_defaults/, get: () => ({ min_gp: 3 }) },
  ];
  const routes = setup(handlers);
  const r = res();
  await routes['post /api/admin/award-votes/season/:seasonId']({
    params: { seasonId: '1' }, body: { award_key: 'hart', min_gp: null, closes_at: null },
  }, r);
  assert.strictEqual(r.code, 200);
  const write = handlers.runs.find(x => /INSERT INTO award_ballots/.test(x[0]));
  assert.deepStrictEqual(write[1], [1, 'hart', 0, null, null]);
});

test('default changes are season-scoped and reopening preserves award overrides', async () => {
  const handlers = [
    { match: /SELECT id FROM seasons/, get: () => ({ id: 1 }) },
    { match: /FROM award_ballots WHERE/, get: () => ({ is_open: 0, min_gp_override: 8, closes_at_override: '2030-01-01T00:00:00Z' }) },
    { match: /FROM award_vote_defaults/, get: () => ({ min_gp: 3 }) },
  ];
  const routes = setup(handlers);
  let r = res();
  await routes['post /api/admin/award-votes/season/:seasonId/defaults']({
    params: { seasonId: '1' }, body: { min_gp: 4, closes_at: null },
  }, r);
  assert.strictEqual(r.code, 200);
  assert.deepStrictEqual(handlers.runs[0][1], [1, 4, null]);
  r = res();
  await routes['post /api/admin/award-votes/season/:seasonId']({
    params: { seasonId: '1' }, body: { award_key: 'hart', open: true },
  }, r);
  assert.deepStrictEqual(handlers.runs[1][1], [1, 'hart', 1, 8, '2030-01-01T00:00:00.000Z']);
});

test('manager hides other vote buttons after voting and restores them on refresh', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  let voted = null, listener;
  const root = { innerHTML: '', addEventListener: (_name, fn) => { listener = fn; } };
  const response = body => ({ ok: true, json: async () => body });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const fetch = async (url, opts) => {
    if (opts.method === 'POST') { voted = 'A'; return response({ player_name: voted }); }
    if (url.endsWith('/candidates')) return response({ candidates: [
      { player_name: 'A', stats: {} }, { player_name: 'B', stats: {} },
    ], columns: [] });
    return response({ eligible: true, ballots: [{ season_id: 1, season_name: 'S', awards: [
      { key: 'hart', name: 'Hart', is_open: true, my_vote: voted },
    ] }] });
  };
  vm.runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '..', 'public', 'manager.js'), 'utf8'), {
    document: { getElementById: () => root }, localStorage: { getItem: () => 'token' }, fetch, alert: () => {},
  });
  await tick();
  listener({ target: { closest: () => ({ dataset: { load: '1:hart' }, hasAttribute: () => false }) } });
  await tick();
  assert.strictEqual((root.innerHTML.match(/data-vote=/g) || []).length, 2);
  listener({ target: { closest: () => ({ dataset: { vote: '1:hart', player: 'A' }, hasAttribute: () => false }) } });
  await tick();
  assert.strictEqual((root.innerHTML.match(/data-vote=/g) || []).length, 0);
  voted = null;
  listener({ target: { closest: () => ({ dataset: {}, hasAttribute: () => true }) } });
  await tick();
  listener({ target: { closest: () => ({ dataset: { load: '1:hart' }, hasAttribute: () => false }) } });
  await tick();
  assert.strictEqual((root.innerHTML.match(/data-vote=/g) || []).length, 2);
});
