'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { validateBetterAuthSchema } = require('../../lib/auth-v2/auth-schema');
const { buildMigrationPlan } = require('../../lib/legacy-baseline-classifier');

function fail(message, code = 'EVERGREEN_STARTUP_PROBE_FAILED') { throw Object.assign(new Error(message), { code }); }
function safeStat(file, fsImpl = fs) { try { return fsImpl.lstatSync(file); } catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; } }
function regularRoot(root, { required = true, mode, fsImpl = fs } = {}) {
  const resolved = path.resolve(root); const stat = safeStat(resolved, fsImpl);
  if (!stat) { if (!required) return null; fail(`Persistent root is missing: ${resolved}.`); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail(`Persistent root is unsafe: ${resolved}.`);
  if (mode !== undefined && (stat.mode & 0o777) !== mode) fail(`Persistent root has the wrong mode: ${resolved}.`);
  const real = fsImpl.realpathSync(resolved); if (real !== resolved) fail(`Persistent root resolves through an alias: ${resolved}.`);
  return resolved;
}
function parseRegistry(notesDir, fsImpl = fs) {
  const file=path.join(notesDir,'terrariums.json'),fd=fsImpl.openSync(file,fsImpl.constants.O_RDONLY|(fsImpl.constants.O_NOFOLLOW||0));let parsed;
  try { const stat=fsImpl.fstatSync(fd);if(!stat.isFile())fail('Registry is not a regular file.');parsed=JSON.parse(fsImpl.readFileSync(fd,'utf8')); } finally { fsImpl.closeSync(fd); }
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||!Array.isArray(parsed.terrariums))fail('Registry must contain a terrariums array.');
  const ids=parsed.terrariums.map(item=>item&&item.id);if(ids.some(id=>typeof id!=='string'||!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))||new Set(ids).size!==ids.length)fail('Registry terrarium identities are invalid.');return parsed;
}
function pendingOperationalState(notesDir, fsImpl = fs) {
  const pending=[];const exact=['terrariums.json.publication-journal','auth/recovery-transaction.json'];
  for(const relative of exact)if(safeStat(path.join(notesDir,relative),fsImpl))pending.push(relative);
  for(const terrarium of fsImpl.readdirSync(notesDir)){const rootStat=safeStat(path.join(notesDir,terrarium),fsImpl);if(!rootStat||!rootStat.isDirectory()||rootStat.isSymbolicLink())continue;for(const suffix of ['enclosure_baseline.json.lifecycle-journals','enclosure_baseline.json.restore-repair-journals']){const candidate=path.join(notesDir,terrarium,suffix);const stat=safeStat(candidate,fsImpl);if(stat&&stat.isDirectory()&&fsImpl.readdirSync(candidate).length)pending.push(`${terrarium}/${suffix}`);}}
  return pending.sort();
}
// SQLite readonly WAL connections may create live -wal/-shm files. Inspect only
// an isolated copy, including existing WAL state; never open operator data itself.
function openReadOnlySqliteCopy(file, DatabaseImpl = Database, fsImpl = fs) {
  const temp = fsImpl.mkdtempSync(path.join(os.tmpdir(), 'evergreen-sqlite-probe-'));
  try {
    const copy = path.join(temp, 'authority.db');
    for (const suffix of ['', '-wal', '-shm']) {
      const source = `${file}${suffix}`, stat = safeStat(source, fsImpl);
      if (!stat && suffix) continue;
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) fail('SQLite authority path is unsafe.');
      fsImpl.copyFileSync(source, `${copy}${suffix}`);
    }
    const db = new DatabaseImpl(copy, { readonly: true, fileMustExist: true });
    const close = db.close.bind(db);
    db.close = () => { try { return close(); } finally { fsImpl.rmSync(temp, { recursive: true, force: true }); } };
    return db;
  } catch (error) {
    fsImpl.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}
