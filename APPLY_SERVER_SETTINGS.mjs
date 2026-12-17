import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const settingsPath = path.join(root, 'connection.settings.json');
const builderPath = path.join(root, 'consumer_growth_kwh_forecast', 'builder.config.json');
const builder = JSON.parse(await fs.readFile(builderPath, 'utf8'));
let settings = {};
try { settings = JSON.parse(await fs.readFile(settingsPath, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }

const env = process.env;
const required = ['MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'MYSQL_PASSWORD'];
const missing = required.filter(key => !env[key]);
if (missing.length) throw new Error(`Missing server settings: ${missing.join(', ')}.`);

const baseDatabases = settings.databases || (builder.databases || []).map((item, index) => ({
  label: item.sheetName || item.label || `OFFICE ${index + 1}`,
  database: item.database
}));
if (baseDatabases.length !== 4) throw new Error('The project needs four configured billing databases.');

settings.host = env.MYSQL_HOST;
settings.port = Number(env.MYSQL_PORT);
settings.user = env.MYSQL_USER;
settings.password = env.MYSQL_PASSWORD;
const mysqlExecutable = env.MYSQL_EXE || 'mysql';
settings.executable = /[\\/]runtime[\\/]mysql\.exe$/i.test(mysqlExecutable) ? 'mysql' : mysqlExecutable;
settings.databases = baseDatabases.map((item, index) => ({
  label: env[`OFFICE_LABEL_${index + 1}`] || item.label || `OFFICE ${index + 1}`,
  database: env[`MYSQL_DATABASE_${index + 1}`] || item.database
}));
if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535 || settings.databases.some(item => !item.database)) {
  throw new Error('The billing connection settings are incomplete.');
}

await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 });
console.log('Billing connection settings were applied. Other saved connection settings were preserved.');
