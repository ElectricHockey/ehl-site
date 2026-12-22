const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { register, linkVerifiedDiscordPlayer } = require('../pending-staff-roles');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING;

test('pending staff assignments can be changed, removed, or manually activated', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE players (id int PRIMARY KEY, name text, discord text, user_id int, team_id int, discord_id text) ON COMMIT DROP;
      CREATE TEMP TABLE teams (id int PRIMARY KEY, name text) ON COMMIT DROP;
      CREATE TEMP TABLE users (id int PRIMARY KEY, username text, role text, discord_id text) ON COMMIT DROP;
      CREATE TEMP TABLE pending_staff_roles (player_id int PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
        role text NOT NULL CHECK (role IN ('game_admin', 'moderator'))) ON COMMIT DROP;
      INSERT INTO players VALUES (1, 'Unregistered', NULL, NULL, NULL, NULL), (2, 'Other', NULL, NULL, NULL, NULL);
      INSERT INTO users VALUES (4, 'Account', NULL, NULL), (5, 'Owner', NULL, 'owner');
    `);
    const db = {
      prepare(sql) {
        let n = 0;
        const query = sql.replace(/\?/g, () => `$${++n}`);
        return {
          get: async (...args) => (await client.query(query, args)).rows[0],
          all: async (...args) => (await client.query(query, args)).rows,
          run: async (...args) => client.query(query, args),
        };
      },
      async transaction(fn) { await fn(db); },
    };
    const routes = {};
    const app = {};
    const owner = () => {};
    for (const method of ['get', 'post', 'delete']) {
      app[method] = (path, middleware, handler) => { routes[`${method} ${path}`] = handler; assert.equal(middleware, owner); };
    }
    register(app, { db, requireOwner: owner, isOwnerUser: user => user.discord_id === 'owner' });
    const call = async (route, playerId, body = {}, query = {}) => {
      const response = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
      await routes[route]({ params: { playerId }, body, query }, response);
      return response;
    };
    const add = 'post /api/admin/pending-staff-roles/:playerId';
    const activate = 'post /api/admin/pending-staff-roles/:playerId/activate';
    const remove = 'delete /api/admin/pending-staff-roles/:playerId';
    let response = await call('get /api/admin/staff-players/search', null, {}, { q: 'unreg' });
    assert.equal(response.data[0].name, 'Unregistered');
    assert.equal((await call(add, 1, { role: 'owner' })).code, 400);
    assert.equal((await call(add, 'invalid', { role: 'moderator' })).code, 400);
    assert.equal((await call(add, 1, { role: 'game_admin' })).code, 200);
    assert.equal((await call(activate, 1)).code, 409);
    assert.equal((await client.query('SELECT role FROM users WHERE id = 4')).rows[0].role, null);
    assert.equal((await call(add, 1, { role: 'moderator' })).code, 200);
    await client.query('UPDATE players SET user_id = 4 WHERE id = 1');
    response = await call('get /api/admin/pending-staff-roles');
    assert.equal(response.data[0].username, 'Account');
    assert.equal(response.data[0].role, 'moderator');
    assert.equal((await call(add, 1, { role: 'game_admin' })).code, 409);
    assert.equal((await call(activate, 1)).code, 200);
    assert.equal((await client.query('SELECT role FROM users WHERE id = 4')).rows[0].role, 'moderator');
    assert.equal((await call(activate, 1)).code, 404);
    assert.equal((await call(add, 2, { role: 'game_admin' })).code, 200);
    await client.query('UPDATE players SET user_id = 4 WHERE id = 2');
    assert.equal((await call(activate, 2)).code, 409);
    await client.query('UPDATE players SET user_id = 5 WHERE id = 2');
    assert.equal((await call(activate, 2)).code, 409);
    assert.equal((await call(remove, 2)).code, 200);
    assert.equal((await call(remove, 2)).code, 404);
    assert.equal((await client.query('SELECT role FROM users WHERE id = 4')).rows[0].role, 'moderator');
    await client.query('UPDATE players SET user_id = NULL WHERE id = 2');
    assert.equal((await call(add, 2, { role: 'game_admin' })).code, 200);
    await client.query('UPDATE users SET role = NULL WHERE id = 4');
    await client.query('UPDATE players SET user_id = 4 WHERE id = 2');
    assert.equal((await call(activate, 2)).code, 200);
    assert.equal((await client.query('SELECT role FROM users WHERE id = 4')).rows[0].role, 'game_admin');
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

test('registration requires OAuth and automatically grants only the matching pending role', { skip: !connectionString }, async () => {
  const client = new Client({ connectionString, ssl: connectionString.includes('localhost') ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      CREATE TEMP TABLE players (id serial PRIMARY KEY, name text, discord text, discord_id text, user_id int,
        position text, is_rostered int, team_id int) ON COMMIT DROP;
      CREATE TEMP TABLE users (id serial PRIMARY KEY, username text, platform text, email text, position text,
        discord text, discord_id text, role text) ON COMMIT DROP;
      CREATE TEMP TABLE pending_staff_roles (player_id int PRIMARY KEY REFERENCES players(id), role text NOT NULL) ON COMMIT DROP;
      INSERT INTO players (name, discord_id) VALUES ('Player A', '100'), ('Player B', '200');
      INSERT INTO pending_staff_roles VALUES (1, 'game_admin'), (2, 'moderator');
    `);
    const db = {
      prepare(sql) {
        let n = 0;
        const query = sql.replace(/\?/g, () => `$${++n}`);
        return {
          get: async (...args) => (await client.query(query, args)).rows[0],
          all: async (...args) => (await client.query(query, args)).rows,
          run: async (...args) => {
            const result = await client.query(/^\s*INSERT/i.test(query) ? `${query} RETURNING *` : query, args);
            return { lastInsertRowid: result.rows[0]?.id, changes: result.rowCount };
          },
        };
      },
      async transaction(fn) { await fn(db); },
    };
    const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
    const auth = source.slice(source.indexOf('const DISCORD_STATE_SECRET ='), source.indexOf('function requirePlayer('));
    const registration = source.slice(source.indexOf("app.post('/api/players/register'"), source.indexOf('// Discord-based login:'));
    let handler;
    const context = vm.createContext({
      process: { env: { DISCORD_STATE_SECRET: 'test-secret' } }, crypto, Buffer, URL, db,
      app: { post: (_route, fn) => { handler = fn; } }, console,
      isOwnerUser: user => user.discord_id === 'owner',
      require: name => { assert.equal(name, './pending-staff-roles'); return { linkVerifiedDiscordPlayer }; },
    });
    vm.runInContext(auth, context);
    vm.runInContext(registration, context);
    const call = async body => {
      const res = { code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } };
      await handler({ body }, res);
      return res;
    };
    const untrusted = { username: 'Fake', discord: 'discord-a', discord_id: '100' };
    assert.equal((await call(untrusted)).code, 400);
    const wrongPurpose = context._signPayload({ discord_id: '100', discord: 'discord-a', purpose: 'player', exp: Date.now() + 60000 });
    assert.equal((await call({ ...untrusted, discord_token: wrongPurpose })).code, 400);
    const expired = context._signPayload({ discord_id: '100', discord: 'discord-a', purpose: 'discord_registration', exp: Date.now() - 1 });
    assert.equal((await call({ ...untrusted, discord_token: expired })).code, 400);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM users')).rows[0].n, 0);

    const token = context._signPayload({ discord_id: '100', discord: 'discord-a', purpose: 'discord_registration', exp: Date.now() + 60000 });
    const created = await call({ ...untrusted, username: 'Actual A', discord_id: '200', discord_token: token });
    assert.equal(created.code, 201);
    assert.equal(created.data.player_id, 1);
    assert.deepEqual((await client.query('SELECT discord_id, role FROM users')).rows[0], { discord_id: '100', role: 'game_admin' });
    assert.deepEqual((await client.query('SELECT player_id FROM pending_staff_roles')).rows.map(row => row.player_id), [2]);

    const tokenB = context._signPayload({ discord_id: '200', discord: 'discord-b', purpose: 'discord_registration', exp: Date.now() + 60000 });
    const createdB = await call({ username: 'Actual B', discord_token: tokenB });
    assert.equal(createdB.code, 201);
    assert.equal((await client.query("SELECT role FROM users WHERE username = 'Actual B'")).rows[0].role, 'moderator');

    await client.query(`INSERT INTO players (name, discord_id) VALUES ('Ambiguous 1', '300'), ('Ambiguous 2', '300');
      INSERT INTO pending_staff_roles VALUES (3, 'game_admin'), (4, 'moderator');`);
    const tokenC = context._signPayload({ discord_id: '300', discord: 'discord-c', purpose: 'discord_registration', exp: Date.now() + 60000 });
    const createdC = await call({ username: 'Actual C', discord_token: tokenC });
    assert.equal(createdC.code, 201);
    assert.equal(createdC.data.merged, false);
    assert.equal((await client.query("SELECT role FROM users WHERE username = 'Actual C'")).rows[0].role, null);
    assert.equal((await client.query('SELECT COUNT(*)::int AS n FROM pending_staff_roles')).rows[0].n, 2);

    await client.query(`INSERT INTO users (username, discord_id, role) VALUES ('Existing', '400', 'game_admin');
      INSERT INTO players (name, discord_id) VALUES ('Player D', '400');
      INSERT INTO pending_staff_roles SELECT id, 'moderator' FROM players WHERE name = 'Player D';`);
    const user = (await client.query("SELECT id FROM users WHERE username = 'Existing'")).rows[0];
    const args = { userId: user.id, discordId: '400', discordName: 'discord-d', isOwnerUser: () => false };
    await linkVerifiedDiscordPlayer(db, args);
    assert.equal((await client.query('SELECT role FROM users WHERE id = $1', [user.id])).rows[0].role, 'game_admin');
    assert.equal((await client.query("SELECT COUNT(*)::int AS n FROM pending_staff_roles ps JOIN players p ON p.id=ps.player_id WHERE p.name='Player D'")).rows[0].n, 1);
    await client.query('UPDATE users SET role = NULL WHERE id = $1', [user.id]);
    await linkVerifiedDiscordPlayer(db, args);
    assert.equal((await client.query('SELECT role FROM users WHERE id = $1', [user.id])).rows[0].role, 'moderator');
    assert.equal((await client.query("SELECT COUNT(*)::int AS n FROM pending_staff_roles ps JOIN players p ON p.id=ps.player_id WHERE p.name='Player D'")).rows[0].n, 0);
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});
