'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../db.js'), 'utf8');

function createHarness({ versions = ['old', 'old'], failInit = false } = {}) {
  const calls = [];
  const client = {
    async query(sql) { calls.push(sql); },
    release() { calls.push('release'); },
  };
  const context = vm.createContext({
    pool: { async connect() { calls.push('connect'); return client; } },
    SCHEMA_VERSION: 'new', SCHEMA_LOCK_ID: 4540493,
    async readSchemaVersion() { calls.push('read'); return versions.shift(); },
    async initSchema() { calls.push('init'); if (failInit) throw new Error('migration failed'); },
    async seedTeams() { calls.push('seed'); },
    console: { log() {}, error() {} },
  });
  vm.runInContext(source.slice(source.indexOf('async function ensureSchema()'), source.indexOf('db.initSchema =')), context);
  return { context, calls };
}

test('schema lock is transaction-scoped and committed after migration', async () => {
  const { context, calls } = createHarness();
  assert.equal(await context.ensureSchema(), true);
  assert.deepEqual(calls, ['read', 'connect', 'BEGIN', "SET LOCAL lock_timeout = '15s'",
    'SELECT pg_advisory_xact_lock($1)', 'read', 'init', 'seed',
    `INSERT INTO settings (key, value) VALUES ('_schema_version', $1)
       ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value`, 'COMMIT', 'release']);
});

test('recheck releases lock without rerunning migration', async () => {
  const { context, calls } = createHarness({ versions: ['old', 'new'] });
  assert.equal(await context.ensureSchema(), false);
  assert.deepEqual(calls.slice(-2), ['COMMIT', 'release']);
  assert.ok(!calls.includes('init'));
});

test('migration errors roll back the transaction and release the connection', async () => {
  const { context, calls } = createHarness({ failInit: true });
  await assert.rejects(context.ensureSchema(), /migration failed/);
  assert.deepEqual(calls.slice(-2), ['ROLLBACK', 'release']);
  assert.ok(!calls.includes('COMMIT'));
});
