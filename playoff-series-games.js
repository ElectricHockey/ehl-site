'use strict';

function numberSeriesGames(games) {
  const sorted = [...games].sort((a, b) =>
    String(a.date).localeCompare(String(b.date)) ||
    String(a.game_time || '').localeCompare(String(b.game_time || '')) ||
    Number(a.id) - Number(b.id));
  const used = new Set(sorted.filter(g => Number.isInteger(g.series_game_number) && g.series_game_number > 0)
    .map(g => g.series_game_number));
  let next = used.size ? Math.max(...used) + 1 : 1;
  return sorted.map(g => {
    let number = g.series_game_number;
    if (!Number.isInteger(number) || number < 1) {
      while (used.has(next)) next++;
      number = next++;
      used.add(number);
    }
    return { ...g, game_number: number };
  }).sort((a, b) => a.game_number - b.game_number || Number(a.id) - Number(b.id));
}

function assignSeriesNumber(games, gameId, number) {
  if (!Number.isSafeInteger(number) || number < 1 || number > 999) throw new Error('Game number must be between 1 and 999');
  const result = numberSeriesGames(games);
  const game = result.find(g => Number(g.id) === Number(gameId));
  if (!game) throw new Error('Game is not in this series');
  const other = result.find(g => g.game_number === number && Number(g.id) !== Number(gameId));
  if (other) other.game_number = game.game_number;
  game.game_number = number;
  return result;
}

module.exports = { numberSeriesGames, assignSeriesNumber };
