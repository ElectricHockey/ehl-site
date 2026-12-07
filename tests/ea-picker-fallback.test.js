const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../public/schedule.js'), 'utf8');

test('EA proxy failure shows the selected team link and manual import options', async () => {
  const game = { id: 5753, home_team_name: 'Home', away_team_name: 'Away', home_ea_club_id: 307, away_ea_club_id: 6938 };
  const error = {};
  const body = { querySelector: () => error };
  const elements = {
    'ea-picker': { classList: { remove() {} }, scrollIntoView() {} },
    'picker-body': body, 'picker-title': {}, 'picker-subtitle': {},
    'game-detail': { classList: { contains: () => true } },
  };
  const c = vm.createContext({
    allGames: [game], activePickerGameId: null, document: { getElementById: id => elements[id] || null },
    fetch: async () => ({ ok: false, status: 502, json: async () => ({ error: 'EA Pro Clubs API is currently unreachable' }) }),
    tryBrowserFetchEA: async () => { throw new Error('CORS blocked'); },
    console: { error() {} }, API: '/api', encodeURIComponent,
  });
  vm.runInContext(source.slice(source.indexOf('function eaClubMatchesUrl('), source.indexOf('function mapEAResultToBadge(')), c);
  vm.runInContext(source.slice(source.indexOf("let pickerSide = 'home';"), source.indexOf('function renderPickerMatches(')), c);
  await c.openPicker(5753, 'away');
  assert.match(body.innerHTML, /clubIds=6938/);
  assert.match(body.innerHTML, /Paste EA JSON manually/);
  assert.match(body.innerHTML, /Enter stats manually/);
  assert.equal(error.textContent, 'EA Pro Clubs API is currently unreachable');
  await c.openPicker(5753, 'home');
  assert.match(body.innerHTML, /clubIds=307/);

  let resolveHome;
  c.fetch = url => url.endsWith('side=home')
    ? new Promise(resolve => { resolveHome = resolve; })
    : Promise.resolve({ ok: false, status: 502, json: async () => ({ error: 'away failed' }) });
  const pendingHome = c.openPicker(5753, 'home');
  await c.openPicker(5753, 'away');
  resolveHome({ ok: false, status: 502, json: async () => ({ error: 'stale home failure' }) });
  await pendingHome;
  assert.match(body.innerHTML, /clubIds=6938/);
  assert.equal(error.textContent, 'away failed');
});

test('picker uses browser-fetched matches when the server is blocked', async () => {
  const game = { id: 1, home_team_name: 'Home', away_team_name: 'Away', home_ea_club_id: 307, away_ea_club_id: 6938 };
  const elements = {
    'ea-picker': { classList: { remove() {} }, scrollIntoView() {} },
    'picker-body': {}, 'picker-title': {}, 'picker-subtitle': {},
    'game-detail': { classList: { contains: () => true } },
  };
  let url, side, rendered;
  const c = vm.createContext({
    allGames: [game], activePickerGameId: null, document: { getElementById: id => elements[id] || null },
    fetch: async () => ({ ok: false, status: 502, json: async () => ({ error: 'EA blocked' }) }),
    tryBrowserFetchEA: async value => { url = value; return [{ matchId: '5' }]; },
    buildPickerGameData: () => ({ id: 1 }),
    processEAMatchesInBrowser: (raw, data, selectedSide) => { side = selectedSide; return raw; },
    renderPickerMatches: data => { rendered = data; },
    console: { error() {} }, API: '/api', encodeURIComponent,
  });
  vm.runInContext(source.slice(source.indexOf('function eaClubMatchesUrl('), source.indexOf('function mapEAResultToBadge(')), c);
  vm.runInContext(source.slice(source.indexOf("let pickerSide = 'home';"), source.indexOf('function renderPickerMatches(')), c);
  await c.openPicker(1, 'away');
  assert.match(url, /clubIds=6938$/);
  assert.equal(side, 'away');
  assert.equal(rendered.matches[0].matchId, '5');

  url = null;
  c.fetch = async () => ({ ok: true, json: async () => ({ game: { id: 1 }, matches: [] }) });
  await c.openPicker(1, 'home');
  assert.equal(url, null);

  let finishBrowser;
  c.fetch = async () => ({ ok: false, status: 502, json: async () => ({ error: 'EA blocked' }) });
  c.tryBrowserFetchEA = () => new Promise(resolve => { finishBrowser = resolve; });
  const pendingAway = c.openPicker(1, 'away');
  await new Promise(resolve => setImmediate(resolve));
  c.fetch = async () => ({ ok: true, json: async () => ({ game: { id: 1 }, matches: [{ matchId: 'new' }] }) });
  await c.openPicker(1, 'home');
  finishBrowser([{ matchId: 'old' }]);
  await pendingAway;
  assert.equal(rendered.matches[0].matchId, 'new');
});

