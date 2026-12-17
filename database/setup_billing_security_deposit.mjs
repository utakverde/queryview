import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';

const readJson = async file => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const [config, settings] = await Promise.all([
  readJson('../consumer_growth_kwh_forecast/builder.config.json'),
  readJson('../connection.settings.json').catch(error => {
    if (error.code === 'ENOENT') return {};
    throw error;
  })
]);
const mysql = config.mysql ?? {};
const databases = [...new Set(config.databases.map((office, index) =>
  settings.databases?.[index]?.database || process.env[`MYSQL_DATABASE_${index + 1}`]?.trim() || office.database))];
if (!databases.length || databases.some(database => !/^[A-Za-z0-9_]+$/.test(database))) {
  throw new Error('Configure valid billing database names before setup.');
}
const tables = ['master', 'master_bm', 'master_bi'];
const args = [
  '--connect-timeout=5', '--batch', '--skip-column-names',
  '-h', settings.host || process.env.MYSQL_HOST || mysql.host || 'localhost',
  '-P', String(settings.port || process.env.MYSQL_PORT || mysql.port || 3306),
  '-u', process.env.BILLING_DEPOSIT_SETUP_USER || settings.user || process.env.MYSQL_USER || mysql.user || 'root'
];

function query(database, input) {
  const result = spawnSync(settings.executable || process.env.MYSQL_EXE || 'mysql', [...args, database], {
    input, encoding: 'utf8',
    env: {...process.env, MYSQL_PWD: process.env.BILLING_DEPOSIT_SETUP_PASSWORD ?? settings.password ?? process.env.MYSQL_PASSWORD ?? mysql.password ?? ''}
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${database}: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

const changes = [];
for (const database of databases) {
  const info = query(database, `
    SELECT t.TABLE_NAME, COALESCE(c.COLUMN_TYPE, '')
    FROM information_schema.TABLES t
    LEFT JOIN information_schema.COLUMNS c
      ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME AND c.COLUMN_NAME='SecurityDeposit'
    WHERE t.TABLE_SCHEMA=DATABASE() AND t.TABLE_NAME IN ('master','master_bm','master_bi')
      AND t.TABLE_TYPE='BASE TABLE';
  `);
  const columns = new Map(info.split(/\r?\n/).map(line => line.split('\t')));
  for (const table of tables) {
    if (!columns.has(table)) throw new Error(`Missing table ${database}.${table}.`);
    const type = columns.get(table);
    if (type && type !== 'decimal(12,2)') throw new Error(`Check the existing SecurityDeposit column in ${database}.${table}.`);
    if (!type) changes.push({database, table});
  }
}
for (const {database, table} of changes) {
  console.log(`Adding nullable SecurityDeposit to ${database}.${table}.`);
  query(database, `ALTER TABLE ${table} ADD COLUMN SecurityDeposit DECIMAL(12,2) NULL DEFAULT NULL;`);
}
console.log(`Billing security-deposit schema ready. Columns added: ${changes.length}.`);
