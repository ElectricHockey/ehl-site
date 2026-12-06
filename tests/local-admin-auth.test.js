const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../server.js'), 'utf8');
const authSource = source.slice(source.indexOf('const DISCORD_STATE_SECRET ='), source.indexOf('function requirePlayer('));

function auth(env = {}) {
  const context = vm.createContext({ process: { env }, crypto, Buffer, URL });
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

function authorized(context, req, middleware = 'requireAdmin') {
  let allowed = false;
  const res = { status() { return this; }, json() { return this; } };
  context[middleware](req, res, () => { allowed = true; });
  return allowed;
}

test('local auto-admin is opt-in and limited to direct local development requests', () => {
  assert.equal(authorized(auth(), request()), false);
  const a = auth({ LOCAL_DEV_AUTO_ADMIN: '1' });
  assert.equal(authorized(a, request()), true);
  assert.equal(authorized(a, request({ socket: { remoteAddress: '192.0.2.1' } })), false);
  assert.equal(authorized(a, request({ hostname: 'example.com' })), false);
  assert.equal(authorized(a, request({ headers: { host: 'localhost:3000', 'x-forwarded-for': '127.0.0.1' } })), false);
  assert.equal(authorized(a, request({ headers: { host: 'localhost:3000', origin: 'https://example.com' } })), false);
  assert.equal(authorized(a, request({ headers: { host: 'localhost:3000', origin: 'http://localhost:3000' } })), true);
  for (const deployment of [{ VERCEL: '1' }, { NODE_ENV: 'production' }, { AWS_LAMBDA_FUNCTION_NAME: 'app' }]) {
    assert.equal(authorized(auth({ LOCAL_DEV_AUTO_ADMIN: '1', ...deployment }), request()), false);
  }
});

test('local owner tokens cannot be reused remotely or without the bypass', () => {
  const a = auth({ LOCAL_DEV_AUTO_ADMIN: '1', DISCORD_STATE_SECRET: 'test-secret' });
  const token = a._signAdminToken(0, 'Local Dev', 'owner');
  const withToken = { host: 'localhost:3000', 'x-admin-token': token };
  assert.equal(authorized(a, request({ headers: withToken }), 'requireOwner'), true);
  assert.equal(authorized(a, request({ headers: withToken, socket: { remoteAddress: '192.0.2.1' } }), 'requireOwner'), false);
  assert.equal(authorized(auth({ DISCORD_STATE_SECRET: 'test-secret' }), request({ headers: withToken }), 'requireOwner'), false);
  assert.equal(authorized(auth({ VERCEL: '1', LOCAL_DEV_AUTO_ADMIN: '1', DISCORD_STATE_SECRET: 'test-secret' }), request({ headers: withToken }), 'requireOwner'), false);
});

test('ordinary signed admin sessions still work and production has no default signing key', () => {
  const a = auth({ NODE_ENV: 'production', DISCORD_STATE_SECRET: 'test-secret' });
  const token = a._signAdminToken(42, 'Owner', 'owner');
  const remote = request({ hostname: 'example.com', socket: { remoteAddress: '192.0.2.1' }, headers: { 'x-admin-token': token } });
  assert.equal(authorized(a, remote, 'requireOwner'), true);
  const noSecret = auth({ VERCEL: '1' });
  assert.throws(() => noSecret._signAdminToken(42, 'Owner', 'owner'), /DISCORD_STATE_SECRET/);
  assert.equal(noSecret._verifyAdminToken(token), null);
});
