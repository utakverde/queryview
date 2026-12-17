import { depositMonths, depositHistorySql, latestDepositBillSql, applyLatestDepositBills, matchDepositHistory, depositAnalysisRow } from './membership_deposit_analysis.mjs';
import { randomUUID, createHash } from 'node:crypto';
import { bapaReport } from './bapa_reports.mjs';
import { validateWorkspaceQueries, parseWorkspaceOutput } from './mysql_workspace.mjs';
import fs from "node:fs/promises";
import { routeReport } from './route_reports.mjs';
import { delinquentReport } from './delinquent_report.mjs';
import { feederEngineeringReport } from './feeder_report.mjs';
import { engineeringAssetsReport, engineeringMeterConsumers } from './engineering_assets.mjs';
import { createReadStream } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createMobileTransferStore } from './mobile_transfer.mjs';
import { createLifelinePosting } from './lifeline_posting.mjs';
import { listFubcsDevices, pullFubcsDatabase, pushFubcsDatabase } from './fubcs_adb.mjs';
import { replicationStatus } from './sales_replication.mjs';
import { penBrainStatus, saveReplicationMemory } from './pen_brain.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.join(rootDir, "web");
const cacheDir = path.join(rootDir, ".report_cache");
const portableDataDir = path.join(rootDir, "portable_data");
await fs.mkdir(cacheDir, { recursive: true });
await fs.mkdir(portableDataDir, { recursive: true });
const portableDb = new DatabaseSync(path.join(portableDataDir, "reporting_cache.sqlite"));
const mobileTransferDir = path.join(portableDataDir, 'mobile_transfer');
const mobileTransferStore = createMobileTransferStore(portableDb);
portableDb.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS cache_entry (cache_key TEXT PRIMARY KEY, category TEXT NOT NULL, generated_at TEXT NOT NULL, payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_cache_entry_category ON cache_entry(category); CREATE TABLE IF NOT EXISTS lifeline_paid_batch (batch_id TEXT PRIMARY KEY, bill_month TEXT NOT NULL, paid_date TEXT NOT NULL, reference TEXT NOT NULL, requested_count INTEGER NOT NULL, affected_count INTEGER NOT NULL, created_at TEXT NOT NULL, details TEXT NOT NULL); CREATE TABLE IF NOT EXISTS manual_sales_entry (id INTEGER PRIMARY KEY AUTOINCREMENT, database_name TEXT NOT NULL, bill_month TEXT NOT NULL, entry_type TEXT NOT NULL, area TEXT NOT NULL, rate_code TEXT NOT NULL, grid INTEGER NOT NULL, amount REAL NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS ecpay_post_log (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL, reason TEXT NOT NULL, database_name TEXT NOT NULL, office TEXT NOT NULL, account_number TEXT NOT NULL, consumer_name TEXT NOT NULL, bill_month TEXT NOT NULL, amount REAL NOT NULL, date_paid TEXT NOT NULL, bill_count INTEGER NOT NULL DEFAULT 0, updated_count INTEGER NOT NULL DEFAULT 0); CREATE INDEX IF NOT EXISTS idx_ecpay_post_log_created ON ecpay_post_log(created_at DESC);");
portableDb.exec("CREATE TABLE IF NOT EXISTS netmetering_bill_edit_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, database_name TEXT NOT NULL, bill_entry INTEGER NOT NULL, bill_month TEXT NOT NULL, account_code INTEGER NOT NULL, account_number TEXT NOT NULL DEFAULT '', edited_at TEXT NOT NULL, actor TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL, status TEXT NOT NULL, old_values TEXT NOT NULL, new_values TEXT NOT NULL, error TEXT NOT NULL DEFAULT ''); CREATE INDEX IF NOT EXISTS idx_netmetering_bill_edit_audit_entry ON netmetering_bill_edit_audit(database_name,bill_entry,edited_at);");
portableDb.exec("CREATE TABLE IF NOT EXISTS netmetering_invoice_settings (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT '');");
portableDb.exec("CREATE TABLE IF NOT EXISTS report_print_settings (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT '');");
portableDb.exec("CREATE TABLE IF NOT EXISTS report_layout_settings (report_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT '');");
portableDb.exec("CREATE TABLE IF NOT EXISTS collector_channel_override (database_name TEXT NOT NULL, collector_code TEXT NOT NULL, classification TEXT NOT NULL, PRIMARY KEY(database_name,collector_code));");
portableDb.exec("CREATE TABLE IF NOT EXISTS membership_post_batch (batch_id TEXT PRIMARY KEY, posted_at TEXT NOT NULL, database_name TEXT NOT NULL, payment_date TEXT NOT NULL, or_number TEXT NOT NULL, item_count INTEGER NOT NULL, amount REAL NOT NULL, details TEXT NOT NULL);");
try{portableDb.exec("ALTER TABLE manual_sales_entry ADD COLUMN account_status TEXT NOT NULL DEFAULT 'A'")}catch(error){if(!String(error.message).includes('duplicate column name'))throw error}
try{portableDb.exec("ALTER TABLE ecpay_post_log ADD COLUMN source_date_paid TEXT NOT NULL DEFAULT ''")}catch(error){if(!String(error.message).includes('duplicate column name'))throw error}
try{portableDb.exec("ALTER TABLE ecpay_post_log ADD COLUMN source_reference TEXT NOT NULL DEFAULT ''")}catch(error){if(!String(error.message).includes('duplicate column name'))throw error}
function readPortableCache(key){try{const row=portableDb.prepare("SELECT generated_at,payload FROM cache_entry WHERE cache_key=?").get(key);return row?JSON.parse(row.payload):undefined}catch(error){console.error("Unable to read portable SQLite cache:",error);return undefined}}
function writePortableCache(key,category,payload){try{portableDb.prepare("INSERT OR REPLACE INTO cache_entry(cache_key,category,generated_at,payload) VALUES(?,?,?,?)").run(key,category,payload.generatedAt,JSON.stringify(payload))}catch(error){console.error("Unable to write portable SQLite cache:",error)}}
const config = JSON.parse(await fs.readFile(path.join(rootDir, "consumer_growth_kwh_forecast", "builder.config.json"), "utf8"));
const connectionSettingsFile = path.join(rootDir, "connection.settings.json");
const connectionHistoryFile = path.join(rootDir, "connection.history.json");
const feederMappingSettingsFile = path.join(rootDir, 'feeder-mapping.settings.json');
const substationCapacitySettingsFile = path.join(rootDir, 'substation-capacity.settings.json');
let savedConnection = {};
try { savedConnection = JSON.parse(await fs.readFile(connectionSettingsFile, "utf8")); } catch (error) { if (error.code !== "ENOENT") console.error("Unable to read connection settings:", error); }
let salesConnection = savedConnection.salesConnection ?? {};
if(!salesConnection.host){try{const history=JSON.parse(await fs.readFile(connectionHistoryFile,'utf8'));const previous=history.filter(item=>item.type==='sales'||item.name==='sales_connection').sort((a,b)=>String(b.savedAt||'').localeCompare(String(a.savedAt||'')))[0];if(previous?.settings){salesConnection=previous.settings;savedConnection={...savedConnection,salesConnection}}}catch(error){if(error.code!=='ENOENT')console.error('Unable to restore saved sales_connection:',error.message)}}
const months = config.months ?? ["0726", "0626", "0526"];
let databases = (config.databases ?? []).map(({ database, sheetName },index) => ({ database: savedConnection.databases?.[index]?.database || process.env[`MYSQL_DATABASE_${index+1}`]?.trim() || database, label: savedConnection.databases?.[index]?.label || process.env[`OFFICE_LABEL_${index+1}`]?.trim() || sheetName || database }));
let membershipDatabase={database:savedConnection.membership?.database||process.env.MYSQL_MEMBERSHIP_DATABASE?.trim()||'membership',label:savedConnection.membership?.label||process.env.MEMBERSHIP_LABEL?.trim()||'MEMBERSHIP'};
const membershipReportDatabaseCandidates=[
  {database:'Membership',label:'MAIN'},
  {database:'membership_catb',label:'CATBALOGAN'},
  {database:'membership_villa',label:'VILLA'},
  {database:'membership_basey',label:'BASEY'}
];
let allowed = new Set(databases.map(({ database }) => database));
const mysql = config.mysql ?? {};
let ecpayAuditDatabase=/^[A-Za-z0-9_]+$/.test(savedConnection.ecpayAudit?.database??process.env.ECPAY_AUDIT_DATABASE??'')?(savedConnection.ecpayAudit?.database??process.env.ECPAY_AUDIT_DATABASE):'ecpay_audit';
let mysqlHost=savedConnection.host||(process.env.MYSQL_HOST??mysql.host??"localhost"),mysqlPort=savedConnection.port||(process.env.MYSQL_PORT??mysql.port),mysqlUser=savedConnection.user||(process.env.MYSQL_USER??mysql.user??"root"),mysqlPassword=savedConnection.password??process.env.MYSQL_PASSWORD??mysql.password??"",mysqlExe=savedConnection.executable||(process.env.MYSQL_EXE??"mysql");
let mysqlArgs = ["-h",mysqlHost,...(mysqlPort?["-P",String(mysqlPort)]:[]),"-u",mysqlUser,`-p${mysqlPassword}`,"-N","-B"];
const auditSettings=savedConnection.ecpayAudit??{};let auditEnabled=auditSettings.enabled!==false,auditHost=auditSettings.host||process.env.ECPAY_AUDIT_HOST||'127.0.0.1',auditPort=Number(auditSettings.port||process.env.ECPAY_AUDIT_PORT||3310),auditUser=auditSettings.user||process.env.ECPAY_AUDIT_USER||mysqlUser,auditPassword=auditSettings.password??process.env.ECPAY_AUDIT_PASSWORD??mysqlPassword,auditExe=auditSettings.executable||process.env.ECPAY_AUDIT_MYSQL_EXE||'C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin\\mysql.exe',auditMysqlArgs=['-h',auditHost,'-P',String(auditPort),'-u',auditUser,`-p${auditPassword}`,'-N','-B'];
let membershipHost=savedConnection.membership?.host||(process.env.MEMBERSHIP_MYSQL_HOST??mysqlHost),membershipPort=savedConnection.membership?.port||(process.env.MEMBERSHIP_MYSQL_PORT??mysqlPort),membershipUser=savedConnection.membership?.user||(process.env.MEMBERSHIP_MYSQL_USER??mysqlUser),membershipPassword=savedConnection.membership?.password??process.env.MEMBERSHIP_MYSQL_PASSWORD??mysqlPassword,membershipExe=savedConnection.membership?.executable||(process.env.MEMBERSHIP_MYSQL_EXE??mysqlExe);
let membershipMysqlArgs=["-h",membershipHost,...(membershipPort?["-P",String(membershipPort)]:[]),"-u",membershipUser,`-p${membershipPassword}`,"-N","-B"];
let membershipReplica=savedConnection.membershipReplica??{enabled:false,host:'127.0.0.1',port:3306,user:'root',password:'',executable:mysqlExe,database:'membership_replica',source:'main'};
let membershipReplicaMysqlArgs=membershipReplica.enabled?["-h",membershipReplica.host||"127.0.0.1","-P",String(membershipReplica.port||3306),"-u",membershipReplica.user||"root",...(membershipReplica.password?[`-p${membershipReplica.password}`]:[]),"-N","-B"]:[];
let membershipAccountVerificationCache=null;
const execFileAsync = promisify(execFile);
async function checkMysqlConnection(executable,args,label,extraEnv={}){
  try{return await execFileAsync(executable,args,{encoding:'utf8',windowsHide:true,maxBuffer:2*1024*1024,timeout:15000,env:{...process.env,...extraEnv}})}
  catch(error){
    const detail=String(error.stderr||error.message||'');
    if(/ERROR 1045\b/.test(detail))throw new Error(`${label}: MySQL rejected the username, password, or client host. Check the credentials and the account's host access on the MySQL server.`);
    if(/ERROR (2002|2003|2004)\b|ETIMEDOUT|ECONNREFUSED|ENOTFOUND/.test(detail))throw new Error(`${label}: Could not reach the MySQL server. Check its host, port, and network access.`);
    throw new Error(`${label}: MySQL connection test failed. Check the server settings and MySQL logs.`);
  }
}

let itProgramConnection={enabled:false,host:'192.168.1.99',port:3306,user:'root',password:'',executable:mysqlExe,database:'it_program',...savedConnection.itProgram};
let sqlServerConnection={enabled:false,host:'192.168.1.100',instanceName:'ui',port:1433,user:'sa',password:'',databases:[{label:'Accounting',database:'Accounting'},{label:'Complaints',database:'Complaints'},{label:'Membership',database:'Membership'}],...savedConnection.sqlServer};
const sqlServerPools=new Map();let sqlServerModulePromise;
async function sqlServerDriver(){sqlServerModulePromise??=import('mssql').then(module=>module.default??module);return sqlServerModulePromise}
function sqlServerConfig(database,settings=sqlServerConnection){return{server:settings.host,...(!settings.instanceName?{port:Number(settings.port||1433)}:{}),user:settings.user,password:settings.password,database,pool:{max:4,min:0,idleTimeoutMillis:30000},connectionTimeout:15000,requestTimeout:30000,options:{encrypt:settings.encrypt!==false,trustServerCertificate:settings.trustServerCertificate!==false,...(settings.instanceName?{instanceName:settings.instanceName}:{})}}}
async function sqlServerPool(database){if(!sqlServerConnection.enabled)throw new Error('Enable the SQL Server connection in Database Settings first.');let poolPromise=sqlServerPools.get(database);if(!poolPromise){poolPromise=sqlServerDriver().then(sql=>{const pool=new sql.ConnectionPool(sqlServerConfig(database));pool.on('error',error=>console.error('SQL Server pool error:',error.message));return pool.connect()});sqlServerPools.set(database,poolPromise);poolPromise.catch(()=>sqlServerPools.delete(database))}return poolPromise}
function publicConnectionSettings(){return{host:mysqlHost,port:Number(mysqlPort||3306),user:mysqlUser,executable:mysqlExe,hasPassword:Boolean(mysqlPassword),databases:databases.map(item=>({...item})),salesConnection:{name:'sales_connection',enabled:Boolean(salesConnection.host),host:salesConnection.host||mysqlHost,port:Number(salesConnection.port||mysqlPort||3306),user:salesConnection.user||mysqlUser,executable:salesConnection.executable||mysqlExe,hasPassword:Boolean(salesConnection.password),databases:(salesConnection.databases||databases).map(item=>({...item}))},itProgram:{...itProgramConnection,password:undefined,hasPassword:Boolean(itProgramConnection.password)},membership:{...membershipDatabase,host:membershipHost,port:Number(membershipPort||3306),user:membershipUser,executable:membershipExe,hasPassword:Boolean(membershipPassword)},membershipReplica:{...membershipReplica,password:undefined,hasPassword:Boolean(membershipReplica.password)},ecpayAudit:{enabled:auditEnabled,database:ecpayAuditDatabase,host:auditHost,port:auditPort,user:auditUser,executable:auditExe,hasPassword:Boolean(auditPassword)},sqlServer:{...sqlServerConnection,password:undefined,hasPassword:Boolean(sqlServerConnection.password),databases:sqlServerConnection.databases.map(item=>({...item}))}}}
async function testMembershipDeposits(input) {
  const settings = {
    host: String(input.host ?? '').trim(),
    port: Number(input.port),
    user: String(input.user ?? '').trim(),
    executable: String(input.executable ?? '').trim(),
    database: String(input.database ?? '').trim(),
    password: String(input.password || savedConnection.membershipDeposits?.password || '')
  };
  if (!settings.host || !settings.user || !settings.executable ||
      !Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535 ||
      !/^[A-Za-z0-9_]{1,64}$/.test(settings.database)) {
    throw new Error('Enter a valid Membership 8.4 host, port, database, user, and MySQL executable.');
  }
  const args = ['--no-defaults', '--protocol=TCP', '-h', settings.host, '-P', String(settings.port),
    '-u', settings.user, '-N', '-B', settings.database, '-e',
    'SELECT VERSION(); SELECT 1 FROM security_deposit_payments LIMIT 1;'];
  const result = await checkMysqlConnection(settings.executable, args, 'Membership 8.4', { MYSQL_PWD: settings.password });
  if (!result.stdout.startsWith('8.4.')) throw new Error('The Membership connection must use MySQL 8.4.');
  return settings;
}
function candidateSalesConnection(input){const clean=value=>String(value??'').trim(),host=clean(input.host),user=clean(input.user),executable=clean(input.executable)||mysqlExe,port=Number(input.port),items=Array.isArray(input.databases)?input.databases:[];if(!host||host.length>255||!user||user.length>128||!Number.isInteger(port)||port<1||port>65535||items.length!==4)throw new Error('Enter a valid sales connection host, port, user, and four databases.');const nextDatabases=items.map((item,index)=>{const database=clean(item.database),label=clean(item.label);if(!/^[A-Za-z0-9_$-]{1,128}$/.test(database)||!label||label.length>80)throw new Error(`Check sales database ${index+1} name and label.`);return{database,label}});return{name:'sales_connection',host,port,user,executable,password:clean(input.password)||salesConnection.password||'',databases:nextDatabases}}
async function testSalesConnection(settings){const args=['-h',settings.host,'-P',String(settings.port),'-u',settings.user,'-N','-B','-e','SELECT SCHEMA_NAME FROM information_schema.SCHEMATA;'];const {stdout}=await checkMysqlConnection(settings.executable,args,'Sales connection',settings.password?{MYSQL_PWD:settings.password}:{});const available=new Set(stdout.trim().split(/\r?\n/).filter(Boolean)),missing=settings.databases.filter(item=>!available.has(item.database)).map(item=>item.database);if(missing.length)throw new Error(`Connected to the sales server, but these databases were not found: ${missing.join(', ')}`);return{ok:true,message:`Sales connection successful. ${settings.databases.map(item=>item.database).join(', ')} are available.`}}
async function testMembershipReplicaConnection(settings){if(!settings?.enabled)return{ok:true,skipped:true};const args=['-h',settings.host,'-P',String(settings.port||3306),'-u',settings.user,'-N','-B','-e',`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${String(settings.database).replaceAll("'","\\'")}';`];const {stdout}=await checkMysqlConnection(settings.executable||mysqlExe,args,'Membership replica',settings.password?{MYSQL_PWD:settings.password}:{});if(!stdout.trim())throw new Error(`Connected to the Membership replica server, but database ${settings.database} was not found.`);return{ok:true,message:`Membership replica connection successful. ${settings.database} is available.`}}
function candidateSqlServer(input){const clean=value=>String(value??'').trim(),databases=Array.isArray(input.databases)?input.databases.map(item=>({label:clean(item.label),database:clean(item.database)})):sqlServerConnection.databases.map(item=>({...item})),settings={enabled:input.enabled===true,host:clean(input.host)||sqlServerConnection.host,instanceName:clean(input.instanceName??sqlServerConnection.instanceName),port:Number(input.port||sqlServerConnection.port||1433),user:clean(input.user)||sqlServerConnection.user,password:clean(input.password)||sqlServerConnection.password,encrypt:false,trustServerCertificate:true,databases};if(!settings.host||settings.host.length>255||settings.instanceName.length>128||!settings.user||settings.user.length>128||!Number.isInteger(settings.port)||settings.port<1||settings.port>65535||settings.databases.length!==3||settings.databases.some(item=>!/^[A-Za-z0-9_$-]{1,128}$/.test(item.database)||!item.label||item.label.length>80)||new Set(settings.databases.map(item=>item.database.toLowerCase())).size!==3)throw new Error('Check the SQL Server host, instance, login, and three unique database names.');return settings}
function candidateConnection(input){
  const clean=value=>String(value??'').trim(),host=clean(input.host),user=clean(input.user),executable=clean(input.executable)||mysqlExe,port=Number(input.port),items=Array.isArray(input.databases)?input.databases:[];
  if(!host||host.length>255||!user||user.length>128||!Number.isInteger(port)||port<1||port>65535||items.length!==4)throw new Error('Enter a valid host, port, user, and four databases.');
  const nextDatabases=items.map((item,index)=>{const database=clean(item.database),label=clean(item.label);if(!/^[A-Za-z0-9_$-]{1,128}$/.test(database)||!label||label.length>80)throw new Error(`Check database ${index+1} name and label.`);return{database,label}}),membership={database:clean(input.membership?.database),label:clean(input.membership?.label),host:clean(input.membership?.host),port:Number(input.membership?.port),user:clean(input.membership?.user),executable:clean(input.membership?.executable)||membershipExe,password:clean(input.membership?.password)||membershipPassword},auditInput=input.ecpayAudit??{},ecpayAudit={enabled:auditInput.enabled!==false,database:clean(auditInput.database)||ecpayAuditDatabase,host:clean(auditInput.host)||auditHost,port:Number(auditInput.port||auditPort),user:clean(auditInput.user)||auditUser,executable:clean(auditInput.executable)||auditExe,password:clean(auditInput.password)||auditPassword};
  if(!/^[A-Za-z0-9_$-]{1,128}$/.test(membership.database)||!membership.label||membership.label.length>80||!membership.host||membership.host.length>255||!membership.user||membership.user.length>128||!Number.isInteger(membership.port)||membership.port<1||membership.port>65535)throw new Error('Check the Membership network connection, database name, and label.');
  if(ecpayAudit.enabled&&(!/^[A-Za-z0-9_]{1,64}$/.test(ecpayAudit.database)||!ecpayAudit.host||!ecpayAudit.user||!Number.isInteger(ecpayAudit.port)||ecpayAudit.port<1||ecpayAudit.port>65535))throw new Error('Check the optional ECPay audit MySQL settings.');
  const itInput=input.itProgram??itProgramConnection,itProgram={enabled:itInput.enabled===true,host:clean(itInput.host)||itProgramConnection.host,port:Number(itInput.port||itProgramConnection.port),user:clean(itInput.user)||itProgramConnection.user,password:clean(itInput.password)||itProgramConnection.password,executable:clean(itInput.executable)||itProgramConnection.executable,database:clean(itInput.database)||itProgramConnection.database};
  if(itProgram.enabled&&(!/^[A-Za-z0-9_]{1,64}$/.test(itProgram.database)||!itProgram.host||itProgram.host.length>255||!itProgram.user||itProgram.user.length>128||!Number.isInteger(itProgram.port)||itProgram.port<1||itProgram.port>65535))throw new Error('Check the optional IT Program connection settings.');
  const sqlInput=input.sqlServer??sqlServerConnection,sqlServer=sqlInput.enabled===true?candidateSqlServer(sqlInput):{...sqlServerConnection,enabled:false};
  const replicaInput=input.membershipReplica??membershipReplica,membershipReplicaSettings={enabled:replicaInput.enabled===true,host:clean(replicaInput.host)||membershipReplica.host||'127.0.0.1',port:Number(replicaInput.port||membershipReplica.port||3306),user:clean(replicaInput.user)||membershipReplica.user||'root',password:clean(replicaInput.password)||membershipReplica.password||'',executable:clean(replicaInput.executable)||membershipReplica.executable||mysqlExe,database:clean(replicaInput.database)||membershipReplica.database||'membership_replica',source:clean(replicaInput.source)||membershipReplica.source||'main'};
  if(membershipReplicaSettings.enabled&&(!membershipReplicaSettings.host||membershipReplicaSettings.host.length>255||!membershipReplicaSettings.user||membershipReplicaSettings.user.length>128||!/^[A-Za-z0-9_$-]{1,128}$/.test(membershipReplicaSettings.database)||!Number.isInteger(membershipReplicaSettings.port)||membershipReplicaSettings.port<1||membershipReplicaSettings.port>65535))throw new Error('Check the Membership replica host, port, login, and database name.');
  return{host,port,user,executable,password:clean(input.password)||mysqlPassword,databases:nextDatabases,membership,salesConnection:savedConnection.salesConnection??salesConnection, membershipReplica:membershipReplicaSettings,ecpayAudit,itProgram,sqlServer};
}
async function testSqlServerConnection(settings){
  if(!settings?.enabled)throw new Error('Enable the SQL Server connection first.');
  let sql;try{sql=await sqlServerDriver()}catch{throw new Error('SQL Server driver is not installed. Install the project dependencies, then retry.')}
  await Promise.all(settings.databases.map(async item=>{const pool=new sql.ConnectionPool(sqlServerConfig(item.database,settings));pool.on('error',error=>console.error('SQL Server connection test:',error.message));try{await pool.connect();const result=await pool.request().query('SELECT DB_NAME() AS databaseName');if(String(result.recordset?.[0]?.databaseName??'').toLowerCase()!==item.database.toLowerCase())throw new Error(`SQL Server connected, but the selected database ${item.database} was not opened.`)}catch(error){throw new Error(`${item.label} SQL Server database test failed: ${String(error.message||error).slice(0,300)}`)}finally{if(pool.connected)await pool.close()}}));
  return{ok:true,message:`SQL Server connection successful. ${settings.databases.map(item=>item.database).join(', ')} are available.`};
}
async function testConnection(settings){
  const args=["-h",settings.host,"-P",String(settings.port),"-u",settings.user,...(settings.password?[`-p${settings.password}`]:[]),"-N","-B","-e","SELECT SCHEMA_NAME FROM information_schema.SCHEMATA;"];
  const {stdout}=await checkMysqlConnection(settings.executable,args,'Billing connection');
  const available=new Set(stdout.trim().split(/\r?\n/).filter(Boolean)),missing=settings.databases.filter(item=>!available.has(item.database)).map(item=>item.database);
  if(missing.length)throw new Error(`Connected, but these databases were not found: ${missing.join(', ')}`);
  const membershipArgs=["-h",settings.membership.host,"-P",String(settings.membership.port),"-u",settings.membership.user,...(settings.membership.password?[`-p${settings.membership.password}`]:[]),"-N","-B","-e",`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${settings.membership.database}';`];
  const membershipResult=await checkMysqlConnection(settings.membership.executable,membershipArgs,'Membership connection');
  if(!membershipResult.stdout.trim())throw new Error(`Connected to the Membership server, but database ${settings.membership.database} was not found.`);
  if(settings.ecpayAudit.enabled){const auditArgs=['-h',settings.ecpayAudit.host,'-P',String(settings.ecpayAudit.port),'-u',settings.ecpayAudit.user,...(settings.ecpayAudit.password?[`-p${settings.ecpayAudit.password}`]:[]),'-N','-B','-e','SELECT VERSION();'];const auditResult=await checkMysqlConnection(settings.ecpayAudit.executable,auditArgs,'ECPay audit connection');if(!auditResult.stdout.trim().startsWith('8.4.'))throw new Error(`The ECPay audit connection is not MySQL 8.4 (reported ${auditResult.stdout.trim()||'unknown'}).`)}
  if(settings.itProgram?.enabled){
    const it=settings.itProgram,args=['-h',it.host,'-P',String(it.port),'-u',it.user,...(it.password?[`-p${it.password}`]:[]),'-N','-B','-e',`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${it.database}';`];
    const result=await checkMysqlConnection(it.executable,args,'IT Program connection');
    if(!result.stdout.trim())throw new Error(`Connected to the IT Program server, but database ${it.database} was not found.`);
  }
  if(settings.salesConnection?.host&&Array.isArray(settings.salesConnection.databases))await testSalesConnection(settings.salesConnection);
  if(settings.membershipReplica?.enabled)await testMembershipReplicaConnection(settings.membershipReplica);
  if(settings.sqlServer?.enabled)await testSqlServerConnection(settings.sqlServer);
  return{ok:true,message:`All enabled connections tested successfully. Billing and Membership are available${settings.salesConnection?.host?', sales_connection is available':''}${settings.membershipReplica?.enabled?', Membership replica is available':''}${settings.ecpayAudit.enabled?', and the ECPay audit server is MySQL 8.4':''}${settings.itProgram?.enabled?', and IT Program is available':''}${settings.sqlServer?.enabled?', and SQL Server databases are available':''}.`};
}
function applySqlServer(settings){for(const pool of sqlServerPools.values())pool.then(value=>value.close()).catch(()=>{});sqlServerPools.clear();sqlServerConnection=settings}
function applyConnection(settings){applySqlServer(settings.sqlServer??sqlServerConnection);salesConnection=settings.salesConnection??salesConnection;membershipReplica=settings.membershipReplica??membershipReplica;membershipReplicaMysqlArgs=membershipReplica.enabled?["-h",membershipReplica.host||"127.0.0.1","-P",String(membershipReplica.port||3306),"-u",membershipReplica.user||"root",...(membershipReplica.password?[`-p${membershipReplica.password}`]:[]),"-N","-B"]:[];itProgramConnection=settings.itProgram;mysqlHost=settings.host;mysqlPort=settings.port;mysqlUser=settings.user;mysqlPassword=settings.password;mysqlExe=settings.executable;databases=settings.databases;membershipDatabase={database:settings.membership.database,label:settings.membership.label};membershipHost=settings.membership.host;membershipPort=settings.membership.port;membershipUser=settings.membership.user;membershipPassword=settings.membership.password;membershipExe=settings.membership.executable;auditEnabled=settings.ecpayAudit.enabled;ecpayAuditDatabase=settings.ecpayAudit.database;auditHost=settings.ecpayAudit.host;auditPort=settings.ecpayAudit.port;auditUser=settings.ecpayAudit.user;auditPassword=settings.ecpayAudit.password;auditExe=settings.ecpayAudit.executable;allowed=new Set(databases.map(item=>item.database));mysqlArgs=["-h",mysqlHost,"-P",String(mysqlPort),"-u",mysqlUser,`-p${mysqlPassword}`,"-N","-B"];membershipMysqlArgs=["-h",membershipHost,"-P",String(membershipPort),"-u",membershipUser,`-p${membershipPassword}`,"-N","-B"];auditMysqlArgs=['-h',auditHost,'-P',String(auditPort),'-u',auditUser,`-p${auditPassword}`,'-N','-B']}
async function readConnectionHistory(){try{const history=JSON.parse(await fs.readFile(connectionHistoryFile,'utf8'));return Array.isArray(history)?history:[]}catch(error){if(error.code!=='ENOENT')console.error('Unable to read connection history:',error);return[]}}
function connectionHistoryList(history){return history.map(({id,savedAt,settings,type='billing'})=>({id,savedAt,type,name:type==='all'?'All settings':type==='sales'?'sales_connection':type==='sqlServer'?'SQL Server':'Billing connection',host:settings.host,port:settings.port,user:settings.user,databases:(settings.databases||[]).map(item=>item.label||item.database)}))}
async function rememberConnection(settings,type='billing'){const history=await readConnectionHistory(),fingerprint=JSON.stringify(settings),existing=history.find(item=>item.type===type&&JSON.stringify(item.settings)===fingerprint);const entry={id:existing?.id||randomUUID(),savedAt:new Date().toISOString(),type,settings};const updated=[entry,...history.filter(item=>item.id!==entry.id)].slice(0,20);await fs.writeFile(connectionHistoryFile,JSON.stringify(updated,null,2),{encoding:'utf8',mode:0o600});return connectionHistoryList(updated)}
async function saveConnection(settings){settings={...savedConnection,...settings};await fs.writeFile(connectionSettingsFile,JSON.stringify(settings,null,2),{encoding:'utf8',mode:0o600});savedConnection=settings;applyConnection(settings);if(auditEnabled)await ensureEcpayAuditSchema();await buildMonthCatalog()}
const reports = [
  { id: "billing-summary", label: "Billing Summary (build_summary)", description: "Batch summary breakdown by office, source, bill month, area/book and rate: paid and unpaid bills, kWh and amounts" },
  { id: "area-address", label: "Consumers by Area", description: "Master consumer records and address coverage" },
  { id: "monthly-growth", label: "Monthly Growth", description: "Consumer count, kWh sales, and billing growth" },
  { id: "collection", label: "Collection Monitoring", description: "Paid and unpaid billing by month and rate code" },
  { id: "area-billing", label: "Sales by Area", description: "Sales performance grouped by bill month and service area", menuOnly: true },
  { id: "overall-sales", label: "Overall Sales Report", description: "Overall sales totals grouped by bill month and service area", menuOnly: true },
  { id: "consumer-history", label: "Consumer Bill History", description: "Consumer counts, kWh, and bills by book and address" },
  { id: "combined-history", label: "4-Database Bill History", description: "Combined summary from billhistory and billhistory_bi across all four databases", scope: "all" },
  { id: "payment-insights", label: "4-Database Payment Insights", description: "Paid TotalBill by payment date and rate code from both history tables", scope: "all" },
  { id: "billing-cycle-detail", label: "Billing Cycle Area/Book", description: "Payment-timing breakdown by database, area, and book", scope: "all" },
];
const areaNames = {"001":"Catbalogan","002":"Jiabong","003":"Motiong","004":"Paranas","005":"San Sebastian","006":"Hinabangan","007":"Calbiga","008":"Pinabacdao","009":"Villareal","010":"Sta. Rita","011":"Talalora","012":"Basey","013":"Daram","014":"Zumarraga","015":"Marabut","016":"San Jose De Buan","017":"Large Load","018":"Coop Use","019":"CINCORAMA","020":"Mombon","021":"Basiao BAPA","022":"Brgy Boco BAPA"};

function sql(database, statement) {
  return execFileSync(mysqlExe, [...mysqlArgs, database, "-e", statement], { encoding: "utf8", windowsHide: true, maxBuffer: 50 * 1024 * 1024 }).trim();
}
function mysqlFromStdin(executable,args,statement,timeoutMs=0,env=process.env){
  return new Promise((resolve,reject)=>{
    const child=spawn(executable,args,{env,windowsHide:true,stdio:['pipe','pipe','pipe']}),chunks=[],errors=[];let size=0,settled=false;
    const fail=error=>{if(settled)return;settled=true;reject(error)};
    const timer=timeoutMs?setTimeout(()=>{child.kill();fail(new Error('Query timed out. Try a more specific filter.'))},timeoutMs):null;
    child.on('error',error=>{clearTimeout(timer);fail(error)});
    child.stdout.on('data',chunk=>{size+=chunk.length;if(size>50*1024*1024){child.kill();fail(new Error('MySQL output exceeded 50 MB.'))}else chunks.push(chunk)});
    child.stderr.on('data',chunk=>errors.push(chunk));
    child.on('close',code=>{clearTimeout(timer);if(settled)return;settled=true;const stderr=Buffer.concat(errors).toString('utf8').trim();if(code!==0)return reject(new Error(stderr||`MySQL exited with code ${code}.`));resolve(Buffer.concat(chunks).toString('utf8').trim())});
    child.stdin.on('error',error=>{if(error.code!=='EPIPE')fail(error)});
    child.stdin.end(statement);
  });
}
async function sqlAsync(database, statement) {
  return mysqlFromStdin(mysqlExe,[...mysqlArgs,database],statement);
}
// Keep billing office IDs stable for report filters and existing manual sales entries.
function salesDatabaseName(database) {
  return salesConnection.databases?.[databases.findIndex(item => item.database === database)]?.database;
}
function salesReportQuery(params) {
  return params.get('connection') === 'billing' ? sqlAsync : salesSqlAsync;
}
async function salesSqlAsync(database, statement) {
  const connection = salesConnection;
  const schema = salesDatabaseName(database);
  if (!connection.host || !connection.user || !schema) {
    throw new Error('Configure sales_connection and its office databases in Database Settings.');
  }
  const args = ['-h', connection.host, '-P', String(connection.port || 3306), '-u', connection.user,
    '-N', '-B', '--connect-timeout=10', schema];
  return mysqlFromStdin(connection.executable || mysqlExe, args, statement, 120000,
    {...process.env, MYSQL_PWD: connection.password || ''});
}
const ecpayUnpaidConcurrency=2;
let ecpayUnpaidActive=0;
const ecpayUnpaidQueue=[];
async function withEcpayUnpaidSlot(task){
  if(ecpayUnpaidActive>=ecpayUnpaidConcurrency)await new Promise(resolve=>ecpayUnpaidQueue.push(resolve));
  else ecpayUnpaidActive++;
  try{return await task()}finally{
    const next=ecpayUnpaidQueue.shift();
    if(next)next();
    else ecpayUnpaidActive--;
  }
}
async function ecpayUnpaidSqlAsync(database,statement){return withEcpayUnpaidSlot(()=>mysqlFromStdin(mysqlExe,[...mysqlArgs,"--connect-timeout=10",database],statement,120000))}
async function billsInquirySqlAsync(database,statement){return mysqlFromStdin(mysqlExe,[...mysqlArgs,database],statement,30000)}
async function delinquentSqlAsync(database, statement) {
  return mysqlFromStdin(mysqlExe,[...mysqlArgs,database],statement,120000);
}
async function auditSqlAsync(statement){return mysqlFromStdin(auditExe,auditMysqlArgs,statement)}
async function membershipSqlAsync(database,statement){return mysqlFromStdin(membershipExe,[...membershipMysqlArgs,database],statement)}
async function membershipReplicaSqlAsync(statement){if(!membershipReplica.enabled)throw new Error('Enable the Membership replica connection in Database Settings first.');return mysqlFromStdin(membershipReplica.executable||mysqlExe,[...membershipReplicaMysqlArgs,membershipReplica.database||'membership_replica'],statement,60000)}
async function localMembershipSqlServerAsync(database,statement){
  if(!membershipReportDatabaseCandidates.some(item=>item.database.toLowerCase()===String(database).toLowerCase()))throw new Error('Invalid local Membership SQL Server database.');
  const {stdout}=await execFileAsync('sqlcmd.exe',['-S','localhost','-U',sqlServerConnection.user||'sa','-d',database,'-W','-h','-1','-s','\t','-Q',`SET NOCOUNT ON; ${statement}`],{encoding:'utf8',windowsHide:true,maxBuffer:50*1024*1024,timeout:120000,env:{...process.env,SQLCMDPASSWORD:sqlServerConnection.password||''}});
  return stdout.trim();
}
function parse(output, keys) {
  if (!output) return [];
  return output.split(/\r?\n/).map((line) => Object.fromEntries(line.split("\t").map((value, index) => [keys[index], value === "NULL" ? "" : value])));
}
const num = (row, keys) => { for (const key of keys) row[key] = Number(row[key]); return row; };
const monthList = months.map((month) => `'${month}'`).join(",");

async function areaAddress(database,_reportMonths,_billMonth,connStatus='all') {
  const statusWhere=connStatus==='all'?'':` WHERE ConnStatus='${connStatus}'`;
  const statement=`SELECT COALESCE(NULLIF(TRIM(Area), ''), 'UNKNOWN'), COUNT(*), COUNT(NULLIF(TRIM(Address), '')), COUNT(DISTINCT NULLIF(TRIM(Address), '')) FROM master${statusWhere} GROUP BY COALESCE(NULLIF(TRIM(Area), ''), 'UNKNOWN') ORDER BY COUNT(*) DESC, 1;`;
  const selected=database==='all'?databases:databases.filter(item=>item.database===database);
  const groups=await Promise.all(selected.map(async(item)=>parse(await sqlAsync(item.database,statement),["area","consumers","withAddress","distinctAddresses"]).map(row=>({database:item.label,...num(row,["consumers","withAddress","distinctAddresses"])}))));
  const rows=groups.flat();
  const consumers = rows.reduce((sum, row) => sum + row.consumers, 0), addressed = rows.reduce((sum, row) => sum + row.withAddress, 0);
  rows.forEach((row) => { row.coverage = row.consumers ? row.withAddress / row.consumers : 0; row.share = consumers ? row.consumers / consumers : 0; });
  const columns=database==='all'?[["database","Office","text"],["area","Area","text"],["consumers","Consumers","number"],["withAddress","With address","number"],["distinctAddresses","Distinct addresses","number"],["coverage","Coverage","percent"],["share","Share of all 4","percent"]]:[["area","Area","text"],["consumers","Consumers","number"],["withAddress","With address","number"],["distinctAddresses","Distinct addresses","number"],["coverage","Coverage","percent"],["share","Share of DB","percent"]];
  return { columns, metrics: [["Service area rows",rows.length,"number"],["Total consumers",consumers,"number"],["With address",addressed,"number"],["Address coverage",consumers ? addressed/consumers : 0,"percent"]], rows };
}

function monthlyGrowth(database) {
  const statement = "SELECT billmonth, SUM(cnt), SUM(kwh), SUM(bill) FROM (SELECT billmonth, COUNT(entry) cnt, COALESCE(SUM(KilowattHour),0) kwh, COALESCE(SUM(TotalBill),0) bill FROM billhistory GROUP BY billmonth UNION ALL SELECT billmonth, COUNT(entry), COALESCE(SUM(KilowattHour),0), COALESCE(SUM(TotalBill),0) FROM billhistory_bm GROUP BY billmonth) x GROUP BY billmonth ORDER BY billmonth;";
  const rows = parse(sql(database, statement), ["month","consumers","kwh","totalBill"]).map((r) => num(r,["consumers","kwh","totalBill"]));
  rows.forEach((row,index) => { const prev=rows[index-1]; row.consumerGrowth=prev?.consumers ? (row.consumers-prev.consumers)/prev.consumers : null; row.kwhGrowth=prev?.kwh ? (row.kwh-prev.kwh)/prev.kwh : null; row.billGrowth=prev?.totalBill ? (row.totalBill-prev.totalBill)/prev.totalBill : null; });
  const latest=rows.at(-1) ?? {};
  return { columns:[["month","Month","month"],["consumers","Consumers","number"],["kwh","kWh sales","decimal"],["totalBill","Total bill","currency"],["consumerGrowth","Consumer growth","percent"],["kwhGrowth","kWh growth","percent"],["billGrowth","Bill growth","percent"]], metrics:[["Months available",rows.length,"number"],["Latest consumers",latest.consumers??0,"number"],["Latest kWh",latest.kwh??0,"decimal"],["Latest total bill",latest.totalBill??0,"currency"]], rows };
}

async function collection(database, reportMonths=3) {
  const available=parse(await sqlAsync(database,`SELECT BillMonth FROM (SELECT BillMonth FROM billhistory UNION SELECT BillMonth FROM billhistory_bm) m WHERE BillMonth REGEXP '^[0-9]{4}$' AND LEFT(BillMonth,2) BETWEEN '01' AND '12' GROUP BY BillMonth ORDER BY CAST(CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) AS UNSIGNED) DESC LIMIT ${reportMonths}`),['month']).map(row=>row.month);
  const selectedMonthList=(available.length?available:months.slice(0,reportMonths)).map(month=>`'${month}'`).join(',');
  const statement=`SELECT billmonth, ratecode, SUM(cnt), SUM(kwh), SUM(bill), SUM(paid_count), SUM(paid_kwh), SUM(paid_bill), SUM(unpaid_count), SUM(unpaid_kwh), SUM(unpaid_bill) FROM (SELECT billmonth, COALESCE(ratecode,'') ratecode, COUNT(entry) cnt, COALESCE(SUM(KilowattHour),0) kwh, COALESCE(SUM(TotalBill),0) bill, SUM(flag_paid='Y') paid_count, COALESCE(SUM(IF(flag_paid='Y',KilowattHour,0)),0) paid_kwh, COALESCE(SUM(IF(flag_paid='Y',TotalBill,0)),0) paid_bill, SUM(flag_paid='N') unpaid_count, COALESCE(SUM(IF(flag_paid='N',KilowattHour,0)),0) unpaid_kwh, COALESCE(SUM(IF(flag_paid='N',TotalBill,0)),0) unpaid_bill FROM billhistory WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth,ratecode UNION ALL SELECT billmonth, COALESCE(ratecode,''), COUNT(entry), COALESCE(SUM(KilowattHour),0), COALESCE(SUM(TotalBill),0), SUM(flag_paid='Y'), COALESCE(SUM(IF(flag_paid='Y',KilowattHour,0)),0), COALESCE(SUM(IF(flag_paid='Y',TotalBill,0)),0) paid_bill, SUM(flag_paid='N'), COALESCE(SUM(IF(flag_paid='N',KilowattHour,0)),0), COALESCE(SUM(IF(flag_paid='N',TotalBill,0)),0) FROM billhistory_bm WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth,ratecode) x GROUP BY billmonth,ratecode ORDER BY CAST(CONCAT('20',RIGHT(billmonth,2),LEFT(billmonth,2)) AS UNSIGNED) DESC,ratecode;`;
  const numeric=["consumers","kwh","totalBill","paidConsumers","paidKwh","paidBill","unpaidConsumers","unpaidKwh","unpaidBill"];
  const rows=parse(sql(database,statement),["month","rateCode",...numeric]).map((r)=>num(r,numeric)); rows.forEach((r)=>r.collectionRate=r.totalBill?r.paidBill/r.totalBill:0);
  const totalBill=rows.reduce((s,r)=>s+r.totalBill,0),paid=rows.reduce((s,r)=>s+r.paidBill,0);
  return { columns:[["month","Month","month"],["rateCode","Rate code","text"],["consumers","Consumers","number"],["kwh","kWh","decimal"],["totalBill","Total bill","currency"],["paidConsumers","Paid count","number"],["paidBill","Paid bill","currency"],["unpaidConsumers","Unpaid count","number"],["unpaidBill","Unpaid bill","currency"],["collectionRate","Collection rate","percent"]], metrics:[["Report months",available.length,"number"],["Total billed",totalBill,"currency"],["Paid amount",paid,"currency"],["Collection rate",totalBill?paid/totalBill:0,"percent"]], rows, reportMonths:available };
}

function areaBilling(database,_reportMonths,billMonth='') {
  const selectedMonthList=billMonth?`'${billMonth}'`:monthList;
  const statement=`SELECT billmonth, COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN'), SUM(cnt), SUM(kwh), SUM(bill), SUM(paid), SUM(unpaid) FROM (SELECT billmonth,Area,COUNT(entry) cnt,COALESCE(SUM(KilowattHour),0) kwh,COALESCE(SUM(TotalBill),0) bill,COALESCE(SUM(IF(flag_paid='Y',TotalBill,0)),0) paid,COALESCE(SUM(IF(flag_paid='N',TotalBill,0)),0) unpaid FROM billhistory WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth,Area UNION ALL SELECT billmonth,Area,COUNT(entry),COALESCE(SUM(KilowattHour),0),COALESCE(SUM(TotalBill),0),COALESCE(SUM(IF(flag_paid='Y',TotalBill,0)),0),COALESCE(SUM(IF(flag_paid='N',TotalBill,0)),0) FROM billhistory_bm WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth,Area) x GROUP BY billmonth,Area ORDER BY billmonth DESC,Area;`;
  const keys=["month","area","consumers","kwh","totalBill","paidBill","unpaidBill"], rows=parse(sql(database,statement),keys).map((r)=>num(r,keys.slice(2))); rows.forEach((r)=>r.collectionRate=r.totalBill?r.paidBill/r.totalBill:0);
  return { columns:[["month","Month","month"],["area","Area","text"],["consumers","Consumers","number"],["kwh","kWh","decimal"],["totalBill","Total bill","currency"],["paidBill","Paid bill","currency"],["unpaidBill","Unpaid bill","currency"],["collectionRate","Collection rate","percent"]], metrics:[["Rows",rows.length,"number"],["Consumers",rows.reduce((s,r)=>s+r.consumers,0),"number"],["kWh",rows.reduce((s,r)=>s+r.kwh,0),"decimal"],["Total billed",rows.reduce((s,r)=>s+r.totalBill,0),"currency"]], rows };
}

function consumerHistory(database,_reportMonths,_billMonth,connStatus='all') {
  const regularJoin=connStatus==='all'?'':` INNER JOIN master m ON m.Code=h.Code AND m.ConnStatus='${connStatus}'`,individualJoin=connStatus==='all'?'':` INNER JOIN master_bi mi ON mi.Code=h.Code AND mi.ConnStatus='${connStatus}'`;
  const statement=`SELECT billmonth,area,book,address,SUM(cnt),SUM(kwh),SUM(bill) FROM (SELECT h.billmonth,h.Area area,h.Book book,COALESCE(a.AreaName,'') address,COUNT(h.entry) cnt,COALESCE(SUM(h.KilowattHour),0) kwh,COALESCE(SUM(h.TotalBill),0) bill FROM billhistory h LEFT JOIN tblarea a ON a.AreaCode=h.Area AND a.AreaBook=h.Book${regularJoin} WHERE h.billmonth IN (${monthList}) AND COALESCE(h.ratecode,'')<>'B' GROUP BY h.billmonth,h.Area,h.Book,a.AreaName UNION ALL SELECT h.billmonth,h.Area,h.Book,COALESCE(a.AreaName,''),COUNT(h.entry),COALESCE(SUM(h.KilowattHour),0),COALESCE(SUM(h.TotalBill),0) FROM billhistory_bi h LEFT JOIN tblarea a ON a.AreaCode=h.Area AND a.AreaBook=h.Book${individualJoin} WHERE h.billmonth IN (${monthList}) AND COALESCE(h.ratecode,'')='B' GROUP BY h.billmonth,h.Area,h.Book,a.AreaName) x GROUP BY billmonth,area,book,address ORDER BY billmonth DESC,area,book,address;`;
  const rows=parse(sql(database,statement),["month","area","book","address","consumers","kwh","totalBill"]).map((r)=>num(r,["consumers","kwh","totalBill"]));
  return { columns:[["month","Month","month"],["area","Area","text"],["book","Book","text"],["address","Address","text"],["consumers","Consumers","number"],["kwh","kWh","decimal"],["totalBill","Total bill","currency"]], metrics:[["Address groups",rows.length,"number"],["Consumers",rows.reduce((s,r)=>s+r.consumers,0),"number"],["kWh",rows.reduce((s,r)=>s+r.kwh,0),"decimal"],["Total billed",rows.reduce((s,r)=>s+r.totalBill,0),"currency"]], rows };
}
async function combinedHistory(_database,_reportMonths,billMonth) {
  const selectedMonthList=billMonth?`'${billMonth}'`:monthList;
  const groups = await Promise.all(databases.map(async ({ database, label }) => {
    const statement = `SELECT source,billmonth,SUM(consumers),SUM(kwh),SUM(total_bill) FROM (SELECT 'billhistory' source,billmonth,COUNT(entry) consumers,COALESCE(SUM(KilowattHour),0) kwh,COALESCE(SUM(TotalBill),0) total_bill FROM billhistory WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth UNION ALL SELECT 'billhistory_bi',billmonth,COUNT(entry),COALESCE(SUM(KilowattHour),0),COALESCE(SUM(TotalBill),0) FROM billhistory_bi WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth) x GROUP BY source,billmonth ORDER BY billmonth DESC,source;`;
    const databaseRows = parse(await sqlAsync(database, statement), ["table", "month", "consumers", "kwh", "totalBill"]).map((row) => num(row, ["consumers", "kwh", "totalBill"]));
    return databaseRows.map((row) => ({ database: label, ...row }));
  }));
  const rows = groups.flat();
  return {
    columns: [["database","Database","text"],["table","Source table","text"],["month","Month","month"],["consumers","Consumers","number"],["kwh","kWh","decimal"],["totalBill","Total bill","currency"]],
    metrics: [["Databases",databases.length,"number"],["Consumer records",rows.reduce((sum,row)=>sum+row.consumers,0),"number"],["Total kWh",rows.reduce((sum,row)=>sum+row.kwh,0),"decimal"],["Total billed",rows.reduce((sum,row)=>sum+row.totalBill,0),"currency"]],
    rows,
  };
}
async function paymentInsights(_database,_reportMonths,billMonth) {
  const selectedMonthList=billMonth?`'${billMonth}'`:monthList;
  const groups = await Promise.all(databases.map(async ({ database, label }) => {
    const statement = `SELECT source,billmonth,COALESCE(NULLIF(TRIM(ratecode),''),'UNKNOWN'),date_paid,SUM(paid_count),SUM(payment_amount) FROM (SELECT 'billhistory' source,billmonth,ratecode,date_paid,COUNT(entry) paid_count,COALESCE(SUM(TotalBill),0) payment_amount FROM billhistory WHERE billmonth IN (${selectedMonthList}) AND flag_paid='Y' AND date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' GROUP BY billmonth,ratecode,date_paid UNION ALL SELECT 'billhistory_bi',billmonth,ratecode,date_paid,COUNT(entry),COALESCE(SUM(TotalBill),0) FROM billhistory_bi WHERE billmonth IN (${selectedMonthList}) AND flag_paid='Y' AND date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' GROUP BY billmonth,ratecode,date_paid) x GROUP BY source,billmonth,ratecode,date_paid ORDER BY billmonth,date_paid DESC,ratecode,source;`;
    const databaseRows = parse(await sqlAsync(database, statement), ["table", "billMonth", "rateCode", "paymentDate", "paidCount", "paymentAmount"]).map((row) => num(row, ["paidCount", "paymentAmount"]));
    return databaseRows.map((row) => ({ database: label, ...row }));
  }));
  const rows = groups.flat();
  return {
    columns: [["database","Database","text"],["table","Source table","text"],["billMonth","Bill month","month"],["paymentDate","Payment date","date"],["rateCode","Rate code","text"],["paidCount","Paid records","number"],["paymentAmount","Paid TotalBill","currency"]],
    metrics: [["Databases",databases.length,"number"],["Payment dates",new Set(rows.map((row)=>row.paymentDate)).size,"number"],["Paid records",rows.reduce((sum,row)=>sum+row.paidCount,0),"number"],["Paid TotalBill",rows.reduce((sum,row)=>sum+row.paymentAmount,0),"currency"]],
    rows,
  };
}
async function billingCycleDetail(_database,_reportMonths,billMonth) {
  const selectedMonthList=billMonth?`'${billMonth}'`:monthList;
  const groups = await Promise.all(databases.map(async ({ database, label }) => {
    const due = "DATE_ADD(STR_TO_DATE(CONCAT('20',RIGHT(billmonth,2),LEFT(billmonth,2),'24'),'%Y%m%d'),INTERVAL 10 DAY)";
    const tableQuery = (table) => `SELECT '${table}' source,billmonth,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') area,COALESCE(NULLIF(TRIM(Book),''),'UNKNOWN') book,COUNT(entry) total_count,COALESCE(SUM(TotalBill),0) total_amount,SUM(flag_paid='Y' AND date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND STR_TO_DATE(date_paid,'%Y-%m-%d')<=${due}) due_count,COALESCE(SUM(IF(flag_paid='Y' AND date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND STR_TO_DATE(date_paid,'%Y-%m-%d')<=${due},TotalBill,0)),0) due_amount,SUM(flag_paid='Y' AND date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND STR_TO_DATE(date_paid,'%Y-%m-%d')>${due}) late_count,COALESCE(SUM(IF(flag_paid='Y' AND date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND STR_TO_DATE(date_paid,'%Y-%m-%d')>${due},TotalBill,0)),0) late_amount FROM ${table} WHERE billmonth IN (${selectedMonthList}) GROUP BY billmonth,Area,Book`;
    const statement = `SELECT source,billmonth,area,book,SUM(total_count),SUM(total_amount),SUM(due_count),SUM(due_amount),SUM(late_count),SUM(late_amount) FROM (${tableQuery("billhistory")} UNION ALL ${tableQuery("billhistory_bi")}) x GROUP BY source,billmonth,area,book ORDER BY billmonth,area,book,source;`;
    const keys = ["table","billMonth","area","book","totalCount","totalAmount","dueCount","dueAmount","lateCount","lateAmount"];
    const rows = parse(await sqlAsync(database, statement), keys).map((row) => num(row, keys.slice(4)));
    return rows.map((row) => ({ database: label, ...row, unpaidCount: Math.max(0,row.totalCount-row.dueCount-row.lateCount), unpaidAmount: Math.max(0,row.totalAmount-row.dueAmount-row.lateAmount) }));
  }));
  const rows = groups.flat();
  return {
    columns: [["database","Database","text"],["table","Source table","text"],["billMonth","Bill month","month"],["area","Area","text"],["book","Book","text"],["dueCount","Paid by due","number"],["dueAmount","Paid by due amount","currency"],["lateCount","Paid after due","number"],["lateAmount","Paid after due amount","currency"],["unpaidCount","Unpaid candidates","number"],["unpaidAmount","Unpaid candidate amount","currency"]],
    metrics: [["Databases",databases.length,"number"],["Area/book rows",rows.length,"number"],["Bill records",rows.reduce((sum,row)=>sum+row.totalCount,0),"number"],["Total billed",rows.reduce((sum,row)=>sum+row.totalAmount,0),"currency"]],
    rows,
  };
}
async function billingSummary(database,_reportMonths,_billMonth,connStatus='all') {
  const selected=database==='all'?databases:databases.filter(item=>item.database===database);
  const numeric=['bills','kwh','amount','paidBills','paidKwh','paidAmount','unpaidBills','unpaidKwh','unpaidAmount'];
  const groups=await Promise.all(selected.map(async office=>{
    const parts=['billhistory','billhistory_bm'].map(table=>{const master=table==='billhistory'?'master':'master_bm',statusJoin=connStatus==='all'?'':` INNER JOIN ${master} m ON m.Code=bh.Code AND m.ConnStatus='${connStatus}'`;return `SELECT '${table}' AS source, bh.BillMonth, bh.Area, bh.Book, COALESCE(a.AreaName,'') AS address, bh.RateCode, COUNT(bh.entry), COALESCE(SUM(bh.KilowattHour),0), COALESCE(SUM(bh.TotalBill),0), SUM(IF(bh.flag_paid='Y',1,0)), COALESCE(SUM(IF(bh.flag_paid='Y',bh.KilowattHour,0)),0), COALESCE(SUM(IF(bh.flag_paid='Y',bh.TotalBill,0)),0), SUM(IF(bh.flag_paid='N',1,0)), COALESCE(SUM(IF(bh.flag_paid='N',bh.KilowattHour,0)),0), COALESCE(SUM(IF(bh.flag_paid='N',bh.TotalBill,0)),0) FROM ${table} bh LEFT JOIN tblarea a ON a.AreaCode=bh.Area AND a.AreaBook=bh.Book${statusJoin} WHERE bh.BillMonth IN (${monthList}) GROUP BY bh.BillMonth,bh.Area,bh.Book,a.AreaName,bh.RateCode`});
    return parse(await sqlAsync(office.database,parts.join(' UNION ALL ')),['source','month','area','book','address','rateCode',...numeric]).map(row=>({office:office.label,...num(row,numeric)}));
  }));
  const rows=groups.flat(),sum=key=>rows.reduce((total,row)=>total+row[key],0);
  const consumerRows=selected.flatMap(office=>consumerHistory(office.database,3,'',connStatus).rows.map(row=>({...row,office:office.label})));
  const sheets={consumerRows,areaNames};
return {columns:[['office','Office','text'],['source','Source','text'],['month','Bill month','month'],['area','Area','text'],['book','Book','text'],['address','Address','text'],['rateCode','Rate','text'],...numeric.map((key,index)=>[key,['Bills','kWh','Total billed','Paid bills','Paid kWh','Paid amount','Unpaid bills','Unpaid kWh','Unpaid amount'][index],index%3===0?'number':index%3===1?'decimal':'currency'])],metrics:[['Bills',sum('bills'),'number'],['Total billed',sum('amount'),'currency'],['Paid amount',sum('paidAmount'),'currency'],['Unpaid amount',sum('unpaidAmount'),'currency']],rows,...sheets};
}
const builders={"billing-summary":billingSummary,"area-address":areaAddress,"monthly-growth":monthlyGrowth,collection,"area-billing":areaBilling,"overall-sales":areaBilling,"consumer-history":consumerHistory,"combined-history":combinedHistory,"payment-insights":paymentInsights,"billing-cycle-detail":billingCycleDetail};
const reportCache = new Map();
const cacheTtlMs = Number(process.env.REPORT_CACHE_MS ?? 30 * 60 * 1000);
const monthCatalogTtlMs = Number(process.env.MONTH_CATALOG_CACHE_MS ?? 24 * 60 * 60 * 1000);
const cacheFile = (database, reportId) => path.join(cacheDir, `${database}_${reportId}.json`);

async function readCached(database, reportId) {
  const key = `${database}|${reportId}`;
  if (reportCache.has(key)) return reportCache.get(key);
  const sqliteCached=readPortableCache(`report:${database}:${reportId}`);
  if(sqliteCached){reportCache.set(key,sqliteCached);return sqliteCached}
  try {
    const cached = JSON.parse(await fs.readFile(cacheFile(database, reportId), "utf8"));
    reportCache.set(key, cached);
    return cached;
  } catch { return null; }
}

async function buildReport(database, report, reportMonths=3,billMonth='',connStatus='all') {
  const variant=(billMonth?`-${billMonth}`:report.id==='collection'?`-${reportMonths}`:'')+(connStatus!=='all'?`-status-${connStatus}`:'');
  const reportData = await builders[report.id](database,reportMonths,billMonth,connStatus);
  const payload = { generatedAt: new Date().toISOString(), database, label: database === "all" ? "ALL DATABASES" : databases.find((d) => d.database === database)?.label, report, ...reportData };
  reportCache.set(`${database}|${report.id}${variant}`, payload);
  await fs.writeFile(cacheFile(database, `${report.id}${variant}`), JSON.stringify(payload));
  writePortableCache(`report:${database}:${report.id}${variant}`,"standard-report",payload);
  return payload;
}

async function getReport(database, report, forceRefresh, reportMonths=3,billMonth='',connStatus='all') {
  const reportKey=(billMonth?`${report.id}-${billMonth}`:report.id==='collection'?`${report.id}-${reportMonths}`:report.id)+(connStatus!=='all'?`-status-${connStatus}`:'');
  const cached = await readCached(database, reportKey);
  const age = cached ? Date.now() - Date.parse(cached.generatedAt) : Infinity;
  if (cached && !forceRefresh && (report.id!=='billing-summary'||cached.consumerRows)) {
    if (age > cacheTtlMs) setImmediate(() => buildReport(database, report, reportMonths,billMonth,connStatus).catch(console.error));
    return { ...cached, cached: true, refreshing: age > cacheTtlMs };
  }
  return { ...await buildReport(database, report, reportMonths,billMonth,connStatus), cached: false, refreshing: false };
}

const monitoringCache = new Map();
const lifelineCache = new Map();
let monthCatalogMemory;
async function queryBillMonths(query, defaultMonths = []){
  const found=await Promise.all(databases.map(async({database})=>{const statement="SELECT BillMonth FROM billhistory WHERE BillMonth REGEXP '^[0-9][0-9][0-9][0-9]$' AND LEFT(BillMonth,2) BETWEEN '01' AND '12' GROUP BY BillMonth UNION SELECT BillMonth FROM billhistory_bm WHERE BillMonth REGEXP '^[0-9][0-9][0-9][0-9]$' AND LEFT(BillMonth,2) BETWEEN '01' AND '12' GROUP BY BillMonth UNION SELECT BillMonth FROM billhistory_bi WHERE BillMonth REGEXP '^[0-9][0-9][0-9][0-9]$' AND LEFT(BillMonth,2) BETWEEN '01' AND '12' GROUP BY BillMonth;";return(await query(database,statement)).split(/\r?\n/).filter(Boolean)}));
  const all=[...new Set([...defaultMonths,...found.flat()])].sort((a,b)=>Number(b.slice(2))-Number(a.slice(2))||Number(b.slice(0,2))-Number(a.slice(0,2))),payload={generatedAt:new Date().toISOString(),months:all};
  return payload;
}
async function buildMonthCatalog(){
  const payload=await queryBillMonths(sqlAsync,months);
  monthCatalogMemory=payload;writePortableCache("bill-months-v2","month-catalog",payload);return{...payload,cached:false,storage:"sqlite",offline:false};
}
async function getMonthCatalog(forceRefresh=false){
  if(forceRefresh)return buildMonthCatalog();
  const cached=monthCatalogMemory??readPortableCache("bill-months-v2");
  if(cached){monthCatalogMemory=cached;const stale=Date.now()-Date.parse(cached.generatedAt)>monthCatalogTtlMs;if(stale)setImmediate(()=>buildMonthCatalog().catch(console.error));return{...cached,cached:true,refreshing:stale,storage:"sqlite",offline:false}}
  try{return await buildMonthCatalog()}catch(error){console.error(error);return{generatedAt:new Date().toISOString(),months,warning:"Live month catalog unavailable; configured months shown.",cached:false,storage:"memory",offline:true}}
}
async function buildCollectionMonitoring(billMonth, dateFrom, dateTo) {
  const key = `daily-v5|${billMonth}|${dateFrom}|${dateTo}`;
  const groups = await Promise.all(databases.map(async ({ database, label }) => {
    const tableQuery = (table) => `SELECT '${table}' source,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') area,COUNT(entry) sales_count,COALESCE(SUM(KilowattHour),0) sales_kwh,COALESCE(SUM(TotalBill),0) sales_amount,SUM(flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}') collected_count,COALESCE(SUM(IF(flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}',KilowattHour,0)),0) collected_kwh,COALESCE(SUM(IF(flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}',TotalBill,0)),0) collected_amount FROM ${table} WHERE billmonth='${billMonth}' GROUP BY Area`;
    const statement = `SELECT source,area,SUM(sales_count),SUM(sales_kwh),SUM(sales_amount),SUM(collected_count),SUM(collected_kwh),SUM(collected_amount) FROM (${tableQuery("billhistory")} UNION ALL ${tableQuery("billhistory_bm")}) x GROUP BY source,area ORDER BY source,area;`;
    const keys=["table","area","salesCount","salesKwh","salesAmount","collectedCount","collectedKwh","collectedAmount"];
    const rows=parse(await sqlAsync(database,statement),keys).map((row)=>num(row,keys.slice(2)));
    const dailyTableQuery=(table)=>`SELECT DATE_FORMAT(STR_TO_DATE(date_paid,'%Y-%m-%d'),'%Y-%m-%d') payment_date,COUNT(entry) collected_count,COALESCE(SUM(KilowattHour),0) collected_kwh,COALESCE(SUM(TotalBill),0) collected_amount FROM ${table} WHERE billmonth='${billMonth}' AND flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' GROUP BY DATE_FORMAT(STR_TO_DATE(date_paid,'%Y-%m-%d'),'%Y-%m-%d')`;
    const dailyStatement=`SELECT payment_date,SUM(collected_count),SUM(collected_kwh),SUM(collected_amount) FROM (${dailyTableQuery("billhistory")} UNION ALL ${dailyTableQuery("billhistory_bm")}) d WHERE payment_date IS NOT NULL GROUP BY payment_date ORDER BY payment_date;`;
    const daily=parse(await sqlAsync(database,dailyStatement),["date","collectedCount","collectedKwh","collectedAmount"]).map((row)=>num(row,["collectedCount","collectedKwh","collectedAmount"]));
    const dailyAreaTableQuery=(table)=>`SELECT '${table}' source,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') area,DATE_FORMAT(STR_TO_DATE(date_paid,'%Y-%m-%d'),'%Y-%m-%d') payment_date,COUNT(entry) collected_count,COALESCE(SUM(KilowattHour),0) collected_kwh,COALESCE(SUM(TotalBill),0) collected_amount FROM ${table} WHERE billmonth='${billMonth}' AND flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' GROUP BY Area,DATE_FORMAT(STR_TO_DATE(date_paid,'%Y-%m-%d'),'%Y-%m-%d')`;
    const dailyAreaStatement=`SELECT source,area,payment_date,SUM(collected_count),SUM(collected_kwh),SUM(collected_amount) FROM (${dailyAreaTableQuery("billhistory")} UNION ALL ${dailyAreaTableQuery("billhistory_bm")}) d WHERE payment_date IS NOT NULL GROUP BY source,area,payment_date ORDER BY source,area,payment_date;`;
    const dailyRows=parse(await sqlAsync(database,dailyAreaStatement),["table","area","date","collectedCount","collectedKwh","collectedAmount"]).map(row=>({database:label,officeDatabase:database,areaName:areaNames[row.area]??row.area,...num(row,["collectedCount","collectedKwh","collectedAmount"])}));
    const rateTableQuery=(table)=>`SELECT '${table}' source,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') area,COALESCE(NULLIF(TRIM(RateCode),''),'UNKNOWN') rate_code,COUNT(entry) sales_count,COALESCE(SUM(KilowattHour),0) sales_kwh,COALESCE(SUM(TotalBill),0) sales_amount,SUM(flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}') collected_count,COALESCE(SUM(IF(flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}',KilowattHour,0)),0) collected_kwh,COALESCE(SUM(IF(flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}',TotalBill,0)),0) collected_amount FROM ${table} WHERE BillMonth='${billMonth}' GROUP BY Area,RateCode`;
    const rateStatement=`SELECT source,area,rate_code,SUM(sales_count),SUM(sales_kwh),SUM(sales_amount),SUM(collected_count),SUM(collected_kwh),SUM(collected_amount) FROM (${rateTableQuery("billhistory")} UNION ALL ${rateTableQuery("billhistory_bm")}) r GROUP BY source,area,rate_code ORDER BY source,area,rate_code;`;
    const rateRows=parse(await sqlAsync(database,rateStatement),['table','area','rateCode','salesCount','salesKwh','salesAmount','collectedCount','collectedKwh','collectedAmount']).map(row=>({database:label,officeDatabase:database,areaName:areaNames[row.area]??row.area,...num(row,['salesCount','salesKwh','salesAmount','collectedCount','collectedKwh','collectedAmount'])}));
    return {rows:rows.map((row)=>({database:label,officeDatabase:database,areaName:areaNames[row.area]??row.area,...row,collectionRate:row.salesAmount?row.collectedAmount/row.salesAmount:0})),daily,dailyRows,rateRows};
  }));
  const rows=groups.flatMap((group)=>group.rows),dailyRows=groups.flatMap(group=>group.dailyRows),rateRows=groups.flatMap(group=>group.rateRows),payments=groups.flatMap((group)=>group.daily),daily=[];for(let cursor=new Date(`${dateFrom}T00:00:00Z`),end=new Date(`${dateTo}T00:00:00Z`);cursor<=end;cursor.setUTCDate(cursor.getUTCDate()+1)){const date=cursor.toISOString().slice(0,10),points=payments.filter((point)=>point.date===date);daily.push({date,collectedCount:points.reduce((total,point)=>total+point.collectedCount,0),collectedKwh:points.reduce((total,point)=>total+point.collectedKwh,0),collectedAmount:points.reduce((total,point)=>total+point.collectedAmount,0)});}const sum=(field)=>rows.reduce((total,row)=>total+row[field],0),payload={generatedAt:new Date().toISOString(),billMonth,dateFrom,dateTo,rows,daily,dailyRows,rateRows,totals:{salesCount:sum("salesCount"),salesKwh:sum("salesKwh"),salesAmount:sum("salesAmount"),collectedCount:sum("collectedCount"),collectedKwh:sum("collectedKwh"),collectedAmount:sum("collectedAmount"),collectionRate:sum("salesAmount")?sum("collectedAmount")/sum("salesAmount"):0}};
  monitoringCache.set(key,{cachedAt:Date.now(),payload});writePortableCache(`monitoring:${key}`,"collection-monitoring",payload);return{...payload,cached:false,storage:"sqlite",offline:false};
}
async function collectionMonitoring(billMonth,dateFrom,dateTo,dateToOverride,forceRefresh=false){
  dateTo=dateToOverride??dateTo;
  if(forceRefresh)return buildCollectionMonitoring(billMonth,dateFrom,dateTo);
  const key=`daily-v5|${billMonth}|${dateFrom}|${dateTo}`,memory=monitoringCache.get(key),cached=memory?.payload??readPortableCache(`monitoring:${key}`);
  if(cached){const age=Date.now()-Date.parse(cached.generatedAt),stale=age>cacheTtlMs;monitoringCache.set(key,{cachedAt:Date.parse(cached.generatedAt),payload:cached});if(stale)setImmediate(()=>buildCollectionMonitoring(billMonth,dateFrom,dateTo).catch((error)=>console.error("Live monitoring refresh failed; SQLite snapshot retained:",error)));return{...cached,cached:true,refreshing:stale,storage:"sqlite",snapshot:true}}
  return buildCollectionMonitoring(billMonth,dateFrom,dateTo);
}
async function collectionMonitoringArea(database,billMonth,table,area,dateFrom,dateTo){
  const label=databases.find(item=>item.database===database)?.label??database,bookSales=`SELECT Book,COUNT(entry),COALESCE(SUM(KilowattHour),0),COALESCE(SUM(TotalBill),0) FROM ${table} WHERE BillMonth='${billMonth}' AND Area='${area}' GROUP BY Book ORDER BY CAST(Book AS UNSIGNED),Book`,bookDaily=`SELECT Book,DATE_FORMAT(STR_TO_DATE(date_paid,'%Y-%m-%d'),'%Y-%m-%d'),COUNT(entry),COALESCE(SUM(KilowattHour),0),COALESCE(SUM(TotalBill),0) FROM ${table} WHERE BillMonth='${billMonth}' AND Area='${area}' AND flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' GROUP BY Book,DATE_FORMAT(STR_TO_DATE(date_paid,'%Y-%m-%d'),'%Y-%m-%d') ORDER BY CAST(Book AS UNSIGNED),Book,2`,[salesOutput,dailyOutput]=await Promise.all([sqlAsync(database,bookSales),sqlAsync(database,bookDaily)]),sales=parse(salesOutput,['book','salesCount','salesKwh','salesAmount']).map(row=>num(row,['salesCount','salesKwh','salesAmount'])),daily=parse(dailyOutput,['book','date','collectedCount','collectedKwh','collectedAmount']).map(row=>num(row,['collectedCount','collectedKwh','collectedAmount']));
  return{database:label,billMonth,table,area,areaName:areaNames[area]??area,dateFrom,dateTo,sales,daily};
}
async function otherChargesCollectionReport(databaseFilter,billMonth){
  const selected=databaseFilter==='all'?databases:databases.filter(item=>item.database===databaseFilter),fields=Array.from({length:10},(_,index)=>`OCAmount${index+1}`),otherCharges=fields.map(field=>`COALESCE(\`${field}\`,0)`).join('+');
  const rawRows=(await Promise.all(selected.flatMap(office=>[['Regular','billhistory'],['BAPA','billhistory_bm']].map(async([billType,table])=>{
    const statement=`SELECT COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') area,COALESCE(NULLIF(TRIM(Book),''),'UNKNOWN') book,COALESCE(NULLIF(TRIM(RateCode),''),'UNKNOWN') rateCode,SUM(ABS(${otherCharges})>0.005) bills,SUM(ABS(${otherCharges})>0.005 AND UPPER(COALESCE(flag_paid,'N'))='Y') paidBills,SUM(ABS(${otherCharges})>0.005 AND UPPER(COALESCE(flag_paid,'N'))<>'Y') unpaidBills,COALESCE(SUM(${otherCharges}),0) billed,COALESCE(SUM(IF(UPPER(COALESCE(flag_paid,'N'))='Y',${otherCharges},0)),0) collected,COALESCE(SUM(IF(UPPER(COALESCE(flag_paid,'N'))<>'Y',${otherCharges},0)),0) uncollected FROM ${table} WHERE BillMonth='${billMonth}' GROUP BY Area,Book,RateCode ORDER BY Area,Book,RateCode`;
    return parse(await sqlAsync(office.database,statement),['area','book','rateCode','bills','paidBills','unpaidBills','billed','collected','uncollected']).map(row=>({...num(row,['bills','paidBills','unpaidBills','billed','collected','uncollected']),database:office.database,office:office.label,billType,area:row.area||'UNKNOWN',book:row.book||'UNKNOWN',rateCode:row.rateCode||'UNKNOWN'}));
  })))).flat();
  const aggregate=(keys)=>{const groups=new Map();for(const row of rawRows){const key=keys.map(field=>row[field]).join('|'),item=groups.get(key)??Object.fromEntries(keys.map(field=>[field,row[field]]));item.office=row.office;for(const field of ['bills','paidBills','unpaidBills','billed','collected','uncollected'])item[field]=(item[field]||0)+(Number(row[field])||0);groups.set(key,item)}return[...groups.values()]};
  const rows=aggregate(['database','office','billType','rateCode']),areaRows=aggregate(['database','office','area']),areaBookRows=aggregate(['database','office','area','book']);
  const total=field=>rawRows.reduce((sum,row)=>sum+Number(row[field]||0),0),billed=total('billed'),collected=total('collected');
  return{generatedAt:new Date().toISOString(),filters:{database:databaseFilter,billMonth},rows,areaRows,areaBookRows,totals:{bills:total('bills'),paidBills:total('paidBills'),unpaidBills:total('unpaidBills'),billed,collected,uncollected:total('uncollected'),collectionRate:billed?collected/billed:0}};
}

const componentCache=new Map();
async function buildItdataRexCollection(dateFrom,dateTo,databaseFilter,groupFilter){
  const selectedDatabases=databaseFilter==='all'?databases:databases.filter(({database})=>database===databaseFilter),tables=groupFilter==='regular'?['billhistory']:groupFilter==='bapa'?['billhistory_bm']:['billhistory','billhistory_bm'];
  const groups=await Promise.all(selectedDatabases.map(async({database,label})=>{
    const queries=tables.map(table=>{const rateCodes=table==='billhistory'?"'R','C','S','P','I','H','V'":"'B','L'";return`SELECT '${table}' source,date_paid,COALESCE(NULLIF(TRIM(RateCode),''),'UNKNOWN') rate_code,COUNT(entry) bills,COALESCE(SUM(KilowattHour),0) kwh,COALESCE(SUM(REX),0) rex FROM ${table} WHERE flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' AND RateCode IN (${rateCodes}) GROUP BY date_paid,RateCode`});
    const rows=parse(await sqlAsync(database,queries.join(' UNION ALL ')+' ORDER BY date_paid,source,rate_code'),['source','date','rateCode','bills','kwh','rex']).map(row=>({...row,database:label,officeDatabase:database,group:row.source==='billhistory_bm'?'BAPA':'Regular',bills:Number(row.bills),kwh:Number(row.kwh),rex:Number(row.rex)}));
    return{database,label,rows};
  }));
  const rows=groups.flatMap(group=>group.rows),sum=field=>rows.reduce((total,row)=>total+row[field],0);
  return{generatedAt:new Date().toISOString(),dateFrom,dateTo,database:databaseFilter,group:groupFilter,offices:databases.map(({database,label})=>({database,office:label})),rows,totals:{bills:sum('bills'),kwh:sum('kwh'),rex:sum('rex')}};
}
const componentFields={
  generation:["GenSysCharge","PowerActRateRed"],
  transmission:["TCTransSystemCharge","TCDemandCharge","AncillaryServiceCharge","AncillaryServiceDemandCharge"],
  systemLoss:["SystemLossCharge","SysLossRefund"],
  distribution:["DCDistributionCharge","DCDemandCharge"],
  supply:["SCRetCustCharge","SCSupplySysCharge"],
  metering:["MCRetailCustCharge","MCSystemCharge"],
  generationOther:["HostCommCharge","ForexCharge","FPCA"],
  otherCharges:["MCC_Substation","MCC","LifelineCollect","LifelineDiscSubs","senior_citizen_subsidy","senior_citizen_disc","ICCrossSubsidyCharge","RealPropertyTax","LoanCondo","LoanCondoRetail","TransformerRental","OCAmount1","OCTotal1","OCAmount2","OCTotal2","OCAmount3","OCTotal3","OCAmount4","OCTotal4","OCAmount5","OCTotal5","OCAmount6","OCTotal6","OCAmount7","OCTotal7","OCAmount8","OCTotal8","OCAmount9","OCTotal9","OCAmount10","OCTotal10"],
  governmentVat:["EVAT","EVAT_GenCharge","EVAT_SystemLoss","EVAT_Trans_Charge","EVAT_Dist_Charge","EVAT_OtherVat"],
  passThroughTaxes:["RealPropertyTax"],
  universal:["UCNPCStrandedDebts","UCNPCStrandedContCost","UCDUStrandedContCost","UCME","UCEqTaxesAndRoyalties","UCEC","UCCrossSubRemoval","UCME_Redci"],
  fitAll:["FitAll"],
  recRate:["REX"],
  geaAll:["GEA_ALL"],
  adjustments:["RPPD","ICCS","TrueUp","UCME_Redci","GenRefund","TransRefund","SeniorRefund"],
};
const unbundledComponentFields=[...new Set(Object.values(componentFields).flat())];
const componentSum=(fields)=>`COALESCE(SUM(${fields.map((field)=>`COALESCE(${field},0)`).join("+")}),0)`;
const operationFields=["ICCrossSubsidyCharge","LifelineDiscSubs","senior_citizen_disc","senior_citizen_subsidy","LifelineCollect","RPPD","ICCS","TrueUp","RealPropertyTax","LoanCondo","LoanCondoRetail","TransformerRental","OCAmount1","OCTotal1","OCAmount2","OCTotal2","OCAmount3","OCTotal3"];
const universalAllocationFields=[...new Set([...componentFields.universal,"FitAll","UCME_Redci"])];
async function buildCollectionComponents(dateFrom,dateTo,databaseFilter,groupFilter){
  const selectedDatabases=databaseFilter==="all"?databases:databases.filter(({database})=>database===databaseFilter),tables=groupFilter==="regular"?["billhistory"]:groupFilter==="bapa"?["billhistory_bm"]:["billhistory","billhistory_bm"];
  const groups=await Promise.all(selectedDatabases.map(async({database,label})=>{
    const tableQuery=(table)=>{const rates=table==="billhistory"?"'R','C','S','P','I','H','V'":"'B','L'",expressions=[...Object.values(componentFields).map((fields)=>componentSum(fields)),componentSum(["PowerActRateRed"]),componentSum(["EVAT_GenCharge"]),componentSum(["EVAT_SystemLoss"]),componentSum(["EVAT_Trans_Charge"]),componentSum(["EVAT_Dist_Charge"]),componentSum(["EVAT_OtherVat"]),componentSum(["MCC"]),componentSum(["MCC_Substation"]),componentSum(operationFields),componentSum(universalAllocationFields),...unbundledComponentFields.map((field)=>componentSum([field]))];return`SELECT '${table}' source,date_paid,COALESCE(NULLIF(TRIM(RateCode),''),'UNKNOWN') rate_code,COUNT(entry) bills,COALESCE(SUM(KilowattHour),0) kwh,COALESCE(SUM(TotalBill),0) total_bill,${expressions.map((expression,index)=>`${expression} c${index+1}`).join(",")} FROM ${table} WHERE flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' AND RateCode IN (${rates}) GROUP BY date_paid,RateCode`};
    const aliased=tables.map(tableQuery).join(" UNION ALL ");
    const expressionCount=Object.keys(componentFields).length+10+unbundledComponentFields.length,finalStatement=`SELECT source,date_paid,rate_code,SUM(bills),SUM(kwh),SUM(total_bill),${Array.from({length:expressionCount},(_,index)=>`SUM(c${index+1})`).join(",")} FROM (${aliased}) x GROUP BY source,date_paid,rate_code ORDER BY date_paid,source,rate_code;`;
    const keys=["table","date","rateCode","bills","kwh","totalBill",...Object.keys(componentFields),"powerAct","evatGeneration","evatSystemLoss","evatTransmission","evatDistribution","evatOther","rfsc","capex","operationBase","universalAllocation",...unbundledComponentFields];
    return parse(await sqlAsync(database,finalStatement),keys).map((row)=>{num(row,keys.slice(3));const systemLossWithVat=row.SystemLossCharge+row.evatSystemLoss,generationAllocation=row.generation-row.GEA_ALL-row.REX+row.evatGeneration+systemLossWithVat*.7,transmissionAllocation=row.transmission-row.AncillaryServiceCharge-row.AncillaryServiceDemandCharge+row.evatTransmission+systemLossWithVat*.3,dsmAllocation=row.distribution+row.supply+row.metering,operationAllocation=row.operationBase+row.evatDistribution+row.evatOther,totalAllocation=generationAllocation+transmissionAllocation+dsmAllocation+operationAllocation+row.rfsc+row.capex+row.universalAllocation,componentDetails=Object.fromEntries(unbundledComponentFields.map((field)=>[field,row[field]]));return{database:label,...row,componentDetails,group:row.table==="billhistory_bm"?"BAPA":"Regular",allocations:{generation:generationAllocation,transmission:transmissionAllocation,dsm:dsmAllocation,operation:operationAllocation,rfsc:row.rfsc,capex:row.capex,universal:row.universalAllocation,total:totalAllocation,balance:row.totalBill-totalAllocation}}});
  }));
  const rows=groups.flat(),sumField=(field)=>rows.reduce((total,row)=>total+row[field],0),sumAllocation=(field)=>rows.reduce((total,row)=>total+row.allocations[field],0),payload={generatedAt:new Date().toISOString(),dateFrom,dateTo,database:databaseFilter,group:groupFilter,rows,totals:{bills:sumField("bills"),kwh:sumField("kwh"),totalBill:sumField("totalBill"),components:Object.fromEntries(Object.keys(componentFields).map((field)=>[field,sumField(field)])),allocations:Object.fromEntries(["generation","transmission","dsm","operation","rfsc","capex","universal","total","balance"].map((field)=>[field,sumAllocation(field)]))}};
  const key=`v8|${dateFrom}|${dateTo}|${databaseFilter}|${groupFilter}`;componentCache.set(key,{payload});writePortableCache(`components:${key}`,"collection-components",payload);return{...payload,cached:false,storage:"sqlite"};
}
async function collectionComponents(dateFrom,dateTo,databaseFilter,groupFilter,forceRefresh=false){
  if(forceRefresh)return buildCollectionComponents(dateFrom,dateTo,databaseFilter,groupFilter);
  const key=`v8|${dateFrom}|${dateTo}|${databaseFilter}|${groupFilter}`,cached=componentCache.get(key)?.payload??readPortableCache(`components:${key}`);if(cached){const stale=Date.now()-Date.parse(cached.generatedAt)>cacheTtlMs;if(stale)setImmediate(()=>buildCollectionComponents(dateFrom,dateTo,databaseFilter,groupFilter).catch(console.error));return{...cached,cached:true,refreshing:stale,storage:"sqlite"}}return buildCollectionComponents(dateFrom,dateTo,databaseFilter,groupFilter);
}

const collectorCache=new Map();
const lifelineCollectionCache=new Map();
const nonPowerBillCache=new Map();
const agingCache=new Map();
const lossCache=new Map();
const cashFlowCache=new Map();
function bankName(username,fullName){
  const text=`${username} ${fullName}`.toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
  if(/\becpay\b/.test(text))return"ECPAY";
  if(/\bdbp\b/.test(text))return text.includes("gcash")?"DBP - GCASH":"DBP";
  if(/\bland ?bank\b|^lb\b/.test(text))return"LAND BANK";
  if(/\bbdo\b/.test(text))return"BDO";
  if(/\bmetro ?bank\b/.test(text))return"METROBANK";
  if(/\bpnb\b/.test(text))return"PNB";
  if(/\baub\b|asia united bank/.test(text))return"AUB";
  if(/\bpbb\b/.test(text))return"PBB";
  if(/\bfcb\b|first consolidated bank/.test(text))return"FIRST CONSOLIDATED BANK";
  return null;
}
async function buildCollectorReport(dateFrom,dateTo){
  const overrides=new Map(portableDb.prepare('SELECT database_name databaseName,collector_code collectorCode,classification FROM collector_channel_override').all().map(row=>[`${row.databaseName}|${row.collectorCode}`,row.classification]));
  const groups=await Promise.all(databases.map(async({database,label})=>{
    const tableQuery=(table)=>`SELECT collector_code,COUNT(entry) bills,COALESCE(SUM(KilowattHour),0) kwh,COALESCE(SUM(TotalBill),0) amount FROM ${table} WHERE flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' GROUP BY collector_code`;
    const statement=`SELECT x.collector_code,COALESCE(u.username,''),COALESCE(u.fullname,''),SUM(x.bills),SUM(x.kwh),SUM(x.amount) FROM (${tableQuery("billhistory")} UNION ALL ${tableQuery("billhistory_bm")}) x LEFT JOIN tblusers u ON u.userid=x.collector_code GROUP BY x.collector_code,u.username,u.fullname ORDER BY SUM(x.amount) DESC;`;
    const monthTableQuery=(table)=>`SELECT BillMonth,COUNT(entry) bills,COALESCE(SUM(TotalBill),0) amount FROM ${table} WHERE flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' AND COALESCE(BillMonth,'')<>'' GROUP BY BillMonth`;
    const monthStatement=`SELECT BillMonth,SUM(bills),SUM(amount) FROM (${monthTableQuery("billhistory")} UNION ALL ${monthTableQuery("billhistory_bm")}) m GROUP BY BillMonth;`;
    const [collectorOutput,monthOutput]=await Promise.all([sqlAsync(database,statement),sqlAsync(database,monthStatement)]);
    const collectorRows=parse(collectorOutput,["collectorCode","username","collectorName","bills","kwh","amount"]).map(row=>{num(row,["bills","kwh","amount"]);const classification=overrides.get(`${label}|${row.collectorCode}`)??'auto',automaticBank=bankName(row.username,row.collectorName),bank=classification==='bank'?(automaticBank||row.collectorName||row.username||`Collector ${row.collectorCode}`):classification==='collector'?null:automaticBank;return{database:label,...row,collectorName:row.collectorName||row.username||`Collector ${row.collectorCode}`,channel:bank?"Bank":"Collector",bankName:bank,channelOverride:classification}});
    const billMonths=parse(monthOutput,["billMonth","bills","amount"]).map(row=>{num(row,["bills","amount"]);return{database:label,...row}});
    return{rows:collectorRows,billMonths};
  }));
  const rows=groups.flatMap(group=>group.rows),monthMap=new Map();for(const group of groups)for(const row of group.billMonths){const key=String(row.billMonth).trim(),month=monthMap.get(key)??{billMonth:key,bills:0,amount:0};month.bills+=row.bills;month.amount+=row.amount;monthMap.set(key,month)}const billMonths=[...monthMap.values()].sort((a,b)=>{const key=value=>{const match=String(value).match(/^(\d{2})(\d{2})$/);return match?Number(`20${match[2]}${match[1]}`):Number.MAX_SAFE_INTEGER};return key(a.billMonth)-key(b.billMonth)||String(a.billMonth).localeCompare(String(b.billMonth))});
  const totalAmount=rows.reduce((sum,row)=>sum+row.amount,0),bankAmount=rows.filter(row=>row.bankName).reduce((sum,row)=>sum+row.amount,0),banks=new Map();
  for(const row of rows.filter(row=>row.bankName)){const current=banks.get(row.bankName)??{bankName:row.bankName,bills:0,kwh:0,amount:0,offices:new Set()};current.bills+=row.bills;current.kwh+=row.kwh;current.amount+=row.amount;current.offices.add(row.database);banks.set(row.bankName,current)}
  const bankRows=[...banks.values()].map(row=>({...row,offices:[...row.offices],percentOfTotal:totalAmount?row.amount/totalAmount:0,percentOfBanks:bankAmount?row.amount/bankAmount:0})).sort((a,b)=>b.amount-a.amount),payload={generatedAt:new Date().toISOString(),dateFrom,dateTo,rows:rows.map(row=>({...row,percentOfTotal:totalAmount?row.amount/totalAmount:0})),billMonths,banks:bankRows,totals:{bills:rows.reduce((sum,row)=>sum+row.bills,0),kwh:rows.reduce((sum,row)=>sum+row.kwh,0),amount:totalAmount,bankBills:bankRows.reduce((sum,row)=>sum+row.bills,0),bankAmount,bankPercent:totalAmount?bankAmount/totalAmount:0,collectors:new Set(rows.map(row=>`${row.database}|${row.collectorCode}`)).size,banks:bankRows.length}};
  const key=`${dateFrom}|${dateTo}`;collectorCache.set(key,payload);writePortableCache(`collector-v2:${key}`,"collector-report",payload);return{...payload,cached:false,storage:"sqlite"};
}
async function collectorReport(dateFrom,dateTo,forceRefresh=false){
  const key=`${dateFrom}|${dateTo}`;if(forceRefresh)return buildCollectorReport(dateFrom,dateTo);const cached=collectorCache.get(key)??readPortableCache(`collector-v2:${key}`);if(cached){collectorCache.set(key,cached);const stale=Date.now()-Date.parse(cached.generatedAt)>cacheTtlMs;if(stale)setImmediate(()=>buildCollectorReport(dateFrom,dateTo).catch(console.error));return{...cached,cached:true,refreshing:stale,storage:"sqlite"}}return buildCollectorReport(dateFrom,dateTo);
}

async function buildLifelineCollectionReport(dateFrom,dateTo){
  const groups=await Promise.all(databases.map(async({database,label})=>{
    const statement=`SELECT b.Area,COUNT(b.Code),COALESCE(SUM(b.KilowattHour),0),COALESCE(SUM(b.LifelineDiscSubs),0) FROM billhistory b INNER JOIN master m ON m.Code=b.Code AND COALESCE(m.flagLifeline,0)<>1 WHERE b.date_paid BETWEEN '${dateFrom}' AND '${dateTo}' AND b.LifelineDiscSubs>0 GROUP BY b.Area ORDER BY b.Area`;
    return parse(await sqlAsync(database,statement),['area','count','kilowattHour','amount']).map(row=>({sourceDb:database,office:label,areaName:areaNames[row.area]??row.area,...num(row,['count','kilowattHour','amount'])}));
  }));
  const areaMap=new Map();
  for(const row of groups.flat()){const item=areaMap.get(row.area)??{area:row.area,areaName:row.areaName,count:0,kilowattHour:0,amount:0};item.count+=row.count;item.kilowattHour+=row.kilowattHour;item.amount+=row.amount;areaMap.set(row.area,item)}
  const rows=[...areaMap.values()].sort((a,b)=>a.area.localeCompare(b.area)),payload={generatedAt:new Date().toISOString(),dateFrom,dateTo,rows,totals:{count:rows.reduce((sum,row)=>sum+row.count,0),kilowattHour:rows.reduce((sum,row)=>sum+row.kilowattHour,0),amount:rows.reduce((sum,row)=>sum+row.amount,0),areas:rows.length}};
  const key=`v2|${dateFrom}|${dateTo}`;lifelineCollectionCache.set(key,payload);writePortableCache(`lifeline-collection:${key}`,'lifeline-collection',payload);return{...payload,cached:false,storage:'sqlite'};
}
async function lifelineCollectionReport(dateFrom,dateTo,forceRefresh=false){
  const key=`v2|${dateFrom}|${dateTo}`;
  if(!forceRefresh){const cached=lifelineCollectionCache.get(key)??readPortableCache(`lifeline-collection:${key}`);if(cached){lifelineCollectionCache.set(key,cached);const stale=Date.now()-Date.parse(cached.generatedAt)>cacheTtlMs;if(stale)setImmediate(()=>buildLifelineCollectionReport(dateFrom,dateTo).catch(console.error));return{...cached,cached:true,refreshing:stale,storage:'sqlite'}}}
  return buildLifelineCollectionReport(dateFrom,dateTo);
}

const nonPowerBillFields=[
  ['Membership Fee','MembeshipFee','MembeshipFeeDate','MembeshipFeeOR'],['Security Deposit','SDeposit','SDepositDate','SDepositOR'],['Service Fee','ServiceFee','ServiceFeeDate','ServiceFeeOR'],['Inspection Fee','InspectionFee','InspectionFeeDate','InspectionFeeOR'],['Meter','Meter','MeterDate','MeterOR'],['Coop Share','CoopShare','CoopShareDate','CoopShareOR'],['Ground Rod','GroundRod','GroundRodDate','GroundRodOR'],['Service Drop Wire','SDWire','SDWireDate','SDWireOR'],['SEDMA','Sedma','SedmaDate','SedmaOR'],['Meter Box','MeterBox','MeterBoxDate','MeterBoxOR'],['Meter Base','MeterBase','MeterBaseDate','MeterBaseOR'],['Sealing Lead','SealingLed','SealingLedDate','SealingLedOR'],['Transformer','Transformer','TransformerDate','TransformerOR'],['Advance Rental','AdvanceRental','AdvanceRentalDate','AdvanceRentalOR'],['Installation Fee','InstallationFee','InstallationFeeDate','InstallationFeeOR'],['Cut-out Arrester','CutOutArrester','CutOutArresterDate','CutOutArresterOR'],['Other 1','Price1','Other1Date','Other1OR','Other1'],['Other 2','Price2','Other2Date','Other2OR','Other2'],['Other 3','Price3','Other3Date','Other3OR','Other3'],['Other 4','Price4','Other4Date','Other4OR','Other4'],['Other 5','Price5','Other5Date','Other5OR','Other5'],['Reconnection Fee','ReconFee','ReconFeeDate','ReconFeeOR']
];
const membershipAccountingMap={
  'Membership Fee':{code:'310-301-00-000',account:'Membership Fee'},
  'Security Deposit':{code:'217-201-10-000',account:'Security Deposit'},
  'Service Fee':{code:'430-405-00-100',account:'Service and labor income'},
  'Inspection Fee':{code:'430-405-00-100',account:'Service and labor income'},
  'Meter':{code:'430-405-00-200',account:'Materials and equipment income'},
  'Ground Rod':{code:'430-405-00-200',account:'Materials and equipment income'},
  'Service Drop Wire':{code:'430-405-00-200',account:'Materials and equipment income'},
  'SEDMA':{code:'430-405-00-200',account:'Materials and equipment income'},
  'Meter Box':{code:'430-405-00-200',account:'Materials and equipment income'},
  'Meter Base':{code:'430-405-00-200',account:'Materials and equipment income'},
  'Sealing Lead':{code:'430-405-00-200',account:'Materials and equipment income'}
};
async function buildNonPowerBillReport(dateFrom,dateTo){
  const parts=nonPowerBillFields.map(([label,amountField,dateField,orField,nameField])=>{const amount=`CAST(NULLIF(REPLACE(TRIM(CAST(p.${amountField} AS CHAR)),',',''),'') AS DECIMAL(14,2))`,item=nameField?`COALESCE(NULLIF(TRIM(p.${nameField}),''),'${label}')`:`'${label}'`;return`SELECT p.ApplyID,p.accountnumber,${item} item_name,'${label}' category,DATE(p.${dateField}) payment_date,COALESCE(p.${orField},'') or_number,${amount} amount,COALESCE(p.userid,'') userid FROM mempayments p WHERE DATE(p.${dateField}) BETWEEN '${dateFrom}' AND '${dateTo}' AND COALESCE(${amount},0)<>0`});
  const statement=`SELECT ApplyID,accountnumber,item_name,category,payment_date,or_number,amount,userid FROM (${parts.join(' UNION ALL ')}) x ORDER BY payment_date,ApplyID,category`;
  const rows=parse(await membershipSqlAsync(membershipDatabase.database,statement),['applyId','accountNumber','itemName','category','paymentDate','orNumber','amount','userId']).map(row=>{num(row,['applyId','amount']);const mapping=membershipAccountingMap[row.category];return{...row,accountingCode:mapping?.code??'',accountingAccount:mapping?.account??'',mappingStatus:mapping?'Mapped':'Unmapped'}});
  const byCategory=[...rows.reduce((map,row)=>{const item=map.get(row.category)??{category:row.category,transactions:0,amount:0};item.transactions++;item.amount+=row.amount;map.set(row.category,item);return map},new Map()).values()].sort((a,b)=>b.amount-a.amount);
  const byDate=[...rows.reduce((map,row)=>{const item=map.get(row.paymentDate)??{date:row.paymentDate,transactions:0,amount:0};item.transactions++;item.amount+=row.amount;map.set(row.paymentDate,item);return map},new Map()).values()].sort((a,b)=>a.date.localeCompare(b.date));
  const byAccountingCode=[...rows.reduce((map,row)=>{const key=row.accountingCode||'Unmapped',item=map.get(key)??{accountingCode:key,accountingAccount:row.accountingAccount||'No mapping in membership (1).xlsx',status:row.mappingStatus,transactions:0,amount:0};item.transactions++;item.amount+=row.amount;map.set(key,item);return map},new Map()).values()].sort((a,b)=>a.status.localeCompare(b.status)||b.amount-a.amount);
  const mappedRows=rows.filter(row=>row.mappingStatus==='Mapped'),unmappedRows=rows.filter(row=>row.mappingStatus==='Unmapped');
  const payload={generatedAt:new Date().toISOString(),database:membershipDatabase.database,label:membershipDatabase.label,dateFrom,dateTo,rows,byCategory,byDate,byAccountingCode,totals:{transactions:rows.length,applications:new Set(rows.map(row=>row.applyId)).size,accounts:new Set(rows.map(row=>row.accountNumber).filter(Boolean)).size,orNumbers:new Set(rows.map(row=>row.orNumber).filter(Boolean)).size,amount:rows.reduce((sum,row)=>sum+row.amount,0),mappedTransactions:mappedRows.length,mappedAmount:mappedRows.reduce((sum,row)=>sum+row.amount,0),unmappedTransactions:unmappedRows.length,unmappedAmount:unmappedRows.reduce((sum,row)=>sum+row.amount,0)}};
  const key=`v3|${membershipHost}|${membershipDatabase.database}|${dateFrom}|${dateTo}`;nonPowerBillCache.set(key,payload);writePortableCache(`non-power-bill:${key}`,'non-power-bill-collection',payload);return{...payload,cached:false,storage:'sqlite'};
}
async function nonPowerBillReport(dateFrom,dateTo,forceRefresh=false){
  const key=`v3|${membershipHost}|${membershipDatabase.database}|${dateFrom}|${dateTo}`;
  if(!forceRefresh){const cached=nonPowerBillCache.get(key)??readPortableCache(`non-power-bill:${key}`);if(cached){nonPowerBillCache.set(key,cached);const stale=Date.now()-Date.parse(cached.generatedAt)>cacheTtlMs;if(stale)setImmediate(()=>buildNonPowerBillReport(dateFrom,dateTo).catch(console.error));return{...cached,cached:true,refreshing:stale,storage:'sqlite'}}}
  return buildNonPowerBillReport(dateFrom,dateTo);
}

const membershipPostingPreviews=new Map();
function membershipPostingKey(row){return `${row.applyId}|${row.category}`}
function membershipPostingRows(where,maxRows=201){
  const parts=nonPowerBillFields.map(([category,amountField,dateField,orField,nameField])=>{
    const amount=`CAST(NULLIF(REPLACE(TRIM(CAST(p.\`${amountField}\` AS CHAR)),',',''),'') AS DECIMAL(14,2))`;
    const item=nameField?`COALESCE(NULLIF(TRIM(p.\`${nameField}\`),''),'${category}')`:`'${category}'`;
    return `SELECT p.ApplyID apply_id,COALESCE(p.accountnumber,'') account_number,'${category}' category,${item} item_name,${amount} amount,COALESCE(CAST(p.\`${dateField}\` AS CHAR),'') payment_date,COALESCE(p.\`${orField}\`,'') or_number FROM mempayments p WHERE ${where} AND COALESCE(${amount},0)>0`;
  });
  return `SELECT x.apply_id,x.account_number,CONCAT_WS(' ',NULLIF(TRIM(m.FirstName),''),NULLIF(TRIM(m.LastName),'')) member_name,x.category,x.item_name,x.amount,x.payment_date,x.or_number FROM (${parts.join(' UNION ALL ')}) x LEFT JOIN membershipdetais m ON m.ApplyID=x.apply_id ORDER BY x.apply_id,x.category LIMIT ${maxRows}`;
}
async function membershipPostingSearch(search){
  const value=String(search??'').trim();
  if(value.length<2||value.length>80)throw new Error('Enter at least two characters of an application ID or account number.');
  const exact=/^\d{1,10}$/.test(value)?`p.ApplyID=${Number(value)} OR `:'';
  const where=`(${exact}p.accountnumber LIKE '%${escapeSql(value)}%')`;
  const raw=parse(await membershipSqlAsync(membershipDatabase.database,membershipPostingRows(where)),['applyId','accountNumber','memberName','category','itemName','amount','paymentDate','orNumber']);
  return{database:membershipDatabase.database,rows:raw.slice(0,200).map(row=>({...row,applyId:Number(row.applyId),amount:Number(row.amount)})),truncated:raw.length>200};
}
async function membershipPostingSelected(selected){
  if(!Array.isArray(selected)||selected.length<1||selected.length>50)throw new Error('Select 1 to 50 Membership payment items.');
  const categories=new Set(nonPowerBillFields.map(field=>field[0])),keys=new Set();
  for(const row of selected){if(!Number.isSafeInteger(row.applyId)||row.applyId<1||!categories.has(row.category))throw new Error('Choose valid Membership payment items.');const key=membershipPostingKey(row);if(keys.has(key))throw new Error('Remove duplicate payment items.');keys.add(key)}
  const ids=[...new Set(selected.map(row=>row.applyId))],where=`p.ApplyID IN (${ids.join(',')})`;
  const raw=parse(await membershipSqlAsync(membershipDatabase.database,membershipPostingRows(where,ids.length*nonPowerBillFields.length+1)),['applyId','accountNumber','memberName','category','itemName','amount','paymentDate','orNumber']);
  const live=new Map(raw.map(row=>{row.applyId=Number(row.applyId);row.amount=Number(row.amount);return[membershipPostingKey(row),row]}));
  return selected.map(item=>{const row=live.get(membershipPostingKey(item));if(!row)throw new Error(`Payment item ${item.applyId} · ${item.category} is no longer available.`);return row});
}
async function membershipPostingBillingUser(database,userId){
  const office=databases.find(item=>item.database===database),id=String(userId??'').trim();
  if(!office||!/^[A-Za-z0-9_.-]{1,64}$/.test(id))throw new Error('Select a billing office and posting user.');
  const rows=parse(await sqlAsync(database,`SELECT CAST(userid AS CHAR),COALESCE(username,''),COALESCE(fullname,'') FROM tblusers WHERE CAST(userid AS CHAR)='${escapeSql(id)}' LIMIT 2`),['userid','username','fullname']);
  if(rows.length!==1)throw new Error('The selected posting user is no longer available in the billing office. Reload the user list.');
  return{database,office:office.label,...rows[0]};
}
async function previewMembershipPosting(input){
  const datePaid=String(input.datePaid??''),orNumber=String(input.orNumber??'').trim();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(datePaid)||!Number.isFinite(Date.parse(datePaid))||new Date(datePaid).toISOString().slice(0,10)!==datePaid)throw new Error('Enter a valid posting date.');
  if(!/^[A-Za-z0-9._\/-]{1,50}$/.test(orNumber))throw new Error('Enter an OR of up to 50 letters, numbers, dots, dashes, slashes, or underscores.');
  const billingUser=await membershipPostingBillingUser(input.billingDatabase,input.userId),rows=await membershipPostingSelected(input.selected);
  if(rows.some(row=>row.paymentDate.slice(0,10)===datePaid&&row.orNumber===orNumber))throw new Error('One or more selected items already have this date and OR. Remove them before posting.');
  const token=randomUUID(),expiresAt=new Date(Date.now()+5*60*1000).toISOString();
  for(const [key,value] of membershipPostingPreviews)if(Date.parse(value.expiresAt)<Date.now())membershipPostingPreviews.delete(key);
  membershipPostingPreviews.set(token,{rows,datePaid,orNumber,billingUser,expiresAt,database:membershipDatabase.database,host:membershipHost});
  return{token,expiresAt,datePaid,orNumber,billingUser,rows,totalAmount:rows.reduce((sum,row)=>sum+row.amount,0),database:membershipDatabase.database};
}
async function executeMembershipPosting(token){
  const preview=membershipPostingPreviews.get(token);membershipPostingPreviews.delete(token);
  if(!preview||Date.now()>=Date.parse(preview.expiresAt))throw new Error('Preview expired. Review the selected payments again.');
  if(preview.database!==membershipDatabase.database||preview.host!==membershipHost)throw new Error('Membership connection changed. Preview again.');
  await membershipPostingBillingUser(preview.billingUser.database,preview.billingUser.userid);
  const live=await membershipPostingSelected(preview.rows.map(({applyId,category})=>({applyId,category})));
  for(let i=0;i<live.length;i++)if(['accountNumber','amount','paymentDate','orNumber'].some(key=>live[i][key]!==preview.rows[i][key]))throw new Error('A selected payment changed. Refresh the list and preview again.');
  const updates=preview.rows.map(row=>{
    const field=nonPowerBillFields.find(item=>item[0]===row.category),[,amountField,dateField,orField]=field;
    const amount=`CAST(NULLIF(REPLACE(TRIM(CAST(\`${amountField}\` AS CHAR)),',',''),'') AS DECIMAL(14,2))`;
    return `UPDATE mempayments SET \`${dateField}\`='${preview.datePaid}',\`${orField}\`='${escapeSql(preview.orNumber)}' WHERE ApplyID=${row.applyId} AND COALESCE(accountnumber,'')='${escapeSql(row.accountNumber)}' AND ${amount}=${row.amount.toFixed(2)} AND COALESCE(CAST(\`${dateField}\` AS CHAR),'')='${escapeSql(row.paymentDate)}' AND COALESCE(\`${orField}\`,'')='${escapeSql(row.orNumber)}'`;
  });
  const results=[];
  for(let i=0;i<updates.length;i++){
    const row=preview.rows[i];
    try{
      const output=await membershipSqlAsync(membershipDatabase.database,`${updates[i]}; SELECT ROW_COUNT();`),changed=Number(output.split(/\r?\n/).at(-1));
      results.push({...row,status:changed===1?'posted':'skipped',message:changed===1?'Date and OR updated.':'The item no longer matched the preview.'});
    }catch(error){results.push({...row,status:'failed',message:String(error.message||error).slice(0,300)})}
  }
  const posted=results.filter(row=>row.status==='posted'),batchId=`MEM-${Date.now()}-${randomUUID().slice(0,8)}`,postedAt=new Date().toISOString(),totalAmount=posted.reduce((sum,row)=>sum+row.amount,0);
  let auditSaved=true;
  try{portableDb.prepare('INSERT INTO membership_post_batch(batch_id,posted_at,database_name,payment_date,or_number,item_count,amount,details) VALUES(?,?,?,?,?,?,?,?)').run(batchId,postedAt,membershipDatabase.database,preview.datePaid,preview.orNumber,preview.rows.length,totalAmount,JSON.stringify({billingUser:preview.billingUser,results}))}catch(error){auditSaved=false;console.error('Unable to save Membership posting audit:',error)}
  if(posted.length){nonPowerBillCache.clear();portableDb.prepare("DELETE FROM cache_entry WHERE category='non-power-bill-collection'").run()}
  return{ok:posted.length===results.length,batchId,postedAt,itemCount:preview.rows.length,postedCount:posted.length,skippedCount:results.filter(row=>row.status==='skipped').length,failedCount:results.filter(row=>row.status==='failed').length,totalAmount,datePaid:preview.datePaid,orNumber:preview.orNumber,billingUser:preview.billingUser,auditSaved,results};
}
function membershipPostingHistory(){
  const batches=portableDb.prepare('SELECT batch_id,posted_at,database_name,payment_date,or_number,item_count,amount,details FROM membership_post_batch ORDER BY posted_at DESC LIMIT 30').all();
  return{batches:batches.map(batch=>{let details;try{details=JSON.parse(batch.details)}catch{details=[]}const results=Array.isArray(details)?details:details.results??[];return{batchId:batch.batch_id,postedAt:batch.posted_at,database:batch.database_name,datePaid:batch.payment_date,orNumber:batch.or_number,itemCount:batch.item_count,totalAmount:batch.amount,billingUser:Array.isArray(details)?null:details.billingUser??null,postedCount:results.filter(row=>row.status==='posted').length,skippedCount:results.filter(row=>row.status==='skipped').length,failedCount:results.filter(row=>row.status==='failed').length}})};
}

const bapaAgingRates={bapa:'B','bapa-streetlight':'S','bapa-public-building':'P'};
function agingCacheKey(database,referenceMonth,area,rateCode,bracketType,reportType){
  const key=`${database}|${referenceMonth}|${area}|${rateCode}|${bracketType}`;
  return reportType==='consumer'?`regular-only|${key}`:`${reportType}|${key}`;
}
async function buildAgingReport(database,referenceMonth,area,rateCode,bracketType,reportType){
  const databaseInfo=databases.find((item)=>item.database===database);
  const referenceYear=2000+Number(referenceMonth.slice(2)),referenceMonthIndex=Number(referenceMonth.slice(0,2))-1;
  const cutoffDate=new Date(Date.UTC(referenceYear,referenceMonthIndex+1,0)),cutoffString=cutoffDate.toISOString().slice(0,10);
  const eligibleMonths=[];
  for(let year=2000;year<=referenceYear;year++)for(let month=0;month<12;month++){
    if(year===referenceYear&&month>referenceMonthIndex)break;
    eligibleMonths.push({code:`${String(month+1).padStart(2,'0')}${String(year).slice(-2)}`,ageMonths:(referenceYear-year)*12+referenceMonthIndex-month});
  }
  const monthSql=(predicate)=>eligibleMonths.filter(predicate).map(({code})=>`'${code}'`).join(',')||"''";
  const filters=[`BillMonth IN (${monthSql(()=>true)})`,`(COALESCE(flag_paid,'N')<>'Y' OR (date_paid REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND date_paid>'${cutoffString}'))`];
  if(area!=='all')filters.push(`Area='${area}'`);
  if(rateCode!=='all')filters.push(`RateCode='${rateCode}'`);
  const bucketDefinitions=bracketType==='old'?[['current','Current',({ageMonths})=>ageMonths===0],['days1to30','1–30 days',({ageMonths})=>ageMonths===1],['days31to60','31–60 days',({ageMonths})=>ageMonths===2],['days61to90','61–90 days',({ageMonths})=>ageMonths===3],['days91to120','91–120 days',({ageMonths})=>ageMonths===4],['over120','Over 120 days',({ageMonths})=>ageMonths>4]]:[['current90','Current–90',({ageMonths})=>ageMonths<=2],['days91to180','91–180 days',({ageMonths})=>ageMonths>=3&&ageMonths<=5],['days181to240','181–240 days',({ageMonths})=>ageMonths>=6&&ageMonths<=7],['days241to360','241–360 days',({ageMonths})=>ageMonths>=8&&ageMonths<=11],['overYear','Over 1 year',({ageMonths})=>ageMonths>=12]];
  const bucketSelect=bucketDefinitions.map(([, ,predicate],index)=>`COALESCE(SUM(IF(BillMonth IN (${monthSql(predicate)}),TotalBill,0)),0) bucket_${index}`).join(',');
  const tableQuery=(table)=>`SELECT AccountNumber,COALESCE(NULLIF(TRIM(Name),''),'UNNAMED') consumer_name,COALESCE(NULLIF(TRIM(RateCode),''),'UNKNOWN') rate_code,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') area,COALESCE(NULLIF(TRIM(Book),''),'UNKNOWN') book,COUNT(entry) bills,${bucketSelect} FROM ${table} WHERE ${filters.join(' AND ')} GROUP BY AccountNumber,Name,RateCode,Area,Book`;
  const bucketSums=bucketDefinitions.map((_,index)=>`SUM(bucket_${index})`).join(',');
  const isBapa=reportType!=='consumer';
  const source=tableQuery(isBapa?'billhistory_bm':'billhistory');
  const statement=`SELECT AccountNumber,consumer_name,rate_code,area,book,SUM(bills),${bucketSums} FROM (${source}) x GROUP BY AccountNumber,consumer_name,rate_code,area,book ORDER BY area,book,consumer_name,AccountNumber`;
  const bucketKeys=bucketDefinitions.map(([key])=>key),keys=['accountNumber','name','rateCode','area','book','bills',...bucketKeys];
  const selected=database==='all'?databases:[databaseInfo];
  const groups=await Promise.all(selected.map(async office=>{
    const rows=parse(await sqlAsync(office.database,statement),keys).map(row=>{
      num(row,keys.slice(5));
      return {...row,office:office.label,total:bucketKeys.reduce((sum,key)=>sum+row[key],0)};
    }).filter(row=>Math.abs(row.total)>.004);
    const accountsByRoute=new Map();
    if(reportType==='bapa'&&rows.length){
      const areaFilter=area==='all'?'':` WHERE Area='${area}'`;
      const counts=await sqlAsync(office.database,`SELECT Area,Book,COUNT(DISTINCT Code) FROM master_bi${areaFilter} GROUP BY Area,Book`);
      for(const row of parse(counts,['area','book','consumers']))accountsByRoute.set(JSON.stringify([row.area.trim(),row.book.trim()]),Number(row.consumers));
    }
    return {rows,accountsByRoute};
  }));
  const rows=groups.flatMap(group=>group.rows);
  const moneyFields=[...bucketKeys,'total'];
  const emptyTotals=()=>({accounts:0,bills:0,consumers:0,...Object.fromEntries(moneyFields.map(key=>[key,0]))});
  const byAreaMap=new Map(),totals=emptyTotals();
  for(const {rows:officeRows,accountsByRoute} of groups){
    const countedRoutes=new Set();
    for(const row of officeRows){
      const item=byAreaMap.get(row.area)??{area:row.area,areaName:areaNames[row.area]??'Unknown area',...emptyTotals()};
      const route=JSON.stringify([row.area,row.book]);
      const consumers=countedRoutes.has(route)?0:accountsByRoute.get(route)??0;
      countedRoutes.add(route);
      for(const summary of [item,totals]){
        summary.accounts++;
        summary.bills+=row.bills;
        summary.consumers+=consumers;
        for(const key of moneyFields)summary[key]+=row[key];
      }
      byAreaMap.set(row.area,item);
    }
  }
  const byArea=[...byAreaMap.values()].sort(isBapa?(a,b)=>a.area.localeCompare(b.area):(a,b)=>b.total-a.total);
  const payload={generatedAt:new Date().toISOString(),database,label:databaseInfo?.label??'All offices',referenceMonth,referenceDate:isBapa?cutoffString:`20${referenceMonth.slice(2)}-${referenceMonth.slice(0,2)}-01`,area,rateCode,bracketType,reportType,bucketDefinitions:bucketDefinitions.map(([key,label])=>[key,label]),rows,byArea,totals};
  const key=agingCacheKey(database,referenceMonth,area,rateCode,bracketType,reportType);
  agingCache.set(key,payload);writePortableCache(`aging:${key}`,'aging-report',payload);
  return {...payload,cached:false,storage:'sqlite'};
}
async function agingReport(database,referenceMonth,area,rateCode,bracketType,reportType,forceRefresh=false){
  const key=agingCacheKey(database,referenceMonth,area,rateCode,bracketType,reportType);
  if(!forceRefresh){const cached=agingCache.get(key)??readPortableCache(`aging:${key}`);if(cached){agingCache.set(key,cached);return{...cached,cached:true,storage:'sqlite'}}}
  return buildAgingReport(database,referenceMonth,area,rateCode,bracketType,reportType);
}

async function specialAccountNumberReport(){
  const officeResults=await Promise.all(databases.map(async office=>{
    const statement=`SELECT source,Code,AccountNumber,Name,Address,Area,Book,ConnStatus FROM (SELECT 'Regular' source,Code,AccountNumber,Name,Address,Area,Book,ConnStatus FROM master UNION ALL SELECT 'BAPA mother meter' source,Code,AccountNumber,Name,Address,Area,Book,ConnStatus FROM master_bm UNION ALL SELECT 'BAPA individual' source,Code,AccountNumber,Name,Address,Area,Book,ConnStatus FROM master_bi) accounts WHERE CAST(AccountNumber AS CHAR) REGEXP '-' AND CAST(AccountNumber AS CHAR) REGEXP '[A-Za-z]' ORDER BY source,Area,Book,AccountNumber`;
    const rows=parse(await sqlAsync(office.database,statement),['source','code','accountNumber','name','address','area','book','status']).map(row=>({...row,database:office.database,office:office.label}));
    return{...office,rows};
  }));
  const rows=officeResults.flatMap(item=>item.rows);
  return{generatedAt:new Date().toISOString(),rows,offices:officeResults.map(item=>({database:item.database,office:item.label,accounts:item.rows.length})),totals:{accounts:rows.length,offices:new Set(rows.map(row=>row.database)).size,active:rows.filter(row=>String(row.status).toUpperCase()==='A').length,disconnected:rows.filter(row=>String(row.status).toUpperCase()==='D').length}};
}
async function billsInquiry(databaseFilter,search,searchField='account'){
  const fields={account:'AccountNumber',name:'Name',serial:'Serial'},column=fields[searchField];
  if(!column)throw new Error('Choose account number, name, or meter serial search.');
  if(search.length<3||search.length>80||/[\x00-\x1f\x7f]/.test(search))throw new Error('Enter at least 3 characters for this search.');
  if(searchField==='account'&&/[\s,]/.test(search))throw new Error('Account numbers cannot contain spaces or commas. Choose Consumer name to search by name.');
  const selected=databaseFilter==='all'?databases:databases.filter(item=>item.database===databaseFilter);if(!selected.length)throw new Error('Choose a valid billing office.');
  const term=escapeSql(search).replaceAll('%','\\%').replaceAll('_','\\_');
  const nameTokens=search.normalize('NFD').replace(/[\u0300-\u036f]/g,'').match(/[A-Za-z0-9]+/g)||[];
  if(searchField==='name'&&!nameTokens.length)throw new Error('Enter letters or numbers to search by name.');
  const predicate=searchField==='name'
    ? `h.Name LIKE '${escapeSql(nameTokens[0])}%'${nameTokens.slice(1).map(token=>` AND h.Name LIKE '%${escapeSql(token)}%'`).join('')}`
    : `h.${column} LIKE '${term}%'`;
  const rows=(await Promise.all(selected.map(async office=>{
    const sources=[['Regular','master'],['BAPA mother meter','master_bm'],['BAPA individual','master_bi']],parts=[];
    for(const [label,master] of sources)parts.push(`SELECT '${label}' source,m.AccountNumber,m.Name,m.Serial,m.Address,m.Area,m.Book,m.RateCode,m.ConnStatus,m.Code FROM ${master} m WHERE ${searchField==='name'?`m.Name LIKE '${escapeSql(nameTokens[0])}%'${nameTokens.slice(1).map(token=>` AND m.Name LIKE '%${escapeSql(token)}%'`).join('')}`:`m.${column} LIKE '${term}%'`}`);
    const statement=`SELECT source,AccountNumber,Name,Serial,Address,Area,Book,RateCode,ConnStatus,Code FROM (${parts.join(' UNION ALL ')}) accounts ORDER BY source,Area,Book,AccountNumber LIMIT 501`;
    return parse(await billsInquirySqlAsync(office.database,statement),['source','accountNumber','name','serial','address','area','book','rateCode','masterConnStatus','code']).map(row=>({...row,masterAccountNumber:row.accountNumber,masterName:row.name,masterSerial:row.serial,masterAddress:row.address,masterArea:row.area,masterBook:row.book,database:office.database,office:office.label}));
  }))).flat();
  return{generatedAt:new Date().toISOString(),database:databaseFilter,search,searchField,rows:rows.slice(0,500),truncated:rows.length>500};
}
async function billsInquiryLedger(databaseName,accountNumber,sourceFilter='all'){
  const office=databases.find(item=>item.database===databaseName);
  if(!office)throw new Error('Choose one valid billing office.');
  if(!accountNumber||accountNumber.length>80||/[\x00-\x1f\x7f]/.test(accountNumber))throw new Error('Invalid account number.');
  const allSources=[['Regular','billhistory','master'],['BAPA mother meter','billhistory_bm','master_bm'],['BAPA individual','billhistory_bi','master_bi']],sources=allSources.filter(([label])=>sourceFilter==='all'||label===sourceFilter),parts=[];
  if(!sources.length)throw new Error('Choose a valid account source.');
  for(const [label,history,master] of sources)parts.push(`SELECT '${label}' source,h.Entry,h.Code,h.BillMonth,h.AccountNumber,h.Name,h.Serial,h.Address,h.Area,h.Book,h.RateCode,h.KilowattHour,h.TotalBill,h.flag_paid,h.date_paid,COALESCE(h.ORCollection,'') orCollection,m.AccountNumber masterAccountNumber,m.Name masterName,m.Serial masterSerial,m.Address masterAddress,m.Area masterArea,m.Book masterBook,m.ConnStatus masterConnStatus FROM ${history} h LEFT JOIN ${master} m ON m.Code=h.Code WHERE h.AccountNumber='${escapeSql(accountNumber)}'`);
  const statement=`SELECT source,Entry,Code,BillMonth,AccountNumber,Name,Serial,Address,Area,Book,RateCode,KilowattHour,TotalBill,flag_paid,DATE_FORMAT(date_paid,'%Y-%m-%d'),orCollection,masterAccountNumber,masterName,masterSerial,masterAddress,masterArea,masterBook,masterConnStatus FROM (${parts.join(' UNION ALL ')}) bills ORDER BY CAST(CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) AS UNSIGNED) DESC,source`;
  const rows=parse(await billsInquirySqlAsync(office.database,statement),['source','entry','code','billMonth','accountNumber','name','serial','address','area','book','rateCode','kwh','totalBill','flagPaid','datePaid','orCollection','masterAccountNumber','masterName','masterSerial','masterAddress','masterArea','masterBook','masterConnStatus']).map(row=>({...row,database:office.database,office:office.label}));
  return{generatedAt:new Date().toISOString(),rows};
}
async function billsInquiryLogs(databaseName,accountNumber){
  const office=databases.find(item=>item.database===databaseName);
  if(!office)throw new Error('Choose one valid billing office.');
  if(!accountNumber||accountNumber.length>80||/[\x00-\x1f\x7f]/.test(accountNumber))throw new Error('Invalid account number.');
  const term=escapeSql(accountNumber);
  const statement=`SELECT log_id,DATE_FORMAT(log_date,'%Y-%m-%d'),TIME_FORMAT(log_time,'%H:%i:%s'),COALESCE(username,''),COALESCE(module,''),COALESCE(action,''),COALESCE(particulars,''),COALESCE(property,''),COALESCE(description,'') FROM billhistory_logs WHERE LOCATE('${term}',COALESCE(particulars,''))>0 OR LOCATE('${term}',COALESCE(property,''))>0 OR LOCATE('${term}',COALESCE(description,''))>0 ORDER BY log_date DESC,log_time DESC,log_id DESC LIMIT 500`;
  const rows=parse(await billsInquirySqlAsync(office.database,statement),['logId','logDate','logTime','username','module','action','particulars','property','description']);
  return{generatedAt:new Date().toISOString(),database:office.database,rows};
}
async function billsInquiryLogsSearch(databaseFilter,search){
  const term=String(search??'').trim();
  if(term.length<3||term.length>100||/[\x00-\x1f\x7f]/.test(term))throw new Error('Enter at least 3 characters to search the bill history logs.');
  const selected=databaseFilter==='all'?databases:databases.filter(item=>item.database===databaseFilter);
  if(!selected.length)throw new Error('Choose a valid billing office.');
  const literal=escapeSql(term);
  const statement=`SELECT log_id,DATE_FORMAT(log_date,'%Y-%m-%d'),TIME_FORMAT(log_time,'%H:%i:%s'),COALESCE(username,''),COALESCE(module,''),COALESCE(action,''),COALESCE(particulars,''),COALESCE(property,''),COALESCE(description,'') FROM billhistory_logs WHERE LOCATE('${literal}',COALESCE(username,''))>0 OR LOCATE('${literal}',COALESCE(module,''))>0 OR LOCATE('${literal}',COALESCE(action,''))>0 OR LOCATE('${literal}',COALESCE(particulars,''))>0 OR LOCATE('${literal}',COALESCE(property,''))>0 OR LOCATE('${literal}',COALESCE(description,''))>0 ORDER BY log_date DESC,log_time DESC,log_id DESC LIMIT 501`;
  const groups=await Promise.all(selected.map(async office=>{
    const rows=parse(await billsInquirySqlAsync(office.database,statement),['logId','logDate','logTime','username','module','action','particulars','property','description']).map(row=>({...row,database:office.database,office:office.label}));
    return rows;
  }));
  const rows=groups.flat().sort((a,b)=>`${b.logDate} ${b.logTime}`.localeCompare(`${a.logDate} ${a.logTime}`)||Number(b.logId)-Number(a.logId));
  return{generatedAt:new Date().toISOString(),database:databaseFilter,search:term,rows:rows.slice(0,500),truncated:rows.length>500};
}
async function billsInquiryInvoice(databaseName,source,entry,code){
  const office=databases.find(item=>item.database===databaseName),sources={Regular:['billhistory','master','tblschedrdng'],'BAPA mother meter':['billhistory_bm','master_bm','tblschedrdng_bm'],'BAPA individual':['billhistory_bi','master_bi','tblschedrdng_bm']},selected=sources[source];
  if(!office||!selected||!/^[0-9]+$/.test(entry)||!/^[0-9]+$/.test(code))throw new Error('Invalid bill invoice selection.');
  const [history,master,schedule]=selected,invoiceRateSuffixes={GenSysCharge:['GenSysCharge'],PowerActRateRed:['PowerActRateRed'],TCDemandCharge:['TCDemandCharge'],TCTransSystemCharge:['TCTransSystemCharge'],AncillaryServiceCharge:['AncillaryServiceCharge'],AncillaryServiceDemandCharge:['AncillaryServiceDemandCharge'],SystemLossCharge:['SystemLossCharge'],SysLossRefund:['SysLossRefund'],DCDemandCharge:['DCDemandCharge'],DCDistributionCharge:['DCDistributionCharge'],SCSupplySysCharge:['SCSupplySysCharge'],SCRetCustCharge:['SCRetCustCharge'],MCSystemCharge:['MCSystemCharge'],MCRetailCustCharge:['MCRetailCustCharge'],MCC:['MCC'],MCC_Substation:['MCC_Substation'],LifelineDiscSubs:['LifelineDiscSubs'],LifelineCollect:['LifelineCollect'],senior_citizen_disc:[],senior_citizen_subsidy:['Senior_Subsidy'],RPPD:['RPPD'],ICCS:['ICCS'],TrueUp:['Trueup'],RealPropertyTax:['RealPropertyTax'],GenRefund:['GenRefund'],TransRefund:['TransRefund'],SeniorRefund:['SeniorRefund'],UCNPCStrandedDebts:['UCNPCStrandedDebts'],UCNPCStrandedContCost:['UCNPCStrandedContCost'],UCDUStrandedContCost:['UCDUStrandedContCost'],UCME:['UCME'],UCME_Redci:['UCME_Redci'],UCEqTaxesAndRoyalties:['UCEqTaxesAndRoyalties'],UCEC:['UCEC'],UCCrossSubRemoval:['UCCrossSubRemoval'],FitAll:['FitAll'],GEA_ALL:['GEA_ALL'],REX:['REX'],EVAT_GenCharge:['GenCharge'],EVAT_Trans_Charge:['Trans_Charge'],EVAT_SystemLoss:['SystemLoss'],EVAT_Dist_Charge:['Dist_Charge'],EVAT_OtherVat:['OtherVat']},rateCase=(field,suffixes)=>suffixes.length?`CASE h.RateCode ${Object.entries(ercPrefixes).map(([rateCode,prefix])=>`WHEN '${rateCode}' THEN ${field==='LifelineDiscSubs'&&rateCode==='B'?`COALESCE(NULLIF(erc.B_${suffixes[0]},0),erc.Res_${suffixes[0]})`:suffixes.map(suffix=>`COALESCE(erc.${prefix}_${suffix},0)`).join('+')}`).join(' ')} ELSE 0 END`:'0.05',rateSelect=Object.entries(invoiceRateSuffixes).map(([field,suffixes],index)=>`${rateCase(field,suffixes)} rf${index+1}`).join(','),componentSelect=salesFields.map((field,index)=>`COALESCE(h.\`${field}\`,0) cf${index+1}`).join(','),statement=`SELECT h.Entry,h.Code,h.BillMonth,h.AccountNumber,h.Name,h.Serial,h.Address,h.Area,h.Book,h.RateCode,h.KilowattHour,h.TotalBill,h.flag_paid,h.date_paid,COALESCE(h.ORCollection,'') orCollection,h.PreviousReadingDate,h.PresentReadingDate,h.PreviousReadingKWH,h.PresentReadingKWH,h.Multiplier,h.Demand,(SELECT DATE_FORMAT(MAX(s.DueDate),'%Y-%m-%d') FROM ${schedule} s WHERE s.BillMonth=h.BillMonth AND s.Grid=h.Grid AND s.Area=h.Area AND s.Book=h.Book) dueDate,m.AccountNumber masterAccountNumber,m.Name masterName,m.Serial masterSerial,m.Address masterAddress,m.Area masterArea,m.Book masterBook,m.ConnStatus masterConnStatus,COALESCE(m.TIN,'') masterTin,COALESCE(m.flagLifeline,0) masterFlagLifeline,(SELECT inv.invoicenum FROM invoice_history inv WHERE inv.BillMonth=h.BillMonth AND inv.Code=h.Code LIMIT 1) invoiceNumber,${componentSelect},${rateSelect} FROM ${history} h LEFT JOIN ${master} m ON m.Code=h.Code LEFT JOIN tblERC erc ON erc.BillMonth=h.BillMonth AND erc.Grid=h.Grid WHERE h.Entry=${entry} AND h.Code=${code} LIMIT 1`,fields=[...salesFields,...Object.keys(invoiceRateSuffixes).map(field=>`rate_${field}`)],keys=['entry','code','billMonth','accountNumber','name','serial','address','area','book','rateCode','kwh','totalBill','flagPaid','datePaid','orCollection','previousReadingDate','presentReadingDate','previousReadingKwh','presentReadingKwh','multiplier','demand','dueDate','masterAccountNumber','masterName','masterSerial','masterAddress','masterArea','masterBook','masterConnStatus','masterTin','masterFlagLifeline','invoiceNumber',...fields],rows=parse(await billsInquirySqlAsync(office.database,statement),keys);
  if(!rows.length)throw new Error('Bill record was not found.');
  return{row:{...rows[0],database:office.database,office:office.label}};
}
async function buildLossReport(databaseFilter,billMonth){
  const selectedDatabases=databaseFilter==='all'?databases:databases.filter(({database})=>database===databaseFilter);
  const rows=(await Promise.all(selectedDatabases.map(async({database,label})=>{
    const statement=`SELECT bm.area,bm.book,bm.mother_accounts,bm.mother_names,bm.mother_count,bm.mother_kwh,COALESCE(bi.individual_count,0),COALESCE(bi.individual_kwh,0) FROM (SELECT Area area,Book book,GROUP_CONCAT(AccountNumber ORDER BY AccountNumber SEPARATOR ', ') mother_accounts,GROUP_CONCAT(Name ORDER BY AccountNumber SEPARATOR ' / ') mother_names,COUNT(entry) mother_count,COALESCE(SUM(COALESCE(KilowattHour,0)+COALESCE(BapaSL,0)+COALESCE(BapaPB,0)+COALESCE(BapaCM,0)),0) mother_kwh FROM billhistory_bm WHERE BillMonth='${billMonth}' AND RateCode='B' GROUP BY Area,Book) bm LEFT JOIN (SELECT Area area,Book book,COUNT(entry) individual_count,COALESCE(SUM(KilowattHour),0) individual_kwh FROM billhistory_bi WHERE BillMonth='${billMonth}' GROUP BY Area,Book) bi ON bi.area=bm.area AND bi.book=bm.book ORDER BY bm.area,bm.book`;
    return parse(await sqlAsync(database,statement),['area','book','motherAccounts','motherNames','motherCount','motherKwh','individualCount','individualKwh']).map(row=>{
      num(row,['motherCount','motherKwh','individualCount','individualKwh']);
      const lossKwh=row.motherKwh-row.individualKwh,lossRate=row.motherKwh?lossKwh/row.motherKwh:null;
      const status=row.motherCount>1?'Multiple mother meters':row.individualCount===0?'No individual data':lossKwh<0?'Negative loss':lossRate>.1?'High loss':'Normal';
      return{database,label,area:row.area||'UNKNOWN',book:row.book||'UNKNOWN',areaName:areaNames[row.area]??'Unknown area',motherAccounts:row.motherAccounts,motherNames:row.motherNames,motherCount:row.motherCount,motherKwh:row.motherKwh,individualCount:row.individualCount,individualKwh:row.individualKwh,lossKwh,lossRate,status};
    });
  }))).flat();
  const motherKwh=rows.reduce((sum,row)=>sum+row.motherKwh,0),individualKwh=rows.reduce((sum,row)=>sum+row.individualKwh,0),lossKwh=motherKwh-individualKwh;
  const byOffice=[...rows.reduce((map,row)=>{const item=map.get(row.label)??{office:row.label,books:0,motherKwh:0,individualKwh:0,lossKwh:0,exceptions:0};item.books++;item.motherKwh+=row.motherKwh;item.individualKwh+=row.individualKwh;item.lossKwh+=row.lossKwh;if(row.status!=='Normal')item.exceptions++;map.set(row.label,item);return map},new Map()).values()].map(row=>({...row,lossRate:row.motherKwh?row.lossKwh/row.motherKwh:null}));
  const payload={generatedAt:new Date().toISOString(),database:databaseFilter,billMonth,rows,byOffice,totals:{books:rows.length,motherKwh,individualCount:rows.reduce((sum,row)=>sum+row.individualCount,0),individualKwh,lossKwh,lossRate:motherKwh?lossKwh/motherKwh:null,exceptions:rows.filter(row=>row.status!=='Normal').length}};
  const key=`${databaseFilter}|${billMonth}`;lossCache.set(key,payload);writePortableCache(`loss:${key}`,'loss-report',payload);return{...payload,cached:false,storage:'sqlite'};
}
async function lossReport(database,billMonth,forceRefresh=false){
  const key=`${database}|${billMonth}`;
  if(!forceRefresh){const cached=lossCache.get(key)??readPortableCache(`loss:${key}`);if(cached){lossCache.set(key,cached);return{...cached,cached:true,storage:'sqlite'}}}
  return buildLossReport(database,billMonth);
}

async function queryKwhConsumers(billMonths,condition,{includeAllDetails=false,detailsOnly=false,detailOffset=0,detailLimit=126}={}){
  const monthSql=billMonths.map(month=>`'${month}'`).join(',');
  const kwhWhere=`KilowattHour ${condition.operator==='between'?'BETWEEN':condition.sqlOperator} ${condition.value}${condition.operator==='between'?` AND ${condition.max}`:''}`;
  const unpaidWhere=condition.unpaidOnly?" AND UPPER(TRIM(COALESCE(flag_paid,'')))<>'Y' AND TotalBill>0":"";
  const offices=condition.office&&condition.office!=='all'
    ? databases.filter(item=>item.database===condition.office) : databases;
  const sources=[
    {type:'non-bapa',label:'Non-BAPA',table:'billhistory',rate:"<>'B'"},
    {type:'bapa',label:'BAPA',table:'billhistory_bi',rate:"='B'"}
  ].filter(source=>!condition.accountType||condition.accountType==='all'||source.type===condition.accountType);
  const union=columns=>sources.map(({label,table,rate})=>
    `SELECT '${label}' consumerType,${columns} FROM ${table}
      WHERE BillMonth IN (${monthSql}) AND ${kwhWhere}${unpaidWhere} AND COALESCE(RateCode,'')${rate}`
  ).join(' UNION ALL ');
  const grouped=union("BillMonth,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN') Area,KilowattHour,TotalBill");
  const details=union('Entry,BillMonth,Area,Book,AccountNumber,Name,Address,KilowattHour,TotalBill');
  const groups=await Promise.all(offices.map(async({database,label})=>{
    const summarySql=`SELECT 'group',BillMonth,KilowattHour,COUNT(*),COALESCE(SUM(TotalBill),0),'','' FROM (${grouped}) c GROUP BY BillMonth,KilowattHour
      UNION ALL SELECT 'area',BillMonth,Area,consumerType,COUNT(*),COALESCE(SUM(KilowattHour),0),COALESCE(SUM(TotalBill),0) FROM (${grouped}) c GROUP BY BillMonth,Area,consumerType`;
    const summary=detailsOnly?[]:parse(await sqlAsync(database,summarySql),['kind','billMonth','groupKey','value1','value2','value3','value4']);
    const detailClause=includeAllDetails?` LIMIT ${detailLimit} OFFSET ${detailOffset}`:' LIMIT 126';
    const detailSql=`SELECT consumerType,BillMonth,COALESCE(NULLIF(TRIM(Area),''),'UNKNOWN'),Book,AccountNumber,Name,Address,KilowattHour,TotalBill
      FROM (${details}) consumers ORDER BY BillMonth,Area,Book,AccountNumber,consumerType,Entry${detailClause}`;
    const rows=parse(await sqlAsync(database,detailSql),['source','billMonth','area','book','accountNumber','name','address','kwh','totalBill'])
      .map(row=>({...row,database:label,kwh:Number(row.kwh),totalBill:Number(row.totalBill)}));
    const byGroup=summary.filter(row=>row.kind==='group').map(row=>({database:label,billMonth:row.billMonth,kwh:Number(row.groupKey),consumers:Number(row.value1),totalBill:Number(row.value2)}));
    const byArea=summary.filter(row=>row.kind==='area').map(row=>({database:label,billMonth:row.billMonth,area:row.groupKey,consumerType:row.value1,consumers:Number(row.value2),kwh:Number(row.value3),totalBill:Number(row.value4)}));
    return{byGroup,byArea,rows,detailsMore:includeAllDetails&&rows.length===detailLimit,detailsTruncated:!includeAllDetails&&rows.length===126};
  }));
  const byGroup=groups.flatMap(group=>group.byGroup).sort((a,b)=>a.billMonth.localeCompare(b.billMonth)||a.database.localeCompare(b.database)||a.kwh-b.kwh),byArea=groups.flatMap(group=>group.byArea).sort((a,b)=>a.billMonth.localeCompare(b.billMonth)||a.database.localeCompare(b.database)||a.area.localeCompare(b.area)||a.consumerType.localeCompare(b.consumerType)),rows=groups.flatMap(group=>group.rows),totals={consumers:byGroup.reduce((sum,row)=>sum+row.consumers,0),groups:byGroup.length,amount:byGroup.reduce((sum,row)=>sum+row.totalBill,0),areas:byArea.length,offices:new Set(byGroup.map(row=>row.database)).size};
  return{generatedAt:new Date().toISOString(),billMonths,condition,totals,groups:byGroup,byArea,rows,detailsMore:groups.some(group=>group.detailsMore),detailsTruncated:groups.some(group=>group.detailsTruncated)};
}

const seniorAvailmentCache=new Map(),seniorAvailmentInFlight=new Map();
async function seniorCitizenAvailment(billMonths){
  const cacheKey=billMonths.join(','),cached=seniorAvailmentCache.get(cacheKey);if(cached&&Date.now()-cached.cachedAt<5*60*1000)return cached.payload;
  if(seniorAvailmentInFlight.has(cacheKey))return seniorAvailmentInFlight.get(cacheKey);
  const pending=buildSeniorCitizenAvailment(billMonths).then(payload=>{seniorAvailmentCache.set(cacheKey,{cachedAt:Date.now(),payload});return payload}).finally(()=>seniorAvailmentInFlight.delete(cacheKey));seniorAvailmentInFlight.set(cacheKey,pending);return pending;
}
async function buildSeniorCitizenAvailment(billMonths){
  const monthSql=billMonths.map(month=>`'${month}'`).join(',');
  const offices=await Promise.all(databases.map(async({database,label})=>{
    const query=`SELECT 'Regular' source,bh.BillMonth,COALESCE(NULLIF(TRIM(bh.Area),''),'UNKNOWN') area,bh.Book,bh.AccountNumber,bh.Name,bh.Address,bh.KilowattHour,bh.TotalBill FROM billhistory bh INNER JOIN master m ON m.Code=bh.Code WHERE bh.BillMonth IN (${monthSql}) AND m.senior_citizen=1 AND bh.KilowattHour<=100 UNION ALL SELECT 'BAPA' source,bi.BillMonth,COALESCE(NULLIF(TRIM(bi.Area),''),'UNKNOWN') area,bi.Book,bi.AccountNumber,bi.Name,bi.Address,bi.KilowattHour,bi.TotalBill FROM billhistory_bi bi INNER JOIN master_bi m ON m.Code=bi.Code WHERE bi.BillMonth IN (${monthSql}) AND m.senior_citizen=1 AND bi.KilowattHour<=100`;
    const rows=parse(await sqlAsync(database,`SELECT * FROM (${query}) eligible ORDER BY BillMonth,area,CAST(Book AS UNSIGNED),Book,AccountNumber`),['source','billMonth','area','book','accountNumber','name','address','kwh','totalBill']).map(row=>({...row,database:label,kwh:Number(row.kwh),totalBill:Number(row.totalBill)}));
    return rows;
  }));
  const rows=offices.flat(),sumRows=(keyFields)=>{const map=new Map;for(const row of rows){const key=keyFields.map(field=>row[field]).join('|'),item=map.get(key)||{...Object.fromEntries(keyFields.map(field=>[field,row[field]])),consumers:0,kwh:0,totalBill:0};item.consumers++;item.kwh+=row.kwh;item.totalBill+=row.totalBill;map.set(key,item)}return [...map.values()].sort((a,b)=>keyFields.map(field=>field==='kwh'?Number(a[field])-Number(b[field]):String(a[field]).localeCompare(String(b[field]))).find(value=>value!==0)??0)};
  return{generatedAt:new Date().toISOString(),billMonths,totals:{consumers:rows.length,kwh:rows.reduce((sum,row)=>sum+row.kwh,0),totalBill:rows.reduce((sum,row)=>sum+row.totalBill,0)},byOffice:sumRows(['database']),byArea:sumRows(['database','area']),byKwhArea:sumRows(['kwh','area']),rows};
}

async function streamKwhExcel(res,billMonths,condition){
  const write=async value=>{if(!res.write(value))await new Promise(resolve=>res.once('drain',resolve))};
  const xml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[char]));
  const row=(values,header=false)=>`<Row>${values.map(value=>{const numeric=!header&&typeof value==='number';return `<Cell ss:StyleID="${header?'Header':numeric?'Number':'Text'}"><Data ss:Type="${numeric?'Number':'String'}">${xml(value)}</Data></Cell>`}).join('')}</Row>`;
  try{
    const summary=await queryKwhConsumers(billMonths,condition);res.writeHead(200,{'Content-Type':'application/vnd.ms-excel; charset=utf-8','Content-Disposition':`attachment; filename="samelco-${condition.unpaidOnly?'unpaid-by-kwh':'kwh-query'}-${new Date().toISOString().slice(0,10)}.xls"`,'Cache-Control':'no-store'});
    await write('<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="Header"><Font ss:Bold="1"/><Interior ss:Color="D9EEE5" ss:Pattern="Solid"/></Style><Style ss:ID="Number"><NumberFormat ss:Format="#,##0.00"/></Style><Style ss:ID="Text"/></Styles>');
    await write('<Worksheet ss:Name="Grouped Totals"><Table>');await write(row(['Office','Bill Month','kWh','Consumers','Total Bill Amount'],true));for(const item of summary.groups)await write(row([item.database,item.billMonth,item.kwh,item.consumers,item.totalBill]));await write('</Table></Worksheet>');
    await write('<Worksheet ss:Name="Area Summary"><Table>');await write(row(['Office','Bill Month','Area','Type','Consumers','Total kWh','Total Bill Amount'],true));for(const item of summary.byArea)await write(row([item.database,item.billMonth,item.area,item.consumerType,item.consumers,item.kwh,item.totalBill]));await write('</Table></Worksheet>');
    await write('<Worksheet ss:Name="Consumer Detail"><Table>');await write(row(['Office','Bill Month','Source','Area','Book','Account','Name','Address','kWh','Total Bill Amount'],true));
    let offset=0,more=true;while(more){const page=await queryKwhConsumers(billMonths,condition,{includeAllDetails:true,detailsOnly:true,detailOffset:offset,detailLimit:500});for(const item of page.rows)await write(row([item.database,item.billMonth,item.source,item.area,item.book,item.accountNumber,item.name,item.address,item.kwh,item.totalBill]));more=page.detailsMore;offset+=500}
    await write('</Table></Worksheet></Workbook>');res.end();
  }catch(error){if(res.headersSent)res.destroy(error);else throw error}
}

async function buildCashFlowReport(dateFrom,dateTo,mode='range',billMonth=''){
  const selectedOrder=mode==='month'?Number(`20${billMonth.slice(2)}${billMonth.slice(0,2)}`):0;
  const groups=await Promise.all(databases.map(async({database})=>{
    const billMonthFilter=mode==='month'?` AND CAST(CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) AS UNSIGNED)<=${selectedOrder}`:'';
    const paymentTable=(table)=>`SELECT BillMonth bill_month,date_paid payment_date,COUNT(entry) paid_count,COALESCE(SUM(TotalBill),0) payment_amount FROM ${table} WHERE flag_paid='Y' AND date_paid BETWEEN '${dateFrom}' AND '${dateTo}' AND BillMonth REGEXP '^[0-9]{4}$' AND LEFT(BillMonth,2) BETWEEN '01' AND '12'${billMonthFilter} GROUP BY BillMonth,date_paid`;
    const paymentSql=`SELECT bill_month,payment_date,SUM(paid_count),SUM(payment_amount) FROM (${paymentTable('billhistory')} UNION ALL ${paymentTable('billhistory_bm')}) p GROUP BY bill_month,payment_date ORDER BY payment_date,bill_month`;
    const paymentOutput=await sqlAsync(database,paymentSql);
    return parse(paymentOutput,['billMonth','paymentDate','paidCount','paymentAmount']).map(row=>num(row,['paidCount','paymentAmount']));
  }));
  const rowMap=new Map();
  for(const group of groups)for(const row of group){const key=`${row.billMonth}|${row.paymentDate}`,item=rowMap.get(key)??{billMonth:row.billMonth,paymentDate:row.paymentDate,paidCount:0,paymentAmount:0};item.paidCount+=row.paidCount;item.paymentAmount+=row.paymentAmount;rowMap.set(key,item)}
  const rows=[...rowMap.values()].sort((a,b)=>a.paymentDate.localeCompare(b.paymentDate)||a.billMonth.localeCompare(b.billMonth)),payload={generatedAt:new Date().toISOString(),dateFrom,dateTo,mode,billMonth,allBillMonths:mode==='range',payments:{rows},totals:{bills:rows.reduce((sum,row)=>sum+row.paidCount,0),amount:rows.reduce((sum,row)=>sum+row.paymentAmount,0),billMonths:new Set(rows.map(row=>row.billMonth)).size}};
  const key=`cash-v3|${mode}|${billMonth}|${dateFrom}|${dateTo}`;cashFlowCache.set(key,payload);writePortableCache(`cash-flow:${key}`,'cash-flow',payload);return{...payload,cached:false,storage:'sqlite'};
}
async function cashFlowReport(dateFrom,dateTo,mode='range',billMonth='',forceRefresh=false){
  const key=`cash-v3|${mode}|${billMonth}|${dateFrom}|${dateTo}`;
  if(!forceRefresh){const cached=cashFlowCache.get(key)??readPortableCache(`cash-flow:${key}`);if(cached){cashFlowCache.set(key,cached);return{...cached,cached:true,storage:'sqlite'}}}
  return buildCashFlowReport(dateFrom,dateTo,mode,billMonth);
}

async function cashFlowDaySummary(paymentDate,mode='range',billMonth=''){
  const selectedOrder=mode==='month'?Number(`20${billMonth.slice(2)}${billMonth.slice(0,2)}`):0,billMonthFilter=mode==='month'?` AND CAST(CONCAT('20',RIGHT(h.BillMonth,2),LEFT(h.BillMonth,2)) AS UNSIGNED)<=${selectedOrder}`:'';
  const groups=await Promise.all(databases.map(async({database,label})=>{const part=table=>`SELECT h.Area area,COALESCE(a.AreaName,'') area_name,COUNT(h.entry) bills,COALESCE(SUM(h.KilowattHour),0) kwh,COALESCE(SUM(h.TotalBill),0) total_bill FROM ${table} h LEFT JOIN tblarea a ON a.AreaCode=h.Area AND a.AreaBook=h.Book WHERE h.flag_paid='Y' AND h.date_paid='${paymentDate}'${billMonthFilter} GROUP BY h.Area,a.AreaName`,sql=`SELECT area,MAX(area_name),SUM(bills),SUM(kwh),SUM(total_bill) FROM (${part('billhistory')} UNION ALL ${part('billhistory_bm')}) d GROUP BY area ORDER BY area`,rows=parse(await sqlAsync(database,sql),['area','areaName','bills','kwh','totalBill']).map(row=>({...num(row,['bills','kwh','totalBill']),branch:label}));return rows}));
  const rows=groups.flat(),totals={bills:rows.reduce((sum,row)=>sum+row.bills,0),kwh:rows.reduce((sum,row)=>sum+row.kwh,0),totalBill:rows.reduce((sum,row)=>sum+row.totalBill,0)};return{paymentDate,mode,billMonth,rows,totals};
}

async function buildLifelineReport(filters, query = sqlAsync){
  const selected=filters.database==='all'?databases:databases.filter(item=>item.database===filters.database),sources=filters.source==='all'?[['regular','billhistory','master'],['individual','billhistory_bi','master_bi']]:filters.source==='regular'?[['regular','billhistory','master']]:[['individual','billhistory_bi','master_bi']];
  const conditions=[`bh.BillMonth='${filters.billMonth}'`,`bh.LifelineDiscSubs<0`,`bh.TotalBill=0`,`COALESCE(NULLIF(TRIM(CAST(bh.Grid AS CHAR)),''),'0')<>'0'`,filters.paidStatus==='paid'?`UPPER(TRIM(COALESCE(bh.flag_paid,'')))='Y'`:filters.paidStatus==='all'?`1=1`:`UPPER(TRIM(COALESCE(bh.flag_paid,'')))<>'Y'`,filters.fourPs==='yes'?`m.flagLifeline=1`:filters.fourPs==='no'?`m.flagLifeline=2`:`m.flagLifeline IN (1,2)`,...(filters.kwhMin===null?[]:[`bh.KilowattHour>=${filters.kwhMin}`]),...(filters.kwhMax===null?[]:[`bh.KilowattHour<=${filters.kwhMax}`]),...(filters.rateCode==='all'?[]:[`bh.RateCode='${filters.rateCode}'`]),...(filters.grid==='all'?[]:[`bh.Grid=${filters.grid}`]),...(filters.area? [`bh.Area='${filters.area}'`]:[]),...(filters.book? [`bh.Book='${filters.book}'`]:[])];
  const groups=await Promise.all(selected.flatMap(office=>sources.map(async([source,historyTable,masterTable])=>{
    const statement=`SELECT bh.Entry,bh.Area,bh.Book,bh.Sequence,bh.Code,bh.AccountNumber,bh.Name,bh.Address,bh.RateCode,bh.BillMonth,bh.KilowattHour,bh.LifelineDiscSubs,bh.senior_citizen_disc,bh.senior_citizen_subsidy,bh.TotalBill,bh.Grid,m.flagLifeline,m.flag_4ps,COALESCE(bh.flag_paid,''),COALESCE(bh.date_paid,''),bh.EVAT_GenCharge,bh.EVAT_OtherVat,bh.EVAT_SystemLoss,bh.EVAT_Trans_Charge,bh.EVAT_Dist_Charge,bh.OCAmount1,bh.OCAmount2,bh.OCAmount3 FROM ${historyTable} bh INNER JOIN ${masterTable} m ON m.Code=bh.Code WHERE ${conditions.join(' AND ')} ORDER BY bh.Area,bh.Book,bh.Sequence`;
    const keys=['entry','area','book','sequence','code','accountNumber','name','address','rateCode','billMonth','kilowattHour','lifelineDiscSubs','seniorCitizenDisc','seniorCitizenSubsidy','totalBill','grid','lifelineFlag','flag4ps','flagPaid','datePaid','gen','other','sysloss','trans','dist','oc1','oc2','oc3'],numeric=['entry','kilowattHour','lifelineDiscSubs','seniorCitizenDisc','seniorCitizenSubsidy','totalBill','grid','lifelineFlag','flag4ps','gen','other','sysloss','trans','dist','oc1','oc2','oc3'];
    return parse(await query(office.database,statement),keys).map(row=>({office:office.label,officeDatabase:office.database,source,...num(row,numeric)}));
  })));
  const rows=groups.flat().sort((a,b)=>a.office.localeCompare(b.office)||a.area.localeCompare(b.area)||a.book.localeCompare(b.book)||String(a.sequence).localeCompare(String(b.sequence),undefined,{numeric:true})),totals={records:rows.length,kwh:rows.reduce((sum,row)=>sum+row.kilowattHour,0),lifelineDiscount:rows.reduce((sum,row)=>sum+row.lifelineDiscSubs,0),seniorDiscount:rows.reduce((sum,row)=>sum+row.seniorCitizenDisc,0),seniorSubsidy:rows.reduce((sum,row)=>sum+row.seniorCitizenSubsidy,0),fourPs:rows.filter(row=>row.lifelineFlag===1).length,nonFourPs:rows.filter(row=>row.lifelineFlag===2).length};
  const payload={generatedAt:new Date().toISOString(),filters,totals,rows};
  if(query===salesSqlAsync)return payload;
  const key=`lifeline-v3:${JSON.stringify(filters)}`;lifelineCache.set(key,payload);writePortableCache(key,'lifeline-report',payload);return{...payload,cached:false,storage:'sqlite'};
}
async function lifelineReport(filters,forceRefresh=false){
  const key=`lifeline-v3:${JSON.stringify(filters)}`;
  if(!forceRefresh){const cached=lifelineCache.get(key)??readPortableCache(key);if(cached){lifelineCache.set(key,cached);return{...cached,cached:true,storage:'sqlite'}}}
  return buildLifelineReport(filters);
}
let lifelinePostingInstance, lifelinePostingConfig;
function lifelinePosting(){
  const signature=JSON.stringify({databases,host:mysqlHost,port:mysqlPort,user:mysqlUser,executable:mysqlExe});
  if(!lifelinePostingInstance||signature!==lifelinePostingConfig){
    lifelinePostingConfig=signature;
    lifelinePostingInstance=createLifelinePosting({databases,sql:sqlAsync,auditDb:portableDb,invalidate(){
      lifelineCache.clear();lifelineCollectionCache.clear();collectorCache.clear();
      portableDb.prepare("DELETE FROM cache_entry WHERE category IN ('lifeline-report','lifeline-collection','collector-report')").run();
    }});
  }
  return lifelinePostingInstance;
}
async function lifelineTellerAccounts(){
  const officeRows=await Promise.all(databases.map(async office=>parse(await sqlAsync(office.database,"SELECT CAST(userid AS CHAR),COALESCE(username,''),COALESCE(fullname,'') FROM tblusers ORDER BY fullname,username,userid"),['userid','username','fullname']).map(row=>({...row,database:office.database,office:office.label}))));
  const accounts=new Map();for(const row of officeRows.flat()){const account=accounts.get(row.userid)??{userid:row.userid,username:row.username,fullname:row.fullname,offices:[]};if(!account.username&&row.username)account.username=row.username;if(!account.fullname&&row.fullname)account.fullname=row.fullname;account.offices.push(row.office);accounts.set(row.userid,account)}
  return{accounts:[...accounts.values()].sort((a,b)=>(a.fullname||a.username||a.userid).localeCompare(b.fullname||b.username||b.userid,undefined,{numeric:true})),databases:databases.map(office=>({database:office.database,label:office.label,accounts:officeRows.flat().filter(row=>row.database===office.database).map(({userid,username,fullname})=>({userid,username,fullname}))}))};
}

function escapeSql(value){return String(value??'').replaceAll('\\','\\\\').replaceAll("'","''")}
function ecpayOrCollection(datePaid){const [year,month,day]=String(datePaid).split('-');return`ECPAY-${Number(month)}${day}${year.slice(-2)}`}
const ecpayAreasByOffice={MAIN:"'002','003','004','005','006','007','016'",VILLAREAL:"'008','009','011','013','014'",BASEY:"'010','012','015'"};
function ecpayAreaClause(database){const areas=ecpayAreasByOffice[databases.find(item=>item.database===database)?.label];return areas?` AND Area IN (${areas})`:''}
const ecpayNonBapaClause=" AND COALESCE(RateCode,'') NOT IN ('B','L')";
const ecpayCache=new Map(),ecpayRefreshes=new Map();
const ecpayUnpaidCacheTtlMs=Number(process.env.ECPAY_UNPAID_CACHE_MS??6*60*60*1000);
async function ecpayArrears(database,accountNumbers,surchargeBillMonth=''){
  const accounts=[...new Set(accountNumbers.map(value=>String(value??'').trim()).filter(Boolean))];
  const rows=new Map();
  const batchSize=1500;
  let index='idx_unpaid_account';
  const surchargeExpr=surchargeBillMonth?`COALESCE(SUM(CASE WHEN BillMonth='${surchargeBillMonth}' AND DATE_ADD(PresentReadingDate,INTERVAL 10 DAY)<=CURDATE() THEN TotalBill ELSE 0 END),0)`:'0';
  for(let offset=0;offset<accounts.length;offset+=batchSize){
    const accountList=accounts.slice(offset,offset+batchSize).map(value=>`'${escapeSql(value)}'`).join(',');
    const statement=indexName=>`SELECT AccountNumber,COALESCE(SUM(TotalBill),0),${surchargeExpr} FROM billhistory FORCE INDEX (${indexName}) WHERE AccountNumber IN (${accountList}) AND (flag_paid IS NULL OR flag_paid<>'Y') AND TotalBill>0${ecpayNonBapaClause}${ecpayAreaClause(database)} GROUP BY AccountNumber`;
    let output;
    try{
      output=await ecpayUnpaidSqlAsync(database,statement(index));
    }catch(error){
      if(index!=='idx_unpaid_account'||!/ERROR 1176\b/.test(error.message))throw error;
      index='AccountNoIndex';
      output=await ecpayUnpaidSqlAsync(database,statement(index));
    }
    for(const row of parse(output,['accountNumber','unpaidTotal','surchargeBase'])){
      rows.set(row.accountNumber,{unpaidTotal:Number(row.unpaidTotal||0),surcharge:Math.round(Number(row.surchargeBase||0)*2)/100});
    }
  }
  return rows;
}
async function buildEcpayUnpaid(database,connStatus='all',billMonths=[],surchargeBillMonth=''){
  if(database==='all'){
    const reports=await Promise.all(databases.map(office=>buildEcpayUnpaid(office.database,connStatus,billMonths,surchargeBillMonth)));
    const rows=reports.flatMap(report=>report.rows).sort((a,b)=>a.accountNumber.localeCompare(b.accountNumber,undefined,{numeric:true})||a.billMonth.localeCompare(b.billMonth));
    return{generatedAt:new Date().toISOString(),database:'all',label:'All offices',billMonths,surchargeBillMonth,collectorCode:'EZPay id',rows,totals:{records:rows.length,totalBill:rows.reduce((sum,row)=>sum+row.totalBill,0),surcharge:rows.reduce((sum,row)=>sum+(row.surcharge||0),0)}};
  }
  const office=databases.find(item=>item.database===database);if(!office)throw new Error('Select a valid office database.');
  const statusJoin=connStatus==='all'?'':` LEFT JOIN master ecpay_master ON ecpay_master.Code=billhistory.Code`;
  const statusColumn=statusJoin?`,COALESCE(ecpay_master.ConnStatus,'')`:'';
  const currentNonBapaClause=ecpayNonBapaClause.replace('RateCode','billhistory.RateCode'),currentAreaClause=ecpayAreaClause(database).replace('Area','billhistory.Area');
  const monthClause=` AND billhistory.BillMonth IN (${billMonths.map(month=>`'${month}'`).join(',')})`,currentIndex='BillMonthIndex';
  const currentSql=`SELECT billhistory.AccountNumber,billhistory.Name,billhistory.BillMonth,DATE_FORMAT(DATE_ADD(billhistory.PresentReadingDate,INTERVAL 10 DAY),'%m/%d/%Y'),DATE_FORMAT(billhistory.PresentReadingDate,'%Y-%m-%d')${statusColumn} FROM billhistory FORCE INDEX (${currentIndex})${statusJoin} WHERE (billhistory.flag_paid IS NULL OR billhistory.flag_paid<>'Y') AND billhistory.TotalBill>0 AND CHAR_LENGTH(TRIM(COALESCE(billhistory.AccountNumber,'')))>=8 AND TRIM(billhistory.AccountNumber) REGEXP '^[0-9]+$'${monthClause}${currentNonBapaClause}${currentAreaClause} ORDER BY billhistory.AccountNumber,billhistory.PresentReadingDate DESC,billhistory.Entry DESC`;
  const currentOutput=await ecpayUnpaidSqlAsync(database,currentSql),candidates=parse(currentOutput,['accountNumber','name','billMonth','dueDate','readingDate','connectionStatus']).filter(row=>connStatus==='all'||row.connectionStatus===connStatus),latestByAccount=new Map();
  for(const row of candidates)if(!latestByAccount.has(row.accountNumber))latestByAccount.set(row.accountNumber,row);
  const arrears=await ecpayArrears(database,[...latestByAccount.keys()],surchargeBillMonth),rows=[...latestByAccount.values()].map(({readingDate,connectionStatus,...row})=>({...row,totalBill:arrears.get(row.accountNumber)?.unpaidTotal??0,surcharge:arrears.get(row.accountNumber)?.surcharge??0})).filter(row=>row.totalBill>0);
  return{generatedAt:new Date().toISOString(),database,label:office.label,billMonths,surchargeBillMonth,collectorCode:'EZPay id',rows,totals:{records:rows.length,totalBill:rows.reduce((sum,row)=>sum+row.totalBill,0),surcharge:rows.reduce((sum,row)=>sum+(row.surcharge||0),0)}};
}
async function ecpayUnpaid(database,connStatus='all',billMonths=[],surchargeBillMonth='',forceRefresh=false){
  const key=`${database}|${connStatus}|${billMonths.join(',')}|${surchargeBillMonth}`,portableKey=`ecpay:unpaid:${key}`;
  let cached=ecpayCache.get(key);if(!cached){cached=readPortableCache(portableKey);if(cached)ecpayCache.set(key,cached)}
  const refresh=async()=>{if(ecpayRefreshes.has(key))return ecpayRefreshes.get(key);const pending=buildEcpayUnpaid(database,connStatus,billMonths,surchargeBillMonth).then(payload=>{ecpayCache.set(key,payload);writePortableCache(portableKey,'ecpay-unpaid',payload);return payload}).finally(()=>ecpayRefreshes.delete(key));ecpayRefreshes.set(key,pending);return pending};
  if(forceRefresh)return{...await refresh(),cached:false,refreshing:false};
  if(cached){const stale=Date.now()-Date.parse(cached.generatedAt)>ecpayUnpaidCacheTtlMs;if(stale)setImmediate(()=>refresh().catch(console.error));return{...cached,cached:true,refreshing:stale}}
  return{...await refresh(),cached:false,refreshing:false};
}
async function detectEcpayOffices(input){
  const items=Array.isArray(input.items)?input.items:[];if(items.length<1||items.length>5000)throw new Error('Import 1–5,000 payment records before detecting offices.');
  const scopedDatabases=input.database&&input.database!=='auto'?databases.filter(office=>office.database===input.database):databases;if(!scopedDatabases.length)throw new Error('Select a valid office.');
  const normalized=items.map((item,index)=>{const accountNumber=String(item.accountNumber??'').trim(),billMonth=String(item.billMonth??'').trim(),totalBill=Number(item.totalBill),candidateBillMonths=[...new Set(Array.isArray(item.candidateBillMonths)?item.candidateBillMonths.map(String):[billMonth])];if(accountNumber.length<8||accountNumber.length>80||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!Number.isFinite(totalBill)||totalBill<=0||!candidateBillMonths.length||candidateBillMonths.length>24||candidateBillMonths.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month)))throw new Error(`Invalid account number, amount, or bill month on imported row ${index+1}.`);return{...item,accountNumber,billMonth,totalBill,candidateBillMonths}}),accounts=[...new Set(normalized.map(item=>item.accountNumber))],accountList=accounts.map(value=>`'${escapeSql(value)}'`).join(','),recordsByOffice=new Map();
  for(const office of scopedDatabases){const statement=`SELECT TRIM(AccountNumber),BillMonth,COUNT(*),COALESCE(SUM(TotalBill),0),SUM(CASE WHEN UPPER(TRIM(COALESCE(flag_paid,'')))<>'Y' THEN 1 ELSE 0 END),COALESCE(SUM(CASE WHEN UPPER(TRIM(COALESCE(flag_paid,'')))<>'Y' THEN TotalBill ELSE 0 END),0),SUM(CASE WHEN UPPER(TRIM(COALESCE(flag_paid,'')))='Y' THEN 1 ELSE 0 END),COALESCE(SUM(CASE WHEN UPPER(TRIM(COALESCE(flag_paid,'')))='Y' THEN TotalBill ELSE 0 END),0),COALESCE(MAX(CASE WHEN UPPER(TRIM(COALESCE(flag_paid,'')))='Y' THEN DATE_FORMAT(date_paid,'%Y-%m-%d') END),''),COALESCE(MAX(CASE WHEN UPPER(TRIM(COALESCE(flag_paid,'')))='Y' THEN ORCollection END),'') FROM billhistory FORCE INDEX (AccountNoIndex) WHERE AccountNumber IN (${accountList}) AND TotalBill>0${ecpayNonBapaClause}${ecpayAreaClause(office.database)} GROUP BY TRIM(AccountNumber),BillMonth`,output=await sqlAsync(office.database,statement),records=parse(output,['accountNumber','billMonth','billCount','billTotal','unpaidCount','unpaidTotal','paidCount','paidTotal','paidDate','paidOr']).map(row=>({...row,billCount:Number(row.billCount),billTotal:Number(row.billTotal),unpaidCount:Number(row.unpaidCount),unpaidTotal:Number(row.unpaidTotal),paidCount:Number(row.paidCount),paidTotal:Number(row.paidTotal)}));recordsByOffice.set(office.database,{office,records})}
  const collectorUsers=await ecpayCollectorUsers(scopedDatabases.map(office=>office.database)),priorSuccesses=(await ecpayPostLogs(5000)).rows.filter(row=>(row.status==='success'||row.status==='skipped')&&scopedDatabases.some(office=>office.database===row.database)),rows=normalized.map((item,index)=>{const order=month=>Number(month.slice(2))*12+Number(month.slice(0,2)),choices=[...item.candidateBillMonths].sort((a,b)=>order(b)-order(a)),officeMatches=[];for(const {office,records} of recordsByOffice.values()){const accountRecords=records.filter(row=>row.accountNumber===item.accountNumber),anchors=[];for(const month of choices){const anchor=accountRecords.find(row=>row.billMonth===month);if(!anchor||anchor.unpaidCount!==1)continue;const cumulative=accountRecords.filter(row=>order(row.billMonth)<=order(month)).reduce((sum,row)=>sum+row.unpaidTotal,0),cents=Math.round(cumulative*100);anchors.push({billMonth:month,cumulative,cents})}const fit=anchors.find(anchor=>anchor.cents===Math.round(item.totalBill*100));if(fit)officeMatches.push({office,...fit,hasFit:true});else if(anchors.length)officeMatches.push({office,...anchors[0],hasFit:false});else if(accountRecords.some(row=>choices.includes(row.billMonth)))officeMatches.push({office,billMonth:choices[0]??item.billMonth,cumulative:0,cents:0,hasFit:false,noUniqueAnchor:true})}
    const externalPaid=[...recordsByOffice.values()].flatMap(({office,records})=>records.filter(row=>row.accountNumber===item.accountNumber&&choices.includes(row.billMonth)&&row.paidCount===1&&Math.round(row.paidTotal*100)===Math.round(item.totalBill*100)&&row.paidDate===(item.sourceDatePaid||item.datePaid)).map(row=>({office,billMonth:row.billMonth,paidDate:row.paidDate,paidOr:row.paidOr,paidAmount:row.paidTotal}))),priorDuplicate=priorSuccesses.find(row=>row.accountNumber.trim()===item.accountNumber&&Math.round(Number(row.amount)*100)===Math.round(item.totalBill*100)&&row.sourceDatePaid===(item.sourceDatePaid||item.datePaid)&&choices.includes(row.billMonth)&&(!item.sourceReference||!row.sourceReference||row.sourceReference===item.sourceReference)),duplicateOffice=priorDuplicate?scopedDatabases.find(office=>office.database===priorDuplicate.database):null,exact=officeMatches.filter(match=>match.hasFit),externalIsUnambiguous=externalPaid.length===1&&!exact.some(match=>match.office.database!==externalPaid[0].office.database),duplicateMatch=externalIsUnambiguous?{...externalPaid[0],cumulative:item.totalBill,cents:Math.round(item.totalBill*100),hasFit:true,duplicateCandidate:true,externalPaid:true}:priorDuplicate&&duplicateOffice?{office:duplicateOffice,billMonth:priorDuplicate.billMonth,cumulative:item.totalBill,cents:Math.round(item.totalBill*100),hasFit:true,duplicateCandidate:true}:null,eligible=duplicateMatch?[duplicateMatch]:exact.length?exact:officeMatches,offices=[...new Map(eligible.map(match=>[match.office.database,match.office])).values()],matched=offices.length===1?eligible.sort((a,b)=>order(b.billMonth)-order(a.billMonth))[0]:null,collector=matched?collectorUsers.get(matched.office.database):null,hasAccount=officeMatches.length>0||Boolean(duplicateMatch),noUniqueMonth=officeMatches.length===1&&officeMatches[0].noUniqueAnchor,detectionStatus=noUniqueMonth?"no unique unpaid bill month in selected months":exact.length>1&&!duplicateMatch?`multiple offices: ${offices.map(office=>office.label).join(', ')}`:duplicateMatch?.externalPaid?`already paid · ${duplicateMatch.paidDate}${duplicateMatch.paidOr?` · OR ${duplicateMatch.paidOr}`:''} · refund review`:duplicateMatch?`previously posted by this app · review log`:exact.length===1?collector?.error||'detected':offices.length>1?`multiple offices: ${offices.map(office=>office.label).join(', ')}`:!hasAccount?'account not found':matched?.noUniqueAnchor?'no unique unpaid bill month in selected months':`amount mismatch (unpaid through ${matched.billMonth}: ${matched.cumulative.toFixed(2)})`;return{...item,billMonth:matched?.billMonth??item.billMonth,database:matched?.office.database??'',office:matched?.office.label??'',collectorCode:collector?.userid??'',duplicateCandidate:Boolean(duplicateMatch),existingPaid:duplicateMatch?.externalPaid?{datePaid:duplicateMatch.paidDate,orCollection:duplicateMatch.paidOr,amount:duplicateMatch.paidAmount}:null,detectionStatus,row:index+1}});const readyCount=rows.filter(row=>row.detectionStatus==='detected'||row.duplicateCandidate||row.detectionStatus==='no unique unpaid bill month in selected months').length;return{rows,detectedCount:readyCount,duplicateCount:rows.filter(row=>row.duplicateCandidate).length,notFoundCount:rows.filter(row=>row.detectionStatus==='account not found').length,ambiguousCount:rows.filter(row=>row.detectionStatus.startsWith('multiple offices')).length,collectorErrorCount:rows.filter(row=>row.detectionStatus.includes('ECPay user')).length,amountMismatchCount:rows.filter(row=>row.detectionStatus.startsWith('amount mismatch')).length};
}
async function ecpayCollectorUsers(databaseNames){const entries=await Promise.all([...new Set(databaseNames)].map(async database=>{const rows=parse(await sqlAsync(database,"SELECT CAST(userid AS CHAR),COALESCE(username,''),COALESCE(fullname,'') FROM tblusers WHERE LOWER(TRIM(COALESCE(username,'')))='ecpay' ORDER BY userid"),['userid','username','fullname']);return[database,rows.length===1?{userid:rows[0].userid,username:rows[0].username,fullname:rows[0].fullname,error:''}:{userid:'',username:'',fullname:'',error:rows.length===0?'ECPay user not found in tblusers':'multiple ECPay users found in tblusers'}] }));return new Map(entries)}
async function postEcpayPaid(input){
  const database=String(input.database??''),items=Array.isArray(input.items)?input.items:[];if(!(database==='auto'||allowed.has(database))||items.length<1||items.length>5000)throw new Error('Select Auto detect or one valid office and import 1–5,000 paid records.');
  const normalized=items.map((item,index)=>{const itemDatabase=database==='auto'?String(item.database??''):database,accountNumber=String(item.accountNumber??'').trim(),name=String(item.name??'').trim(),billMonth=String(item.billMonth??'').trim(),totalBill=Number(item.totalBill),datePaid=String(item.datePaid??'').trim(),sourceDatePaid=String(item.sourceDatePaid??item.datePaid??'').trim(),orCollection=String(item.orCollection??'').trim(),sourceReference=String(item.sourceReference??'').trim(),skipReason=item.skipCandidate===true?String(item.skipReason??'manual review').slice(0,160):'';if((!allowed.has(itemDatabase)&&!skipReason)||accountNumber.length<8||accountNumber.length>80||name.length>255||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!Number.isFinite(totalBill)||Math.abs(totalBill)>1000000000||!/^\d{4}-\d{2}-\d{2}$/.test(datePaid)||!Number.isFinite(Date.parse(`${datePaid}T00:00:00Z`))||!/^\d{4}-\d{2}-\d{2}$/.test(sourceDatePaid)||!Number.isFinite(Date.parse(`${sourceDatePaid}T00:00:00Z`))||(orCollection&&!/^[A-Za-z0-9._\/-]{1,80}$/.test(orCollection))||sourceReference.length>120)throw new Error(`Invalid or undetected data on imported row ${index+1}. Account number, office, MMYY bill month, numeric total bill, source and posting dates, and a valid OR value are required.`);const existingPaid=item.existingPaid&&typeof item.existingPaid==='object'?{datePaid:String(item.existingPaid.datePaid??'').slice(0,10),orCollection:String(item.existingPaid.orCollection??'').slice(0,80),amount:Number(item.existingPaid.amount)}:null;return{database:itemDatabase,accountNumber,name,billMonth,totalBill,datePaid,sourceDatePaid,orCollection:orCollection||ecpayOrCollection(datePaid),sourceReference,existingPaid,skipReason}});
  if(input.orMode==='list'){const supplied=items.map(item=>String(item.orCollection??'').trim());if(supplied.some(value=>!value)||new Set(supplied).size!==supplied.length)throw new Error('The pasted OR list must contain one unique OR value for every imported payment row.')}
  const collectorUsers=await ecpayCollectorUsers(normalized.filter(row=>row.database).map(row=>row.database)),statements=[];for(let index=0;index<normalized.length;index++){
    const row=normalized[index],collector=collectorUsers.get(row.database),table=`\`${row.database}\`.billhistory`,identity=`AccountNumber='${escapeSql(row.accountNumber)}'${ecpayNonBapaClause}${ecpayAreaClause(row.database)}`,unpaid=`${identity} AND UPPER(TRIM(COALESCE(flag_paid,'')))<>'Y' AND COALESCE(TotalBill,0)>0 AND ${ecpayMonthOrder('BillMonth')}<=${ecpayMonthOrder(`'${row.billMonth}'`)}`,amount=row.totalBill.toFixed(2),validMatch=`bill_count>=1 AND current_count=1 AND ABS(bill_total-${amount})<0.005`;if(row.skipReason){statements.push(`SELECT ${index+1},0,0,0,0,0,0`);statements.push(`SELECT ${index+1},0`);continue;}
    statements.push('START TRANSACTION');const previouslyPosted=`${identity} AND UPPER(TRIM(COALESCE(flag_paid,'')))='Y' AND ${ecpayMonthOrder('BillMonth')}<=${ecpayMonthOrder(`'${row.billMonth}'`)} AND date_paid='${row.sourceDatePaid}'`,paidMatch=`EXISTS (SELECT 1 FROM (SELECT COUNT(*) paid_count,COALESCE(SUM(TotalBill),0) paid_total,SUM(BillMonth='${row.billMonth}') paid_current_count FROM ${table} WHERE ${previouslyPosted}) paid_match WHERE paid_count>=1 AND paid_current_count=1 AND ABS(paid_total-${amount})<0.005)`;
    statements.push(`SELECT ${index+1},COUNT(*),COALESCE(SUM(TotalBill),0),SUM(BillMonth='${row.billMonth}'),(SELECT COUNT(*) FROM ${table} WHERE ${previouslyPosted}),(SELECT COALESCE(SUM(TotalBill),0) FROM ${table} WHERE ${previouslyPosted}),(SELECT SUM(BillMonth='${row.billMonth}') FROM ${table} WHERE ${previouslyPosted}) FROM ${table} WHERE ${unpaid}`);
    statements.push(`UPDATE ${table} SET flag_paid='Y',date_paid='${row.datePaid}',collector_code='${escapeSql(collector?.userid??'')}',ORCollection='${escapeSql(row.orCollection)}' WHERE ${unpaid} AND ${collector?.error?'0=1':'1=1'} AND EXISTS (SELECT 1 FROM (SELECT COUNT(*) bill_count,COALESCE(SUM(TotalBill),0) bill_total,SUM(BillMonth='${row.billMonth}') current_count FROM ${table} WHERE ${unpaid}) payment_match WHERE ${validMatch}) AND NOT ${paidMatch}`);
    statements.push(`SELECT ${index+1},ROW_COUNT()`);statements.push('COMMIT')
  }
  const values=String(await sqlAsync(databases[0].database,statements.join(';'))).split(/\r?\n/).filter(Boolean).map(line=>line.split('\t').map(Number)),results=[];for(let index=0;index<normalized.length;index++){const summary=values[index*2]??[],billCount=summary[1]??0,billTotal=summary[2]??0,currentCount=summary[3]??0,paidCount=summary[4]??0,paidTotal=summary[5]??0,paidCurrentCount=summary[6]??0,updated=values[index*2+1]?.[1]??0,row=normalized[index],collector=collectorUsers.get(row.database),office=databases.find(item=>item.database===row.database)?.label??(row.database||'Needs office review'),amountMatches=Math.abs(billTotal-row.totalBill)<0.005,alreadyPaid=paidCount>=1&&paidCurrentCount===1&&Math.abs(paidTotal-row.totalBill)<0.005,valid=!collector?.error&&billCount>=1&&currentCount===1&&amountMatches,paidDetails=row.existingPaid?.datePaid?` on ${row.existingPaid.datePaid}${row.existingPaid.orCollection?` with OR ${row.existingPaid.orCollection}`:''}`:` on ${row.sourceDatePaid}`,status=row.skipReason?`skipped: ${row.skipReason}; refund review`:alreadyPaid?`skipped: already paid${paidDetails}; refund review`:collector?.error?collector.error:updated>0?`posted ${updated} bill${updated===1?'':'s'} as ECPay user ${collector.userid}; ${row.orCollection}`:billCount===0?'not found':currentCount!==1?'current bill month not found':!amountMatches?`amount mismatch (unpaid ${billTotal.toFixed(2)})`:valid?'not updated':'not found';results.push({row:index+1,...row,office,collectorCode:collector?.userid??'',matches:valid?1:0,billCount,billTotal,currentCount,updated,skipped:alreadyPaid||Boolean(row.skipReason),status})}
  const failedGroups=new Map();for(const row of results.filter(row=>row.billCount===0&&!row.skipped&&!collectorUsers.get(row.database)?.error)){const group=failedGroups.get(row.database)??[];group.push(row);failedGroups.set(row.database,group)}
  for(const [failedDatabase,failedRows] of failedGroups){const accounts=[...new Set(failedRows.map(row=>row.accountNumber))],months=[...new Set(failedRows.map(row=>row.billMonth))],paidRows=parse(await sqlAsync(failedDatabase,`SELECT AccountNumber,BillMonth,TotalBill,DATE_FORMAT(date_paid,'%Y-%m-%d'),COALESCE(ORCollection,'') FROM billhistory WHERE AccountNumber IN (${accounts.map(value=>`'${escapeSql(value)}'`).join(',')}) AND BillMonth IN (${months.map(value=>`'${value}'`).join(',')}) AND UPPER(TRIM(COALESCE(flag_paid,'')))='Y' ORDER BY date_paid DESC,Entry DESC`),['accountNumber','billMonth','totalBill','datePaid','orCollection']),previous=new Map;for(const paid of paidRows){const key=`${paid.accountNumber.trim()}|${paid.billMonth}`;if(!previous.has(key))previous.set(key,paid)}for(const row of failedRows){const paid=previous.get(`${row.accountNumber}|${row.billMonth}`);if(paid&&Math.round(Number(paid.totalBill)*100)===Math.round(row.totalBill*100)&&paid.datePaid===row.sourceDatePaid){row.potentialDuplicate=true;row.skipped=true;row.status=`skipped: potential duplicate payment; bill previously paid on ${paid.datePaid}${paid.orCollection?` with OR ${paid.orCollection}`:''}; refund review`}}}
  const batchId=`${new Date().toISOString().replace(/[-:.TZ]/g,'')}-${Math.random().toString(36).slice(2,10)}`,createdAt=new Date().toISOString(),insertLog=portableDb.prepare('INSERT INTO ecpay_post_log(batch_id,created_at,status,reason,database_name,office,account_number,consumer_name,bill_month,amount,date_paid,bill_count,updated_count,source_date_paid,source_reference) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  try{portableDb.exec('BEGIN');for(const row of results)insertLog.run(batchId,createdAt,row.updated>0?'success':row.skipped?'skipped':'failed',row.status,row.database,row.office,row.accountNumber,row.name,row.billMonth,row.totalBill,row.datePaid,row.billCount,row.updated,row.sourceDatePaid,row.sourceReference);portableDb.exec('COMMIT')}catch(error){portableDb.exec('ROLLBACK');console.error('Unable to save ECPay SQLite posting audit log:',error)}
  let mysqlLogSaved=true;try{await saveEcpayMysqlLogs(batchId,createdAt,results)}catch(error){mysqlLogSaved=false;console.error('Unable to save ECPay MySQL posting audit log:',error)}
  ecpayCache.clear();collectorCache.clear();portableDb.prepare("DELETE FROM cache_entry WHERE category IN ('ecpay-unpaid','collector-report')").run();
  return{ok:true,batchId,database,collectorCode:'office-specific ECPay userid',mysqlLogSaved,requestedCount:normalized.length,postedPaymentCount:results.filter(row=>row.updated>0).length,updatedCount:results.reduce((sum,row)=>sum+row.updated,0),notFoundCount:results.filter(row=>!row.skipped&&!collectorUsers.get(row.database)?.error&&row.billCount===0).length,mismatchCount:results.filter(row=>row.updated===0&&!row.skipped).length,ambiguousCount:0,alreadyPaidCount:results.filter(row=>row.skipped).length,skippedCount:results.filter(row=>row.skipped).length,results};
}
function sqliteEcpayPostLogs(limit=20000){const safeLimit=Math.max(1,Math.min(20000,Number(limit)||20000));return portableDb.prepare('SELECT id,batch_id batchId,created_at createdAt,status,reason,database_name database,office,account_number accountNumber,consumer_name name,bill_month billMonth,amount,date_paid datePaid,source_date_paid sourceDatePaid,source_reference sourceReference,bill_count billCount,updated_count updatedCount FROM ecpay_post_log ORDER BY id DESC LIMIT ?').all(safeLimit)}
async function ensureEcpayAuditSchema(){if(!auditEnabled)throw new Error('MySQL audit logging is disabled in Settings.');const table=`\`${ecpayAuditDatabase}\`.post_log`;await auditSqlAsync(`CREATE DATABASE IF NOT EXISTS \`${ecpayAuditDatabase}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE TABLE IF NOT EXISTS ${table} (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,batch_id VARCHAR(80) NOT NULL,created_at DATETIME(3) NOT NULL,status VARCHAR(10) NOT NULL,reason VARCHAR(255) NOT NULL,database_name VARCHAR(128) NOT NULL,office VARCHAR(80) NOT NULL,account_number VARCHAR(80) NOT NULL,consumer_name VARCHAR(255) NOT NULL,bill_month CHAR(4) NOT NULL,amount DECIMAL(15,2) NOT NULL,date_paid DATE NOT NULL,bill_count INT NOT NULL DEFAULT 0,updated_count INT NOT NULL DEFAULT 0,PRIMARY KEY(id),UNIQUE KEY uq_ecpay_batch_row(batch_id,account_number,bill_month,amount,date_paid),KEY idx_ecpay_created(created_at),KEY idx_ecpay_account(account_number),KEY idx_ecpay_status(status)) ENGINE=InnoDB; CREATE TABLE IF NOT EXISTS \`${ecpayAuditDatabase}\`.post_log_v2 (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,batch_id VARCHAR(80) NOT NULL,batch_row INT UNSIGNED NOT NULL,created_at DATETIME(3) NOT NULL,status VARCHAR(10) NOT NULL,reason VARCHAR(255) NOT NULL,database_name VARCHAR(128) NOT NULL,office VARCHAR(80) NOT NULL,account_number VARCHAR(80) NOT NULL,consumer_name VARCHAR(255) NOT NULL,bill_month CHAR(4) NOT NULL,amount DECIMAL(15,2) NOT NULL,date_paid DATE NOT NULL,bill_count INT NOT NULL DEFAULT 0,updated_count INT NOT NULL DEFAULT 0,PRIMARY KEY(id),UNIQUE KEY uq_ecpay_batch_row_v2(batch_id,batch_row),KEY idx_ecpay_created_v2(created_at),KEY idx_ecpay_account_v2(account_number),KEY idx_ecpay_status_v2(status)) ENGINE=InnoDB; CREATE TABLE IF NOT EXISTS \`${ecpayAuditDatabase}\`.post_log_v3 (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,batch_id VARCHAR(80) NOT NULL,batch_row INT UNSIGNED NOT NULL,created_at DATETIME(3) NOT NULL,status VARCHAR(10) NOT NULL,reason VARCHAR(255) NOT NULL,database_name VARCHAR(128) NOT NULL,office VARCHAR(80) NOT NULL,account_number VARCHAR(80) NOT NULL,consumer_name VARCHAR(255) NOT NULL,bill_month CHAR(4) NOT NULL,amount DECIMAL(15,2) NOT NULL,source_date_paid DATE NULL,date_paid DATE NOT NULL,source_reference VARCHAR(120) NOT NULL DEFAULT '',bill_count INT NOT NULL DEFAULT 0,updated_count INT NOT NULL DEFAULT 0,PRIMARY KEY(id),UNIQUE KEY uq_ecpay_batch_row_v3(batch_id,batch_row),KEY idx_ecpay_created_v3(created_at),KEY idx_ecpay_account_v3(account_number),KEY idx_ecpay_status_v3(status)) ENGINE=InnoDB; INSERT IGNORE INTO \`${ecpayAuditDatabase}\`.post_log_v3(batch_id,batch_row,created_at,status,reason,database_name,office,account_number,consumer_name,bill_month,amount,source_date_paid,date_paid,source_reference,bill_count,updated_count) SELECT batch_id,batch_row,created_at,status,reason,database_name,office,account_number,consumer_name,bill_month,amount,NULL,date_paid,'',bill_count,updated_count FROM \`${ecpayAuditDatabase}\`.post_log_v2; CREATE TABLE IF NOT EXISTS \`${ecpayAuditDatabase}\`.reset_state (id TINYINT UNSIGNED NOT NULL PRIMARY KEY,reset_at DATETIME(3) NOT NULL) ENGINE=InnoDB`)}
async function saveEcpayMysqlLogs(batchId,createdAt,rows,{insertOnly=false}={}){if(!rows.length)return;await ensureEcpayAuditSchema();const timestamp=createdAt.slice(0,23).replace('T',' '),values=rows.map((row,index)=>`('${escapeSql(batchId)}',${index+1},'${timestamp}','${row.updated>0?'success':row.skipped||row.status==='skipped'?'skipped':'failed'}','${escapeSql(row.reason??row.status)}','${escapeSql(row.database)}','${escapeSql(row.office)}','${escapeSql(row.accountNumber)}','${escapeSql(row.name)}','${row.billMonth}',${Number(row.totalBill).toFixed(2)},${row.sourceDatePaid?`'${row.sourceDatePaid}'`:'NULL'},'${row.datePaid}','${escapeSql(row.sourceReference)}',${Number(row.billCount)||0},${Number(row.updated)||0})`).join(',');const insert=insertOnly?'INSERT IGNORE':'INSERT';await auditSqlAsync(`${insert} INTO \`${ecpayAuditDatabase}\`.post_log_v3(batch_id,batch_row,created_at,status,reason,database_name,office,account_number,consumer_name,bill_month,amount,source_date_paid,date_paid,source_reference,bill_count,updated_count) VALUES ${values}${insertOnly?'':` AS new ON DUPLICATE KEY UPDATE status=new.status,reason=new.reason,source_date_paid=new.source_date_paid,date_paid=new.date_paid,source_reference=new.source_reference,bill_count=new.bill_count,updated_count=new.updated_count`}`)}
const compromiseAgreementTable='compromise_agreement_v3',compromiseInstallmentTable='compromise_installment_v3',compromisePaymentTable='compromise_payment_v3',compromiseInstallmentPaymentTable='compromise_installment_payment_v3';
async function ensureCompromiseAgreementSchema(){if(!auditEnabled)throw new Error('MySQL 8.4 storage is disabled in Database Settings.');const agreements=`\`${ecpayAuditDatabase}\`.${compromiseAgreementTable}`,installments=`\`${ecpayAuditDatabase}\`.${compromiseInstallmentTable}`,payments=`\`${ecpayAuditDatabase}\`.${compromisePaymentTable}`,allocations=`\`${ecpayAuditDatabase}\`.${compromiseInstallmentPaymentTable}`;await auditSqlAsync(`CREATE TABLE IF NOT EXISTS ${agreements} (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,database_name VARCHAR(128) NOT NULL,account_number VARCHAR(80) NOT NULL,consumer_name VARCHAR(255) NOT NULL,terms VARCHAR(1000) NOT NULL,installment_count SMALLINT UNSIGNED NOT NULL,first_due_date DATE NOT NULL,promised_amount DECIMAL(15,2) NOT NULL,due_date DATE NOT NULL,remarks VARCHAR(1000) NOT NULL,created_at DATETIME(3) NOT NULL,PRIMARY KEY(id),KEY idx_compromise_account_v3(database_name,account_number),KEY idx_compromise_due_v3(due_date)) ENGINE=InnoDB; CREATE TABLE IF NOT EXISTS ${installments} (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,agreement_id BIGINT UNSIGNED NOT NULL,installment_no SMALLINT UNSIGNED NOT NULL,due_date DATE NOT NULL,scheduled_amount DECIMAL(15,2) NOT NULL,PRIMARY KEY(id),UNIQUE KEY uq_compromise_installment_v3(agreement_id,installment_no),KEY idx_compromise_installment_due_v3(due_date)) ENGINE=InnoDB; CREATE TABLE IF NOT EXISTS ${payments} (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,agreement_id BIGINT UNSIGNED NOT NULL,amount DECIMAL(15,2) NOT NULL,payment_date DATE NOT NULL,remarks VARCHAR(1000) NOT NULL,created_at DATETIME(3) NOT NULL,PRIMARY KEY(id),KEY idx_compromise_payment_agreement_v3(agreement_id),KEY idx_compromise_payment_date_v3(payment_date)) ENGINE=InnoDB; CREATE TABLE IF NOT EXISTS ${allocations} (payment_id BIGINT UNSIGNED NOT NULL,installment_id BIGINT UNSIGNED NOT NULL,amount DECIMAL(15,2) NOT NULL,PRIMARY KEY(payment_id,installment_id),KEY idx_compromise_allocation_installment_v3(installment_id)) ENGINE=InnoDB`)}
async function ensureEcpayQueryAuditSchema(){await ensureEcpayAuditSchema();await auditSqlAsync(`CREATE TABLE IF NOT EXISTS \`${ecpayAuditDatabase}\`.query_builder_audit (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,batch_id VARCHAR(80) NOT NULL,generated_at DATETIME(3) NOT NULL,database_scope VARCHAR(255) NOT NULL,bill_month CHAR(4) NOT NULL,current_date_paid DATE NULL,current_or VARCHAR(80) NOT NULL DEFAULT '',current_collector_code VARCHAR(80) NOT NULL DEFAULT '',new_date_paid DATE NULL,new_or VARCHAR(80) NOT NULL DEFAULT '',new_collector_code VARCHAR(80) NOT NULL DEFAULT '',status VARCHAR(40) NOT NULL,query_text LONGTEXT NOT NULL,PRIMARY KEY(id),UNIQUE KEY uq_query_builder_batch(batch_id),KEY idx_query_builder_generated(generated_at),KEY idx_query_builder_month(bill_month)) ENGINE=InnoDB`)}
async function ensureEcpayQueryExecutionAuditSchema(){await ensureEcpayQueryAuditSchema();await auditSqlAsync(`CREATE TABLE IF NOT EXISTS \`${ecpayAuditDatabase}\`.query_builder_execution_audit (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,batch_id VARCHAR(80) NOT NULL,executed_at DATETIME(3) NOT NULL,status VARCHAR(20) NOT NULL,database_scope VARCHAR(255) NOT NULL,rows_changed INT NOT NULL DEFAULT 0,result_json LONGTEXT NOT NULL,error_message VARCHAR(1000) NOT NULL DEFAULT '',PRIMARY KEY(id),KEY idx_query_execution_batch(batch_id),KEY idx_query_execution_time(executed_at)) ENGINE=InnoDB; CREATE TABLE IF NOT EXISTS \`${ecpayAuditDatabase}\`.query_builder_execution_detail (id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,batch_id VARCHAR(80) NOT NULL,status VARCHAR(20) NOT NULL,database_name VARCHAR(128) NOT NULL,office VARCHAR(80) NOT NULL,bill_entry BIGINT NOT NULL,account_number VARCHAR(80) NOT NULL,bill_month CHAR(4) NOT NULL,old_or_collection VARCHAR(80) NOT NULL DEFAULT '',new_or_collection VARCHAR(80) NOT NULL DEFAULT '',old_date_paid DATE NULL,new_date_paid DATE NULL,old_collector_code VARCHAR(80) NOT NULL DEFAULT '',new_collector_code VARCHAR(80) NOT NULL DEFAULT '',created_at DATETIME(3) NOT NULL,PRIMARY KEY(id),UNIQUE KEY uq_query_execution_detail(batch_id,database_name,bill_entry),KEY idx_query_execution_account(account_number),KEY idx_query_execution_detail_status(status)) ENGINE=InnoDB`)}
async function saveEcpayQueryAudit(input){const clean=value=>String(value??'').trim(),batchId=clean(input.batchId),databaseScope=clean(input.databaseScope),billMonth=clean(input.billMonth),currentDatePaid=clean(input.currentDatePaid),currentOr=clean(input.currentOr),currentCollectorCode=clean(input.currentCollectorCode),newDatePaid=clean(input.newDatePaid),newOr=clean(input.newOr),newCollectorCode=clean(input.newCollectorCode),queryText=String(input.queryText??'');if(!/^ECPAY-CORR-\d{10,}$/.test(batchId)||databaseScope.length<1||databaseScope.length>255||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||queryText.length<1||queryText.length>500000)throw new Error('Invalid query-builder audit payload.');for(const date of [currentDatePaid,newDatePaid])if(date&&!/^\d{4}-\d{2}-\d{2}$/.test(date))throw new Error('Invalid audit date.');for(const value of [currentOr,currentCollectorCode,newOr,newCollectorCode])if(value.length>80)throw new Error('Audit value is too long.');await ensureEcpayQueryAuditSchema();await auditSqlAsync(`INSERT INTO \`${ecpayAuditDatabase}\`.query_builder_audit(batch_id,generated_at,database_scope,bill_month,current_date_paid,current_or,current_collector_code,new_date_paid,new_or,new_collector_code,status,query_text) VALUES('${escapeSql(batchId)}',NOW(3),'${escapeSql(databaseScope)}','${billMonth}',${currentDatePaid?`'${currentDatePaid}'`:'NULL'},'${escapeSql(currentOr)}','${escapeSql(currentCollectorCode)}',${newDatePaid?`'${newDatePaid}'`:'NULL'},'${escapeSql(newOr)}','${escapeSql(newCollectorCode)}','generated_not_executed_by_app','${escapeSql(queryText)}') AS new ON DUPLICATE KEY UPDATE database_scope=new.database_scope,bill_month=new.bill_month,current_date_paid=new.current_date_paid,current_or=new.current_or,current_collector_code=new.current_collector_code,new_date_paid=new.new_date_paid,new_or=new.new_or,new_collector_code=new.new_collector_code,status=new.status,query_text=new.query_text`);return{ok:true,batchId,status:'generated_not_executed_by_app',storage:'mysql',database:ecpayAuditDatabase}}
async function ecpayQueryAudits(limit=200){const safeLimit=Math.max(1,Math.min(1000,Number(limit)||200));await ensureEcpayQueryExecutionAuditSchema();return{storage:'mysql',database:ecpayAuditDatabase,rows:parse(await auditSqlAsync(`SELECT id,batch_id,DATE_FORMAT(generated_at,'%Y-%m-%dT%H:%i:%s.%fZ'),database_scope,bill_month,COALESCE(DATE_FORMAT(current_date_paid,'%Y-%m-%d'),''),current_or,current_collector_code,COALESCE(DATE_FORMAT(new_date_paid,'%Y-%m-%d'),''),new_or,new_collector_code,status,query_text FROM \`${ecpayAuditDatabase}\`.query_builder_audit ORDER BY id DESC LIMIT ${safeLimit}`),['id','batchId','generatedAt','databaseScope','billMonth','currentDatePaid','currentOr','currentCollectorCode','newDatePaid','newOr','newCollectorCode','status','queryText']).map(row=>num(row,['id']))}}
function normalizeEcpayCorrection(input){const clean=value=>String(value??'').trim(),database=clean(input.database),billMonth=clean(input.billMonth),currentDatePaid=clean(input.currentDatePaid),currentOr=clean(input.currentOr),currentCollectorCode=clean(input.currentCollectorCode),newDatePaid=clean(input.newDatePaid),newOr=clean(input.newOr),newCollectorCode=clean(input.newCollectorCode),batchId=clean(input.batchId),selected=database==='all'?databases:databases.filter(item=>item.database===database);if(!selected.length||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||(!currentDatePaid&&!currentOr)||(!newDatePaid&&!newOr&&!newCollectorCode))throw new Error('Choose a valid office and bill month, match a current date or OR, and enter a replacement value.');for(const date of [currentDatePaid,newDatePaid])if(date&&!/^\d{4}-\d{2}-\d{2}$/.test(date))throw new Error('Choose a valid correction date.');for(const value of [currentOr,newOr])if(value&&!/^[A-Za-z0-9._\/-]{1,80}$/.test(value))throw new Error('The OR value contains invalid characters.');for(const value of [currentCollectorCode,newCollectorCode])if(value&&!/^[A-Za-z0-9_-]{1,80}$/.test(value))throw new Error('The collector code contains invalid characters.');if(batchId&&!/^ECPAY-CORR-\d{10,}$/.test(batchId))throw new Error('Invalid correction audit batch.');return{database,billMonth,currentDatePaid,currentOr,currentCollectorCode,newDatePaid,newOr,newCollectorCode,batchId,selected}}
function ecpayCorrectionWhere(item,value){const transactionFilters=(alias)=>[value.currentDatePaid&&`${alias}.date_paid='${value.currentDatePaid}'`,value.currentOr&&`${alias}.ORCollection='${escapeSql(value.currentOr)}'`,value.currentCollectorCode&&`CAST(${alias}.collector_code AS CHAR)='${escapeSql(value.currentCollectorCode)}'`].filter(Boolean),ecpayUser=alias=>`EXISTS (SELECT 1 FROM \`${item.database}\`.tblusers ecpay_user WHERE CAST(ecpay_user.userid AS CHAR)=CAST(${alias}.collector_code AS CHAR) AND LOWER(TRIM(COALESCE(ecpay_user.username,'')))='ecpay')`,current=["UPPER(TRIM(COALESCE(cb.flag_paid,'')))='Y'",`cb.AccountNumber=bh.AccountNumber`,`cb.BillMonth='${value.billMonth}'`,...transactionFilters('cb'),ecpayUser('cb')].join(' AND ');return["UPPER(TRIM(COALESCE(bh.flag_paid,'')))='Y'",...transactionFilters('bh'),ecpayUser('bh'),`EXISTS (SELECT 1 FROM \`${item.database}\`.billhistory cb WHERE ${current})`].join(' AND ')}
function ecpayCorrectionUpdate(item,value,set){const filters=alias=>[value.currentDatePaid&&`${alias}.date_paid='${value.currentDatePaid}'`,value.currentOr&&`${alias}.ORCollection='${escapeSql(value.currentOr)}'`,value.currentCollectorCode&&`CAST(${alias}.collector_code AS CHAR)='${escapeSql(value.currentCollectorCode)}'`].filter(Boolean),conditions=["UPPER(TRIM(COALESCE(bh.flag_paid,'')))='Y'",...filters('bh'),"UPPER(TRIM(COALESCE(cb.flag_paid,'')))='Y'",`cb.BillMonth='${value.billMonth}'`,...filters('cb')].join(' AND ');return`UPDATE \`${item.database}\`.billhistory bh INNER JOIN \`${item.database}\`.tblusers eu_outer ON CAST(eu_outer.userid AS CHAR)=CAST(bh.collector_code AS CHAR) AND LOWER(TRIM(COALESCE(eu_outer.username,'')))='ecpay' INNER JOIN \`${item.database}\`.billhistory cb ON cb.AccountNumber=bh.AccountNumber INNER JOIN \`${item.database}\`.tblusers eu_current ON CAST(eu_current.userid AS CHAR)=CAST(cb.collector_code AS CHAR) AND LOWER(TRIM(COALESCE(eu_current.username,'')))='ecpay' SET ${set} WHERE ${conditions}`}
async function previewEcpayCorrection(input){const value=normalizeEcpayCorrection(input),rows=await Promise.all(value.selected.map(async item=>{const output=await sqlAsync(item.database,`SELECT COUNT(*),COALESCE(SUM(bh.TotalBill),0) FROM billhistory bh WHERE ${ecpayCorrectionWhere(item,value)}`),row=parse(output,['count','amount'])[0]??{count:0,amount:0};return{database:item.database,office:item.label,count:Number(row.count),amount:Number(row.amount)}}));return{ok:true,batchId:value.batchId,rows,totals:{count:rows.reduce((sum,row)=>sum+row.count,0),amount:rows.reduce((sum,row)=>sum+row.amount,0)}}}
async function executeEcpayCorrection(input){const value=normalizeEcpayCorrection(input);if(!value.batchId)throw new Error('Build and audit the query before direct execution.');await ensureEcpayQueryExecutionAuditSchema();const generated=String(await auditSqlAsync(`SELECT COUNT(*) FROM \`${ecpayAuditDatabase}\`.query_builder_audit WHERE batch_id='${escapeSql(value.batchId)}'`)).trim();if(generated!=='1')throw new Error('The MySQL 8.4 generated-query audit was not found.');try{if(value.newCollectorCode)for(const item of value.selected){const found=String(await sqlAsync(item.database,`SELECT COUNT(*) FROM tblusers WHERE CAST(userid AS CHAR)='${escapeSql(value.newCollectorCode)}'`)).trim();if(found!=='1')throw new Error(`Collector code ${value.newCollectorCode} was not found exactly once in ${item.label}.`)}const preview=await previewEcpayCorrection(value),expected=Number(input.expectedCount);if(!Number.isSafeInteger(expected)||expected<1||preview.totals.count!==expected)throw new Error(`The live match count is ${preview.totals.count}, not the approved ${expected}. Preview again before executing.`);const detailRows=[];for(const item of value.selected){const rows=parse(await sqlAsync(item.database,`SELECT bh.Entry,bh.AccountNumber,bh.BillMonth,COALESCE(bh.ORCollection,''),COALESCE(DATE_FORMAT(bh.date_paid,'%Y-%m-%d'),''),COALESCE(CAST(bh.collector_code AS CHAR),'') FROM billhistory bh WHERE ${ecpayCorrectionWhere(item,value)} ORDER BY bh.Entry`),['entry','accountNumber','billMonth','oldOr','oldDate','oldCollector']);for(const row of rows)detailRows.push({...row,database:item.database,office:item.label,newOr:value.newOr||row.oldOr,newDate:value.newDatePaid||row.oldDate,newCollector:value.newCollectorCode||row.oldCollector})}if(detailRows.length!==expected)throw new Error(`Audit preparation found ${detailRows.length} rows instead of the approved ${expected}. Preview again.`);const detailValues=detailRows.map(row=>`('${escapeSql(value.batchId)}','planned','${escapeSql(row.database)}','${escapeSql(row.office)}',${Number(row.entry)},'${escapeSql(row.accountNumber)}','${escapeSql(row.billMonth)}','${escapeSql(row.oldOr)}','${escapeSql(row.newOr)}',${row.oldDate?`'${row.oldDate}'`:'NULL'},${row.newDate?`'${row.newDate}'`:'NULL'},'${escapeSql(row.oldCollector)}','${escapeSql(row.newCollector)}',NOW(3))`).join(',');await auditSqlAsync(`INSERT INTO \`${ecpayAuditDatabase}\`.query_builder_execution_detail(batch_id,status,database_name,office,bill_entry,account_number,bill_month,old_or_collection,new_or_collection,old_date_paid,new_date_paid,old_collector_code,new_collector_code,created_at) VALUES ${detailValues} AS new ON DUPLICATE KEY UPDATE status='planned',old_or_collection=new.old_or_collection,new_or_collection=new.new_or_collection,old_date_paid=new.old_date_paid,new_date_paid=new.new_date_paid,old_collector_code=new.old_collector_code,new_collector_code=new.new_collector_code`);const set=[value.newOr&&`bh.ORCollection='${escapeSql(value.newOr)}'`,value.newDatePaid&&`bh.date_paid='${value.newDatePaid}'`,value.newCollectorCode&&`bh.collector_code='${escapeSql(value.newCollectorCode)}'`].filter(Boolean).join(','),statements=['START TRANSACTION'];for(const item of value.selected){statements.push(ecpayCorrectionUpdate(item,value,set));statements.push(`SELECT '${escapeSql(item.database)}',ROW_COUNT()`)}statements.push('COMMIT');const results=parse(await sqlAsync(value.selected[0].database,statements.join(';')),['database','rowsChanged']).map(row=>({...row,rowsChanged:Number(row.rowsChanged)})),changed=results.reduce((sum,row)=>sum+row.rowsChanged,0);if(changed!==expected)throw new Error(`Execution changed ${changed} rows instead of the approved ${expected}.`);await auditSqlAsync(`INSERT INTO \`${ecpayAuditDatabase}\`.query_builder_execution_audit(batch_id,executed_at,status,database_scope,rows_changed,result_json,error_message) VALUES('${escapeSql(value.batchId)}',NOW(3),'success','${escapeSql(value.selected.map(item=>item.database).join(','))}',${changed},'${escapeSql(JSON.stringify(results))}',''); UPDATE \`${ecpayAuditDatabase}\`.query_builder_execution_detail SET status='success' WHERE batch_id='${escapeSql(value.batchId)}'; UPDATE \`${ecpayAuditDatabase}\`.query_builder_audit SET status='executed_by_app' WHERE batch_id='${escapeSql(value.batchId)}'`);return{ok:true,batchId:value.batchId,rowsChanged:changed,results,storage:'mysql',auditDatabase:ecpayAuditDatabase}}catch(error){await auditSqlAsync(`INSERT INTO \`${ecpayAuditDatabase}\`.query_builder_execution_audit(batch_id,executed_at,status,database_scope,rows_changed,result_json,error_message) VALUES('${escapeSql(value.batchId)}',NOW(3),'failed','${escapeSql(value.selected.map(item=>item.database).join(','))}',0,'[]','${escapeSql(String(error.message||error).slice(0,1000))}'); UPDATE \`${ecpayAuditDatabase}\`.query_builder_execution_detail SET status='failed' WHERE batch_id='${escapeSql(value.batchId)}' AND status='planned'`);throw error}}
async function migrateSqliteEcpayLogs(){const groups=new Map();for(const row of sqliteEcpayPostLogs(2000)){const batch=groups.get(row.batchId)??[];batch.push(row);groups.set(row.batchId,batch)}for(const [batchId,batchRows] of groups){batchRows.sort((a,b)=>a.id-b.id);await saveEcpayMysqlLogs(batchId,batchRows[0].createdAt,batchRows.map(row=>({...row,totalBill:row.amount,updated:row.updatedCount})),{insertOnly:true})}}
async function ecpayPostLogs(limit=20000){const safeLimit=Math.max(1,Math.min(20000,Number(limit)||20000));try{await ensureEcpayAuditSchema();const output=await auditSqlAsync(`SELECT id,batch_id,DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s.%fZ'),status,reason,database_name,office,account_number,consumer_name,bill_month,amount,COALESCE(DATE_FORMAT(source_date_paid,'%Y-%m-%d'),''),DATE_FORMAT(date_paid,'%Y-%m-%d'),source_reference,bill_count,updated_count FROM \`${ecpayAuditDatabase}\`.post_log_v3 WHERE created_at>COALESCE((SELECT reset_at FROM \`${ecpayAuditDatabase}\`.reset_state WHERE id=1),'1000-01-01') ORDER BY id DESC LIMIT ${safeLimit}`);const mysqlRows=parse(output,['id','batchId','createdAt','status','reason','database','office','accountNumber','name','billMonth','amount','sourceDatePaid','datePaid','sourceReference','billCount','updatedCount']).map(row=>num(row,['id','amount','billCount','updatedCount'])),sqliteRows=sqliteEcpayPostLogs(safeLimit),key=row=>[row.batchId,row.database,row.accountNumber,row.billMonth,Number(row.amount||0).toFixed(2),row.datePaid].join('|'),byKey=new Map;for(const row of sqliteRows)byKey.set(key(row),row);for(const row of mysqlRows)byKey.set(key(row),row);const rows=[...byKey.values()].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))||Number(b.id||0)-Number(a.id||0)).slice(0,safeLimit);return{storage:'mysql + local history',database:ecpayAuditDatabase,serverVersion:'8.4',rows}}catch(error){console.error('Unable to read ECPay MySQL logs; using SQLite fallback:',error);return{storage:'sqlite',database:'reporting_cache.sqlite',rows:sqliteEcpayPostLogs(safeLimit)}}}
function ecpayMonthOrder(month){return`(CAST(RIGHT(${month},2) AS UNSIGNED)*12+CAST(LEFT(${month},2) AS UNSIGNED))`}
function ecpayRepostKey(row){return`${row.database}|${row.accountNumber}|${row.billMonth}|${Number(row.amount).toFixed(2)}`}
async function ecpayNewerReadingRepostPreview(batchId,failedRowIds){
  if(!/^[A-Za-z0-9_-]{8,80}$/.test(batchId))throw new Error('Select a valid ECPay transaction.');
  if(!Array.isArray(failedRowIds)||!failedRowIds.length||failedRowIds.length>5000)throw new Error('Select the failed rows from this transaction before checking eligibility.');
  const requestedIds=new Set(failedRowIds.map(value=>String(value)));if(requestedIds.size!==failedRowIds.length||[...requestedIds].some(value=>!/^\d+$/.test(value)))throw new Error('The selected failed rows are invalid. Refresh transaction status and try again.');
  const logs=(await ecpayPostLogs(5000)).rows.filter(row=>row.batchId===batchId);
  if(!logs.length)throw new Error('Transaction was not found in the available ECPay log.');
  const failed=logs.filter(row=>row.status==='failed'&&requestedIds.has(String(row.id)));if(failed.length!==requestedIds.size)throw new Error('The selected rows are no longer failed rows in this transaction. Refresh transaction status and try again.');
  if(!failed.length)throw new Error('This transaction has no failed rows to repost.');
  const candidates=failed.filter(row=>/^amount mismatch \(unpaid \d+(?:\.\d{1,2})?\)$/.test(row.reason));
  const eligible=[];
  const results=await Promise.all(candidates.map(async row=>{
    const loggedTotal=Number(row.reason.match(/unpaid (\d+(?:\.\d{1,2})?)\)$/)?.[1]);
    const targetOrder=Number(row.billMonth.slice(2))*12+Number(row.billMonth.slice(0,2));
    const order=ecpayMonthOrder('BillMonth'),identity=`AccountNumber='${escapeSql(row.accountNumber)}'${ecpayNonBapaClause}${ecpayAreaClause(row.database)}`;
    const sql=`SELECT COALESCE(SUM(IF(${order}<=${targetOrder},TotalBill,0)),0),COALESCE(SUM(IF(BillMonth='${row.billMonth}',1,0)),0),COALESCE(SUM(IF(${order}>${targetOrder} AND TotalBill>0,1,0)),0),COALESCE(SUM(IF(${order}>${targetOrder},TotalBill,0)),0),COALESCE(SUM(TotalBill),0),COUNT(*) FROM billhistory WHERE ${identity} AND UPPER(TRIM(COALESCE(flag_paid,'')))<>'Y' AND COALESCE(TotalBill,0)>0 AND BillMonth REGEXP '^(0[1-9]|1[0-2])[0-9]{2}$'`;
    const summary=parse(await sqlAsync(row.database,sql),['olderTotal','targetCount','newerCount','newerTotal','fullTotal','billCount'])[0]??{};
    const olderTotal=Number(summary.olderTotal||0),targetCount=Number(summary.targetCount||0),newerCount=Number(summary.newerCount||0),newerTotal=Number(summary.newerTotal||0),fullTotal=Number(summary.fullTotal||0),billCount=Number(summary.billCount||0);
    const matchesOlder=Math.abs(olderTotal-Number(row.amount))<0.005,matchesLogged=Math.abs(fullTotal-loggedTotal)<0.005&&Math.abs(olderTotal+newerTotal-fullTotal)<0.005;
    const isEligible=matchesOlder&&matchesLogged&&targetCount===1&&newerCount>0&&newerTotal>0&&fullTotal>olderTotal;
    const reason=isEligible?'Older unpaid bills exactly match the failed payment; newer unpaid bill month(s) account for the full mismatch.':targetCount!==1?'The original bill month is not exactly one unpaid bill; it may already be paid or changed.':newerCount<1?'No newer unpaid bill month explains this mismatch.':!matchesOlder?'The payment no longer exactly matches unpaid bills through the original bill month.':!matchesLogged?'The live total no longer matches the unpaid amount recorded by the failed transaction.':'The newer bill amount does not fully explain the mismatch.';
    const result={key:ecpayRepostKey(row),accountNumber:row.accountNumber,name:row.name,office:row.office,billMonth:row.billMonth,amount:Number(row.amount),olderBillCount:billCount-newerCount,newerBillCount:newerCount,newerTotal,currentUnpaidTotal:fullTotal,eligible:isEligible,reason};
    if(isEligible)eligible.push({...row,...result,loggedTotal});
    return result;
  }));
  const unsupported=failed.filter(row=>!/^amount mismatch \(unpaid \d+(?:\.\d{1,2})?\)$/.test(row.reason)).map(row=>({key:ecpayRepostKey(row),accountNumber:row.accountNumber,name:row.name,office:row.office,billMonth:row.billMonth,amount:Number(row.amount),eligible:false,reason:'This failure type is not eligible for the newer-reading repost.'}));
  return{batchId,eligible,blocked:[...results.filter(row=>!row.eligible),...unsupported],eligibleAmount:eligible.reduce((sum,row)=>sum+Number(row.amount),0)};
}
async function repostEcpayNewerReadingRows(batchId,failedRowIds,expectedRowIds){
  if(!Array.isArray(expectedRowIds)||!expectedRowIds.length||expectedRowIds.length>5000)throw new Error('Preview eligible rows before reposting.');
  const preview=await ecpayNewerReadingRepostPreview(batchId,failedRowIds),currentIds=preview.eligible.map(row=>String(row.id)).sort(),approved=[...new Set(expectedRowIds.map(String))].sort();
  if(currentIds.length!==approved.length||currentIds.some((id,index)=>id!==approved[index]))throw new Error('Eligibility changed since preview. Refresh the preview before reposting.');
  const selectedIds=new Set(failedRowIds.map(String)),approvedIds=new Set(approved);
  const rows=(await ecpayPostLogs(5000)).rows.filter(row=>row.batchId===batchId&&row.status==='failed'&&selectedIds.has(String(row.id))&&approvedIds.has(String(row.id))).map(row=>({...row,key:ecpayRepostKey(row),loggedTotal:Number(row.reason.match(/unpaid (\d+(?:\.\d{1,2})?)\)$/)?.[1])}));
  if(rows.length!==approved.length)throw new Error('The selected failed rows changed. Refresh the preview before reposting.');
  const collectorUsers=await ecpayCollectorUsers(rows.map(row=>row.database));
  for(const row of rows){const m=row.reason.match(/;\s*([A-Za-z0-9._/-]{1,80})\s*$/);row.orCollection=m?.[1]||ecpayOrCollection(row.datePaid);}
  const statements=['START TRANSACTION'];
  for(let index=0;index<rows.length;index++){
    const row=rows[index],collector=collectorUsers.get(row.database);
    if(collector?.error)throw new Error(`${row.office}: ${collector.error}. No rows were reposted.`);
    const table=`\`${row.database}\`.billhistory`,order=ecpayMonthOrder('BillMonth'),targetOrder=Number(row.billMonth.slice(2))*12+Number(row.billMonth.slice(0,2)),identity=`AccountNumber='${escapeSql(row.accountNumber)}'${ecpayNonBapaClause}${ecpayAreaClause(row.database)}`,unpaid=`${identity} AND UPPER(TRIM(COALESCE(flag_paid,'')))<>'Y' AND COALESCE(TotalBill,0)>0 AND BillMonth REGEXP '^(0[1-9]|1[0-2])[0-9]{2}$'`,older=`${unpaid} AND ${order}<=${targetOrder}`,amount=Number(row.amount).toFixed(2),loggedTotal=Number(row.loggedTotal).toFixed(2),whereTotal=`SELECT COALESCE(SUM(IF(${order}<=${targetOrder},TotalBill,0)),0) older_total,SUM(IF(BillMonth='${row.billMonth}',1,0)) target_count,SUM(IF(${order}>${targetOrder} AND TotalBill>0,1,0)) newer_count,COALESCE(SUM(TotalBill),0) full_total FROM ${table} WHERE ${unpaid}`;
    statements.push(`UPDATE ${table} SET flag_paid='Y',date_paid='${row.datePaid}',collector_code='${escapeSql(collector.userid)}',ORCollection='${escapeSql(row.orCollection)}' WHERE ${older} AND EXISTS (SELECT 1 FROM (${whereTotal}) repost_match WHERE ABS(older_total-${amount})<0.005 AND target_count=1 AND newer_count>0 AND ABS(full_total-${loggedTotal})<0.005 AND full_total>older_total)`);
    statements.push(`SELECT ${index},ROW_COUNT()`);
  }
  statements.push('COMMIT');
  const values=String(await sqlAsync(databases[0].database,statements.join(';'))).split(/\r?\n/).filter(Boolean).map(line=>line.split('\t').map(Number));
  const createdAt=new Date().toISOString(),newBatchId=`${createdAt.replace(/[-:.TZ]/g,'')}-${Math.random().toString(36).slice(2,10)}`,results=rows.map((row,index)=>{const updated=values[index]?.[1]??0,collector=collectorUsers.get(row.database);return{...row,updated,billCount:row.olderBillCount,status:updated>0?`reposted ${updated} older bill${updated===1?'':'s'} as ECPay user ${collector.userid}; ${row.orCollection}; newer bills left unpaid`:'failed: eligibility changed before update; preview again',office:row.office,totalBill:row.amount}});
  const insertLog=portableDb.prepare('INSERT INTO ecpay_post_log(batch_id,created_at,status,reason,database_name,office,account_number,consumer_name,bill_month,amount,date_paid,bill_count,updated_count,source_date_paid,source_reference) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  try{portableDb.exec('BEGIN');for(const row of results)insertLog.run(newBatchId,createdAt,row.updated>0?'success':'failed',row.status,row.database,row.office,row.accountNumber,row.name,row.billMonth,row.amount,row.datePaid,row.billCount,row.updated,row.sourceDatePaid,row.sourceReference);portableDb.exec('COMMIT')}catch(error){portableDb.exec('ROLLBACK');console.error('Unable to save ECPay SQLite repost audit log:',error)}
  let mysqlLogSaved=true;try{await saveEcpayMysqlLogs(newBatchId,createdAt,results)}catch(error){mysqlLogSaved=false;console.error('Unable to save ECPay MySQL repost log:',error)}
  return{batchId:newBatchId,sourceBatchId:batchId,requestedCount:results.length,postedCount:results.filter(row=>row.updated>0).length,updatedCount:results.reduce((sum,row)=>sum+Number(row.updated||0),0),mysqlLogSaved,results};
}
async function annotatePaidEcpayFailures(rows){
  const orByBatchDate=new Map();
  for(const row of rows){if(row.status!=='success')continue;const match=row.reason.match(/;\s*([A-Za-z0-9._/-]{1,80})\s*$/);if(!match)continue;const key=`${row.batchId}|${row.datePaid}`,known=orByBatchDate.get(key)??new Set;known.add(match[1]);orByBatchDate.set(key,known)}
  const candidates=rows.filter(row=>row.status==='failed'&&row.reason.startsWith('amount mismatch (unpaid ')&&orByBatchDate.get(`${row.batchId}|${row.datePaid}`)?.size===1);
  const groups=new Map();for(const row of candidates){const group=groups.get(row.database)??[];group.push(row);groups.set(row.database,group)}
  for(const[database,items]of groups){
    const unique=[...new Map(items.map(row=>[`${row.accountNumber}|${row.billMonth}`,row])).values()];
    for(let offset=0;offset<unique.length;offset+=200){
      const chunk=unique.slice(offset,offset+200),pairFilter=chunk.map(row=>`(bh.AccountNumber='${escapeSql(row.accountNumber)}' AND bh.BillMonth='${row.billMonth}')`).join(' OR '),area=ecpayAreaClause(database).replaceAll('Area','bh.Area'),nonBapa=ecpayNonBapaClause.replaceAll('RateCode','bh.RateCode');
      const sql=`SELECT bh.AccountNumber,bh.BillMonth,UPPER(TRIM(COALESCE(bh.flag_paid,''))),COALESCE(DATE_FORMAT(bh.date_paid,'%Y-%m-%d'),''),COALESCE(bh.ORCollection,''),LOWER(TRIM(COALESCE(u.username,''))) FROM billhistory bh LEFT JOIN tblusers u ON CAST(u.userid AS CHAR)=CAST(bh.collector_code AS CHAR) WHERE (${pairFilter})${nonBapa}${area}`;
      const bills=parse(await sqlAsync(database,sql),['accountNumber','billMonth','flagPaid','datePaid','orCollection','collectorUsername']);
      for(const row of items.filter(item=>chunk.some(candidate=>candidate.accountNumber===item.accountNumber&&candidate.billMonth===item.billMonth))){
        const ors=orByBatchDate.get(`${row.batchId}|${row.datePaid}`),expectedOr=ors?.size===1?[...ors][0]:'';
        const matches=bills.filter(bill=>bill.accountNumber===row.accountNumber&&bill.billMonth===row.billMonth&&bill.flagPaid==='Y'&&bill.datePaid===row.datePaid&&bill.orCollection===expectedOr&&bill.collectorUsername==='ecpay');
        if(matches.length===1){row.originalStatus='failed';row.status='resolved';row.remark=`Already paid in billing on ${row.datePaid} with matching ECPay OR ${expectedOr}; no repost needed.`}
      }
    }
  }
  return rows;
}
async function ecpayCollectionReport(from,to){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to)||from>to)throw new Error('Select a valid collection date range.');
  const keys=['actualPaymentDate','postedDate','office','billMonth','payments','billsUpdated','amount'];let storage='mysql',rows;
  try{await ensureEcpayAuditSchema();rows=parse(await auditSqlAsync(`SELECT COALESCE(DATE_FORMAT(source_date_paid,'%Y-%m-%d'),''),DATE_FORMAT(date_paid,'%Y-%m-%d'),office,bill_month,COUNT(*),SUM(updated_count),SUM(amount) FROM \`${ecpayAuditDatabase}\`.post_log_v3 WHERE created_at>COALESCE((SELECT reset_at FROM \`${ecpayAuditDatabase}\`.reset_state WHERE id=1),'1000-01-01') AND status='success' AND date_paid BETWEEN '${from}' AND '${to}' GROUP BY source_date_paid,date_paid,office,bill_month ORDER BY date_paid,source_date_paid,office,bill_month`),keys).map(row=>num(row,['payments','billsUpdated','amount']))}
  catch(error){console.error('Unable to load ECPay MySQL collection report; using SQLite fallback:',error);storage='sqlite';rows=portableDb.prepare("SELECT source_date_paid actualPaymentDate,date_paid postedDate,office,bill_month billMonth,COUNT(*) payments,SUM(updated_count) billsUpdated,SUM(amount) amount FROM ecpay_post_log WHERE status='success' AND date_paid BETWEEN ? AND ? GROUP BY source_date_paid,date_paid,office,bill_month ORDER BY date_paid,source_date_paid,office,bill_month").all(from,to)}
  return{from,to,storage,rows,totals:{payments:rows.reduce((sum,row)=>sum+Number(row.payments||0),0),billsUpdated:rows.reduce((sum,row)=>sum+Number(row.billsUpdated||0),0),amount:rows.reduce((sum,row)=>sum+Number(row.amount||0),0)}};
}
async function cnplAccounts(filters){const selected=filters.database==='all'?databases:databases.filter(item=>item.database===filters.database),sources=filters.source==='all'?[['Regular','master'],['BAPA Individual','master_bi']]:filters.source==='regular'?[['Regular','master']]:[['BAPA Individual','master_bi']],status=filters.connStatus==='all'?'':` AND UPPER(COALESCE(ConnStatus,''))='${filters.connStatus}'`,term=String(filters.search||'').trim(),search=term?` AND (AccountNumber LIKE '%${escapeSql(term)}%' OR Name LIKE '%${escapeSql(term)}%' OR Address LIKE '%${escapeSql(term)}%')`:'',groups=await Promise.all(selected.flatMap(office=>sources.map(async([source,master])=>parse(await sqlAsync(office.database,`SELECT Code,AccountNumber,Name,Address,Area,Book,Sequence,RateCode,OCCode1,OCAmount1,COALESCE(ConnStatus,'') FROM ${master} WHERE OCCode1 IN ('CNPL','CNPL 1','CNPL 2')${status}${search} ORDER BY Area,Book,Sequence,AccountNumber LIMIT 10000`),['code','accountNumber','name','address','area','book','sequence','rateCode','ocCode1','ocAmount1','connStatus']).map(row=>({office:office.label,database:office.database,source,...num(row,['ocAmount1'])}))))),rows=groups.flat().sort((a,b)=>a.office.localeCompare(b.office)||a.source.localeCompare(b.source)||String(a.area).localeCompare(String(b.area),undefined,{numeric:true})||String(a.book).localeCompare(String(b.book),undefined,{numeric:true})||String(a.sequence).localeCompare(String(b.sequence),undefined,{numeric:true}));return{generatedAt:new Date().toISOString(),filters,limited:groups.some(group=>group.length===10000),rows,totals:{accounts:rows.length,active:rows.filter(row=>String(row.connStatus).toUpperCase()==='A').length,disconnected:rows.filter(row=>String(row.connStatus).toUpperCase()==='D').length,other:rows.filter(row=>!['A','D'].includes(String(row.connStatus).toUpperCase())).length,ocAmount:rows.reduce((sum,row)=>sum+Number(row.ocAmount1||0),0)}}}
async function cnplCollectionAccounts(filters){
  const selected=filters.database==='all'?databases:databases.filter(item=>item.database===filters.database);
  const sources=filters.source==='all'?[['Regular','billhistory','master'],['BAPA Individual','billhistory_bi','master_bi']]:filters.source==='regular'?[['Regular','billhistory','master']]:[['BAPA Individual','billhistory_bi','master_bi']];
  const masterStatus=filters.connStatus==='all'?'':` AND UPPER(COALESCE(ConnStatus,''))='${filters.connStatus}'`,term=String(filters.search||'').trim(),historySearch=term?` AND (AccountNumber LIKE '%${escapeSql(term)}%' OR Name LIKE '%${escapeSql(term)}%' OR Address LIKE '%${escapeSql(term)}%')`:'';
  const tasks=[];
  for(const office of selected)for(const [source,history,master] of sources)tasks.push((async()=>{
    const masters=parse(await sqlAsync(office.database,`SELECT Code,Area,Book,COALESCE(ConnStatus,'') FROM ${master} WHERE OCCode1 IN ('CNPL','CNPL 1','CNPL 2')${masterStatus}`),['code','area','book','connStatus']),validMasters=masters.filter(row=>/^\d+$/.test(String(row.code)));
    if(!validMasters.length)return[];
    const masterByCode=new Map(validMasters.map(row=>[String(row.code),row])),codeList=validMasters.map(row=>Number(row.code)).join(',');
    const historyRows=parse(await sqlAsync(office.database,`SELECT Code,AccountNumber,Name,Address,BillMonth,TotalBill,OCCode1,OCAmount1,COALESCE(flag_paid,'') FROM ${history} WHERE Code IN (${codeList})${historySearch} GROUP BY AccountNumber,BillMonth ORDER BY AccountNumber,CAST(CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) AS UNSIGNED) DESC LIMIT 5000`),['code','accountNumber','name','address','billMonth','totalBill','ocCode1','ocAmount1','flagPaid']);
    return historyRows.map(row=>{const masterRow=masterByCode.get(String(row.code))??{};return{office:office.label,database:office.database,source,...num(row,['totalBill','ocAmount1']),area:masterRow.area??'',book:masterRow.book??'',connStatus:masterRow.connStatus??''}});
  })());
  const groups=await Promise.all(tasks),rows=groups.flat().sort((a,b)=>a.office.localeCompare(b.office)||a.source.localeCompare(b.source)||a.accountNumber.localeCompare(b.accountNumber,undefined,{numeric:true})||String(b.billMonth).localeCompare(String(a.billMonth)));
  const accountKey=row=>`${row.database}|${row.source}|${row.accountNumber}`,uniqueAccounts=new Map(rows.map(row=>[accountKey(row),row]));
  return{generatedAt:new Date().toISOString(),filters,limited:groups.some(group=>group.length===5000),rows,totals:{accounts:uniqueAccounts.size,active:[...uniqueAccounts.values()].filter(row=>String(row.connStatus).toUpperCase()==='A').length,disconnected:[...uniqueAccounts.values()].filter(row=>String(row.connStatus).toUpperCase()==='D').length,paid:rows.filter(row=>String(row.flagPaid).toUpperCase()==='Y').length,unpaid:rows.filter(row=>String(row.flagPaid).toUpperCase()!=='Y').length,totalBill:rows.reduce((sum,row)=>sum+Number(row.totalBill||0),0),ocAmount:rows.reduce((sum,row)=>sum+Number(row.ocAmount1||0),0)}};
}
async function lifelineAvailableGrids(database,billMonth,source,query=sqlAsync){
  const selected=database==='all'?databases:databases.filter(item=>item.database===database),tables=source==='all'?['billhistory','billhistory_bi']:source==='regular'?['billhistory']:['billhistory_bi'];
  const outputs=await Promise.all(selected.flatMap(office=>tables.map(table=>query(office.database,`SELECT DISTINCT CAST(Grid AS UNSIGNED) FROM ${table} WHERE BillMonth='${billMonth}' AND COALESCE(NULLIF(TRIM(CAST(Grid AS CHAR)),''),'0')<>'0' AND CAST(Grid AS UNSIGNED) BETWEEN 1 AND 4 ORDER BY CAST(Grid AS UNSIGNED)`))));
  return [...new Set(outputs.flatMap(output=>String(output).trim().split(/\s+/).filter(Boolean).map(Number)).filter(grid=>grid>=1&&grid<=4))].sort((a,b)=>a-b);
}

const defaultNetMeteringInvoiceSettings={pageSize:'legal',orientation:'portrait',textSize:'normal',margin:'0.25',brandName:'SAMAR II ELECTRIC COOPERATIVE, INC.',brandSubtitle:'Net Metering Billing',invoiceHeading:'BILLING INVOICE',accentColor:'#176b4d',showBrand:true,showAccount:true,showReadings:true,showUnbundled:true,showFooter:true,footerNote:'Rates sourced from approved tblERC values for this bill month, rate code, and grid.'};
function netMeteringInvoiceSettings(){const row=portableDb.prepare('SELECT payload FROM netmetering_invoice_settings WHERE id=1').get();try{return row?{...defaultNetMeteringInvoiceSettings,...JSON.parse(row.payload)}:defaultNetMeteringInvoiceSettings}catch{return defaultNetMeteringInvoiceSettings}}
function saveNetMeteringInvoiceSettings(input,actor=''){
  const settings={pageSize:['legal','letter','a4'].includes(input.pageSize)?input.pageSize:'legal',orientation:['portrait','landscape'].includes(input.orientation)?input.orientation:'portrait',textSize:['small','normal','large'].includes(input.textSize)?input.textSize:'normal',margin:['0.25','0.45','0.65'].includes(String(input.margin))?String(input.margin):'0.25',brandName:String(input.brandName||'').trim().slice(0,120)||defaultNetMeteringInvoiceSettings.brandName,brandSubtitle:String(input.brandSubtitle||'').trim().slice(0,120)||defaultNetMeteringInvoiceSettings.brandSubtitle,invoiceHeading:String(input.invoiceHeading||'').trim().slice(0,80)||'BILLING INVOICE',accentColor:/^#[0-9a-fA-F]{6}$/.test(input.accentColor||'')?input.accentColor:defaultNetMeteringInvoiceSettings.accentColor,showBrand:Boolean(input.showBrand),showAccount:Boolean(input.showAccount),showReadings:Boolean(input.showReadings),showUnbundled:Boolean(input.showUnbundled),showFooter:Boolean(input.showFooter),footerNote:String(input.footerNote||'').trim().slice(0,300)};
  portableDb.prepare('INSERT OR REPLACE INTO netmetering_invoice_settings(id,payload,updated_at,updated_by) VALUES(1,?,?,?)').run(JSON.stringify(settings),new Date().toISOString(),String(actor||'').slice(0,128));return settings;
}
const defaultReportPrintSettings={pageSize:'letter',orientation:'portrait',margin:'0.45',textSize:'normal',printColors:true,repeatTableHeaders:true,fitWideTables:false};
const reportPrintProfiles=['default','netmetering-invoice','netmetering-ledger','sales','sales-register','sales-register-recap','monthly-sales','receipts','bills-inquiry-invoice','aging','collectors','cash-flow','collection-monitoring','components','engineering','engineering-assets','engineering-meters','engineering-substations','itdata','accounting','lifeline','delinquent','route-reading','route-unpaid','visual','billing-summary','ninja-vat','cnpl-accounts','cnpl-collection','non-power-bill','disco-analysis','lifeline-paid','kwh-query','loss','status-dashboard','compromise-agreements'];
function reportPrintSettings(){const row=portableDb.prepare('SELECT payload FROM report_print_settings WHERE id=1').get();try{const saved=row?JSON.parse(row.payload):{};return{default:{...defaultReportPrintSettings,...saved.default},reports:saved.reports||{}}}catch{return{default:defaultReportPrintSettings,reports:{}}}}
function saveReportPrintSettings(input,actor=''){
  const reportId=String(input.reportId||'default');if(!reportPrintProfiles.includes(reportId))throw new Error('Select a supported report.');
  const settings={pageSize:['letter','a4'].includes(input.pageSize)?input.pageSize:'letter',orientation:['portrait','landscape'].includes(input.orientation)?input.orientation:'portrait',margin:['0.25','0.45','0.65'].includes(String(input.margin))?String(input.margin):'0.45',textSize:['small','normal','large'].includes(input.textSize)?input.textSize:'normal',printColors:Boolean(input.printColors),repeatTableHeaders:Boolean(input.repeatTableHeaders),fitWideTables:Boolean(input.fitWideTables)};
  const saved=reportPrintSettings(),next=reportId==='default'?{...saved,default:settings}:{...saved,reports:{...saved.reports,[reportId]:settings}};
  portableDb.prepare('INSERT OR REPLACE INTO report_print_settings(id,payload,updated_at,updated_by) VALUES(1,?,?,?)').run(JSON.stringify(next),new Date().toISOString(),String(actor||'').slice(0,128));return{reportId,settings,profiles:next};
}
function reportLayoutSettings(){const reports={};for(const row of portableDb.prepare('SELECT report_id,payload FROM report_layout_settings').all()){try{reports[row.report_id]=JSON.parse(row.payload)}catch{}}return{reports}}
function saveReportLayoutSettings(input,actor=''){
  const reportId=String(input.reportId||'');if(!reportPrintProfiles.includes(reportId))throw new Error('Select a supported report layout.');
  const source=input.layout||{},layout={title:String(source.title||'').trim().slice(0,120),subtitle:String(source.subtitle||'').trim().slice(0,200),footer:String(source.footer||'').trim().slice(0,300),fontFamily:['Arial','Calibri','Times New Roman','Verdana','Tahoma'].includes(source.fontFamily)?source.fontFamily:'Arial',fontSize:['small','normal','large'].includes(source.fontSize)?source.fontSize:'normal',titleAlign:['left','center','right'].includes(source.titleAlign)?source.titleAlign:'center',headerColor:/^#[0-9a-fA-F]{6}$/.test(source.headerColor||'')?source.headerColor:'#e8efeb',textColor:/^#[0-9a-fA-F]{6}$/.test(source.textColor||'')?source.textColor:'#18251f',columns:Array.isArray(source.columns)?source.columns.slice(0,120).map((column,index)=>({index:Number.isInteger(Number(column.index))?Number(column.index):index,label:String(column.label||'').slice(0,120),visible:column.visible!==false,order:Number.isInteger(Number(column.order))?Number(column.order):index})):[]};
  portableDb.prepare('INSERT OR REPLACE INTO report_layout_settings(report_id,payload,updated_at,updated_by) VALUES(?,?,?,?)').run(reportId,JSON.stringify(layout),new Date().toISOString(),String(actor||'').slice(0,128));return{reportId,layout};
}

async function netMeteringReport(database,billMonth=''){
  const selected=database==='all'?databases:databases.filter(item=>item.database===database);
  if(!selected.length)throw new Error('Invalid office');
  const monthCondition=billMonth?` WHERE bh.BillMonth='${billMonth}'`:'';
  const statement=`SELECT bh.Entry,bh.Code,bh.AccountNumber,bh.Name,bh.Address,bh.Area,bh.Book,bh.Sequence,bh.RateCode,bh.Grid,bh.BillMonth,bh.PreviousReadingDate,bh.PresentReadingDate,bh.PresentReadingKWH,bh.PreviousReadingKWH,bh.Multiplier,bh.KilowattHour,bh.PresentReadingKWHout,bh.PreviousReadingKWHout,bh.KilowattHourOut,bh.TotalBill,bh.PreviousMonthCredit,bh.GenSysChargeOut,bh.GrandTotal,bh.flag_paid,bh.ORCollection,bh.date_paid,bh.Demand,COALESCE(m.ConnStatus,''),COALESCE(m.Serial,bh.Serial),COALESCE(m.Name,bh.Name),COALESCE(m.Address,bh.Address) FROM billhistory_net bh LEFT JOIN master_net m ON m.Code=bh.Code${monthCondition} ORDER BY CAST(CONCAT('20',RIGHT(bh.BillMonth,2),LEFT(bh.BillMonth,2)) AS UNSIGNED) DESC,bh.Area,bh.Book,bh.Sequence,bh.AccountNumber`;
  const keys=['entry','code','accountNumber','billName','billAddress','area','book','sequence','rateCode','grid','billMonth','previousReadingDate','presentReadingDate','presentReading','previousReading','multiplier','importKwh','presentExportReading','previousExportReading','exportKwh','incomingBill','previousMonthCredit','exportRate','grandTotal','paidFlag','orCollection','paidDate','demand','connectionStatus','serial','name','address'];
  const groups=await Promise.all(selected.map(async office=>parse(await sqlAsync(office.database,statement),keys).map(row=>{
    num(row,['entry','code','multiplier','presentReading','previousReading','importKwh','presentExportReading','previousExportReading','exportKwh','incomingBill','previousMonthCredit','exportRate','grandTotal','demand']);
    const priorCredit=Math.min(0,row.previousMonthCredit||0),exportCredit=(row.exportKwh||0)*(row.exportRate||0),computedGrandTotal=(row.incomingBill||0)-exportCredit+priorCredit;
    return{...row,office:office.label,officeDatabase:office.database,priorCredit,exportCredit,computedGrandTotal,variance:(row.grandTotal||0)-computedGrandTotal,paid:String(row.paidFlag||'').toUpperCase()==='Y'};
  })));
  const rows=groups.flat(),sum=field=>rows.reduce((total,row)=>total+Number(row[field]||0),0),monthsAvailable=[...new Set(rows.map(row=>row.billMonth).filter(Boolean))].sort((a,b)=>String(b).slice(2).localeCompare(String(a).slice(2))||String(b).slice(0,2).localeCompare(String(a).slice(0,2)));
  return{generatedAt:new Date().toISOString(),database,billMonth,rows,months:monthsAvailable,totals:{consumers:rows.length,importKwh:sum('importKwh'),exportKwh:sum('exportKwh'),incomingBill:sum('incomingBill'),exportCredit:sum('exportCredit'),previousCredit:sum('priorCredit'),grandTotal:sum('grandTotal'),computedGrandTotal:sum('computedGrandTotal'),variance:sum('variance')}};
}

const netRatePrefixes={R:'Res',C:'Com',I:'CHV',P:'Pub',S:'Str',H:'CHV',V:'PHV'};
const netBillComponents=[
  ['GenSysCharge','Generation Energy Charge','GenSysCharge','kwh'],['PowerActRateRed','Power Act Reduction','PowerActRateRed','kwh'],['TCDemandCharge','Transmission Demand Charge','TCDemandCharge','demand'],['TCTransSystemCharge','Transmission Energy Charge','TCTransSystemCharge','kwh'],['AncillaryServiceCharge','Ancillary Service Charge','AncillaryServiceCharge','kwh'],['AncillaryServiceDemandCharge','Ancillary Service Demand Charge','AncillaryServiceDemandCharge','demand'],['SystemLossCharge','System Loss Charge','SystemLossCharge','kwh'],['DCDemandCharge','Distribution Demand Charge','DCDemandCharge','demand'],['DCDistributionCharge','Distribution Energy Charge','DCDistributionCharge','kwh'],['SCSupplySysCharge','Supply Energy Charge','SCSupplySysCharge','kwh'],['SCRetCustCharge','Supply Retail Customer Charge','SCRetCustCharge','fixed'],['MCSystemCharge','Metering Energy Charge','MCSystemCharge','kwh'],['MCRetailCustCharge','Metering Retail Customer Charge','MCRetailCustCharge','fixed'],['MCC','RFSC','MCC','kwh'],['MCC_Substation','CAPEX (RFSC)','MCC_Substation','kwh'],['UCNPCStrandedDebts','NPC Stranded Debt','UCNPCStrandedDebts','kwh'],['UCNPCStrandedContCost','NPC Stranded Costs','UCNPCStrandedContCost','kwh'],['UCME','Missionary Elect.','UCME','kwh'],['UCME_Redci','Missionary (RED-CI)','UCME_Redci','kwh'],['UCEC','Environmental','UCEC','kwh'],['FitAll','FIT-All','FitAll','kwh'],['GEA_ALL','GEA-All','GEA_ALL','kwh'],['REX','RECs','REX','kwh'],['ICCrossSubsidyCharge','Inter-class cross subsidy','ICCrossSubsidyCharge','kwh'],['RPPD','RPPD','RPPD','kwh'],['ICCS','ICCS','ICCS','kwh'],['TrueUp','True-up','TrueUp','kwh'],['RealPropertyTax','Real property tax','RealPropertyTax','kwh'],['LifelineCollect','Lifeline collection','LifelineCollect','kwh'],['senior_citizen_subsidy','Senior Citizen Subsidy','Senior_Subsidy','kwh'],['EVAT_GenCharge','VAT – generation','GenCharge','kwh'],['EVAT_Trans_Charge','VAT – transmission','Trans_Charge','kwh'],['EVAT_SystemLoss','VAT – system loss','SystemLoss','kwh'],['EVAT_Dist_Charge','VAT – distribution','Dist_Charge','kwh'],['EVAT_OtherVat','VAT – other','OtherVat','kwh']
];
const netMeteringInvoiceColumnCache=new Map();
async function netMeteringInvoiceColumn(database){
  if(netMeteringInvoiceColumnCache.has(database))return netMeteringInvoiceColumnCache.get(database);
  const output=await sqlAsync(database,'SHOW COLUMNS FROM master_net'),columns=String(output||'').trim().split(/\r?\n/).map(line=>line.split('\t')[0]).filter(Boolean),priority=['InvoiceNumber','InvoiceNo','InvoiceNum','InvNumber','InvNo','InvNum'];
  const normalize=value=>String(value).toLowerCase().replace(/[^a-z0-9]/g,''),normalizedPriority=['InvoiceNumber','InvoiceNo','InvoiceNum','InvNumber','InvNo','InvNum'].map(normalize),column=columns.find(value=>normalizedPriority.includes(normalize(value)))||columns.find(value=>/^(invoice|inv).*(number|num|no)$/i.test(value))||null;
  netMeteringInvoiceColumnCache.set(database,column);return column;
}
async function netMeteringConsumers(database){
  if(!allowed.has(database))throw new Error('Select one office.');
  const invoiceColumn=await netMeteringInvoiceColumn(database),invoiceSelect=invoiceColumn?`COALESCE(\`${invoiceColumn}\`,'')`:`''`,statement=`SELECT Code,AccountNumber,Name,Address,Area,Book,Sequence,RateCode,Grid,Serial,Multiplier,Reading_KWH,outkwh_prev,LastReadingDate,ConnStatus,${invoiceSelect} FROM master_net ORDER BY Area,Book,Sequence,AccountNumber`;
  return parse(await sqlAsync(database,statement),['code','accountNumber','name','address','area','book','sequence','rateCode','grid','serial','multiplier','previousImportReading','previousExportReading','lastReadingDate','connectionStatus','invoiceNumber']).map(row=>num(row,['code','grid','multiplier','previousImportReading','previousExportReading']));
}
async function createNetMeteringConsumer(database,input){
  if(!allowed.has(database))throw new Error('Select one office.');
  const accountNumber=String(input.accountNumber||'').trim(),name=String(input.name||'').trim(),address=String(input.address||'').trim(),rawArea=String(input.area||'').trim(),rawBook=String(input.book||'').trim(),area=rawArea.padStart(3,'0'),book=rawBook.padStart(3,'0'),sequence=String(input.sequence||'').trim(),rateCode=String(input.rateCode||'').trim().toUpperCase(),serial=String(input.serial||'').trim(),grid=Number(input.grid),multiplier=Number(input.multiplier||1),importReading=Number(input.importReading||0),exportReading=Number(input.exportReading||0),lastReadingDate=String(input.lastReadingDate||'');
  if(!/^[A-Za-z0-9-]{1,10}$/.test(accountNumber)||!name||name.length>120||address.length>100||!/^\d{1,3}$/.test(rawArea)||!/^\d{1,3}$/.test(rawBook)||!/^\d{1,6}$/.test(sequence)||!['R','C','I','P','S','H','V'].includes(rateCode)||!Number.isInteger(grid)||grid<1||grid>9||!Number.isFinite(multiplier)||multiplier<=0||![importReading,exportReading].every(v=>Number.isFinite(v)&&v>=0)||!/^\d{1,20}$/.test(serial)||serial.length>20||(lastReadingDate&&!/^\d{4}-\d{2}-\d{2}$/.test(lastReadingDate)))throw new Error('Check the new consumer details and required fields.');
  const duplicate=Number(await sqlAsync(database,`SELECT COUNT(*) FROM master_net WHERE AccountNumber='${escapeSql(accountNumber)}'`));if(duplicate)throw new Error('That account number already exists in master_net.');
  const values={Area:area,Book:book,Sequence:sequence,AccountNumber:accountNumber,Name:name,Address:address,RateCode:rateCode,Grid:String(grid),Serial:serial,Multiplier:multiplier,Reading_KWH:importReading,outkwh_prev:exportReading,LastReadingDate:lastReadingDate||null,ConnStatus:'A',flag_new:'Y'};
  const columns=Object.keys(values),sqlValue=value=>value===null?'NULL':typeof value==='number'?String(value):`'${escapeSql(String(value))}'`;
  await sqlAsync(database,`INSERT INTO master_net (${columns.map(key=>`\`${key}\``).join(',')}) VALUES (${columns.map(key=>sqlValue(values[key])).join(',')})`);
  const row=parse(await sqlAsync(database,`SELECT Code FROM master_net WHERE AccountNumber='${escapeSql(accountNumber)}' LIMIT 1`),['code'])[0];return{ok:true,consumer:{code:Number(row.code),...values,accountNumber,name,address,area,book,sequence,rateCode,grid,serial,multiplier,previousImportReading:importReading,previousExportReading:exportReading,lastReadingDate,connectionStatus:'A'}};
}
async function netMeteringScheduleReport(database,filters={}){
  if(!allowed.has(database))throw new Error('Select one office.');const billMonth=String(filters.billMonth||'ALL'),area=String(filters.area||'ALL'),book=String(filters.book||'ALL');
  if(billMonth!=='ALL'&&!/^\d{4,6}$/.test(billMonth))throw new Error('Invalid bill month.');if(area!=='ALL'&&!/^\d{1,3}$/.test(area))throw new Error('Invalid area.');if(book!=='ALL'&&!/^\d{1,3}$/.test(book))throw new Error('Invalid book.');
  const where=[];if(billMonth!=='ALL')where.push(`s.BillMonth='${escapeSql(billMonth)}'`);if(area!=='ALL')where.push(`s.Area='${escapeSql(area)}'`);if(book!=='ALL')where.push(`s.Book='${escapeSql(book)}'`);const clause=where.length?` WHERE ${where.join(' AND ')}`:'',page=Math.max(1,Math.floor(Number(filters.page)||1)),pageSize=50;
  const total=Number(await sqlAsync(database,`SELECT COUNT(*) FROM tblschedrdng s${clause}`)),pages=Math.max(1,Math.ceil(total/pageSize)),currentPage=Math.min(page,pages),rows=parse(await sqlAsync(database,`SELECT s.schedrdingid,s.BillMonth,s.Grid,s.Area,s.Book,COALESCE((SELECT MAX(m.AreaName) FROM master_net m WHERE m.Area=s.Area),''),DATE_FORMAT(s.PrevRdngDate,'%Y-%m-%d'),DATE_FORMAT(s.PresRdngDate,'%Y-%m-%d'),DATE_FORMAT(s.DueDate,'%Y-%m-%d'),DATE_FORMAT(s.DisconnectionDate,'%Y-%m-%d') FROM tblschedrdng s${clause} ORDER BY CASE WHEN CHAR_LENGTH(s.BillMonth)=4 THEN CONCAT('20',RIGHT(s.BillMonth,2),LEFT(s.BillMonth,2)) WHEN CHAR_LENGTH(s.BillMonth)=6 THEN CONCAT(RIGHT(s.BillMonth,4),LEFT(s.BillMonth,2)) ELSE s.BillMonth END DESC,s.Area,s.Book,s.schedrdingid DESC LIMIT ${pageSize} OFFSET ${(currentPage-1)*pageSize}`),['id','billMonth','grid','area','book','areaName','previousDate','presentDate','dueDate','disconnectionDate']).map(row=>num(row,['id','grid']));
  const months=parse(await sqlAsync(database,"SELECT DISTINCT BillMonth FROM tblschedrdng WHERE BillMonth IS NOT NULL AND BillMonth<>'' ORDER BY CASE WHEN CHAR_LENGTH(BillMonth)=4 THEN CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) WHEN CHAR_LENGTH(BillMonth)=6 THEN CONCAT(RIGHT(BillMonth,4),LEFT(BillMonth,2)) ELSE BillMonth END DESC"),['value']).map(row=>row.value),routes=parse(await sqlAsync(database,"SELECT DISTINCT Area,Book,COALESCE(AreaName,'') FROM master_net WHERE Area IS NOT NULL AND Book IS NOT NULL ORDER BY Area,Book"),['area','book','areaName']);
  return{database,filters:{billMonth,area,book},rows,total,page:currentPage,pageSize,pages,months,routes};
}
async function saveNetMeteringSchedule(database,input){
  if(!allowed.has(database))throw new Error('Select one office.');const id=Number(input.id||0),billMonth=String(input.billMonth||''),grid=Number(input.grid),area=String(input.area||'').trim().padStart(3,'0'),book=String(input.book||'').trim().padStart(3,'0'),previousDate=String(input.previousDate||''),presentDate=String(input.presentDate||''),dueDate=String(input.dueDate||''),disconnectionDate=String(input.disconnectionDate||'');
  const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value));if(!/^\d{4,6}$/.test(billMonth)||!Number.isInteger(grid)||grid<1||grid>9||!/^[0-9]{1,3}$/.test(String(input.area||'').trim())||!/^[0-9]{1,3}$/.test(String(input.book||'').trim())||![previousDate,presentDate,dueDate].every(validDate)||(disconnectionDate&&!validDate(disconnectionDate)))throw new Error('Complete the bill month, service grid, area, book, and required reading dates.');
  const values=`Grid=${grid},BillMonth='${billMonth}',Area='${area}',Book='${book}',PrevRdngDate='${previousDate}',PresRdngDate='${presentDate}',DueDate='${dueDate}',DisconnectionDate=${disconnectionDate?`'${disconnectionDate}'`:'NULL'}`;
  if(id){await sqlAsync(database,`UPDATE tblschedrdng SET ${values} WHERE schedrdingid=${id}`);return{id,updated:true}}
  const result=await sqlAsync(database,`INSERT INTO tblschedrdng (Grid,BillMonth,Area,Book,PrevRdngDate,PresRdngDate,DueDate,DisconnectionDate,flag_include) VALUES (${grid},'${billMonth}','${area}','${book}','${previousDate}','${presentDate}','${dueDate}',${disconnectionDate?`'${disconnectionDate}'`:'NULL'},1); SELECT LAST_INSERT_ID()`);return{id:Number(String(result).trim().split(/\s+/).at(-1)),created:true};
}
async function deleteNetMeteringSchedule(database,id){if(!allowed.has(database))throw new Error('Select one office.');if(!Number.isInteger(Number(id))||Number(id)<1)throw new Error('Select a schedule row.');await sqlAsync(database,`DELETE FROM tblschedrdng WHERE schedrdingid=${Number(id)}`);return{deleted:true,id:Number(id)}}
async function netMeteringConsumerList(database,filters={}){
  const all=await netMeteringConsumers(database),area=String(filters.area||'ALL'),book=String(filters.book||'ALL'),rate=String(filters.rate||'ALL').toUpperCase(),field=['accountNumber','sequence','name','area','book','rateCode','serial'].includes(filters.field)?filters.field:'accountNumber',search=String(filters.search||'').trim().toLowerCase(),sort=String(filters.sort||'route');
  let rows=all.filter(row=>(area==='ALL'||String(row.area)===area)&&(book==='ALL'||String(row.book)===book)&&(rate==='ALL'||String(row.rateCode).toUpperCase()===rate)&&(!search||String(row[field]??'').toLowerCase().includes(search)));
  const compare=(a,b)=>String(a??'').localeCompare(String(b??''),undefined,{numeric:true,sensitivity:'base'});rows.sort(sort==='account'?(a,b)=>compare(a.accountNumber,b.accountNumber):sort==='name'?(a,b)=>compare(a.name,b.name):sort==='rate'?(a,b)=>compare(a.rateCode,b.rateCode)||compare(a.area,b.area)||compare(a.book,b.book): (a,b)=>compare(a.area,b.area)||compare(a.book,b.book)||compare(a.sequence,b.sequence));
  const pageSize=50,pages=Math.max(1,Math.ceil(rows.length/pageSize)),page=Math.min(pages,Math.max(1,Math.floor(Number(filters.page)||1))),routes=[...new Set(all.map(row=>`${row.area}\t${row.book}`))].map(value=>{const [a,b]=value.split('\t');return{area:a,book:b}});
  return{database,rows:rows.slice((page-1)*pageSize,page*pageSize),total:rows.length,page,pages,pageSize,areas:[...new Set(all.map(row=>String(row.area)))].sort(compare),books:[...new Set(all.map(row=>String(row.book)))].sort(compare),rates:[...new Set(all.map(row=>String(row.rateCode).toUpperCase()))].sort(compare),routes};
}
async function updateNetMeteringConsumer(database,input){
  if(!allowed.has(database))throw new Error('Select one office.');const code=Number(input.id),accountNumber=String(input.accountNumber||'').trim(),name=String(input.name||'').trim(),address=String(input.address||'').trim(),rawArea=String(input.area||'').trim(),rawBook=String(input.book||'').trim(),area=rawArea.padStart(3,'0'),book=rawBook.padStart(3,'0'),sequence=String(input.sequence||'').trim(),rateCode=String(input.rateCode||'').trim().toUpperCase(),serial=String(input.serial||'').trim(),grid=Number(input.grid),multiplier=Number(input.multiplier||1),importReading=Number(input.importReading||0),exportReading=Number(input.exportReading||0),lastReadingDate=String(input.lastReadingDate||'');
  if(!Number.isInteger(code)||code<1||!/^[A-Za-z0-9-]{1,10}$/.test(accountNumber)||!name||name.length>120||address.length>100||!/^[0-9]{1,3}$/.test(rawArea)||!/^[0-9]{1,3}$/.test(rawBook)||!/^\d{1,6}$/.test(sequence)||!['R','C','I','P','S','H','V'].includes(rateCode)||!Number.isInteger(grid)||grid<1||grid>9||!Number.isFinite(multiplier)||multiplier<=0||![importReading,exportReading].every(v=>Number.isFinite(v)&&v>=0)||!/^\d{1,20}$/.test(serial)||serial.length>20||(lastReadingDate&&!/^\d{4}-\d{2}-\d{2}$/.test(lastReadingDate)))throw new Error('Check the consumer details and required fields.');
  const duplicate=Number(await sqlAsync(database,`SELECT COUNT(*) FROM master_net WHERE AccountNumber='${escapeSql(accountNumber)}' AND Code<>${code}`));if(duplicate)throw new Error('That account number already exists in master_net.');
  const fields={Area:area,Book:book,Sequence:sequence,AccountNumber:accountNumber,Name:name,Address:address,RateCode:rateCode,Grid:String(grid),Serial:serial,Multiplier:multiplier,Reading_KWH:importReading,outkwh_prev:exportReading,LastReadingDate:lastReadingDate||null};const assignments=Object.entries(fields).map(([key,value])=>`\`${key}\`=${value===null?'NULL':typeof value==='number'?value:`'${escapeSql(String(value))}'`}`).join(',');await sqlAsync(database,`UPDATE master_net SET ${assignments} WHERE Code=${code}`);return{ok:true,consumer:{code,...fields,accountNumber,name,address,area,book,sequence,rateCode,grid,serial,multiplier,previousImportReading:importReading,previousExportReading:exportReading,lastReadingDate,connectionStatus:'A'}};
}
const netRateFieldNames=[...new Set(netBillComponents.map(item=>item[2]))];
async function netMeteringRates(database,billMonth,grid,rateCode){
  if(!allowed.has(database)||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||![1,2,3,4,5,6,7,8,9].includes(Number(grid)))throw new Error('Select a valid office, bill month, and grid.');
  const prefix=netRatePrefixes[String(rateCode||'').toUpperCase()];if(!prefix)throw new Error('Select a supported rate type.');
  const columns=netRateFieldNames.map(field=>`${prefix}_${field}`),output=await sqlAsync(database,`SELECT ${columns.join(',')} FROM tblERC WHERE BillMonth='${billMonth}' AND Grid=${Number(grid)} LIMIT 1`);
  if(!output)throw new Error(`No tblERC rate row exists for ${billMonth}, Grid ${grid}, Rate ${rateCode}.`);
  const row=parse(output,columns)[0];return{database,billMonth,grid:Number(grid),rateCode,prefix,rates:Object.fromEntries(netRateFieldNames.map(field=>[field,Number(row[`${prefix}_${field}`]||0)]))};
}
async function netMeteringRateMonths(database,grid,rateCode){
  const normalizedRate=String(rateCode||'').toUpperCase(),prefix=netRatePrefixes[normalizedRate],numericGrid=Number(grid);
  if(!allowed.has(database)||!prefix||!Number.isInteger(numericGrid)||numericGrid<1||numericGrid>9)throw new Error('Select a valid office, grid, and rate code.');
  const output=await sqlAsync(database,`SELECT DISTINCT BillMonth FROM tblERC WHERE Grid=${numericGrid} AND ${prefix}_GenSysCharge IS NOT NULL AND BillMonth REGEXP '^(0[1-9]|1[0-2])[0-9]{2}$' ORDER BY CAST(CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) AS UNSIGNED) DESC LIMIT 36`),months=parse(output,['billMonth']).map(row=>row.billMonth);
  return{database,grid:numericGrid,rateCode:normalizedRate,months};
}
async function saveNetMeteringRates(database,input){
  const current=await netMeteringRates(database,String(input.billMonth||''),Number(input.grid),String(input.rateCode||'')),updates=input.rates||{},sets=[];
  for(const field of netRateFieldNames)if(Object.hasOwn(updates,field)){const value=Number(updates[field]);if(!Number.isFinite(value)||value<0)throw new Error(`Rate ${field} must be a non-negative number.`);sets.push(`\`${current.prefix}_${field}\`=${value}`)}
  if(!sets.length)throw new Error('Enter at least one rate.');
  await sqlAsync(database,`UPDATE tblERC SET ${sets.join(',')} WHERE BillMonth='${current.billMonth}' AND Grid=${current.grid} LIMIT 1`);
  return netMeteringRates(database,current.billMonth,current.grid,current.rateCode);
}
async function postNetMeteringPayment(database,input){
  if(!allowed.has(database))throw new Error('Select one office.');const entry=Number(input.entry),orNumber=String(input.orNumber||'').trim(),paidDate=String(input.paidDate||'');
  if(!Number.isInteger(entry)||entry<1||!orNumber||orNumber.length>64||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(paidDate))throw new Error('Enter a valid OR number and payment date.');
  if(input.paymentMethod!==undefined){const method=String(input.paymentMethod),tendered=Number(input.tenderedAmount);if(!['cash','check'].includes(method)||!Number.isFinite(tendered)||tendered<0)throw new Error('Enter a valid payment type and amount.');const due=Number(await sqlAsync(database,`SELECT GrandTotal FROM billhistory_net WHERE Entry=${entry} AND COALESCE(flag_paid,'N')<>'Y' LIMIT 1`));if(!Number.isFinite(due)||due<0)throw new Error('Bill was already paid or could not be found.');if(method==='cash'&&tendered+0.005<due)throw new Error('Cash received must cover the total bill.');if(method==='check'&&Math.abs(tendered-due)>=0.005)throw new Error('For a check, enter the exact bill total.');}
  const changed=await sqlAsync(database,`UPDATE billhistory_net SET flag_paid='Y',ORCollection='${escapeSql(orNumber)}',date_paid='${paidDate}' WHERE Entry=${entry} AND COALESCE(flag_paid,'N')<>'Y'; SELECT ROW_COUNT();`);
  if(Number(String(changed).trim().split(/\s+/).at(-1))<1)throw new Error('Bill was already paid or could not be found.');return{entry,orNumber,paidDate};
}
async function calculateNetMeteringBill(database,input,overrides={}){
  if(!allowed.has(database))throw new Error('Select one office.');
  const code=Number(input.code),billMonth=String(input.billMonth||''),presentReading=Number(input.presentReading),presentExportReading=Number(input.presentExportReading),demand=Number(input.demand||0),previousReadingDate=String(input.previousReadingDate||''),presentReadingDate=String(input.presentReadingDate||'');
  if(!Number.isInteger(code)||code<1||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||![presentReading,presentExportReading,demand].every(Number.isFinite)||presentReading<0||presentExportReading<0||demand<0||!/^\d{4}-\d{2}-\d{2}$/.test(previousReadingDate)||!/^\d{4}-\d{2}-\d{2}$/.test(presentReadingDate)||previousReadingDate>presentReadingDate)throw new Error('Check the consumer, bill month, readings, demand, and reading dates.');
  const consumers=await netMeteringConsumers(database),consumer=consumers.find(row=>row.code===code);if(!consumer)throw new Error('Net-metering consumer was not found.');
  const dueDateOutput=await sqlAsync(database,`SELECT DATE_FORMAT(MAX(DueDate),'%Y-%m-%d') FROM tblschedrdng WHERE BillMonth='${billMonth}' AND Grid=${Number(consumer.grid)||1} AND Area='${escapeSql(consumer.area)}' AND Book='${escapeSql(consumer.book)}'`),rawDueDate=String(dueDateOutput||'').trim(),dueDate=rawDueDate==='NULL'?'':rawDueDate;
  const prefix=netRatePrefixes[String(consumer.rateCode||'').toUpperCase()];if(!prefix)throw new Error(`Rate code ${consumer.rateCode||'(blank)'} is not supported for bill creation.`);
  const rateColumns=[...new Set(netBillComponents.map(item=>`${prefix}_${item[2]}`).concat(`${prefix}_GenSysCharge`))],rateOutput=await sqlAsync(database,`SELECT ${rateColumns.join(',')} FROM tblERC WHERE BillMonth='${billMonth}' AND Grid=${Number(consumer.grid)||1} LIMIT 1`);if(!rateOutput)throw new Error(`No approved tblERC rate was found for ${billMonth}, Grid ${consumer.grid}, Rate ${consumer.rateCode}.`);
  const rates=parse(rateOutput,rateColumns)[0],multiplier=Number(overrides.multiplier??consumer.multiplier)||1,previousReading=Number(overrides.previousReading??consumer.previousImportReading)||0,previousExportReading=Number(overrides.previousExportReading??consumer.previousExportReading)||0,importKwh=Math.max(0,(presentReading-previousReading)*multiplier),exportKwh=Math.max(0,(presentExportReading-previousExportReading)*multiplier);
  const components=netBillComponents.map(([field,label,rateField,basis])=>{const rate=Number(rates[`${prefix}_${rateField}`]||0),quantity=basis==='fixed'?1:basis==='demand'?demand*multiplier:importKwh,amount=quantity*rate;return{field,label,rate,basis,quantity,amount}}),incomingBill=components.reduce((sum,item)=>sum+item.amount,0),exportRate=Number(rates[`${prefix}_GenSysCharge`]||0),exportCredit=exportKwh*exportRate;
  const priorOutput=Object.hasOwn(overrides,'previousMonthCredit')?overrides.previousMonthCredit:await sqlAsync(database,`SELECT GrandTotal FROM billhistory_net WHERE Code=${code} AND BillMonth<>'${billMonth}' ORDER BY CAST(CONCAT('20',RIGHT(BillMonth,2),LEFT(BillMonth,2)) AS UNSIGNED) DESC,Entry DESC LIMIT 1`),previousMonthCredit=Math.min(0,Number(priorOutput||0)),grandTotal=incomingBill-exportCredit+previousMonthCredit;
  const componentAmount=field=>components.filter(item=>item.field===field).reduce((sum,item)=>sum+item.amount,0),vatableSales=['DCDemandCharge','DCDistributionCharge','SCSupplySysCharge','SCRetCustCharge','MCSystemCharge','MCRetailCustCharge'].reduce((sum,field)=>sum+componentAmount(field),0),vat12=['EVAT_Dist_Charge','EVAT_OtherVat'].reduce((sum,field)=>sum+componentAmount(field),0),vatExemptSales=componentAmount('RealPropertyTax'),vatZeroRatedSales=0,taxSummary={vatableSales,vatExemptSales,vatZeroRatedSales,vat12,totalSales:vatableSales+vat12};
  return{database,consumer,billMonth,previousReadingDate,presentReadingDate,dueDate,previousReading, presentReading,previousExportReading,presentExportReading,multiplier,demand,importKwh,exportKwh,components,incomingBill,exportRate,exportCredit,previousMonthCredit,grandTotal,taxSummary};
}
const netBillHistoryColumnsCache=new Map();
async function netBillHistoryColumns(database){
  if(netBillHistoryColumnsCache.has(database))return netBillHistoryColumnsCache.get(database);
  const output=await sqlAsync(database,'SHOW COLUMNS FROM billhistory_net'),columns=new Set(String(output||'').trim().split(/\r?\n/).map(line=>line.split('\t')[0]).filter(Boolean));
  netBillHistoryColumnsCache.set(database,columns);return columns;
}
async function saveNetMeteringBill(database,input){
  const bill=await calculateNetMeteringBill(database,input),duplicate=Number(await sqlAsync(database,`SELECT COUNT(*) FROM billhistory_net WHERE Code=${bill.consumer.code} AND BillMonth='${bill.billMonth}'`));if(duplicate)throw new Error('A net-metering bill already exists for this consumer and bill month.');
  const values={Code:bill.consumer.code,Area:bill.consumer.area,Book:bill.consumer.book,Sequence:bill.consumer.sequence,AccountNumber:bill.consumer.accountNumber,Name:bill.consumer.name,Address:bill.consumer.address,RateCode:bill.consumer.rateCode,Serial:bill.consumer.serial,Multiplier:bill.multiplier,PreviousReadingDate:bill.previousReadingDate,PresentReadingDate:bill.presentReadingDate,PresentReadingKWH:bill.presentReading,PreviousReadingKWH:bill.previousReading,Diff:bill.presentReading-bill.previousReading,Demand:bill.demand,KilowattHour:bill.importKwh,KilowattUsed:bill.importKwh,TotalBill:bill.incomingBill,BillMonth:bill.billMonth,Grid:bill.consumer.grid,PresentReadingKWHout:bill.presentExportReading,PreviousReadingKWHout:bill.previousExportReading,DiffOut:bill.presentExportReading-bill.previousExportReading,KilowattHourOut:bill.exportKwh,KilowattUsedOut:String(bill.exportKwh),PreviousMonthCredit:bill.previousMonthCredit,GenSysChargeOut:bill.exportRate,GrandTotal:bill.grandTotal,flag_paid:'N'};const supportedColumns=await netBillHistoryColumns(database);for(const component of bill.components)if(supportedColumns.has(component.field))values[component.field]=component.amount;
  const columns=Object.keys(values),sqlValue=value=>typeof value==='number'?(Number.isFinite(value)?String(value):'0'):`'${escapeSql(String(value??''))}'`,statement=`INSERT INTO billhistory_net (${columns.map(column=>`\`${column}\``).join(',')}) VALUES (${columns.map(column=>sqlValue(values[column])).join(',')}); SELECT LAST_INSERT_ID();`;
  const output=await sqlAsync(database,statement),entry=Number(String(output).trim().split(/\s+/).at(-1));return{ok:true,entry,bill};
}
async function netMeteringBillRecord(database,entry){
  if(!allowed.has(database)||!Number.isInteger(entry)||entry<1)throw new Error('Select a valid office and bill record.');
  const output=await sqlAsync(database,`SELECT Code,BillMonth,PreviousReadingDate,PresentReadingDate,PresentReadingKWH,PresentReadingKWHout,PreviousReadingKWH,PreviousReadingKWHout,Demand,Multiplier,PreviousMonthCredit,COALESCE(flag_paid,'N'),AccountNumber,TotalBill,GrandTotal,COALESCE(ORCollection,''),COALESCE(DATE_FORMAT(date_paid,'%Y-%m-%d'),'') FROM billhistory_net WHERE Entry=${entry} LIMIT 1`);
  if(!output)throw new Error('Bill-history record was not found.');
  const [code,billMonth,previousReadingDate,presentReadingDate,presentReading,presentExportReading,previousReading,previousExportReading,demand,multiplier,previousMonthCredit,paidFlag,accountNumber,totalBill,grandTotal,orCollection,paidDate]=String(output).trim().split('\t');
  const record={entry,code:Number(code),billMonth,previousReadingDate,presentReadingDate,presentReading:Number(presentReading),presentExportReading:Number(presentExportReading),previousReading:Number(previousReading),previousExportReading:Number(previousExportReading),demand:Number(demand||0),multiplier:Number(multiplier||1),previousMonthCredit:Number(previousMonthCredit||0),paid:String(paidFlag||'').toUpperCase()==='Y',accountNumber,totalBill:Number(totalBill||0),grandTotal:Number(grandTotal||0),orCollection,paidDate};
  const bill=await calculateNetMeteringBill(database,{...record},record);
  return{record,bill};
}
async function editNetMeteringBill(database,input,actor=''){
  const entry=Number(input.entry),{record}=await netMeteringBillRecord(database,entry);
  if(record.paid)throw new Error('Paid bill-history records cannot be edited.');
  const reason=String(input.reason||'').trim();if(reason.length<5||reason.length>500)throw new Error('Enter a reason for editing (5 to 500 characters).');
  const bill=await calculateNetMeteringBill(database,{...record,presentReadingDate:String(input.presentReadingDate||''),presentReading:Number(input.presentReading),presentExportReading:Number(input.presentExportReading),demand:Number(input.demand||0)},record);
  const values={PresentReadingDate:bill.presentReadingDate,PresentReadingKWH:bill.presentReading,Diff:bill.presentReading-bill.previousReading,Demand:bill.demand,KilowattHour:bill.importKwh,KilowattUsed:bill.importKwh,TotalBill:bill.incomingBill,PresentReadingKWHout:bill.presentExportReading,DiffOut:bill.presentExportReading-bill.previousExportReading,KilowattHourOut:bill.exportKwh,KilowattUsedOut:String(bill.exportKwh),PreviousMonthCredit:bill.previousMonthCredit,GenSysChargeOut:bill.exportRate,GrandTotal:bill.grandTotal};
  const supportedColumns=await netBillHistoryColumns(database);for(const component of bill.components)if(supportedColumns.has(component.field))values[component.field]=component.amount;
  const oldValues={previousReadingDate:record.previousReadingDate,presentReadingDate:record.presentReadingDate,previousReading:record.previousReading,presentReading:record.presentReading,previousExportReading:record.previousExportReading,presentExportReading:record.presentExportReading,demand:record.demand,incomingBill:record.totalBill,grandTotal:record.grandTotal},newValues={previousReadingDate:bill.previousReadingDate,presentReadingDate:bill.presentReadingDate,previousReading:bill.previousReading,presentReading:bill.presentReading,previousExportReading:bill.previousExportReading,presentExportReading:bill.presentExportReading,demand:bill.demand,incomingBill:bill.incomingBill,exportCredit:bill.exportCredit,grandTotal:bill.grandTotal,components:bill.components.map(item=>({field:item.field,amount:item.amount}))},editedAt=new Date().toISOString();
  const audit=portableDb.prepare("INSERT INTO netmetering_bill_edit_audit(database_name,bill_entry,bill_month,account_code,account_number,edited_at,actor,reason,status,old_values,new_values) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(database,entry,record.billMonth,record.code,record.accountNumber||'',editedAt,String(actor||'unknown').slice(0,128),reason,'pending',JSON.stringify(oldValues),JSON.stringify(newValues)),auditId=Number(audit.lastInsertRowid);
  const sets=Object.entries(values).map(([column,value])=>`\`${column}\`=${typeof value==='number'?(Number.isFinite(value)?String(value):'0'):`'${escapeSql(String(value??''))}'`}`).join(',');
  try{const changed=await sqlAsync(database,`UPDATE billhistory_net SET ${sets} WHERE Entry=${entry} AND COALESCE(flag_paid,'N')<>'Y'; SELECT ROW_COUNT();`);if(Number(String(changed).trim().split(/\s+/).at(-1))<1){const current=await sqlAsync(database,`SELECT COALESCE(flag_paid,'N') FROM billhistory_net WHERE Entry=${entry} LIMIT 1`);if(!current||String(current).trim().toUpperCase()==='Y')throw new Error('Bill was paid or removed before it could be saved.');}portableDb.prepare("UPDATE netmetering_bill_edit_audit SET status='success' WHERE id=?").run(auditId)}catch(error){portableDb.prepare("UPDATE netmetering_bill_edit_audit SET status='failed',error=? WHERE id=?").run(String(error.message||error).slice(0,1000),auditId);throw error}
  return{ok:true,entry,bill};
}
async function previewNetMeteringBillEdit(database,input){
  const entry=Number(input.entry),{record}=await netMeteringBillRecord(database,entry);
  if(record.paid)throw new Error('Paid bill-history records cannot be edited.');
  const bill=await calculateNetMeteringBill(database,{...record,presentReadingDate:String(input.presentReadingDate||record.presentReadingDate),presentReading:Number(input.presentReading),presentExportReading:Number(input.presentExportReading),demand:Number(input.demand||0)},record);
  bill.entry=entry;return{entry,bill};
}

const itDataColumns=['Id','usercode','name','position','department','privilage','username','mobile_number','VL','SL','OL','OT','SLbal','OLbal','employmentdate','bioUID','privilagemenu','address','emailadd','area','basic','VLbal','profile_photo_mime','profile_photo_updated_at','registration_pending','SG'];
async function itDataReport(params){
  const showPasswords=params.get('showPasswords')==='1';
  const columns=showPasswords?[...itDataColumns.slice(0,7),'password',...itDataColumns.slice(7)]:itDataColumns;
  const connection=itProgramConnection;
  if(!connection.enabled)throw new Error('Enable the optional IT Program connection in Database Settings first.');
  if(!/^[A-Za-z0-9_]{1,64}$/.test(connection.database))throw new Error('Check the IT Program database name in Settings.');
  const search=(params.get('search')??'').trim();
  if(search.length>128)throw new Error('Search must be 128 characters or fewer.');
  const page=Math.min(1000000,Math.max(1,Math.floor(Number(params.get('page')))||1)),pageSize=50;
  const args=['-h',connection.host,'-P',String(connection.port),'-u',connection.user,...(connection.password?[`-p${connection.password}`]:[]),'-N','-B',connection.database];
  const literal=search?`CONVERT(0x${Buffer.from(search,'utf8').toString('hex')} USING utf8)`:'';
  const where=search?` WHERE ${itDataColumns.map(column=>`LOCATE(LOWER(${literal}),LOWER(COALESCE(CAST(\`${column}\` AS CHAR),'')))>0`).join(' OR ')}`:'';
  const currentPage=page;
  const select=columns.map(column=>`HEX(CAST(\`${column}\` AS CHAR))`).join(',');
  const output=await mysqlFromStdin(connection.executable,args,`SELECT ${select} FROM usertb${where} ORDER BY Id LIMIT ${pageSize+1} OFFSET ${(currentPage-1)*pageSize};`);
  const rowOutput=output.replace(/[\r\n]+$/,'');
  const fetched=rowOutput?rowOutput.split(/\r?\n/).map(line=>line.split('\t').map(value=>value==='NULL'?null:Buffer.from(value,'hex').toString('utf8'))):[];
  const hasMore=fetched.length>pageSize,rows=fetched.slice(0,pageSize);
  return{database:connection.database,table:'usertb',columns,rows,page:currentPage,pageSize,hasMore,search};
}

function workspaceConnections(){return[
  {id:'billing',label:'Billing',enabled:true,host:mysqlHost,port:mysqlPort||3306,user:mysqlUser,password:mysqlPassword,executable:mysqlExe,database:databases[0]?.database},
  {id:'membership',label:'Membership',enabled:true,host:membershipHost,port:membershipPort||3306,user:membershipUser,password:membershipPassword,executable:membershipExe,database:membershipDatabase.database},
  {id:'ecpayAudit',label:'ECPay Audit',enabled:auditEnabled,host:auditHost,port:auditPort,user:auditUser,password:auditPassword,executable:auditExe,database:ecpayAuditDatabase},
  {id:'itProgram',label:'IT Program',...itProgramConnection},
  {id:'sqlServer',label:'SQL Server',enabled:sqlServerConnection.enabled,host:sqlServerConnection.host,port:sqlServerConnection.instanceName?null:sqlServerConnection.port,database:sqlServerConnection.databases[0]?.database,type:'sqlserver',databases:sqlServerConnection.databases,instanceName:sqlServerConnection.instanceName}
]}
function workspaceConnection(id='itProgram'){
  const c=workspaceConnections().find(item=>item.id===id);
  if(!c)throw new Error('Choose a configured connection.');
  if(!c.enabled)throw new Error(`Enable the ${c.label} connection in Database Settings first.`);
  return c;
}
async function workspaceSql(statement,database,connection='itProgram'){
  const c=workspaceConnection(connection);database??=c.database;
  if(typeof database!=='string'||!database||database.length>64||database.startsWith('-')||/[\x00-\x1f]/.test(database))throw new Error('Choose a valid database.');
  if(c.type==='sqlserver'){if(!c.databases.some(item=>item.database.toLowerCase()===database.toLowerCase()))throw new Error('Choose one of the configured SQL Server databases.');const pool=await sqlServerPool(database),result=await pool.request().query(statement),records=result.recordset??[];return{columns:records.columns?Object.keys(records.columns):records.length?Object.keys(records[0]):[],rows:records.map(row=>Object.values(row))}}
  const args=['-h',c.host,'-P',String(c.port),'-u',c.user,...(c.password?[`-p${c.password}`]:[]),'--batch','--default-character-set=utf8mb4',database];
  return parseWorkspaceOutput(await mysqlFromStdin(c.executable,args,statement,20000));
}
async function workspaceDatabases(connection='itProgram'){
  const c=workspaceConnection(connection);if(c.type==='sqlserver')return{connection,defaultDatabase:c.databases[0]?.database,databases:c.databases.map(item=>item.database)};const data=await workspaceSql("SHOW DATABASES;",'information_schema',connection);
  return{connection,defaultDatabase:c.database,databases:data.rows.map(row=>row[0])};
}
async function workspaceSchema(database,connection='itProgram'){
  const c=workspaceConnection(connection);database??=c.database??c.databases?.[0]?.database;
  const statement=c.type==='sqlserver'?"SELECT TABLE_NAME,COLUMN_NAME,DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_CATALOG=DB_NAME() ORDER BY TABLE_NAME,ORDINAL_POSITION;":"SELECT TABLE_NAME,COLUMN_NAME,DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION;",data=await workspaceSql(statement,database,connection);
  const tables=new Map();for(const [table,name,type] of data.rows){if(!tables.has(table))tables.set(table,{name:table,columns:[]});tables.get(table).columns.push({name,type})}
  return{connection,database,tables:[...tables.values()]};
}
const workspacePreviews=new Map();
function workspaceFingerprint(connection){return createHash('sha256').update(JSON.stringify(workspaceConnection(connection))).digest('hex')}
function previewWorkspaceQuery(input){
  const connection=input.connection??'itProgram',c=workspaceConnection(connection),database=input.database??c.database,queries=validateWorkspaceQueries(input.query);
  if(typeof database!=='string'||!database||database.length>64||database.startsWith('-')||/[\x00-\x1f]/.test(database))throw new Error('Choose a valid database.');
  const now=Date.now();for(const [key,value] of workspacePreviews)if(value.expires<=now)workspacePreviews.delete(key);
  if(workspacePreviews.size>=1000)workspacePreviews.delete(workspacePreviews.keys().next().value);
  const token=randomUUID(),expires=now+5*60*1000;
  workspacePreviews.set(token,{connection,database,queries,expires,fingerprint:workspaceFingerprint(connection)});
  return{token,connection,database,statementCount:queries.length,limit:500,expiresAt:new Date(expires).toISOString()};
}
function consumeWorkspacePreview(input){
  const value=workspacePreviews.get(input.previewToken);
  if(!value||value.expires<=Date.now())throw new Error('Preview the query first. Previews expire after five minutes.');
  if(value.connection!==(input.connection??'itProgram')||value.database!==input.database||JSON.stringify(value.queries)!==JSON.stringify(validateWorkspaceQueries(input.query))||value.fingerprint!==workspaceFingerprint(value.connection))throw new Error('The query or connection changed. Preview it again before running.');
  workspacePreviews.delete(input.previewToken);return value;
}
async function workspaceQuery(value,database,connection='itProgram'){
  const c=workspaceConnection(connection);database??=c.database??c.databases?.[0]?.database;
  const queries=validateWorkspaceQueries(value),start=Date.now(),results=[];
  for(const [index,query] of queries.entries()){
    try{const limitedQuery=c.type==='sqlserver'?query.replace(/^SELECT\s+(DISTINCT\s+|ALL\s+)?/i,(_,modifier)=>`SELECT ${modifier??''}TOP 501 `):`SELECT * FROM (${query}) AS workspace_result LIMIT 501;`,result=await workspaceSql(limitedQuery,database,connection);results.push({columns:result.columns,rows:result.rows.slice(0,500),truncated:result.rows.length>500,limit:500})}
    catch(error){throw new Error(`Statement ${index+1}: ${error.message}`)}
  }
  return{connection,database,results,statementCount:results.length,durationMs:Date.now()-start};
}

function json(res,status,payload){const body=JSON.stringify(payload);res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Content-Length":Buffer.byteLength(body),"Cache-Control":"no-store"});res.end(body)}
async function requestJson(req){let body='';for await(const chunk of req){body+=chunk;if(body.length>5*1024*1024)throw new Error('Request is too large.')}try{return JSON.parse(body||'{}')}catch{throw new Error('Invalid request data.')}}
async function staticFile(res,file){
  try{
    const extension=path.extname(file),type={'.html':'text/html','.css':'text/css','.js':'text/javascript'}[extension]??'application/octet-stream';
    if(extension==='.html'){
      let content=await fs.readFile(file,'utf8');
      const mainNav='<nav aria-label="Main reports"><details class="collection-menu"><summary>Reports</summary><div class="collection-menu-items"><a href="/">Tables</a><a href="/visual-report">Graphs</a></div></details><details class="collection-menu"><summary>Aging</summary><div class="collection-menu-items"><a href="/aging-report">Consumer Aging</a><a href="/bapa-aging-report">BAPA Aging</a></div></details><details class="collection-menu"><summary>Billing</summary><div class="collection-menu-items"><details class="collection-menu-submenu"><summary>Collection</summary><div class="collection-menu-items"><a href="/cash-flow">Cash Flow</a><a href="/collection-monitoring">Collection Monitoring</a><a href="/collection-components">Collection Components</a><a href="/collector-report">Collector Report</a><a href="/lifeline-collection">Lifeline Collection</a><a href="/non-power-bill-collection">Non-Power Bill Collection</a><a href="/lifeline-report">Lifeline</a><a href="/delinquent-report">Delinquent Consumers</a><a href="/unpaid-by-kwh">Unpaid Bills by kWh</a></div></details><details class="collection-menu-submenu"><summary>CNPL</summary><div class="collection-menu-items"><a href="/cnpl-accounts">Account List</a><a href="/cnpl-collection-monitoring">Collection Monitoring</a></div></details><details class="collection-menu-submenu"><summary>Sales</summary><div class="collection-menu-items"><a href="/monthly-sales-report">Monthly SR</a><a href="/overall-sales">Overall Sales Report</a><a href="/sales-by-area">Sales by Area</a><a href="/ninja-vat">Ninja VAT</a><a href="/accounting-report">Accounting Account Codes</a><a href="/accounting-by-municipality">RateCode by Municipality</a><a href="/sales-register">Sales Register</a><a href="/sales-register-recap">Sales Register Recap</a></div></details><details class="collection-menu-submenu"><summary>Billing System</summary><div class="collection-menu-items"><a href="/bills-inquiry">Bills Inquiry</a><a href="/billing-deposit-analysis">Consumption and Bill Deposits</a><details class="collection-menu-submenu"><summary>Regular</summary><div class="collection-menu-items"><a href="/?report=billing-summary">Billing Summary</a></div></details><details class="collection-menu-submenu"><summary>Net Metering</summary><div class="collection-menu-items"><a href="/netmetering#entry">Manual Post</a><a href="/netmetering#teller">Teller</a><a href="/netmetering#new-consumer">New Consumer</a><a href="/netmetering#reading-schedule">Reading Schedule</a><details class="collection-menu-submenu"><summary>Rates</summary><div class="collection-menu-items" id="netmetering-rate-menu"><a href="/netmetering#rates" id="rates-open">Edit Rates</a><a href="/netmetering#bill-list">All available months</a></div></details><a href="/netmetering#payment-posting">Post Payment</a></div></details><details class="collection-menu-submenu"><summary>BAPA</summary><div class="collection-menu-items"><a href="/itdata#bapa-reports">BAPA Reports</a></div></details></div></details><details class="collection-menu-submenu"><summary>Disco Analysis</summary><div class="collection-menu-items"><a href="/disco-analysis">Disconnection Analysis</a></div></details><details class="collection-menu-submenu"><summary>Route Analysis</summary><div class="collection-menu-items"><a href="/route-reading">Route Monitoring Reading</a><a href="/route-unpaid">Route Monitoring for Unpaid</a></div></details></div></details><details class="collection-menu"><summary>Cashiering</summary><div class="collection-menu-items"><a href="/compromise-agreement-monitoring">Compromise Agreements</a><a href="/receipts">Receipts</a><a href="/compromise-agreement-monitoring#teller">Teller</a></div></details><details class="collection-menu"><summary>Accounting</summary><div class="collection-menu-items"><a href="/membership-accounting">Membership Accounting Codes</a></div></details><details class="collection-menu"><summary>Engineering Analysis</summary><div class="collection-menu-items"><a href="/engineering-data">Feeder Engineering Data</a><a href="/engineering-feeder-ratecode">Feeder and RateCode Summary</a></div></details><details class="collection-menu"><summary>Data Operations</summary><div class="collection-menu-items"><a href="/sales-replication">Sales Replication</a></div></details><a href="/itdata">Infotech Data Reports</a><a href="/settings">Settings</a><details class="collection-menu menu-align-right"><summary>Checker</summary><div class="collection-menu-items"><a href="/rate-checker">Approved-rate Checker</a><a href="/lifeline-checker">Lifeline Variance Checker</a><a href="/lifeline-paid-posting">Lifeline Paid Posting</a></div></details></nav>';
      content=content.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/,mainNav);
      content=content.replace('<a href="/membership-accounting">Membership Accounting Codes</a>','<a href="/membership-accounting">Membership Accounting Codes</a><a href="/mfsr">Monthly Financial Statement Report</a><a href="/other-charges-report">Other Charges Collection</a>');
      content=content.replace('<a href="/cnpl-accounts">Account List</a><a href="/collection-monitoring">Collection Monitoring</a>','<a href="/cnpl-accounts">Account List</a><a href="/cnpl-collection-monitoring">Collection Monitoring</a>');
      content=content.replace('<a href="/engineering-feeder-ratecode">Feeder and RateCode Summary</a>','<a href="/engineering-feeder-ratecode">Feeder and RateCode Summary</a><a href="/feeder-mapping-settings">Feeder Mapping Settings</a>');
      content=content.replace('<a href="/feeder-mapping-settings">Feeder Mapping Settings</a>','<a href="/feeder-mapping-settings">Feeder Mapping Settings</a><a href="/engineering-meters">Meter Inventory Report</a><a href="/engineering-substations">Substation and Feeder Report</a>');
      content=content.replace('<a href="/settings">Settings</a>','<details class="collection-menu"><summary>Membership</summary><div class="collection-menu-items"><a href="/membership-report">Security Deposit Report</a><a href="/membership-account-verification">Account verification</a><a href="/itdata#membership-posting">Membership payments</a></div></details><details class="collection-menu menu-align-right"><summary>ECPay</summary><div class="collection-menu-items"><a href="/ecpay#unpaid">Unpaid Data</a><a href="/ecpay-query-builder">Transaction Query Builder</a></div></details><details class="collection-menu menu-align-right"><summary>Settings</summary><div class="collection-menu-items"><a href="/settings">Database Settings</a><a href="/settings#reports-print-settings">Reports Print Settings</a><a href="/status-dashboard">Status Monitoring</a></div></details>');
      if(['sales.html','accounting.html','register.html'].includes(path.basename(file)))content=content.replaceAll('Print / Export','Print Report').replace('</body>','<script type="module" src="/excel-export.js?v=2"></script></body>');
      content=content.replace('</head>','<link rel="stylesheet" href="/theme.css?v=1"><link rel="stylesheet" href="/report-layout-designer.css?v=5"><link rel="stylesheet" href="/lantern-global.css?v=4"><link rel="stylesheet" href="/compromise-lantern.css?v=2"><script>try{document.documentElement.dataset.theme=localStorage.getItem("samelco-theme")==="dark"?"dark":"normal"}catch{}</script></head>');
      content=content.replace('</nav>','<label class="theme-control"><span>Theme</span><select id="theme-select" aria-label="Choose color theme"><option value="normal">Normal</option><option value="dark">Dark</option></select></label></nav>');
      content=content.replace('</body>','<script src="/theme.js?v=2"></script><script type="module" src="/report-layout-designer.js?v=5"></script><script type="module" src="/search-recent.js?v=2"></script></body>');
      const body=Buffer.from(content);res.writeHead(200,{'Content-Type':`${type}; charset=utf-8`,'Content-Length':body.length,'Cache-Control':'no-store'});return res.end(body)
    }
    const stat=await fs.stat(file);res.writeHead(200,{'Content-Type':`${type}; charset=utf-8`,'Content-Length':stat.size});createReadStream(file).pipe(res)
  }catch{json(res,404,{error:'Not found'})}
}
async function discoReport(f) {
  if(f.mode==='delinquent')return delinquentReport({...f,minBills:1,minAmount:0},databases,delinquentSqlAsync);
  const selected=f.database==='all'?databases:databases.filter(d=>d.database===f.database);
  const suffix={regular:'',individual:'_bi',mother:'_bm'}[f.source];
  const groups=await Promise.all(selected.map(async office=>{
    const location=[f.area?`x.Area='${f.area}'`:'',f.book?`x.Book='${f.book}'`:''].filter(Boolean);
    let statement;
    if(['unpaid-disconnected','unpaid-still','delinquent'].includes(f.mode)){
      const still=f.mode==='unpaid-still';
      const range=`Date >= '${f.from}' AND Date < DATE_ADD('${f.to}', INTERVAL 1 DAY)`;
      // Group event dates before joining bills to avoid multiplying unpaid balances.
      statement=`SELECT x.Code,x.AccountNumber,x.Name,x.Address,x.Area,x.Book,ld.DisconnectionDate,lr.ReconnectionDate,x.BillMonth,x.KilowattHour,x.TotalBill,m.ConnStatus FROM billhistory${suffix} x ${still?'INNER':'LEFT'} JOIN master${suffix} m ON m.Code=x.Code INNER JOIN (SELECT Code,MAX(Date) AS DisconnectionDate FROM disconnection${suffix} ${still?'':`WHERE ${range}`} GROUP BY Code) ld ON ld.Code=x.Code LEFT JOIN (SELECT Code,MAX(Date) AS ReconnectionDate FROM reconnection${suffix} GROUP BY Code) lr ON lr.Code=x.Code WHERE UPPER(TRIM(IFNULL(x.flag_paid,''))) <> 'Y' AND IFNULL(x.TotalBill,0)>0 ${still?`AND ld.DisconnectionDate >= '${f.from}' AND ld.DisconnectionDate < DATE_ADD('${f.to}', INTERVAL 1 DAY) AND (lr.ReconnectionDate IS NULL OR lr.ReconnectionDate < ld.DisconnectionDate)`:''} ${location.map(c=>' AND '+c).join('')} ORDER BY ld.DisconnectionDate,x.AccountNumber,CONCAT('20',RIGHT(x.BillMonth,2),LEFT(x.BillMonth,2))`;
      return parse(await sqlAsync(office.database,statement),['code','account','name','address','area','book','date','reconnectionDate','billMonth','kwh','totalBill','status']).map(row=>({...num(row,['kwh','totalBill']),office:office.label,accountStatus:still?'STILL DISCONNECTED':'Disconnected during selected period'}));
    }
    if(f.mode==='long'){
      statement=`SELECT x.Code,x.AccountNumber,x.Name,x.Address,x.Area,x.Book,x.DisconnectionDate,x.ConnStatus,DATEDIFF(CURDATE(),x.DisconnectionDate) FROM master${suffix} x WHERE x.ConnStatus='D' AND x.DisconnectionDate>'0000-00-00' AND DATEDIFF(CURDATE(),x.DisconnectionDate)>=${f.days} ${location.map(c=>' AND '+c).join('')} ORDER BY x.DisconnectionDate,x.Area,x.Book`;
    }else{
      const table=f.mode==='disconnected'?'disconnection':'reconnection';
      statement=`SELECT x.Code,x.AccountNumber,x.Name,COALESCE(m.Address,''),x.Area,x.Book,x.Date,COALESCE(m.ConnStatus,''),NULL FROM ${table}${suffix} x LEFT JOIN master${suffix} m ON m.Code=x.Code WHERE x.Date BETWEEN '${f.from}' AND '${f.to}' ${location.map(c=>' AND '+c).join('')} ORDER BY x.Date,x.Area,x.Book`;
    }
    return parse(await sqlAsync(office.database,statement),['code','account','name','address','area','book','date','status','days']).map(row=>({...row,office:office.label,days:row.days===''?null:Number(row.days)}));
  }));
  return {rows:groups.flat(),filters:f,generatedAt:new Date().toISOString()};
}
const salesFields=["GenSysCharge","PowerActRateRed","TCDemandCharge","TCTransSystemCharge","AncillaryServiceCharge","AncillaryServiceDemandCharge","SystemLossCharge","SysLossRefund","UCNPCStrandedDebts","UCNPCStrandedContCost","UCME","UCME_Redci","UCEqTaxesAndRoyalties","UCEC","FitAll","GEA_ALL","DCDemandCharge","DCDistributionCharge","SCSupplySysCharge","SCRetCustCharge","MCSystemCharge","MCRetailCustCharge","MCC","MCC_Substation","EVAT_GenCharge","EVAT_Trans_Charge","EVAT_SystemLoss","EVAT_Dist_Charge","EVAT_OtherVat","LifelineCollect","LifelineDiscSubs","senior_citizen_disc","senior_citizen_subsidy","RPPD","ICCS","TrueUp","GenRefund","TransRefund","SeniorRefund","RealPropertyTax","OCAmount1","OCAmount2","OCAmount3","OCAmount4","OCAmount5","OCAmount6","OCAmount7","OCAmount8","OCAmount9","OCAmount10"];
const checkerRates={GenSysCharge:['Generation Charge','kWh','GenSysCharge'],TCTransSystemCharge:['Transmission System','kWh','TCTransSystemCharge'],AncillaryServiceCharge:['Ancillary Service Charge','kWh','AncillaryServiceCharge'],AncillaryServiceDemandCharge:['Ancillary Demand Charge','demand','AncillaryServiceDemandCharge'],SystemLossCharge:['System Loss','kWh','SystemLossCharge'],DCDistributionCharge:['Distribution System','kWh','DCDistributionCharge'],SCSupplySysCharge:['Supply System','kWh','SCSupplySysCharge'],SCRetCustCharge:['Supply Retail','consumer','SCRetCustCharge'],MCSystemCharge:['Metering System','kWh','MCSystemCharge'],MCRetailCustCharge:['Metering Retail','consumer','MCRetailCustCharge'],MCC:['MCC','kWh','MCC'],MCC_Substation:['MCC Others','kWh','MCC_Substation'],LifelineSubsidyCharge:['Lifeline Rate Subsidy','kWh','LifelineDiscSubs'],LifelineDiscountCharge:['Lifeline Discount','bill','LifelineDiscSubs'],senior_citizen_subsidy:['Senior Citizen Subsidy','kWh','Senior_Subsidy'],ICCS:['ICCS','kWh','ICCS'],UCNPCStrandedDebts:['NPC Stranded Debt','kWh','UCNPCStrandedDebts'],UCME:['Missionary Electrification','kWh','UCME'],UCME_Redci:['Missionary RED-CI','kWh','UCME_Redci'],UCEC:['Environmental Charge','kWh','UCEC'],FitAll:['FIT-All','kWh','FitAll'],GEA_ALL:['GEA-All','kWh','GEA_ALL'],EVAT_GenCharge:['VAT – Generation','kWh','GenCharge'],EVAT_Trans_Charge:['VAT – Transmission','kWh','Trans_Charge'],EVAT_SystemLoss:['VAT – System Loss','kWh','SystemLoss'],EVAT_Dist_Charge:['VAT – Distribution','kWh','Dist_Charge'],EVAT_OtherVat:['VAT – Others','kWh','OtherVat']};
checkerRates.senior_citizen_disc=['Senior Citizen 5% Discount','charge','Senior_Subsidy'];
checkerRates.REX=["REC's",'kWh','REX'];
salesFields.push('REX');
const seniorDiscountFields=['GenSysCharge','SystemLossCharge','TCDemandCharge','TCTransSystemCharge','DCDistributionCharge','ICCrossSubsidyCharge','MCRetailCustCharge','MCSystemCharge','SCRetCustCharge','SCSupplySysCharge','AncillaryServiceCharge','AncillaryServiceDemandCharge'];
const seniorDiscountBase=alias=>seniorDiscountFields.map(field=>`COALESCE(${alias}.${field},0)`).join('+');
const lifelineDiscountBase=(alias)=>salesFields.filter(field=>field!=='LifelineDiscSubs'&&!/^OCAmount\d+$/.test(field)).map(field=>`COALESCE(${alias}.${field},0)`).join('+');
const lifelineFlagged=(alias)=>`UPPER(TRIM(COALESCE(${alias}.flagLifeline,''))) IN ('1','Y','YES','TRUE')`;
const isBillLifeline=(alias)=>`(${lifelineFlagged(alias)} OR EXISTS(SELECT 1 FROM master lm WHERE lm.Code=${alias}.Code AND ${lifelineFlagged('lm')}))`;
const noLifelineOtherCharges=(alias)=>`(UPPER(COALESCE(${alias}.OCC_flag,''))<>'Y' OR (${Array.from({length:10},(_,index)=>`COALESCE(${alias}.OCAmount${index+1},0)=0`).join(' AND ')}))`;
const lifelineSubsidyEligible=(alias)=>`(NOT ${isBillLifeline(alias)} OR COALESCE(${alias}.KilowattHour,0)>50 OR (${alias}.RateCode='R' AND COALESCE(${alias}.KilowattHour,0)<=50 AND ${noLifelineOtherCharges(alias)} AND NOT EXISTS(SELECT 1 FROM master sm WHERE sm.Code=${alias}.Code AND sm.senior_citizen=1)))`;
const normalizedLifelineComponent=(alias)=>`IF(${isBillLifeline(alias)} AND COALESCE(${alias}.KilowattHour,0)<=50,-ABS(${lifelineDiscountBase(alias)}),COALESCE(${alias}.LifelineDiscSubs,0))`;
const salesAuditField=(field,alias='bh',normalizeLifeline=true)=>field==='LifelineDiscSubs'&&normalizeLifeline?normalizedLifelineComponent(alias):`COALESCE(${alias}.${field},0)`;
const seniorSubsidyRate=billMonth=>billMonth==='0826'?.0073:billMonth==='0726'?.0064:billMonth==='0626'?.0056:null;
const seniorSubsidyEligible=table=>`EXISTS(SELECT 1 FROM master sm WHERE sm.Code=${table}.Code AND (sm.senior_citizen=0 OR (sm.senior_citizen=1 AND ${table}.KilowattHour>100)))`;
const ercPrefixes={R:'Res',C:'Com',I:'Ind',P:'Pub',S:'Str',H:'CHV',B:'B',L:'BS',V:'PHV'};
async function roundedRegularRateTotals(database,billMonth,query){
  const fields=[...Object.keys(checkerRates),'senior_citizen_disc'],keys=['area','rateCode','grid'];
  const expressions=fields.map((component,index)=>{
    const suffix=checkerRates[component]?.[2],seniorDiscount=component==='senior_citizen_disc',seniorSubsidy=component==='senior_citizen_subsidy',lifelineSubsidy=component==='LifelineSubsidyCharge',lifelineDiscount=component==='LifelineDiscountCharge',vatDistribution=component==='EVAT_Dist_Charge';
    const rate=seniorDiscount?'0.05':seniorSubsidy&&seniorSubsidyRate(billMonth)!==null?String(seniorSubsidyRate(billMonth)):`CASE h.RateCode ${Object.entries(ercPrefixes).map(([code,prefix])=>`WHEN '${code}' THEN ${['LifelineSubsidyCharge','LifelineDiscountCharge'].includes(component)&&code==='B'?`COALESCE(NULLIF(erc.B_${suffix},0),erc.Res_${suffix})`:`COALESCE(erc.${prefix}_${suffix},0)`}`).join(' ')} ELSE 0 END`;
    const discountEligible=`(COALESCE(h.KilowattHour,0)<=50 AND ${isBillLifeline('h')})`,seniorDiscountEligible=`EXISTS(SELECT 1 FROM master sm WHERE sm.Code=h.Code AND sm.senior_citizen=1 AND h.KilowattHour<=100 AND NOT(${isBillLifeline('h')} AND h.KilowattHour<=50))`,seniorEligible=seniorSubsidyEligible('h',billMonth),subsidyEligible=lifelineSubsidyEligible('h');
    const demand=vatDistribution?`(h.RateCode='H')`:'0=1',basis=checkerRates[component]?.[1]||'kWh',quantity=seniorDiscount?`(${seniorDiscountBase('h')})`:lifelineSubsidy||seniorSubsidy||lifelineDiscount?`COALESCE(h.KilowattHour,0)`:basis==='consumer'?'1':basis==='demand'?`COALESCE(h.Multiplier,0)*COALESCE(h.Demand,0)`:`COALESCE(h.KilowattHour,0)`,base=seniorDiscount?`-(${quantity})*0.05`:lifelineDiscount?`-ABS(${lifelineDiscountBase('h')})`:lifelineSubsidy?`IF(${subsidyEligible},${quantity}*(${rate}),0)`:seniorSubsidy?`IF(${seniorEligible},${quantity}*(${rate}),0)`:basis==='demand'?`${quantity}*(${rate})`:`${quantity}*(${rate})`,eligible=seniorDiscount?seniorDiscountEligible:lifelineDiscount?discountEligible:'1',fixed=vatDistribution?`CASE WHEN h.RateCode IN ('R','B') THEN 0.6 WHEN h.RateCode IN ('P','C','S','H') THEN 8.2644 ELSE 0 END`:'0',expected=vatDistribution?`ROUND(IF(${demand},COALESCE(h.Multiplier,0)*COALESCE(h.Demand,0)*(${rate}),COALESCE(h.KilowattHour,0)*(${rate}))+(${fixed}),2)`:seniorDiscount||lifelineDiscount?`IF(${eligible},ROUND(${base},2),0)`: `ROUND(${base},2)`;
    keys.push(`expected${index+1}`);return`COALESCE(SUM(${expected}),0) expected${index+1}`;
  });
  const output=await query(database,`SELECT h.Area,h.RateCode,h.Grid,${expressions.join(',')} FROM billhistory h LEFT JOIN tblERC erc ON erc.BillMonth=h.BillMonth AND erc.Grid=h.Grid WHERE h.BillMonth='${billMonth}' AND COALESCE(h.RateCode,'') NOT IN ('B','L') GROUP BY h.Area,h.RateCode,h.Grid`),rows=parse(output,keys);
  return new Map(rows.map(row=>[`${row.area}|${row.rateCode}|${row.grid}`,Object.fromEntries(fields.map((field,index)=>[field,Number(row[`expected${index+1}`]||0)]))]));
}
async function roundedBapaRateTotals(database,billMonth,query){
  const excluded=new Set(['LifelineSubsidyCharge','LifelineDiscountCharge','senior_citizen_disc','senior_citizen_subsidy']),fields=Object.keys(checkerRates).filter(field=>!excluded.has(field)),keys=['area','rateCode','grid'];
  const expressions=fields.map((component,index)=>{
    const suffix=checkerRates[component][2],rate=`CASE h.RateCode ${Object.entries(ercPrefixes).map(([code,prefix])=>`WHEN '${code}' THEN COALESCE(erc.${prefix}_${suffix},0)`).join(' ')} ELSE 0 END`,basis=checkerRates[component][1],vatDistribution=component==='EVAT_Dist_Charge',quantity=basis==='consumer'?'1':basis==='demand'?`COALESCE(h.Multiplier,0)*COALESCE(h.Demand,0)`:`COALESCE(h.KilowattHour,0)`,fixed=vatDistribution?`IF(h.RateCode='B',0.6*(SELECT COUNT(*) FROM billhistory_bi bi WHERE bi.BillMonth=h.BillMonth AND bi.Area=h.Area AND bi.Book=h.Book),0)`:'0';
    keys.push(`expected${index+1}`);return`COALESCE(SUM(ROUND((${quantity})*(${rate})+(${fixed}),2)),0) expected${index+1}`;
  });
  const output=await query(database,`SELECT h.Area,h.RateCode,h.Grid,${expressions.join(',')} FROM billhistory_bm h LEFT JOIN tblERC erc ON erc.BillMonth=h.BillMonth AND erc.Grid=h.Grid WHERE h.BillMonth='${billMonth}' AND COALESCE(h.RateCode,'') IN ('B','L') GROUP BY h.Area,h.RateCode,h.Grid`),rows=parse(output,keys);
  return new Map(rows.map(row=>[`${row.area}|${row.rateCode}|${row.grid}`,Object.fromEntries(fields.map((field,index)=>[field,Number(row[`expected${index+1}`]||0)]))]));
}
async function ercRate(database,billMonth,grid,rateCode,component,query){const specialRate=component==='senior_citizen_disc'?.05:component==='senior_citizen_subsidy'?seniorSubsidyRate(billMonth):null;if(specialRate!==null)return specialRate;const prefix=ercPrefixes[rateCode],definition=checkerRates[component];if(!prefix||!definition)return null;const column=['LifelineSubsidyCharge','LifelineDiscountCharge'].includes(component)&&rateCode==='B'?`COALESCE(NULLIF(B_LifelineDiscSubs,0),Res_LifelineDiscSubs)`:`${prefix}_${definition[2]}`,output=await query(database,`SELECT ${column} FROM tblERC WHERE BillMonth='${billMonth}' AND Grid=${grid} LIMIT 1`),value=String(output??'').trim();return value===''?null:Number(value)}
async function ercRateCatalog(database,billMonth,query){const columns=[],keys=[];for(const [rateCode,prefix] of Object.entries(ercPrefixes))for(const [component,definition] of Object.entries(checkerRates)){columns.push(`${prefix}_${definition[2]}`);keys.push(`${rateCode}|${component}`)}const rows=parse(await query(database,`SELECT Grid,${columns.join(',')} FROM tblERC WHERE BillMonth='${billMonth}'`),['grid',...keys]),catalog={};for(const row of rows){const grid=Number(row.grid);for(const rateCode of Object.keys(ercPrefixes)){const values={};for(const component of Object.keys(checkerRates)){const value=row[`${rateCode}|${component}`],fallback=['LifelineSubsidyCharge','LifelineDiscountCharge'].includes(component)&&rateCode==='B'&&Number(value)===0?row[`R|${component}`]:value;values[component]=component==='senior_citizen_subsidy'&&seniorSubsidyRate(billMonth)!==null?seniorSubsidyRate(billMonth):fallback===''?null:Number(fallback)}catalog[`${database}|${grid}|${rateCode}`]=values}}return catalog}
async function salesReport(database,billMonth,source='all',grid='all',accountStatus='all',query){
  const selected=database==='all'?databases:databases.filter(item=>item.database===database);if(!selected.length)throw new Error('Invalid office');
  const gridCondition=grid==='all'?'':` AND Grid=${grid}`,part=(table,condition,hasLateBill)=>{const masterTable=table==='billhistory_bm'?'master_bm':'master',statusCondition=accountStatus==='all'?'':` AND EXISTS(SELECT 1 FROM ${masterTable} cs WHERE cs.Code=bh.Code AND UPPER(COALESCE(cs.ConnStatus,''))='${accountStatus}')`,vatDistributionAdderBasis=table==='billhistory_bm'?`COALESCE(SUM((SELECT COUNT(*) FROM billhistory_bi bi WHERE bi.BillMonth=bh.BillMonth AND bi.Area=bh.Area AND bi.Book=bh.Book)),0)`:'COUNT(entry)',lateBill=table==='billhistory'&&hasLateBill?`COALESCE(SUM(IF(UPPER(COALESCE(flag_latebill,''))='Y',COALESCE(TotalBill,0),0)),0)`:'0',lifelineSubsidyEligibleSql=table==='billhistory'?lifelineSubsidyEligible('bh'):'0',lifelineDiscountEligible=table==='billhistory'?`(bh.KilowattHour<=50 AND ${isBillLifeline('bh')})`:'0',seniorEligible=table==='billhistory'?seniorSubsidyEligible('bh',billMonth):'0',seniorDiscountEligible=table==='billhistory'?`EXISTS(SELECT 1 FROM master sm WHERE sm.Code=bh.Code AND sm.senior_citizen=1 AND bh.KilowattHour<=100 AND NOT(sm.flagLifeline=1 AND bh.KilowattHour<=50))`:'0';return`SELECT Area,RateCode,Grid,COUNT(entry) consumers,COALESCE(SUM(KilowattHour),0) kwh,COALESCE(SUM(TotalBill),0) totalBill,${lateBill} lateBill,COALESCE(SUM(COALESCE(Multiplier,0)*COALESCE(Demand,0)),0) ancillaryDemandBasis,${vatDistributionAdderBasis} vatDistributionAdderBasis,COALESCE(SUM(IF(${lifelineSubsidyEligibleSql},KilowattHour,0)),0) lifelineSubsidyBasis,COALESCE(SUM(IF(COALESCE(LifelineDiscSubs,0)>0,LifelineDiscSubs,0)),0) lifelineSubsidyCharge,COALESCE(SUM(IF(${lifelineDiscountEligible},ABS(${lifelineDiscountBase('bh')}),0)),0) lifelineDiscountBasis,COALESCE(SUM(IF(${lifelineDiscountEligible},-ABS(${lifelineDiscountBase('bh')}),IF(COALESCE(LifelineDiscSubs,0)<0,LifelineDiscSubs,0))),0) lifelineDiscountCharge,COALESCE(SUM(IF(${seniorEligible},KilowattHour,0)),0) seniorSubsidyBasis,COALESCE(SUM(IF(${seniorDiscountEligible},${seniorDiscountBase('bh')},0)),0) seniorDiscountBasis,${salesFields.map((field,index)=>`COALESCE(SUM(${salesAuditField(field,'bh',table==='billhistory')}),0) c${index+1}`).join(',')} FROM ${table} bh WHERE BillMonth='${billMonth}' AND ${condition}${gridCondition}${statusCondition} GROUP BY Area,RateCode,Grid`};
  const keys=['area','rateCode','grid','consumers','kwh','totalBill','lateBill','ancillaryDemandBasis','vatDistributionAdderBasis','lifelineSubsidyBasis','lifelineSubsidyCharge','lifelineDiscountBasis','lifelineDiscountCharge','seniorSubsidyBasis','seniorDiscountBasis',...salesFields],officeRows=(await Promise.all(selected.map(async office=>{const sourceQueries=[];if(source!=='bapa')sourceQueries.push(part('billhistory',"COALESCE(RateCode,'') NOT IN ('B','L')",false));if(source!=='regular')sourceQueries.push(part('billhistory_bm',"COALESCE(RateCode,'') IN ('B','L')",false));const statement=`SELECT Area,RateCode,Grid,SUM(consumers),SUM(kwh),SUM(totalBill),SUM(lateBill),SUM(ancillaryDemandBasis),SUM(vatDistributionAdderBasis),SUM(lifelineSubsidyBasis),SUM(lifelineSubsidyCharge),SUM(lifelineDiscountBasis),SUM(lifelineDiscountCharge),SUM(seniorSubsidyBasis),SUM(seniorDiscountBasis),${salesFields.map((_,index)=>`SUM(c${index+1})`).join(',')} FROM (${sourceQueries.join(' UNION ALL ')}) x GROUP BY Area,RateCode,Grid ORDER BY Area,RateCode,Grid`;return parse(await query(office.database,statement),keys).map(row=>({...num(row,keys.slice(2)),office:office.label,officeDatabase:office.database}))}))).flat(),rowMap=new Map;
  if(source!=='regular'){
    const bapaLifelineRows=(await Promise.all(selected.map(async office=>{
      const motherGrid=grid==='all'?'':` AND Grid=${grid}`;
      const biSeniorSubsidyEligible=billMonth==='0726'?`m.senior_citizen=0`:['0626','0826'].includes(billMonth)?`((m.senior_citizen=0 AND bi.Grid=1) OR (m.senior_citizen=1 AND bi.KilowattHour>100))`:'1';
      const statement=`SELECT bm.Area,bm.RateCode,bm.Grid,COALESCE(SUM(IF(NOT ${lifelineFlagged('m')} OR bi.KilowattHour>50,bi.KilowattHour,0)),0),COALESCE(SUM(IF(bi.LifelineDiscSubs>0,bi.LifelineDiscSubs,0)),0),COALESCE(SUM(IF(${lifelineFlagged('m')} AND bi.KilowattHour<=50,ABS(COALESCE(bi.TotalBill,0)-COALESCE(bi.LifelineDiscSubs,0)),0)),0),COALESCE(SUM(IF(bi.LifelineDiscSubs<0,bi.LifelineDiscSubs,0)),0),COALESCE(SUM(IF(m.senior_citizen=1 AND bi.KilowattHour<=100 AND NOT(${lifelineFlagged('m')} AND bi.KilowattHour<=50),${seniorDiscountBase('bi')},0)),0),COALESCE(SUM(COALESCE(bi.senior_citizen_disc,0)),0),COALESCE(SUM(IF(${biSeniorSubsidyEligible},bi.KilowattHour,0)),0),COALESCE(SUM(COALESCE(bi.senior_citizen_subsidy,0)),0) FROM (SELECT DISTINCT Area,Book,RateCode,Grid FROM billhistory_bm WHERE BillMonth='${billMonth}' AND COALESCE(RateCode,'') IN ('B','L')${motherGrid}) bm INNER JOIN billhistory_bi bi ON bi.BillMonth='${billMonth}' AND bi.Area=bm.Area AND bi.Book=bm.Book LEFT JOIN master_bi m ON m.Code=bi.Code GROUP BY bm.Area,bm.RateCode,bm.Grid`;
      return parse(await query(office.database,statement),['area','rateCode','grid','lifelineSubsidyBasis','lifelineSubsidyCharge','lifelineDiscountBasis','lifelineDiscountCharge','seniorDiscountBasis','senior_citizen_disc','seniorSubsidyBasis','senior_citizen_subsidy']).map(row=>({...num(row,['grid','lifelineSubsidyBasis','lifelineSubsidyCharge','lifelineDiscountBasis','lifelineDiscountCharge','seniorDiscountBasis','senior_citizen_disc','seniorSubsidyBasis','senior_citizen_subsidy']),officeDatabase:office.database}));
    }))).flat(),bapaLifelineMap=new Map(bapaLifelineRows.map(row=>[`${row.officeDatabase}|${row.area}|${row.rateCode}|${row.grid}`,row]));
    for(const row of officeRows){if(!['B','L'].includes(row.rateCode))continue;const individual=bapaLifelineMap.get(`${row.officeDatabase}|${row.area}|${row.rateCode}|${row.grid}`);if(!individual)continue;for(const field of ['lifelineSubsidyBasis','lifelineSubsidyCharge','lifelineDiscountBasis','lifelineDiscountCharge','seniorDiscountBasis','senior_citizen_disc','seniorSubsidyBasis','senior_citizen_subsidy'])row[field]=individual[field]}
  }
  for(const row of officeRows){const key=`${row.officeDatabase}|${row.area}|${row.rateCode}|${row.grid}`,current=rowMap.get(key)??Object.fromEntries(keys.map(field=>[field,['area','rateCode'].includes(field)?row[field]:0]));current.grid=row.grid;current.office=row.office;current.officeDatabase=row.officeDatabase;current.adjustment??=0;for(const field of keys.slice(3))current[field]+=row[field];rowMap.set(key,current)}
  const supplementalRate=source==='regular'?" AND COALESCE(RateCode,'') NOT IN ('B','L')":source==='bapa'?" AND COALESCE(RateCode,'') IN ('B','L')":'',supplementalStatus=alias=>accountStatus==='all'?'':` AND EXISTS(SELECT 1 FROM master cs WHERE cs.Code=${alias}.Code AND UPPER(COALESCE(cs.ConnStatus,''))='${accountStatus}')`,supplementalRows=(await Promise.all(selected.map(async office=>{const statement=`SELECT Area,RateCode,Grid,SUM(lateBill),SUM(adjustment) FROM (SELECT Area,RateCode,Grid,COALESCE(TotalBill,0) lateBill,0 adjustment FROM billhistory_latebill lb WHERE BillMonth='${billMonth}'${gridCondition}${supplementalRate}${supplementalStatus('lb')} UNION ALL SELECT Area,RateCode,Grid,0 lateBill,COALESCE(TotalBill,0) adjustment FROM billhistory_adjust ba WHERE BillMonth='${billMonth}'${gridCondition}${supplementalRate}${supplementalStatus('ba')}) x GROUP BY Area,RateCode,Grid`;return parse(await query(office.database,statement),['area','rateCode','grid','lateBill','adjustment']).map(row=>({...num(row,['grid','lateBill','adjustment']),office:office.label,officeDatabase:office.database}))}))).flat();
  for(const row of supplementalRows){const key=`${row.officeDatabase}|${row.area}|${row.rateCode}|${row.grid}`,current=rowMap.get(key)??Object.fromEntries(keys.map(field=>[field,['area','rateCode'].includes(field)?row[field]:0]));current.grid=row.grid;current.office=row.office;current.officeDatabase=row.officeDatabase;current.lateBill=(current.lateBill||0)+row.lateBill;current.adjustment=(current.adjustment||0)+row.adjustment;rowMap.set(key,current)}
  const manualRows=portableDb.prepare(`SELECT database_name officeDatabase,area,rate_code rateCode,grid,entry_type,amount FROM manual_sales_entry WHERE bill_month=? AND database_name IN (${selected.map(()=>'?').join(',')})${accountStatus==='all'?'':' AND account_status=?'}`).all(billMonth,...selected.map(item=>item.database),...(accountStatus==='all'?[]:[accountStatus]));
  for(const row of manualRows){const office=selected.find(item=>item.database===row.officeDatabase),key=`${row.officeDatabase}|${row.area}|${row.rateCode}|${row.grid}`,current=rowMap.get(key)??Object.fromEntries(keys.map(field=>[field,['area','rateCode'].includes(field)?row[field]:0]));current.grid=Number(row.grid);current.office=office?.label||row.officeDatabase;current.officeDatabase=row.officeDatabase;current.adjustment??=0;if(row.entry_type==='lateBill')current.lateBill=(current.lateBill||0)+Number(row.amount);else current.adjustment+=Number(row.amount);rowMap.set(key,current)}
  const rows=[...rowMap.values()].sort((a,b)=>a.office.localeCompare(b.office)||a.area.localeCompare(b.area)||a.rateCode.localeCompare(b.rateCode)||a.grid-b.grid),ercRates=Object.assign({},...await Promise.all(selected.map(office=>ercRateCatalog(office.database,billMonth,query))));
  const roundedByOffice=await Promise.all(selected.map(async office=>({database:office.database,regular:source==='bapa'?new Map():await roundedRegularRateTotals(office.database,billMonth,query),bapa:source==='regular'?new Map():await roundedBapaRateTotals(office.database,billMonth,query)})));
  for(const row of rows){const officeTotals=roundedByOffice.find(item=>item.database===row.officeDatabase),totals=officeTotals?.[(['B','L'].includes(row.rateCode)?'bapa':'regular')].get(`${row.area}|${row.rateCode}|${row.grid}`);if(totals)row.expectedAmounts=totals}
  const gridTables=source==='regular'?['billhistory']:source==='bapa'?['billhistory_bm']:['billhistory','billhistory_bm'],availableGrids=[...new Set((await Promise.all(selected.map(async office=>parse(await query(office.database,gridTables.map(table=>`SELECT DISTINCT Grid FROM ${table} WHERE BillMonth='${billMonth}'`).join(' UNION ')),['grid']).map(row=>Number(row.grid))))).flat().filter(Number.isFinite))].sort((a,b)=>a-b);
  return{generatedAt:new Date().toISOString(),database,label:database==='all'?'ALL OFFICES':selected[0].label,billMonth,source,grid,accountStatus,grids:availableGrids,areaNames,fields:[...salesFields,'lateBill','adjustment','ancillaryDemandBasis','vatDistributionAdderBasis','lifelineSubsidyBasis','lifelineSubsidyCharge','lifelineDiscountBasis','lifelineDiscountCharge','seniorSubsidyBasis','seniorDiscountBasis'],rows,ercRates,officeSchemas:Object.fromEntries(selected.map(({database})=>[database,query===salesSqlAsync?salesDatabaseName(database):database])),rateSource:'tblERC',sources:{nonBapa:'billhistory',bapa:'billhistory_bm',lateBills:'billhistory_latebill',adjustments:'billhistory_adjust'}};
}

async function salesBillDetails(database,billMonth,source,rateCode,component,grid,query){
  const selected=database==='all'?databases:databases.filter(item=>item.database===database),definition=checkerRates[component];
  if(!selected.length||!definition)throw new Error('This component has no approved rate for the selected filters.');
  if(['B','L'].includes(rateCode)&&['LifelineSubsidyCharge','LifelineDiscountCharge','senior_citizen_disc','senior_citizen_subsidy'].includes(component)){
    const [label,basis]=definition,lifelineSubsidy=component==='LifelineSubsidyCharge',seniorDiscount=component==='senior_citizen_disc',seniorSubsidy=component==='senior_citizen_subsidy',groups=await Promise.all(selected.map(async office=>{
      const rate=await ercRate(office.database,billMonth,grid,rateCode,component,query);if(rate==null)return{rows:[],summary:null,rate:null};
      const seniorSubsidyEligibleBi=`(m.senior_citizen=0 OR (m.senior_citizen=1 AND bi.KilowattHour>100))`,databaseExpression=seniorSubsidy?`COALESCE(bi.senior_citizen_subsidy,0)`:seniorDiscount?`COALESCE(bi.senior_citizen_disc,0)`:lifelineSubsidy?`IF(COALESCE(bi.LifelineDiscSubs,0)>0,COALESCE(bi.LifelineDiscSubs,0),0)`:`IF(COALESCE(bi.LifelineDiscSubs,0)<0,COALESCE(bi.LifelineDiscSubs,0),0)`,eligible=seniorSubsidy?seniorSubsidyEligibleBi:seniorDiscount?`(m.senior_citizen=1 AND bi.KilowattHour<=100 AND NOT(${lifelineFlagged('m')} AND bi.KilowattHour<=50))`:lifelineSubsidy?`(NOT ${lifelineFlagged('m')} OR bi.KilowattHour>50)`:`(${lifelineFlagged('m')} AND bi.KilowattHour<=50)`,expected=seniorSubsidy?`IF(${eligible},COALESCE(bi.KilowattHour,0)*${rate},0)`:seniorDiscount?`IF(${eligible},-((${seniorDiscountBase('bi')})*.05),0)`:lifelineSubsidy?`IF(${eligible},COALESCE(bi.KilowattHour,0)*${rate},0)`:`IF(${eligible},-ABS(COALESCE(bi.TotalBill,0)-COALESCE(bi.LifelineDiscSubs,0)),0)`,variance=`(${databaseExpression})-(${expected})`,linked=`bi.BillMonth='${billMonth}' AND EXISTS(SELECT 1 FROM billhistory_bm bm WHERE bm.BillMonth=bi.BillMonth AND bm.Area=bi.Area AND bm.Book=bi.Book AND bm.RateCode='${rateCode}' AND bm.Grid=${grid})`,from=`billhistory_bi bi LEFT JOIN master_bi m ON m.Code=bi.Code`,detailSql=`SELECT bi.Entry,bi.Code,bi.AccountNumber,bi.Name,bi.Address,bi.Area,bi.Book,bi.Sequence,bi.KilowattHour,bi.Multiplier,bi.Demand,${databaseExpression},${expected},${variance} FROM ${from} WHERE ${linked} AND ABS(${variance})>=0.005 ORDER BY ABS(${variance}) DESC LIMIT 1000`,summarySql=`SELECT COUNT(*),SUM(ABS(${variance})>=0.005),COALESCE(SUM(${databaseExpression}),0),COALESCE(SUM(${expected}),0),COALESCE(SUM(${variance}),0),COALESCE(SUM(ABS(${variance})),0) FROM ${from} WHERE ${linked}`;
      const [detailOutput,summaryOutput]=await Promise.all([salesSqlAsync(office.database,detailSql),salesSqlAsync(office.database,summarySql)]),rows=parse(detailOutput,['entry','code','accountNumber','name','address','area','book','sequence','kwh','multiplier','demand','databaseAmount','expectedAmount','variance']).map(row=>({office:office.label,source:'BAPA Individual',...num(row,['entry','code','kwh','multiplier','demand','databaseAmount','expectedAmount','variance'])})),summary=parse(summaryOutput,['bills','discrepantBills','databaseAmount','expectedAmount','variance','absoluteVariance']).map(row=>num(row,['bills','discrepantBills','databaseAmount','expectedAmount','variance','absoluteVariance']))[0];return{rows,summary,rate};
    })),rates=[...new Set(groups.map(group=>group.rate).filter(rate=>rate!=null))];
    if(!rates.length)throw new Error('No matching BAPA component rate was found.');if(rates.length>1)throw new Error('The selected offices have different BAPA component rates. Select one office.');const sum=key=>groups.reduce((total,group)=>total+(group.summary?.[key]||0),0),rows=groups.flatMap(group=>group.rows).sort((a,b)=>Math.abs(b.variance)-Math.abs(a.variance)).slice(0,1000);
    return{generatedAt:new Date().toISOString(),database,billMonth,source,rateCode,grid,component,label,basis,fixedAdder:0,rate:rates[0],rateSource:'tblERC',summary:{bills:sum('bills'),discrepantBills:sum('discrepantBills'),databaseAmount:sum('databaseAmount'),expectedAmount:sum('expectedAmount'),variance:sum('variance'),absoluteVariance:sum('absoluteVariance'),shown:rows.length},rows};
  }
  const [label,defaultBasis]=definition,basis=component==='EVAT_Dist_Charge'&&rateCode==='H'?'demand':defaultBasis,fixedAdder=component==='EVAT_Dist_Charge'?(['R','B'].includes(rateCode)?.6:['P','C','S','H'].includes(rateCode)?8.2644:0):0,tables=source==='regular'?[['Regular','billhistory']]:source==='bapa'?[['BAPA','billhistory_bm']]:['B','L'].includes(rateCode)?[['BAPA','billhistory_bm']]:[['Regular','billhistory']];
  const groups=await Promise.all(selected.flatMap(office=>tables.map(async([sourceLabel,table])=>{
    const rate=await ercRate(office.database,billMonth,grid,rateCode,component,query);if(rate==null)return{rows:[],summary:null,rate:null};const lifelineSubsidy=component==='LifelineSubsidyCharge',lifelineDiscount=component==='LifelineDiscountCharge',seniorDiscount=component==='senior_citizen_disc',seniorSubsidy=component==='senior_citizen_subsidy',subsidyEligible=table==='billhistory'?lifelineSubsidyEligible(table):'0',discountEligible=table==='billhistory'?`(${table}.KilowattHour<=50 AND ${isBillLifeline(table)})`:'0',seniorEligible=table==='billhistory'?seniorSubsidyEligible(table,billMonth):'0',seniorDiscountEligible=table==='billhistory'?`EXISTS(SELECT 1 FROM master sm WHERE sm.Code=${table}.Code AND sm.senior_citizen=1 AND ${table}.KilowattHour<=100 AND NOT(sm.flagLifeline=1 AND ${table}.KilowattHour<=50))`:'0',databaseExpression=lifelineSubsidy?`IF(COALESCE(LifelineDiscSubs,0)>0,COALESCE(LifelineDiscSubs,0),0)`:lifelineDiscount?`IF(COALESCE(LifelineDiscSubs,0)<0,LifelineDiscSubs,0)`:`COALESCE(${component},0)`,baseExpected=lifelineSubsidy?`IF(${subsidyEligible},COALESCE(KilowattHour,0)*${rate},0)`:lifelineDiscount?`IF(${discountEligible},-ABS(${lifelineDiscountBase(table)}),0)`:seniorDiscount?`IF(${seniorDiscountEligible},-((${seniorDiscountBase(table)})*.05),0)`:seniorSubsidy?`IF(${seniorEligible},COALESCE(KilowattHour,0)*${rate},0)`:basis==='consumer'?String(rate):basis==='demand'?`COALESCE(Multiplier,0)*COALESCE(Demand,0)*${rate}`:`COALESCE(KilowattHour,0)*${rate}`,adderExpected=fixedAdder&&rateCode==='B'&&table==='billhistory_bm'?`(${fixedAdder}*(SELECT COUNT(*) FROM billhistory_bi bi WHERE bi.BillMonth=${table}.BillMonth AND bi.Area=${table}.Area AND bi.Book=${table}.Book))`:String(fixedAdder),expected=fixedAdder?`ROUND((${baseExpected})+(${adderExpected}),2)`:`ROUND(${baseExpected},2)`,variance=`(${databaseExpression})-(${expected})`,condition=`BillMonth='${billMonth}' AND RateCode='${rateCode}' AND Grid=${grid}`,detailSql=`SELECT Entry,Code,AccountNumber,Name,Address,Area,Book,Sequence,KilowattHour,Multiplier,Demand,${databaseExpression},${expected},${variance} FROM ${table} WHERE ${condition} AND ABS(${variance})>=0.005 ORDER BY ABS(${variance}) DESC LIMIT 1000`,summarySql=`SELECT COUNT(*),SUM(ABS(${variance})>=0.005),COALESCE(SUM(${databaseExpression}),0),COALESCE(SUM(${expected}),0),COALESCE(SUM(${variance}),0),COALESCE(SUM(ABS(${variance})),0) FROM ${table} WHERE ${condition}`;
    const [detailOutput,summaryOutput]=await Promise.all([salesSqlAsync(office.database,detailSql),salesSqlAsync(office.database,summarySql)]),rows=parse(detailOutput,['entry','code','accountNumber','name','address','area','book','sequence','kwh','multiplier','demand','databaseAmount','expectedAmount','variance']).map(row=>({office:office.label,source:sourceLabel,...num(row,['entry','code','kwh','multiplier','demand','databaseAmount','expectedAmount','variance'])})),summary=parse(summaryOutput,['bills','discrepantBills','databaseAmount','expectedAmount','variance','absoluteVariance']).map(row=>num(row,['bills','discrepantBills','databaseAmount','expectedAmount','variance','absoluteVariance']))[0];return{rows,summary,rate};
  })));
  const rates=[...new Set(groups.map(group=>group.rate).filter(rate=>rate!=null))];if(!rates.length)throw new Error('No matching tblERC rate was found for this bill month, rate class, and grid.');if(rates.length>1)throw new Error('The selected offices have different tblERC rates. Select one office for an exact bill audit.');const rate=rates[0];
  const sum=key=>groups.reduce((total,group)=>total+(group.summary?.[key]||0),0),rows=groups.flatMap(group=>group.rows).sort((a,b)=>Math.abs(b.variance)-Math.abs(a.variance)).slice(0,1000);
  return{generatedAt:new Date().toISOString(),database,billMonth,source,rateCode,grid,component,label,basis,fixedAdder,rate,rateSource:'tblERC',summary:{bills:sum('bills'),discrepantBills:sum('discrepantBills'),databaseAmount:sum('databaseAmount'),expectedAmount:sum('expectedAmount'),variance:sum('variance'),absoluteVariance:sum('absoluteVariance'),shown:rows.length},rows};
}

async function salesReconciliationDetails(database,billMonth,source,rateCode,grid,query){
  const office=databases.find(item=>item.database===database);if(!office)throw new Error('Select one office to inspect problem bills.');
  const bapa=['B','L'].includes(rateCode),table=bapa?'billhistory_bm':'billhistory',baseFields=bapa?salesFields.filter(field=>!['senior_citizen_disc','senior_citizen_subsidy'].includes(field)):salesFields;
  const stored=baseFields.map(field=>field==='LifelineDiscSubs'&&!bapa?normalizedLifelineComponent('bh'):`COALESCE(bh.\`${field}\`,0)`).join('+'),individualSenior=bapa?`+(SELECT COALESCE(SUM(COALESCE(bi.senior_citizen_disc,0)+COALESCE(bi.senior_citizen_subsidy,0)),0) FROM billhistory_bi bi WHERE bi.BillMonth=bh.BillMonth AND bi.Area=bh.Area AND bi.Book=bh.Book)`:'';
  const audit=`(${stored}${individualSenior})`,variance=`(${audit}-COALESCE(bh.TotalBill,0))`,condition=`bh.BillMonth='${billMonth}' AND bh.RateCode='${rateCode}' AND bh.Grid=${grid}`;
  const detailSql=`SELECT bh.Entry,bh.Code,bh.AccountNumber,bh.Name,bh.Address,bh.Area,bh.Book,bh.Sequence,bh.KilowattHour,bh.TotalBill,${audit},${variance} FROM ${table} bh WHERE ${condition} AND ABS(${variance})>=0.005 ORDER BY ABS(${variance}) DESC LIMIT 1000`,summarySql=`SELECT COUNT(*),SUM(ABS(${variance})>=0.005),COALESCE(SUM(bh.TotalBill),0),COALESCE(SUM(${audit}),0),COALESCE(SUM(${variance}),0),COALESCE(SUM(ABS(${variance})),0) FROM ${table} bh WHERE ${condition}`;
  const [detailOutput,summaryOutput]=await Promise.all([salesSqlAsync(database,detailSql),salesSqlAsync(database,summarySql)]),rows=parse(detailOutput,['entry','code','accountNumber','name','address','area','book','sequence','kwh','statementAmount','auditAmount','variance']).map(row=>({office:office.label,source:bapa?'BAPA Mother + Individual Senior':'Regular',...num(row,['entry','code','kwh','statementAmount','auditAmount','variance'])})),summary=parse(summaryOutput,['bills','discrepantBills','statementAmount','auditAmount','variance','absoluteVariance']).map(row=>num(row,['bills','discrepantBills','statementAmount','auditAmount','variance','absoluteVariance']))[0];
  return{generatedAt:new Date().toISOString(),database,billMonth,source,rateCode,grid,table,bapa,summary:{...summary,shown:rows.length},rows};
}

async function membershipSecurityDepositReport(dateFrom,dateTo,search='',exportAll=false){
  const sources=membershipReportDatabaseCandidates.map(item=>({...item}));
  const statement=`SELECT p.ApplyID,CONVERT(varchar(10),p.SDepositDate,23),ISNULL(CAST(p.SDepositOR AS varchar(100)),''),CAST(p.SDeposit AS decimal(19,4)),ISNULL(CAST(m.AssignAccountNo AS varchar(100)),''),LTRIM(RTRIM(ISNULL(m.FirstName,'')+' '+ISNULL(m.MiddleName,'')+' '+ISNULL(m.LastName,'')+' '+ISNULL(m.ExtensionName,''))),ISNULL(CAST(m.Area AS varchar(100)),''),ISNULL(CAST(m.Book AS varchar(100)),'') FROM (SELECT ApplyID,SDeposit,SDepositDate,SDepositOR FROM dbo.Payments WHERE SDeposit IS NOT NULL AND SDeposit<>0 AND SDepositDate BETWEEN '${dateFrom}' AND '${dateTo}' GROUP BY ApplyID,SDeposit,SDepositDate,SDepositOR) p LEFT JOIN (SELECT ApplyID,MAX(AssignAccountNo) AssignAccountNo,MAX(FirstName) FirstName,MAX(MiddleName) MiddleName,MAX(LastName) LastName,MAX(ExtensionName) ExtensionName,MAX(Area) Area,MAX(Book) Book FROM dbo.MembershipDetails GROUP BY ApplyID) m ON m.ApplyID=p.ApplyID ORDER BY p.SDepositDate DESC,p.ApplyID DESC`;
  const qualityStatement=`SELECT COALESCE(SUM(CASE WHEN SDepositDate IS NULL THEN 1 ELSE 0 END),0),COALESCE(SUM(CASE WHEN SDepositOR IS NULL OR LTRIM(RTRIM(CAST(SDepositOR AS varchar(100))))='' THEN 1 ELSE 0 END),0) FROM (SELECT ApplyID,SDeposit,SDepositDate,SDepositOR FROM dbo.Payments WHERE SDeposit IS NOT NULL AND SDeposit<>0 GROUP BY ApplyID,SDeposit,SDepositDate,SDepositOR) p`;
  const loaded=await Promise.all(sources.map(async source=>{const [detailRaw,qualityRaw]=await Promise.all([localMembershipSqlServerAsync(source.database,statement),localMembershipSqlServerAsync(source.database,qualityStatement)]),quality=parse(qualityRaw,['undated','missingOR'])[0]||{};return{source,quality,rows:parse(detailRaw,['applyId','depositDate','orNumber','amount','accountNumber','memberName','area','book']).map(row=>({...num(row,['applyId','amount']),source:source.label,database:source.database}))}}));
  const allRows=loaded.flatMap(item=>item.rows),needle=search.trim().toLocaleLowerCase(),matches=needle?allRows.filter(row=>[row.applyId,row.orNumber,row.accountNumber,row.memberName,row.area,row.source].some(value=>String(value??'').toLocaleLowerCase().includes(needle))):allRows;
  const monthMap=new Map(),areaMap=new Map();
  for(const row of allRows){const month=row.depositDate.slice(0,7),monthItem=monthMap.get(month)||{month,transactions:0,applications:new Set(),amount:0};monthItem.transactions++;monthItem.applications.add(`${row.database}:${row.applyId}`);monthItem.amount+=row.amount;monthMap.set(month,monthItem);const area=row.area.trim()||'Unassigned',areaItem=areaMap.get(area)||{area,transactions:0,amount:0};areaItem.transactions++;areaItem.amount+=row.amount;areaMap.set(area,areaItem)}
  const byMonth=[...monthMap.values()].sort((a,b)=>a.month.localeCompare(b.month)).map(item=>({...item,applications:item.applications.size})),byArea=[...areaMap.values()].sort((a,b)=>b.amount-a.amount),amount=allRows.reduce((sum,row)=>sum+row.amount,0),dates=allRows.map(row=>row.depositDate).filter(Boolean).sort(),applications=new Set(allRows.map(row=>`${row.database}:${row.applyId}`));
  return{generatedAt:new Date().toISOString(),database:sources.map(item=>item.database).join(', '),databases:sources,table:'dbo.Payments + dbo.MembershipDetails',source:'local SQL Server Membership databases',dateFrom,dateTo,search,rows:exportAll?matches:matches.slice(0,500),truncated:!exportAll&&matches.length>500,matchingRecords:matches.length,byMonth,byArea,quality:{undated:loaded.reduce((sum,item)=>sum+Number(item.quality.undated||0),0),missingOR:loaded.reduce((sum,item)=>sum+Number(item.quality.missingOR||0),0)},totals:{transactions:allRows.length,applications:applications.size,amount,average:allRows.length?amount/allRows.length:0,firstPaymentDate:dates[0]||'',lastPaymentDate:dates.at(-1)||''}};
}

async function membershipDepositRecords(sources){
  return (await Promise.all(sources.map(async source=>{const raw=await localMembershipSqlServerAsync(source.database,"SELECT ISNULL(LTRIM(RTRIM(CAST(m.AssignAccountNo AS varchar(100)))),''),LTRIM(RTRIM(ISNULL(m.FirstName,'')+' '+ISNULL(m.MiddleName,'')+' '+ISNULL(m.LastName,'')+' '+ISNULL(m.ExtensionName,''))),p.ApplyID,CAST(p.SDeposit AS decimal(19,4)),CONVERT(varchar(10),p.SDepositDate,23),ISNULL(CAST(p.SDepositOR AS varchar(100)),'') FROM (SELECT ApplyID,SDeposit,SDepositDate,SDepositOR FROM dbo.Payments WHERE SDeposit IS NOT NULL AND SDeposit<>0 GROUP BY ApplyID,SDeposit,SDepositDate,SDepositOR) p LEFT JOIN (SELECT ApplyID,MAX(AssignAccountNo) AssignAccountNo,MAX(FirstName) FirstName,MAX(MiddleName) MiddleName,MAX(LastName) LastName,MAX(ExtensionName) ExtensionName FROM dbo.MembershipDetails GROUP BY ApplyID) m ON m.ApplyID=p.ApplyID ORDER BY p.SDepositDate DESC,p.ApplyID DESC");return parse(raw,['accountNumber','memberName','applyId','amount','depositDate','orNumber']).map(row=>({...row,memberName:row.memberName.replace(/\s+/g,' ').trim(),applyId:Number(row.applyId),amount:Number.isFinite(Number(row.amount))?Number(row.amount):0,source:source.label,database:source.database}))}))).flat();
}

async function membershipReplicaDepositRecords(){
  const rawDeposits=await membershipReplicaSqlAsync(`
    SELECT TRIM(COALESCE(CAST(AssignAccountNo AS CHAR),'')),
      MAX(TRIM(CONCAT_WS(' ',FirstName,MiddleName,LastName,ExtensionName))),
      ApplyID,SDeposit,COALESCE(DATE_FORMAT(SDepositDate,'%Y-%m-%d'),''),COALESCE(SDepositOR,''),source
    FROM payment_membership_replica
    WHERE SDeposit IS NOT NULL AND SDeposit<>0
    GROUP BY 1,3,4,5,6,7
    ORDER BY 5 DESC,3 DESC`);
  return parse(rawDeposits,['accountNumber','memberName','applyId','amount','depositDate','orNumber','source'])
    .map(row=>({...row,memberName:row.memberName.trim(),applyId:Number(row.applyId),amount:Number(row.amount)}));
}

async function membershipAccountVerification(refresh=false){
  if(!refresh&&membershipAccountVerificationCache&&Date.now()-membershipAccountVerificationCache.cachedAt<5*60*1000)return membershipAccountVerificationCache.payload;
  const rawAccounts=await membershipReplicaSqlAsync("SELECT TRIM(CAST(AssignAccountNo AS CHAR)),CONCAT_WS(' ',NULLIF(TRIM(MAX(FirstName)),''),NULLIF(TRIM(MAX(MiddleName)),''),NULLIF(TRIM(MAX(LastName)),''),NULLIF(TRIM(MAX(ExtensionName)),'')) FROM payment_membership_replica WHERE AssignAccountNo IS NOT NULL AND TRIM(CAST(AssignAccountNo AS CHAR))<>X'' GROUP BY TRIM(CAST(AssignAccountNo AS CHAR))"),replicaAccounts=new Map();
  for(const value of rawAccounts.split(/\r?\n/)){const [rawAccount='',...nameParts]=value.split('\t'),accountNumber=rawAccount.trim(),key=accountNumber.toUpperCase(),name=nameParts.join(' ').trim();if(key){const existing=replicaAccounts.get(key);if(!existing)replicaAccounts.set(key,{accountNumber,name,matches:[]});else if(!existing.name&&name)existing.name=name}}
  const billingCandidates=[];
  const officeRows=await Promise.all(databases.map(async office=>{
    const sql=`SELECT 'Regular' account_type,TRIM(CAST(AccountNumber AS CHAR)) account_number,COALESCE(Name,'') name FROM master WHERE AccountNumber IS NOT NULL AND TRIM(CAST(AccountNumber AS CHAR))<>X'' UNION ALL SELECT 'BAPA mother-meter',TRIM(CAST(AccountNumber AS CHAR)),COALESCE(Name,'') FROM master_bm WHERE AccountNumber IS NOT NULL AND TRIM(CAST(AccountNumber AS CHAR))<>X'' UNION ALL SELECT 'BAPA individual',TRIM(CAST(AccountNumber AS CHAR)),COALESCE(Name,'') FROM master_bi WHERE AccountNumber IS NOT NULL AND TRIM(CAST(AccountNumber AS CHAR))<>X''`;
    const found=parse(await sqlAsync(office.database,sql),['table','accountNumber','name']),accounts=new Set();
    for(const row of found){const key=row.accountNumber.trim().toUpperCase();if(!key)continue;accounts.add(key);if(replicaAccounts.has(key)){const current=replicaAccounts.get(key);current.matches??=[];const match=`${office.label} · ${row.table}`;if(!current.matches.includes(match))current.matches.push(match)}else billingCandidates.push({accountNumber:row.accountNumber,name:row.name||'',office:office.label,table:row.table})}
    const matched=[...replicaAccounts.values()].filter(row=>row.matches?.some(match=>match.startsWith(`${office.label} · `))).length;
    return{label:office.label,database:office.database,billingAccounts:accounts.size,replicaAccountsFound:matched,replicaAccountsMissing:replicaAccounts.size-matched};
  }));
  const depositRecords=await membershipReplicaDepositRecords();
  const depositByAccount=new Map(),securityDepositTransactions=[];
  let securityDepositAmount=0,unassignedSecurityDepositPayments=0,unassignedSecurityDepositAmount=0;
  for(const deposit of depositRecords){
    const accountNumber=deposit.accountNumber.trim(),key=accountNumber.toUpperCase(),account=replicaAccounts.get(key);securityDepositAmount+=deposit.amount;
    if(!account){unassignedSecurityDepositPayments++;unassignedSecurityDepositAmount+=deposit.amount}
    else{
      let aggregate=depositByAccount.get(key);if(!aggregate){aggregate={transactions:0,amount:0,lastDate:'',latestOrs:new Set()};depositByAccount.set(key,aggregate)}
      aggregate.transactions++;aggregate.amount+=deposit.amount;
      if(deposit.depositDate>aggregate.lastDate){aggregate.lastDate=deposit.depositDate;aggregate.latestOrs=new Set(deposit.orNumber?[deposit.orNumber]:[])}else if(deposit.depositDate&&deposit.depositDate===aggregate.lastDate&&deposit.orNumber)aggregate.latestOrs.add(deposit.orNumber);
    }
    securityDepositTransactions.push({accountNumber:account?.accountNumber||accountNumber,memberName:deposit.memberName||account?.name||'',applyId:deposit.applyId,depositDate:deposit.depositDate,orNumber:deposit.orNumber,amount:deposit.amount,source:deposit.source,accountStatus:!key?'No account number':account?.matches?.length?'Found':'Missing',matchedOffices:account?[...new Set(account.matches.map(match=>match.split(' · ')[0]))].sort():[]});
  }
  const rows=[...replicaAccounts.entries()].map(([key,row])=>{const deposit=depositByAccount.get(key);return{accountNumber:row.accountNumber,name:row.name,found:Boolean(row.matches?.length),matchedOffices:[...new Set((row.matches||[]).map(match=>match.split(' · ')[0]))].sort(),matchedTables:(row.matches||[]).sort(),securityDepositPayments:deposit?.transactions||0,securityDepositAmount:deposit?.amount||0,lastSecurityDepositDate:deposit?.lastDate||'',latestSecurityDepositOR:[...(deposit?.latestOrs||[])].sort().join(', ')}}).sort((a,b)=>a.accountNumber.localeCompare(b.accountNumber,undefined,{numeric:true,sensitivity:'base'}));
  const normalizeName=value=>String(value||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toUpperCase().replace(/[^A-Z0-9]+/g,' ').trim().replace(/\s+/g,' ');
  const nameTokens=value=>new Set(normalizeName(value).split(' ').filter(token=>token.length>1));
  const candidatesByToken=new Map();
  for(const candidate of billingCandidates){
    const tokens=nameTokens(candidate.name),indexed={candidate,tokenCount:tokens.size};
    for(const token of tokens){
      if(!candidatesByToken.has(token))candidatesByToken.set(token,[]);
      candidatesByToken.get(token).push(indexed);
    }
  }
  const accountCollator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
  const possibleMatches=[];
  for(const row of rows){
    if(row.found)continue;
    const tokens=nameTokens(row.name),overlaps=new Map();
    for(const token of tokens){
      for(const indexed of candidatesByToken.get(token)??[]){
        overlaps.set(indexed,(overlaps.get(indexed)??0)+1);
      }
    }
    const suggestions=[];
    for(const [{candidate,tokenCount},intersection] of overlaps){
      const score=intersection/Math.max(tokens.size,tokenCount);
      if(score>=0.5)suggestions.push({...candidate,nameSimilarity:Number(score.toFixed(3))});
    }
    suggestions.sort((a,b)=>b.nameSimilarity-a.nameSimilarity||a.office.localeCompare(b.office)||accountCollator.compare(a.accountNumber,b.accountNumber));
    if(suggestions.length)possibleMatches.push({membershipAccountNumber:row.accountNumber,membershipName:row.name,suggestions:suggestions.slice(0,5)});
  }
  const matched=rows.filter(row=>row.found).length,payload={generatedAt:new Date().toISOString(),replicaDatabase:membershipReplica.database||'membership_replica',replicaTable:'payment_membership_replica',accountField:'AssignAccountNo',billingTables:['master','master_bm','master_bi'],rows,possibleMatches,securityDepositTransactions,offices:officeRows,totals:{replicaAccounts:rows.length,found:matched,missing:rows.length-matched,matchRate:rows.length?matched/rows.length:0,possibleMatchAccounts:possibleMatches.length,securityDepositAccounts:rows.filter(row=>row.securityDepositPayments>0).length,securityDepositPayments:securityDepositTransactions.length,securityDepositAmount,unassignedSecurityDepositPayments,unassignedSecurityDepositAmount}};
  membershipAccountVerificationCache={cachedAt:Date.now(),payload};return payload;
}

async function billingSecurityDepositTables(database){
  const output=await billsInquirySqlAsync(database,`
    SELECT TABLE_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('master','master_bm','master_bi')
      AND COLUMN_NAME='SecurityDeposit' AND DATA_TYPE='decimal'
      AND NUMERIC_PRECISION=12 AND NUMERIC_SCALE=2;
  `);
  return new Set(output.split(/\r?\n/));
}

const server=http.createServer(async(req,res)=>{
  if(req.method==='GET'&&req.url.startsWith('/api/manual-sales-entries')){const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')||'',billMonth=p.get('billMonth')||'';if(!allowed.has(database)||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth))return json(res,400,{error:'Select one office and a valid bill month.'});return json(res,200,{rows:portableDb.prepare('SELECT id,database_name database,bill_month billMonth,entry_type entryType,area,rate_code rateCode,grid,amount,note,account_status accountStatus,created_at createdAt FROM manual_sales_entry WHERE database_name=? AND bill_month=? ORDER BY id DESC').all(database,billMonth)})}
  if(req.method==='POST'&&req.url==='/api/manual-sales-entries'){const value=await requestJson(req),database=String(value.database||''),billMonth=String(value.billMonth||''),entryType=String(value.entryType||''),area=String(value.area||'').padStart(3,'0'),rateCode=String(value.rateCode||'').toUpperCase(),grid=Number(value.grid),amount=Number(value.amount),accountStatus=String(value.accountStatus||'A').toUpperCase(),note=String(value.note||'').trim();if(!allowed.has(database)||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!['lateBill','adjustment'].includes(entryType)||!['A','D'].includes(accountStatus)||!/^\d{3}$/.test(area)||!['R','C','I','H','S','L','P','V','B'].includes(rateCode)||!Number.isInteger(grid)||grid<1||grid>99||!Number.isFinite(amount)||amount===0||Math.abs(amount)>1e12||note.length>200)return json(res,400,{error:'Complete all entry fields with valid values.'});const createdAt=new Date().toISOString(),result=portableDb.prepare('INSERT INTO manual_sales_entry(database_name,bill_month,entry_type,area,rate_code,grid,amount,note,created_at,account_status) VALUES(?,?,?,?,?,?,?,?,?,?)').run(database,billMonth,entryType,area,rateCode,grid,amount,note,createdAt,accountStatus);return json(res,201,{ok:true,id:Number(result.lastInsertRowid)})}
  if(req.method==='POST'&&req.url==='/api/manual-sales-entries/import'){const value=await requestJson(req),database=String(value.database||''),billMonth=String(value.billMonth||''),items=Array.isArray(value.items)?value.items:[];if(!allowed.has(database)||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!items.length||items.length>1000)return json(res,400,{error:'Select one office, a valid bill month, and 1–1,000 import rows.'});const normalized=items.map((item,index)=>{const rawType=String(item.entryType||'').toLowerCase().replace(/[^a-z]/g,''),entryType=['latebill','latebills','late'].includes(rawType)?'lateBill':['adjustment','adjustments'].includes(rawType)?'adjustment':'',accountStatus=String(item.accountStatus||'').toUpperCase(),area=String(item.area||'').padStart(3,'0'),rateCode=String(item.rateCode||'').toUpperCase(),grid=Number(item.grid),amount=Number(item.amount),note=String(item.note||'').trim();if(!entryType||!['A','D'].includes(accountStatus)||!/^\d{3}$/.test(area)||!['R','C','I','H','S','L','P','V','B'].includes(rateCode)||!Number.isInteger(grid)||grid<1||grid>99||!Number.isFinite(amount)||amount===0||Math.abs(amount)>1e12||note.length>200)throw new Error(`Invalid data on import row ${index+1}. Check Type, Status (A/D), Area, Class, Grid, Amount, and Note.`);return{entryType,accountStatus,area,rateCode,grid,amount,note}}),createdAt=new Date().toISOString(),insert=portableDb.prepare('INSERT INTO manual_sales_entry(database_name,bill_month,entry_type,area,rate_code,grid,amount,note,created_at,account_status) VALUES(?,?,?,?,?,?,?,?,?,?)');try{portableDb.exec('BEGIN');for(const row of normalized)insert.run(database,billMonth,row.entryType,row.area,row.rateCode,row.grid,row.amount,row.note,createdAt,row.accountStatus);portableDb.exec('COMMIT')}catch(error){portableDb.exec('ROLLBACK');throw error}return json(res,201,{ok:true,imported:normalized.length})}
  if(req.method==='DELETE'&&req.url.startsWith('/api/manual-sales-entries/')){const id=Number(req.url.split('/').pop());if(!Number.isInteger(id)||id<1)return json(res,400,{error:'Invalid entry.'});portableDb.prepare('DELETE FROM manual_sales_entry WHERE id=?').run(id);return json(res,200,{ok:true})}
  if(req.method==='GET'&&(req.url==='/engineering-assets'||req.url==='/engineering-assets.html'||req.url==='/engineering-substations'||req.url==='/engineering-substations.html'))return staticFile(res,path.join(webDir,'engineering-substations.html'));
  if(req.method==='GET'&&req.url.startsWith('/engineering-assets.js'))return staticFile(res,path.join(webDir,'engineering-assets.js'));
  if(req.method==='GET'&&req.url.startsWith('/engineering-substations.js'))return staticFile(res,path.join(webDir,'engineering-substations.js'));
  if(req.method==='GET'&&(req.url==='/engineering-meters'||req.url==='/engineering-meters.html'))return staticFile(res,path.join(webDir,'engineering-meters.html'));
  if(req.method==='GET'&&req.url.startsWith('/engineering-meters.js'))return staticFile(res,path.join(webDir,'engineering-meters.js'));
  if(req.method==='GET'&&req.url==='/api/substation-capacities')return json(res,200,JSON.parse(await fs.readFile(substationCapacitySettingsFile,'utf8').catch(()=>Buffer.from('{}'))));
  if(req.method==='POST'&&req.url==='/api/substation-capacities'){const value=await requestJson(req),office=String(value.office||'').toUpperCase(),substation=String(value.substation||'').trim(),capacityMva=Number(value.capacityMva);if(!['BASEY','CATBALOGAN','PARANAS','VILLA'].includes(office)||!substation||substation.length>100||!Number.isFinite(capacityMva)||capacityMva<=0||capacityMva>10000)return json(res,400,{error:'Choose a valid office, substation and positive MVA capacity.'});const settings=JSON.parse(await fs.readFile(substationCapacitySettingsFile,'utf8').catch(()=>Buffer.from('{}')));settings[`${office}|${substation}`]=capacityMva;await fs.writeFile(substationCapacitySettingsFile,JSON.stringify(settings,null,2),'utf8');return json(res,200,{ok:true,office,substation,capacityMva})}
  if(req.method==='GET'&&req.url.startsWith('/api/engineering-meter-consumers')){const p=new URL(req.url,'http://localhost').searchParams,filters={billMonth:p.get('billMonth')??'',office:p.get('office')??'',source:p.get('source')??'all',area:p.get('area')??'',meterBrand:p.get('meterBrand')??''};if(!/^(0[1-9]|1[0-2])\d{2}$/.test(filters.billMonth)||!['BASEY','CATBALOGAN','PARANAS','VILLA'].includes(filters.office)||!['all','Regular','Individual','Mother'].includes(filters.source)||!filters.area||!filters.meterBrand||filters.area.length>20||filters.meterBrand.length>100)return json(res,400,{error:'Invalid meter consumer filters'});try{return json(res,200,await engineeringMeterConsumers(filters,databases,sqlAsync))}catch(error){console.error(error);return json(res,500,{error:'Unable to load related consumers.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/engineering-assets')){const p=new URL(req.url,'http://localhost').searchParams,filters={billMonth:p.get('billMonth')??months[0],office:p.get('office')??'all',source:p.get('source')??'all',substation:p.get('substation')??'all',feeder:p.get('feeder')??'all',page:Number(p.get('page')??1),view:p.get('view')??'meter'};if(!/^(0[1-9]|1[0-2])\d{2}$/.test(filters.billMonth)||!['all','BASEY','CATBALOGAN','PARANAS','VILLA'].includes(filters.office)||!['all','Regular','Individual','Mother'].includes(filters.source)||!['meter','substation','details'].includes(filters.view)||filters.substation.length>100||filters.feeder.length>100||!Number.isInteger(filters.page)||filters.page<1)return json(res,400,{error:'Invalid engineering asset filters'});const capacities=JSON.parse(await fs.readFile(substationCapacitySettingsFile,'utf8').catch(()=>Buffer.from('{}')));try{return json(res,200,await engineeringAssetsReport(filters,databases,sqlAsync,capacities))}catch(error){console.error(error);return json(res,500,{error:'Unable to load meter and substation data.'})}}
  if(req.method==='GET'&&(req.url==='/feeder-mapping-settings'||req.url==='/feeder-mapping-settings.html'))return staticFile(res,path.join(webDir,'feeder-mapping-settings.html'));
  if(req.method==='GET'&&req.url.startsWith('/feeder-mapping-settings.js'))return staticFile(res,path.join(webDir,'feeder-mapping-settings.js'));
  if(req.method==='GET'&&req.url==='/api/feeder-mappings'){
    const base=JSON.parse(await fs.readFile(path.join(rootDir,'generated','feeder-engineering.json'),'utf8')),overrides=JSON.parse(await fs.readFile(feederMappingSettingsFile,'utf8').catch(()=>Buffer.from('{}')));
    const officeName=database=>database.includes('catbalogan')?'CATBALOGAN':database.includes('basey')?'BASEY':database.includes('villareal')?'VILLA':'PARANAS',areaNamesByKey=new Map();
    await Promise.all(databases.map(async database=>{const output=await sqlAsync(database.database,'SELECT AreaCode,AreaBook,AreaName FROM tblarea');for(const row of parse(output,['area','book','areaName']))areaNamesByKey.set(`${officeName(database.database)}|${Number(row.area)}|${Number(row.book)}`,row.areaName)}));
    const rows=base.mapping.map(row=>{const key=`${row.office}|${row.area}|${row.book}`,override=overrides[key];return{...row,areaName:areaNamesByKey.get(key)||'',feeder:override==null?(row.feeders.length===1?row.feeders[0]:null):Number(override),override:override!=null}}),known=new Set(rows.map(row=>`${row.office}|${row.area}|${row.book}`));
    for(const[key,feeder]of Object.entries(overrides))if(!known.has(key)){const[office,area,book]=key.split('|');rows.push({office,area:Number(area),book:Number(book),areaName:areaNamesByKey.get(key)||'',feeders:[],records:0,status:'Added',feeder:Number(feeder),override:true})}
    return json(res,200,{rows:rows.sort((a,b)=>a.office.localeCompare(b.office)||a.area-b.area||a.book-b.book),overrides});
  }
  if(req.method==='POST'&&req.url==='/api/feeder-mappings'){
    const value=await requestJson(req),office=String(value.office||'').toUpperCase(),area=Number(value.area),book=Number(value.book),feeder=Number(value.feeder);
    if(!['BASEY','CATBALOGAN','PARANAS','VILLA'].includes(office)||!Number.isInteger(area)||area<0||area>999||!Number.isInteger(book)||book<0||book>999||!Number.isInteger(feeder)||feeder<1||feeder>99)return json(res,400,{error:'Choose a valid office, area, book and feeder.'});
    const overrides=JSON.parse(await fs.readFile(feederMappingSettingsFile,'utf8').catch(()=>Buffer.from('{}')));overrides[`${office}|${area}|${book}`]=feeder;await fs.writeFile(feederMappingSettingsFile,JSON.stringify(overrides,null,2),'utf8');return json(res,200,{ok:true,office,area,book,feeder});
  }
  if(req.method==='GET'&&(req.url==='/engineering-data'||req.url==='/engineering-data.html'))return staticFile(res,path.join(webDir,'engineering.html'));
  if(req.method==='GET'&&req.url.startsWith('/engineering.js'))return staticFile(res,path.join(webDir,'engineering.js'));
  if(req.method==='GET'&&(req.url==='/engineering-feeder-ratecode'||req.url==='/engineering-feeder-ratecode.html'))return staticFile(res,path.join(webDir,'engineering-summary.html'));
  if(req.method==='GET'&&req.url.startsWith('/engineering-summary.js'))return staticFile(res,path.join(webDir,'engineering-summary.js'));
  if(req.method==='GET'&&req.url.startsWith('/api/engineering-feeders')){
    const p=new URL(req.url,'http://localhost').searchParams,filters={billMonth:p.get('billMonth')??months[0],office:p.get('office')??'all',source:p.get('source')??'all',feeder:p.get('feeder')??'all',page:Number(p.get('page')??1),export:p.get('export')==='1'};
    if(!/^(0[1-9]|1[0-2])\d{2}$/.test(filters.billMonth)||!['all','BASEY','CATBALOGAN','PARANAS','VILLA'].includes(filters.office)||!['all','Regular','Individual'].includes(filters.source)||!(filters.feeder==='all'||/^\d{1,2}$/.test(filters.feeder))||!Number.isInteger(filters.page)||filters.page<1||filters.page>10000)return json(res,400,{error:'Invalid engineering report filters'});
    try{return json(res,200,await feederEngineeringReport(filters,databases,sqlAsync))}catch(error){console.error(error);return json(res,500,{error:'Unable to load the feeder engineering data.'})}
  }
  if(req.method==='GET'&&req.url==='/sales.css')return staticFile(res,path.join(webDir,'sales.css'));
  if(req.method==='GET'&&(req.url==='/sales-replication'||req.url==='/sales-replication.html'))return staticFile(res,path.join(webDir,'sales-replication.html'));
  if(req.method==='GET'&&req.url.startsWith('/sales-replication.js'))return staticFile(res,path.join(webDir,'sales-replication.js'));
  if(req.method==='GET'&&req.url.startsWith('/sales-replication.css'))return staticFile(res,path.join(webDir,'sales-replication.css'));
  if(req.method==='GET'&&req.url==='/api/sales-replication/status'){
    try{const status=replicationStatus({...savedConnection,host:mysqlHost,port:mysqlPort,user:mysqlUser,password:mysqlPassword,executable:mysqlExe,databases,salesConnection});status.penBrain=await penBrainStatus();return json(res,200,status)}
    catch(error){return json(res,503,{error:error.message||'Unable to load Sales Replication status.'})}
  }
  if(req.method==='POST'&&req.url==='/api/sales-replication/run'){
    try{
      const input=await requestJson(req),billMonth=String(input.billMonth||''),action=String(input.action||'all');
      if(!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth))return json(res,400,{error:'Choose a valid bill month in MMYY format.'});
      if(!['all','latebills','adjustments'].includes(action))return json(res,400,{error:'Choose a valid replication action.'});
      const script=path.join(rootDir,'database','run_sales_replication.mjs');
      const {stdout}=await execFileAsync(process.execPath,[script,billMonth,action],{encoding:'utf8',windowsHide:true,maxBuffer:10*1024*1024,timeout:30*60*1000});
      const result=JSON.parse(stdout.trim());result.penBrain=await saveReplicationMemory(result);return json(res,200,result);
    }catch(error){console.error('Sales replication:',String(error.stderr||error.message||'').slice(0,1000));return json(res,400,{error:String(error.stderr||error.message||'Sales replication failed.').trim().slice(0,1000)})}
  }
  if(req.method==='GET'&&req.url.startsWith('/sales-unbundled.css'))return staticFile(res,path.join(webDir,'sales-unbundled.css'));
  if(req.method==='GET'&&req.url==='/accounting-report')return staticFile(res,path.join(webDir,'accounting.html'));
  if(req.method==='GET'&&req.url==='/accounting-by-municipality')return staticFile(res,path.join(webDir,'accounting.html'));
  if(req.method==='GET'&&(req.url==='/sales-register'||req.url==='/sales-register-recap'))return staticFile(res,path.join(webDir,'register.html'));
  if(req.method==='GET'&&req.url==='/monthly-sales-report')return staticFile(res,path.join(webDir,'monthly-sales-report.html'));
  if(req.method==='GET'&&req.url.startsWith('/monthly-sales-report.js'))return staticFile(res,path.join(webDir,'monthly-sales-report.js'));
  if(req.method==='GET'&&req.url==='/monthly-sales-report.css')return staticFile(res,path.join(webDir,'monthly-sales-report.css'));
  if(req.method==='GET'&&req.url.startsWith('/register.js'))return staticFile(res,path.join(webDir,'register.js'));
  if(req.method==='GET'&&req.url.startsWith('/accounting.js'))return staticFile(res,path.join(webDir,'accounting.js'));
  if(req.method==='GET'&&req.url==='/accounting.css')return staticFile(res,path.join(webDir,'accounting.css'));
  if(req.method==='GET'&&req.url==='/ninja-vat')return staticFile(res,path.join(webDir,'ninja-vat.html'));
  if(req.method==='GET'&&req.url.startsWith('/ninja-vat.js'))return staticFile(res,path.join(webDir,'ninja-vat.js'));
  if(req.method==='GET'&&req.url.startsWith('/ninja-vat.css'))return staticFile(res,path.join(webDir,'ninja-vat.css'));
  if(req.method==='GET'&&req.url.startsWith('/api/ninja-vat?')){
    const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')??'all',billMonths=[...new Set(p.getAll('billMonth'))];
    if(!(database==='all'||allowed.has(database))||billMonths.length<1||billMonths.length>24||billMonths.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month)))return json(res,400,{error:'Choose an office and 1 to 24 valid MMYY bill months.'});
    try{
      const selected=database==='all'?databases:databases.filter(item=>item.database===database),rows=(await Promise.all(selected.map(async office=>{
        const monthsSql=billMonths.map(month=>`'${month}'`).join(','),statement=`SELECT source,area,book,accountnumber,name,address,ratecode,kilowatthour,Multiplier,EVAT_Dist_Charge,EVAT_OtherVat,totalbill,flag_paid,date_paid,billmonth,entry FROM (SELECT 'Regular' source,Area,Book,AccountNumber,Name,Address,RateCode,KilowattHour,Multiplier,EVAT_Dist_Charge,EVAT_OtherVat,TotalBill,flag_paid,date_paid,BillMonth,Entry FROM billhistory WHERE BillMonth IN (${monthsSql}) UNION ALL SELECT 'BAPA' source,Area,Book,AccountNumber,Name,Address,RateCode,KilowattHour,Multiplier,EVAT_Dist_Charge,EVAT_OtherVat,TotalBill,flag_paid,date_paid,BillMonth,Entry FROM billhistory_bm WHERE BillMonth IN (${monthsSql})) x ORDER BY accountnumber,entry`;
        return parse(await sqlAsync(office.database,statement),['source','area','book','accountNumber','name','address','rateCode','kilowattHour','multiplier','evatDistCharge','evatOtherVat','totalBill','flagPaid','datePaid','billMonth','entry']).map(row=>({...num(row,['kilowattHour','multiplier','evatDistCharge','evatOtherVat','totalBill','entry']),office:office.label,officeDatabase:office.database}));
      }))).flat();
      return json(res,200,{billMonths,database,rows,totals:{records:rows.length,evatDistCharge:rows.reduce((sum,row)=>sum+row.evatDistCharge,0),evatOtherVat:rows.reduce((sum,row)=>sum+row.evatOtherVat,0),totalBill:rows.reduce((sum,row)=>sum+row.totalBill,0)}});
    }catch(error){console.error(error);return json(res,500,{error:error.message||'Unable to load Ninja VAT report.'})}
  }
  if(req.method==='GET'&&req.url.startsWith('/api/delinquent-report?')){
    const p=new URL(req.url,'http://localhost').searchParams,f={database:p.get('database')??'all',source:p.get('source')??'all',area:p.get('area')??'',book:p.get('book')??'',minBills:Number(p.get('minBills')??1),minAmount:Number(p.get('minAmount')??0)};
    if(!(f.database==='all'||allowed.has(f.database))||!['all','regular','individual','mother'].includes(f.source)||!/^\d{0,3}$/.test(f.area)||!/^\d{0,3}$/.test(f.book)||!Number.isInteger(f.minBills)||f.minBills<1||f.minBills>999||!Number.isFinite(f.minAmount)||f.minAmount<0||f.minAmount>1000000000)return json(res,400,{error:'Invalid delinquent report filters'});
    try{return json(res,200,await delinquentReport(f,databases,delinquentSqlAsync))}catch(e){console.error(e);return json(res,500,{error:e.message==='Query timed out. Try a more specific filter.'?e.message:'Unable to load delinquent consumers.'})}
  }
  if(req.method==='GET'&&req.url.startsWith('/api/sales-report?')){const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')??'all',billMonth=p.get('billMonth')??'',source=p.get('source')??'all',grid=p.get('grid')??'all',accountStatus=p.get('accountStatus')??'all';if(!(database==='all'||allowed.has(database))||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!['all','regular','bapa'].includes(source)||!(grid==='all'||/^[1-9]\d?$/.test(grid))||!['all','A','D'].includes(accountStatus))return json(res,400,{error:'Invalid sales report filters'});try{return json(res,200,await salesReport(database,billMonth,source,grid,accountStatus,salesReportQuery(p)))}catch(error){console.error(error);return json(res,500,{error:'Unable to load the sales report.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/sales-bill-details?')){const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')??'all',billMonth=p.get('billMonth')??'',source=p.get('source')??'all',rateCode=(p.get('rateCode')??'').toUpperCase(),component=p.get('component')??'',grid=p.get('grid')??'';if(!(database==='all'||allowed.has(database))||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!['all','regular','bapa'].includes(source)||!/^[A-Z]$/.test(rateCode)||!Object.hasOwn(checkerRates,component)||!/^[1-9]\d?$/.test(grid))return json(res,400,{error:'Invalid bill-detail filters'});try{return json(res,200,await salesBillDetails(database,billMonth,source,rateCode,component,grid,salesReportQuery(p)))}catch(error){console.error(error);return json(res,500,{error:error.message||'Unable to load bill details.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/sales-reconciliation-details?')){const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')??'',billMonth=p.get('billMonth')??'',source=p.get('source')??'all',rateCode=(p.get('rateCode')??'').toUpperCase(),grid=p.get('grid')??'';if(!allowed.has(database)||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!['all','regular','bapa'].includes(source)||!/^[A-Z]$/.test(rateCode)||!/^[1-9]\d?$/.test(grid))return json(res,400,{error:'Invalid reconciliation filters'});try{return json(res,200,await salesReconciliationDetails(database,billMonth,source,rateCode,grid,salesReportQuery(p)))}catch(error){console.error(error);return json(res,500,{error:error.message||'Unable to load reconciliation details.'})}}
  if(req.method==='GET'&&(req.url==='/delinquent-report'||req.url.startsWith('/delinquent-report?')))return staticFile(res,path.join(webDir,'delinquent.html'));
  if(req.method==='GET'&&req.url==='/delinquent.js')return staticFile(res,path.join(webDir,'delinquent.js'));
  if(req.method==='GET'&&req.url.startsWith('/api/route-report?')){
    const p=new URL(req.url,'http://localhost').searchParams,f={mode:p.get('mode'),database:p.get('database')??'all',source:p.get('source')??'regular',month:p.get('month')??'',from:p.get('from')??'',to:p.get('to')??'',area:p.get('area')??'',book:p.get('book')??''};
    const date=s=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
    if(!['reading','unpaid'].includes(f.mode)||!(f.database==='all'||allowed.has(f.database))||!['regular','individual','mother'].includes(f.source)||(f.mode==='reading'&&!/^(0[1-9]|1[0-2])\d{2}$/.test(f.month))||!date(f.from)||!date(f.to)||f.from>f.to||!/^\d{0,3}$/.test(f.area)||!/^\d{0,3}$/.test(f.book))return json(res,400,{error:'Invalid route filters'});
    try{return json(res,200,await routeReport(f,databases,sqlAsync))}catch(e){console.error(e);return json(res,500,{error:'Unable to load route report. Check the database connection and source tables.'})}
  }
  if(req.method==='GET'&&req.url==='/route.js')return staticFile(res,path.join(webDir,'route.js'));
  if(req.method==='GET'&&['/route-reading','/route-unpaid'].includes(req.url))return staticFile(res,path.join(webDir,req.url.slice(1)+'.html'));
  if(req.method==='GET' && req.url.startsWith('/api/disco-report')){
    const p=new URL(req.url,'http://localhost').searchParams;
    const f={database:p.get('database')??'all',source:p.get('source')??'regular',mode:p.get('mode')??'disconnected',from:p.get('from')??'',to:p.get('to')??'',days:Number(p.get('days')??90),area:p.get('area')??'',book:p.get('book')??''};
    const validDate=s=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
    if(!(f.database==='all'||allowed.has(f.database))||!['regular','individual','mother'].includes(f.source)||!['disconnected','reconnected','long','unpaid-disconnected','unpaid-still','delinquent'].includes(f.mode)||!Number.isInteger(f.days)||f.days<1||f.days>36500||!/^\d{0,3}$/.test(f.area)||!/^\d{0,3}$/.test(f.book)||(f.mode!=='long'&&f.mode!=='delinquent'&&(!validDate(f.from)||!validDate(f.to)||f.from>f.to)))return json(res,400,{error:'Invalid Disco analysis filters'});
    try{return json(res,200,await discoReport(f))}catch(error){console.error(error);return json(res,500,{error:error.message==='Query timed out. Try a more specific filter.'?error.message:'Unable to load disconnection records from the database.'})}
  }
  if(req.method==='GET'&&(req.url==='/disco-analysis'||req.url.startsWith('/disco-analysis?')))return staticFile(res,path.join(webDir,'disco.html'));
  if(req.method==='GET'&&req.url.startsWith('/disco.js'))return staticFile(res,path.join(webDir,'disco.js'));
  if(req.method==='GET'&&req.url==='/billing-summary.js')return staticFile(res,path.join(webDir,'billing-summary.js'));
  if(req.method==='GET'&&(req.url==='/netmetering'||req.url==='/netmetering.html'))return staticFile(res,path.join(webDir,'netmetering.html'));
  if(req.method==='GET'&&req.url.startsWith('/netmetering.js'))return staticFile(res,path.join(webDir,'netmetering.js'));
  if(req.method==='GET'&&req.url.startsWith('/netmetering.css'))return staticFile(res,path.join(webDir,'netmetering.css'));
  if(req.method==='GET'&&req.url==='/api/netmetering-invoice-settings')return json(res,200,netMeteringInvoiceSettings());
  if(req.method==='PUT'&&req.url==='/api/netmetering-invoice-settings'){try{return json(res,200,saveNetMeteringInvoiceSettings(await requestJson(req),req.socket.remoteAddress||''))}catch(error){return json(res,400,{error:error.message||'Unable to save invoice layout settings.'})}}
  if(req.method==='GET'&&req.url==='/api/report-print-settings')return json(res,200,reportPrintSettings());
  if(req.method==='PUT'&&req.url==='/api/report-print-settings'){try{return json(res,200,saveReportPrintSettings(await requestJson(req),req.socket.remoteAddress||''))}catch(error){return json(res,400,{error:error.message||'Unable to save report print settings.'})}}
  if(req.method==='GET'&&req.url==='/api/report-layout-settings')return json(res,200,reportLayoutSettings());
  if(req.method==='PUT'&&req.url==='/api/report-layout-settings'){try{return json(res,200,saveReportLayoutSettings(await requestJson(req),req.socket.remoteAddress||''))}catch(error){return json(res,400,{error:error.message||'Unable to save report layout.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering-rate-months?')){const p=new URL(req.url,'http://localhost').searchParams;try{return json(res,200,await netMeteringRateMonths(p.get('database')||'',Number(p.get('grid')),p.get('rateCode')||''))}catch(error){return json(res,400,{error:error.message})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering-rates?')){const p=new URL(req.url,'http://localhost').searchParams;try{return json(res,200,await netMeteringRates(p.get('database')||'',p.get('billMonth')||'',Number(p.get('grid')),p.get('rateCode')||''))}catch(error){return json(res,400,{error:error.message})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-rates'){try{const input=await requestJson(req);return json(res,200,await saveNetMeteringRates(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to save rates.'})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-payment'){try{const input=await requestJson(req);return json(res,200,await postNetMeteringPayment(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to post payment.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering-schedule?')){const p=new URL(req.url,'http://localhost').searchParams;try{return json(res,200,await netMeteringScheduleReport(p.get('database')||'',{billMonth:p.get('billMonth'),area:p.get('area'),book:p.get('book'),page:p.get('page')}))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to load reading schedule.'})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-schedule'){try{const input=await requestJson(req);return json(res,200,await saveNetMeteringSchedule(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to save schedule.'})}}
  if(req.method==='DELETE'&&req.url.startsWith('/api/netmetering-schedule?')){const p=new URL(req.url,'http://localhost').searchParams;try{return json(res,200,await deleteNetMeteringSchedule(p.get('database')||'',p.get('id')))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to delete schedule.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering-consumer-list?')){const p=new URL(req.url,'http://localhost').searchParams;try{return json(res,200,await netMeteringConsumerList(p.get('database')||'',{area:p.get('area'),book:p.get('book'),rate:p.get('rate'),field:p.get('field'),search:p.get('search'),sort:p.get('sort'),page:p.get('page')}))}catch(error){return json(res,400,{error:error.message||'Unable to load consumer profiles.'})}}
  if(req.method==='PUT'&&req.url==='/api/netmetering-consumers'){try{const input=await requestJson(req);return json(res,200,await updateNetMeteringConsumer(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to update consumer profile.'})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-consumers'){try{const input=await requestJson(req);return json(res,201,await createNetMeteringConsumer(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to create net-metering consumer.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering-consumers')){const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')??'';if(!allowed.has(database))return json(res,400,{error:'Select one valid office.'});try{return json(res,200,{rows:await netMeteringConsumers(database)})}catch(error){console.error(error);return json(res,500,{error:'Unable to load master_net consumers.'})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-preview'){try{const input=await requestJson(req);return json(res,200,await calculateNetMeteringBill(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to calculate the bill.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering-bill?')){const p=new URL(req.url,'http://localhost').searchParams;try{return json(res,200,await netMeteringBillRecord(p.get('database')||'',Number(p.get('entry'))))}catch(error){return json(res,400,{error:error.message||'Unable to load bill-history record.'})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-edit-preview'){try{const input=await requestJson(req);return json(res,200,await previewNetMeteringBillEdit(String(input.database||''),input))}catch(error){return json(res,400,{error:error.message||'Unable to preview bill-history edit.'})}}
  if(req.method==='PUT'&&req.url==='/api/netmetering-bills'){try{const input=await requestJson(req);return json(res,200,await editNetMeteringBill(String(input.database||''),input,req.socket.remoteAddress||''))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to edit bill-history record.'})}}
  if(req.method==='POST'&&req.url==='/api/netmetering-bills'){try{const input=await requestJson(req);return json(res,201,await saveNetMeteringBill(String(input.database||''),input))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to create the bill.'})}}
  if(req.method==='GET'&&req.url.startsWith('/api/netmetering')){const p=new URL(req.url,'http://localhost').searchParams,database=p.get('database')??'all',billMonth=p.get('billMonth')??'';if(!(database==='all'||allowed.has(database))||(billMonth&&!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)))return json(res,400,{error:'Invalid net-metering filters'});try{return json(res,200,await netMeteringReport(database,billMonth))}catch(error){console.error(error);return json(res,500,{error:'Unable to load billhistory_net and master_net.'})}}
  const u=new URL(req.url??"/","http://localhost");
  if(u.pathname==='/api/membership/security-deposit'&&req.method==='GET'){
    const dateFrom=u.searchParams.get('from')||'2013-01-01',dateTo=u.searchParams.get('to')||new Date().toISOString().slice(0,10),search=(u.searchParams.get('q')||'').trim(),exportAll=u.searchParams.get('export')==='1';
    const validDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(`${value}T00:00:00Z`))&&new Date(`${value}T00:00:00Z`).toISOString().slice(0,10)===value;
    if(!validDate(dateFrom)||!validDate(dateTo)||dateFrom>dateTo||search.length>100)return json(res,400,{error:'Choose a valid date range and a search under 100 characters.'});
    try{return json(res,200,await membershipSecurityDepositReport(dateFrom,dateTo,search,exportAll))}catch(error){console.error('Membership Security Deposit report:',error.message);return json(res,503,{error:'Unable to load the Security Deposit report from the local Membership databases. Check the Membership connection and source schemas.'})}
  }
  if(u.pathname==='/api/billing/security-deposit'&&req.method==='PUT'){
    if(!req.headers['content-type']?.toLowerCase().startsWith('application/json'))
      return json(res,415,{error:'Send the deposit as JSON.'});
    try{
      const {database,source,accountNumber,code,amount,expected}=await requestJson(req);
      const masterTables=['master','master_bm','master_bi'];
      const validMoney=value=>typeof value==='string'&&/^\d{1,10}\.\d{2}$/.test(value);
      if(!allowed.has(database)||!masterTables.includes(source)||typeof accountNumber!=='string'||
        !accountNumber.trim()||accountNumber.length>80||typeof code!=='string'||!/^\d{1,10}$/.test(code)||
        !validMoney(amount)||(expected!==null&&!validMoney(expected))){
        return json(res,400,{error:'Provide a valid billing record and a nonnegative deposit with two decimal places.'});
      }
      const accountLiteral="CONVERT(X'"+Buffer.from(accountNumber,'utf8').toString('hex')+"' USING utf8mb4)";
      const sameAccount=`UPPER(TRIM(AccountNumber))=UPPER(${accountLiteral})`;
      const exactRecord=`Code=${code} AND BINARY TRIM(AccountNumber)=BINARY ${accountLiteral}`;
      const [billingMatches,deposits]=await Promise.all([
        Promise.all(databases.map(office=>billsInquirySqlAsync(office.database,
          masterTables.map(table=>`SELECT '${table}', Code FROM ${table} WHERE ${sameAccount}`).join(' UNION ALL ')))),
        membershipReplica.enabled?membershipReplicaDepositRecords():membershipDepositRecords(membershipReportDatabaseCandidates)
      ]);
      const matches=billingMatches.flatMap((output,index)=>parse(output,['source','code']).map(row=>({...row,database:databases[index].database})));
      const recorded=deposits.filter(row=>row.accountNumber.trim().toUpperCase()===accountNumber.toUpperCase())
        .reduce((total,row)=>total+row.amount,0);
      if(matches.length!==1||matches[0].database!==database||matches[0].source!==source||matches[0].code!==code||!(recorded>0)){
        return json(res,409,{error:'The account no longer has a unique billing match with recorded security-deposit payments. Generate the analysis again.'});
      }
      const columns=await billingSecurityDepositTables(database);
      if(!columns.has(source))return json(res,409,{error:'The SecurityDeposit column must be installed in this billing master table before saving.'});
      const current=await billsInquirySqlAsync(database,`SELECT SecurityDeposit FROM ${source} WHERE ${exactRecord};`);
      if(current===amount)return json(res,200,{masterDeposit:Number(current)});
      const result=await billsInquirySqlAsync(database,`
        UPDATE ${source} SET SecurityDeposit=${amount}
        WHERE ${exactRecord} AND SecurityDeposit <=> ${expected===null?'NULL':expected};
        SELECT ROW_COUNT();
      `);
      if(result!=='1')return json(res,409,{error:'The billing record or its deposit changed. Generate the analysis again before saving.'});
      return json(res,200,{masterDeposit:Number(amount)});
    }catch(error){
      console.error('Billing master security deposit:',error.message);
      return json(res,503,{error:'Unable to save the billing master deposit. Check the billing and Membership connections.'});
    }
  }
  if(['/api/billing/deposit-analysis','/api/membership/deposit-analysis'].includes(u.pathname)&&req.method==='GET'){
    const endMonth=u.searchParams.get('endMonth')||'',basis=u.searchParams.get('basis')||'erc-2026';
    if(!/^20[1-9]\d-(0[1-9]|1[0-2])$/.test(endMonth)||!['legacy','erc-2026'].includes(basis))
      return json(res,400,{error:'Choose a valid end month and deposit basis.'});
    try {
      const months=depositMonths(endMonth);
      const offices=databases.map(office=>({...office}));
      const [groups,deposits]=await Promise.all([
        Promise.all(offices.map(async office=>{
          const query=async (sql,stage,timeout=120000)=>{
            try{return await mysqlFromStdin(mysqlExe,[...mysqlArgs,office.database],sql,timeout)}
            catch(error){throw new Error(`${office.label} ${stage}: ${error.message}`)}
          };
          const depositTables=await billingSecurityDepositTables(office.database);
          const statement=depositHistorySql(months,depositTables);
          const accounts=matchDepositHistory(parse(await query(statement,'12-month history'),
            ['table','accountNumber','code','name','status','rateCode','disconnectionDate','months','kwhMonths','kwh','amountMonths','amount','masterDeposit']
          ),office.label).map(account=>({...account,database:office.database,depositColumnReady:depositTables.has(account.table)}));
          const missing=accounts.filter(account=>!Number(account.amountMonths));
          const olderBills=[],deadline=Date.now()+15000;
          let olderBillsAvailable=true;
          for(let offset=0;offset<missing.length;offset+=750){
            const timeout=deadline-Date.now();
            if(timeout<=0){olderBillsAvailable=false;break}
            const fallback=latestDepositBillSql(missing.slice(offset,offset+750),months[0]);
            try{
              olderBills.push(...parse(await query(fallback,'older bills',timeout),['table','accountNumber','code','latestBill']));
            }catch(error){
              console.error('Billing deposit fallback:',error.message);
              olderBillsAvailable=false;
              break;
            }
          }
          return {accounts:applyLatestDepositBills(accounts,olderBills),olderBillsAvailable};
        })),
        (membershipReplica.enabled?membershipReplicaDepositRecords():membershipDepositRecords(membershipReportDatabaseCandidates)).catch(error=>{
          console.error('Billing deposit payment comparison:',error.message);
          return null;
        })
      ]);
      const accounts=groups.flatMap(group=>group.accounts),counts=new Map(),payments=new Map();
      const accountKey=row=>row.accountNumber.trim().toUpperCase();
      for(const account of accounts){
        const key=accountKey(account);
        counts.set(key,(counts.get(key)||0)+1);
      }
      for(const deposit of deposits??[]){
        const key=accountKey(deposit);
        if(counts.get(key)===1)payments.set(key,(payments.get(key)||0)+deposit.amount);
      }
      const rows=accounts.map(account=>{
        const key=accountKey(account);
        return depositAnalysisRow(account,payments.get(key)??null,basis,counts.get(key)>1);
      });
      return json(res,200,{basis,months,offices:offices.map(office=>office.label),paymentsAvailable:deposits!==null,depositSetupNeeded:accounts.some(account=>!account.depositColumnReady),olderBillsAvailable:groups.every(group=>group.olderBillsAvailable),rows});
    } catch(error){
      console.error('Billing deposit analysis:',error.message);
      return json(res,503,{error:'Unable to read all four billing databases. Check the configured billing connections.'});
    }
  }
  if(u.pathname==='/api/membership/account-verification'&&req.method==='GET'){
    try{return json(res,200,await membershipAccountVerification(u.searchParams.get('refresh')==='1'))}catch(error){console.error('Membership account verification:',error.message);return json(res,503,{error:'Unable to compare local Membership account numbers with the configured billing databases.'})}
  }
  if(u.pathname==='/api/compromise-account-search'&&req.method==='GET'){
    const query=(u.searchParams.get('q')??'').trim();if(query.length<2)return json(res,200,{rows:[]});if(query.length>80||!/^[A-Za-z0-9._/-]+$/.test(query))return json(res,400,{error:'Enter at least 2 letters or numbers from the account number.'});
    try{const rows=(await Promise.all(databases.map(async office=>{const found=parse(await sqlAsync(office.database,`SELECT CAST(AccountNumber AS CHAR),COALESCE(Name,''),COALESCE(Area,''),COALESCE(Book,'') FROM master WHERE CAST(AccountNumber AS CHAR) LIKE '${escapeSql(query)}%' ORDER BY (CAST(AccountNumber AS CHAR)='${escapeSql(query)}') DESC,AccountNumber LIMIT 15`),['accountNumber','name','area','book']);return found.map(row=>({...row,database:office.database,office:office.label}))}))).flat();return json(res,200,{rows,source:'billing-databases'})}catch(error){console.error('Compromise account lookup:',error);return json(res,503,{error:'Could not search the configured billing databases. Check the live billing database connection.'})}
  }
  if(u.pathname==='/api/compromise-agreements'&&req.method==='GET'){
    try{
      await ensureCompromiseAgreementSchema();
      const prefix=`\`${ecpayAuditDatabase}\``,agreementTable=`${prefix}.${compromiseAgreementTable}`,installmentTable=`${prefix}.${compromiseInstallmentTable}`,paymentTable=`${prefix}.${compromisePaymentTable}`,allocationTable=`${prefix}.${compromiseInstallmentPaymentTable}`;
      const agreements=parse(await auditSqlAsync(`SELECT a.id,a.database_name,a.account_number,a.consumer_name,a.terms,a.installment_count,DATE_FORMAT(a.first_due_date,'%Y-%m-%d'),a.promised_amount,DATE_FORMAT(a.due_date,'%Y-%m-%d'),a.remarks,DATE_FORMAT(a.created_at,'%Y-%m-%dT%H:%i:%s'),COALESCE(SUM(p.amount),0) FROM ${agreementTable} a LEFT JOIN ${paymentTable} p ON p.agreement_id=a.id GROUP BY a.id ORDER BY a.id DESC`),['id','database','accountNumber','consumerName','terms','installmentCount','firstDueDate','promisedAmount','dueDate','remarks','createdAt','paidAmount']).map(row=>({...row,id:Number(row.id),installmentCount:Number(row.installmentCount),promisedAmount:Number(row.promisedAmount),paidAmount:Number(row.paidAmount)}));
      const installments=parse(await auditSqlAsync(`SELECT i.id,i.agreement_id,i.installment_no,DATE_FORMAT(i.due_date,'%Y-%m-%d'),i.scheduled_amount,COALESCE(SUM(x.amount),0) FROM ${installmentTable} i LEFT JOIN ${allocationTable} x ON x.installment_id=i.id GROUP BY i.id ORDER BY i.agreement_id,i.installment_no`),['id','agreementId','number','dueDate','scheduledAmount','paidAmount']).map(row=>{row.id=Number(row.id);row.agreementId=Number(row.agreementId);row.number=Number(row.number);row.scheduledAmount=Number(row.scheduledAmount);row.paidAmount=Number(row.paidAmount);row.balance=Math.max(0,row.scheduledAmount-row.paidAmount);row.status=row.balance<=0?'Paid':row.paidAmount>0?'Partial':row.dueDate<new Date().toISOString().slice(0,10)?'Overdue':'Unpaid';return row});
      const payments=parse(await auditSqlAsync(`SELECT id,agreement_id,amount,DATE_FORMAT(payment_date,'%Y-%m-%d'),remarks,DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s') FROM ${paymentTable} ORDER BY payment_date DESC,id DESC`),['id','agreementId','amount','paymentDate','remarks','createdAt']).map(row=>({...row,id:Number(row.id),agreementId:Number(row.agreementId),amount:Number(row.amount)})),byAgreement=new Map(),installmentsByAgreement=new Map();
      for(const payment of payments){if(!byAgreement.has(payment.agreementId))byAgreement.set(payment.agreementId,[]);byAgreement.get(payment.agreementId).push(payment)}for(const installment of installments){if(!installmentsByAgreement.has(installment.agreementId))installmentsByAgreement.set(installment.agreementId,[]);installmentsByAgreement.get(installment.agreementId).push(installment)}
      for(const agreement of agreements){agreement.payments=byAgreement.get(agreement.id)??[];agreement.installments=installmentsByAgreement.get(agreement.id)??[];agreement.balance=Math.max(0,agreement.promisedAmount-agreement.paidAmount);agreement.status=agreement.balance<=0?'Paid':agreement.installments.some(item=>item.balance>0&&item.dueDate<new Date().toISOString().slice(0,10))?'Overdue':agreement.paidAmount>0?'Partial':'Unpaid'}
      return json(res,200,{storage:'mysql',database:ecpayAuditDatabase,serverVersion:'8.4',agreements});
    }catch(error){console.error('Compromise agreement report:',error);return json(res,503,{error:error.message||'Unable to connect to the MySQL 8.4 agreement database.'})}
  }
  if(u.pathname==='/api/compromise-agreements'&&req.method==='POST'){
    try{
      const input=await requestJson(req),database=String(input.database??''),accountNumber=String(input.accountNumber??'').trim(),consumerName=String(input.consumerName??'').trim(),terms=String(input.terms??'').trim(),amount=Number(input.promisedAmount),installmentCount=Number(input.installmentCount),firstDueDate=String(input.firstDueDate??''),remarks=String(input.remarks??'').trim();
      if(!allowed.has(database)||!accountNumber||accountNumber.length>80||!consumerName||consumerName.length>255||!terms||terms.length>1000||!Number.isFinite(amount)||amount<=0||amount>9999999999999.99||!Number.isInteger(installmentCount)||installmentCount<1||installmentCount>60||!/^\d{4}-\d{2}-\d{2}$/.test(firstDueDate)||!Number.isFinite(Date.parse(firstDueDate))||new Date(firstDueDate).toISOString().slice(0,10)!==firstDueDate||remarks.length>1000)return json(res,400,{error:'Enter a valid office, account, name, terms, amount, 1–60 installments, first due date, and optional remarks.'});
      const monthlyDueDate=(date,offset)=>{const [year,month,day]=date.split('-').map(Number),first=new Date(Date.UTC(year,month-1,1)),targetMonth=first.getUTCMonth()+offset,targetYear=first.getUTCFullYear()+Math.floor(targetMonth/12),normalizedMonth=((targetMonth%12)+12)%12,lastDay=new Date(Date.UTC(targetYear,normalizedMonth+1,0)).getUTCDate();return`${targetYear}-${String(normalizedMonth+1).padStart(2,'0')}-${String(Math.min(day,lastDay)).padStart(2,'0')}`};
      const firstCents=Math.floor(Math.round(amount*100)/installmentCount),remainderCents=Math.round(amount*100)-firstCents*installmentCount,schedule=Array.from({length:installmentCount},(_,index)=>({number:index+1,dueDate:monthlyDueDate(firstDueDate,index),amount:(firstCents+(index===installmentCount-1?remainderCents:0))/100})),dueDate=schedule.at(-1).dueDate;
      await ensureCompromiseAgreementSchema();const agreementTable=`\`${ecpayAuditDatabase}\`.${compromiseAgreementTable}`,installmentTable=`\`${ecpayAuditDatabase}\`.${compromiseInstallmentTable}`,scheduleValues=schedule.map(item=>`(@agreement_id,${item.number},'${item.dueDate}',${item.amount.toFixed(2)})`).join(','),output=await auditSqlAsync(`START TRANSACTION; INSERT INTO ${agreementTable}(database_name,account_number,consumer_name,terms,installment_count,first_due_date,promised_amount,due_date,remarks,created_at) VALUES('${escapeSql(database)}','${escapeSql(accountNumber)}','${escapeSql(consumerName)}','${escapeSql(terms)}',${installmentCount},'${firstDueDate}',${amount.toFixed(2)},'${dueDate}','${escapeSql(remarks)}',NOW(3)); SET @agreement_id=LAST_INSERT_ID(); INSERT INTO ${installmentTable}(agreement_id,installment_no,due_date,scheduled_amount) VALUES ${scheduleValues}; COMMIT; SELECT @agreement_id`),id=Number(String(output).trim().split(/\s+/).at(-1));return json(res,201,{ok:true,id,storage:'mysql',database:ecpayAuditDatabase,installmentCount,dueDate});
    }catch(error){console.error('Save compromise agreement:',error);return json(res,503,{error:error.message||'Unable to save the agreement to MySQL 8.4.'})}
  }
  if(u.pathname==='/api/compromise-payments'&&req.method==='POST'){
    try{
      const input=await requestJson(req),agreementId=Number(input.agreementId),amount=Number(input.amount),paymentDate=String(input.paymentDate??''),remarks=String(input.remarks??'').trim();
      if(!Number.isSafeInteger(agreementId)||agreementId<1||!Number.isFinite(amount)||amount<=0||amount>9999999999999.99||!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)||!Number.isFinite(Date.parse(paymentDate))||new Date(paymentDate).toISOString().slice(0,10)!==paymentDate||remarks.length>1000)return json(res,400,{error:'Enter a valid agreement, positive payment amount, payment date, and remarks (up to 1,000 characters).'});
      await ensureCompromiseAgreementSchema();const prefix=`\`${ecpayAuditDatabase}\``,agreementTable=`${prefix}.${compromiseAgreementTable}`,installmentTable=`${prefix}.${compromiseInstallmentTable}`,paymentTable=`${prefix}.${compromisePaymentTable}`,allocationTable=`${prefix}.${compromiseInstallmentPaymentTable}`;
      const record=parse(await auditSqlAsync(`SELECT a.promised_amount,COALESCE(SUM(p.amount),0) FROM ${agreementTable} a LEFT JOIN ${paymentTable} p ON p.agreement_id=a.id WHERE a.id=${agreementId} GROUP BY a.id`),['promisedAmount','paidAmount'])[0];if(!record)return json(res,404,{error:'Agreement not found.'});if(amount>Number(record.promisedAmount)-Number(record.paidAmount)+0.005)return json(res,400,{error:'Payment exceeds the remaining promised balance.'});
      const scheduled=parse(await auditSqlAsync(`SELECT i.id,i.scheduled_amount,COALESCE(SUM(x.amount),0) FROM ${installmentTable} i LEFT JOIN ${allocationTable} x ON x.installment_id=i.id WHERE i.agreement_id=${agreementId} GROUP BY i.id ORDER BY i.installment_no`),['id','scheduledAmount','paidAmount']);let remaining=Math.round(amount*100),allocations=[];
      for(const item of scheduled){const due=Math.max(0,Math.round((Number(item.scheduledAmount)-Number(item.paidAmount))*100)),allocated=Math.min(remaining,due);if(allocated>0){allocations.push({id:Number(item.id),amount:allocated/100});remaining-=allocated}if(!remaining)break}
      if(remaining>0)return json(res,409,{error:'The scheduled installments do not cover the remaining agreement balance. Refresh the agreement schedule.'});
      const paymentValues=allocations.map(item=>`(@payment_id,${item.id},${item.amount.toFixed(2)})`).join(','),sql=`START TRANSACTION; INSERT INTO ${paymentTable}(agreement_id,amount,payment_date,remarks,created_at) VALUES(${agreementId},${amount.toFixed(2)},'${paymentDate}','${escapeSql(remarks)}',NOW(3)); SET @payment_id=LAST_INSERT_ID(); INSERT INTO ${allocationTable}(payment_id,installment_id,amount) VALUES ${paymentValues}; COMMIT; SELECT @payment_id`;await auditSqlAsync(sql);return json(res,201,{ok:true,storage:'mysql',database:ecpayAuditDatabase,allocations});
    }catch(error){console.error('Save compromise payment:',error);return json(res,503,{error:error.message||'Unable to save payment to MySQL 8.4.'})}
  }
  if(req.method==='GET'&&['/compromise-agreement-monitoring','/compromise-agreement-monitoring.html','/compromise-agreements.js','/compromise-agreements.css'].includes(u.pathname))return staticFile(res,path.join(webDir,u.pathname.includes('.js')?'compromise-agreements.js':u.pathname.includes('.css')?'compromise-agreements.css':'compromise-agreements.html'));
  try{
    if(u.pathname==='/api/itdata/mobile-transfer/files'&&req.method==='GET')return json(res,200,{files:mobileTransferStore.list()});
    if(u.pathname==='/api/itdata/mobile-transfer/files'&&req.method==='POST'){
      if(!String(req.headers['content-type']??'').startsWith('application/octet-stream'))return json(res,415,{error:'Upload a FUBCS database.db file.'});
      try{return json(res,201,await mobileTransferStore.receive(req,mobileTransferDir))}catch(error){return json(res,400,{error:error.message})}
    }
    const mobileDownload=u.pathname.match(/^\/api\/itdata\/mobile-transfer\/files\/([0-9a-f-]{36})\/download$/);
    if(mobileDownload&&req.method==='GET'){
      const file=mobileTransferStore.get(mobileDownload[1]);if(!file)return json(res,404,{error:'Transfer file not found.'});
      const location=path.join(mobileTransferDir,`${file.id}.db`);
      try{const stat=await fs.stat(location);res.writeHead(200,{'Content-Type':'application/vnd.sqlite3','Content-Length':stat.size,'Content-Disposition':'attachment; filename="database.db"','Cache-Control':'no-store'});return createReadStream(location).pipe(res)}catch{return json(res,404,{error:'Stored transfer file is missing.'})}
    }
    if(u.pathname==='/api/itdata/mobile-transfer/devices'&&req.method==='GET'){
      try{return json(res,200,{devices:await listFubcsDevices()})}catch(error){return json(res,503,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/mobile-transfer/pull'&&req.method==='POST'){
      try{const input=await requestJson(req);return json(res,201,await pullFubcsDatabase(String(input.serial??''),String(input.profile??''),mobileTransferDir,mobileTransferStore))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/mobile-transfer/push'&&req.method==='POST'){
      try{
        const input=await requestJson(req),file=mobileTransferStore.get(String(input.fileId??''));
        if(!file)return json(res,404,{error:'Choose a validated transfer file.'});
        const location=path.join(mobileTransferDir,`${file.id}.db`);
        const hasher=createHash('sha256');for await(const chunk of createReadStream(location))hasher.update(chunk);
        const digest=hasher.digest('hex');
        if(digest!==file.sha256)throw new Error('The staged database has changed. Upload it again.');
        return json(res,200,await pushFubcsDatabase(String(input.serial??''),String(input.profile??''),location,file.sha256));
      }catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/workspace/connections'&&req.method==='GET')return json(res,200,{connections:workspaceConnections().map(({id,label,enabled,host,port,instanceName})=>({id,label,enabled,host,port,instanceName,address:instanceName?`${host}\\${instanceName}`:`${host}:${port}`}))});
    if(u.pathname==='/api/itdata/workspace/databases'&&req.method==='GET'){
      try{return json(res,200,await workspaceDatabases(u.searchParams.get('connection')??undefined))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/workspace/schema'&&req.method==='GET'){
      try{return json(res,200,await workspaceSchema(u.searchParams.get('database')??undefined,u.searchParams.get('connection')??undefined))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/workspace/preview'&&req.method==='POST'){
      try{return json(res,200,previewWorkspaceQuery(await requestJson(req)))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/workspace/query'&&req.method==='POST'){
      try{const input=consumeWorkspacePreview(await requestJson(req));return json(res,200,await workspaceQuery(input.queries.join(';'),input.database,input.connection))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/rex-collection'&&req.method==='GET'){
      const from=u.searchParams.get('from')??'',to=u.searchParams.get('to')??'',database=u.searchParams.get('database')??'all',group=u.searchParams.get('group')??'all',validDates=/^\d{4}-\d{2}-\d{2}$/.test(from)&&/^\d{4}-\d{2}-\d{2}$/.test(to)&&from<=to&&(Date.parse(to)-Date.parse(from))/86400000<=370;
      if(!validDates||(database!=='all'&&!allowed.has(database))||!['all','regular','bapa'].includes(group))return json(res,400,{error:'Choose a valid paid-date range, office, and bill source.'});
      try{return json(res,200,await buildItdataRexCollection(from,to,database,group))}catch(error){console.error('REX collection report:',error);return json(res,500,{error:error.message||'Unable to load REX collection from the configured billing databases.'})}
    }
    if(u.pathname==='/api/itdata/billhistory-ledger'&&req.method==='GET'){
      const area=(u.searchParams.get('area')??'').trim(),page=Number(u.searchParams.get('page')??'1'),pageSize=200,view=u.searchParams.get('view')??'ledger',years=(u.searchParams.get('years')??'all').trim(),yearFilter=years==='all'?'':` AND h.BillMonth REGEXP '^[0-9]{4}$' AND STR_TO_DATE(CONCAT('20',RIGHT(h.BillMonth,2),LEFT(h.BillMonth,2),'01'),'%Y%m%d') >= DATE_SUB(CURDATE(),INTERVAL ${Number(years)} YEAR)`;
      if(!/^[A-Za-z0-9_-]{1,10}$/.test(area)||!Number.isInteger(page)||page<1||page>10000||!['ledger','summary'].includes(view)||!(years==='all'||/^(?:[1-9]|[1-4][0-9]|50)$/.test(years)))return json(res,400,{error:'Enter a valid area code, year range, and page.'});
      try{
        if(view==='summary'){
          const results=await Promise.all(databases.map(async office=>{
            const offset=(page-1)*pageSize,sql=`SELECT '${escapeSql(office.label)}',h.AccountNumber,h.Name,h.Area,h.Book,COUNT(*),COALESCE(SUM(h.KilowattHour),0),COALESCE(SUM(h.TotalBill),0) FROM billhistory h WHERE h.Area='${escapeSql(area)}'${yearFilter} GROUP BY h.AccountNumber,h.Name,h.Area,h.Book ORDER BY h.AccountNumber LIMIT ${offset},${pageSize+1}`;
            const rows=parse(await sqlAsync(office.database,sql),['office','accountNumber','name','area','book','billCount','totalKwh','totalBill']);
            return {rows:rows.slice(0,pageSize),hasMore:rows.length>pageSize};
          }));
          return json(res,200,{area,page,pageSize,rows:results.flatMap(result=>result.rows),hasMore:results.some(result=>result.hasMore),generatedAt:new Date().toISOString()});
        }
        const results=await Promise.all(databases.map(async office=>{
          const offset=(page-1)*pageSize,sql=`SELECT '${escapeSql(office.label)}',h.AccountNumber,h.Name,h.RateCode,h.Address,h.Area,h.Book,h.BillMonth,h.TotalBill,h.Multiplier,h.KilowattHour,h.Serial,COALESCE((SELECT u.FullName FROM tblusers u WHERE u.UserID=h.collector_code LIMIT 1),'') FROM billhistory h WHERE h.Area='${escapeSql(area)}'${yearFilter} ORDER BY h.AccountNumber,RIGHT(h.BillMonth,2) ASC,LEFT(h.BillMonth,2) ASC LIMIT ${offset},${pageSize+1}`;
          const rows=parse(await sqlAsync(office.database,sql),['office','accountNumber','name','rateCode','address','area','book','billMonth','totalBill','multiplier','kwh','serial','collector']);
          return {rows:rows.slice(0,pageSize),hasMore:rows.length>pageSize};
        }));
        return json(res,200,{area,years,page,pageSize,rows:results.flatMap(result=>result.rows),hasMore:results.some(result=>result.hasMore),generatedAt:new Date().toISOString()});
      }catch(error){console.error('Billhistory area ledger:',error);return json(res,500,{error:'Unable to generate the area ledger from all configured billing databases.'})}
    }
    if(u.pathname==='/api/itdata/bapa-reports'&&req.method==='GET'){
      try{return json(res,200,await bapaReport(databases,sqlAsync))}catch(error){console.error('BAPA reports:',error);return json(res,500,{error:'Unable to load BAPA reports from all four billing databases. Check the billing connection and try again.'})}
    }
    if(u.pathname==='/api/itdata/special-account-numbers'&&req.method==='GET'){
      try{return json(res,200,await specialAccountNumberReport())}catch(error){console.error('Special account number report:',error);return json(res,500,{error:'Unable to load accounts with hyphens and letters from the configured billing offices.'})}
    }
    if(u.pathname==='/api/bills-inquiry'&&req.method==='GET'){
      try{return json(res,200,await billsInquiry(u.searchParams.get('database')??'all',(u.searchParams.get('q')??u.searchParams.get('account')??'').trim(),u.searchParams.get('field')??'account'))}catch(error){const timedOut=/timed out/i.test(error.message);return json(res,timedOut?504:400,{error:error.message||'Unable to search bill history.'})}
    }
    if(u.pathname==='/api/bills-inquiry/ledger'&&req.method==='GET'){
      try{return json(res,200,await billsInquiryLedger(u.searchParams.get('database')??'',(u.searchParams.get('account')??'').trim(),u.searchParams.get('source')??'all'))}catch(error){return json(res,400,{error:error.message||'Unable to load the account ledger.'})}
    }
    if(u.pathname==='/api/bills-inquiry/logs'&&req.method==='GET'){
      try{return json(res,200,await billsInquiryLogs(u.searchParams.get('database')??'',(u.searchParams.get('account')??'').trim()))}catch(error){return json(res,400,{error:error.message||'Unable to load bill history logs.'})}
    }
    if(u.pathname==='/api/bills-inquiry/logs/search'&&req.method==='GET'){
      try{return json(res,200,await billsInquiryLogsSearch(u.searchParams.get('database')??'all',u.searchParams.get('q')??''))}catch(error){return json(res,400,{error:error.message||'Unable to search bill history logs.'})}
    }
    if(u.pathname==='/api/bills-inquiry/invoice'&&req.method==='GET'){
      try{return json(res,200,await billsInquiryInvoice(u.searchParams.get('database')??'',u.searchParams.get('source')??'',u.searchParams.get('entry')??'',u.searchParams.get('code')??''))}catch(error){return json(res,400,{error:error.message||'Unable to load this bill invoice.'})}
    }
    if(u.pathname==='/api/itdata/senior-citizen-availment'&&req.method==='GET'){
      const billMonths=(u.searchParams.get('billMonths')??u.searchParams.get('billMonth')??'').split(',').filter(Boolean);
      if(!billMonths.length||billMonths.length>12||billMonths.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month))||new Set(billMonths).size!==billMonths.length)return json(res,400,{error:'Choose 1 to 12 valid bill months.'});
      try{return json(res,200,await seniorCitizenAvailment(billMonths))}catch(error){console.error('Senior citizen availment:',error);return json(res,500,{error:'Unable to load senior citizen bills from the configured billing offices.'})}
    }
    if(u.pathname==='/api/itdata/membership-posting/search'&&req.method==='GET'){
      try{return json(res,200,await membershipPostingSearch(u.searchParams.get('search')))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/membership-posting/history'&&req.method==='GET')return json(res,200,membershipPostingHistory());
    if(u.pathname==='/api/itdata/membership-posting/preview'&&req.method==='POST'){
      try{return json(res,200,await previewMembershipPosting(await requestJson(req)))}catch(error){return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata/membership-posting/execute'&&req.method==='POST'){
      try{const input=await requestJson(req);return json(res,200,await executeMembershipPosting(String(input.token??'')))}catch(error){console.error('Membership posting:',error);return json(res,400,{error:error.message})}
    }
    if(u.pathname==='/api/itdata'){
      if(req.method!=='GET'){res.setHeader('Allow','GET');return json(res,405,{error:'This report supports read-only GET requests.'})}
      try{return json(res,200,await itDataReport(u.searchParams))}catch(error){console.error('IT data report:',error.message);return json(res,400,{error:itProgramConnection.enabled?'Unable to load IT data. Check the saved IT connection and usertb table.':'Enable the optional IT Program connection in Database Settings first.'})}
    }
    if(req.method==='GET'&&['/itdata','/itdata.html','/itdata.js','/itdata.css','/bapa-excel.js','/senior-xlsx.js','/account-numbers-xlsx.js','/billhistory-ledger-xlsx.js'].includes(u.pathname))return staticFile(res,path.join(webDir,u.pathname==='/itdata'?'itdata.html':u.pathname.slice(1)));
    if(req.method==='GET'&&['/theme.css','/theme.js'].includes(u.pathname))return staticFile(res,path.join(webDir,u.pathname.slice(1)));
    if(req.method==="GET"&&u.pathname==="/api/health")return json(res,200,{ok:true,service:"consumer-reports",reports:reports.length+3,portableStorage:"sqlite",sqliteFile:"portable_data/reporting_cache.sqlite"});
    if(req.method==="GET"&&u.pathname==="/api/connection-settings") {
      const {password,...membershipDeposits}=savedConnection.membershipDeposits??{};
      return json(res,200,{...publicConnectionSettings(),membershipDeposits:{...membershipDeposits,hasPassword:Boolean(password)}});
    }
    if(req.method==="POST"&&['/api/connection-settings/membership-deposits/test','/api/connection-settings/membership-deposits'].includes(u.pathname)) {
      try {
        const settings=await testMembershipDeposits(await requestJson(req));
        if(!u.pathname.endsWith('/test')){
          const next={...savedConnection,membershipDeposits:settings};
          await fs.writeFile(connectionSettingsFile,JSON.stringify(next,null,2),{encoding:'utf8',mode:0o600});
          savedConnection=next;
        }
        return json(res,200,{ok:true,message:'MySQL 8.4 can read the security deposit payments table.'});
      }catch(error){return json(res,400,{error:error.message});}
    }
    if(req.method==="POST"&&(u.pathname==="/api/connection-settings/sales/test"||u.pathname==="/api/connection-settings/sales")){
      try{const settings=candidateSalesConnection(await requestJson(req)),next={...savedConnection,salesConnection:settings},result=await testConnection(next);if(u.pathname.endsWith('/test'))return json(res,200,{...result,history:await rememberConnection(next,'all')});await saveConnection(next);return json(res,200,{...result,settings:publicConnectionSettings(),history:await rememberConnection(next,'all')})}catch(error){return json(res,400,{error:error.message||'Unable to test and save the sales connection.'})}
    }
    if(req.method==="GET"&&u.pathname==="/api/status-connections"){
      const status=sqlServerConnection.enabled?await Promise.all(sqlServerConnection.databases.map(async item=>{const started=Date.now();try{const pool=await sqlServerPool(item.database),result=await pool.request().query('SELECT DB_NAME() AS databaseName');const online=String(result.recordset?.[0]?.databaseName??'').toLowerCase()===item.database.toLowerCase();return{...item,online,elapsedMs:Date.now()-started,error:online?'':'Connected to a different database.'}}catch(error){return{...item,online:false,elapsedMs:Date.now()-started,error:String(error.message||error).slice(0,120)}}})):[];
      return json(res,200,{sqlServer:{enabled:sqlServerConnection.enabled,host:sqlServerConnection.host,instanceName:sqlServerConnection.instanceName,databases:status}})
    }
    if(req.method==="GET"&&u.pathname==="/api/connection-settings/history")return json(res,200,{history:connectionHistoryList(await readConnectionHistory())});
    if(req.method==="POST"&&u.pathname==="/api/connection-settings/restore"){
      try{const {id}=await requestJson(req),entry=(await readConnectionHistory()).find(item=>item.id===id);if(!entry)return json(res,404,{error:'Saved connection settings were not found.'});let next;if(entry.type==='all')next=entry.settings;else if(entry.type==='sales')next={...savedConnection,salesConnection:entry.settings};else if(entry.type==='sqlServer')next={...savedConnection,sqlServer:entry.settings};else next={...savedConnection,...entry.settings};next.membershipReplica??=membershipReplica;next.salesConnection??=salesConnection;const result=await testConnection(next);await saveConnection(next);return json(res,200,{...result,message:'Previous successful settings were tested and applied to all configured connections.',settings:publicConnectionSettings(),history:await rememberConnection(next,'all')})}catch(error){return json(res,400,{error:error.message||'Unable to test and apply all saved connections.'})}
    }
    if(req.method==="POST"&&u.pathname==="/api/connection-settings/sql-server/test"){
      try{const input=await requestJson(req),settings=candidateSqlServer(input.sqlServer??input),next={...savedConnection,sqlServer:settings},result=await testConnection(next);return json(res,200,{...result,history:await rememberConnection(next,'all')})}catch(error){return json(res,400,{error:error.message||'Unable to test all configured connections.'})}
    }
    if(req.method==="POST"&&u.pathname==="/api/connection-settings/sql-server"){
      try{const input=await requestJson(req),settings=candidateSqlServer(input.sqlServer??input),next={...savedConnection,sqlServer:settings},result=await testConnection(next);await saveConnection(next);return json(res,200,{...result,settings:publicConnectionSettings(),history:await rememberConnection(next,'all')})}catch(error){return json(res,400,{error:error.message||'Unable to test and save all configured connections.'})}
    }
    if(req.method==="POST"&&(u.pathname==="/api/connection-settings/test"||u.pathname==="/api/connection-settings")){
      try{const settings=candidateConnection(await requestJson(req)),result=await testConnection(settings);if(u.pathname.endsWith('/test'))return json(res,200,{...result,history:await rememberConnection(settings,'all')});await saveConnection(settings);return json(res,200,{...result,settings:publicConnectionSettings(),history:await rememberConnection(settings,'all')})}catch(error){return json(res,400,{error:error.message||'Unable to test and save all configured connections.'})}
    }
    if(req.method==="GET"&&u.pathname==="/api/catalog")return json(res,200,{databases,reports,months});
    if(req.method==="GET"&&u.pathname==="/api/area-books"){
      const database=u.searchParams.get('database')??'',area=u.searchParams.get('area')??'';
      if(!allowed.has(database)||!area||area.length>100)return json(res,400,{error:'Select a valid database and area.'});
      const areaExpression="COALESCE(NULLIF(TRIM(Area), ''), 'UNKNOWN')";
      const statement=`SELECT COALESCE(NULLIF(TRIM(Book), ''), 'UNKNOWN'), COUNT(*), COUNT(NULLIF(TRIM(Address), '')), COUNT(DISTINCT NULLIF(TRIM(Address), '')) FROM master WHERE ${areaExpression}='${escapeSql(area)}' GROUP BY COALESCE(NULLIF(TRIM(Book), ''), 'UNKNOWN') ORDER BY 1;`;
      const bookRows=parse(await sqlAsync(database,statement),['book','consumers','withAddress','distinctAddresses']).map(row=>num(row,['consumers','withAddress','distinctAddresses']));
      const total=bookRows.reduce((sum,row)=>sum+row.consumers,0);
      bookRows.forEach(row=>{row.coverage=row.consumers?row.withAddress/row.consumers:0;row.share=total?row.consumers/total:0});
      return json(res,200,{rows:bookRows});
    }
    if(req.method==="GET"&&u.pathname==="/api/bill-months"){
      if(["sales","billing"].includes(u.searchParams.get("connection")))return json(res,200,await queryBillMonths(salesReportQuery(u.searchParams)));
      return json(res,200,await getMonthCatalog(u.searchParams.get("refresh")==="1"));
    }
    if(req.method==='GET'&&u.pathname==='/api/kwh-consumers-export'){
      const office=u.searchParams.get('office')??'all',accountType=u.searchParams.get('accountType')??'all';
      if((office!=='all'&&!allowed.has(office))||!['all','bapa','non-bapa'].includes(accountType))return json(res,400,{error:'Choose a valid office and account type.'});
      const billMonths=[...new Set((u.searchParams.get('billMonths')??'').split(',').filter(Boolean))],kwhText=u.searchParams.get('kwh')??'',maxText=u.searchParams.get('kwhMax')??'',operator=u.searchParams.get('operator')??'eq',operators={eq:'=',gte:'>=',gt:'>',lte:'<=',lt:'<',ne:'<>'};
      if(!billMonths.length||billMonths.length>48||billMonths.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month))||!/^\d{1,7}(\.\d{1,4})?$/.test(kwhText)||!['eq','gte','gt','lte','lt','ne','between'].includes(operator)||(operator==='between'&&(!/^\d{1,7}(\.\d{1,4})?$/.test(maxText)||Number(maxText)<Number(kwhText))))return json(res,400,{error:'Choose valid bill months and a valid kWh comparison.'});
      return await streamKwhExcel(res,billMonths,{office,accountType,unpaidOnly:u.searchParams.get('unpaid')==='1',operator,sqlOperator:operators[operator],value:Number(kwhText),max:operator==='between'?Number(maxText):undefined});
    }
    if(req.method==='GET'&&u.pathname==='/api/kwh-consumers'){
      const office=u.searchParams.get('office')??'all',accountType=u.searchParams.get('accountType')??'all';
      if((office!=='all'&&!allowed.has(office))||!['all','bapa','non-bapa'].includes(accountType))return json(res,400,{error:'Choose a valid office and account type.'});
      const billMonths=[...new Set((u.searchParams.get('billMonths')??'').split(',').filter(Boolean))],kwhText=u.searchParams.get('kwh')??'',maxText=u.searchParams.get('kwhMax')??'',operator=u.searchParams.get('operator')??'eq',operators={eq:'=',gte:'>=',gt:'>',lte:'<=',lt:'<',ne:'<>'},detailOffset=Number(u.searchParams.get('detailOffset')??0),detailLimit=Number(u.searchParams.get('detailLimit')??500),detailsOnly=u.searchParams.get('detailsOnly')==='1';
      if(!billMonths.length||billMonths.length>48||billMonths.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month))||!/^\d{1,7}(\.\d{1,4})?$/.test(kwhText)||!['eq','gte','gt','lte','lt','ne','between'].includes(operator)||(operator==='between'&&(!/^\d{1,7}(\.\d{1,4})?$/.test(maxText)||Number(maxText)<Number(kwhText)))||!Number.isInteger(detailOffset)||detailOffset<0||detailOffset>5000000||!Number.isInteger(detailLimit)||detailLimit<1||detailLimit>1000)return json(res,400,{error:'Choose valid bill months and a valid kWh comparison.'});
      return json(res,200,await queryKwhConsumers(billMonths,{office,accountType,unpaidOnly:u.searchParams.get('unpaid')==='1',operator,sqlOperator:operators[operator],value:Number(kwhText),max:operator==='between'?Number(maxText):undefined},{includeAllDetails:u.searchParams.get('includeDetails')==='1'||detailsOnly,detailsOnly,detailOffset,detailLimit}));
    }
    if(req.method==='GET'&&u.pathname==='/api/ecpay/unpaid'){
      const database=u.searchParams.get('database')??databases[0]?.database,connStatus=u.searchParams.get('connStatus')??'all',billMonths=[...new Set(u.searchParams.getAll('billMonth').flatMap(value=>value.split(',')).filter(Boolean))],surchargeBillMonth=u.searchParams.get('surchargeBillMonth')??'';if(!database||(database!=='all'&&!allowed.has(database))||!['all','A','D'].includes(connStatus)||billMonths.length<1||billMonths.length>24||billMonths.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month))||(surchargeBillMonth&&!/^(0[1-9]|1[0-2])\d{2}$/.test(surchargeBillMonth)))return json(res,400,{error:'Select a valid ECPay office, 1 to 24 bill months, surcharge month, and connection status.'});try{return json(res,200,await ecpayUnpaid(database,connStatus,billMonths,surchargeBillMonth,u.searchParams.get('refresh')==='1'));}catch(error){if(error.message.startsWith('Query timed out.'))return json(res,504,{error:'The billing database took too long. Try one office or fewer bill months.'});throw error}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/detect'){
      try{return json(res,200,await detectEcpayOffices(await requestJson(req)))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to detect ECPay account offices.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/account-check'){
      try{const value=await requestJson(req),database=String(value.database??''),accountNumber=String(value.accountNumber??'').trim(),months=[...new Set(Array.isArray(value.billMonths)?value.billMonths.map(String):[])];if(!allowed.has(database)||accountNumber.length<8||accountNumber.length>80||!/^[0-9]+$/.test(accountNumber)||months.length<1||months.length>24||months.some(month=>!/^(0[1-9]|1[0-2])\d{2}$/.test(month)))return json(res,400,{error:'Choose a valid office, account number, and 1 to 24 bill months.'});const records=parse(await sqlAsync(database,`SELECT Entry,BillMonth,TotalBill,UPPER(TRIM(COALESCE(flag_paid,''))),COALESCE(DATE_FORMAT(date_paid,'%Y-%m-%d'),''),COALESCE(ORCollection,''),COALESCE(collector_code,'') FROM billhistory WHERE AccountNumber='${escapeSql(accountNumber)}' AND BillMonth IN (${months.map(month=>`'${month}'`).join(',')}) AND TotalBill>0${ecpayNonBapaClause}${ecpayAreaClause(database)} ORDER BY BillMonth DESC,Entry DESC LIMIT 100`),['entry','billMonth','amount','paidFlag','datePaid','orCollection','collectorCode']);return json(res,200,{database,accountNumber,billMonths:months,records,limited:records.length===100})}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to check live billing records.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/repost-newer-reading/preview'){
      try{const value=await requestJson(req);return json(res,200,await ecpayNewerReadingRepostPreview(String(value.batchId||''),value.failedRowIds))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to check newer-reading repost eligibility.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/repost-newer-reading'){
      try{const value=await requestJson(req);return json(res,200,await repostEcpayNewerReadingRows(String(value.batchId||''),value.failedRowIds,value.expectedRowIds))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to repost eligible ECPay rows.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/paid'){
      try{return json(res,200,await postEcpayPaid(await requestJson(req)))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to post the imported ECPay payments.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/query-builder-audit'){
      try{return json(res,200,await saveEcpayQueryAudit(await requestJson(req)))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to save the ECPay query-builder audit.'})}
    }
    if(req.method==='GET'&&u.pathname==='/api/ecpay/query-builder-audits'){
      try{return json(res,200,await ecpayQueryAudits(u.searchParams.get('limit')))}catch(error){console.error(error);return json(res,500,{error:'Unable to load the ECPay query-builder audit log.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/query-builder-preview'){
      try{return json(res,200,await previewEcpayCorrection(await requestJson(req)))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to preview the ECPay correction.'})}
    }
    if(req.method==='POST'&&u.pathname==='/api/ecpay/query-builder-execute'){
      try{return json(res,200,await executeEcpayCorrection(await requestJson(req)))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to execute the ECPay correction.'})}
    }
    if(req.method==='GET'&&u.pathname==='/api/ecpay/post-logs'){const logs=await ecpayPostLogs(u.searchParams.get('limit'));try{logs.rows=await annotatePaidEcpayFailures(logs.rows)}catch(error){console.error('Unable to reconcile paid ECPay failures with billing history:',error)}return json(res,200,logs)}
    if(req.method==='GET'&&u.pathname==='/api/ecpay/collection-report')return json(res,200,await ecpayCollectionReport(u.searchParams.get('from')??'',u.searchParams.get('to')??''));
    if(req.method==='GET'&&u.pathname==='/api/cnpl/accounts'){
      const filters={database:u.searchParams.get('database')??'all',source:u.searchParams.get('source')??'regular',connStatus:u.searchParams.get('connStatus')??'all',search:u.searchParams.get('search')??''};if(!(filters.database==='all'||allowed.has(filters.database))||!['all','regular','individual'].includes(filters.source)||!['all','A','D'].includes(filters.connStatus)||filters.search.length>100)return json(res,400,{error:'Select valid CNPL account filters.'});try{return json(res,200,await cnplAccounts(filters))}catch(error){console.error(error);return json(res,500,{error:'Unable to load CNPL accounts.'})}
    }
    if(req.method==='GET'&&u.pathname==='/api/cnpl/collection'){
      const filters={database:u.searchParams.get('database')??'all',source:u.searchParams.get('source')??'regular',connStatus:u.searchParams.get('connStatus')??'all',search:u.searchParams.get('search')??''};if(!(filters.database==='all'||allowed.has(filters.database))||!['all','regular','individual'].includes(filters.source)||!['all','A','D'].includes(filters.connStatus)||filters.search.length>100)return json(res,400,{error:'Select valid CNPL collection filters.'});try{return json(res,200,await cnplCollectionAccounts(filters))}catch(error){console.error(error);return json(res,500,{error:'Unable to load CNPL collection monitoring.'})}
    }
  if(req.method==="GET"&&u.pathname==="/api/collector-report"){
      const dateFrom=u.searchParams.get("from")??"",dateTo=u.searchParams.get("to")??"",valid=/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)&&/^\d{4}-\d{2}-\d{2}$/.test(dateTo)&&dateFrom<=dateTo&&(Date.parse(dateTo)-Date.parse(dateFrom))/86400000<=370;
      if(!valid)return json(res,400,{error:"Invalid collector report date range"});
      return json(res,200,await collectorReport(dateFrom,dateTo,u.searchParams.get("refresh")==="1"));
    }
  if(req.method==='POST'&&u.pathname==='/api/collector-channel-override'){
    try{const input=await requestJson(req),database=String(input.database??''),collectorCode=String(input.collectorCode??'').trim(),classification=String(input.classification??'').toLowerCase();if(!databases.some(item=>item.label===database)||!/^[A-Za-z0-9_-]{1,80}$/.test(collectorCode)||!['auto','bank','collector'].includes(classification))return json(res,400,{error:'Choose a valid account classification.'});if(classification==='auto')portableDb.prepare('DELETE FROM collector_channel_override WHERE database_name=? AND collector_code=?').run(database,collectorCode);else portableDb.prepare('INSERT INTO collector_channel_override(database_name,collector_code,classification) VALUES(?,?,?) ON CONFLICT(database_name,collector_code) DO UPDATE SET classification=excluded.classification').run(database,collectorCode,classification);collectorCache.clear();portableDb.prepare("DELETE FROM cache_entry WHERE category='collector-report'").run();return json(res,200,{ok:true,database,collectorCode,classification})}catch(error){return json(res,400,{error:error.message||'Unable to save classification.'})}
  }
    if(req.method==="GET"&&u.pathname==="/api/lifeline-collection"){
      const dateFrom=u.searchParams.get('from')??'',dateTo=u.searchParams.get('to')??'',valid=/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)&&/^\d{4}-\d{2}-\d{2}$/.test(dateTo)&&dateFrom<=dateTo&&(Date.parse(dateTo)-Date.parse(dateFrom))/86400000<=370;
      if(!valid)return json(res,400,{error:'Invalid lifeline collection filters'});
      return json(res,200,await lifelineCollectionReport(dateFrom,dateTo,u.searchParams.get('refresh')==='1'));
    }
    if(req.method==="GET"&&u.pathname==="/api/non-power-bill-collection"){
      const dateFrom=u.searchParams.get('from')??'',dateTo=u.searchParams.get('to')??'',valid=/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)&&/^\d{4}-\d{2}-\d{2}$/.test(dateTo)&&dateFrom<=dateTo&&(Date.parse(dateTo)-Date.parse(dateFrom))/86400000<=370;
      if(!valid)return json(res,400,{error:'Invalid non-power bill collection date range'});
      return json(res,200,await nonPowerBillReport(dateFrom,dateTo,u.searchParams.get('refresh')==='1'));
    }
    if(req.method==="GET"&&u.pathname==="/api/aging-report"){
      const database=u.searchParams.get('database')??databases[0]?.database,referenceMonth=u.searchParams.get('referenceMonth')??months[0],area=u.searchParams.get('area')??'all',rateCode=u.searchParams.get('rateCode')??'all',bracketType=u.searchParams.get('bracketType')??'standard';
      const validMonth=/^(0[1-9]|1[0-2])\d{2}$/.test(referenceMonth),validArea=area==='all'||/^\d{3}$/.test(area),validRate=rateCode==='all'||/^[A-Z]$/.test(rateCode);
      const reportType=u.searchParams.get('reportType')??'consumer',isBapa=Object.hasOwn(bapaAgingRates,reportType);
      if((!isBapa&&reportType!=='consumer')||(!allowed.has(database)&&!(isBapa&&database==='all'))||!validMonth||!validArea||!validRate||!['standard','old'].includes(bracketType))return json(res,400,{error:'Invalid aging report filters'});
      return json(res,200,await agingReport(database,referenceMonth,area,isBapa?bapaAgingRates[reportType]:rateCode,isBapa?'old':bracketType,reportType,u.searchParams.get('refresh')==='1'));
    }
    if(req.method==="GET"&&u.pathname==="/api/loss-report"){
      const database=u.searchParams.get('database')??'all',billMonth=u.searchParams.get('billMonth')??months[0];
      if((database!=='all'&&!allowed.has(database))||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth))return json(res,400,{error:'Invalid loss report filters'});
      return json(res,200,await lossReport(database,billMonth,u.searchParams.get('refresh')==='1'));
    }
    if(req.method==="GET"&&u.pathname==="/api/cash-flow"){
      const dateFrom=u.searchParams.get('from')??'',dateTo=u.searchParams.get('to')??'',mode=u.searchParams.get('mode')??'range',billMonth=u.searchParams.get('billMonth')??'',validDate=/^\d{4}-\d{2}-\d{2}$/;
      if(!['month','range'].includes(mode)||!validDate.test(dateFrom)||!validDate.test(dateTo)||dateFrom>dateTo||(Date.parse(dateTo)-Date.parse(dateFrom))/86400000>3653||(mode==='month'&&!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)))return json(res,400,{error:'Choose a valid cash-flow filter and date-paid range.'});
      return json(res,200,await cashFlowReport(dateFrom,dateTo,mode,billMonth,u.searchParams.get('refresh')==='1'));
    }
    if(req.method==="GET"&&u.pathname==="/api/cash-flow-day"){
      const date=u.searchParams.get('date')??'',mode=u.searchParams.get('mode')??'range',billMonth=u.searchParams.get('billMonth')??'';
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!['month','range'].includes(mode)||(mode==='month'&&!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)))return json(res,400,{error:'Choose a valid collection date.'});
      return json(res,200,await cashFlowDaySummary(date,mode,billMonth));
    }
    if(req.method==="GET"&&u.pathname==="/api/lifeline-grids"){
      const database=u.searchParams.get('database')??'all',billMonth=u.searchParams.get('billMonth')??months[0],source=u.searchParams.get('source')??'all';
      if(!(database==='all'||allowed.has(database))||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!['all','regular','individual'].includes(source))return json(res,400,{error:'Invalid lifeline grid filters'});
      return json(res,200,{grids:await lifelineAvailableGrids(database,billMonth,source,u.searchParams.get('connection')==='sales'?salesSqlAsync:sqlAsync)});
    }
    if(req.method==="GET"&&u.pathname==="/api/lifeline-teller-accounts")return json(res,200,await lifelineTellerAccounts());
    if(req.method==="GET"&&u.pathname==="/api/lifeline-report"){
      const kwhMinRaw=u.searchParams.get('kwhMin')??'0',kwhMaxRaw=u.searchParams.get('kwhMax')??'50',rateRaw=u.searchParams.get('rateCode')??'R',filters={database:u.searchParams.get('database')??'all',billMonth:u.searchParams.get('billMonth')??months[0],source:u.searchParams.get('source')??'all',area:u.searchParams.get('area')??'',book:u.searchParams.get('book')??'',grid:u.searchParams.get('grid')??'1',kwhMin:kwhMinRaw===''?null:Number(kwhMinRaw),kwhMax:kwhMaxRaw===''?null:Number(kwhMaxRaw),rateCode:rateRaw.toLowerCase()==='all'?'all':rateRaw.toUpperCase(),fourPs:u.searchParams.get('fourPs')??'yes',paidStatus:u.searchParams.get('paidStatus')??'all'};
      const valid=(filters.database==='all'||allowed.has(filters.database))&&/^(0[1-9]|1[0-2])\d{2}$/.test(filters.billMonth)&&['all','regular','individual'].includes(filters.source)&&/^\d{0,3}$/.test(filters.area)&&/^[A-Za-z0-9_-]{0,10}$/.test(filters.book)&&(filters.grid==='all'||/^[1-4]$/.test(filters.grid))&&(filters.kwhMin===null||(Number.isFinite(filters.kwhMin)&&filters.kwhMin>=0&&filters.kwhMin<=10000))&&(filters.kwhMax===null||(Number.isFinite(filters.kwhMax)&&filters.kwhMax>=0&&filters.kwhMax<=10000))&&(filters.kwhMin===null||filters.kwhMax===null||filters.kwhMax>=filters.kwhMin)&&(filters.rateCode==='all'||/^[A-Z]$/.test(filters.rateCode))&&['all','yes','no'].includes(filters.fourPs)&&['unpaid','paid','all'].includes(filters.paidStatus);
      if(!valid)return json(res,400,{error:'Invalid lifeline report filters'});
      if(u.searchParams.get('connection')==='sales')return json(res,200,await buildLifelineReport(filters,salesSqlAsync));
      return json(res,200,await lifelineReport(filters,u.searchParams.get('refresh')==='1'));
    }
    if(req.method==='GET'&&['/worksheet-reader.js','/lifeline-import.js'].includes(u.pathname))return staticFile(res,path.join(webDir,u.pathname.slice(1)));
    if(req.method==='POST'&&u.pathname==='/api/lifeline-posting/match'){
      try{return json(res,200,{rows:await lifelinePosting().matchAccounts(await requestJson(req))})}catch(error){console.error(error);return json(res,400,{error:'Unable to match the imported accounts. Check the account list and connections to all four offices.'})}
    }
    if(req.method==='GET'&&u.pathname==='/api/lifeline-posting/history')return json(res,200,lifelinePosting().history());
    if(req.method==='POST'&&u.pathname==='/api/lifeline-posting/preview'){
      try{return json(res,200,await lifelinePosting().preview(await requestJson(req)))}catch(error){return json(res,400,{error:error.message})}
    }
    if(req.method==='POST'&&u.pathname==='/api/lifeline-flag-paid'){
      try{const input=await requestJson(req);return json(res,200,await lifelinePosting().execute(String(input.token??'')))}catch(error){console.error(error);return json(res,400,{error:error.message||'Unable to post the selected lifeline records.'})}
    }
    if(req.method==="GET"&&u.pathname==="/api/collection-components"){
      const dateFrom=u.searchParams.get("from")??"",dateTo=u.searchParams.get("to")??"",database=u.searchParams.get("database")??"all",group=u.searchParams.get("group")??"all",validDates=/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)&&/^\d{4}-\d{2}-\d{2}$/.test(dateTo)&&dateFrom<=dateTo&&(Date.parse(dateTo)-Date.parse(dateFrom))/86400000<=370;
      if(!validDates||(database!=="all"&&!allowed.has(database))||!["all","regular","bapa"].includes(group))return json(res,400,{error:"Invalid component report filters"});
      return json(res,200,await collectionComponents(dateFrom,dateTo,database,group,u.searchParams.get("refresh")==="1"));
    }
    if(req.method==="GET"&&u.pathname==="/api/collection-monitoring"){
      const billMonth=u.searchParams.get("billMonth")??"",dateFrom=u.searchParams.get("from")??"",dateTo=u.searchParams.get("to")??"";
      if(!/^\d{4}$/.test(billMonth)||!/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(dateTo)||dateFrom>dateTo)return json(res,400,{error:"Invalid bill month or date range"});
      return json(res,200,await collectionMonitoring(billMonth,dateFrom,dateFrom,dateTo,u.searchParams.get("refresh")==="1"));
    }
    if(req.method==='GET'&&u.pathname==='/api/collection-monitoring-area'){
      const database=u.searchParams.get('database')??'',billMonth=u.searchParams.get('billMonth')??'',table=u.searchParams.get('table')??'',area=u.searchParams.get('area')??'',dateFrom=u.searchParams.get('from')??'',dateTo=u.searchParams.get('to')??'',validDate=/^\d{4}-\d{2}-\d{2}$/;
      if(!allowed.has(database)||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth)||!['billhistory','billhistory_bm'].includes(table)||!/^[A-Za-z0-9_-]{1,10}$/.test(area)||!validDate.test(dateFrom)||!validDate.test(dateTo)||dateFrom>dateTo)return json(res,400,{error:'Invalid area/book comparison filters.'});
      return json(res,200,await collectionMonitoringArea(database,billMonth,table,area,dateFrom,dateTo));
    }
    if(req.method==='GET'&&u.pathname==='/api/other-charges-report'){
      const database=u.searchParams.get('database')??'all',billMonth=u.searchParams.get('billMonth')??'';
      if(!(database==='all'||allowed.has(database))||!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth))return json(res,400,{error:'Select a valid office and bill month.'});
      try{return json(res,200,await otherChargesCollectionReport(database,billMonth))}catch(error){console.error('Other Charges collection report failed:',error);return json(res,500,{error:'Unable to load Other Charges billing and collection data.'})}
    }
    if(req.method==='GET'&&u.pathname==='/api/mfsr')return json(res,200,JSON.parse(await fs.readFile(path.join(webDir,'mfsr-data.json'),'utf8')));
    const match=u.pathname.match(/^\/api\/reports\/([a-z-]+)$/);
    if(req.method==="GET"&&match){const report=reports.find(r=>r.id===match[1]);if(!report||!builders[report.id])return json(res,404,{error:"Invalid report"});const database=report.scope==="all"?"all":u.searchParams.get("database")??databases[0]?.database,reportMonths=Math.min(36,Math.max(1,Number(u.searchParams.get('months')??3)||3)),billMonth=u.searchParams.get('billMonth')??'',connStatus=u.searchParams.get('connStatus')??'all';if(database!=="all"&&(!database||!allowed.has(database)))return json(res,400,{error:"Invalid database"});if(billMonth&&!/^(0[1-9]|1[0-2])\d{2}$/.test(billMonth))return json(res,400,{error:"Invalid bill month"});if(!['all','A','D'].includes(connStatus))return json(res,400,{error:"Invalid connection status"});return json(res,200,await getReport(database,report,u.searchParams.get("refresh")==="1",reportMonths,billMonth,connStatus));}
    if(req.method!=="GET")return json(res,405,{error:"Method not allowed"});
    if(u.pathname==='/lifeline-checker')return staticFile(res,path.join(webDir,'lifeline.html'));
    if(u.pathname==='/membership-report'||u.pathname==='/membership-report.html'||u.pathname==='/lantern'||u.pathname==='/lantern.html')return staticFile(res,path.join(webDir,'membership-report.html'));
    if(u.pathname==='/membership-report.css')return staticFile(res,path.join(webDir,'membership-report.css'));
    if(u.pathname==='/membership-report.js')return staticFile(res,path.join(webDir,'membership-report.js'));
    if(u.pathname==='/membership-account-verification'||u.pathname==='/membership-account-verification.html')return staticFile(res,path.join(webDir,'membership-verification.html'));
    if(u.pathname==='/membership-verification.css')return staticFile(res,path.join(webDir,'membership-verification.css'));
    if(u.pathname==='/billing-deposit-analysis')return staticFile(res,path.join(webDir,'billing-deposit-analysis.html'));
    if(u.pathname==='/membership-deposit-analysis.js')return staticFile(res,path.join(webDir,'membership-deposit-analysis.js'));
    if(u.pathname==='/membership-verification.js')return staticFile(res,path.join(webDir,'membership-verification.js'));
    if(u.pathname==='/lantern-global.css')return staticFile(res,path.join(webDir,'lantern-global.css'));
    if(u.pathname==='/compromise-lantern.css')return staticFile(res,path.join(webDir,'compromise-lantern.css'));
    if(u.pathname==='/search-recent.js')return staticFile(res,path.join(webDir,'search-recent.js'));
    if(u.pathname==='/mfsr'||u.pathname==='/mfsr.html')return staticFile(res,path.join(webDir,'mfsr.html'));
    if(u.pathname==='/mfsr.js')return staticFile(res,path.join(webDir,'mfsr.js'));
    if(u.pathname==='/mfsr.css')return staticFile(res,path.join(webDir,'mfsr.css'));
    if(u.pathname==='/other-charges-report'||u.pathname==='/other-charges-report.html')return staticFile(res,path.join(webDir,'other-charges.html'));
    if(u.pathname==='/other-charges.js')return staticFile(res,path.join(webDir,'other-charges.js'));
    if(u.pathname==='/other-charges.css')return staticFile(res,path.join(webDir,'other-charges.css'));
    if(u.pathname==='/membership-accounting'||u.pathname==='/membership-accounting.html')return staticFile(res,path.join(webDir,'membership-accounting.html'));
    if(u.pathname==='/membership-accounting.js')return staticFile(res,path.join(webDir,'membership-accounting.js'));
    if(u.pathname==='/membership-accounting.css')return staticFile(res,path.join(webDir,'membership-accounting.css'));
    if(u.pathname==='/status-dashboard'||u.pathname==='/status-dashboard.html')return staticFile(res,path.join(webDir,'status-dashboard.html'));
    if(u.pathname==='/status-dashboard.js')return staticFile(res,path.join(webDir,'status-dashboard.js'));
    if(u.pathname==='/status-dashboard.css')return staticFile(res,path.join(webDir,'status-dashboard.css'));
    const files={"/":"index.html","/index.html":"index.html","/bills-inquiry":"bills-inquiry.html","/bills-inquiry.html":"bills-inquiry.html","/bills-inquiry.js":"bills-inquiry.js","/bills-inquiry.css":"bills-inquiry.css","/unpaid-by-kwh":"kwh-query.html","/kwh-query":"kwh-query.html","/kwh-query.html":"kwh-query.html","/kwh-query.js":"kwh-query.js","/kwh-query.css":"kwh-query.css","/ecpay":"ecpay.html","/ecpay.html":"ecpay.html","/ecpay.js":"ecpay.js","/ecpay.css":"ecpay.css","/ecpay-query-builder":"ecpay-query-builder.html","/ecpay-query-builder.html":"ecpay-query-builder.html","/ecpay-query-builder.js":"ecpay-query-builder.js","/cnpl-accounts":"cnpl.html","/cnpl-accounts.html":"cnpl.html","/cnpl.js":"cnpl.js","/cnpl.css":"cnpl.css","/visual-report":"visual.html","/visual-report.html":"visual.html","/overall-sales":"sales.html","/sales-by-area":"sales.html","/rate-checker":"sales.html","/sales.js":"sales.js","/settings":"settings.html","/settings.js":"settings.js","/settings.css":"settings.css","/cash-flow":"cashflow.html","/cash-flow.html":"cashflow.html","/receipts":"receipts.html","/receipts.html":"receipts.html","/receipts.js":"receipts.js","/receipts.css":"receipts.css","/collection-monitoring":"monitoring.html","/collection-monitoring.html":"monitoring.html","/collection-components":"components.html","/collection-components.html":"components.html","/collector-report":"collectors.html","/collector-report.html":"collectors.html","/lifeline-collection":"lifeline-collection.html","/lifeline-collection.html":"lifeline-collection.html","/non-power-bill-collection":"non-power-bill.html","/non-power-bill-collection.html":"non-power-bill.html","/non-power-bill.js":"non-power-bill.js","/non-power-bill.css":"non-power-bill.css","/aging-report":"aging.html","/bapa-aging-report":"aging.html","/aging-report.html":"aging.html","/loss-report":"loss.html","/loss-report.html":"loss.html","/lifeline-report":"lifeline.html","/lifeline-report.html":"lifeline.html","/lifeline-paid-posting":"lifeline.html","/app.js":"app.js","/visual.js":"visual.js","/cashflow.js":"cashflow.js","/monitoring.js":"monitoring.js","/components.js":"components.js","/collectors.css":"collectors.css","/collectors.js":"collectors.js","/lifeline-collection.js":"lifeline-collection.js","/aging.js":"aging.js","/aging.css":"aging.css","/loss.js":"loss.js","/loss.css":"loss.css","/lifeline.js":"lifeline.js","/lifeline.css":"lifeline.css","/excel-export.js":"excel-export.js","/styles.css":"styles.css","/report-layout-designer.js":"report-layout-designer.js","/report-layout-designer.css":"report-layout-designer.css"};
    Object.assign(files,{"/cnpl-accounts":"cnpl-list.html","/cnpl-accounts.html":"cnpl-list.html","/cnpl-list.js":"cnpl-list.js","/cnpl-collection-monitoring":"cnpl-monitoring.html","/cnpl-monitoring.js":"cnpl-monitoring.js"});
    if(req.method==='GET'&&['/aging-report','/aging-report.html'].includes(u.pathname)&&Object.hasOwn(bapaAgingRates,u.searchParams.get('reportType'))){
      res.writeHead(302,{Location:'/bapa-aging-report?'+u.searchParams.toString()});
      return res.end();
    }
    return files[u.pathname]?staticFile(res,path.join(webDir,files[u.pathname])):json(res,404,{error:"Not found"});
  }catch(error){console.error(error);return json(res,500,{error:"Unable to load this report from the database."})}
});
const port=Number(process.env.PORT??3000),listenHost=process.env.REPORT_HOST??"127.0.0.1";server.listen(port,listenHost,async()=>{
  console.log(`Consumer reports app listening on http://${listenHost}:${port}`);
  if(auditEnabled){
    try{await ensureEcpayAuditSchema();await migrateSqliteEcpayLogs()}catch(error){console.error('ECPay MySQL audit setup failed; SQLite logging remains available:',error)}
  }
});
