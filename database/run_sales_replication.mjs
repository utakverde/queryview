import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSalesReplication } from '../sales_replication.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const settings = JSON.parse(await fs.readFile(path.join(root, 'connection.settings.json'), 'utf8'));
const billMonth = process.argv[2] || '';
const action = process.argv[3] || 'all';
try {
  console.log(JSON.stringify(runSalesReplication(settings, billMonth, action)));
} catch (error) {
  console.error(error.message || 'Sales replication failed.');
  process.exitCode = 1;
}
