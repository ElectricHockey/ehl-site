const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Client } = require('pg');

const server = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const admin = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('bulk finalize refreshes the selected awards grid with vote percentage', async () => {
  const grid = { innerHTML: '' };
  let request, refreshes = 0;
  const ctx = vm.createContext({
    API: '/api', awardsTabData: {
      currentSeasonId: 7, awardDefs: [{ key: 'hart', name: 'Hart', description: 'MVP' }],
      seasonWinners: [{ award_key: 'hart', player_name: 'Winner', notes: '66.7% of votes' }],
      teamAwards: [],
    },
    document: { getElementById: () => grid }, escAttr: s => String(s ?? ''),
    confirm: () => true, showStatus() {},
    awardVoteRequest: async (...args) => { request = args; return { closed: 1, winners: [{}], no_votes: [] }; },
    loadAwardsTab: async () => { refreshes++; },
  });
  vm.runInContext(admin.slice(admin.indexOf('async function finalizeAwardVotes()'), admin.indexOf('function openAwardModal(')), ctx);
  await ctx.finalizeAwardVotes();
  assert.equal(request[0], '/api/admin/award-votes/season/7/finalize');
  assert.equal(refreshes, 1);
  ctx.renderAwardsGrid();
  assert.match(grid.innerHTML, /Winner/);
  assert.match(grid.innerHTML, /66\.7% of votes/);
});

test('player list includes stats-only names, searches and pages without duplicating names', async () => {
  const nodes = {
    'admin-player-search': { value: '' }, 'admin-player-limit': { value: '10' },
    'admin-player-page': {}, 'admin-player-prev': {}, 'admin-player-next': {},
  };
  const tbody = {};
  const ctx = vm.createContext({
    API: '/api', adminHeaders: () => ({}), escAttr: s => String(s ?? ''),
    document: { getElementById: id => nodes[id], querySelector: () => tbody, addEventListener() {} },
    fetch: async url => ({ ok: true, json: async () => url.endsWith('player-names')
      ? [' ALPHA ', 'Stats Only'] : Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: i === 0 ? 'Alpha' : `Player ${i}` })) }),
    _renderMergeOptions() {}, _refreshAdminGlobalSearchIfActive() {},
  });
  vm.runInContext('let _mergeNames = [];\n' + admin.slice(admin.indexOf('let adminPlayers = []'), admin.indexOf("document.getElementById('player-form').addEventListener")), ctx);
  assert.equal(await ctx.loadPlayers(), true);
  assert.match(nodes['admin-player-page'].textContent, /13 players/);
  assert.doesNotMatch(tbody.innerHTML, /Stats Only/);
  ctx.changeAdminPlayerPage(1);
  assert.match(tbody.innerHTML, /Stats Only/);
  assert.match(tbody.innerHTML, /Add record/);
  nodes['admin-player-search'].value = 'alpha';
  ctx.filterAdminPlayers();
  assert.match(nodes['admin-player-page'].textContent, /1 players/);
  assert.match(tbody.innerHTML, /Alpha/);
  assert.doesNotMatch(tbody.innerHTML, /Stats Only/);
  nodes['admin-player-search'].value = '';
  nodes['admin-player-limit'].value = '25';
  ctx.filterAdminPlayers();
  assert.match(tbody.innerHTML, /Stats Only/);
  assert.equal(nodes['admin-player-next'].disabled, true);
});

