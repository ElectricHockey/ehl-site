const test = require('node:test');
const assert = require('node:assert/strict');

const key = 'a'.repeat(64);
const path = `/${key}/api/nhl/clubs/matches?matchType=club_private&platform=common-gen5&clubIds=307`;

test('relay restricts access and forwards only the EA matches endpoint', async () => {
  const { default: worker } = await import('../ea-relay/src/index.mjs');
  const env = { RELAY_KEY: key };
  assert.equal((await worker.fetch(new Request(`https://relay.example${path}`), {})).status, 404);
  assert.equal((await worker.fetch(new Request('https://relay.example/wrong/api/nhl/clubs/matches'), env)).status, 404);
  assert.equal((await worker.fetch(new Request(`https://relay.example${path}`, { method: 'POST' }), env)).status, 404);
  assert.equal((await worker.fetch(new Request(`https://relay.example/${key}/api/other`), env)).status, 404);
  assert.equal((await worker.fetch(new Request(`https://relay.example/${key}/api/nhl/clubs/matches?clubIds=foo`), env)).status, 400);

  const originalFetch = global.fetch;
  let upstream;
  let options;
  global.fetch = async (url, opts) => {
    upstream = url;
    options = opts;
    return new Response('[{"matchId":"5"}]', { headers: { 'Content-Type': 'application/json' } });
  };
  try {
    const result = await worker.fetch(new Request(`https://relay.example${path}&url=https://evil.example`), env);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('Cache-Control'), 'no-store');
    assert.equal(await result.text(), '[{"matchId":"5"}]');
    assert.equal(upstream.origin, 'https://proclubs.ea.com');
    assert.equal(upstream.pathname, '/api/nhl/clubs/matches');
    assert.equal(upstream.searchParams.get('clubIds'), '307');
    assert.equal(upstream.searchParams.has('url'), false);
    assert.equal(options.redirect, 'manual');

    global.fetch = async () => new Response('blocked', { status: 403 });
    const blocked = await worker.fetch(new Request(`https://relay.example${path}`), env);
    assert.equal(blocked.status, 502);
    assert.match(await blocked.text(), /403/);
  } finally {
    global.fetch = originalFetch;
  }
});
