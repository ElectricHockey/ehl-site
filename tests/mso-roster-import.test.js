const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const url = 'https://www.mystatsonline.com/hockey/visitor/league/standings/standings_hockey.aspx?IDLeague=73879&IDSeason=107768';
const select = '<select id="breadendcontent_ddlSeason"><option selected="selected" value="107768">Season 2</option></select>';
const standings = `${select}<table id="maincontent_standings_rptStandings_gvStandings_0">
  <tr><td><a href="../stats/team_hockey.aspx?IDLeague=73879&amp;IDSeason=107768&amp;IDTeam=4"><span class="standing_team_abbr">AAA</span><span class="standing_team_name">Team &amp; One</span></a></td></tr>
  </table><a href="../stats/team_hockey.aspx?IDLeague=73879&amp;IDSeason=107768&amp;IDTeam=99">unrelated</a>`;
const roster = `${select}<table id="maincontent_gvPlayerInfo">
  <tr><th></th><th>Players</th><th>Number</th><th>Positions</th></tr>
  <tr><td></td><td><a href="javascript:player_details_hockey(1)">A &amp; B</a></td><td></td><td>C, LW</td></tr>
  <tr><td></td><td>Goalie</td><td>1</td><td>G</td></tr></table>`;

function context(extra = {}) {
  const c = vm.createContext({ URL, URLSearchParams, Buffer, crypto, console, DISCORD_STATE_SECRET: 'test-secret',
    app: { post() {} }, requireOwner() {}, ...extra });
  vm.runInContext(source.slice(source.indexOf('function _signPayload('), source.indexOf('// ── Stateless session tokens')), c);
  vm.runInContext(source.slice(source.indexOf('function _mso_stripTags('), source.indexOf('function _mso_num(')), c);
  vm.runInContext(source.slice(source.indexOf('function _mso_selectedOption('), source.indexOf('async function _mso_schedule(')), c);
  vm.runInContext(source.slice(source.indexOf('function _mso_standingsUrl('), source.indexOf("app.post('/api/admin/import-mso-schedule'")), c);
  return c;
}

test('reads only standings teams and roster tab players for the requested season', () => {
  const c = context();
  assert.equal(c._mso_standingsUrl(url), url);
  for (const bad of [url.replace('https:', 'http:'), url.replace('www.mystatsonline.com', 'evil.example'), url + '&IDSeason=1', url.replace('107768', 'x')]) {
    assert.throws(() => c._mso_standingsUrl(bad));
  }
  const teams = c._mso_standingsTeams(standings, url);
  assert.equal(teams.length, 1);
  assert.equal(teams[0].name, 'Team & One');
  const players = c._mso_rosterPlayers(roster, '107768');
  assert.equal(players.length, 2);
  assert.equal(players[0].name, 'A & B');
  assert.equal(players[0].position, 'C, LW');
  assert.throws(() => c._mso_rosterPlayers(roster, '1'), /requested season/);
  assert.equal(c._mso_rosterPlayers(`${select}<div id="maincontent_divNoPlayerFound" class="alert">No player found</div>`, '107768').length, 0);
  assert.throws(() => c._mso_rosterPlayers(`${select}<div id="maincontent_divNoPlayerFound">No player found</div>`, '1'), /requested season/);
  assert.throws(() => c._mso_rosterPlayers(select, '107768'), /Roster table/);
  assert.throws(() => c._mso_standingsTeams(standings.replace('IDTeam=4', 'IDTeam=x'), url), /Invalid team link/);
});

test('preview skips ambiguous names, unmatched teams and existing conflicting assignments', async () => {
  const c = context();
  const data = {
    teams: [{ id: 1, name: 'Team One' }, { id: 2, name: 'Other' }],
    players: [{ id: 1, name: 'Already' }, { id: 2, name: 'Conflict' }, { id: 3, name: 'Duplicate' }, { id: 4, name: 'duplicate' }],
    rosters: [{ player_id: 1, team_id: 1 }, { player_id: 2, team_id: 2 }],
  };
  const db = { prepare(sql) { return { all: async () => sql.includes('FROM teams') ? data.teams : sql.includes('FROM players') ? data.players : data.rosters }; } };
  const teams = [
    { name: 'Team One', players: ['Already', 'Conflict', 'Duplicate', 'New', 'Two Teams'].map(name => ({ name, position: '' })) },
    { name: 'Other', players: [{ name: 'Two Teams', position: '' }] },
    { name: 'Missing', players: [{ name: 'Missing Player', position: '' }] },
    { name: 'Empty', players: [] },
  ];
  const plan = await c._mso_rosterPlan(db, 3, teams);
  assert.equal(plan.actions.length, 2);
  assert.equal(plan.actions[0].existing, true);
  assert.equal(plan.actions[1].name, 'New');
  assert.equal(plan.warnings.length, 6);
  assert.match(plan.warnings.join('\n'), /another team/);
  assert.match(plan.warnings.join('\n'), /multiple matching players/);
  assert.match(plan.warnings.join('\n'), /multiple source rosters/);
  assert.match(plan.warnings.join('\n'), /no matching team/);
  assert.match(plan.warnings.join('\n'), /Empty: roster is empty; skipped/);
});

