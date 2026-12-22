import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tidbCreateTable, tidbConfig } from './migrate-aiven-to-tidb.mjs';

test('preserves the unique-CPF generated column while removing its unsupported NULLIF', () => {
  const source = "CREATE TABLE `patients` (`id` int NOT NULL, `cpf` varchar(100), `cpfForNewPatients` varchar(100) GENERATED ALWAYS AS (case when (`legacyImported` = 0) then nullif(trim(`cpf`),'') else NULL end) STORED, UNIQUE KEY `patients_new_cpf_unique` (`cpfForNewPatients`)) ENGINE=InnoDB";
  const output = tidbCreateTable(source);
  assert.match(output, /GENERATED ALWAYS/);
  assert.match(output, /UNIQUE KEY `patients_new_cpf_unique`/);
  assert.doesNotMatch(output, /nullif\s*\(/i);
  assert.match(output, /CASE WHEN TRIM\(`cpf`\) = '' THEN NULL ELSE TRIM\(`cpf`\) END/);
});

test('rejects unverified target hosts and requires verified TLS', () => {
  assert.throws(() => tidbConfig('mysql://user:pw@localhost:4000/db'), /UNEXPECTED_TIDB_TARGET/);
  const config = tidbConfig('mysql://user:pw@gateway01.us-east-1.prod.aws.tidbcloud.com:4000/db');
  assert.equal(config.ssl.rejectUnauthorized, true);
  assert.equal(config.database, 'db');
});