test('similar-name review finds duplicate, spelling and punctuation variants without merging', async () => {
  const nodes = {
    'admin-player-search': { value: '' }, 'admin-player-limit': { value: '10' },
    'admin-player-page': {}, 'admin-player-prev': {}, 'admin-player-next': {},
    'admin-player-duplicates': { hidden: true },
    'admin-player-duplicates-toggle': { setAttribute(key, value) { this[key] = value; } },
  };
  const ctx = vm.createContext({
    API: '/api', adminHeaders: () => ({}), escAttr: s => String(s ?? '').replace(/</g, '&lt;'),
    document: { getElementById: id => nodes[id], querySelector: () => ({}), addEventListener() {} },
    fetch: async url => ({ ok: true, json: async () => url.endsWith('player-names')
      ? ['ALPHA', 'Alpha', 'Bobby Jones', 'Roby Jones']
      : [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Bobby-Jones' }, { id: 3, name: 'HockeyFan' }] }),
    _renderMergeOptions() {}, _refreshAdminGlobalSearchIfActive() {},
  });
  vm.runInContext('let _mergeNames = [];\n' + admin.slice(admin.indexOf('let adminPlayers = []'), admin.indexOf("document.getElementById('player-form').addEventListener")), ctx);
  await ctx.loadPlayers();
  ctx.toggleSimilarPlayers();
  const html = nodes['admin-player-duplicates'].innerHTML;
  assert.match(html, /Alpha.*ID 1.*ALPHA.*statistics name/);
  assert.match(html, /Bobby-Jones.*Bobby Jones/);
  assert.match(html, /Bobby-Jones.*Roby Jones/);
  assert.match(html, /Select player to keep/);
  assert.match(html, /onclick="mergeSimilarPlayers\(0, this\)"/);
  assert.doesNotMatch(html, /HockeyFan/);
  assert.match(html, /different people/);
  assert.equal(nodes['admin-player-duplicates-toggle']['aria-expanded'], 'true');
  ctx.toggleSimilarPlayers();
  assert.equal(nodes['admin-player-duplicates'].hidden, true);
});

test('fast similar-name filtering preserves the original matching rules', () => {
  const ctx = vm.createContext({});
  vm.runInContext(admin.slice(admin.indexOf('function normalizedPlayerName'), admin.indexOf('function renderSimilarPlayers')), ctx);
  const names = ['Alpha', 'ALPHA', 'Alhpa', 'Alphab', 'Alpba', 'Alpha12', 'Alpha21', 'A-l-p-h-a', 'HockeyFan', 'HockeyFans', 'abcd', 'abdc', '😀Player', '😀Pl ayer'];
  const entries = names.map(name => ({ name }));
  const expected = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      if (ctx.similarPlayerNames(ctx.normalizedPlayerName(names[i]), ctx.normalizedPlayerName(names[j]))) expected.push(`${i}:${j}`);
    }
  }
  const actual = Array.from(ctx.findSimilarPlayers(entries), pair => `${entries.indexOf(pair[0])}:${entries.indexOf(pair[1])}`);
  assert.deepEqual(actual, expected);
});

test('roster conflict confirmation names the kept team and submits explicit consent', async () => {
  let prompt, request;
  const ctx = vm.createContext({
    API: '/api', adminJsonHeaders: () => ({}), document: { getElementById: () => ({ value: '1' }) },
    alert() {}, confirm: message => { prompt = message; return true; },
    fetch: async (_url, options) => { request = JSON.parse(options.body); return { ok: true, json: async () => ({ ok: true }) }; },
    loadPlayers: async () => true,
  });
  const start = admin.indexOf('async function mergeSimilarPlayers(');
  vm.runInContext(`let similarPlayerPairs = [[{id: 767, name: 'Eclipse x 90', is_rostered: 1, team_id: 7}, {id: 423, name: 'Eclipse I90I', is_rostered: 1, team_id: 32, team_name: 'Selected team'}]];\n` +
    admin.slice(start, admin.indexOf('function toggleSimilarPlayers()', start)), ctx);
  const button = {};
  await ctx.mergeSimilarPlayers(0, button);
  assert.match(prompt, /Selected team/);
  assert.match(prompt, /other current roster assignment will be removed/);
  assert.equal(request.accept_roster_conflict, true);
});

test('similar-name merge requires a choice and confirmation and sends the selected direction', async () => {
  const nodes = { 'similar-player-keep-0': { value: '' } };
  const requests = [], alerts = [];
  let confirmed = false, refreshes = 0;
  const ctx = vm.createContext({
    API: '/api', adminJsonHeaders: () => ({}), document: { getElementById: id => nodes[id] },
    alert: msg => alerts.push(msg), confirm: () => confirmed,
    fetch: async (_url, options) => { requests.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ ok: true }) }; },
    loadPlayers: async () => { refreshes++; return true; },
  });
  const start = admin.indexOf('async function mergeSimilarPlayers(');
  vm.runInContext(`let similarPlayerPairs = [[{id: 444, name: 'Same'}, {id: 811, name: 'Same'}]];\n` +
    admin.slice(start, admin.indexOf('function toggleSimilarPlayers()', start)), ctx);
  const button = { disabled: false };
  await ctx.mergeSimilarPlayers(0, button);
  assert.match(alerts.pop(), /Select/);
  nodes['similar-player-keep-0'].value = '1';
  await ctx.mergeSimilarPlayers(0, button);
  assert.equal(requests.length, 0);
  confirmed = true;
  await ctx.mergeSimilarPlayers(0, button);
  assert.deepEqual(requests[0], { source_name: 'Same', source_id: 444, target_name: 'Same', target_id: 811, accept_roster_conflict: false });
  assert.equal(refreshes, 1);
  assert.equal(button.disabled, false);
});