function inspectSqlite(file, validate, DatabaseImpl = Database, fsImpl = fs) {
  const stat=safeStat(file,fsImpl);if(!stat)return null;if(stat.isSymbolicLink()||!stat.isFile())fail('SQLite authority path is unsafe.');
  const db=openReadOnlySqliteCopy(file,DatabaseImpl,fsImpl);try{validate(db,message=>fail(message));if(db.pragma('quick_check',{simple:true})!=='ok'||db.pragma('foreign_key_check').length)fail('SQLite authority integrity check failed.');return{user_version:db.pragma('user_version',{simple:true}),page_count:db.pragma('page_count',{simple:true})};}finally{db.close();}
}
function inspectAuth(notesDir, DatabaseImpl = Database, fsImpl = fs) {
  const authDir=path.join(notesDir,'auth'),stat=safeStat(authDir,fsImpl);if(!stat)return{enabled:false};
  regularRoot(authDir,{mode:0o700,fsImpl});const dbFile=path.join(authDir,'auth.db');const dbStat=safeStat(dbFile,fsImpl);if(!dbStat)return{enabled:false};
  const info=inspectSqlite(dbFile,validateBetterAuthSchema,DatabaseImpl,fsImpl);return{enabled:true,...info};
}
function baselineSources(notesDir, registry, fsImpl = fs) {
  const sources = new Map();
  for (const item of registry.terrariums) {
    if (!item || item.role === 'reference') continue;
    const file = path.join(notesDir, item.id, 'enclosure_baseline.json');
    const fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0));
    try {
      const stat = fsImpl.fstatSync(fd); if (!stat.isFile()) fail(`Baseline ${item.id} is unsafe.`);
      const bytes = fsImpl.readFileSync(fd); let value;
      try { value = JSON.parse(bytes.toString('utf8')); } catch (_error) { fail(`Baseline ${item.id} is malformed.`); }
      const optional = name => { try { return fsImpl.readFileSync(path.join(notesDir,item.id,name)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
      sources.set(item.id, { bytes, value, markdownBytes: optional('enclosure_baseline.txt'), manifestBytes: optional('terrarium.json') });
    } finally { fsImpl.closeSync(fd); }
  }
  return sources;
}
function defaultValidateAuthority(db, reject) {
  const version = db.pragma('user_version', { simple: true });
  if (version === 10) return validateV10(db, reject);
  reject(`Unsupported sensor authority schema version: ${version} (expected V10).`);
}

function probeStartup({ notesDir, persistentRoots = [], authorityState, sensorAuthorityDb, requireMarker = true,
  markerReader, installationTimezone = 'Etc/UTC', migrationInstant,
  renderMarkdown = authority => `# ${authority.primary_resident_id || 'Habitat'}\n`, DatabaseImpl = Database, fsImpl = fs }) {
  if(!['enabled','disabled'].includes(authorityState))fail('Sensor authority state must be explicitly enabled or disabled.');
  if(!sensorAuthorityDb)fail('Sensor authority database path must be explicit even when authority is disabled.');
  const notes=regularRoot(notesDir,{fsImpl}),roots=persistentRoots.map(spec=>({name:spec.name||path.basename(spec.path),path:regularRoot(spec.path,{required:spec.required!==false,mode:spec.mode,fsImpl})}));
  const registry=parseRegistry(notes,fsImpl);
  const instant = migrationInstant || new Date(0).toISOString();
  let migration;
  try { migration = buildMigrationPlan({ registry, registryBytes: fsImpl.readFileSync(path.join(notes,'terrariums.json')), sources: baselineSources(notes, registry, fsImpl), installationTimezone, migrationInstant: instant, renderMarkdown }); }
  catch (error) { fail(`Baseline migration preflight failed: ${error.message}`); }
  const pending=pendingOperationalState(notes,fsImpl);if(pending.length)fail(`Pending startup state: ${pending.join(', ')}.`);
  const auth=inspectAuth(notes,DatabaseImpl,fsImpl);let authority=null;
  if(authorityState==='enabled'){if(!sensorAuthorityDb)fail('Enabled sensor authority requires an explicit database path.');authority=inspectSqlite(sensorAuthorityDb,defaultValidateAuthority,DatabaseImpl,fsImpl);if(!authority)fail('Enabled sensor authority database is missing.');}
  else {const disabledStat=safeStat(sensorAuthorityDb,fsImpl);if(disabledStat)fail('Disabled sensor authority must not silently ignore a populated database.');}
  let marker=null;if(requireMarker){if(typeof markerReader!=='function')fail('Marker reader is required.');marker=markerReader();if(marker.app_data_format_version!==2)fail('Format-2 startup requires a format-2 marker.');}
  return{migration_required:migration.migration_required,source_data_format:1,target_data_format:2,migration_kind:migration.migration_kind,migration_plan_sha256:migration.migration_plan_sha256,migration_preimage_sha256:migration.preimage_sha256,migration_output_sha256:migration.output_sha256,migration_files:migration.files,migration_instant:instant,app_data_format_version:marker?marker.app_data_format_version:(migration.migration_required?1:2),registry:{terrariums:registry.terrariums.length,default_terrarium:registry.default_terrarium||null},auth,authority,roots};
}
module.exports={probeStartup,openReadOnlySqliteCopy};
