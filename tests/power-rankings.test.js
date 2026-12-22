const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { calculatePowerRankings } = require('../power-rankings');

const teams = [
  { id: 1, name: 'Alpha' }, { id: 2, name: 'Bravo' },
  { id: 3, name: 'Charlie' }, { id: 4, name: 'Delta' },
];
const today = new Date('2025-03-01T12:00:00Z');
const game = (id, date, home, away, hs, as, extra = {}) => ({
  id, date, home_team_id: home, away_team_id: away, home_score: hs, away_score: as,
  status: 'complete', ...extra,
});

test('builds Monday-Sunday historical weeks, empty gaps and movement without future leakage', () => {
  const weeks = calculatePowerRankings([
    game(1, '2025-01-05', 1, 2, 4, 1),
    game(2, '2025-01-06', 2, 1, 8, 0),
    game(3, '2025-01-20', 3, 4, 1, 0),
    game(4, '2025-01-21', 1, 2, 100, 0, { playoff_series_id: 55 }),
    game(5, '2025-03-02', 3, 1, 3, 0),
    game(6, '2025-01-06', 4, 1, 5, 0, { status: 'scheduled' }),
  ], teams, today);
  assert.deepEqual(weeks.map(w => w.start), ['2024-12-30', '2025-01-06', '2025-01-13', '2025-01-20']);
  assert.equal(weeks[0].end, '2025-01-05');
  assert.deepEqual(weeks[0].rankings.map(t => [t.id, t.movement]), [[1, null], [2, null]]);
  assert.deepEqual(weeks[1].rankings.map(t => [t.id, t.movement]), [[2, 1], [1, -1]]);
  assert.deepEqual(weeks[2].rankings.map(t => t.movement), [0, 0]);
  assert.equal(weeks[3].rankings.find(t => t.id === 3).movement, null);
  assert.equal(weeks[3].rankings.find(t => t.id === 1).gp, 2);
});

test('respects explicit forfeit winners, overtime points, goal cap, and stable ties', () => {
  const weeks = calculatePowerRankings([
    game(1, '2025-01-01', 1, 2, 12, 0, { status: 'forfeit', forfeit_winner: 'away' }),
    game(2, '2025-01-01', 3, 4, 1, 1),
    game(3, '2025-01-02', 3, 4, 1, 2, { is_overtime: 1 }),
  ], teams, today);
  const rankings = weeks[0].rankings;
  assert.equal(rankings.find(t => t.id === 2).points, 2);
  assert.equal(rankings.find(t => t.id === 1).points, 0);
  assert.equal(rankings.find(t => t.id === 1).goal_diff, 7);
  assert.equal(rankings.find(t => t.id === 3).points, 2);
  assert.equal(rankings.find(t => t.id === 3).otl, 1);
  const tied = calculatePowerRankings([game(4, '2025-01-01', 2, 1, 0, 0)], teams, today);
  assert.deepEqual(tied[0].rankings.map(t => t.id), [1, 2]);
});

test('score weights season points, only the last five games, and goal differential', () => {
  const games = Array.from({ length: 6 }, (_, i) =>
    game(i + 1, `2025-01-0${i + 1}`, 1, 2, i === 0 ? 1 : 0, i === 0 ? 0 : 1));
  const ranking = calculatePowerRankings(games, teams, today)[1].rankings.find(t => t.id === 1);
  assert.equal(ranking.score, 13.9);
});

test('season with no eligible games has no weeks', () => {
  assert.deepEqual(calculatePowerRankings([game(1, '2025-01-01', 1, 2, 0, 0, { playoff_series_id: 2 })], teams, today), []);
});

test('rankings include the team primary colour for row styling', () => {
  const colored = teams.map(team => team.id === 1 ? { ...team, color1: '#123abc' } : team);
  const rankings = calculatePowerRankings([game(1, '2025-01-01', 1, 2, 1, 0)], colored, today);
  assert.equal(rankings[0].rankings.find(team => team.id === 1).color1, '#123abc');
});

test('active seasons with future scheduled games include the current empty week', () => {
  const games = [game(1, '2025-02-17', 1, 2, 1, 0)];
  const weeks = calculatePowerRankings(games, teams, today, '2025-03-05');
  assert.deepEqual(weeks.map(w => w.start), ['2025-02-17', '2025-02-24']);
  assert.deepEqual(weeks[1].rankings.map(t => t.movement), [0, 0]);
  assert.equal(calculatePowerRankings(games, teams, today, '2025-02-25').length, 1);
});

test('API validates regular seasons and excludes playoff series from its query', async () => {
  const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
  const start = source.indexOf("app.get('/api/power-rankings'");
  const end = source.indexOf('// ── Standings helper', start);
  let handler;
  let season = { id: 42, is_playoff: 0 };
  const queries = [];
  const db = { prepare(sql) {
    queries.push(sql);
    return { async get() { return season; }, async all() { return []; } };
  } };
  vm.runInNewContext(source.slice(start, end), {
    app: { get(_path, fn) { handler = fn; } }, db, calculatePowerRankings, console,
  });
  async function call(id) {
    const res = { code: 200, status(n) { this.code = n; return this; }, json(data) { this.data = data; return this; } };
    await handler({ query: { season_id: id } }, res);
    return res;
  }
  assert.equal((await call('42x')).code, 400);
  season = { id: 42, is_playoff: 1 };
  assert.equal((await call('42')).code, 400);
  season = { id: 42, parent_season_id: 12 };
  assert.equal((await call('42')).code, 400);
  season = { id: 42, is_disabled: 1 };
  assert.equal((await call('42')).code, 404);
  season = { id: 42, is_playoff: 0 };
  const res = await call('42');
  assert.equal(res.code, 200);
  assert.equal(res.data.season_id, 42);
  assert.ok(queries.some(sql => sql.includes('playoff_series_id IS NULL')));
});
