import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BILL_TABLES = ['billhistory', 'billhistory_bi', 'billhistory_bm'];
const TARGET_DB = 'queryviews';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const quoteId = value => `\`${String(value).replaceAll('`', '``')}\``;
const quote = value => `'${String(value).replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\0', '\\0')}'`;

function mysql(settings, database, statement, timeout = 120000) {
  const args = ['-h', settings.host, '-P', String(settings.port || 3306), '-u', settings.user, '-N', '-B'];
  if (database) args.push(database);
  const result = spawnSync(settings.executable || 'mysql', args, {
    input: `${statement}\n`, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout,
    env: { ...process.env, MYSQL_PWD: settings.password || '' }
  });
  if (result.error || result.status !== 0) throw new Error(String(result.stderr || result.error?.message || 'MySQL replication query failed.').trim());
  return result.stdout.trimEnd();
}

function valueExpr(value, type) {
  if (value === null) return 'NULL';
  if (/^(tinyint|smallint|mediumint|int|bigint|decimal|numeric|float|double|real|bit|year)$/.test(type)) {
    const number = Number(value);
    return Number.isFinite(number) ? String(number) : 'NULL';
  }
  if (/^(binary|varbinary|blob|tinyblob|mediumblob|longblob)$/.test(type)) return `X'${Buffer.from(value).toString('hex')}'`;
  return `CONVERT(X'${Buffer.from(String(value), 'utf8').toString('hex')}' USING utf8mb4)`;
}

function readTable(settings, database, table, month) {
  const metadata = mysql(settings, database,
    `SELECT COLUMN_NAME,DATA_TYPE FROM information_schema.columns WHERE table_schema=${quote(database)} AND table_name=${quote(table)} ORDER BY ORDINAL_POSITION;`)
    .split(/\r?\n/).filter(Boolean).map(line => { const [name, type] = line.split('\t'); return { name, type: type.toLowerCase() }; });
  if (!metadata.length) throw new Error(`${database}.${table} is missing.`);
  const expressions = metadata.map(({ name, type }) => {
    const value = /^(char|varchar|tinytext|text|mediumtext|longtext|enum|set)$/.test(type)
      ? `CONVERT(${quoteId(name)} USING utf8mb4)`
      : `CAST(${quoteId(name)} AS CHAR)`;
    return `IF(${quoteId(name)} IS NULL,'~',CONCAT('!',HEX(${value})))`;
  });
  const output = mysql(settings, database,
    `SELECT ${expressions.join(',')} FROM ${quoteId(table)} WHERE BillMonth=${quote(month)};`, 240000);
  const rows = output ? output.split(/\r?\n/).map(line => {
    const encoded = line.split('\t');
    return Object.fromEntries(metadata.map((column, index) => {
      const cell = encoded[index] ?? '~';
      return [column.name, cell === '~' ? null : Buffer.from(cell.slice(1), 'hex').toString('utf8')];
    }));
  }) : [];
  return { metadata, rows };
}

function monthNumber(value) {
  if (!/^(0[1-9]|1[0-2])\d{2}$/.test(value)) return -1;
  return Number(value.slice(2)) * 12 + Number(value.slice(0, 2));
}

