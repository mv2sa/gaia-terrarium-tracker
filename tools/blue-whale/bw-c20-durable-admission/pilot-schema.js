'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  SPEC,
  getCanonicalSpecDataSha256
} = require('../../../lib/sensor-authority-dla/source-spec');
const {
  expectedV10Objects,
  expectedV10Fingerprint,
  schemaFingerprint,
  validateV10
} = require('../../../lib/sensor-authority-schema-v10');
const {
  installRecorderTables,
  installAllGuards,
  checkExperimentResidue
} = require('./db-guards');
const { computeSchemaDigest } = require('./db-projection');

const RESEARCH_SCHEMA_VERSION = 11;
const RESEARCH_SCHEMA_LABEL = 'RESEARCH ONLY';
const BUSY_TIMEOUT_MS = 5000;

function objectType(sql) {
  const match = /^CREATE(?: UNIQUE)? (TABLE|INDEX|TRIGGER|VIEW)\b/i.exec(sql);
  if (!match) {
    throw new Error(`Unable to determine object type from SQL: ${sql}`);
  }
  return match[1].toLowerCase();
}

function normalizeSql(sql) {
  if (typeof sql !== 'string') return '';
  return sql.replace(/\s+/g, ' ').trim();
}

function generatePilotAdditions() {
  const additions = new Map();
  function add(name, sql) {
    additions.set(name, normalizeSql(sql));
  }

  // 3 Internal research tables
  add('_bw_meta', 'CREATE TABLE _bw_meta ( key TEXT PRIMARY KEY, value TEXT NOT NULL )');
  add('_bw_journal', 'CREATE TABLE _bw_journal ( sequence INTEGER PRIMARY KEY, transaction_id TEXT NOT NULL UNIQUE, writer_id TEXT NOT NULL, request_digest TEXT NOT NULL, parent_digest TEXT NOT NULL, digest TEXT NOT NULL, transaction_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL )');
  add('_bw_tx_touches', 'CREATE TABLE _bw_tx_touches ( id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, op TEXT NOT NULL, is_dropped INTEGER NOT NULL, old_key_json TEXT, new_key_json TEXT )');

  // Experiment table guards (3 * 3 = 9 triggers)
  const expTables = ['_bw_journal', '_bw_meta', '_bw_tx_touches'];
  for (const t of expTables) {
    add(`_bw_guard_${t}_ins`, `CREATE TRIGGER _bw_guard_${t}_ins BEFORE INSERT ON ${t} BEGIN SELECT CASE WHEN _bw_check_write('${t}', 'insert') = 0 THEN RAISE(ABORT, 'protected experiment table: unauthorized direct mutation forbidden') END; END`);
    add(`_bw_guard_${t}_upd`, `CREATE TRIGGER _bw_guard_${t}_upd BEFORE UPDATE ON ${t} BEGIN SELECT CASE WHEN _bw_check_write('${t}', 'update') = 0 THEN RAISE(ABORT, 'protected experiment table: unauthorized direct mutation forbidden') END; END`);
    add(`_bw_guard_${t}_del`, `CREATE TRIGGER _bw_guard_${t}_del BEFORE DELETE ON ${t} BEGIN SELECT CASE WHEN _bw_check_write('${t}', 'delete') = 0 THEN RAISE(ABORT, 'protected experiment table: unauthorized direct mutation forbidden') END; END`);
  }

  // Guards and touches for all 47 authority tables
  for (const tableName of Object.keys(SPEC.tables)) {
    const tableSpec = SPEC.tables[tableName];

    if (tableName.startsWith('sensor_migration_')) {
      // 7 historical migration tables (21 triggers)
      add(`_bw_guard_${tableName}_ins`, `CREATE TRIGGER _bw_guard_${tableName}_ins BEFORE INSERT ON ${tableName} BEGIN SELECT RAISE(ABORT, 'historical migration table write blocked: no active V10 writer'); END`);
      add(`_bw_guard_${tableName}_upd`, `CREATE TRIGGER _bw_guard_${tableName}_upd BEFORE UPDATE ON ${tableName} BEGIN SELECT RAISE(ABORT, 'historical migration table write blocked: no active V10 writer'); END`);
      add(`_bw_guard_${tableName}_del`, `CREATE TRIGGER _bw_guard_${tableName}_del BEFORE DELETE ON ${tableName} BEGIN SELECT RAISE(ABORT, 'historical migration table write blocked: no active V10 writer'); END`);
      continue;
    }

    if (tableSpec.action === 'drop') {
      // 6 dropped tables (18 guards + 18 touches = 36 triggers)
      add(`_bw_guard_${tableName}_ins`, `CREATE TRIGGER _bw_guard_${tableName}_ins BEFORE INSERT ON ${tableName} BEGIN SELECT CASE WHEN _bw_check_write('${tableName}', 'insert') = 0 THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection') END; END`);
      add(`_bw_guard_${tableName}_upd`, `CREATE TRIGGER _bw_guard_${tableName}_upd BEFORE UPDATE ON ${tableName} BEGIN SELECT CASE WHEN _bw_check_write('${tableName}', 'update') = 0 THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection') END; END`);
      add(`_bw_guard_${tableName}_del`, `CREATE TRIGGER _bw_guard_${tableName}_del BEFORE DELETE ON ${tableName} BEGIN SELECT CASE WHEN _bw_check_write('${tableName}', 'delete') = 0 THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection') END; END`);

      add(`_bw_touch_${tableName}_ins`, `CREATE TRIGGER _bw_touch_${tableName}_ins AFTER INSERT ON ${tableName} BEGIN INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('${tableName}', 'insert', 1, NULL, NULL); END`);
      add(`_bw_touch_${tableName}_upd`, `CREATE TRIGGER _bw_touch_${tableName}_upd AFTER UPDATE ON ${tableName} BEGIN INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('${tableName}', 'update', 1, NULL, NULL); END`);
      add(`_bw_touch_${tableName}_del`, `CREATE TRIGGER _bw_touch_${tableName}_del AFTER DELETE ON ${tableName} BEGIN INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('${tableName}', 'delete', 1, NULL, NULL); END`);
      continue;
    }

    // 34 included active tables (102 guards + 102 touches = 204 triggers)
    const pkCols = tableSpec.pk;
    const newKeyParts = pkCols.map(col => {
      const colDef = tableSpec.columns[col];
      if (colDef && colDef.source_type === 'INTEGER') {
        return `'${col}', CAST(NEW.${col} AS TEXT)`;
      }
      return `'${col}', NEW.${col}`;
    }).join(', ');

    const oldKeyParts = pkCols.map(col => {
      const colDef = tableSpec.columns[col];
      if (colDef && colDef.source_type === 'INTEGER') {
        return `'${col}', CAST(OLD.${col} AS TEXT)`;
      }
      return `'${col}', OLD.${col}`;
    }).join(', ');

    add(`_bw_guard_${tableName}_ins`, `CREATE TRIGGER _bw_guard_${tableName}_ins BEFORE INSERT ON ${tableName} BEGIN SELECT CASE WHEN _bw_check_write('${tableName}', 'insert') = 0 THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection') END; END`);
    add(`_bw_guard_${tableName}_upd`, `CREATE TRIGGER _bw_guard_${tableName}_upd BEFORE UPDATE ON ${tableName} BEGIN SELECT CASE WHEN _bw_check_write('${tableName}', 'update') = 0 THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection') END; END`);
    add(`_bw_guard_${tableName}_del`, `CREATE TRIGGER _bw_guard_${tableName}_del BEFORE DELETE ON ${tableName} BEGIN SELECT CASE WHEN _bw_check_write('${tableName}', 'delete') = 0 THEN RAISE(ABORT, 'unauthorized write: no active transaction context or unsafe connection') END; END`);

    add(`_bw_touch_${tableName}_ins`, `CREATE TRIGGER _bw_touch_${tableName}_ins AFTER INSERT ON ${tableName} BEGIN INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('${tableName}', 'insert', 0, NULL, json_object(${newKeyParts})); END`);
    add(`_bw_touch_${tableName}_upd`, `CREATE TRIGGER _bw_touch_${tableName}_upd AFTER UPDATE ON ${tableName} BEGIN INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('${tableName}', 'update', 0, json_object(${oldKeyParts}), json_object(${newKeyParts})); END`);
    add(`_bw_touch_${tableName}_del`, `CREATE TRIGGER _bw_touch_${tableName}_del AFTER DELETE ON ${tableName} BEGIN INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('${tableName}', 'delete', 0, json_object(${oldKeyParts}), NULL); END`);
  }

  return additions;
}

