'use strict';

const path = require('path');
const nodeFs = require('fs');
const {
  DLA_APPLICATION_ID,
  DLA_USER_VERSION,
  validateDlaSchema
} = require('./schema');
const {
  ERROR_CODES,
  createDlaError,
  dlaSchemaError
} = require('./errors');
const { assertRecoveryValidationLease, runRecoveryExternal } = require('../sensor-recovery-paths');

function openDla({ dbPath, fs: fsImpl = nodeFs, Database, recoveryLease = null, recoveryBinding = null }) {
  if (!Database || typeof Database !== 'function') {
    throw dlaSchemaError('Database constructor must be provided to openDla.');
  }
  if (!dbPath || typeof dbPath !== 'string') {
    throw dlaSchemaError('A valid file path must be provided to openDla.');
  }
  if (!path.isAbsolute(dbPath)) {
    throw dlaSchemaError('dbPath must be an absolute path.');
  }
  if (path.normalize(dbPath) !== dbPath) {
    throw dlaSchemaError('dbPath must be a normalized path without relative segments.');
  }

  const dir = path.dirname(dbPath);
  const dirStat = fsImpl.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw dlaSchemaError('Directory must be a real directory, not a symlink.');
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    throw dlaSchemaError('Directory must have private 0700 permissions.');
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    throw dlaSchemaError('Directory must be owned by current user.');
  }

  const fileStat = fsImpl.lstatSync(dbPath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw dlaSchemaError('Target must be a regular file, not a symlink.');
  }
  if (fileStat.nlink !== 1 && !recoveryLease) {
    throw dlaSchemaError('File must have link count 1 (no hardlinks).');
  }
  if (recoveryLease) assertRecoveryValidationLease(recoveryLease, dbPath, recoveryBinding, fsImpl);
  if ((fileStat.mode & 0o777) !== 0o600) {
    throw dlaSchemaError('File must have private 0600 permissions.');
  }
  if (typeof process.getuid === 'function' && fileStat.uid !== process.getuid()) {
    throw dlaSchemaError('File must be owned by current user.');
  }

  const real = fsImpl.realpathSync(dbPath);
  if (real !== dbPath) {
    throw dlaSchemaError('Path must be canonical without symlinks.');
  }

  const db = runRecoveryExternal(() => new Database(dbPath, { readonly: true, fileMustExist: true }));
  try {
    const postStat = fsImpl.statSync(dbPath);
    if (postStat.ino !== fileStat.ino || postStat.dev !== fileStat.dev) {
      throw dlaSchemaError('File identity changed during open.');
    }
    if (recoveryLease) assertRecoveryValidationLease(recoveryLease, dbPath, recoveryBinding, fsImpl);
    db.pragma('query_only = ON');
    db.pragma('foreign_keys = ON');

    const appId = db.pragma('application_id', { simple: true });
    if (appId !== DLA_APPLICATION_ID) {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `Invalid DLA application_id: expected ${DLA_APPLICATION_ID}, got ${appId}`
      );
    }

    const userVer = db.pragma('user_version', { simple: true });
    if (userVer !== DLA_USER_VERSION) {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `Invalid DLA user_version: expected ${DLA_USER_VERSION}, got ${userVer}`
      );
    }

    validateDlaSchema(db, { checkIntegrity: true, checkForeignKeys: true });
    return db;
  } catch (err) {
    try {
      db.close();
    } catch (_) {
      // Ignore secondary error on close
    }
    throw err;
  }
}

module.exports = { openDla };
