'use strict';

const path = require('path');
const nodeFs = require('fs');
const { assertRecoveryValidationLease, runRecoveryExternal } = require('../sensor-recovery-paths');
const {
  ERROR_CODES,
  createDlaError,
  dlaSchemaError
} = require('./errors');
const {
  normalizeSql,
  DLA_TABLE_STATEMENTS,
  DLA_TRIGGER_STATEMENTS,
  DLA_INDEX_STATEMENTS,
  EXPECTED_DLA_OBJECTS
} = require('./schema-ddl');

const DLA_APPLICATION_ID = 0x47444c41; // 'GDLA' (1195723841)
const DLA_USER_VERSION = 1;

const DLA_TABLE_NAMES = Object.freeze(Object.keys(DLA_TABLE_STATEMENTS));
const DLA_TRIGGER_NAMES = Object.freeze(Object.keys(DLA_TRIGGER_STATEMENTS));
const DLA_INDEX_NAMES = Object.freeze(Object.keys(DLA_INDEX_STATEMENTS));

function isDla(db) {
  if (!db || typeof db.pragma !== 'function') return false;
  try {
    const appId = db.pragma('application_id', { simple: true });
    const userVer = db.pragma('user_version', { simple: true });
    return appId === DLA_APPLICATION_ID && userVer === DLA_USER_VERSION;
  } catch (_err) {
    return false;
  }
}

function createDlaSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw dlaSchemaError('Database handle must be provided to createDlaSchema.');
  }

  // foreign_keys must be toggled outside a transaction: SQLite silently ignores the
  // pragma while a transaction (including an outer caller's) is open. Production
  // callers open a fresh handle and rely on this call to enable FK enforcement before
  // the atomic schema transaction below. A caller that already holds a transaction must
  // have enabled foreign_keys itself; otherwise we fail closed instead of building a
  // schema whose connection silently skips foreign-key enforcement.
  db.pragma('foreign_keys = ON');
  if (db.inTransaction && db.pragma('foreign_keys', { simple: true }) !== 1) {
    throw dlaSchemaError(
      'foreign_keys must be enabled before entering a transaction; SQLite cannot enable it inside one.'
    );
  }

  const applyDlaSchema = () => {
    for (const [name, sql] of Object.entries(DLA_TABLE_STATEMENTS)) {
      try {
        db.exec(sql);
      } catch (err) {
        throw dlaSchemaError(`Failed to create DLA table ${name}: ${err.message}`);
      }
    }

    for (const [name, sql] of Object.entries(DLA_INDEX_STATEMENTS)) {
      try {
        db.exec(sql);
      } catch (err) {
        throw dlaSchemaError(`Failed to create DLA index ${name}: ${err.message}`);
      }
    }

    for (const [name, sql] of Object.entries(DLA_TRIGGER_STATEMENTS)) {
      try {
        db.exec(sql);
      } catch (err) {
        throw dlaSchemaError(`Failed to create DLA trigger ${name}: ${err.message}`);
      }
    }

    db.pragma(`application_id = ${DLA_APPLICATION_ID}`);
    db.pragma(`user_version = ${DLA_USER_VERSION}`);
  };

  // One transaction covers every owned DDL statement plus the application_id/user_version
  // identity header, so a mid-schema failure can never leave a partially built DLA
  // database or a header identity without its objects. better-sqlite3 nests with a
  // SAVEPOINT when a caller already holds a transaction, so an outer transaction is never
  // committed here and can still roll back this schema together with its own writes.
  db.transaction(applyDlaSchema)();

  return db;
}

function checkSchemaObjects(db) {
  const actualObjects = db.prepare(
    "SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@' ORDER BY name"
  ).all();

  const actualMap = new Map();
  for (const obj of actualObjects) {
    actualMap.set(obj.name, normalizeSql(obj.sql));
  }

  for (const [expectedName, expectedSql] of EXPECTED_DLA_OBJECTS) {
    if (!actualMap.has(expectedName)) {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `DLA database missing expected object: ${expectedName}`
      );
    }
    const actualSql = actualMap.get(expectedName);
    if (actualSql !== expectedSql) {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `DLA database object ${expectedName} definition does not match code-owned SQL.`
      );
    }
  }

  for (const actualName of actualMap.keys()) {
    if (!EXPECTED_DLA_OBJECTS.has(actualName)) {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `DLA database contains unexpected object: ${actualName}`
      );
    }
  }
}

