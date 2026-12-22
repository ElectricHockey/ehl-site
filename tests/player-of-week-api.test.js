const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { calculatePlayerOfWeek } = require('../player-of-week');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const row = (id, name, goals) => ({
  season_id: 3, game_id: id, game_date: '2025-01-06', game_status: 'complete',
  player_name: name, position: 'C', goals,
});
const rows = [row(1, 'Winner', 3), row(2, 'Winner', 1), row(3, 'Winner', 1), row(4, 'Other', 1)];

function response() {
  return { code: 200, status(value) { this.code = value; return this; }, json(value) { this.data = value; return this; } };
}

test('season endpoint blocks playoff seasons and invalid IDs', async () => {
  let handler;
  let season = { id: 3, is_playoff: 1 };
  const context = {
    app: { get(_path, fn) { handler = fn; } },
    db: { prepare() { return { async get() { return season; } }; } },
    calculatePlayerOfWeek,
    loadPlayerOfWeekRows: async () => rows,
    console, Date,
  };
  const start = source.indexOf("app.get('/api/player-of-week'");
  const end = source.indexOf("app.get('/api/power-rankings'", start);
  vm.runInNewContext(source.slice(start, end), context);
  let res = response();
  await handler({ query: { season_id: '3x' } }, res);
  assert.equal(res.code, 400);
  res = response();
  await handler({ query: { season_id: '3' } }, res);
  assert.equal(res.code, 400);
  season = { id: 3 };
  res = response();
  await handler({ query: { season_id: '3' } }, res);
  assert.equal(res.data.weeks[0].winners.forward.player_name, 'Winner');
});

test('profile awards include only completed weeks where the player won', async () => {
  let handler;
  const db = { prepare(sql) {
    return { async all() {
      if (sql.includes('FROM season_awards sa')) return [{ award_name: 'Existing award' }];
      if (sql.includes('SELECT DISTINCT s.id')) return [{ id: 3, name: 'Season 3', league_type: 'sixes', sort_order: 3 }];
      throw new Error('Unexpected query');
    } };
  } };
  const context = {
    app: { get(_path, fn) { handler = fn; } }, db,
    teamAwardNotesSql: () => 'sa.notes',
    loadPlayerOfWeekRows: async () => rows,
    calculatePlayerOfWeek: input => calculatePlayerOfWeek(input, new Date('2025-01-21T18:00:00Z')),
  };
  const start = source.indexOf("app.get('/api/players/awards/:name'");
  const end = source.indexOf('// POST /api/admin/awards/season/', start);
  vm.runInNewContext(source.slice(start, end), context);
  const res = response();
  await handler({ params: { name: ' winner ' } }, res);
  assert.equal(res.data.length, 2);
  assert.equal(res.data[1].award_name, 'POTW Week 1');
  assert.equal(res.data[1].league_type, 'sixes');
  assert.equal(res.data[1].notes, 'Forward');
  const other = response();
  await handler({ params: { name: 'Other' } }, other);
  assert.equal(other.data.some(award => String(award.award_key || '').startsWith('potw_')), false);
});
