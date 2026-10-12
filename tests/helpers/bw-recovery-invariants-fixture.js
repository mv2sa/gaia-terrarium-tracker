'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const {
  makeSafeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  captureFilesystemSnapshot,
  createRecoveryPostC1FaultFixture,
  createRecoveryPostC2Fixture,
  runChildProcessCrash
} = require('./bw-recovery-security-fixture');

const {
  serializeDocument,
  RESERVATIONS_FORMAT,
  RESERVATIONS_VERSION
} = require('../../tools/blue-whale/bw-c20-durable-admission/file-native-contracts');

/**
 * Modifies an events.json file IN-PLACE preserving inode (dev and ino).
 */
function mutateEventsInPlace(eventsPath, mutator) {
  const statBefore = fs.statSync(eventsPath, { bigint: true });
  const raw = fs.readFileSync(eventsPath, 'utf8');
  const doc = JSON.parse(raw);
  const updatedDoc = mutator(doc);
  const newRaw = JSON.stringify(updatedDoc) + '\n';

  const fd = fs.openSync(eventsPath, 'r+');
  try {
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, Buffer.from(newRaw, 'utf8'), 0, newRaw.length, 0);
  } finally {
    fs.closeSync(fd);
  }

  const statAfter = fs.statSync(eventsPath, { bigint: true });
  if (statBefore.dev !== statAfter.dev || statBefore.ino !== statAfter.ino) {
    throw new Error('mutateEventsInPlace failed to preserve file inode');
  }
  return { statBefore, statAfter };
}

/**
 * Inserts a foreign reservation into reservations sidecar using canonical native format.
 */
function insertForeignSidecarReservation(sidecarPath, foreignEvent) {
  const dir = path.dirname(sidecarPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let reservations = [];
  if (fs.existsSync(sidecarPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      if (Array.isArray(existing.reservations)) reservations = existing.reservations;
    } catch (_) {}
  }
  reservations.push(foreignEvent);

  const doc = {
    format: RESERVATIONS_FORMAT,
    version: RESERVATIONS_VERSION,
    reservations
  };
  const serialized = typeof serializeDocument === 'function'
    ? serializeDocument(doc)
    : Buffer.from(JSON.stringify(doc) + '\n', 'utf8');

  fs.writeFileSync(sidecarPath, serialized, { mode: 0o600 });
}

/**
 * Executes an out-of-band SQL mutation on the source SQLite database,
 * defining _bw_check_write to return 1 to bypass trigger guards.
 */
function mutateSourceDbOutOfBand(dbPath, mutatorSql) {
  const db = new Database(dbPath);
  try {
    db.function('_bw_check_write', { varargs: true }, () => 1);
    mutatorSql(db);
  } finally {
    db.close();
  }
}

module.exports = {
  makeSafeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  captureFilesystemSnapshot,
  createRecoveryPostC1FaultFixture,
  createRecoveryPostC2Fixture,
  runChildProcessCrash,
  mutateEventsInPlace,
  insertForeignSidecarReservation,
  mutateSourceDbOutOfBand
};
