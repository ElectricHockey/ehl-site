'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parseScheduleRow, inspectGameStats, buildStats, fetchGames } = require('../teamlinkt');

const teamCell = (name, score) => `<a><span>${name}</span></a>${score === null ? '' : `<span>(${score})</span>`}`;
const row = (home, away, id = 123) => ({
  0: 'Sat Oct 5, 2024',
  2: `Playoff <a href="/Leagues/event/21011/${id}">[Summary]</a>`,
  3: teamCell('Arizona Beauts', home),
  4: teamCell('Kitty Slayers', away),
  home_association_team_id: 1,
  away_assocation_team_id: 2,
});
const makeTeam = players => ({
  players: Object.fromEntries(players.map((p, i) => [i, { name: p.name }])),
  statistic: Object.fromEntries(players.map((p, i) => [i, {
    10: { value: p.gp || 0 }, 11: { value: p.goals || 0 },
    20: { value: p.ggp || 0 }, 21: { value: p.sa || 0 },
    22: { value: p.ga || 0 }, 23: { value: p.sv || 0 },
  }])),
});
const types = { group: {
  skater: { info: { type: 'offensive' }, list: [{ id: 10, abbreviation: 'SGP' }, { id: 11, abbreviation: 'G' }] },
  goalie: { info: { type: 'goalie' }, list: [
    { id: 20, abbreviation: 'GGP' }, { id: 21, abbreviation: 'SA' },
    { id: 22, abbreviation: 'GA' }, { id: 23, abbreviation: 'SV' },
  ] },
} };
const payload = (home, away = [{ name: 'Away', gp: 1, goals: 1 }]) => ({
  stats: { 1: makeTeam(home), 2: makeTeam(away) },
  stat_types: { 1: types, 2: types },
});
const names = rows => Object.values(rows).map(r => r[0]);

test('missing scores are not converted to completed 0–0 games', () => {
  const game = parseScheduleRow(row(null, null));
  assert.equal(game.home.score, null);
  assert.equal(game.away.score, null);
  assert.equal(parseScheduleRow(row(0, 0)).home.score, 0);
});

test('omits cumulative and ambiguous skaters while retaining valid teammates and goalies', () => {
  const game = parseScheduleRow(row(5, 9));
  const data = payload([
    { name: 'Jelk Jester', gp: 1, goals: 2 },
    { name: 'JELK JESTER', gp: 7, goals: 27 },
    { name: 'Cumulative', gp: 8, goals: 29 },
    { name: 'Valid', gp: 1, goals: 1 },
    { name: 'Goalie', ggp: 1, sa: 10, ga: 2, sv: 8 },
  ]);
  const { issues, checks } = inspectGameStats(data, game);
  const stats = buildStats(data, game, checks);
  assert.deepEqual(names(stats.skaters.away), ['Valid']);
  assert.deepEqual(names(stats.skaters.home), ['Away']);
  assert.deepEqual(names(stats.goalies.away), ['Goalie']);
  assert.match(issues.join('\n'), /duplicate skater Jelk Jester/);
  assert.match(issues.join('\n'), /Cumulative has 8 games/);
});

test('omits only the affected team skaters if their remaining goals exceed the score', () => {
  const game = parseScheduleRow(row(2, 4));
  const data = payload([
    { name: 'One', gp: 1, goals: 2 },
    { name: 'Two', gp: 1, goals: 1 },
    { name: 'Goalie', ggp: 1, sa: 10, ga: 4, sv: 6 },
  ]);
  const { issues, checks } = inspectGameStats(data, game);
  const stats = buildStats(data, game, checks);
  assert.deepEqual(names(stats.skaters.away), []);
  assert.deepEqual(names(stats.skaters.home), ['Away']);
  assert.deepEqual(names(stats.goalies.away), ['Goalie']);
  assert.match(issues.join('\n'), /3 player goals exceed the 2 team goals/);
});

test('omits cumulative and duplicate goalie rows without discarding valid skaters', () => {
  const game = parseScheduleRow(row(5, 9));
  const data = payload([
    { name: 'Skater', gp: 1, goals: 2 },
    { name: 'Goalie', ggp: 1, sa: 10, ga: 2, sv: 8 },
    { name: 'GOALIE', ggp: 1, sa: 10, ga: 2, sv: 8 },
    { name: 'Bad goalie', ggp: 3, sa: 20, ga: 10, sv: 10 },
  ]);
  const { issues, checks } = inspectGameStats(data, game);
  const stats = buildStats(data, game, checks);
  assert.deepEqual(names(stats.skaters.away), ['Skater']);
  assert.deepEqual(names(stats.goalies.away), []);
  assert.match(issues.join('\n'), /duplicate goalie/);
  assert.match(issues.join('\n'), /Bad goalie has inconsistent goalie stats/);
});

test('fetches all games and returns warnings for unavailable and inconsistent stats', async () => {
  const original = global.fetch;
  const originalKey = process.env.TEAMLINKT_API_KEY;
  process.env.TEAMLINKT_API_KEY = 'test-key';
  global.fetch = async (url, options) => {
    if (url.includes('getAllEvents')) return { ok: true, json: async () => ({
      recordsTotal: 4, data: [row(5, 9, 1), row(2, 3, 2), row(null, null, 3), row(1, null, 4)],
    }) };
    assert.equal(options.headers['X-Api-Key'], 'test-key');
    const id = new URLSearchParams(options.body).get('association_event_id');
    if (id === '2') return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ code: 200, payload: payload([
      { name: 'Cumulative', gp: 7, goals: 20 }, { name: 'Valid', gp: 1, goals: 1 },
    ]) }) };
  };
  try {
    const result = await fetchGames('25858');
    assert.equal(result.games.length, 4);
    assert.deepEqual(names(result.games.find(g => g.id === 'tl1').stats.skaters.away), ['Valid']);
    assert.equal(result.games.find(g => g.id === 'tl2').status, 'complete');
    assert.equal(result.games.find(g => g.id === 'tl3').status, 'scheduled');
    assert.equal(result.games.find(g => g.id === 'tl4').status, 'scheduled');
    assert.match(result.warnings.join('\n'), /Event 1: .*Cumulative/);
    assert.match(result.warnings.join('\n'), /Event 2: player stats unavailable: TeamLinkt returned HTTP 503/);
    assert.match(result.warnings.join('\n'), /Event 4: incomplete score/);
  } finally {
    global.fetch = original;
    if (originalKey === undefined) delete process.env.TEAMLINKT_API_KEY;
    else process.env.TEAMLINKT_API_KEY = originalKey;
  }
});