function expectedPilotV11Objects() {
  const map = expectedV10Objects();
  for (const [name, sql] of generatePilotAdditions()) {
    map.set(name, sql);
  }
  return map;
}

function expectedPilotV11Fingerprint() {
  return [...expectedPilotV11Objects()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, sql]) => `${objectType(sql)}:${name}:${sql}`);
}

function actualPilotSchemaFingerprint(db) {
  return db.prepare("SELECT name, sql, type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'")
    .all()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(row => `${row.type}:${row.name}:${normalizeSql(row.sql)}`);
}

function expectedPilotFingerprintDigest() {
  const fp = expectedPilotV11Fingerprint();
  return crypto.createHash('sha256').update(JSON.stringify(fp), 'utf8').digest('hex');
}

function actualPilotFingerprintDigest(db) {
  const fp = actualPilotSchemaFingerprint(db);
  return crypto.createHash('sha256').update(JSON.stringify(fp), 'utf8').digest('hex');
}

function validatePilotSchema(db, { fullHealth = true } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Valid database handle required');
  }

  const userVersion = db.pragma('user_version', { simple: true });
  if (userVersion !== RESEARCH_SCHEMA_VERSION) {
    const err = new Error(`Database schema user_version must be ${RESEARCH_SCHEMA_VERSION}, found ${userVersion}`);
    err.code = 'PILOT_SCHEMA_VERSION_MISMATCH';
    throw err;
  }

  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  const journalMode = db.pragma('journal_mode', { simple: true });
  const recursiveTriggers = db.pragma('recursive_triggers', { simple: true });

  if (foreignKeys !== 1 || journalMode !== 'wal' || recursiveTriggers !== 1) {
    const err = new Error('foreign_keys=ON, journal_mode=WAL, recursive_triggers=ON are required');
    err.code = 'UNSAFE_PRAGMA';
    throw err;
  }

  const actualDigest = actualPilotFingerprintDigest(db);
  const expectedDigest = expectedPilotFingerprintDigest();

  if (actualDigest !== expectedDigest) {
    const err = new Error('Pilot schema fingerprint mismatch: extra, missing, or altered objects detected');
    err.code = 'PILOT_SCHEMA_FINGERPRINT_MISMATCH';
    throw err;
  }

  if (fullHealth) {
    const integrity = db.pragma('quick_check', { simple: true });
    if (integrity !== 'ok') {
      const err = new Error(`SQLite quick_check failed: ${integrity}`);
      err.code = 'INTEGRITY_CHECK_FAILED';
      throw err;
    }

    const fkViolations = db.pragma('foreign_key_check');
    if (fkViolations.length > 0) {
      const err = new Error(`Foreign key check failed with ${fkViolations.length} violations`);
      err.code = 'FOREIGN_KEY_VIOLATIONS';
      throw err;
    }
  }

  return true;
}

