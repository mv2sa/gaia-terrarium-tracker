'use strict';

const crypto = require('crypto');
const fsDefault = require('fs');
const path = require('path');
const {
  validateSnapshotParent
} = require('../../lib/sensor-snapshot-paths');
const {
  openSensorAuthorityStoreSnapshotReadOnlyV10
} = require('../../lib/sensor-authority-store-v10');
const {
  schemaFingerprint,
  validateV10
} = require('../../lib/sensor-authority-schema-v10');

const DB_MODE = 0o600;
const DIR_MODE = 0o700;
const UNRESOLVED_PHASES = Object.freeze(['requested', 'published', 'acknowledged', 'switched', 'blocked']);

function captureError(code) {
  return Object.assign(new Error(code), { code });
}

function sanitizeFailure(error) {
  if (error && typeof error.code === 'string' && error.code.startsWith('CAPTURE_')) return error;
  return captureError('CAPTURE_FAILED');
}

function runPreflight(operation) {
  try {
    return operation();
  } catch (error) {
    throw sanitizeFailure(error);
  }
}

function checkInputs(options) {
  if (!options || typeof options !== 'object') throw captureError('CAPTURE_INPUT_INVALID');
  const { sourcePath, scratchParent, Database } = options;
  if (typeof sourcePath !== 'string' || typeof scratchParent !== 'string') throw captureError('CAPTURE_PATH_INVALID');
  if (typeof Database !== 'function') throw captureError('CAPTURE_DEPENDENCY_INVALID');
  assertCanonicalAbsolutePath(sourcePath, 'CAPTURE_SOURCE_PATH_INVALID');
  assertCanonicalAbsolutePath(scratchParent, 'CAPTURE_SCRATCH_PATH_INVALID');
  if (typeof options.step !== 'undefined' && typeof options.step !== 'function') throw captureError('CAPTURE_STEP_INVALID');
}

function assertCanonicalAbsolutePath(value, code) {
  if (!path.isAbsolute(value)) throw captureError(code);
  if (path.normalize(value) !== value) throw captureError(code);
}

function isOwned(stat) {
  return stat.uid === process.getuid();
}

function inspectDirectory(directory, fsImpl) {
  const stat = fsImpl.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw captureError('CAPTURE_DIRECTORY_UNSAFE');
  if ((stat.mode & 0o777) !== DIR_MODE || !isOwned(stat)) throw captureError('CAPTURE_DIRECTORY_PERMISSIONS');
  if (fsImpl.realpathSync(directory) !== directory) throw captureError('CAPTURE_DIRECTORY_NONCANONICAL');
  return stat;
}

function inspectRegularFile(filePath, expectedMode, fsImpl) {
  const stat = fsImpl.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) throw captureError('CAPTURE_FILE_UNSAFE');
  if (stat.nlink !== 1 || !isOwned(stat)) throw captureError('CAPTURE_FILE_ALIAS');
  if ((stat.mode & 0o777) !== expectedMode) throw captureError('CAPTURE_FILE_PERMISSIONS');
  return stat;
}

