import test from 'node:test';
import assert from 'node:assert/strict';
import { assertControlState, copyWhileLocked } from './copy-aiven-to-tidb-locked.mjs';
import { requestLockRelease } from './release-aiven-write-lock.mjs';
import { cutoverDatabase } from './tidb-cutover-target.mjs';

test('preflight refuses a nonempty or unexpected target', () => {
  const sourceTables = Array.from({ length: 32 }, (_, i) => ({ name: `table_${i}` }));
  assert.doesNotThrow(() => assertControlState('defaultdb', cutoverDatabase, sourceTables, []));
  assert.throws(() => assertControlState('defaultdb', cutoverDatabase, sourceTables, [{ name: 'patients' }]));
  assert.throws(() => assertControlState('defaultdb', 'srougimed', sourceTables, []));
  assert.throws(() => assertControlState('other', cutoverDatabase, sourceTables, []));
  assert.throws(() => assertControlState('defaultdb', cutoverDatabase, sourceTables.slice(1), []));
});

test('global lock spans the complete copy and is released only after signal', async () => {
  const calls = [];
  let token;
  const source = {
    query: async ({ sql }) => {
      calls.push(sql);
      if (sql === 'SELECT DATABASE() AS name') return [[{ name: 'defaultdb' }]];
      if (sql.includes('information_schema.TABLES')) return [Array.from({ length: 32 }, (_, i) => ({ name: `table_${i}` }))];
      return [[]];
    },
    ping: async () => { calls.push('PING'); },
  };
  const target = {
    query: async ({ sql }, params = []) => {
      calls.push(sql);
      if (sql === 'SELECT DATABASE() AS name') return [[{ name: cutoverDatabase }]];
      if (sql.includes('information_schema.TABLES')) return [[]];
      if (sql.startsWith('INSERT INTO `__srougi_tidb_cutover_control`')) { token = params[0]; return [[]]; }
      if (sql.startsWith('SELECT migration_token')) return [[{ token, releaseRequested: 1 }]];
      return [[]];
    },
  };
  const runMigration = async (_source, _target, { emit }) => {
    assert.ok(calls.includes('FLUSH TABLES WITH READ LOCK'));
    emit('preflight', { tables: Array.from({ length: 32 }, (_, i) => `table_${i}`) });
    for (let i = 0; i < 32; i++) emit('verified', { table: `table_${i}`, rows: 0 });
  };
  await copyWhileLocked(source, target, { runMigration, wait: async () => {} });
  assert.ok(token);
  assert.ok(calls.indexOf('FLUSH TABLES WITH READ LOCK') < calls.indexOf('PING'));
  assert.equal(calls.at(-1), 'UNLOCK TABLES');
});

test('verification failure releases the lock and never creates a control table', async () => {
  const calls = [];
  const source = {
    query: async ({ sql }) => {
      calls.push(sql);
      if (sql === 'SELECT DATABASE() AS name') return [[{ name: 'defaultdb' }]];
      if (sql.includes('information_schema.TABLES')) return [Array.from({ length: 32 }, (_, i) => ({ name: `table_${i}` }))];
      return [[]];
    },
  };
  const target = {
    query: async ({ sql }) => {
      calls.push(sql);
      if (sql === 'SELECT DATABASE() AS name') return [[{ name: cutoverDatabase }]];
      return [[]];
    },
  };
  await assert.rejects(copyWhileLocked(source, target, { runMigration: async () => { throw Error('VERIFY_FAILED'); } }));
  assert.equal(calls.at(-1), 'UNLOCK TABLES');
  assert.ok(!calls.some(sql => sql.startsWith('CREATE TABLE `__srougi_tidb_cutover_control`')));
});

test('release requires the exact token and target database', async () => {
  const token = '0ee7d2bd-862d-4438-9fe3-9d4aa5f1fa73';
  const target = { query: async (sql, params) => {
    if (sql === 'SELECT DATABASE() AS name') return [[{ name: cutoverDatabase }]];
    assert.deepEqual(params, [token]);
    return [{ affectedRows: 1 }];
  } };
  await requestLockRelease(target, token);
  await assert.rejects(requestLockRelease(target, 'bad-token'));
});