function validateBase10BeforeInstall(db) {
  const currentVersion = db.pragma('user_version', { simple: true });
  if (currentVersion !== 10) {
    const err = new Error(`Pilot schema installation requires base schema version 10, found ${currentVersion}`);
    err.code = 'UNSUPPORTED_BASE_SCHEMA_VERSION';
    throw err;
  }

  // Exact pristine V10 fingerprint verification
  const actualV10Fp = schemaFingerprint(db);
  const expectedV10Fp = expectedV10Fingerprint();
  if (JSON.stringify(actualV10Fp) !== JSON.stringify(expectedV10Fp)) {
    const err = new Error('Pristine V10 schema fingerprint mismatch: extra, missing, or altered objects in base 10 database');
    err.code = 'PRISTINE_V10_FINGERPRINT_MISMATCH';
    throw err;
  }

  const integrity = db.pragma('quick_check', { simple: true });
  if (integrity !== 'ok') {
    const err = new Error(`Base 10 SQLite quick_check failed: ${integrity}`);
    err.code = 'INTEGRITY_CHECK_FAILED';
    throw err;
  }

  const fkViolations = db.pragma('foreign_key_check');
  if (fkViolations.length > 0) {
    const err = new Error(`Base 10 foreign key check failed with ${fkViolations.length} violations`);
    err.code = 'FOREIGN_KEY_VIOLATIONS';
    throw err;
  }

  validateV10(db);
  checkExperimentResidue(db);
}

function handleV11IdempotentRetry(db, { epoch, specDigest }) {
  validatePilotSchema(db);
  const metaRows = db.prepare('SELECT key, value FROM _bw_meta').all();
  const meta = Object.fromEntries(metaRows.map(r => [r.key, r.value]));

  const storedEpoch = meta.epoch || meta.incarnation;
  if (epoch && storedEpoch !== epoch) {
    const err = new Error(`Idempotent retry epoch mismatch: requested ${epoch}, persisted ${storedEpoch}`);
    err.code = 'EPOCH_MISMATCH';
    throw err;
  }

  if (specDigest && meta.spec_digest !== specDigest) {
    const err = new Error(`Idempotent retry spec mismatch: requested ${specDigest}, persisted ${meta.spec_digest}`);
    err.code = 'SPEC_MISMATCH';
    throw err;
  }

  return {
    alreadyInstalled: true,
    version: RESEARCH_SCHEMA_VERSION,
    epoch: storedEpoch,
    schemaDigest: meta.schema_digest
  };
}