test('requires a configured TeamLinkt API key before importing', async () => {
  const originalKey = process.env.TEAMLINKT_API_KEY;
  delete process.env.TEAMLINKT_API_KEY;
  try {
    await assert.rejects(fetchGames('25858'), /TEAMLINKT_API_KEY is not configured/);
  } finally {
    if (originalKey !== undefined) process.env.TEAMLINKT_API_KEY = originalKey;
  }
});

test('import saves scheduled games, skips existing games and rolls back failed game stats', async () => {
  const savedGames = new Map(), savedStats = [];
  let nextId = 1;
  const prepare = (sql, pending = savedStats) => ({
    get: async (...args) => {
      if (sql.includes('FROM seasons WHERE id')) return { id: 1, name: 'Season 1', league_type: 'threes' };
      if (sql.includes('FROM teams WHERE name')) return { id: args[0] === 'Arizona Beauts' ? 1 : 2 };
      if (sql.includes('FROM games WHERE ea_match_id')) return savedGames.get(args[0]);
      throw new Error(`Unexpected query: ${sql}`);
    },
    run: async (...args) => {
      if (sql.includes('INSERT INTO games')) {
        assert.notEqual(args[2], null);
        assert.notEqual(args[3], null);
        const game = { id: nextId++, status: args[5], homeScore: args[2], awayScore: args[3] };
        savedGames.set(args[9], game);
        return { lastInsertRowid: game.id };
      }
      if (sql.includes('INSERT INTO game_player_stats')) {
        if (args[2] === 'Broken') throw new Error('insertion failed');
        pending.push(args[2]);
        return {};
      }
      throw new Error(`Unexpected write: ${sql}`);
    },
  });
  const db = { prepare, transaction: async fn => {
    const pending = [];
    await fn({ prepare: sql => prepare(sql, pending) });
    savedStats.push(...pending);
  } };
  let handler;
  const app = { post: (_path, _owner, fn) => { handler = fn; } };
  const source = fs.readFileSync(require.resolve('../server'), 'utf8');
  vm.runInNewContext(source.slice(source.indexOf("app.post('/api/admin/import-mso-json'"),
    source.indexOf('// Fetches a TeamLinkt season')), {
    app, db, requireOwner: () => {}, ensurePlayerRecord: async () => {}, console,
  });
  const game = (id, status, players) => ({
    id, date: 'Oct 5, 2024', home_team: 'Arizona Beauts', away_team: 'Kitty Slayers',
    home_score: 2, away_score: 1, status, game_type: 'regular',
    stats: { skaters: { _fields: ['PLAYER', 'POS', 'G'], away: Object.fromEntries(players.map((p, i) => [i, [p, 'F', 1]])), home: {} },
      goalies: { _fields: [], away: {}, home: {} } },
  });
  const games = [game('tl1', 'scheduled', []), game('tl2', 'complete', ['Good', 'Broken'])];
  const call = async () => {
    const res = { status(n) { this.statusCode = n; return this; }, json(data) { this.body = data; return this; } };
    await handler({ body: { season_id: 1, games } }, res);
    return res.body;
  };
  const first = await call();
  assert.equal(first.summary.games_created, 2);
  assert.equal(savedGames.get('mso:tl1').status, 'scheduled');
  assert.deepEqual([savedGames.get('mso:tl1').homeScore, savedGames.get('mso:tl1').awayScore], [0, 0]);
  assert.deepEqual(savedStats, []);
  assert.match(first.summary.errors.join('\n'), /tl2: stats not imported/);
  const second = await call();
  assert.equal(second.summary.games_skipped, 2);
  assert.equal(second.summary.games_created, 0);
  assert.deepEqual(savedStats, []);
});

test('import status shows source warnings and explains skipped existing games', async () => {
  const elements = {
    'tl-dest-season': { value: '1' }, 'tl-season-name': { value: '' },
    'tl-league-type': { value: 'threes' }, 'tl-import-status': { style: {} },
  };
  const source = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
  const context = vm.createContext({
    document: { getElementById: id => elements[id] },
    adminJsonHeaders: () => ({}),
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, summary: {
      season: 'Season 1', teams_created: 0, games_created: 1, games_skipped: 2,
      stats_imported: 1, playoff_series_created: 0, errors: [],
    } }) }),
  });
  vm.runInContext(source.slice(source.indexOf('function showMsoImportStatus'),
    source.indexOf('async function runTeamLinktImport')), context);
  await context.sendMsoImport([{}], { select: 'tl-dest-season', name: 'tl-season-name',
    league: 'tl-league-type', status: 'tl-import-status' }, ['Event 42: duplicate skater omitted']);
  const status = elements['tl-import-status'];
  assert.match(status.textContent, /complete with warnings/);
  assert.match(status.textContent, /Event 42: duplicate skater omitted/);
  assert.match(status.textContent, /previously saved stats were not changed/);
  assert.equal(status.style.color, '#d29922');
});
