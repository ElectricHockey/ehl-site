const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { removeSeasonTeam, SeasonTeamRemovalError } = require('../season-team-removal');

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('season removal preserves other seasons and refuses to discard history', { skip: !connectionString }, async () => {
  const { Client } = require('pg');
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE seasons (id int PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE teams (id int PRIMARY KEY) ON COMMIT DROP;
      CREATE TEMP TABLE playoffs (id int, season_id int, playoff_season_id int) ON COMMIT DROP;
      CREATE TEMP TABLE playoff_series (id int, playoff_id int, high_seed_id int, low_seed_id int, winner_id int) ON COMMIT DROP;
      CREATE TEMP TABLE playoff_teams (playoff_id int, team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE games (id int, season_id int, playoff_series_id int, home_team_id int, away_team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE game_player_stats (game_id int, team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_player_stats (season_id int, team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_award_teams (season_id int, team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE award_votes (season_id int, voter_team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_team_conf (id int, season_id int, team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE season_rosters (player_id int, season_id int, team_id int) ON COMMIT DROP;
      INSERT INTO seasons VALUES (1), (2), (3);
      INSERT INTO teams VALUES (19), (20);
      INSERT INTO season_team_conf VALUES (1, 1, 19), (2, 2, 19);
      INSERT INTO season_rosters VALUES (1, 1, 19), (1, 2, 19), (2, 1, 20);
    `);
    const tx = { prepare(sql) {
      let n = 0;
      const query = sql.replace(/\?/g, () => `$${++n}`);
      return {
        get: async (...args) => (await client.query(query, args)).rows[0],
        all: async (...args) => (await client.query(query, args)).rows,
        run: async (...args) => client.query(query, args),
      };
    } };
    await client.query('INSERT INTO games VALUES (1, 1, NULL, 19, 20)');
    await assert.rejects(removeSeasonTeam(tx, 1, 19), err => err instanceof SeasonTeamRemovalError && err.status === 409);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM season_rosters WHERE season_id = 1 AND team_id = 19')).rows[0].n, 1);
    await client.query('DELETE FROM games');
    await client.query('INSERT INTO playoffs VALUES (1, 1, 3); INSERT INTO playoff_series VALUES (7, 1, 20, NULL, NULL); INSERT INTO games VALUES (2, NULL, 7, 19, 20)');
    await assert.rejects(removeSeasonTeam(tx, 1, 19), err => err.status === 409);
    await client.query('DELETE FROM games; DELETE FROM playoff_series; DELETE FROM playoffs');
    await client.query('INSERT INTO season_player_stats VALUES (1, 19)');
    await assert.rejects(removeSeasonTeam(tx, 1, 19), err => err.status === 409);
    await client.query('DELETE FROM season_player_stats');
    await client.query('INSERT INTO season_award_teams VALUES (1, 19)');
    await assert.rejects(removeSeasonTeam(tx, 1, 19), err => err.status === 409);
    await client.query('DELETE FROM season_award_teams; INSERT INTO award_votes VALUES (1, 19)');
    await assert.rejects(removeSeasonTeam(tx, 1, 19), err => err.status === 409);
    await client.query('DELETE FROM award_votes');
    await removeSeasonTeam(tx, 1, 19);
    assert.deepEqual((await client.query('SELECT season_id FROM season_team_conf WHERE team_id = 19')).rows, [{ season_id: 2 }]);
    assert.deepEqual((await client.query('SELECT season_id FROM season_rosters WHERE team_id = 19')).rows, [{ season_id: 2 }]);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM teams WHERE id = 19')).rows[0].n, 1);
    await assert.rejects(removeSeasonTeam(tx, 1, 19), err => err.status === 404);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('season removal endpoint requires owner access and reports conflicts', async () => {
  const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
  let handler, middleware;
  const ownerOnly = () => {};
  const context = vm.createContext({
    app: { delete: (_path, guard, fn) => { middleware = guard; handler = fn; } },
    requireOwner: ownerOnly, SeasonTeamRemovalError, removeSeasonTeam,
    db: { transaction: async () => { throw new SeasonTeamRemovalError(409, 'History exists'); } },
    console,
  });
  const start = source.indexOf("app.delete('/api/seasons/:id/teams/:teamId'");
  vm.runInContext(source.slice(start, source.indexOf('// GET /api/seasons/:id/team-conf', start)), context);
  assert.equal(middleware, ownerOnly);
  const response = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.data = data; return this; } });
  let r = response();
  await handler({ params: { id: 'invalid', teamId: '19' } }, r);
  assert.equal(r.statusCode, 400);
  r = response();
  await handler({ params: { id: '1', teamId: '19' } }, r);
  assert.equal(r.statusCode, 409);
  assert.equal(r.data.error, 'History exists');
});

test('team button uses season-scoped removal, and cancellation sends no requests', async () => {
  const source = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
  const code = source.slice(source.indexOf('function teamRemovalButton('), source.indexOf('async function loadTeams('))
    + source.slice(source.indexOf('async function deleteTeam('), source.indexOf('async function mergeTeams('));
  const requests = [];
  let confirmed = false;
  const context = vm.createContext({
    API: '/api', allSeasons: [{ id: 1, name: 'Season One' }],
    confirm: () => confirmed, alert: () => {}, adminHeaders: () => ({}),
    fetch: async (url, opts) => { requests.push([url, opts.method]); return { ok: true }; },
    loadTeams: async () => {}, loadPlayers: async () => {}, loadGames: async () => {},
    loadRegPlayers: async () => {}, loadRoster: async () => {},
  });
  vm.runInContext(code, context);
  assert.match(context.teamRemovalButton(19, 1), /removeTeamFromSeason\(19,1\).*Remove/);
  assert.match(context.teamRemovalButton(19, null), /deleteTeam\(19\).*Delete/);
  await context.removeTeamFromSeason(19, 1);
  await context.deleteTeam(19);
  assert.equal(requests.length, 0);
  confirmed = true;
  await context.removeTeamFromSeason(19, 1);
  assert.deepEqual(requests[0], ['/api/seasons/1/teams/19', 'DELETE']);
  await context.deleteTeam(19);
  assert.deepEqual(requests[1], ['/api/teams/19', 'DELETE']);
});

test('admin and schedule delete actions require confirmation', async () => {
  const admin = fs.readFileSync(require.resolve('../public/admin.js'), 'utf8');
  const schedule = fs.readFileSync(require.resolve('../public/schedule.js'), 'utf8');
  const cases = [
    [admin, 'async function deleteSeason(', 'async function managePlayoffLines(', 'deleteSeason', [1, false]],
    [admin, 'async function deleteTeam(', 'async function removeTeamFromSeason(', 'deleteTeam', [19]],
    [admin, 'async function deletePlayer(', 'async function refreshMergeDropdowns(', 'deletePlayer', [1]],
    [admin, 'async function deleteGame(', '// ── Game Stats Editor', 'deleteGame', [1]],
    [admin, 'async function deletePlayoff(', "document.getElementById('po-season')", 'deletePlayoff', [1]],
    [schedule, 'async function deleteGame(', '// ── Init', 'deleteGame', [1]],
  ];
  for (const [source, start, end, name, args] of cases) {
    let prompts = 0;
    let requests = 0;
    const context = vm.createContext({
      confirm: () => { prompts++; return false; },
      fetch: () => { requests++; },
      allGames: [], API: '/api',
    });
    vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))), context);
    await context[name](...args);
    assert.equal(prompts, 1, name);
    assert.equal(requests, 0, name);
  }
});