function installPilotSchema(db, { epoch = 'pilot-epoch-default', specDigest = null, fault = () => {} } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.exec !== 'function') {
    throw new TypeError('Valid database handle required for pilot schema installation');
  }

  const currentVersion = db.pragma('user_version', { simple: true });
  if (currentVersion === RESEARCH_SCHEMA_VERSION) {
    return handleV11IdempotentRetry(db, { epoch, specDigest });
  }

  // Validate base 10 before ANY DML or mutations
  validateBase10BeforeInstall(db);

  let internalAllowed = false;
  try {
    db.function('_bw_check_write', (table, op) => internalAllowed ? 1 : 0);
  } catch (_) {
    // Already defined on connection
  }

  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = FULL');
  db.pragma('recursive_triggers = ON');
  db.pragma('foreign_keys = ON');

  fault('before_install_begin');
  db.exec('BEGIN IMMEDIATE');
  try {
    installRecorderTables(db);
    installAllGuards(db);

    db.pragma(`user_version = ${RESEARCH_SCHEMA_VERSION}`);
    const resolvedSpecDigest = specDigest || getCanonicalSpecDataSha256();
    const pinnedSchemaDigest = computeSchemaDigest(db);

    internalAllowed = true;
    const setMeta = db.prepare('INSERT INTO _bw_meta (key, value) VALUES (?, ?)');
    setMeta.run('epoch', epoch);
    setMeta.run('incarnation', epoch);
    setMeta.run('spec_digest', resolvedSpecDigest);
    setMeta.run('schema_digest', pinnedSchemaDigest);
    setMeta.run('last_sequence', '0');
    setMeta.run('last_digest', '0'.repeat(64));
    setMeta.run('installed_at_ms', String(Date.now()));
    setMeta.run('schema_version', String(RESEARCH_SCHEMA_VERSION));
    setMeta.run('schema_label', RESEARCH_SCHEMA_LABEL);
    internalAllowed = false;

    fault('before_install_commit');
    db.exec('COMMIT');
    return { installed: true, version: RESEARCH_SCHEMA_VERSION, schemaDigest: pinnedSchemaDigest, epoch };
  } catch (err) {
    internalAllowed = false;
    if (db.inTransaction) {
      try { db.exec('ROLLBACK'); } catch (_) {}
    }
    throw err;
  }
}

