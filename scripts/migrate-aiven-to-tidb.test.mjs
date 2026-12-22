import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tidbCreateTable, tidbConfig, normalizeMysqlIdentifiers, copiedColumnNames, safePartialReset } from './migrate-aiven-to-tidb.mjs';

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
