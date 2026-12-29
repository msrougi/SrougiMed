import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tidbCreateTable, tidbConfig, normalizeMysqlIdentifiers, copiedColumnNames, safePartialReset, insertValue, digestRows } from './migrate-aiven-to-tidb.mjs';
import { cutoverDatabase, cutoverUri } from './tidb-cutover-target.mjs';

test('preserves the unique-CPF generated column while removing its unsupported NULLIF', () => {
  const source = "CREATE TABLE `patients` (`id` int NOT NULL, `cpf` varchar(100), `cpfForNewPatients` varchar(100) GENERATED ALWAYS AS (case when (`legacyImported` = 0) then nullif(trim(`cpf`),'') else NULL end) STORED, UNIQUE KEY `patients_new_cpf_unique` (`cpfForNewPatients`)) ENGINE=InnoDB";
  const output = tidbCreateTable(source);
  assert.match(output, /GENERATED ALWAYS/);
  assert.match(output, /UNIQUE KEY `patients_new_cpf_unique`/);
  assert.doesNotMatch(output, /nullif\s*\(/i);
  assert.match(output, /CASE WHEN TRIM\(`cpf`\) = '' THEN NULL ELSE TRIM\(`cpf`\) END/);
});

test('accepts MySQL SHOW CREATE TABLE charset introducer on empty CPF', () => {
  const source = "CREATE TABLE `patients` (`cpfForNewPatients` varchar(100) GENERATED ALWAYS AS (case when (`legacyImported` = 0) then nullif(trim(`cpf`),_utf8mb4'') else NULL end) STORED) ENGINE=InnoDB";
  assert.doesNotMatch(tidbCreateTable(source), /nullif\s*\(/i);
});

test('converts ANSI quoted identifiers while preserving quoted literal values', () => {
  const ddl = `CREATE TABLE "patients" ("id" int, "name" varchar(100) DEFAULT 'He said "hello"', "cpfForNewPatients" varchar(100) GENERATED ALWAYS AS (nullif(trim("cpf"),_utf8mb4'')) STORED)`;
  const result = tidbCreateTable(ddl);
  assert.match(result, /^CREATE TABLE `patients` \(`id` int, `name` varchar\(100\) DEFAULT 'He said "hello"'/);
  assert.doesNotMatch(result, /nullif\s*\(/i);
  assert.equal(normalizeMysqlIdentifiers('"back`tick"'), '`back``tick`');
});

test('copies explicit timestamps despite DEFAULT_GENERATED, but skips computed columns', () => {
  assert.deepEqual(copiedColumnNames([
    { name: 'id', extra: 'auto_increment' },
    { name: 'createdAt', extra: 'DEFAULT_GENERATED' },
    { name: 'updatedAt', extra: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP' },
    { name: 'cpfForNewPatients', extra: 'STORED GENERATED' },
  ]), ['id', 'createdAt', 'updatedAt']);
});

test('allows resetting only the known four-row partial copy', () => {
  const backup = { name: '__srougi_patients_before_1792361828403' };
  assert.equal(safePartialReset('defaultdb', 'srougimed', [backup], [backup], 4), true);
  assert.equal(safePartialReset('defaultdb', 'srougimed', [backup], [backup], 5), false);
  assert.equal(safePartialReset('defaultdb', 'srougimed', [backup], [backup, { name: 'patients' }], 4), false);
  assert.equal(safePartialReset('defaultdb', 'other', [backup], [backup], 4), false);
});

test('rejects unverified target hosts and requires verified TLS', () => {
  assert.throws(() => tidbConfig('mysql://user:pw@localhost:4000/db'), /UNEXPECTED_TIDB_TARGET/);
  const config = tidbConfig('mysql://user:pw@gateway01.us-east-1.prod.aws.tidbcloud.com:4000/db');
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.equal(config.database, 'db');
});

test('maps ASCII case insensitive collation to supported UTF8 collation', () => {
  const ddl = 'CREATE TABLE `chatmed_attachments` (`mimeType` varchar(100) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL, `fileName` varchar(180) COLLATE utf8mb4_bin NOT NULL) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin';
  const result = tidbCreateTable(ddl);
  assert.match(result, /CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci/);
  assert.doesNotMatch(result, /ascii_general_ci/);
  assert.match(result, /COLLATE utf8mb4_bin/);
});

test('fresh cutover URI keeps TLS options and refuses a changed source database', () => {
  const input = 'mysql://user:pw@gateway01.us-west-2.prod.aws.tidbcloud.com:4000/srougimed?ssl-mode=REQUIRED';
  const output = new URL(cutoverUri(input));
  assert.equal(output.pathname, '/' + cutoverDatabase);
  assert.equal(output.searchParams.get('ssl-mode'), 'REQUIRED');
  assert.throws(() => cutoverUri(input.replace('/srougimed?', '/other?')), /UNEXPECTED_TARGET/);
});

test('serializes mysql2 decoded JSON objects and arrays as single SQL values', () => {
  assert.equal(insertValue({ recovered: 3, sourceRows: 4 }), '{"recovered":3,"sourceRows":4}');
  assert.equal(insertValue([{ note: 'fax' }]), '[{"note":"fax"}]');
  assert.equal(insertValue(null), null);
  assert.deepEqual(insertValue(Buffer.from('abc')), Buffer.from('abc'));
});

test('hashes JSON content independent of key order and detects a changed value', () => {
  const hash = value => { const h = createHash('sha256'); digestRows([{ details: value }], h); return h.digest('hex'); };
  assert.equal(hash({ a: 1, nested: { x: 2, y: [3] } }), hash({ nested: { y: [3], x: 2 }, a: 1 }));
  assert.notEqual(hash({ a: 1 }), hash({ a: 2 }));
});

