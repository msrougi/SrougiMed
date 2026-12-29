// Create a separate empty destination. Never clear or overwrite the partial copy.
import mysql from 'mysql2/promise';
import { tidbConfig } from './migrate-aiven-to-tidb.mjs';
import { cutoverDatabase, cutoverUri } from './tidb-cutover-target.mjs';

let current, fresh;
try {
  current = await mysql.createConnection(tidbConfig(process.env.TARGET_DATABASE_URL));
  const [[currentDb]] = await current.query('SELECT DATABASE() name');
  if (currentDb.name !== 'srougimed') throw Error('UNEXPECTED_TARGET');
  const [existing] = await current.query('SELECT SCHEMA_NAME name FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?', [cutoverDatabase]);
  if (existing.length) throw Error('TARGET_ALREADY_EXISTS');
  await current.query('CREATE DATABASE `' + cutoverDatabase + '` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  fresh = await mysql.createConnection(tidbConfig(cutoverUri(process.env.TARGET_DATABASE_URL)));
  const [tables] = await fresh.query("SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'");
  if (tables.length) throw Error('TARGET_NOT_EMPTY');
  console.log('[fresh-target] created_empty', cutoverDatabase);
} catch (error) {
  const message = typeof error.message === 'string' && /^[A-Z0-9_]+$/.test(error.message)
    ? error.message : 'DATABASE_OPERATION_FAILED';
  const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
  console.error('[fresh-target] failed', JSON.stringify({ message, code }));
  process.exitCode = 1;
} finally {
  if (fresh) await fresh.end();
  if (current) await current.end();
}