test('similar-player merge keeps the selected duplicate ID and transfers rosters atomically', async () => {
  const calls = [];
  const records = [{ id: 444, name: 'Same', user_id: null }, { id: 811, name: 'Same', user_id: null }];
  const tx = { prepare(sql) { return {
    all: async (...args) => {
      if (sql.includes('FROM players')) return records;
      throw new Error(sql);
    },
    get: async () => undefined,
    run: async (...args) => { calls.push({ sql, args }); },
  }; } };
  let handler;
  const context = vm.createContext({
    app: { post: (_path, _middleware, fn) => { handler = fn; } }, requireAdmin() {},
    db: { transaction: async fn => fn(tx) }, console,
  });
  const start = server.indexOf("app.post('/api/admin/merge-similar-players'");
  vm.runInContext(server.slice(start, server.indexOf("app.post('/api/admin/merge-players'", start)), context);
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ body: { source_name: 'Same', source_id: 444, target_name: 'Same', target_id: 811 } }, res);
  assert.equal(res.code, 200);
  assert.ok(calls.some(c => c.sql.startsWith('INSERT INTO season_rosters') && c.args.join(',') === '811,444'));
  assert.ok(calls.some(c => c.sql === 'DELETE FROM players WHERE id = ?' && c.args[0] === 444));
  assert.ok(!calls.some(c => c.sql.startsWith('UPDATE game_player_stats')));
});

test('similar-player merge refuses conflicting linked accounts before deleting records', async () => {
  const calls = [];
  const records = [{ id: 1, name: 'One', user_id: 9 }, { id: 2, name: 'Ones', user_id: 10 }];
  const tx = { prepare(sql) { return {
    all: async name => records.filter(p => p.name === name),
    run: async (...args) => calls.push({ sql, args }),
  }; } };
  let handler;
  const context = vm.createContext({ app: { post: (_p, _m, fn) => { handler = fn; } }, requireAdmin() {}, db: { transaction: fn => fn(tx) }, console });
  const start = server.indexOf("app.post('/api/admin/merge-similar-players'");
  vm.runInContext(server.slice(start, server.indexOf("app.post('/api/admin/merge-players'", start)), context);
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ body: { source_name: 'One', source_id: 1, target_name: 'Ones', target_id: 2 } }, res);
  assert.equal(res.code, 409);
  assert.match(res.body.error, /different linked accounts/);
  assert.equal(calls.length, 0);
});

test('similar-player merge normalizes a statistics-only name into the selected player', async () => {
  const calls = [];
  const tx = { prepare(sql) { return {
    all: async name => name === 'Player' ? [{ id: 2, name: 'Player' }] : [],
    get: async (...args) => sql.includes('UNION ALL') ? { player_name: args[0] } : undefined,
    run: async (...args) => calls.push({ sql, args }),
  }; } };
  let handler;
  const context = vm.createContext({ app: { post: (_p, _m, fn) => { handler = fn; } }, requireAdmin() {}, db: { transaction: fn => fn(tx) }, console });
  const start = server.indexOf("app.post('/api/admin/merge-similar-players'");
  vm.runInContext(server.slice(start, server.indexOf("app.post('/api/admin/merge-players'", start)), context);
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await handler({ body: { source_name: 'PLAYER', source_id: null, target_name: 'Player', target_id: 2 } }, res);
  assert.equal(res.code, 200);
  const updates = calls.find(c => c.sql.startsWith('WITH game_stats AS'));
  for (const table of ['game_player_stats', 'season_player_stats', 'season_awards', 'transactions']) {
    assert.ok(updates.sql.includes(`UPDATE ${table} SET player_name`));
  }
  assert.deepEqual(updates.args, ['Player', 'PLAYER', 'Player', 'PLAYER', 'Player', 'PLAYER', 'Player', 'PLAYER']);
  assert.ok(!calls.some(c => c.sql.startsWith('DELETE FROM players')));
});