function inspectAndAssertSecurePath(dbPath, fsImpl) {
  if (!dbPath || typeof dbPath !== 'string') {
    throw new TypeError('Valid dbPath is required');
  }
  const resolved = path.resolve(dbPath);

  // 1. Parent directory checks: must exist, 0700, owner caller, non-symlink
  const parentDir = path.dirname(resolved);
  let parentStat;
  try {
    parentStat = fsImpl.lstatSync(parentDir);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Parent directory does not exist: ${parentDir}`);
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }

  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    const err = new Error('Parent directory must be a regular directory, not a symbolic link');
    err.code = 'INSECURE_STORAGE_PATH';
    throw err;
  }
  if (typeof process.getuid === 'function' && parentStat.uid !== process.getuid()) {
    const err = new Error('Parent directory owner must match caller UID');
    err.code = 'INSECURE_STORAGE_OWNER';
    throw err;
  }
  if ((parentStat.mode & 0o777) !== 0o700) {
    const err = new Error('Parent directory mode must be exact 0700');
    err.code = 'INSECURE_STORAGE_MODE';
    throw err;
  }

  // 2. Database file checks: positive ENOENT only, 0600, owner caller, non-symlink
  let fileStat;
  try {
    fileStat = fsImpl.lstatSync(resolved);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error(`Database file does not exist: ${resolved}`);
      e.code = 'ENOENT';
      throw e;
    }
    throw err;
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    const err = new Error('Database file must be a regular file, not a symbolic link');
    err.code = 'INSECURE_STORAGE_PATH';
    throw err;
  }
  if (typeof process.getuid === 'function' && fileStat.uid !== process.getuid()) {
    const err = new Error('Database file owner must match caller UID');
    err.code = 'INSECURE_STORAGE_OWNER';
    throw err;
  }
  if ((fileStat.mode & 0o777) !== 0o600) {
    const err = new Error('Database file mode must be exact 0600');
    err.code = 'INSECURE_STORAGE_MODE';
    throw err;
  }

  // 3. Sidecars checks (-wal, -shm): 0600, owner caller, non-symlink
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${resolved}${suffix}`;
    try {
      const stat = fsImpl.lstatSync(sidecar);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        const err = new Error(`Database sidecar ${suffix} is unsafe`);
        err.code = 'INSECURE_STORAGE_PATH';
        throw err;
      }
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        const err = new Error(`Database sidecar ${suffix} owner must match caller UID`);
        err.code = 'INSECURE_STORAGE_OWNER';
        throw err;
      }
      if ((stat.mode & 0o777) !== 0o600) {
        const err = new Error(`Database sidecar ${suffix} mode must be exact 0600`);
        err.code = 'INSECURE_STORAGE_MODE';
        throw err;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  return fsImpl.realpathSync ? fsImpl.realpathSync(resolved) : resolved;
}

function openPilotDatabase({ dbPath, DatabaseImpl = Database, fsImpl = fs, readonly = false } = {}) {
  const canonicalDbPath = inspectAndAssertSecurePath(dbPath, fsImpl);

  let db;
  try {
    db = new DatabaseImpl(canonicalDbPath, { fileMustExist: true, readonly });
    const userVersion = db.pragma('user_version', { simple: true });
    if (userVersion !== RESEARCH_SCHEMA_VERSION) {
      const err = new Error(`Database schema version is not research version ${RESEARCH_SCHEMA_VERSION} (found ${userVersion})`);
      err.code = 'PILOT_SCHEMA_VERSION_MISMATCH';
      throw err;
    }

    db.pragma('foreign_keys = ON');
    db.pragma('recursive_triggers = ON');
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);

    if (!readonly) {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = FULL');
    } else {
      const jMode = db.pragma('journal_mode', { simple: true });
      if (jMode !== 'wal') {
        const err = new Error(`Readonly pilot database must be in WAL journal mode, found ${jMode}`);
        err.code = 'UNSAFE_PRAGMA';
        throw err;
      }
    }

    validatePilotSchema(db);
    return db;
  } catch (err) {
    if (db) {
      try { db.close(); } catch (_) {}
    }
    throw err;
  }
}

function validatePilotSettingsAndSchema(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError('Valid database handle required');
  }

  const userVersion = db.pragma('user_version', { simple: true });
  if (userVersion !== RESEARCH_SCHEMA_VERSION) {
    const err = new Error(`Database schema user_version must be ${RESEARCH_SCHEMA_VERSION}, found ${userVersion}`);
    err.code = 'PILOT_SCHEMA_VERSION_MISMATCH';
    throw err;
  }

  const foreignKeys = db.pragma('foreign_keys', { simple: true });
  const journalMode = db.pragma('journal_mode', { simple: true });
  const recursiveTriggers = db.pragma('recursive_triggers', { simple: true });
  const syncMode = db.pragma('synchronous', { simple: true });
  const busyTimeout = db.pragma('busy_timeout', { simple: true });

  if (foreignKeys !== 1 || journalMode !== 'wal' || recursiveTriggers !== 1 || (syncMode !== 2 && syncMode !== 1)) {
    const err = new Error('foreign_keys=ON, journal_mode=WAL, recursive_triggers=ON, synchronous=FULL/NORMAL are required');
    err.code = 'UNSAFE_PRAGMA';
    throw err;
  }

  if (typeof busyTimeout === 'number' && busyTimeout <= 0) {
    const err = new Error('busy_timeout must be positive');
    err.code = 'UNSAFE_PRAGMA';
    throw err;
  }

  const actualDigest = actualPilotFingerprintDigest(db);
  const expectedDigest = expectedPilotFingerprintDigest();

  if (actualDigest !== expectedDigest) {
    const err = new Error('Pilot schema fingerprint mismatch: extra, missing, or altered objects detected');
    err.code = 'PILOT_SCHEMA_FINGERPRINT_MISMATCH';
    throw err;
  }

  return true;
}

module.exports = {
  RESEARCH_SCHEMA_VERSION,
  RESEARCH_SCHEMA_LABEL,
  generatePilotAdditions,
  expectedPilotV11Objects,
  expectedPilotV11Fingerprint,
  actualPilotSchemaFingerprint,
  expectedPilotFingerprintDigest,
  actualPilotFingerprintDigest,
  validatePilotSchema,
  validatePilotSettingsAndSchema,
  installPilotSchema,
  openPilotDatabase,
  inspectAndAssertSecurePath
};
