'use strict';

const { DIR_MODE, DB_MODE, authorityError, assertAuthorityDirSafe } = require('./sensor-authority-config');
const { classifySchemaState, ensureCurrentSchema, validateSchema: validatePinnedSchema, V7_SCHEMA, V6_SCHEMA } = require('./sensor-authority-schema');

const BUSY_TIMEOUT_MS = 5000;

function stat(path, fs) {
  try { return fs.lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function reject(code, message, cause) { throw authorityError(code, message, cause); }
function assertKind(file, expected, fs, code) {
  const value = stat(file, fs);
  if (value && (value.isSymbolicLink() || !value[expected]())) reject(code, 'Sensor authority path has an unsafe type.');
  return value;
}
function enforceMode(file, mode, fs, code) {
  try { fs.chmodSync(file, mode); } catch (error) { reject(code, 'Sensor authority permission update failed.', error); }
  if ((fs.lstatSync(file).mode & 0o777) !== mode) reject(code, 'Sensor authority permissions are not exact.');
}
function validateSchema(db) {
  validatePinnedSchema(db, V7_SCHEMA, message => reject('SENSOR_AUTHORITY_SCHEMA_INVALID', message));
}
function assertHealthy(db) {
  if (db.pragma('integrity_check').some(row => row.integrity_check !== 'ok') || db.pragma('foreign_key_check').length) reject('SENSOR_AUTHORITY_SCHEMA_INVALID', 'Sensor authority integrity check failed.');
}

function openSensorAuthorityStore({ config, fs, Database, notesDir, schemaMigrationStep }) {
  if (!config.enabled) return null;
  assertAuthorityDirSafe({ authorityDir: config.authorityDir, notesDir, fs });
  const existing = assertKind(config.authorityDir, 'isDirectory', fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
  if (!existing) fs.mkdirSync(config.authorityDir, { recursive: true, mode: DIR_MODE });
  enforceMode(config.authorityDir, DIR_MODE, fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
  assertAuthorityDirSafe({ authorityDir: config.authorityDir, notesDir, fs });
  assertKind(config.dbPath, 'isFile', fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
  let db;
  try { db = new Database(config.dbPath); } catch (error) { reject('SENSOR_AUTHORITY_OPEN_FAILED', 'Sensor authority database open failed.', error); }
  try {
    db.pragma('foreign_keys = ON');
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    // Classify the exact schema and version before any persistent database pragma. A drifted or
    // future DB must be rejected without silently changing its journal mode on the way out.
    const schemaState = classifySchemaState(db, message => reject('SENSOR_AUTHORITY_SCHEMA_INVALID', message));
    db.pragma('journal_mode = WAL');
    // ACKs allow a node to discard its outbox rows, so authority commits must survive power loss.
    // FULL costs write throughput by syncing each WAL commit; animal-care data integrity wins here.
    db.pragma('synchronous = FULL');
    assertKind(config.dbPath, 'isFile', fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
    enforceMode(config.dbPath, DB_MODE, fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
    for (const sidecar of [`${config.dbPath}-wal`, `${config.dbPath}-shm`]) { const item = stat(sidecar, fs); if (item) { if (item.isSymbolicLink() || !item.isFile()) reject('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority sidecar is unsafe.'); enforceMode(sidecar, DB_MODE, fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE'); } }
    ensureCurrentSchema(db, message => reject('SENSOR_AUTHORITY_SCHEMA_INVALID', message), schemaMigrationStep, schemaState);
  } catch (error) { db.close(); throw error; }
  return db;
}

// Migration inspection must never accidentally create or upgrade the authority database.  This
// deliberately has a smaller contract than the normal runtime opener: the file must already be a
// regular database and the driver is opened read-only before the exact v6 check.
function assertExactSchema(db, schema, version) {
  try {
    classifySchemaState(db, message => reject('SENSOR_AUTHORITY_SCHEMA_INVALID', message));
    validatePinnedSchema(db, schema, message => reject('SENSOR_AUTHORITY_SCHEMA_INVALID', message)); assertHealthy(db);
  } catch (error) {
    if (error.code && String(error.code).startsWith('SENSOR_')) throw error;
    reject('SENSOR_AUTHORITY_SCHEMA_INVALID', `Sensor authority database is not a valid v${version} store.`, error);
  }
}
const assertExactV6 = db => assertExactSchema(db, V6_SCHEMA, 6);
const assertExactV7 = db => assertExactSchema(db, V7_SCHEMA, 7);
function inspectAuthorityPath(dbPath, fs) {
  const directory = require('path').dirname(dbPath);
  if (!require('path').isAbsolute(dbPath)) reject('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority database path must be absolute.');
  const dir = assertKind(directory, 'isDirectory', fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
  const file = assertKind(dbPath, 'isFile', fs, 'SENSOR_AUTHORITY_STORAGE_INSECURE');
  if (!dir || !file) reject('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority database must already exist.');
  for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
    const item = stat(sidecar, fs);
    if (item && (item.isSymbolicLink() || !item.isFile())) reject('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority sidecar is unsafe.');
  }
}
function openSensorAuthorityStoreReadOnlyV6({ dbPath, fs, Database }) {
  inspectAuthorityPath(dbPath, fs);
  const path = require('path'); const os = require('os');
  let temporary;
  let copied;
  try {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-authority-read-'));
    const copy = path.join(temporary, 'authority.db'); fs.copyFileSync(dbPath, copy);
    for (const suffix of ['-wal', '-shm']) if (stat(`${dbPath}${suffix}`, fs)) fs.copyFileSync(`${dbPath}${suffix}`, `${copy}${suffix}`);
    copied = new Database(copy, { fileMustExist: true }); assertExactV6(copied); copied.pragma('journal_mode = DELETE');
    const bytes = copied.serialize(); copied.close(); copied = undefined;
    const db = new Database(bytes, { readonly: true }); assertExactV6(db); return db;
  } catch (error) {
    if (copied) copied.close();
    if (error.code && String(error.code).startsWith('SENSOR_')) throw error;
    reject('SENSOR_AUTHORITY_OPEN_FAILED', 'Sensor authority read-only database read failed.', error);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
function openSensorAuthorityStoreWritableV6({ dbPath, fs, Database }) {
  inspectAuthorityPath(dbPath, fs);
  let db;
  try { db = new Database(dbPath, { fileMustExist: true }); }
  catch (error) { reject('SENSOR_AUTHORITY_OPEN_FAILED', 'Sensor authority database open failed.', error); }
  try { db.pragma('foreign_keys = ON'); db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`); assertExactV6(db); return db; }
  catch (error) { db.close(); throw error; }
}

function openSensorAuthorityStoreReadOnlyV7(options) {
  return openExactReadOnly(options, assertExactV7);
}
function openExactReadOnly({ dbPath, fs, Database }, assertExact) {
  inspectAuthorityPath(dbPath, fs);
  const path = require('path'); const os = require('os'); let temporary; let copied;
  try {
    temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-authority-read-'));
    const copy = path.join(temporary, 'authority.db'); fs.copyFileSync(dbPath, copy);
    for (const suffix of ['-wal', '-shm']) if (stat(`${dbPath}${suffix}`, fs)) fs.copyFileSync(`${dbPath}${suffix}`, `${copy}${suffix}`);
    copied = new Database(copy, { fileMustExist: true }); assertExact(copied); copied.pragma('journal_mode = DELETE');
    const bytes = copied.serialize(); copied.close(); copied = undefined;
    const db = new Database(bytes, { readonly: true }); assertExact(db); return db;
  } catch (error) {
    if (copied) copied.close();
    if (error.code && String(error.code).startsWith('SENSOR_')) throw error;
    reject('SENSOR_AUTHORITY_OPEN_FAILED', 'Sensor authority read-only database read failed.', error);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}
function openSensorAuthorityStoreWritableV7({ dbPath, fs, Database }) {
  inspectAuthorityPath(dbPath, fs); let db;
  try { db = new Database(dbPath, { fileMustExist: true }); }
  catch (error) { reject('SENSOR_AUTHORITY_OPEN_FAILED', 'Sensor authority database open failed.', error); }
  try { db.pragma('foreign_keys = ON'); db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`); assertExactV7(db); return db; }
  catch (error) { db.close(); throw error; }
}

module.exports = { openSensorAuthorityStore, openSensorAuthorityStoreReadOnlyV6, openSensorAuthorityStoreReadOnlyV7, openSensorAuthorityStoreWritableV6, openSensorAuthorityStoreWritableV7, validateSchema };
