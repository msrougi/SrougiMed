// Read only schema metadata after an incompatible collation interrupts the copy.
// Do not print DDL or row values: the repository and Actions logs are public.
import mysql from 'mysql2/promise';
import { connectionConfig as aivenConfig } from './inspect-aiven.mjs';
import { tidbConfig } from './migrate-aiven-to-tidb.mjs';

let source, target;
try {
  source = await mysql.createConnection(aivenConfig(process.env.SOURCE_DATABASE_URL));
  target = await mysql.createConnection(tidbConfig(process.env.TARGET_DATABASE_URL));
  const [[sourceDb]] = await source.query('SELECT DATABASE() name');
  const [[targetDb]] = await target.query('SELECT DATABASE() name');
  if (sourceDb.name !== 'defaultdb' || targetDb.name !== 'srougimed') throw Error('UNEXPECTED_DATABASE');
  const [sourceCollations] = await source.query(
    "SELECT DISTINCT COLLATION_NAME name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLLATION_NAME IS NOT NULL ORDER BY COLLATION_NAME");
  const [tableCollations] = await source.query(
    "SELECT DISTINCT TABLE_COLLATION name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_COLLATION");
  const [targetTables] = await target.query(
    "SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME");
  const [create] = await source.query('SHOW CREATE TABLE `chatmed_attachments`');
  const ddl = create[0]['Create Table'];
  const ddlCollations = [...new Set((ddl.match(/COLLATE[ =]+[A-Za-z0-9_]+/gi) || []).map(entry => entry.split(/[ =]+/).at(-1)))].sort();
  console.log('[collation-diagnostic]', JSON.stringify({
    sourceColumnCollations: sourceCollations.map(row => row.name),
    sourceTableCollations: tableCollations.map(row => row.name),
    attachmentDdlCollations: ddlCollations,
    targetTables: targetTables.map(row => row.name),
  }));
} catch (error) {
  const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'DIAGNOSTIC_FAILED';
  console.error('[collation-diagnostic] failed', code);
  process.exitCode = 1;
} finally {
  if (target) await target.end();
  if (source) await source.end();
}
