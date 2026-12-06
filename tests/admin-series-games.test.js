'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('series editor offers existing games, numbers and a confirmed regular-season move', async () => {
  const source = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
  const panel = { innerHTML: '', hidden: false };
  const select = { value: '12', selectedOptions: [{ dataset: { regular: '1' } }] };
  let saved;
  const ctx = vm.createContext({
    API: '/api', adminHeaders: () => ({}), escAttr: s => String(s ?? ''),
    document: { getElementById: id => id === 'series-games-7' ? panel : id === 'series-candidate-7' ? select : null },
    fetch: async () => ({ ok: true, json: async () => ({
      series: { regular_season_id: 1, playoff_season_id: 2, high_seed_id: 3, low_seed_id: 4, high_seed_name: 'A', low_seed_name: 'B' },
      games: [{ id: 11, game_number: 4, date: '2024-01-01', home_team_name: 'A', away_team_name: 'B', status: 'scheduled' }],
      candidates: [{ id: 12, season_id: 1, date: '2024-01-02', home_team_name: 'B', away_team_name: 'A', status: 'complete' }],
    }) }),
    confirm: () => false, alert() {},
  });
  vm.runInContext(source.slice(source.indexOf('async function toggleSeriesGames('), source.indexOf('async function updateSeriesSeeds(')), ctx);
  await ctx.loadSeriesGames(7);
  assert.match(panel.innerHTML, /value="4"/);
  assert.match(panel.innerHTML, /regular season/);
  assert.match(panel.innerHTML, /Remove from series/);
  ctx.saveSeriesGames = async (_id, body) => { saved = body; };
  await ctx.linkSeriesGame(7);
  assert.equal(saved, undefined);
  ctx.confirm = () => true;
  await ctx.linkSeriesGame(7);
  assert.equal(saved.action, 'link');
  assert.equal(saved.game_id, 12);
  assert.equal(saved.move_from_regular, true);
});
