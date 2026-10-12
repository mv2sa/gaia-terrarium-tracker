'use strict';

const path = require('path');
const nodeFs = require('fs');
const {
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  validateRecoveryRuntimeSchema
} = require('./schema');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');

function inspectOpenPath(dbPath, fsImpl, skipPermissionChecks) {
  if (dbPath === ':memory:') return;

  if (!path.isAbsolute(dbPath)) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'dbPath must be an absolute path.', 400);
  }
  if (path.normalize(dbPath) !== dbPath) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'dbPath must be a normalized path without relative segments.', 400);
  }

  if (skipPermissionChecks) return;

  const dir = path.dirname(dbPath);
  let dirStat;
  try {
    dirStat = fsImpl.lstatSync(dir);
  } catch (err) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, `Directory inaccessible: ${err.message}`, 500);
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Directory must be a real directory, not a symlink.', 500);
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Directory must have private 0700 permissions.', 500);
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Directory must be owned by current user.', 500);
  }

  let fileStat;
  try {
    fileStat = fsImpl.lstatSync(dbPath);
  } catch (err) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, `Target file inaccessible: ${err.message}`, 500);
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Target must be a regular file, not a symlink.', 500);
  }
  if (fileStat.nlink !== 1) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'File must have link count 1 (no hardlinks).', 500);
  }
  if ((fileStat.mode & 0o777) !== 0o600) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'File must have private 0600 permissions.', 500);
  }
  if (typeof process.getuid === 'function' && fileStat.uid !== process.getuid()) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'File must be owned by current user.', 500);
  }

  const real = fsImpl.realpathSync(dbPath);
  if (real !== dbPath) {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Path must be canonical without symlinks.', 500);
  }
}

function openSensorRecoveryRuntime({
  dbPath,
  Database,
  fs: fsImpl = nodeFs,
  readonly = false,
  skipPermissionChecks = false
}) {
  if (!Database || typeof Database !== 'function') {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'Database constructor must be provided to openSensorRecoveryRuntime.', 500);
  }
  if (!dbPath || typeof dbPath !== 'string') {
    throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'A valid file path must be provided to openSensorRecoveryRuntime.', 400);
  }

  inspectOpenPath(dbPath, fsImpl, skipPermissionChecks);

  const db = new Database(dbPath, {
    readonly: Boolean(readonly),
    fileMustExist: dbPath !== ':memory:'
  });

  try {
    if (dbPath !== ':memory:' && !skipPermissionChecks) {
      const postStat = fsImpl.statSync(dbPath);
      const preStat = fsImpl.lstatSync(dbPath);
      if (postStat.ino !== preStat.ino || postStat.dev !== preStat.dev) {
        throw createR1Error(ERROR_CODES.R1_OPEN_FAILED, 'File identity changed during open.', 500);
      }
    }

    if (readonly) {
      db.pragma('query_only = ON');
    }
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    const appId = db.pragma('application_id', { simple: true });
    if (appId !== RECOVERY_R1_APPLICATION_ID) {
      throw createR1Error(
        ERROR_CODES.R1_SCHEMA_INVALID,
        `Invalid Recovery Runtime application_id: expected ${RECOVERY_R1_APPLICATION_ID}, got ${appId}`,
        400
      );
    }

    const userVer = db.pragma('user_version', { simple: true });
    if (userVer !== RECOVERY_R1_USER_VERSION) {
      throw createR1Error(
        ERROR_CODES.R1_SCHEMA_INVALID,
        `Invalid Recovery Runtime user_version: expected ${RECOVERY_R1_USER_VERSION}, got ${userVer}`,
        400
      );
    }

    validateRecoveryRuntimeSchema(db, { checkIntegrity: true, checkForeignKeys: true });

    return db;
  } catch (err) {
    try {
      db.close();
    } catch (_closeErr) {
      // ignore secondary error on close
    }
    throw err;
  }
}

function openSensorRecoveryRuntimeReadOnly(options) {
  return openSensorRecoveryRuntime({ ...options, readonly: true });
}

module.exports = {
  openSensorRecoveryRuntime,
  openSensorRecoveryRuntimeReadOnly
};
