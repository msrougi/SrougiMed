// The source must stay frozen from the final snapshot through the Render
// cutover. This process holds MySQL's global read lock until a separate,
// explicit release signal is written to the isolated TiDB control table.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';
import { connectionConfig as aivenConfig } from './inspect-aiven.mjs';
import { migrate, tidbConfig } from './migrate-aiven-to-tidb.mjs';
import { cutoverDatabase, cutoverUri } from './tidb-cutover-target.mjs';

const controlTable = '__srougi_tidb_cutover_control';
const log = (event, details = {}) => console.log('[locked-migration]', event, JSON.stringify(details));
const query = async (db, sql, params = []) => (await db.query({ sql, timeout: 120000 }, params))[0];

export function assertControlState(sourceName, targetName, sourceTables, targetTables) {
  if (sourceName !== 'defaultdb' || targetName !== cutoverDatabase || sourceTables.length !== 32 || targetTables.length) {
    throw Error('LOCKED_COPY_PREFLIGHT_FAILED');
  }
}

export async function copyWhileLocked(source, target, { runMigration = migrate, wait = delay, now = Date.now, maxHoldMs = 120 * 60_000 } = {}) {
  const sourceName = (await query(source, 'SELECT DATABASE() AS name'))[0]?.name;
  const targetName = (await query(target, 'SELECT DATABASE() AS name'))[0]?.name;
  const sourceTables = await query(source, "SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
  const targetTables = await query(target, "SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
  assertControlState(sourceName, targetName, sourceTables, targetTables);

  // Aiven's avnadmin must have RELOAD. If the lock cannot be acquired, fail
  // before creating any target table. START TRANSACTION does not release FTWRL.
  await query(source, 'SET SESSION lock_wait_timeout = 30');
  await query(source, 'FLUSH TABLES WITH READ LOCK');
  log('source_write_lock_acquired');
  try {
    let expected = 0;
    let verified = 0;
    await runMigration(source, target, {
      copy: true,
      emit: (event, details) => {
        if (event === 'preflight') expected = details.tables.length;
        if (event === 'verified') verified++;
        log(event, details);
      },
    });
    if (expected !== 32 || verified !== 32) throw Error('INCOMPLETE_VERIFICATION');

    const token = randomUUID();
    await query(target, `CREATE TABLE \`${controlTable}\` (
      id TINYINT NOT NULL PRIMARY KEY,
      migration_token CHAR(36) NOT NULL,
      release_requested TINYINT NOT NULL DEFAULT 0
    )`);
    await query(target, `INSERT INTO \`${controlTable}\` (id, migration_token) VALUES (1, ?)`, [token]);
    log('all_verified_source_locked', { tables: verified, migrationToken: token });

    const deadline = now() + maxHoldMs;
    while (now() < deadline) {
      // mysql2 does not transparently reconnect a Connection. A failed ping
      // aborts this process instead of silently continuing after lock loss.
      await source.ping();
      const rows = await query(target, `SELECT migration_token token, release_requested releaseRequested FROM \`${controlTable}\` WHERE id=1`);
      if (rows.length !== 1 || rows[0].token !== token) throw Error('CUTOVER_CONTROL_CHANGED');
      if (Number(rows[0].releaseRequested) === 1) {
        log('release_requested', { migrationToken: token });
        return;
      }
      await wait(5_000);
    }
    throw Error('WRITE_LOCK_HOLD_TIMED_OUT');
  } finally {
    await query(source, 'UNLOCK TABLES');
    log('source_write_lock_released');
  }
}

async function main() {
  let source, target;
  try {
    source = await mysql.createConnection({ ...aivenConfig(process.env.SOURCE_DATABASE_URL), dateStrings: true,
      supportBigNumbers: true, bigNumberStrings: true });
    target = await mysql.createConnection(tidbConfig(cutoverUri(process.env.TARGET_DATABASE_URL)));
    await copyWhileLocked(source, target);
  } catch (error) {
    // MySQL errors can contain credentials or patient data. Emit only stable
    // identifiers; the operator must stop on any unrecognized failure.
    const message = typeof error.message === 'string' && /^[A-Z0-9_]+$/.test(error.message)
      ? error.message : 'DATABASE_OPERATION_FAILED';
    const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
    log('failed', { message, code });
    process.exitCode = 1;
  } finally {
    if (target) await target.end();
    if (source) await source.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
