// Run only after Render is serving the verified TiDB copy. For a failed
// cutover, return to Aiven only while the application is suspended AND after
// proving that TiDB accepted no writes; otherwise reconcile or fix forward.
import { pathToFileURL } from 'node:url';
import mysql from 'mysql2/promise';
import { tidbConfig } from './migrate-aiven-to-tidb.mjs';
import { cutoverDatabase, cutoverUri } from './tidb-cutover-target.mjs';

export async function requestLockRelease(target, token) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(token || '')) {
    throw Error('INVALID_MIGRATION_TOKEN');
  }
  const name = (await target.query('SELECT DATABASE() AS name'))[0][0]?.name;
  if (name !== cutoverDatabase) throw Error('UNEXPECTED_TARGET');
  const [result] = await target.query(
    'UPDATE `__srougi_tidb_cutover_control` SET release_requested=1 WHERE id=1 AND migration_token=? AND release_requested=0',
    [token],
  );
  if (result.affectedRows !== 1) throw Error('CUTOVER_CONTROL_NOT_MATCHED');
}

async function main() {
  let target;
  try {
    target = await mysql.createConnection(tidbConfig(cutoverUri(process.env.TARGET_DATABASE_URL)));
    await requestLockRelease(target, process.argv[2]);
    console.log('[locked-migration] release_signal_accepted');
  } catch (error) {
    const message = typeof error.message === 'string' && /^[A-Z0-9_]+$/.test(error.message)
      ? error.message : 'DATABASE_OPERATION_FAILED';
    console.error('[locked-migration] release_failed', message);
    process.exitCode = 1;
  } finally {
    if (target) await target.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
