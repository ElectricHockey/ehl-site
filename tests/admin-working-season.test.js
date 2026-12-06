const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');

test('working season dropdown includes and retains ordered playoff seasons for the current league', async () => {
  const seasons = [
    { id: 2, name: 'Season 2', league_type: 'sixes' },
    { id: 11, name: 'Season 11', league_type: 'threes' },
    { id: 1, name: 'Season 1', league_type: 'sixes' },
    { id: 12, name: 'Season 1 Playoffs', league_type: 'sixes', is_playoff: 1 },
    { id: 22, name: 'Season 2 Playoffs', league_type: 'sixes', is_playoff: 1, parent_season_id: 2 },
  ];
  const select = { value: '22', _html: '', set innerHTML(value) { this._html = value; this.value = ''; }, get innerHTML() { return this._html; } };
  const nodes = { 'admin-season-filter': select, 'seasons-list': {} };
  const c = vm.createContext({
    API: '/api', adminLeagueFilter: 'sixes', adminSeasonFilter: 22,
    document: { getElementById: id => nodes[id] || null },
    fetch: async () => ({ json: async () => seasons }),
    adminHeaders: () => ({}), _wireGseAdmin() {}, _refreshAdminGlobalSearchIfActive() {},
    typeLabel: s => s, escAttr: s => s,
  });
  vm.runInContext('let allSeasons = [];\n' +
    source.slice(source.indexOf('function orderSeasonsWithPlayoffs('), source.indexOf("document.getElementById('season-form').addEventListener")), c);
  await c.loadSeasons();
  assert.deepEqual([...select.innerHTML.matchAll(/value="(\d+)"/g)].map(m => Number(m[1])), [22, 2, 12, 1]);
  assert.equal(select.value, '22');
  await c.loadSeasons();
  assert.equal(select.value, '22');
});

test('changing to playoffs refreshes the roster after the season teams and refreshes other season views', async () => {
  let releaseTeams;
  const calls = [];
  const c = vm.createContext({
    document: { getElementById: id => id === 'admin-tab-awards' ? { classList: { contains: () => true } } : null },
    loadTeams: () => { calls.push('teams'); return new Promise(resolve => { releaseTeams = resolve; }); },
    loadGames: () => calls.push('games'), loadRoster: () => calls.push('roster'),
    loadRegPlayers: () => calls.push('registered'), loadAwardsTab: () => calls.push('awards'),
  });
  vm.runInContext('let adminSeasonFilter = null, adminGamesSearchCache = null;\n' +
    source.slice(source.indexOf('function setAdminSeason('), source.indexOf('function _syncLeagueFormDefaults(')), c);
  c.setAdminSeason('22');
  assert.equal(vm.runInContext('adminSeasonFilter', c), 22);
  assert.deepEqual(calls, ['teams', 'games', 'registered', 'awards']);
  releaseTeams();
  await Promise.resolve();
  assert.deepEqual(calls, ['teams', 'games', 'registered', 'awards', 'roster']);
});

test('changing working season reloads the limit while Rosters is open', () => {
  const calls = [];
  const c = vm.createContext({
    document: { getElementById: id => id === 'admin-tab-roster' ? { classList: { contains: () => true } } : null },
    loadTeams: () => Promise.resolve(), loadRoster: () => {}, loadGames: () => {},
    loadRegPlayers: () => {}, loadRosterLimits: () => calls.push('limits'),
  });
  vm.runInContext('let adminSeasonFilter = null, adminGamesSearchCache = null;\n' +
    source.slice(source.indexOf('function setAdminSeason('), source.indexOf('function _syncLeagueFormDefaults(')), c);
  c.setAdminSeason('22');
  assert.deepEqual(calls, ['limits']);
  assert.equal(vm.runInContext('adminSeasonFilter', c), 22);
});

test('playoff selection loads that season’s roster and submits changes to it', async () => {
  const requests = [];
  const body = {};
  const c = vm.createContext({
    API: '/api', adminHeaders: () => ({}), adminJsonHeaders: () => ({}),
    escAttr: s => s, confirm: () => true,
    document: { getElementById: () => null },
    allSeasons: [{ id: 22, name: 'Season 2 Playoffs' }],
    fetch: async (url, options) => {
      requests.push({ url, options });
      return { ok: true, json: async () => [{ player_id: 1, team_id: 5, player_name: 'Playoff player' }] };
    },
    loadRoster: async () => {},
  });
  vm.runInContext('let adminSeasonFilter = 22;\n' +
    source.slice(source.indexOf('let _rosterAddAvailable = []'), source.indexOf('async function rosterAdd()')), c);
  await c.loadSeasonRoster('5', [], body);
  assert.match(body.innerHTML, /Season 2 Playoffs/);
  assert.match(body.innerHTML, /Playoff player/);
  await c.seasonRosterRemove(1);
  assert.deepEqual(requests.map(r => r.url), ['/api/seasons/22/season-roster', '/api/seasons/22/season-roster/1']);
  assert.equal(requests[1].options.method, 'DELETE');
});
