const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { Client } = require('pg');
const { rookieEligibility } = require('../rookie-eligibility');

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('rookie eligibility counts earlier league seasons, not current playoffs or later seasons', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE seasons (id int, league_type text, sort_order int, is_playoff int, parent_season_id int) ON COMMIT DROP;
      CREATE TEMP TABLE playoffs (id int, season_id int, playoff_season_id int) ON COMMIT DROP;
      CREATE TEMP TABLE playoff_series (id int, playoff_id int) ON COMMIT DROP;
      CREATE TEMP TABLE games (id int, season_id int, playoff_series_id int, status text) ON COMMIT DROP;
      CREATE TEMP TABLE game_player_stats (game_id int, player_name text) ON COMMIT DROP;
      CREATE TEMP TABLE season_player_stats (season_id int, player_name text, games_played int) ON COMMIT DROP;
      INSERT INTO seasons VALUES
        (1,'threes',1,0,NULL),(2,'threes',2,0,NULL),(3,'threes',3,0,NULL),
        (4,'threes',20,1,1),(5,'threes',21,1,NULL),(6,'sixes',4,0,NULL);
      INSERT INTO playoffs VALUES (1,1,4),(2,2,5);
      INSERT INTO playoff_series VALUES (1,1),(2,2);
      INSERT INTO games VALUES (1,1,NULL,'complete'),(2,2,NULL,'complete'),(3,3,NULL,'complete');
      INSERT INTO games SELECT n,4,NULL,'complete' FROM generate_series(10,17) n;
      INSERT INTO games SELECT n,5,NULL,'complete' FROM generate_series(20,25) n;
      INSERT INTO games SELECT n,6,NULL,'complete' FROM generate_series(30,35) n;
      INSERT INTO games SELECT n,2,NULL,'complete' FROM generate_series(40,45) n;
      INSERT INTO games SELECT n,1,NULL,'complete' FROM generate_series(50,55) n;
      INSERT INTO games SELECT n,1,1,'complete' FROM generate_series(60,65) n;
      INSERT INTO game_player_stats SELECT 1, n FROM unnest(ARRAY['Sphx123','Five','Six','Other league','Historical','Future','Mixed']) n;
      INSERT INTO game_player_stats SELECT n,' SPhx123 ' FROM generate_series(10,17) n;
      INSERT INTO game_player_stats SELECT n,'FIVE' FROM generate_series(20,24) n;
      INSERT INTO game_player_stats SELECT n,'Six' FROM generate_series(20,25) n;
      INSERT INTO game_player_stats SELECT n,'Other league' FROM generate_series(30,35) n;
      INSERT INTO game_player_stats SELECT n,'Future' FROM generate_series(40,45) n;
      INSERT INTO game_player_stats VALUES (2,'Future');
      INSERT INTO game_player_stats SELECT n,'Future' FROM generate_series(50,55) n;
      INSERT INTO game_player_stats VALUES (1,'Series rookie');
      INSERT INTO game_player_stats SELECT n,'Series rookie' FROM generate_series(60,65) n;
      INSERT INTO game_player_stats SELECT n,'Mixed' FROM generate_series(20,24) n;
      INSERT INTO season_player_stats VALUES (2,'Historical',6),(5,'Mixed',5),(1,'Imported rookie',12);
    `);
    const db = { prepare(sql) {
      let n = 0;
      const query = sql.replace(/\?/g, () => `$${++n}`);
      return { all: async (...args) => (await client.query(query, args)).rows };
    } };
    const regular = await rookieEligibility(db, 1);
    const names = new Map(regular.map(row => [row.name, Number(row.prior_gp)]));
    assert.equal(names.get('sphx123'), 0);
    assert.equal(names.get('series rookie'), 0);
    assert.equal(names.get('five'), 5);
    assert.equal(names.has('six'), false);
    assert.equal(names.get('other league'), 0);
    assert.equal(names.has('historical'), false);
    assert.equal(names.get('mixed'), 5);
    assert.equal(names.get('imported rookie'), 0);
    const earlier = await rookieEligibility(db, 2);
    assert.equal(earlier.find(row => row.name === 'future').prior_gp, '0');
    const playoff = await rookieEligibility(db, 4);
    assert.equal(playoff.find(row => row.name === 'sphx123').prior_gp, '0');
    assert.equal((await rookieEligibility(db, 1, 5)).some(row => row.name === 'five'), false);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('rookie watch shows all players by default without changing the regular stats default', () => {
  const source = fs.readFileSync(require.resolve('../public/stats.js'), 'utf8');
  const declaration = source.match(/let statsPlayerLimit = .*?;/)[0];
  for (const [search, expected] of [['?view=rookies', 0], ['', 10]]) {
    const context = vm.createContext({ URLSearchParams, window: { location: { search } } });
    assert.equal(vm.runInContext(`${declaration} statsPlayerLimit`, context), expected);
  }
});

test('rookie watch renders more than ten eligible players', () => {
  const source = fs.readFileSync(require.resolve('../public/stats.js'), 'utf8');
  const root = { innerHTML: '', firstElementChild: null };
  const context = vm.createContext({
    URLSearchParams, URL,
    window: { location: { search: '?view=rookies' } },
    document: { getElementById: () => root },
    SKATER_COLS: [], GOALIE_COLS: [],
  });
  vm.runInContext(source.slice(0, source.indexOf('\nif (rookieMode) {')), context);
  vm.runInContext(`
    leagueData.threes.skaters = Array.from({ length: 15 }, (_, i) => ({ name: 'Rookie ' + i, points: i }));
    rookieNames = new Set(leagueData.threes.skaters.map(p => p.name.toLowerCase()));
    renderSkaters('threes');
  `, context);
  assert.match(root.innerHTML, /Rookie 0/);
  assert.equal((root.innerHTML.match(/class="player-link"/g) || []).length, 15);
});