function normalize(value, type) {
  if (value == null) return null;
  if (/^(tinyint|smallint|mediumint|int|bigint|decimal|numeric|float|double|real|bit|year)$/.test(type)) {
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  return String(value);
}

function buildInsert(targetSettings, table, targetMeta, sourceMeta, row, context, extra = {}) {
  const sourceByName = new Map(Object.entries(row).map(([name, value]) => [name.toLowerCase(), value]));
  const sourceTypes = new Map(sourceMeta.map(item => [item.name.toLowerCase(), item.type]));
  const values = [];
  const columns = [];
  for (const column of targetMeta) {
    const lower = column.name.toLowerCase();
    let value, type = column.type;
    if (lower === 'replica_id') continue;
    if (lower === 'office') value = context.office;
    else if (lower === 'source_database') value = context.sourceDatabase;
    else if (lower === 'source_record_key') value = row.Entry ?? row.entry;
    else if (lower === 'replicated_at' || lower === 'last_synced_at') { columns.push(quoteId(column.name)); values.push('NOW()'); continue; }
    else if (Object.hasOwn(extra, lower)) value = extra[lower];
    else if (sourceByName.has(lower)) { value = sourceByName.get(lower); type = sourceTypes.get(lower) || type; }
    else continue;
    columns.push(quoteId(column.name));
    values.push(valueExpr(value, type));
  }
  const updates = columns.filter(name => !['`source_database`', '`source_record_key`'].includes(name))
    .map(name => `${name}=VALUES(${name})`);
  return `INSERT INTO ${quoteId(TARGET_DB)}.${quoteId(table)} (${columns.join(',')}) VALUES (${values.join(',')}) ON DUPLICATE KEY UPDATE ${updates.join(',')};`;
}

function getTargetMeta(target, table) {
  return mysql(target, TARGET_DB,
    `SELECT COLUMN_NAME,DATA_TYPE FROM information_schema.columns WHERE table_schema=${quote(TARGET_DB)} AND table_name=${quote(table)} ORDER BY ORDINAL_POSITION;`)
    .split(/\r?\n/).filter(Boolean).map(line => { const [name, type] = line.split('\t'); return { name, type: type.toLowerCase() }; });
}

function ensureSideTables(target) {
  const statements = [];
  for (const table of BILL_TABLES) for (const suffix of ['latebill', 'adjustment']) {
    statements.push(`CREATE TABLE IF NOT EXISTS ${quoteId(TARGET_DB)}.${quoteId(`${table}_${suffix}`)} LIKE ${quoteId(TARGET_DB)}.${quoteId(table)};`);
  }
  statements.push(`CREATE TABLE IF NOT EXISTS ${quoteId(TARGET_DB)}.replication_months (source_database VARCHAR(64) NOT NULL,source_table VARCHAR(64) NOT NULL,bill_month VARCHAR(4) NOT NULL,completed_at DATETIME NOT NULL,records_replicated BIGINT UNSIGNED NOT NULL DEFAULT 0,PRIMARY KEY(source_database,source_table,bill_month)) ENGINE=InnoDB DEFAULT CHARSET=utf8;`);
  mysql(target, null, statements.join('\n'));
  for (const table of BILL_TABLES) {
    const adjustment = `${table}_adjustment`;
    for (const [name, type] of [['live_TotalBill', 'DOUBLE NULL'], ['adjustment_amount', 'DOUBLE NULL'], ['diff_fields', 'TEXT NULL']]) {
      const exists = Number(mysql(target, null, `SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=${quote(TARGET_DB)} AND table_name=${quote(adjustment)} AND column_name=${quote(name)};`));
      if (!exists) mysql(target, null, `ALTER TABLE ${quoteId(TARGET_DB)}.${quoteId(adjustment)} ADD COLUMN ${quoteId(name)} ${type};`);
    }
  }
}

export function salesReplicationConnection(connection) {
  let setting = connection.salesConnection;
  if (!setting?.host || !Array.isArray(setting.databases) || setting.databases.length !== 4) {
    try {
      const history = JSON.parse(fs.readFileSync(path.join(ROOT, 'connection.history.json'), 'utf8'));
      const previous = history.filter(item => item.type === 'sales' || item.name === 'sales_connection')
        .sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')))[0];
      setting = previous?.settings || setting;
    } catch { /* An active saved sales_connection is sufficient. */ }
  }
  if (!setting?.host || !setting?.user || !Array.isArray(setting.databases) || setting.databases.length !== 4) {
    throw new Error('Configure and save the four-database sales_connection in Settings first.');
  }
  return { ...setting, host: setting.host || connection.host, port: setting.port || connection.port || 3306,
    user: setting.user || connection.user, password: setting.password || connection.password || '',
    executable: setting.executable || connection.executable || 'mysql' };
}

export function liveBillingConnection(connection) {
  return { host: connection.host, port: connection.port || 3306, user: connection.user,
    password: connection.password || '', executable: connection.executable || 'mysql', databases: connection.databases || [] };
}

export function replicationStatus(connection) {
  const sales = salesReplicationConnection(connection), live = liveBillingConnection(connection);
  const targetTables = mysql(live, null,
    `SELECT table_name FROM information_schema.tables WHERE table_schema=${quote(TARGET_DB)} ORDER BY table_name;`)
    .split(/\r?\n/).filter(Boolean);
  const months = new Set();
  const sources = sales.databases.map((source, index) => {
    const liveDb = live.databases[index];
    const label = liveDb?.label || source.label || source.database;
    const tableMonths = {};
    for (const table of BILL_TABLES) {
      const rows = mysql(sales, source.database, `SELECT DISTINCT BillMonth FROM ${quoteId(table)} WHERE BillMonth REGEXP '^(0[1-9]|1[0-2])[0-9]{2}$' ORDER BY RIGHT(BillMonth,2),LEFT(BillMonth,2);`)
        .split(/\r?\n/).filter(Boolean);
      tableMonths[table] = rows;
      rows.forEach(month => months.add(month));
    }
    return { database: source.database, label, tables: tableMonths };
  });
  const runs = targetTables.includes('replication_months')
    ? mysql(live, null, `SELECT source_database,source_table,bill_month,completed_at,records_replicated FROM ${quoteId(TARGET_DB)}.replication_months ORDER BY completed_at DESC LIMIT 100;`)
      .split(/\r?\n/).filter(Boolean).map(line => { const [sourceDatabase, sourceTable, billMonth, completedAt, records] = line.split('\t'); return { sourceDatabase, sourceTable, billMonth, completedAt, records: Number(records) }; })
    : [];
  const counts = {};
  for (const table of [...BILL_TABLES, ...BILL_TABLES.map(x => `${x}_latebill`), ...BILL_TABLES.map(x => `${x}_adjustment`)]) {
    if (!targetTables.includes(table)) { counts[table] = 0; continue; }
    counts[table] = Number(mysql(live, null, `SELECT COUNT(*) FROM ${quoteId(TARGET_DB)}.${quoteId(table)};`));
  }
  return { configured: true, salesHost: sales.host, targetDatabase: TARGET_DB, months: [...months].sort((a, b) => monthNumber(b) - monthNumber(a)), sources, runs, counts };
}

export function runSalesReplication(connection, billMonth, action = 'all') {
  if (!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)) throw new Error('Choose a valid bill month in MMYY format.');
  if (!['all', 'latebills', 'adjustments'].includes(action)) throw new Error('Choose a valid replication action.');
  const sales = salesReplicationConnection(connection), live = liveBillingConnection(connection);
  ensureSideTables(live);
  const outcomes = [];
  for (let i = 0; i < sales.databases.length; i++) {
    const sourceDb = sales.databases[i].database, liveDb = live.databases[i]?.database;
    if (!liveDb) throw new Error(`No live billing database is mapped for ${sourceDb}.`);
    const label = live.databases[i].label || sales.databases[i].label || liveDb;
    for (const table of BILL_TABLES) {
      const source = readTable(sales, sourceDb, table, billMonth);
      const current = readTable(live, liveDb, table, billMonth);
      const liveMeta = new Map(current.metadata.map(col => [col.name.toLowerCase(), col]));
      const liveByCode = new Map(current.rows.map(row => [String(row.Code ?? row.code), row]));
      const latestRaw = mysql(live, TARGET_DB,
        `SELECT bill_month FROM replication_months WHERE source_database=${quote(sourceDb)} AND source_table=${quote(table)} ORDER BY completed_at DESC LIMIT 1;`);
      const isLate = latestRaw && monthNumber(billMonth) < monthNumber(latestRaw);
      const targetBaseMeta = action === 'latebills' ? null : getTargetMeta(live, table), targetLateMeta = isLate && action !== 'adjustments' ? getTargetMeta(live, `${table}_latebill`) : null;
      const targetAdjustmentMeta = getTargetMeta(live, `${table}_adjustment`);
      const sqlStatements = [];
      let changed = 0, late = 0;
      if (action !== 'latebills' && targetAdjustmentMeta) {
        mysql(live, TARGET_DB, `DELETE FROM ${quoteId(`${table}_adjustment`)} WHERE source_database=${quote(sourceDb)} AND BillMonth=${quote(billMonth)};`);
      }
      if (isLate && targetLateMeta) {
        mysql(live, TARGET_DB, `DELETE FROM ${quoteId(`${table}_latebill`)} WHERE source_database=${quote(sourceDb)} AND BillMonth=${quote(billMonth)};`);
      }
      for (const row of source.rows) {
        const context = { office: label, sourceDatabase: sourceDb };
        if (action === 'all') sqlStatements.push(buildInsert(live, table, targetBaseMeta, source.metadata, row, context));
        if ((action === 'all' || action === 'latebills') && isLate) { sqlStatements.push(buildInsert(live, `${table}_latebill`, targetLateMeta, source.metadata, row, context)); late++; }
        if (action === 'latebills') continue;
        const liveRow = liveByCode.get(String(row.Code ?? row.code));
        const diffFields = [];
        if (!liveRow) diffFields.push('missing_live_bill');
        else for (const column of source.metadata) {
          const name = column.name.toLowerCase();
          if (name === 'entry' || !liveMeta.has(name)) continue;
          if (normalize(row[column.name], column.type) !== normalize(liveRow[liveMeta.get(name).name], liveMeta.get(name).type)) diffFields.push(column.name);
        }
        if ((action === 'all' || action === 'adjustments') && diffFields.length) {
          const sourceTotal = Number(row.TotalBill ?? row.totalbill ?? 0), liveTotal = liveRow ? Number(liveRow.TotalBill ?? liveRow.totalbill ?? 0) : null;
          sqlStatements.push(buildInsert(live, `${table}_adjustment`, targetAdjustmentMeta, source.metadata, row, context, {
            live_totalbill: liveTotal, adjustment_amount: liveRow ? sourceTotal - liveTotal : null,
            diff_fields: JSON.stringify(diffFields)
          }));
          changed++;
        }
      }
      for (let offset = 0; offset < sqlStatements.length; offset += 100) {
        mysql(live, null, sqlStatements.slice(offset, offset + 100).join('\n'), 240000);
      }
      const ledgerTable = action === 'latebills' ? `${table}_latebill` : action === 'adjustments' ? `${table}_adjustment` : table;
      const recordedCount = action === 'all' ? source.rows.length : action === 'latebills' ? late : changed;
      mysql(live, TARGET_DB, `INSERT INTO replication_months(source_database,source_table,bill_month,completed_at,records_replicated) VALUES(${quote(sourceDb)},${quote(ledgerTable)},${quote(billMonth)},NOW(),${recordedCount}) ON DUPLICATE KEY UPDATE completed_at=VALUES(completed_at),records_replicated=VALUES(records_replicated);`);
      outcomes.push({ office: label, sourceDatabase: sourceDb, table, billMonth, replicated: action === 'all' ? source.rows.length : 0, adjustments: changed, lateBills: late, action });
    }
  }
  return { ok: true, billMonth, action, outcomes };
}