test('browser maps actual EA player names and ratings', () => {
  const c = vm.createContext({ eaPenaltyShotStats: () => ({ attempts: 0, goalsAgainst: 0 }) });
  vm.runInContext(source.slice(source.indexOf('function mapEAResultToBadge('), source.indexOf('function buildPickerGameData(')), c);
  const player = c.mapEAPlayerFromRaw({
    playername: 'Example', position: 'center', ratingOffense: '100',
    ratingDefense: '75', ratingTeamplay: '70', skgoals: '3', skassists: '5',
  });
  assert.equal(player.name, 'Example');
  assert.deepEqual([player.offensiveRating, player.defensiveRating, player.teamPlayRating, player.overallRating], [100, 75, 70, 82]);
  assert.equal(player.points, 8);
});

test('away-side pasted matches retain home and away scores and player stats', () => {
  const c = vm.createContext({
    mapEAResultToBadge: result => ({ '1': 'W', '2': 'L' })[result],
    mapEAPlayerFromRaw: p => p,
    GameTime: { localParts: () => ({ date: '2026-01-01' }) },
  });
  vm.runInContext(source.slice(source.indexOf('function eaMatchLocalDate('), source.indexOf('function normalizePlayerKey(')), c);
  const game = { home_team: { ea_club_id: 307 }, away_team: { ea_club_id: 6938 } };
  const raw = [{ matchId: '5', clubs: {
    307: { opponentClubId: '6938', score: 2, opponentScore: 4, result: '2', shots: 8, details: { name: 'Home' } },
    6938: { opponentClubId: '307', score: 4, opponentScore: 2, result: '1', shots: 12, details: { name: 'Away' } },
  }, players: { 307: { a: { name: 'Home player' } }, 6938: { b: { name: 'Away player' } } } }];
  const match = c.processEAMatchesInBrowser(raw, game, 'away')[0];
  assert.deepEqual([match.homeScore, match.awayScore, match.homeShots, match.awayShots, match.result], [2, 4, 8, 12, 'L']);
  assert.equal(match.players[0].name, 'Home player');
  assert.equal(match.awayPlayers[0].name, 'Away player');
  assert.equal(match.isScheduledOpponent, true);
  const homeMatch = c.processEAMatchesInBrowser(raw, game, 'home')[0];
  assert.deepEqual([homeMatch.homeScore, homeMatch.awayScore, homeMatch.result], [2, 4, 'L']);
  assert.equal(homeMatch.players[0].name, 'Home player');
  raw[0].clubs[6938].result = '6';
  c.mapEAResultToBadge = result => result === '6' ? 'OTW' : 'L';
  assert.equal(c.processEAMatchesInBrowser(raw, game, 'away')[0].result, 'OTL');
  assert.throws(() => c.processEAMatchesInBrowser({ error: 'blocked' }, game), /list of matches/);
});

test('pasted JSON uses the selected side and reports malformed input', async () => {
  const textarea = { value: '{' };
  const error = { style: {} };
  let processedSide;
  let rendered;
  const c = vm.createContext({
    document: { getElementById: id => id === 'paste-ea-json' ? textarea : error },
    allGames: [{ id: 1 }],
    buildPickerGameData: () => ({}),
    processEAMatchesInBrowser: (raw, game, side) => { processedSide = side; return raw; },
    renderPickerMatches: data => { rendered = data; },
  });
  vm.runInContext("let pickerSide = 'away';\n" + source.slice(source.indexOf('async function submitPastedEAJson('), source.indexOf('async function importEAFromClipboard(')), c);
  await c.submitPastedEAJson(1);
  assert.match(error.textContent, /Invalid JSON/);
  textarea.value = '[{"matchId":"5"}]';
  await c.submitPastedEAJson(1);
  assert.equal(processedSide, 'away');
  assert.equal(rendered.matches[0].matchId, '5');
});