function validateDlaSchema(db, { checkIntegrity = true, checkForeignKeys = true } = {}) {
  if (!db || typeof db.pragma !== 'function') {
    throw dlaSchemaError('Database handle must be provided to validateDlaSchema.');
  }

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

  checkSchemaObjects(db);

  if (checkIntegrity) {
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (!rows.length || rows[0].integrity_check !== 'ok') {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `DLA integrity check failed: ${JSON.stringify(rows)}`
      );
    }
  }

  if (checkForeignKeys) {
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    if (violations.length > 0) {
      throw createDlaError(
        ERROR_CODES.DLA_SCHEMA_INVALID,
        `DLA foreign key check failed with ${violations.length} violations: ${JSON.stringify(violations)}`
      );
    }
  }

  return true;
}

function openDlaReadOnly(dbPath, { Database, fs = nodeFs, recoveryLease = null, recoveryBinding = null } = {}) {
  if (!Database) {
    throw dlaSchemaError('Database constructor must be provided to openDlaReadOnly.');
  }
  if (!dbPath || typeof dbPath !== 'string') {
    throw dlaSchemaError('A valid file path must be provided to openDlaReadOnly.');
  }
  if (!path.isAbsolute(dbPath)) {
    throw dlaSchemaError('dbPath must be an absolute path.');
  }
  if (path.normalize(dbPath) !== dbPath) {
    throw dlaSchemaError('dbPath must be a normalized path without relative segments.');
  }

  const dir = path.dirname(dbPath);
  const dirStat = fs.lstatSync(dir);
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw dlaSchemaError('Directory must be a real directory, not a symlink.');
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    throw dlaSchemaError('Directory must have private 0700 permissions.');
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    throw dlaSchemaError('Directory must be owned by current user.');
  }

  const fileStat = fs.lstatSync(dbPath);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw dlaSchemaError('Target must be a regular file, not a symlink.');
  }
  if (fileStat.nlink !== 1 && !recoveryLease) {
    throw dlaSchemaError('File must have link count 1 (no hardlinks).');
  }
  if (recoveryLease) assertRecoveryValidationLease(recoveryLease, dbPath, recoveryBinding, fs);
  if ((fileStat.mode & 0o777) !== 0o600) {
    throw dlaSchemaError('File must have private 0600 permissions.');
  }
  if (typeof process.getuid === 'function' && fileStat.uid !== process.getuid()) {
    throw dlaSchemaError('File must be owned by current user.');
  }

  const real = fs.realpathSync(dbPath);
  if (real !== dbPath) {
    throw dlaSchemaError('Path must be canonical without symlinks.');
  }

  const db = runRecoveryExternal(() => new Database(dbPath, { readonly: true, fileMustExist: true }));
  try {
    const postStat = fs.statSync(dbPath);
    if (postStat.ino !== fileStat.ino || postStat.dev !== fileStat.dev) {
      throw dlaSchemaError('File identity changed during open.');
    }
    if (recoveryLease) assertRecoveryValidationLease(recoveryLease, dbPath, recoveryBinding, fs);
    db.pragma('query_only = ON');
    db.pragma('foreign_keys = ON');
    validateDlaSchema(db, { checkIntegrity: true, checkForeignKeys: true });
    return db;
  } catch (err) {
    try {
      db.close();
    } catch (_closeErr) {
      // Ignore secondary error on close
    }
    throw err;
  }
}

module.exports = {
  DLA_APPLICATION_ID,
  DLA_USER_VERSION,
  DLA_TABLE_NAMES,
  DLA_TRIGGER_NAMES,
  DLA_INDEX_NAMES,
  DLA_TRIGGER_STATEMENTS,
  isDla,
  createDlaSchema,
  validateDlaSchema,
  openDlaReadOnly
};