test('roster season selector follows the chosen league and groups playoffs with their season', () => {
  const admin = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
  const node = { value: '2', _html: '', set innerHTML(value) { this._html = value; this.value = ''; }, get innerHTML() { return this._html; } };
  const c = vm.createContext({ document: { getElementById: () => node }, escAttr: s => s, typeLabel: s => s });
  vm.runInContext(admin.slice(admin.indexOf('function orderSeasonsWithPlayoffs('), admin.indexOf('async function loadSeasons()')), c);
  const seasons = [
    { id: 2, name: 'Season 2', league_type: 'sixes' },
    { id: 11, name: 'Season 11', league_type: 'threes' },
    { id: 1, name: 'Season 1', league_type: 'sixes' },
    { id: 12, name: 'Season 1 Playoffs', league_type: 'sixes', is_playoff: 1 },
    { id: 22, name: 'Season 2 Playoffs', league_type: 'sixes', is_playoff: 1, parent_season_id: 2 },
    { id: 99, name: 'Other Playoffs', league_type: 'sixes', is_playoff: 1 },
    { id: 3, name: 'Unspecified', league_type: '' },
  ];
  c.populateMsoRosterSeasonSelect(seasons, 'sixes');
  assert.deepEqual([...node.innerHTML.matchAll(/value="(\d+)"/g)].map(m => Number(m[1])), [22, 2, 12, 1, 99]);
  assert.equal(node.value, '2');
  c.populateMsoRosterSeasonSelect(seasons, 'threes');
  assert.deepEqual([...node.innerHTML.matchAll(/value="(\d+)"/g)].map(m => Number(m[1])), [11]);
  assert.equal(node.value, '');
});

test('admin previews with a separate source season ID and refuses changed inputs', async () => {
  const admin = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
  const nodes = {
    'mso-roster-url': { value: url.replace('&IDSeason=107768', '') },
    'mso-roster-source-season': { value: '107768' },
    'mso-roster-season': { value: '2' },
    'mso-roster-preview-btn': {}, 'mso-roster-import-btn': {}, 'mso-roster-status': {},
  };
  const requests = [];
  const c = vm.createContext({ URL, API: '/api', adminHeaders: () => ({}), document: { getElementById: id => nodes[id] },
    fetch: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ season: 'Season', source_season: 'Source', teams: [{ name: 'Team', players: [{ name: 'Player' }] }], add: 1, existing: 0, warnings: [], token: 'signed' }) };
    },
  });
  vm.runInContext(admin.slice(admin.indexOf('let msoRosterPreview = null;'), admin.indexOf('let msoSchedulePreview = null;')), c);
  await c.previewMsoRosters();
  assert.equal(requests[0].url, url);
  assert.match(nodes['mso-roster-status'].textContent, /Team \(1\): Player/);
  assert.equal(nodes['mso-roster-import-btn'].hidden, false);
  nodes['mso-roster-season'].value = '3';
  await c.importMsoRosters();
  assert.equal(requests.length, 1);
  assert.match(nodes['mso-roster-status'].textContent, /preview again/);
});

