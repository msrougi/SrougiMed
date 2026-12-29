// Copy the live MySQL schema and rows to an EMPTY TiDB database. Never changes
// the source or Render configuration. Run again against a fresh empty target
// during the maintenance window after writes have stopped.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { connectionConfig as aivenConfig } from './inspect-aiven.mjs';

const quote = name => '`' + name.replaceAll('`', '``') + '`';
// SHOW CREATE TABLE may include a character-set introducer before the empty
// string literal, depending on the source server and column collation.
const generatedCpf = /NULLIF\(\s*TRIM\(\s*`cpf`\s*\)\s*,\s*(?:_[a-zA-Z0-9]+\s*)?''\s*\)/gi;
export const copiedColumnNames = columns => columns.filter(c => !/\b(?:VIRTUAL|STORED) GENERATED\b/i.test(c.extra || '')).map(c => c.name);
const partialBackupTable = '__srougi_patients_before_1792361828403';
export const safePartialReset = (sourceName, targetName, sourceTables, targetTables, rows) =>
  sourceName === 'defaultdb' && targetName === 'srougimed' &&
  sourceTables.some(t => t.name === partialBackupTable) &&
  targetTables.length === 1 && targetTables[0].name === partialBackupTable && rows === 4;
export function normalizeMysqlIdentifiers(ddl) {
  let result = '';
  for (let i = 0; i < ddl.length; i++) {
    if (ddl[i] === "'") {
      result += ddl[i];
      for (i++; i < ddl.length; i++) {
        result += ddl[i];
        if (ddl[i] === '\\' && i + 1 < ddl.length) result += ddl[++i];
        else if (ddl[i] === "'" && ddl[i + 1] === "'") result += ddl[++i];
        else if (ddl[i] === "'") break;
      }
    } else if (ddl[i] === '"') {
      let identifier = '';
      for (i++; i < ddl.length; i++) {
        if (ddl[i] === '"' && ddl[i + 1] === '"') { identifier += '"'; i++; }
        else if (ddl[i] === '"') break;
        else identifier += ddl[i];
      }
      if (i === ddl.length) throw Error('UNTERMINATED_IDENTIFIER');
      result += quote(identifier);
    } else result += ddl[i];
  }
  return result;
}
export function tidbCreateTable(ddl) {
  if (/\b(TRIGGER|PROCEDURE|FUNCTION|EVENT)\b/i.test(ddl)) throw Error('UNSUPPORTED_SCHEMA_OBJECT');
  // TiDB supports generated columns but not NULLIF inside their expression.
  const result = normalizeMysqlIdentifiers(ddl)
    .replace(/CHARACTER SET ascii COLLATE ascii_general_ci/gi, 'CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci')
    .replace(generatedCpf, "CASE WHEN TRIM(`cpf`) = '' THEN NULL ELSE TRIM(`cpf`) END");
  if (/\bascii_general_ci\b/i.test(result)) throw Error('UNSUPPORTED_ASCII_COLLATION');
  if (/\bGENERATED ALWAYS\b/i.test(result) && /\bNULLIF\s*\(/i.test(result)) throw Error('UNSUPPORTED_GENERATED_EXPRESSION');
  return result;
}
export function tidbConfig(uri) {
  if (!uri) throw Error('TARGET_DATABASE_URL_MISSING');
  const u = new URL(uri);
  if (u.protocol !== 'mysql:' || !u.hostname.endsWith('.tidbcloud.com') || !u.username || !u.password || u.pathname.length < 2) {
    throw Error('UNEXPECTED_TIDB_TARGET');
  }
  return { host: u.hostname, port: Number(u.port || 4000), user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password), database: decodeURIComponent(u.pathname.slice(1)),
    ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true }, connectTimeout: 15000,
    dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, multipleStatements: false };
}
export function digestRows(rows, hash) {
  for (const row of rows) {
    hash.update('R;');
    for (const value of Object.values(row)) {
      if (value === null) { hash.update('N;'); continue; }
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'object' ? canonicalJson(value) : String(value));
      hash.update(`${Buffer.isBuffer(value) ? 'B' : 'S'}${bytes.length}:`);
      hash.update(bytes);
      hash.update(';');
    }
  }
}
// mysql2 decodes JSON columns to objects/arrays. Its SQL formatter otherwise
// expands those values as column assignments or SQL lists inside VALUES.
function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
export const insertValue = value => value !== null && typeof value === 'object' && !Buffer.isBuffer(value)
  ? JSON.stringify(value) : value;
