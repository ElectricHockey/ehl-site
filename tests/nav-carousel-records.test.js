const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const nav = fs.readFileSync(require.resolve('../public/nav.js'), 'utf8');
const ctx = vm.createContext({});
vm.runInContext(nav.slice(nav.indexOf('function carouselSeasonIds'), nav.indexOf('// ── League-first')), ctx);

test('carousel uses the active regular season and its linked playoffs only', () => {
  const seasons = [
    { id: 1, is_active: 1 },
    { id: 2, is_playoff: 1, parent_season_id: 1 },
    { id: 3, is_playoff: 1, parent_season_id: 9 },
  ];
  assert.deepEqual(Array.from(ctx.carouselSeasonIds(seasons)), [1, 2]);
  seasons[0].is_active = 0;
  seasons[1].is_active = 1;
  assert.deepEqual(Array.from(ctx.carouselSeasonIds(seasons)), [1, 2]);
  assert.deepEqual(Array.from(ctx.carouselSeasonIds([])), []);
});

test('carousel orders and limits results across both seasons', () => {
  const games = [
    { id: 3, date: '2026-12-01' }, { id: 1, date: '2026-11-30' },
    { id: 2, date: '2026-12-01' }, { id: 4, date: '2026-12-02' },
  ];
  assert.deepEqual(Array.from(ctx.carouselSortGames(games, -1, 2), g => g.id), [4, 3]);
  assert.deepEqual(Array.from(ctx.carouselSortGames(games, 1, 2), g => g.id), [1, 2]);
});

test('season records display the season name without a redundant prefix', () => {
  const records = fs.readFileSync(require.resolve('../public/records.js'), 'utf8');
  const context = vm.createContext({ document: { addEventListener() {} } });
  vm.runInContext(records, context);
  const html = context.renderSeasonal({ pts: { value: 7, name: 'Player', season_name: 'Season 1 Playoffs', gp: 11 } }, 0);
  assert.match(html, /Season 1 Playoffs \| GP 11/);
  assert.doesNotMatch(html, /Season: Season/);
});
