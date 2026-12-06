'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Client } = require('pg');
const { numberSeriesGames, assignSeriesNumber } = require('../playoff-series-games');

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('series management links, unlinks, numbers and creates without deleting games or stats', { skip: !url }, async () => {
  const client = new Client({ connectionString: url, ssl: url.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE teams (id integer PRIMARY KEY, name text) ON COMMIT DROP;
      CREATE TEMP TABLE playoffs (id integer PRIMARY KEY, season_id integer, playoff_season_id integer, series_length integer) ON COMMIT DROP;
      CREATE TEMP TABLE playoff_series (id integer PRIMARY KEY, playoff_id integer, round_number integer,
        high_seed_id integer, low_seed_id integer, high_seed_wins integer, low_seed_wins integer, winner_id integer) ON COMMIT DROP;
      CREATE TEMP TABLE games (id serial PRIMARY KEY, home_team_id integer, away_team_id integer,
        home_score integer DEFAULT 0, away_score integer DEFAULT 0, date text, game_time text,
        status text, season_id integer, playoff_series_id integer, series_game_number integer,
        is_forfeit integer DEFAULT 0, forfeit_winner text) ON COMMIT DROP;
      CREATE TEMP TABLE game_player_stats (game_id integer, player_name text) ON COMMIT DROP;
      INSERT INTO teams VALUES (1,'A'), (2,'B'), (3,'C');
      INSERT INTO playoffs VALUES (1, 11, 10, 3);
      INSERT INTO playoff_series VALUES (7,1,1,1,2,1,0,NULL);
      INSERT INTO games (id,home_team_id,away_team_id,home_score,away_score,date,status,season_id,playoff_series_id) VALUES
        (1,1,2,4,1,'2024-01-01','complete',10,7),
        (2,2,1,0,0,'2024-01-02','scheduled',10,7),
        (3,1,2,3,1,'2024-01-03','complete',10,NULL),
        (4,1,3,1,2,'2024-01-03','complete',10,NULL),
        (5,1,2,1,2,'2024-01-03','complete',11,NULL);
      SELECT setval(pg_get_serial_sequence('games','id'),5);
      INSERT INTO game_player_stats VALUES (1,'Player');
    `);
    const prepare = sql => {
      let n = 0;
      const converted = sql.replace(/\?/g, () => `$${++n}`);
      return {
        all: async (...args) => (await client.query(converted, args)).rows,
        get: async (...args) => (await client.query(converted, args)).rows[0],
        run: async (...args) => {
          const q = /^\s*INSERT/i.test(converted) ? `${converted} RETURNING *` : converted;
          const result = await client.query(q, args);
          return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id };
        },
      };
    };
    const db = { prepare, transaction: async fn => {
      await client.query('SAVEPOINT operation');
      try { await fn({ prepare }); await client.query('RELEASE SAVEPOINT operation'); }
      catch (err) { await client.query('ROLLBACK TO SAVEPOINT operation'); await client.query('RELEASE SAVEPOINT operation'); throw err; }
    } };
    const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
    const routes = {};
    const owner = () => {};
    const app = { get: (path, middleware, fn) => { assert.equal(middleware, owner); routes.get = fn; },
      post: (path, middleware, fn) => { assert.equal(middleware, owner); routes.post = fn; } };
    const ctx = vm.createContext({ db, app, requireOwner: owner, console, numberSeriesGames, assignSeriesNumber,
      parseGameTime: t => t && /^\d{2}:\d{2}$/.test(t) ? t : null,
      capScoreDifferential: (h, a) => ({ home_score: h, away_score: a }),
      gameWinnerSide: g => g.home_score > g.away_score ? 'home' : g.away_score > g.home_score ? 'away' : null });
    vm.runInContext(source.slice(source.indexOf("app.get('/api/playoff-series/:id/manage-games'"),
      source.indexOf('// PATCH /api/playoffs/:playoffId/teams/:teamId')), ctx);
    async function call(method, body) {
      const response = { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.body = data; return this; } };
      await routes[method]({ params: { id: 7 }, body }, response);
      return response;
    }

    let response = await call('get');
    assert.deepEqual(Array.from(response.body.candidates, g => g.id), [3, 5]);
    response = await call('post', { action: 'number', game_id: 2, number: 1 });
    assert.equal(response.statusCode, 200);
    response = await call('get');
    assert.deepEqual(Array.from(response.body.games, g => [g.id, g.game_number]), [[2, 1], [1, 2]]);
    assert.equal((await call('post', { action: 'number', game_id: 1, number: 0 })).statusCode, 400);
    assert.equal((await call('post', { action: 'link', game_id: 4 })).statusCode, 409);
    assert.equal((await call('post', { action: 'link', game_id: 5 })).statusCode, 409);
    assert.equal((await client.query('SELECT season_id FROM games WHERE id=5')).rows[0].season_id, 11);
    assert.equal((await call('post', { action: 'link', game_id: 3 })).statusCode, 200);
    assert.equal((await client.query('SELECT winner_id FROM playoff_series WHERE id=7')).rows[0].winner_id, 1);
    assert.equal((await call('post', { action: 'unlink', game_id: 1 })).statusCode, 200);
    assert.equal((await client.query('SELECT playoff_series_id FROM games WHERE id=1')).rows[0].playoff_series_id, null);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM game_player_stats WHERE game_id=1')).rows[0].n, 1);
    assert.equal((await client.query('SELECT count(*)::int AS n FROM games WHERE id=2')).rows[0].n, 1);
    assert.equal((await client.query('SELECT winner_id FROM playoff_series WHERE id=7')).rows[0].winner_id, null);
    assert.equal((await call('post', { action: 'create', date: '2024-02-31', home_team_id: 1, status: 'scheduled' })).statusCode, 400);
    assert.equal((await call('post', { action: 'create', date: '2024-02-01', game_time: '20:00', home_team_id: 2,
      status: 'complete', home_score: 4, away_score: 3 })).statusCode, 200);
    assert.equal((await call('post', { action: 'link', game_id: 5, move_from_regular: true })).statusCode, 200);
    assert.equal((await client.query('SELECT season_id FROM games WHERE id=5')).rows[0].season_id, 10);
    response = await call('get');
    assert.equal(response.body.games.length, 4);
    assert.equal(response.body.games[2].status, 'complete');
  } finally { await client.query('ROLLBACK').catch(() => {}); await client.end(); }
});