test('similar-player merge preserves the chosen record and rolls back conflicts in PostgreSQL', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  const tx = { prepare(sql) {
    let n = 0;
    const query = sql.replace(/\?/g, () => `$${++n}`);
    return {
      get: async (...args) => (await client.query(query, args)).rows[0],
      all: async (...args) => (await client.query(query, args)).rows,
      run: async (...args) => client.query(query, args),
    };
  } };
  let handler;
  const ctx = vm.createContext({
    app: { post: (_p, _m, fn) => { handler = fn; } }, requireAdmin() {}, console,
    db: { transaction: async fn => {
      await client.query('SAVEPOINT merge_test');
      try { await fn(tx); await client.query('RELEASE SAVEPOINT merge_test'); }
      catch (error) { await client.query('ROLLBACK TO SAVEPOINT merge_test'); throw error; }
    } },
  });
  const start = server.indexOf("app.post('/api/admin/merge-similar-players'");
  vm.runInContext(server.slice(start, server.indexOf("app.post('/api/admin/merge-players'", start)), ctx);
  const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE players (id integer PRIMARY KEY, name text, user_id integer, team_id integer, is_rostered integer, position text, number integer, discord text, discord_id text);
      CREATE TEMP TABLE season_rosters (season_id integer, player_id integer, team_id integer, role text, UNIQUE (season_id, player_id));
      CREATE TEMP TABLE users (id integer, username text);
      CREATE TEMP TABLE game_player_stats (player_name text);
      CREATE TEMP TABLE season_player_stats (player_name text);
      CREATE TEMP TABLE season_awards (season_id integer, award_key text, player_name text, UNIQUE (season_id, award_key, player_name));
      CREATE TEMP TABLE transactions (player_name text);
      INSERT INTO players (id, name, is_rostered, team_id) VALUES (444, 'Same', 1, 7), (811, 'Same', 1, 8);
      INSERT INTO season_rosters VALUES (1, 444, 7, NULL), (2, 811, 8, NULL);
      INSERT INTO game_player_stats VALUES ('SAME'), ('Same');
    `);
    let res = response();
    await handler({ body: { source_name: 'Same', source_id: 444, target_name: 'Same', target_id: 811 } }, res);
    assert.equal(res.code, 409);
    res = response();
    await handler({ body: { source_name: 'Same', source_id: 444, target_name: 'Same', target_id: 811, accept_roster_conflict: true } }, res);
    assert.equal(res.code, 200);
    assert.deepEqual((await client.query('SELECT id FROM players')).rows.map(r => r.id), [811]);
    assert.equal((await client.query('SELECT team_id FROM players WHERE id = 811')).rows[0].team_id, 8);
    assert.deepEqual((await client.query('SELECT season_id, player_id FROM season_rosters ORDER BY season_id')).rows.map(r => [r.season_id, r.player_id]), [[1, 811], [2, 811]]);
    res = response();
    await handler({ body: { source_name: 'SAME', source_id: null, target_name: 'Same', target_id: 811 } }, res);
    assert.equal(res.code, 200);
    assert.deepEqual((await client.query('SELECT player_name FROM game_player_stats')).rows.map(r => r.player_name), ['Same', 'Same']);

    await client.query(`
      INSERT INTO players (id, name, team_id, is_rostered) VALUES (767, 'Eclipse x 90', 7, 1), (423, 'Eclipse I90I', 32, 1);
      INSERT INTO season_rosters VALUES (3, 767, 7, NULL), (4, 423, 32, NULL);
      INSERT INTO game_player_stats VALUES ('Eclipse x 90');
    `);
    res = response();
    await handler({ body: { source_name: 'Eclipse x 90', source_id: 767, target_name: 'Eclipse I90I', target_id: 423, accept_roster_conflict: true } }, res);
    assert.equal(res.code, 200);
    assert.equal((await client.query('SELECT team_id FROM players WHERE id = 423')).rows[0].team_id, 32);
    assert.equal((await client.query("SELECT player_name FROM game_player_stats WHERE player_name = 'Eclipse I90I'")).rowCount, 1);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM season_rosters WHERE player_id = 423')).rows[0].n, 2);

    await client.query("INSERT INTO players (id, name) VALUES (12, 'Other'); INSERT INTO season_awards VALUES (1, 'award', 'Same'), (1, 'award', 'Other')");
    res = response();
    await handler({ body: { source_name: 'Other', source_id: 12, target_name: 'Same', target_id: 811 } }, res);
    assert.equal(res.code, 409);
    assert.match(res.body.error, /duplicate award/);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM players WHERE id = 12')).rows[0].n, 1);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('adding a player refreshes and finds the saved player', async () => {
  const nodes = {
    'player-name': { value: ' New Player ' }, 'player-position': { value: 'C' },
    'player-number': { value: '12' }, 'player-discord': { value: '' },
    'player-discord-id': { value: '' }, 'player-form-message': { style: {} },
    'admin-player-search': { value: '' },
    'player-form': { addEventListener(_event, fn) { this.submit = fn; } },
  };
  let sent;
  const ctx = vm.createContext({
    API: '/api', adminJsonHeaders: () => ({}), document: { getElementById: id => nodes[id] },
    fetch: async (_url, options) => { sent = JSON.parse(options.body); return { ok: true }; },
    _addMergeOption() {}, loadPlayers: async () => true, loadTeams: async () => {}, loadRegPlayers: async () => {},
    alert(message) { assert.fail(message); },
  });
  const start = admin.indexOf("document.getElementById('player-form').addEventListener");
  vm.runInContext('let adminPlayerPage = 0;\n' + admin.slice(start, admin.indexOf('async function deletePlayer', start)), ctx);
  let reset = false;
  await nodes['player-form'].submit({ preventDefault() {}, target: { reset() { reset = true; } } });
  assert.equal(sent.name, 'New Player');
  assert.equal(sent.position, 'C');
  assert.equal(nodes['admin-player-search'].value, 'New Player');
  assert.match(nodes['player-form-message'].textContent, /saved/);
  assert.equal(reset, true);
});

test('player creation and tied scoring awards work with PostgreSQL', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  const db = {
    prepare(sql) {
      let n = 0;
      let query = sql.replace(/\?/g, () => `$${++n}`);
      if (/^\s*INSERT/i.test(query) && !/RETURNING/i.test(query)) query += ' RETURNING *';
      return {
        async get(...args) { return (await client.query(query, args)).rows[0]; },
        async all(...args) { return (await client.query(query, args)).rows; },
        async run(...args) { const result = await client.query(query, args); return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id }; },
      };
    },
  };
  const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE players (id integer GENERATED BY DEFAULT AS IDENTITY, name text, team_id integer, position text, number integer, is_rostered integer, discord text, discord_id text, user_id integer);
      CREATE TEMP TABLE users (id integer, username text, position text);
      CREATE TEMP TABLE seasons (id integer PRIMARY KEY);
      CREATE TEMP TABLE games (id integer, season_id integer, playoff_series_id integer, status text);
      CREATE TEMP TABLE game_player_stats (game_id integer, player_name text, position text, goals integer, assists integer);
      CREATE TEMP TABLE season_awards (season_id integer, award_key text, player_name text, notes text, UNIQUE (season_id, award_key, player_name));
      INSERT INTO seasons VALUES (1);
      INSERT INTO games VALUES (1,1,NULL,'complete'), (2,1,NULL,'complete'), (3,1,1,'complete');
      INSERT INTO game_player_stats VALUES
        (1,'Alpha','C',2,1), (2,' ALPHA ','C',1,1),
        (1,'Beta','C',3,2), (3,'Other','C',10,10),
        (1,'Goalie','G',5,5);
      INSERT INTO season_awards VALUES (1,'rocket_richard','Manual','chosen by admin'), (1,'art_ross','alpha','manually entered');
    `);
    let handler;
    const ctx = vm.createContext({ db, requireOwner() {}, app: { post(_path, _auth, fn) { handler = fn; } } });
    vm.runInContext(server.slice(server.indexOf("app.post('/api/players',"), server.indexOf("app.delete('/api/players/:id'")), ctx);
    let res = response();
    await handler({ body: { name: ' New Player ', position: 'C', number: '12' } }, res);
    assert.equal(res.code, 201);
    assert.equal(res.body.name, 'New Player');
    res = response();
    await handler({ body: { name: 'new player', merge: true, discord: 'example' } }, res);
    assert.equal(res.body.merged, true);
    assert.equal((await client.query('SELECT discord FROM players')).rows[0].discord, 'example');

    vm.runInContext(server.slice(server.indexOf("app.post('/api/admin/awards/season/:seasonId/auto-compute'"), server.indexOf('\n});', server.indexOf("app.post('/api/admin/awards/season/:seasonId/auto-compute'")) + 4), ctx);
    for (let i = 0; i < 2; i++) {
      res = response();
      await handler({ params: { seasonId: '1' }, body: { awards: ['rocket_richard', 'art_ross'] } }, res);
      assert.equal(res.body.errors.length, 0);
      assert.equal(res.body.computed.length, 4);
    }
    const result = await client.query('SELECT award_key, player_name, notes FROM season_awards ORDER BY award_key, player_name');
    assert.equal(result.rows.length, 5);
    assert.deepEqual(result.rows.filter(r => r.award_key === 'rocket_richard').map(r => r.player_name), ['Alpha', 'Beta', 'Manual']);
    assert.deepEqual(result.rows.filter(r => r.award_key === 'art_ross').map(r => r.player_name).sort(), ['Beta', 'alpha']);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
