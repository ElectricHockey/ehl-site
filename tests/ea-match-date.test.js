const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

const schedulePath = require.resolve('../public/schedule.js');
const gameTimePath = require.resolve('../public/game-time');

function runInZone(zone) {
  const script = `
    const vm = require('node:vm');
    const source = require('node:fs').readFileSync(${JSON.stringify(schedulePath)}, 'utf8');
    const body = {};
    const c = vm.createContext({
      GameTime: require(${JSON.stringify(gameTimePath)}),
      document: { getElementById: id => id === 'picker-body' ? body : null },
      allGames: [], pickerSide: 'home', currentPickerMatches: [], currentPickerSelected: new Set(),
      pickerSideBar: () => '', resultBadge: () => '', capScoreDifferential: () => ({ home_score: 1, away_score: 0 }),
      mapEAResultToBadge: () => 'W', mapEAPlayerFromRaw: p => p,
    });
    vm.runInContext(source.slice(source.indexOf('function eaMatchLocalDate('), source.indexOf('function normalizePlayerKey(')), c);
    vm.runInContext(source.slice(source.indexOf('function renderPickerMatches('), source.indexOf('function toggleStats(')), c);
    const game = { home_team: { ea_club_id: '1' }, away_team: { ea_club_id: '2', name: 'Away' } };
    const raw = [{ matchId: '5', timestamp: Date.parse('2026-12-01T04:30:00Z') / 1000,
      clubs: { '1': { opponentClubId: '2' }, '2': {} } }];
    const pasted = c.processEAMatchesInBrowser(raw, game)[0];
    const server = { ...pasted, date: '2026-12-01' };
    const rendered = match => {
      c.renderPickerMatches({ game, matches: [match] }, 1);
      return body.innerHTML.match(/<div class="ea-match-meta">([^\\s<]+)/)[1];
    };
    console.log(JSON.stringify({ pasted: rendered(pasted), server: rendered(server),
      noTimestamp: c.eaMatchLocalDate({ date: '2026-11-29' }),
      unknown: c.eaMatchLocalDate({}), invalid: c.eaMatchLocalDate({ timestamp: 'invalid' }),
      summer: c.eaMatchLocalDate({ timestamp: Date.parse('2026-07-01T04:30:00Z') / 1000 }) }));
  `;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, TZ: zone }, encoding: 'utf8',
  }));
}

test('EA picker shows server and pasted matches on the viewer’s local date', () => {
  const western = runInZone('America/Los_Angeles');
  assert.equal(western.pasted, '2026-11-30');
  assert.equal(western.server, '2026-11-30');
  assert.equal(western.summer, '2026-06-30');
  assert.equal(western.noTimestamp, '2026-11-29');
  assert.equal(western.unknown, null);
  assert.equal(western.invalid, null);
  const eastern = runInZone('Asia/Tokyo');
  assert.equal(eastern.pasted, '2026-12-01');
  assert.equal(eastern.server, '2026-12-01');
  assert.equal(eastern.summer, '2026-07-01');
});
