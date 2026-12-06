const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const server = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const admin = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');

function response() {
  return { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.body = value; return this; } };
}

function setup(db) {
  const handlers = {};
  const c = vm.createContext({ db, console, requireOwner() {}, requirePlayer() {}, requireTeamRole: () => () => {},
    app: { get(path, ...args) { handlers[`GET ${path}`] = args.at(-1); }, post(path, ...args) { handlers[`POST ${path}`] = args.at(-1); } },
  });
  vm.runInContext(server.slice(server.indexOf('async function getActiveRosterSeason('), server.indexOf("app.post('/api/players/offers/:id/decline'")), c);
  return { c, handlers };
}

test('season limits are independent, validate input, and retain legacy defaults', async () => {
  const settings = new Map([['roster_limit_threes', '15']]), seasons = new Map([
    [1, { id: 1, league_type: 'threes' }], [2, { id: 2, league_type: 'threes' }],
    [3, { id: 3, league_type: 'sixes' }], [4, { id: 4, league_type: null }],
  ]);
  const db = { prepare(sql) { return {
    async all(...keys) { return keys.filter(k => settings.has(k)).map(key => ({ key, value: settings.get(key) })); },
    async get(id) { if (sql.includes('FROM seasons')) return seasons.get(Number(id)); throw Error(sql); },
    async run(key, value) { settings.set(key, value); },
  }; } };
  const { c, handlers } = setup(db);
  const read = async id => { const r = response(); await handlers['GET /api/admin/roster-limits']({ query: { season_id: id } }, r); return r; };
  const save = async body => { const r = response(); await handlers['POST /api/admin/roster-limits']({ body }, r); return r; };
  assert.equal((await read(1)).body.limit, 15);
  assert.equal((await read(3)).body.limit, 20);
  const untyped = response();
  await handlers['GET /api/admin/roster-limits']({ query: { season_id: 4, league_type: 'threes' } }, untyped);
  assert.equal(untyped.body.limit, 15);
  assert.equal((await save({ season_id: 4, limit: 9 })).statusCode, 200);
  assert.equal((await read(4)).body.limit, 9);
  assert.equal((await read(999)).statusCode, 404);
  assert.equal((await read('')).statusCode, 400);
  assert.equal((await save({ season_id: 1, limit: 2.5 })).statusCode, 400);
  assert.equal((await save({ season_id: 999, limit: 5 })).statusCode, 404);
  assert.equal((await save({ season_id: 1, limit: 10 })).statusCode, 200);
  assert.equal((await save({ season_id: 2, limit: 7 })).statusCode, 200);
  assert.equal((await read(1)).body.limit, 10);
  assert.equal((await read(2)).body.limit, 7);
  assert.equal((await read(3)).body.limit, 20);
  settings.set('roster_limit_season_1', 'invalid');
  await assert.rejects(() => c.getRosterLimit(1, 'threes'), /Invalid roster limit/);
});

test('signing offers and acceptance use the active season limit', async () => {
  const settings = new Map([['roster_limit_season_1', '5'], ['roster_limit_season_2', '2']]);
  let active = 2, count = 2;
  const writes = [];
  const db = { prepare(sql) { return {
    async all(...keys) { return keys.filter(k => settings.has(k)).map(key => ({ key, value: settings.get(key) })); },
    async get() {
      if (sql.includes('FROM seasons')) return active ? { id: active, league_type: 'threes' } : null;
      if (sql.includes('FROM teams')) return { league_type: 'threes' };
      if (sql.includes('COUNT(*)')) return { cnt: count };
      if (sql.includes('FROM users')) return { id: 2 };
      if (sql.includes('FROM signing_offers') && sql.includes('SELECT *')) return { id: 8, team_id: 3 };
      if (sql.includes('FROM players') || sql.includes('signing_offers')) return null;
      throw Error(sql);
    },
    async run(...args) { writes.push({ sql, args }); },
  }; } };
  const { c, handlers } = setup(db);
  let res = response();
  await handlers['POST /api/teams/:id/roster/offer']({ body: { user_id: 2 }, params: { id: 3 }, userId: 9 }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /max 2/);
  res = response();
  await handlers['POST /api/players/offers/:id/accept']({ params: { id: 8 }, userId: 9 }, res);
  assert.equal(res.statusCode, 400);
  assert.match(writes[0].sql, /declined/);
  active = 1;
  res = response();
  await handlers['POST /api/teams/:id/roster/offer']({ body: { user_id: 2 }, params: { id: 3 }, userId: 9 }, res);
  assert.equal(res.statusCode, 201);
  active = null;
  assert.equal(await c.rosterMaxForTeam(3), 12);
});

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;
test('season-specific limits persist independently in PostgreSQL', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE settings (key text PRIMARY KEY, value text NOT NULL) ON COMMIT DROP');
    await client.query('CREATE TEMP TABLE seasons (id integer PRIMARY KEY, league_type text, is_active integer) ON COMMIT DROP');
    await client.query("INSERT INTO seasons VALUES (1, 'threes', 0), (2, 'threes', 1)");
    const db = { prepare(sql) {
      let n = 0;
      const query = sql.replace(/\?/g, () => `$${++n}`);
      return {
        async all(...args) { return (await client.query(query, args)).rows; },
        async get(...args) { return (await client.query(query, args)).rows[0]; },
        async run(...args) { await client.query(query, args); },
      };
    } };
    const { c, handlers } = setup(db);
    for (const [season_id, limit] of [[1, 14], [2, 22], [1, 16]]) {
      const res = response();
      await handlers['POST /api/admin/roster-limits']({ body: { season_id, limit } }, res);
      assert.equal(res.statusCode, 200);
    }
    assert.equal(await c.getRosterLimit(1, 'threes'), 16);
    assert.equal(await c.getRosterLimit(2, 'threes'), 22);
    assert.equal((await c.getActiveRosterSeason('threes')).id, 2);
  } finally { await client.query('ROLLBACK'); await client.end(); }
});

