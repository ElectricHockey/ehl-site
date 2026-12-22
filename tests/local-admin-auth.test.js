const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const authSource = source.slice(source.indexOf('const DISCORD_STATE_SECRET ='), source.indexOf('function requirePlayer('));

function auth(env = {}) {
  const user = { role: 'game_admin', discord_id: 'owner' };
  const db = { prepare: () => ({ get: async () => user }) };
  const context = vm.createContext({ process: { env }, crypto, Buffer, URL, db, isOwnerUser: u => u.discord_id === 'owner', user });
  vm.runInContext(authSource, context);
  return context;
}

function request(overrides = {}) {
  return {
    hostname: 'localhost',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: 'localhost:3000' },
    ...overrides,
  };
}

async function authorized(context, req, middleware = 'requireAdmin') {
  let allowed = false;
  const res = { status() { return this; }, json() { return this; } };
  await context[middleware](req, res, () => { allowed = true; });
  return allowed;
}

test('local auto-admin is opt-in and limited to direct local development requests', async () => {
  assert.equal(await authorized(auth(), request()), false);
  const a = auth({ LOCAL_DEV_AUTO_ADMIN: '1' });
  assert.equal(await authorized(a, request()), true);
  assert.equal(await authorized(a, request({ socket: { remoteAddress: '192.0.2.1' } })), false);
  assert.equal(await authorized(a, request({ hostname: 'example.com' })), false);
  assert.equal(await authorized(a, request({ headers: { host: 'localhost:3000', 'x-forwarded-for': '127.0.0.1' } })), false);
  assert.equal(await authorized(a, request({ headers: { host: 'localhost:3000', origin: 'https://example.com' } })), false);
  assert.equal(await authorized(a, request({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } })), true);
  for (const deployment of [{ VERCEL: '1' }, { NODE_ENV: 'production' }, { AWS_LAMBDA_FUNCTION_NAME: 'app' }]) {
    assert.equal(await authorized(auth({ LOCAL_DEV_AUTO_ADMIN: '1', ...deployment }), request()), false);
  }
});

test('local owner tokens cannot be reused remotely or without the bypass', async () => {
  const a = auth({ LOCAL_DEV_AUTO_ADMIN: '1', DISCORD_STATE_SECRET: 'test-secret' });
  const token = a._signAdminToken(0, 'Local Dev', 'owner');
  const withToken = { host: 'localhost:3000', 'x-admin-token': token };
  assert.equal(await authorized(a, request({ headers: withToken }), 'requireOwner'), true);
  assert.equal(await authorized(a, request({ headers: withToken, socket: { remoteAddress: '192.0.2.1' } }), 'requireOwner'), false);
  assert.equal(await authorized(auth({ DISCORD_STATE_SECRET: 'test-secret' }), request({ headers: withToken }), 'requireOwner'), false);
  assert.equal(await authorized(auth({ VERCEL: '1', LOCAL_DEV_AUTO_ADMIN: '1', DISCORD_STATE_SECRET: 'test-secret' }), request({ headers: withToken }), 'requireOwner'), false);
});

test('ordinary signed admin sessions still work and production has no default signing key', async () => {
  const a = auth({ NODE_ENV: 'production', DISCORD_STATE_SECRET: 'test-secret' });
  const token = a._signAdminToken(42, 'Owner', 'owner');
  const remote = request({ hostname: 'example.com', socket: { remoteAddress: '192.0.2.1' }, headers: { 'x-admin-token': token } });
  assert.equal(await authorized(a, remote, 'requireOwner'), true);
  const noSecret = auth({ VERCEL: '1' });
  assert.throws(() => noSecret._signAdminToken(42, 'Owner', 'owner'), /DISCORD_STATE_SECRET/);
  assert.equal(noSecret._verifyAdminToken(token), null);
});

test('a demoted game admin cannot reuse an old admin token as a moderator', async () => {
  const a = auth({ DISCORD_STATE_SECRET: 'test-secret' });
  a.user.discord_id = null;
  const token = a._signAdminToken(42, 'Player', 'game_admin');
  const req = request({ headers: { 'x-admin-token': token } });
  assert.equal(await authorized(a, req), true);
  a.user.role = 'moderator';
  assert.equal(await authorized(a, req), false);
  assert.equal(await authorized(a, req, 'requireOwner'), false);
});

test('moderator management is owner-only and cannot change admin roles', async () => {
  const routes = {};
  const app = {};
  for (const method of ['get', 'post', 'delete']) {
    app[method] = (path, middleware, handler) => { routes[`${method} ${path}`] = { middleware, handler }; };
  }
  const ownerOnly = () => {};
  const user = { id: 1, username: 'Player', role: null };
  const db = { prepare(sql) {
    return {
      get: async () => {
        if (sql.startsWith('UPDATE')) {
          if (sql.includes("SET role = 'moderator'")) {
            if (user.role && user.role !== 'moderator') return undefined;
            user.role = 'moderator';
          } else {
            if (user.role !== 'moderator') return undefined;
            user.role = null;
          }
          return { id: user.id };
        }
        return user;
      },
      all: async () => user.role === 'moderator' ? [user] : [],
    };
  } };
  const context = vm.createContext({ app, db, requireOwner: ownerOnly, isOwnerUser: u => u.owner });
  vm.runInContext(source.slice(source.indexOf("app.get('/api/admin/moderators'"), source.indexOf('// ── Easy admin setup')), context);
  for (const route of Object.values(routes)) assert.equal(route.middleware, ownerOnly);
  const response = () => ({ code: 200, status(c) { this.code = c; return this; }, json(data) { this.data = data; return this; } });
  const req = { params: { userId: 1 } };
  let r = response();
  await routes['post /api/admin/moderators/:userId'].handler(req, r);
  assert.equal(user.role, 'moderator');
  r = response();
  await routes['delete /api/admin/moderators/:userId'].handler(req, r);
  assert.equal(user.role, null);
  user.role = 'game_admin';
  r = response();
  await routes['post /api/admin/moderators/:userId'].handler(req, r);
  assert.equal(r.code, 400);
  r = response();
  await routes['delete /api/admin/moderators/:userId'].handler(req, r);
  assert.equal(r.code, 400);
  assert.equal(user.role, 'game_admin');
  user.role = null;
  user.owner = true;
  r = response();
  await routes['post /api/admin/moderators/:userId'].handler(req, r);
  assert.equal(r.code, 400);
});
