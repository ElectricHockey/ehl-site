'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { numberSeriesGames, assignSeriesNumber } = require('../playoff-series-games');

const games = [
  { id: 1, date: '2024-01-02', game_time: '20:00', series_game_number: null },
  { id: 2, date: '2024-01-01', game_time: '21:00', series_game_number: null },
  { id: 3, date: '2024-01-01', game_time: '20:00', series_game_number: null },
];

test('legacy series use date, time and id until manually numbered', () => {
  assert.deepEqual(numberSeriesGames(games).map(g => [g.id, g.game_number]), [[3, 1], [2, 2], [1, 3]]);
});

test('renumbering swaps occupied positions and allows gaps', () => {
  const swapped = assignSeriesNumber(games, 1, 1);
  assert.deepEqual(numberSeriesGames(swapped.map(g => ({ ...g, series_game_number: g.game_number })))
    .map(g => [g.id, g.game_number]), [[1, 1], [2, 2], [3, 3]]);
  const spaced = assignSeriesNumber(swapped.map(g => ({ ...g, series_game_number: g.game_number })), 2, 6);
  assert.equal(spaced.find(g => g.id === 2).game_number, 6);
  assert.throws(() => assignSeriesNumber(games, 2, 0), /between/);
  assert.throws(() => assignSeriesNumber(games, 4, 1), /not in this series/);
});

test('a later unnumbered game follows manually ordered games', () => {
  const ordered = [{ ...games[0], series_game_number: 4 }, games[1]];
  assert.deepEqual(numberSeriesGames(ordered).map(g => [g.id, g.game_number]), [[1, 4], [2, 5]]);
});