test('admin switches season limits and ignores stale loads', async () => {
  const nodes = { 'roster-limits-status': {}, 'roster-limits-save': {}, 'roster-limit': {} };
  const requests = [];
  let resolveFirst;
  const c = vm.createContext({
    API: '/api', adminLeagueFilter: 'threes', adminHeaders: () => ({}), adminJsonHeaders: () => ({}),
    document: { getElementById: id => nodes[id] },
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url.includes('season_id=1&')) return new Promise(resolve => { resolveFirst = resolve; });
      return { ok: true, json: async () => ({ limit: 22 }) };
    },
  });
  vm.runInContext('let adminSeasonFilter = null;\n' +
    admin.slice(admin.indexOf('let rosterLimitsLoadVersion'), admin.indexOf('async function loadRoster()')), c);
  await c.loadRosterLimits();
  assert.match(nodes['roster-limits-status'].textContent, /Select a season/);
  vm.runInContext('adminSeasonFilter = 1', c);
  const first = c.loadRosterLimits();
  vm.runInContext('adminSeasonFilter = 2', c);
  await c.loadRosterLimits();
  resolveFirst({ ok: true, json: async () => ({ limit: 10 }) });
  await first;
  assert.equal(nodes['roster-limit'].value, 22);
  nodes['roster-limit'].value = '16';
  await c.saveRosterLimits({ preventDefault() {} });
  assert.deepEqual(JSON.parse(requests[2].options.body), { season_id: 2, limit: 16 });
  assert.match(nodes['roster-limits-status'].textContent, /saved/i);
  nodes['roster-limit'].value = '2.5';
  await c.saveRosterLimits({ preventDefault() {} });
  assert.equal(requests.length, 3);
  assert.match(nodes['roster-limits-status'].textContent, /whole number/);
});

test('team stats and page use the selected season limit', async () => {
  const settings = new Map([['roster_limit_season_1', '17'], ['roster_limit_season_2', '25']]);
  const db = { prepare(sql) { return {
    async get(id) {
      if (sql.includes('SELECT * FROM teams')) return { id: 14, name: 'Team', league_type: 'threes' };
      if (sql.includes('FROM seasons')) return { id: Number(id), league_type: 'threes' };
      return {};
    },
    async all(...args) {
      if (sql.includes('FROM settings')) return args.filter(k => settings.has(k)).map(key => ({ key, value: settings.get(key) }));
      return [];
    },
  }; } };
  const { c } = setup(db);
  let handler;
  c.app.get = (_path, fn) => { handler = fn; };
  c.SKATER_SELECT = ''; c.GOALIE_SELECT = ''; c.gameWinnerSql = () => 'winner';
  vm.runInContext(server.slice(server.indexOf("app.get('/api/teams/:id/stats'"), server.indexOf('// GET /api/teams/:id/seasons')), c);
  for (const [season, limit] of [[1, 17], [2, 25]]) {
    const res = response();
    await handler({ params: { id: 14 }, query: { season_id: season } }, res);
    assert.equal(res.body.rosterLimit, limit);
  }
  const team = fs.readFileSync(require.resolve('../public/team.js'), 'utf8').replace(/\binitTeamPage\(\);\s*$/, '');
  const nodes = { 'team-root': {}, 'team-skaters-root': {}, 'team-goalies-root': {} };
  const page = vm.createContext({
    URL, URLSearchParams, console, document: { getElementById: id => nodes[id] || null },
    window: { location: { search: '?id=14' } },
    fetch: async url => ({ ok: true, json: async () => url.includes('/stats')
      ? { team: { name: 'Team', league_type: 'threes' }, roster: [], skaterStats: [], goalieStats: [], recentGames: [], staff: [], transactions: [], upcoming: [], rosterLimit: 17 }
      : null }),
  });
  vm.runInContext(team, page);
  await page.loadTeamPage();
  assert.match(nodes['team-root'].innerHTML, /\(0\/17\)/);
});
