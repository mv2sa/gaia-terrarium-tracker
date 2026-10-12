'use strict';

const path = require('path');
const os = require('os');
const { authorityError, DB_MODE, DIR_MODE } = require('./sensor-authority-config');
const { migrateV7ToV8, validateV8, schemaFingerprint, expectedV8Fingerprint } = require('./sensor-authority-schema-v8');

const BUSY_TIMEOUT_MS = 5000;
const SNAPSHOT_PAGE_RATE = 0x7fffffff;
function fail(message) { throw authorityError('SENSOR_AUTHORITY_SCHEMA_INVALID', message); }
function existingFile(file, fs) { let stat; try { stat=fs.lstatSync(file); } catch(error) { if(error.code==='ENOENT') throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority database must already exist.'); throw error; } if(stat.isSymbolicLink()||!stat.isFile()) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority database path is unsafe.'); }
function exactMode(file, mode, fs) { fs.chmodSync(file, mode); if ((fs.lstatSync(file).mode & 0o777) !== mode) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority permissions are not exact.'); }
function inspectPath(dbPath, fs) { if(!path.isAbsolute(dbPath)) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority database path must be absolute.'); const directory=path.dirname(dbPath); const dir=fs.lstatSync(directory); if(dir.isSymbolicLink()||!dir.isDirectory()) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority directory is unsafe.'); existingFile(dbPath,fs); for(const suffix of ['-wal','-shm']) { try { const stat=fs.lstatSync(`${dbPath}${suffix}`); if(stat.isSymbolicLink()||!stat.isFile()) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority sidecar is unsafe.'); } catch(error) { if(error.code!=='ENOENT') throw error; } } }
function exact(db) { validateV8(db,fail); db.pragma('foreign_keys=ON'); db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`); }
function openSensorAuthorityStoreV8({ dbPath, Database, fs, migrate=false, schemaMigrationStep=()=>{} }) {
  if(!dbPath||!Database||!fs) fail('V8 store dependencies are required.');
  inspectPath(dbPath,fs);
  let db;
  try {
    db=new Database(dbPath,{fileMustExist:true}); db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`); db.pragma('foreign_keys=ON');
    if (!migrate) exact(db); // classify before any persistent WAL/synchronous/mode mutation
    exactMode(path.dirname(dbPath),DIR_MODE,fs); exactMode(dbPath,DB_MODE,fs);
    db.pragma('journal_mode=WAL'); db.pragma('synchronous=FULL');
    if(migrate) migrateV7ToV8(db,fail,schemaMigrationStep); exact(db);
    for(const suffix of ['-wal','-shm']) { try { exactMode(`${dbPath}${suffix}`,DB_MODE,fs); } catch(error) { if(error.code!=='ENOENT') throw error; } }
    return db;
  } catch(error) { if(db) db.close(); throw error; }
}
function openSensorAuthorityStoreReadOnlyV8({ dbPath, Database, fs }) {
  inspectPath(dbPath,fs); const temp=fs.mkdtempSync(path.join(os.tmpdir(),'sensor-authority-v8-read-')); let copied;
  try { const copy=path.join(temp,'authority.db'); fs.copyFileSync(dbPath,copy); for(const suffix of ['-wal','-shm']) { try { fs.copyFileSync(`${dbPath}${suffix}`,`${copy}${suffix}`); } catch(error) { if(error.code!=='ENOENT') throw error; } } copied=new Database(copy,{fileMustExist:true}); exact(copied); copied.pragma('journal_mode=DELETE'); const bytes=copied.serialize(); copied.close(); copied=null; const db=new Database(bytes,{readonly:true}); exact(db); db.pragma('query_only=ON'); return db; } catch(error) { if(copied) copied.close(); throw error; } finally { fs.rmSync(temp,{recursive:true,force:true}); }
}
async function openSensorAuthorityStoreSnapshotReadOnlyV8({ dbPath, Database, fs, backupProgress }) {
  if (!dbPath || !Database || !fs) fail('V8 store dependencies are required.');
  inspectPath(dbPath, fs);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-authority-v8-snapshot-'));
  fs.chmodSync(tempDir, DIR_MODE);
  const copyPath = path.join(tempDir, 'authority.db');
  let sourceDb = null;
  let copiedDb = null;
  try {
    const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(copyPath, flags, DB_MODE);
    fs.closeSync(fd);
    fs.chmodSync(copyPath, DB_MODE);

    sourceDb = new Database(dbPath, { readonly: true, fileMustExist: true });
    await sourceDb.backup(copyPath, { progress: backupProgress || (() => SNAPSHOT_PAGE_RATE) });
    sourceDb.close();
    sourceDb = null;

    copiedDb = new Database(copyPath, { fileMustExist: true });
    exact(copiedDb);
    copiedDb.pragma('query_only=ON');

    const originalClose = copiedDb.close.bind(copiedDb);
    let closed = false;
    copiedDb.close = () => {
      if (closed) return;
      closed = true;
      try { originalClose(); } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
    };
    return copiedDb;
  } catch (error) {
    if (sourceDb) { try { sourceDb.close(); } catch { /* ignore */ } }
    if (copiedDb) { try { copiedDb.close(); } catch { /* ignore */ } }
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}
function openSensorAuthorityStoreWritableV8(options) { return openSensorAuthorityStoreV8({...options,migrate:false}); }
function migrateSensorAuthorityStoreV7ToV8(options) { return openSensorAuthorityStoreV8({...options,migrate:true}); }
function openSensorAuthorityRequestV8({ dbPath, Database, fs }) {
  if (!dbPath || !Database || !fs) fail('V8 request opener dependencies are required.');
  inspectPath(dbPath, fs);
  if ((fs.lstatSync(path.dirname(dbPath)).mode & 0o777) !== DIR_MODE || (fs.lstatSync(dbPath).mode & 0o777) !== DB_MODE) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority permissions are not exact.');
  for(const suffix of ['-wal','-shm']){try{if((fs.lstatSync(`${dbPath}${suffix}`).mode&0o777)!==DB_MODE)throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE','Sensor authority sidecar permissions are not exact.');}catch(error){if(error.code!=='ENOENT')throw error;}}
  let db;
  try {
    db = new Database(dbPath, { fileMustExist: true });
    if (db.pragma('user_version', { simple: true }) !== 8) fail('Sensor authority schema is not V8.');
    if (JSON.stringify(schemaFingerprint(db)) !== JSON.stringify(expectedV8Fingerprint())) fail('Sensor authority V8 fingerprint is invalid.');
    if (db.pragma('quick_check', { simple: true }) !== 'ok' || db.pragma('foreign_key_check').length) fail('Sensor authority integrity check failed.');
    db.pragma('foreign_keys=ON'); db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`); db.pragma('journal_mode=WAL'); db.pragma('synchronous=FULL');
    if (db.pragma('foreign_keys', { simple: true }) !== 1 || db.pragma('busy_timeout', { simple: true }) !== BUSY_TIMEOUT_MS || db.pragma('journal_mode', { simple: true }) !== 'wal' || db.pragma('synchronous', { simple: true }) !== 2) fail('Sensor authority request pragmas are invalid.');
    return db;
  } catch (error) { if (db) db.close(); throw error; }
}
module.exports={openSensorAuthorityStoreV8,openSensorAuthorityStoreReadOnlyV8,openSensorAuthorityStoreSnapshotReadOnlyV8,openSensorAuthorityStoreWritableV8,migrateSensorAuthorityStoreV7ToV8,openSensorAuthorityRequestV8};