const query = async (db, sql, params = []) => (await db.query({ sql, timeout: 120000 }, params))[0];
async function tableInfo(db, name) {
  const [columns, key] = await Promise.all([
    query(db, `SELECT COLUMN_NAME name, EXTRA extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION`, [name]),
    query(db, `SELECT COLUMN_NAME name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION`, [name]),
  ]);
  if (!key.length) throw Error('TABLE_WITHOUT_PRIMARY_KEY');
  const [create] = await query(db, `SHOW CREATE TABLE ${quote(name)}`);
  return { name, columns, key: key.map(c => c.name), ddl: tidbCreateTable(create['Create Table']) };
}
async function* pages(db, table, size = 100) {
  const order = table.key.map(quote).join(',');
  for (let offset = 0;; offset += size) {
    const rows = await query(db, `SELECT * FROM ${quote(table.name)} ORDER BY ${order} LIMIT ? OFFSET ?`, [size, offset]);
    if (!rows.length) return;
    yield rows;
  }
}
async function fingerprint(db, table) {
  const hash = createHash('sha256'); let count = 0;
  for await (const rows of pages(db, table)) { digestRows(rows, hash); count += rows.length; }
  return { count, sha256: hash.digest('hex') };
}
async function columnFingerprints(db, table) {
  const fields = table.columns.map(c => c.name);
  const hashes = Object.fromEntries(fields.map(field => [field, createHash('sha256')]));
  for await (const rows of pages(db, table)) {
    for (const row of rows) for (const field of fields) digestRows([{ [field]: row[field] }], hashes[field]);
  }
  return Object.fromEntries(fields.map(field => [field, hashes[field].digest('hex')]));
}
async function temporalShape(db, table, fields) {
  const columns = await query(db, `SELECT COLUMN_NAME name, DATA_TYPE type, DATETIME_PRECISION precisionDigits FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME IN (${fields.map(() => '?').join(',')})`, [table.name, ...fields]);
  const rows = await query(db, `SELECT ${fields.map(quote).join(',')} FROM ${quote(table.name)} ORDER BY ${table.key.map(quote).join(',')} LIMIT 10`);
  return { columns, lengths: Object.fromEntries(fields.map(field => [field,
    [...new Set(rows.map(row => row[field] === null ? 'null' : String(row[field]).length))].sort()])) };
}
async function temporalOffsets(source, target, table, fields) {
  const sql = `SELECT ${fields.map(quote).join(',')} FROM ${quote(table.name)} ORDER BY ${table.key.map(quote).join(',')} LIMIT 10`;
  const [fromRows, toRows] = await Promise.all([query(source, sql), query(target, sql)]);
  return Object.fromEntries(fields.map(field => [field, [...new Set(fromRows.map((row, i) => {
    const from = Date.parse(String(row[field]).replace(' ', 'T') + 'Z');
    const to = Date.parse(String(toRows[i]?.[field]).replace(' ', 'T') + 'Z');
    return Number.isFinite(from) && Number.isFinite(to) ? (to - from) / 1000 : null;
  }))]]));
}
export async function migrate(source, target, { copy = false, diagnose = false, resetPartial = false, emit = () => {} } = {}) {
  // Aiven may enable ANSI_QUOTES. SHOW CREATE TABLE then emits double-quoted
  // identifiers, which TiDB's MySQL parser rejects. This changes only this
  // source connection's read session, never the service-wide SQL mode.
  await query(source, "SET SESSION sql_mode = REPLACE(REPLACE(REPLACE(@@SESSION.sql_mode, 'ANSI_QUOTES,', ''), ',ANSI_QUOTES', ''), 'ANSI_QUOTES', '')");
  const sourceName = (await query(source, 'SELECT DATABASE() AS name'))[0].name;
  const targetName = (await query(target, 'SELECT DATABASE() AS name'))[0].name;
  if (!sourceName || !targetName) throw Error('DATABASE_NOT_SELECTED');
  const [sourceTables, targetTables, otherObjects, foreignKeys, triggers, routines, events] = await Promise.all([
    query(source, "SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' ORDER BY TABLE_NAME"),
    query(target, "SELECT TABLE_NAME name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE'"),
    query(source, "SELECT TABLE_NAME name FROM information_schema.VIEWS WHERE TABLE_SCHEMA=DATABASE()"),
    query(source, "SELECT TABLE_NAME name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL LIMIT 1"),
    query(source, "SELECT TRIGGER_NAME name FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() LIMIT 1"),
    query(source, "SELECT ROUTINE_NAME name FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE() LIMIT 1"),
    query(source, "SELECT EVENT_NAME name FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE() LIMIT 1"),
  ]);
  if (resetPartial) {
    const rows = Number((await query(target, `SELECT COUNT(*) total FROM ${quote(partialBackupTable)}`))[0].total);
    if (!safePartialReset(sourceName, targetName, sourceTables, targetTables, rows)) throw Error('PARTIAL_RESET_GUARD_FAILED');
    emit('reset_partial', { table: partialBackupTable, rows });
    await query(target, `DROP TABLE ${quote(partialBackupTable)}`);
    emit('reset_done', { table: partialBackupTable });
    return;
  }
  if (!sourceTables.length || (targetTables.length && !diagnose)) throw Error('SOURCE_EMPTY_OR_TARGET_NOT_EMPTY');
  if (otherObjects.length || foreignKeys.length || triggers.length || routines.length || events.length) throw Error('SCHEMA_OBJECTS_REQUIRE_REVIEW');
  const tables = [];
  for (const { name } of sourceTables) tables.push(await tableInfo(source, name));
  if (diagnose) {
    const table = tables.find(t => targetTables.some(targetTable => targetTable.name === t.name));
    if (!table) throw Error('NO_COMMON_TABLE_TO_DIAGNOSE');
    const [from, to, fromColumns, toColumns] = await Promise.all([
      fingerprint(source, table), fingerprint(target, table),
      columnFingerprints(source, table), columnFingerprints(target, table),
    ]);
    const differentColumns = Object.keys(fromColumns).filter(field => fromColumns[field] !== toColumns[field]);
    const temporalFields = differentColumns.filter(field => /^(createdAt|updatedAt)$/.test(field));
    const temporal = temporalFields.length ? {
      source: await temporalShape(source, table, temporalFields),
      target: await temporalShape(target, table, temporalFields),
      offsetsSeconds: await temporalOffsets(source, target, table, temporalFields),
      sourceZone: (await query(source, 'SELECT @@session.time_zone zone'))[0].zone,
      targetZone: (await query(target, 'SELECT @@session.time_zone zone'))[0].zone,
    } : null;
    emit('diagnose', { table: table.name, sourceRows: from.count, targetRows: to.count,
      sourceHash: from.sha256, targetHash: to.sha256,
      differentColumns, temporal });
    return;
  }
  emit('preflight', { tables: tables.map(t => t.name), mode: copy ? 'copy' : 'inspect' });
  if (!copy) return;
  emit('snapshot_start', {});
  await query(source, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await query(source, 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
  try {
    for (const table of tables) {
      emit('creating', { table: table.name });
      await query(target, table.ddl);
      const fields = copiedColumnNames(table.columns);
      let copied = 0;
      for await (const rows of pages(source, table)) {
        const placeholders = rows.map(() => `(${fields.map(() => '?').join(',')})`).join(',');
        await query(target, `INSERT INTO ${quote(table.name)} (${fields.map(quote).join(',')}) VALUES ${placeholders}`,
          rows.flatMap(row => fields.map(field => insertValue(row[field]))));
        copied += rows.length;
      }
      const from = await fingerprint(source, table);
      const to = await fingerprint(target, table);
      if (from.count !== copied || to.count !== copied || from.sha256 !== to.sha256) throw Error(`VERIFY_FAILED_${table.name}`);
      // TiDB caches generated IDs. Clear the cache after explicit legacy IDs
      // so the application's next implicit insert cannot reuse an imported ID.
      if (table.columns.some(c => /auto_increment/i.test(c.extra))) {
        await query(target, `ALTER TABLE ${quote(table.name)} AUTO_INCREMENT = 0`);
      }
      emit('verified', { table: table.name, rows: copied, sha256: to.sha256 });
    }
  } finally { await query(source, 'ROLLBACK'); }
}
async function main() {
  const copy = process.argv.includes('--copy');
  const diagnose = process.argv.includes('--diagnose');
  const resetPartial = process.argv.includes('--reset-partial');
  if (copy) throw Error('COPY_REQUIRES_GLOBAL_WRITE_LOCK');
  if ([copy, diagnose, resetPartial].filter(Boolean).length > 1 ||
    process.argv.some(arg => arg.startsWith('--') && !['--copy', '--diagnose', '--reset-partial'].includes(arg))) throw Error('UNKNOWN_OPTION');
  const mysql = (await import('mysql2/promise')).default;
  let source, target;
  try {
    source = await mysql.createConnection({ ...aivenConfig(process.env.SOURCE_DATABASE_URL), dateStrings: true,
      supportBigNumbers: true, bigNumberStrings: true });
    target = await mysql.createConnection(tidbConfig(process.env.TARGET_DATABASE_URL));
    await migrate(source, target, { copy, diagnose, resetPartial, emit: (kind, details) => console.log('[migration]', kind, JSON.stringify(details)) });
  } catch (error) {
    // Never log SQL errors: drivers can put patient data or credentials in them.
    const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : null;
    const state = typeof error.sqlState === 'string' && /^[A-Z0-9]{5}$/.test(error.sqlState) ? error.sqlState : null;
    // Only DDL parser diagnostics are safe to expose: no row values or connection
    // strings are involved in CREATE TABLE. Never print the full statement.
    const syntax = code === 'ER_PARSE_ERROR' && /^CREATE TABLE\b/i.test(error.sql || '')
      ? String(error.sqlMessage || '').slice(0, 350) : null;
    console.error('[migration] failed', /^\w+$/.test(error.message) ? error.message : 'DATABASE_OPERATION_FAILED',
      JSON.stringify({ code, state, syntax }));
    process.exitCode = 1;
  } finally { if (target) await target.end(); if (source) await source.end(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

