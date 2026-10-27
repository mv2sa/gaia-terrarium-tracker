'use strict';

const path = require('path');
const os = require('os');
const { authorityError, DB_MODE, DIR_MODE } = require('./sensor-authority-config');
const { validateV10, schemaFingerprint, expectedV10Fingerprint, ensureV10Schema } = require('./sensor-authority-schema-v10');
const { validateSnapshotParent, safeRemoveAllocatedDir } = require('./sensor-snapshot-paths');

const BUSY_TIMEOUT_MS = 5000;
const SNAPSHOT_PAGE_RATE = 0x7fffffff;
function fail(message) { throw authorityError('SENSOR_AUTHORITY_SCHEMA_INVALID', message); }
function existingFile(file, fs) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority database must already exist.');
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority database path is unsafe.');
}
function exactMode(file, mode, fs) {
  fs.chmodSync(file, mode);
  if ((fs.lstatSync(file).mode & 0o777) !== mode) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority permissions are not exact.');
}
function inspectPath(dbPath, fs) {
  if (!path.isAbsolute(dbPath)) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority database path must be absolute.');
  const directory = path.dirname(dbPath);
  const dir = fs.lstatSync(directory);
  if (dir.isSymbolicLink() || !dir.isDirectory()) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority directory is unsafe.');
  existingFile(dbPath, fs);
  for (const suffix of ['-wal', '-shm']) {
    try {
      const stat = fs.lstatSync(`${dbPath}${suffix}`);
      if (stat.isSymbolicLink() || !stat.isFile()) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority sidecar is unsafe.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
function assertExactModes(dbPath, fs) {
  if ((fs.lstatSync(path.dirname(dbPath)).mode & 0o777) !== DIR_MODE || (fs.lstatSync(dbPath).mode & 0o777) !== DB_MODE) {
    throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority permissions are not exact.');
  }
  for (const suffix of ['-wal', '-shm']) {
    try {
      if ((fs.lstatSync(`${dbPath}${suffix}`).mode & 0o777) !== DB_MODE) {
        throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority sidecar permissions are not exact.');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
function applySidecarModes(dbPath, fs) {
  for (const suffix of ['-wal', '-shm']) {
    try { exactMode(`${dbPath}${suffix}`, DB_MODE, fs); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function exact(db) {
  validateV10(db, fail);
  db.pragma('foreign_keys=ON');
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

function openSensorAuthorityStoreV10({ dbPath, Database, fs }) {
  if (!dbPath || !Database || !fs) fail('V10 store dependencies are required.');
  inspectPath(dbPath, fs);
  let db;
  try {
    db = new Database(dbPath, { fileMustExist: true });
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.pragma('foreign_keys=ON');
    exact(db);
    exactMode(path.dirname(dbPath), DIR_MODE, fs);
    exactMode(dbPath, DB_MODE, fs);
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    exact(db);
    applySidecarModes(dbPath, fs);
    return db;
  } catch (error) {
    if (db) db.close();
    throw error;
  }
}

function openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs }) {
  if (!dbPath || !Database || !fs) fail('V10 store dependencies are required.');
  inspectPath(dbPath, fs);
  assertExactModes(dbPath, fs);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-authority-v10-read-'));
  let copied;
  try {
    const copy = path.join(temp, 'authority.db');
    fs.copyFileSync(dbPath, copy);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.copyFileSync(`${dbPath}${suffix}`, `${copy}${suffix}`); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    copied = new Database(copy, { fileMustExist: true });
    exact(copied);
    copied.pragma('journal_mode=DELETE');
    const bytes = copied.serialize();
    copied.close();
    copied = null;
    const db = new Database(bytes, { readonly: true });
    exact(db);
    db.pragma('query_only=ON');
    return db;
  } catch (error) {
    if (copied) copied.close();
    throw error;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function openSensorAuthorityStoreSnapshotReadOnlyV10({ dbPath, Database, fs, backupProgress, snapshotParent, notesDir, authDir, mediaDir } = {}) {
  if (!dbPath || !Database || !fs) fail('V10 store dependencies are required.');
  inspectPath(dbPath, fs);
  assertExactModes(dbPath, fs);

  const sourceStat = fs.lstatSync(dbPath);
  if (sourceStat.nlink !== 1) {
    throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Source authority database has hardlinks.');
  }
  for (const suffix of ['-wal', '-shm']) {
    try {
      const sidecarStat = fs.lstatSync(`${dbPath}${suffix}`);
      if (sidecarStat.nlink !== 1) {
        throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority sidecar has hardlinks.');
      }
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
  }

  const liveDir = path.dirname(dbPath);
  const parent = snapshotParent !== undefined
    ? validateSnapshotParent(snapshotParent, { liveDir, notesDir, authDir, mediaDir }, fs)
    : {
        parentPath: os.tmpdir(),
        stat: fs.statSync(os.tmpdir()),
        dev: fs.statSync(os.tmpdir()).dev,
        ino: fs.statSync(os.tmpdir()).ino
      };

  const tempDir = fs.mkdtempSync(path.join(parent.parentPath, 'sensor-authority-v10-snapshot-'));
  fs.chmodSync(tempDir, DIR_MODE);

  const tempDirStat = fs.lstatSync(tempDir);
  if (tempDirStat.isSymbolicLink() || !tempDirStat.isDirectory() || tempDirStat.dev !== parent.dev) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot allocation root identity is unsafe.');
  }

  // Re-lstat parent dev+ino matches BEFORE database backup
  let currentParentStat;
  try {
    currentParentStat = fs.lstatSync(parent.parentPath);
  } catch (_) {
    safeRemoveAllocatedDir(tempDir, tempDirStat, fs);
    throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent identity changed during allocation.');
  }
  if (currentParentStat.dev !== parent.dev || currentParentStat.ino !== parent.ino) {
    safeRemoveAllocatedDir(tempDir, tempDirStat, fs);
    throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot parent identity changed during allocation.');
  }

  const copyPath = path.join(tempDir, 'authority.db');
  let sourceDb = null;
  let copiedDb = null;
  try {
    const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(copyPath, flags, DB_MODE);
    let fdStat;
    try {
      fdStat = fs.fstatSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fdStat.nlink !== 1) {
      throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Snapshot file has hardlinks.');
    }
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
      try {
        originalClose();
      } finally {
        safeRemoveAllocatedDir(tempDir, tempDirStat, fs);
      }
    };
    return copiedDb;
  } catch (error) {
    let cleanupErr = null;
    if (sourceDb) {
      try { sourceDb.close(); } catch (err) { cleanupErr = err; }
    }
    if (copiedDb) {
      try { copiedDb.close(); } catch (err) { cleanupErr = err; }
    }
    try {
      safeRemoveAllocatedDir(tempDir, tempDirStat, fs);
    } catch (err) {
      if (!cleanupErr) cleanupErr = err;
    }
    if (cleanupErr) {
      error.cleanupCause = cleanupErr;
    }
    throw error;
  }
}

function openSensorAuthorityStoreWritableV10(options) {
  return openSensorAuthorityStoreV10(options);
}

function openSensorAuthorityRequestV10({ dbPath, Database, fs }) {
  if (!dbPath || !Database || !fs) fail('V10 request opener dependencies are required.');
  inspectPath(dbPath, fs);
  assertExactModes(dbPath, fs);
  let db;
  try {
    db = new Database(dbPath, { fileMustExist: true });
    if (db.pragma('user_version', { simple: true }) !== 10) fail('Sensor authority schema is not V10.');
    if (JSON.stringify(schemaFingerprint(db)) !== JSON.stringify(expectedV10Fingerprint())) fail('Sensor authority V10 fingerprint is invalid.');
    if (db.pragma('quick_check', { simple: true }) !== 'ok' || db.pragma('foreign_key_check').length) fail('Sensor authority integrity check failed.');
    db.pragma('foreign_keys=ON');
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    /* istanbul ignore next -- the pragmas are always set immediately above, so this guard is unreachable with a real Database */
    if (db.pragma('foreign_keys', { simple: true }) !== 1 || db.pragma('busy_timeout', { simple: true }) !== BUSY_TIMEOUT_MS || db.pragma('journal_mode', { simple: true }) !== 'wal' || db.pragma('synchronous', { simple: true }) !== 2) {
      fail('Sensor authority request pragmas are invalid.');
    }
    return db;
  } catch (error) {
    if (db) db.close();
    throw error;
  }
}

function initStat(file, fs) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}
function initRefuse() {
  throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority initialization path or identity is unsafe.');
}
function initIdentity(file, expected, fs) {
  const actual = fs.lstatSync(file);
  if (actual.dev !== expected.dev || actual.ino !== expected.ino || actual.uid !== expected.uid) initRefuse();
}
function initFileSafe(stat) {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== DB_MODE) initRefuse();
}
function initAncestor(directory, fs) {
  const initial = fs.lstatSync(directory);
  let current = directory;
  while (true) {
    const stat = fs.lstatSync(current), sticky = (stat.mode & 0o1000) !== 0;
    if (stat.isSymbolicLink() || !stat.isDirectory()) initRefuse();
    if (stat.uid !== process.getuid() && stat.uid !== 0) initRefuse();
    if (!sticky && (stat.mode & 0o022) !== 0) initRefuse();
    const parent = path.dirname(current);
    if (parent === current) return initial;
    current = parent;
  }
}
function initDirectory(directory, fs, allocated) {
  if (!initStat(directory, fs)) {
    const parent = path.dirname(directory);
    const before = initDirectory(parent, fs, allocated);
    fs.mkdirSync(directory, { mode: DIR_MODE });
    allocated.push({ file: directory, stat: fs.lstatSync(directory) });
    initIdentity(parent, before, fs);
  }
  return initAncestor(directory, fs);
}
function initSidecars(dbPath, fs, fresh) {
  for (const suffix of ['-wal', '-shm']) {
    const stat = initStat(`${dbPath}${suffix}`, fs);
    if (stat) { if (fresh) initRefuse(); initFileSafe(stat); }
  }
}
function initCleanup(allocated, fs) {
  for (const { file, stat } of allocated.reverse()) {
    initIdentity(file, stat, fs);
    if (stat.isDirectory()) fs.rmdirSync(file);
    else fs.unlinkSync(file);
  }
}
function initSensorAuthorityStoreV10({ dbPath, Database, fs }) {
  if (!dbPath || !Database || !fs) fail('V10 store dependencies are required.');
  if (!path.isAbsolute(dbPath)) throw authorityError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Sensor authority database path must be absolute.');
  if (path.normalize(dbPath) !== dbPath) initRefuse();
  const directory = path.dirname(dbPath), allocated = [];
  let db;
  try {
    // Prove all existing paths before allocating anything, including missing-parent cases.
    const existing = initStat(dbPath, fs);
    if (existing) initFileSafe(existing);
    initSidecars(dbPath, fs, !existing);
    initDirectory(directory, fs, allocated);
    const parent = validateSnapshotParent(directory, {}, fs).stat;
    if (existing) {
      // Validate a private copy: even a read-only SQLite WAL open can create live sidecars.
      db = openSensorAuthorityStoreReadOnlyV10({ dbPath, Database, fs });
      db.close(); db = null;
      initIdentity(dbPath, existing, fs);
    } else {
      const fd = fs.openSync(dbPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR, DB_MODE);
      try { allocated.push({ file: dbPath, stat: fs.fstatSync(fd) }); }
      finally { fs.closeSync(fd); }
      initFileSafe(allocated.at(-1).stat);
      initIdentity(dbPath, allocated.at(-1).stat, fs);
    }
    initIdentity(directory, parent, fs);
    validateSnapshotParent(directory, {}, fs);
    initSidecars(dbPath, fs, !existing);
    db = new Database(dbPath, { fileMustExist: true });
    initIdentity(dbPath, existing || allocated.at(-1).stat, fs);
    initFileSafe(fs.lstatSync(dbPath));
    initIdentity(directory, parent, fs);
    validateSnapshotParent(directory, {}, fs);
    if (!existing) ensureV10Schema(db, fail);
    exact(db);
    db.pragma('journal_mode=WAL');
    db.pragma('synchronous=FULL');
    return db;
  } catch (error) {
    if (db) db.close();
    try { initCleanup(allocated, fs); }
    catch (cleanupError) { error.cleanupCause = cleanupError; }
    throw error;
  }
}

module.exports = {
  openSensorAuthorityStoreV10,
  openSensorAuthorityStoreReadOnlyV10,
  openSensorAuthorityStoreSnapshotReadOnlyV10,
  openSensorAuthorityStoreWritableV10,
  openSensorAuthorityRequestV10,
  initSensorAuthorityStoreV10,
  ensureV10Schema,
  inspectPath,
  exactMode,
  applySidecarModes
};