function inspectOptionalSidecar(filePath, fsImpl) {
  try {
    return inspectRegularFile(filePath, DB_MODE, fsImpl);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

function inspectSource(sourcePath, fsImpl) {
  const sourceDir = path.dirname(sourcePath);
  const sourceInfoStat = inspectDirectory(sourceDir, fsImpl);
  const sourceStat = inspectRegularFile(sourcePath, DB_MODE, fsImpl);
  const walStat = inspectOptionalSidecar(`${sourcePath}-wal`, fsImpl);
  const shmStat = inspectOptionalSidecar(`${sourcePath}-shm`, fsImpl);
  return { sourceDir, sourceInfoStat, sourceStat, walStat, shmStat };
}

function callStep(step, name) {
  try {
    step(name);
  } catch (error) {
    throw captureError('CAPTURE_STEP_FAILED');
  }
}

function countRows(db, table) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

function collectCounts(db) {
  return Object.freeze({
    physicalEvents: countRows(db, 'sensor_events'),
    configRevisions: countRows(db, 'sensor_config_revisions'),
    calibrationRevisions: countRows(db, 'sensor_calibration_revisions'),
    premapExclusions: countRows(db, 'sensor_migration_premap_exclusions'),
    coordinators: countRows(db, 'sensor_writer_coordinator')
  });
}

function assertStableSnapshot(db) {
  const counts = collectCounts(db);
  if (counts.coordinators !== 0) throw captureError('CAPTURE_COORDINATOR_PRESENT');
  const unresolved = db.prepare(
    `SELECT COUNT(*) AS count FROM sensor_assignment_operations WHERE phase IN (${UNRESOLVED_PHASES.map(() => '?').join(',')})`
  ).get(...UNRESOLVED_PHASES).count;
  if (unresolved !== 0) throw captureError('CAPTURE_UNRESOLVED_ASSIGNMENT');
  const stagedGenerations = db.prepare(
    "SELECT COUNT(*) AS count FROM sensor_generations WHERE state='staged' AND purpose='capture'"
  ).get().count;
  if (stagedGenerations !== 0) throw captureError('CAPTURE_STAGED_GENERATION');
  const stagedSeries = db.prepare(
    "SELECT COUNT(*) AS count FROM sensor_logical_series WHERE status='staged'"
  ).get().count;
  if (stagedSeries !== 0) throw captureError('CAPTURE_STAGED_SERIES');
  return counts;
}

function allocateDirectory(scratchParent, fsImpl) {
  const directoryPath = fsImpl.mkdtempSync(path.join(scratchParent, 'private-copy-'));
  const original = fsImpl.lstatSync(directoryPath);
  try {
    fsImpl.chmodSync(directoryPath, DIR_MODE);
    const stat = inspectDirectory(directoryPath, fsImpl);
    if (stat.dev !== fsImpl.statSync(scratchParent).dev) throw captureError('CAPTURE_DIRECTORY_DEVICE');
    return { directoryPath, stat };
  } catch (error) {
    const current = fsImpl.lstatSync(directoryPath);
    if (!current.isSymbolicLink() && current.isDirectory() && current.dev === original.dev &&
        current.ino === original.ino && fsImpl.readdirSync(directoryPath).length === 0) {
      fsImpl.rmdirSync(directoryPath);
    }
    throw sanitizeFailure(error);
  }
}

function assertSourceIdentity(before, after) {
  if (before.sourceStat.dev !== after.sourceStat.dev || before.sourceStat.ino !== after.sourceStat.ino) {
    throw captureError('CAPTURE_SOURCE_IDENTITY_CHANGED');
  }
  if (before.sourceInfoStat.dev !== after.sourceInfoStat.dev || before.sourceInfoStat.ino !== after.sourceInfoStat.ino) {
    throw captureError('CAPTURE_SOURCE_IDENTITY_CHANGED');
  }
}

function allocateDatabase(directoryPath, fsImpl) {
  const databasePath = path.join(directoryPath, 'authority.sqlite');
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_RDWR |
    fsImpl.constants.O_NOFOLLOW;
  const descriptor = fsImpl.openSync(databasePath, flags, DB_MODE);
  try {
    fsImpl.fsyncSync(descriptor);
  } finally {
    fsImpl.closeSync(descriptor);
  }
  inspectRegularFile(databasePath, DB_MODE, fsImpl);
  return databasePath;
}

function syncFileAndDirectory(databasePath, directoryPath, fsImpl) {
  const fileDescriptor = fsImpl.openSync(databasePath, fsImpl.constants.O_RDONLY);
  try {
    fsImpl.fsyncSync(fileDescriptor);
  } finally {
    fsImpl.closeSync(fileDescriptor);
  }
  const directoryDescriptor = fsImpl.openSync(directoryPath, fsImpl.constants.O_RDONLY);
  try {
    fsImpl.fsyncSync(directoryDescriptor);
  } finally {
    fsImpl.closeSync(directoryDescriptor);
  }
}

function removeIncompleteDirectory(directoryPath, expectedStat, fsImpl) {
  let current;
  try {
    current = fsImpl.lstatSync(directoryPath);
  } catch (error) {
    if (isMissing(error)) return;
    throw captureError('CAPTURE_CLEANUP_FAILED');
  }
  assertAllocationIdentity(current, expectedStat);
  for (const name of ['authority.sqlite', 'authority.sqlite-journal', 'authority.sqlite-wal', 'authority.sqlite-shm']) {
    const filePath = path.join(directoryPath, name);
    try {
      inspectRegularFile(filePath, DB_MODE, fsImpl);
      fsImpl.unlinkSync(filePath);
    } catch (error) {
      if (!isMissing(error)) throw captureError('CAPTURE_CLEANUP_FAILED');
    }
  }
  if (fsImpl.readdirSync(directoryPath).length !== 0) throw captureError('CAPTURE_CLEANUP_NOT_EMPTY');
  fsImpl.rmdirSync(directoryPath);
}

function isMissing(error) {
  return Boolean(error && error.code === 'ENOENT');
}

function assertAllocationIdentity(current, expected) {
  if (current.isSymbolicLink() || !current.isDirectory()) throw captureError('CAPTURE_CLEANUP_IDENTITY');
  if (current.dev !== expected.dev || current.ino !== expected.ino || current.uid !== expected.uid) {
    throw captureError('CAPTURE_CLEANUP_IDENTITY');
  }
}

function hashFile(filePath, fsImpl) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsImpl.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.once('error', () => reject(captureError('CAPTURE_HASH_FAILED')));
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

function protectedRootOptions(protectedRoots) {
  return {
    authorityDir: protectedRoots.authorityDir,
    notesDir: protectedRoots.notesDir,
    authDir: protectedRoots.authDir,
    mediaDir: protectedRoots.mediaDir
  };
}

function closeHandles(targetDb, snapshot) {
  let failure = null;
  for (const [handle, code] of [[targetDb, 'CAPTURE_CLOSE_FAILED'], [snapshot, 'CAPTURE_SNAPSHOT_CLOSE_FAILED']]) {
    if (!handle) continue;
    try {
      handle.close();
    } catch (_) {
      failure = captureError(code);
    }
  }
  if (failure) throw failure;
}

function verifyTargetCopy(targetDb, sourceCounts) {
  validateV10(targetDb);
  if (targetDb.pragma('quick_check', { simple: true }) !== 'ok') throw captureError('CAPTURE_INTEGRITY_FAILED');
  if (targetDb.pragma('foreign_key_check').length !== 0) throw captureError('CAPTURE_FOREIGN_KEYS_FAILED');
  targetDb.pragma('journal_mode=DELETE');
  const targetCounts = assertStableSnapshot(targetDb);
  if (JSON.stringify(sourceCounts) !== JSON.stringify(targetCounts)) throw captureError('CAPTURE_COUNT_PARITY_FAILED');
}

function verifyAllocationIdentity(allocation, fsImpl) {
  const stat = inspectDirectory(allocation.directoryPath, fsImpl);
  if (stat.dev !== allocation.stat.dev || stat.ino !== allocation.stat.ino) {
    throw captureError('CAPTURE_DIRECTORY_IDENTITY_CHANGED');
  }
}

async function createRetainedCopy(snapshot, sourceCounts, options, state) {
  const { scratchParent, Database, fs: fsImpl, step } = options;
  state.allocation = allocateDirectory(scratchParent, fsImpl);
  const databasePath = allocateDatabase(state.allocation.directoryPath, fsImpl);
  callStep(step, 'target-allocated');
  await snapshot.backup(databasePath);
  callStep(step, 'backup-complete');

  let targetDb = new Database(databasePath, { fileMustExist: true });
  try {
    verifyTargetCopy(targetDb, sourceCounts);
    targetDb.pragma('query_only=ON');
    targetDb.close();
    targetDb = null;
  } finally {
    closeHandles(targetDb, null);
  }

  inspectRegularFile(databasePath, DB_MODE, fsImpl);
  syncFileAndDirectory(databasePath, state.allocation.directoryPath, fsImpl);
  const sha256 = await hashFile(databasePath, fsImpl);
  callStep(step, 'copy-verified');
  verifyAllocationIdentity(state.allocation, fsImpl);
  const result = Object.freeze({
    databasePath,
    sha256,
    schemaFingerprint: crypto.createHash('sha256')
      .update(JSON.stringify(schemaFingerprint(snapshot))).digest('hex'),
    counts: sourceCounts,
    mode: DB_MODE,
    directoryMode: DIR_MODE
  });
  state.completed = true;
  callStep(step, 'copy-retained');
  return result;
}

async function captureFromSnapshot(snapshot, sourceInfo, options, state) {
  const { sourcePath, fs: fsImpl, step } = options;
  callStep(step, 'backup-snapshot-opened');
  assertSourceIdentity(sourceInfo, inspectSource(sourcePath, fsImpl));
  const sourceCounts = assertStableSnapshot(snapshot);
  callStep(step, 'zero-coordinator-verified');
  return createRetainedCopy(snapshot, sourceCounts, options, state);
}

async function openAndCaptureSnapshot(sourceInfo, options, state) {
  const { sourcePath, scratchParent, Database, fs: fsImpl, protectedRoots } = options;
  const roots = { ...protectedRootOptions(protectedRoots), authorityDir: sourceInfo.sourceDir };
  const snapshot = await openSensorAuthorityStoreSnapshotReadOnlyV10({
    dbPath: sourcePath,
    Database,
    fs: fsImpl,
    snapshotParent: scratchParent,
    notesDir: roots.notesDir,
    authDir: roots.authDir,
    mediaDir: roots.mediaDir
  });
  try {
    return await captureFromSnapshot(snapshot, sourceInfo, options, state);
  } finally {
    closeHandles(null, snapshot);
  }
}

function cleanupFailedCapture(state, fsImpl) {
  if (state.allocation && !state.completed) {
    removeIncompleteDirectory(state.allocation.directoryPath, state.allocation.stat, fsImpl);
  }
}

async function capturePrivateCopy(options = {}) {
  checkInputs(options);
  const { sourcePath, scratchParent, fs: fsImpl = fsDefault, step = () => {} } = options;
  const sourceInfo = runPreflight(() => inspectSource(sourcePath, fsImpl));
  const roots = { ...protectedRootOptions(options.protectedRoots || {}), authorityDir: sourceInfo.sourceDir };
  runPreflight(() => validateSnapshotParent(scratchParent, roots, fsImpl));
  callStep(step, 'source-validated');

  const state = { allocation: null, completed: false };
  try {
    return await openAndCaptureSnapshot(sourceInfo, {
      ...options,
      fs: fsImpl,
      step,
      protectedRoots: options.protectedRoots || {}
    }, state);
  } catch (error) {
    const failure = sanitizeFailure(error);
    cleanupFailedCapture(state, fsImpl);
    throw failure;
  }
}

module.exports = { capturePrivateCopy, assertStableSnapshot };