test('signed preview imports idempotently without moving existing season rosters', async () => {
  let handler;
  const data = { teams: [{ id: 1, name: 'Team One' }], players: [{ id: 10, name: 'Existing' }], rosters: [] };
  const db = {
    prepare(sql) {
      return {
        async get() { if (sql.includes('FROM seasons')) return { id: 2, name: 'Season', is_playoff: 0 }; },
        async all(...args) {
          if (sql.startsWith('INSERT INTO players')) {
            const players = JSON.parse(args[0]).map((p, i) => ({ id: 11 + i, name: p.name, position: p.position, is_rostered: 0 }));
            data.players.push(...players); return players;
          }
          if (sql.startsWith('INSERT INTO season_rosters')) {
            const assignments = JSON.parse(args[1]).filter(a => !data.rosters.some(r => r.player_id === a.player_id));
            data.rosters.push(...assignments); return assignments;
          }
          return sql.includes('FROM teams') ? data.teams : sql.includes('FROM players') ? data.players : data.rosters;
        },
      };
    },
    async transaction(fn) { await fn(this); },
  };
  const c = context({ db, app: { post(_path, _auth, fn) { handler = fn; } } });
  c._mso_rosterSnapshot = async () => ({ source_season: 'Source', teams: [{ id: '4', name: 'Team One', players: [{ name: 'Existing', position: 'C' }, { name: 'New', position: 'G' }] }] });
  async function call(body) {
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.body = value; return this; } };
    await handler({ body }, res);
    return res;
  }
  const preview = await call({ url, season_id: 2 });
  assert.equal(preview.body.add, 2);
  assert.equal(data.rosters.length, 0);
  const result = await call({ url, season_id: 2, token: preview.body.token });
  assert.equal(result.body.added, 2);
  assert.equal(result.body.created, 1);
  assert.equal(data.players[1].is_rostered, 0);
  const repeat = await call({ url, season_id: 2, token: preview.body.token });
  assert.equal(repeat.body.added, 0);
  assert.equal(repeat.body.existing, 2);
  assert.equal((await call({ url, season_id: 3, token: preview.body.token })).statusCode, 409);
});

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;
test('batch import persists season assignments without changing current rosters', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  const tx = { prepare(sql) {
    let n = 0;
    const query = sql.replace(/\?/g, () => `$${++n}`);
    return {
      async get(...args) { return (await client.query(query, args)).rows[0]; },
      async all(...args) { return (await client.query(query, args)).rows; },
    };
  } };
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE seasons (id serial PRIMARY KEY, name text, is_playoff int) ON COMMIT DROP;
      CREATE TEMP TABLE teams (id serial PRIMARY KEY, name text) ON COMMIT DROP;
      CREATE TEMP TABLE players (id serial PRIMARY KEY, name text, position text, team_id int, is_rostered int) ON COMMIT DROP;
      CREATE TEMP TABLE season_rosters (season_id int, player_id int, team_id int, UNIQUE(season_id, player_id)) ON COMMIT DROP;
      INSERT INTO seasons VALUES (1, 'Season', 0);
      INSERT INTO teams VALUES (1, 'Team One'), (2, 'Other');
      INSERT INTO players (name, team_id, is_rostered) VALUES ('Existing', 2, 1), ('Conflict', 2, 1);
      INSERT INTO season_rosters VALUES (1, 2, 2);
    `);
    let handler;
    const db = { prepare: tx.prepare, async transaction(fn) {
      await client.query('SAVEPOINT roster_test');
      try { await fn(tx); await client.query('RELEASE SAVEPOINT roster_test'); }
      catch (err) { await client.query('ROLLBACK TO SAVEPOINT roster_test'); await client.query('RELEASE SAVEPOINT roster_test'); throw err; }
    } };
    const c = context({ db, app: { post(_path, _auth, fn) { handler = fn; } } });
    const teams = [{ id: '4', name: 'Team One', players: ['Existing', 'New', 'Conflict'].map(name => ({ name, position: 'C' })) }];
    const token = c._signPayload({ purpose: 'mso-rosters', url, season_id: 1, teams, exp: Date.now() + 60000 });
    const res = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(value) { this.body = value; return this; } };
    await handler({ body: { url, season_id: 1, token } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.added, 2);
    assert.equal(res.body.created, 1);
    assert.match(res.body.warnings[0], /already assigned/);
    const players = (await client.query('SELECT name, team_id, is_rostered FROM players ORDER BY id')).rows;
    assert.deepEqual(players, [
      { name: 'Existing', team_id: 2, is_rostered: 1 },
      { name: 'Conflict', team_id: 2, is_rostered: 1 },
      { name: 'New', team_id: null, is_rostered: 0 },
    ]);
    assert.deepEqual((await client.query('SELECT player_id, team_id FROM season_rosters ORDER BY player_id')).rows,
      [{ player_id: 1, team_id: 1 }, { player_id: 2, team_id: 2 }, { player_id: 3, team_id: 1 }]);
  } finally { await client.query('ROLLBACK'); await client.end(); }
});
