const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const PlayoffSeeding = require('../public/playoff-seeding');

const context = {
  PlayoffSeeding,
  window: { addEventListener() {} },
  document: { title: '', getElementById() { return null; } },
};
vm.createContext(context);
vm.runInContext(fs.readFileSync(require.resolve('../public/playoffs.js'), 'utf8'), context);

const teams = Array.from({ length: 10 }, (_, i) => ({
  team_id: i + 1, seed: i + 1, name: `Team ${i + 1}`,
  abbreviation: `T${i + 1}`, color1: '#123456', color2: '#abcdef',
}));
const first = Array.from({ length: 8 }, (_, i) => ({
  id: i + 1, round_number: 1, series_number: i + 1,
  high_seed_id: i + 1, high_seed_name: `Team ${i + 1}`,
  low_seed_id: i === 6 ? 10 : i === 7 ? 9 : null,
  winner_id: i < 6 ? i + 1 : null,
}));

test('projects every round and only carries confirmed winners', () => {
  const bracket = context.buildBracketRounds({ 1: first }, teams);
  assert.deepEqual(Array.from(bracket, r => r.length), [8, 4, 2, 1]);
  assert.equal(bracket[1][0].high_seed_id, 1);
  assert.equal(bracket[1][0].low_seed_id, undefined);
  assert.deepEqual(Array.from(bracket[1], s => [s.high_seed_id, s.low_seed_id]), [
    [1, undefined], [2, undefined], [3, 6], [4, 5],
  ]);
  assert.equal(bracket[2][0].high_seed_id, undefined);
  const html = context.renderBracket({}, teams, { 1: first });
  assert.match(html, /Quarterfinals/);
  assert.match(html, /Semifinals/);
  assert.match(html, /Final/);
  assert.match(html, /--team-color-1:#123456;--team-color-2:#abcdef/);
  assert.equal((html.match(/data-series-id=/g) || []).length, 8);
  assert.match(html, /Matchups will be reseeded after each round\./);
  assert.doesNotMatch(html, /Advanced:/);
});

test('upsets can change seeded positions and no uncertain team is placed', () => {
  const bracket = context.buildBracketRounds({ 1: [
    { series_number: 1, high_seed_id: 1, low_seed_id: 8, winner_id: 1 },
    { series_number: 2, high_seed_id: 2, low_seed_id: 7 },
    { series_number: 3, high_seed_id: 3, low_seed_id: 6 },
    { series_number: 4, high_seed_id: 4, low_seed_id: 5, winner_id: 5 },
  ] }, teams);
  assert.deepEqual(Array.from(bracket[1], s => [s.high_seed_id, s.low_seed_id]), [
    [1, undefined], [undefined, undefined],
  ]);
});

test('missing participants do not produce speculative slots', () => {
  const bracket = context.buildBracketRounds({ 1: [
    { series_number: 1, winner_id: 1 }, { series_number: 2, high_seed_id: 2 },
  ] }, teams);
  assert.equal(bracket[1][0].high_seed_id, undefined);
  assert.equal(bracket[1][0].low_seed_id, undefined);
});

test('completed round projects highest remaining seed against lowest', () => {
  const completed = first.map((s, i) => ({ ...s, winner_id: [1, 2, 3, 4, 5, 6, 10, 9][i] }));
  const bracket = context.buildBracketRounds({ 1: completed }, teams);
  assert.deepEqual(Array.from(bracket[1], s => [s.high_seed_id, s.low_seed_id]), [
    [1, 10], [2, 9], [3, 6], [4, 5],
  ]);
});

test('a clinched semifinal winner appears in the final when reseeding leaves its slot uncertain', () => {
  const playoffTeams = [
    { team_id: 68, seed: 1, name: 'Georgetown Knights', abbreviation: 'GTK', color1: '#84000f' },
    { team_id: 31, seed: 2, name: 'Sabres On Ice', abbreviation: 'SOI', color1: '#407db1', logo_url: '/sabres.png' },
    { team_id: 70, seed: 3, name: 'Reapers Of Hope', abbreviation: 'ROH' },
    { team_id: 19, seed: 4, name: 'Blood Sweat & Beers', abbreviation: 'BSB' },
    { team_id: 71, seed: 6, name: 'Mustangs', abbreviation: 'MUS' },
  ];
  const rounds = {
    1: [
      { series_number: 1, high_seed_id: 68, winner_id: 68 },
      { series_number: 2, high_seed_id: 31, winner_id: 31 },
      { series_number: 3, high_seed_id: 70, low_seed_id: 71, winner_id: 71 },
      { series_number: 4, high_seed_id: 19, winner_id: 19 },
    ],
    2: [
      { series_number: 1, high_seed_id: 68, low_seed_id: 71 },
      { series_number: 2, high_seed_id: 31, low_seed_id: 19, winner_id: 31 },
    ],
  };
  const bracket = context.buildBracketRounds(rounds, playoffTeams);
  const final = bracket[2][0];
  assert.equal(final.high_seed_id, 31);
  assert.equal(final.low_seed_id, undefined);
  assert.equal(final.flexible_finalist_side, 'high');
  const html = context.renderBracket({}, playoffTeams, rounds);
  assert.match(html, /Upcoming final matchup with a guaranteed finalist/);
  assert.match(html, /<img class="b-logo" src="\/sabres\.png"/);
  assert.match(html, /Seed position depends on reseeding/);
  assert.match(html, /data-high="31"/);
});

test('persisted rounds override projections and a real final decides the champion', () => {
  const rounds = {
    1: first.slice(0, 2),
    2: [{ id: 20, series_number: 1, round_number: 2, high_seed_id: 2,
      low_seed_id: 1, high_seed_name: 'Team 2', low_seed_name: 'Team 1',
      high_seed_wins: 4, low_seed_wins: 2, winner_id: 2 }],
  };
  const bracket = context.buildBracketRounds(rounds, teams);
  assert.equal(bracket[1][0].id, 20);
  const html = context.renderBracket({}, teams.map(t => ({ ...t, logo_url: `/logo-${t.team_id}.png` })), rounds);
  assert.match(html, /b-champ-name">Team 2<\/span><img class="b-champ-logo" src="\/logo-2\.png"/);
  assert.match(html, /b-champ-label">Champion/);
  assert.doesNotMatch(html, /🏆/);
});

test('rejects invalid colors and escapes team names', () => {
  assert.equal(context.teamGradient('red;bad', '#fff'), '');
  const html = context.renderBracket({}, [{ team_id: 1, seed: 1, name: '<img>', color1: '#fff' }], {
    1: [{ id: 1, series_number: 1, high_seed_id: 1, high_seed_name: '<img>', winner_id: 1 }],
  });
  assert.match(html, /&lt;img&gt;/);
  assert.doesNotMatch(html, /<img>/);
});

test('team logos appear in existing and projected matchups', () => {
  const withLogos = teams.map(t => ({ ...t, logo_url: `/logo-${t.team_id}.png` }));
  const completed = first.map((s, i) => ({ ...s, winner_id: [1, 2, 3, 4, 5, 6, 10, 9][i] }));
  const html = context.renderBracket({}, withLogos, { 1: completed });
  assert.equal((html.match(/src="\/logo-1\.png"/g) || []).length, 2);
  assert.match(html, /class="b-logo" src="\/logo-1\.png" alt=""/);
  const noLogo = context.seriesCard(first[0], teams, 0, 0);
  assert.match(noLogo, /b-logo-placeholder/);
});

test('conference and divisional brackets mirror saved rounds around the final', () => {
  const grouped = teams.slice(0, 8).map((t, i) => ({
    ...t, conference: i < 4 ? 'Western' : 'Eastern', division: i < 4 ? 'Norris' : 'Adams',
  }));
  const rounds = {
    1: [
      { id: 1, series_number: 1, high_seed_id: 5, low_seed_id: 6, winner_id: 5 },
      { id: 2, series_number: 2, high_seed_id: 1, low_seed_id: 2, winner_id: 1 },
      { id: 3, series_number: 3, high_seed_id: 7, low_seed_id: 8, winner_id: 7 },
      { id: 4, series_number: 4, high_seed_id: 3, low_seed_id: 4, winner_id: 3 },
    ],
    2: [
      { id: 5, series_number: 1, high_seed_id: 5, low_seed_id: 7, winner_id: 7 },
      { id: 6, series_number: 2, high_seed_id: 1, low_seed_id: 3, winner_id: 1 },
    ],
    3: [{ id: 7, series_number: 1, high_seed_id: 7, low_seed_id: 1, winner_id: 1 }],
  };
  const html = context.renderBracket({}, grouped, rounds);
  assert.match(html, /bracket-grid-mirrored/);
  assert.ok(html.indexOf('West · Quarterfinals') < html.indexOf('West · Semifinals'));
  assert.ok(html.indexOf('West · Semifinals') < html.indexOf('b-center'));
  assert.ok(html.indexOf('b-center') < html.indexOf('East · Semifinals'));
  assert.ok(html.indexOf('East · Semifinals') < html.indexOf('East · Quarterfinals'));
  assert.ok(html.indexOf('data-series-id="2"') < html.indexOf('b-center'));
  assert.ok(html.indexOf('data-series-id="1"') > html.indexOf('b-center'));
  assert.equal((html.match(/data-series-id=/g) || []).length, 7);
  assert.match(html, /b-champ-name">Team 1/);
  assert.match(html, /class="b-round-title b-center-title">Finals<\/div>/);
  assert.doesNotMatch(html, /b-final-title/);
});

test('does not guess sides for missing assignments, cross-conference matchups or uncertain projections', () => {
  const grouped = teams.slice(0, 4).map((t, i) => ({ ...t, conference: i < 2 ? 'West' : 'East' }));
  const rounds = { 1: [
    { id: 1, series_number: 1, high_seed_id: 1, low_seed_id: 2 },
    { id: 2, series_number: 2, high_seed_id: 3, low_seed_id: 4 },
  ] };
  assert.match(context.renderBracket({}, grouped, rounds), /bracket-grid-mirrored/);
  assert.doesNotMatch(context.renderBracket({}, grouped.map((t, i) => i ? t : { ...t, conference: '' }), rounds), /bracket-grid-mirrored/);
  const crossed = { 1: [
    { id: 1, series_number: 1, high_seed_id: 1, low_seed_id: 3 },
    { id: 2, series_number: 2, high_seed_id: 2, low_seed_id: 4 },
  ] };
  assert.doesNotMatch(context.renderBracket({}, grouped, crossed), /bracket-grid-mirrored/);
  const unresolved = { 1: [
    ...rounds[1],
    { id: 3, series_number: 3, high_seed_id: 1, low_seed_id: 2 },
    { id: 4, series_number: 4, high_seed_id: 3, low_seed_id: 4 },
  ] };
  assert.doesNotMatch(context.renderBracket({}, grouped, unresolved), /bracket-grid-mirrored/);
});

test('connectors approach mirrored cards from their nearest side', () => {
  const makeCard = (left, round, winner, high, low) => ({
    dataset: { round: String(round), winner: String(winner || ''), high: String(high || ''), low: String(low || '') },
    getBoundingClientRect: () => ({ left, right: left + 180, top: 100, bottom: 188 }),
  });
  const west = makeCard(0, 0, 1, 1, 2);
  const east = makeCard(800, 0, 3, 3, 4);
  const final = makeCard(400, 1, 1, 1, 3);
  const champion = { getBoundingClientRect: () => ({ left: 400, right: 580, top: -100, bottom: 80 }) };
  const svg = { setAttribute() {}, innerHTML: '' };
  const grid = {
    scrollWidth: 1000, scrollHeight: 300, classList: { contains: () => true },
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    querySelectorAll: () => [west, east, final], querySelector: () => champion,
  };
  context.document.getElementById = id => id === 'bracket-svg' ? svg : grid;
  context.drawBracketLines();
  assert.match(svg.innerHTML, /M 180 144 H 290 V 144 H 400/);
  assert.match(svg.innerHTML, /M 800 144 H 690 V 144 H 580/);
  assert.match(svg.innerHTML, /M 490 100 V 80/);
  context.document.getElementById = () => null;
});

test('mirrored bracket fits and expands with its container', () => {
  const grid = {
    parentElement: { clientWidth: 738 }, offsetWidth: 1476,
    classList: { contains: () => true }, style: {},
  };
  const originalDraw = context.drawBracketLines;
  context.drawBracketLines = () => {};
  context.document.getElementById = () => grid;
  context.fitBracket();
  assert.equal(grid.style.zoom, 0.5);
  grid.parentElement.clientWidth = 1600;
  context.fitBracket();
  assert.equal(grid.style.zoom, 1);
  context.window.innerWidth = 390;
  grid.parentElement.clientWidth = 350;
  context.fitBracket();
  assert.equal(grid.style.zoom, 1);
  context.window.innerWidth = 1000;
  context.fitBracket();
  assert.equal(grid.style.zoom, 350 / 1476);
  delete context.window.innerWidth;
  context.drawBracketLines = originalDraw;
  context.document.getElementById = () => null;
});

test('series detail numbers games in their returned order', async () => {
  const nodes = Object.fromEntries(['series-detail', 'sp-title', 'sp-meta', 'sp-matchup', 'sp-games'].map(id => [id, { style: {}, scrollIntoView() {} }]));
  const ctx = vm.createContext({
    window: { addEventListener() {} },
    document: { title: '', getElementById: id => nodes[id] },
    fetch: async () => ({ ok: true, json: async () => [
      { id: 101, date: '2026-12-01', home_team_name: 'Home', away_team_name: 'Away', status: 'complete', home_score: 3, away_score: 1 },
      { id: 102, date: '2026-12-01', home_team_name: 'Away', away_team_name: 'Home', status: 'scheduled' },
    ] }),
  });

  vm.runInContext(fs.readFileSync(require.resolve('../public/playoffs.js'), 'utf8') +
    '\n_bracketData = { playoff: { series_length: 7 }, teams: [], rounds: { 1: [{ id: 5, series_number: 1, round_number: 1, high_seed_name: "Home", low_seed_name: "Away" }] } }; window.API = "/api";', ctx);
  ctx.API = '/api';
  await ctx.openSeriesDetail(5);
  assert.match(nodes['sp-games'].innerHTML, /<th>Game<\/th><th>Date<\/th>/);
  assert.match(nodes['sp-games'].innerHTML, /game\.html\?id=101[\s\S]*?<td>Game 1<\/td>/);
  assert.match(nodes['sp-games'].innerHTML, /game\.html\?id=102[\s\S]*?<td>Game 2<\/td>/);
});

test('series detail displays manually assigned game numbers including gaps', async () => {
  const nodes = Object.fromEntries(['series-detail', 'sp-title', 'sp-meta', 'sp-matchup', 'sp-games'].map(id => [id, { style: {}, scrollIntoView() {} }]));
  const ctx = vm.createContext({
    window: { addEventListener() {} },
    document: { title: '', getElementById: id => nodes[id] },
    fetch: async () => ({ ok: true, json: async () => [
      { id: 101, game_number: 4, date: '2026-12-01', home_team_name: 'Home', away_team_name: 'Away', status: 'scheduled' },
    ] }),
  });
  vm.runInContext(fs.readFileSync(require.resolve('../public/playoffs.js'), 'utf8') +
    '\n_bracketData = { playoff: { series_length: 7 }, teams: [], rounds: { 1: [{ id: 5, series_number: 1, round_number: 1, high_seed_name: "Home", low_seed_name: "Away" }] } };', ctx);
  ctx.API = '/api';
  await ctx.openSeriesDetail(5);
  assert.match(nodes['sp-games'].innerHTML, /<td>Game 4<\/td>/);
});
