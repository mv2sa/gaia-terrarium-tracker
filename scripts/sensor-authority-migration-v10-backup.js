'use strict';

const crypto = require('crypto');
const { DB_MODE } = require('../lib/sensor-authority-config');
const { validateV9 } = require('../lib/sensor-authority-schema-v9');

function sha256StreamFd(fsImpl, fd) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.alloc(65536);
  let bytesRead = 0;
  while ((bytesRead = fsImpl.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
    hash.update(buffer.subarray(0, bytesRead));
  }
  return hash.digest('hex');
}

function fsyncDirectory(fsImpl, directory) {
  const fd = fsImpl.openSync(directory, fsImpl.constants.O_RDONLY | fsImpl.constants.O_DIRECTORY | fsImpl.constants.O_NOFOLLOW);
  try { fsImpl.fsyncSync(fd); } finally { fsImpl.closeSync(fd); }
}

function openStagingBackupFile(fsImpl, stagingPath, createError) {
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_RDWR | fsImpl.constants.O_NOFOLLOW;
  try {
    const selfCreatedFd = fsImpl.openSync(stagingPath, flags, 0o600);
    const initialStat = fsImpl.fstatSync(selfCreatedFd);
    return { selfCreatedFd, initialStat };
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw createError('SENSOR_AUTHORITY_PARTIAL_BACKUP_EXISTS', 'Surviving partial backup file exists; requires manual operator inspection.');
    }
    throw createError('SENSOR_AUTHORITY_BACKUP_FAILED', `Failed to create staging backup file: ${err.message}`);
  }
}

function verifyStagingFileIntegrity(fsImpl, stagingPath, selfCreatedFd, initialStat, createError) {
  const afterStat = fsImpl.lstatSync(stagingPath);
  if (afterStat.isSymbolicLink() || !afterStat.isFile()) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Staging backup file is unsafe.');
  }
  if (afterStat.dev !== initialStat.dev || afterStat.ino !== initialStat.ino) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Staging backup file inode was replaced.');
  }
  if (afterStat.nlink !== 1) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Staging backup file has unsafe hard links.');
  }
  if ((afterStat.mode & 0o777) !== DB_MODE) {
    fsImpl.chmodSync(stagingPath, DB_MODE);
  }

  const syncStat = fsImpl.fstatSync(selfCreatedFd);
  if (syncStat.dev !== initialStat.dev || syncStat.ino !== initialStat.ino) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Staging backup file descriptor mismatch.');
  }
  if (syncStat.nlink !== 1) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Staging backup file descriptor has unsafe hard links.');
  }
  fsImpl.fsyncSync(selfCreatedFd);
}

function verifyBackupDatabaseIntegrity(DatabaseImpl, stagingPath, expectedPreflightSha256, { createError, computePreflightEvidence }) {
  let backupPreflight;
  const backupDb = new DatabaseImpl(stagingPath, { readonly: true, fileMustExist: true });
  try {
    if (backupDb.pragma('user_version', { simple: true }) !== 9) {
      throw createError('SENSOR_AUTHORITY_BACKUP_FAILED', 'Backup database user_version is not 9.');
    }
    if (backupDb.pragma('quick_check', { simple: true }) !== 'ok' || backupDb.pragma('foreign_key_check').length) {
      throw createError('SENSOR_AUTHORITY_BACKUP_FAILED', 'Backup database integrity check failed.');
    }
    validateV9(backupDb, msg => {
      throw createError('SENSOR_AUTHORITY_BACKUP_FAILED', `Backup schema validation failed: ${msg}`);
    });
    backupPreflight = computePreflightEvidence(backupDb);
  } finally {
    backupDb.close();
  }

  if (expectedPreflightSha256 && backupPreflight.preflight_sha256 !== expectedPreflightSha256) {
    throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', 'Backup preflight token does not match expected preflight token.');
  }
  return backupPreflight;
}

function publishBackupFile(fsImpl, pathImpl, stagingPath, backupPath, createError) {
  try {
    fsImpl.linkSync(stagingPath, backupPath);
  } catch (err) {
    if (err.code === 'EEXIST') {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Backup destination already exists; refusing to overwrite.');
    }
    throw createError('SENSOR_AUTHORITY_BACKUP_FAILED', `Failed to publish backup file: ${err.message}`);
  }

  const dir = pathImpl.dirname(backupPath);
  fsyncDirectory(fsImpl, dir);
  fsImpl.unlinkSync(stagingPath);
  fsyncDirectory(fsImpl, dir);
}

function verifyPublishedBackupFile(fsImpl, backupPath, initialStat, createError) {
  const backupFd = fsImpl.openSync(backupPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  try {
    const finalStat = fsImpl.fstatSync(backupFd);
    if (finalStat.dev !== initialStat.dev || finalStat.ino !== initialStat.ino) {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Published backup file inode was replaced.');
    }
    if (finalStat.nlink !== 1) {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Published backup file has unsafe hard links.');
    }
    return sha256StreamFd(fsImpl, backupFd);
  } finally {
    fsImpl.closeSync(backupFd);
  }
}

async function createBackup(db, backupPath, expectedPreflightSha256, {
  fs: fsImpl,
  Database: DatabaseImpl,
  path: pathImpl,
  createError,
  computePreflightEvidence
}) {
  const stagingPath = `${backupPath}.partial`;
  const { selfCreatedFd, initialStat } = openStagingBackupFile(fsImpl, stagingPath, createError);

  let cleanupStaging = true;
  try {
    await db.backup(stagingPath);
    verifyStagingFileIntegrity(fsImpl, stagingPath, selfCreatedFd, initialStat, createError);
    const backupPreflight = verifyBackupDatabaseIntegrity(DatabaseImpl, stagingPath, expectedPreflightSha256, {
      createError,
      computePreflightEvidence
    });

    publishBackupFile(fsImpl, pathImpl, stagingPath, backupPath, createError);
    cleanupStaging = false;

    const backupSha256 = verifyPublishedBackupFile(fsImpl, backupPath, initialStat, createError);

    return {
      path: backupPath,
      sha256: backupSha256,
      preflight: backupPreflight,
      verified: true
    };
  } finally {
    /* istanbul ignore next -- fallback cleanup for unlinked staging */
    if (cleanupStaging) {
      try {
        const cur = fsImpl.lstatSync(stagingPath);
        if (cur.dev === initialStat.dev && cur.ino === initialStat.ino && cur.isFile() && !cur.isSymbolicLink()) {
          fsImpl.unlinkSync(stagingPath);
        }
      } catch (_) {}
    }
    try { fsImpl.closeSync(selfCreatedFd); } catch (_) {}
  }
}

module.exports = {
  sha256StreamFd,
  fsyncDirectory,
  createBackup
};
