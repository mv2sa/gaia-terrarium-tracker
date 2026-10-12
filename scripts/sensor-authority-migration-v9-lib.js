'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { DIR_MODE, DB_MODE, authorityError } = require('../lib/sensor-authority-config');
const {
  migrateV8ToV9,
  validateV9,
  schemaFingerprint,
  isV9
} = require('../lib/sensor-authority-schema-v9');
const { validateV8 } = require('../lib/sensor-authority-schema-v8');
const { rowsEvidence } = require('../lib/sqlite-typed-evidence');
const {
  sha256StreamFd,
  fsyncDirectory,
  createBackup: createBackupHelper
} = require('./sensor-authority-migration-v9-backup');
const {
  deriveExpectedV9SeedManifest: deriveExpectedV9SeedManifestHelper,
  readV9SeedManifest: readV9SeedManifestHelper,
  seedManifestEvidence,
  loadExpectedSeedManifest: loadExpectedSeedManifestHelper
} = require('./sensor-authority-migration-v9-manifest');

const OFFLINE_CONFIRMATION_PHRASE = 'app-and-sensor-delivery-stopped';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

function createError(code, message, cause) {
  return authorityError(code, message, cause);
}

function validateToken(token) {
  return typeof token === 'string' && TOKEN_PATTERN.test(token);
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  return `{${entries.join(',')}}`;
}

function parseArgs(argv = process.argv.slice(2)) {
  const options = {
    authorityDb: null,
    backupFile: null,
    apply: false,
    verifyForward: false,
    expectedPreflightSha256: null,
    offlineConfirmation: null,
    pretty: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--verify-forward') {
      options.verifyForward = true;
    } else if (arg === '--pretty') {
      options.pretty = true;
    } else if (arg === '--authority-db' || arg === '--database' || arg === '--db') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw createError('SENSOR_AUTHORITY_USAGE_INVALID', `Missing value for ${arg}.`);
      }
      options.authorityDb = next;
    } else if (arg.startsWith('--authority-db=') || arg.startsWith('--database=') || arg.startsWith('--db=')) {
      options.authorityDb = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--backup-file' || arg === '--backup') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw createError('SENSOR_AUTHORITY_USAGE_INVALID', `Missing value for ${arg}.`);
      }
      options.backupFile = next;
    } else if (arg.startsWith('--backup-file=') || arg.startsWith('--backup=')) {
      options.backupFile = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--expected-preflight-sha256') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw createError('SENSOR_AUTHORITY_USAGE_INVALID', `Missing value for ${arg}.`);
      }
      options.expectedPreflightSha256 = next;
    } else if (arg.startsWith('--expected-preflight-sha256=')) {
      options.expectedPreflightSha256 = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '--offline-confirmation') {
      const next = argv[++i];
      if (!next || next.startsWith('--')) {
        throw createError('SENSOR_AUTHORITY_USAGE_INVALID', `Missing value for ${arg}.`);
      }
      options.offlineConfirmation = next;
    } else if (arg.startsWith('--offline-confirmation=')) {
      options.offlineConfirmation = arg.slice(arg.indexOf('=') + 1);
    } else {
      throw createError('SENSOR_AUTHORITY_USAGE_INVALID', `Unknown argument: ${arg}`);
    }
  }

  if (!options.authorityDb) {
    throw createError('SENSOR_AUTHORITY_USAGE_INVALID', '--authority-db <path> is required.');
  }

  return options;
}

function assertSafePathChain(targetPath, {
  fs: fsImpl = fs,
  path: pathImpl = path,
  allowMissingFile = false,
  expectedFileMode = null,
  expectedDirMode = DIR_MODE,
  label = 'Path'
} = {}) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} must be a non-empty string.`);
  }
  if (!pathImpl.isAbsolute(targetPath)) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} must be absolute.`);
  }
  if (pathImpl.normalize(targetPath) !== targetPath ||
      targetPath.includes('/./') || targetPath.includes('/../') ||
      targetPath.endsWith('/.') || targetPath.endsWith('/..')) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} contains non-canonical lexical components.`);
  }

  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const root = pathImpl.parse(targetPath).root;
  let current = root;
  const relative = pathImpl.relative(root, pathImpl.dirname(targetPath));
  const segments = relative.split(pathImpl.sep).filter(Boolean);

  for (let i = 0; i <= segments.length; i += 1) {
    if (i > 0) {
      current = pathImpl.join(current, segments[i - 1]);
    }
    let stat;
    try {
      stat = fsImpl.lstatSync(current);
    } catch (err) {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestor directory cannot be accessed: ${err.message}`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestor directory is unsafe.`);
    }
    if (currentUid !== null && stat.uid !== 0 && stat.uid !== currentUid) {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} ancestor directory ownership is untrusted.`);
    }
    if (i === segments.length && expectedDirMode !== null) {
      if ((stat.mode & 0o777) !== expectedDirMode) {
        throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} directory permissions are not exact.`);
      }
    }
  }

  const parentDir = pathImpl.dirname(targetPath);
  let realParent;
  try {
    realParent = fsImpl.realpathSync(parentDir);
  } catch (err) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} parent directory cannot be resolved: ${err.message}`);
  }
  if (realParent !== parentDir) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} parent directory resolves to a different canonical path.`);
  }

  let fileStat = null;
  try {
    fileStat = fsImpl.lstatSync(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      if (!allowMissingFile) {
        throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file must already exist.`);
      }
      return { exists: false, stat: null };
    }
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file cannot be accessed: ${err.message}`);
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file is unsafe.`);
  }
  if (fileStat.nlink !== 1) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file has unsafe hard links.`);
  }
  if (currentUid !== null && fileStat.uid !== 0 && fileStat.uid !== currentUid) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file ownership is untrusted.`);
  }
  if (expectedFileMode !== null && (fileStat.mode & 0o777) !== expectedFileMode) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file permissions are not exact.`);
  }
  const realFile = fsImpl.realpathSync(targetPath);
  if (realFile !== targetPath) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `${label} file resolves to a different canonical path.`);
  }

  return { exists: true, stat: fileStat };
}

function inspectDatabasePath(dbPath, { fs: fsImpl = fs, path: pathImpl = path } = {}) {
  const dbInfo = assertSafePathChain(dbPath, {
    fs: fsImpl,
    path: pathImpl,
    allowMissingFile: false,
    expectedFileMode: DB_MODE,
    expectedDirMode: DIR_MODE,
    label: 'Sensor authority database'
  });

  for (const suffix of ['-wal', '-shm']) {
    const sidecarPath = `${dbPath}${suffix}`;
    assertSafePathChain(sidecarPath, {
      fs: fsImpl,
      path: pathImpl,
      allowMissingFile: true,
      expectedFileMode: DB_MODE,
      expectedDirMode: DIR_MODE,
      label: 'Sensor authority sidecar'
    });
  }

  return dbInfo;
}

function inspectBackupPath(backupPath, dbPath, { fs: fsImpl = fs, path: pathImpl = path, allowExisting = false } = {}) {
  if (!backupPath || typeof backupPath !== 'string') {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Backup destination must be a non-empty string.');
  }
  if (!pathImpl.isAbsolute(backupPath)) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Backup destination must be absolute.');
  }
  if (backupPath === dbPath || backupPath.startsWith(`${dbPath}-`)) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Backup path must not collide with authority database or sidecars.');
  }

  const authorityDir = pathImpl.dirname(dbPath);
  const backupDir = pathImpl.dirname(backupPath);
  if (backupPath.startsWith(`${authorityDir}/`) || backupDir === authorityDir) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Backup destination must not reside inside authority directory.');
  }

  const backupInfo = assertSafePathChain(backupPath, {
    fs: fsImpl,
    path: pathImpl,
    allowMissingFile: true,
    expectedFileMode: null,
    expectedDirMode: DIR_MODE,
    label: 'Backup destination'
  });

  if (backupInfo.exists && !allowExisting) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Backup destination already exists; refusing to overwrite.');
  }

  const stagingPath = `${backupPath}.partial`;
  try {
    fsImpl.lstatSync(stagingPath);
    throw createError('SENSOR_AUTHORITY_PARTIAL_BACKUP_EXISTS', 'Surviving partial backup file exists; requires manual operator inspection.');
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'SENSOR_AUTHORITY_PARTIAL_BACKUP_EXISTS') {
      throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', `Staging path check failed: ${err.message}`);
    }
    if (err.code === 'SENSOR_AUTHORITY_PARTIAL_BACKUP_EXISTS') throw err;
  }

  return backupInfo;
}

function loadVerifiedBackup(backupPath, dbPath, expectedPreflightSha256, {
  fs: fsImpl = fs,
  path: pathImpl = path,
  Database: DatabaseImpl = Database
} = {}) {
  const info = inspectBackupPath(backupPath, dbPath, { fs: fsImpl, path: pathImpl, allowExisting: true });
  if (!info.exists) return null;
  if ((info.stat.mode & 0o777) !== DB_MODE) {
    throw createError('SENSOR_AUTHORITY_STORAGE_INSECURE', 'Retained backup permissions are not exact.');
  }
  const backupDb = new DatabaseImpl(backupPath, { readonly: true, fileMustExist: true });
  let preflight;
  try {
    validateV8(backupDb, message => { throw createError('SENSOR_AUTHORITY_BACKUP_FAILED', message); });
    preflight = computePreflightEvidence(backupDb);
  } finally {
    backupDb.close();
  }
  if (preflight.preflight_sha256 !== expectedPreflightSha256) {
    throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', 'Retained backup does not match the expected preflight token.');
  }
  const fd = fsImpl.openSync(backupPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  let sha256;
  try { sha256 = sha256StreamFd(fsImpl, fd); } finally { fsImpl.closeSync(fd); }
  return { path: backupPath, sha256, preflight, verified: true, reused: true };
}

function computeTableEvidence(db, tableName) {
  const stmt = db.prepare(`SELECT * FROM "${tableName}" ORDER BY rowid`);
  stmt.safeIntegers(true);
  const { count, root } = rowsEvidence(stmt.iterate());
  return {
    count,
    row_root: root
  };
}

function computeRowRoot(rows) {
  return rowsEvidence(rows).root;
}

function computePreflightEvidence(db) {
  validateV8(db, message => {
    throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', message);
  });

  const unresolved = db.prepare(
    "SELECT COUNT(*) as count FROM sensor_assignment_operations WHERE phase IN ('requested','published','acknowledged','switched')"
  ).get().count;
  if (unresolved > 0) {
    throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', 'V8 database has unresolved assignment operations.');
  }

  const staged = db.prepare(
    "SELECT COUNT(*) as count FROM sensor_generations WHERE state='staged' AND purpose='capture'"
  ).get().count;
  if (staged > 0) {
    throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', 'V8 database has staged capture generations.');
  }

  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(r => r.name);

  const tableCounts = {};
  const tableRowRoots = {};

  for (const name of tables) {
    const evidence = computeTableEvidence(db, name);
    tableCounts[name] = evidence.count;
    tableRowRoots[name] = evidence.row_root;
  }

  const fingerprint = schemaFingerprint(db);
  const fingerprintSha256 = crypto.createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');

  const report = {
    schema_version: 'v8',
    user_version: 8,
    fingerprint_sha256: fingerprintSha256,
    table_counts: tableCounts,
    table_row_roots: tableRowRoots,
    unresolved_operations: 0,
    staged_capture_generations: 0,
    integrity_check: 'ok',
    foreign_key_violations: 0
  };

  const preflightSha256 = crypto.createHash('sha256')
    .update(canonicalJson(report))
    .digest('hex');

  return {
    report,
    preflight_sha256: preflightSha256
  };
}

function deriveExpectedV9SeedManifest(db) {
  return deriveExpectedV9SeedManifestHelper(db, createError);
}

function computePostflightEvidence(db, preflightSha256, backupInfo) {
  validateV9(db, message => {
    throw createError('SENSOR_AUTHORITY_POSTFLIGHT_FAILED', message);
  });

  const tables = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(r => r.name);

  const tableCounts = {};
  const tableRowRoots = {};

  for (const name of tables) {
    const evidence = computeTableEvidence(db, name);
    tableCounts[name] = evidence.count;
    tableRowRoots[name] = evidence.row_root;
  }

  const logicalSeriesCount = db.prepare('SELECT COUNT(*) as count FROM sensor_logical_series').get().count;
  const nameReservationsCount = db.prepare('SELECT COUNT(*) as count FROM sensor_logical_name_reservations').get().count;
  const membershipsCount = db.prepare('SELECT COUNT(*) as count FROM sensor_logical_memberships').get().count;
  const seedManifest = readV9SeedManifest(db);

  const fingerprint = schemaFingerprint(db);
  const fingerprintSha256 = crypto.createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex');

  return {
    schema_version: 'v9',
    user_version: 9,
    fingerprint_sha256: fingerprintSha256,
    preflight_sha256: preflightSha256,
    table_counts: tableCounts,
    table_row_roots: tableRowRoots,
    logical_series_count: logicalSeriesCount,
    name_reservations_count: nameReservationsCount,
    memberships_count: membershipsCount,
    seed_manifest: seedManifestEvidence(seedManifest),
    integrity_check: 'ok',
    foreign_key_violations: 0,
    backup: backupInfo
  };
}

function readV9SeedManifest(db) {
  return readV9SeedManifestHelper(db, createError);
}

function createBackup(db, backupPath, expectedPreflightSha256, options) {
  return createBackupHelper(db, backupPath, expectedPreflightSha256, {
    ...options,
    createError,
    computePreflightEvidence
  });
}

function verifyPermissions(dbPath, { fs: fsImpl = fs, path: pathImpl = path } = {}) {
  inspectDatabasePath(dbPath, { fs: fsImpl, path: pathImpl });
}

async function verifyForward({
  authorityDb,
  backupFile,
  expectedPreflightSha256,
  fs: fsImpl = fs,
  path: pathImpl = path,
  Database: DatabaseImpl = Database
}) {
  if (!authorityDb) throw createError('SENSOR_AUTHORITY_USAGE_INVALID', 'Authority database path is required.');
  if (!backupFile) throw createError('SENSOR_AUTHORITY_USAGE_INVALID', 'Backup file path is required for forward verification.');
  if (!expectedPreflightSha256) throw createError('SENSOR_AUTHORITY_USAGE_INVALID', 'Expected preflight token is required for forward verification.');
  if (!validateToken(expectedPreflightSha256)) throw createError('SENSOR_AUTHORITY_USAGE_INVALID', 'Expected preflight token must be a lowercase 64-character hex string.');

  inspectDatabasePath(authorityDb, { fs: fsImpl, path: pathImpl });
  assertSafePathChain(backupFile, { fs: fsImpl, path: pathImpl, allowMissingFile: false, expectedFileMode: DB_MODE, label: 'Backup' });

  let backupPreflight;
  let expectedManifest;
  const backupDb = new DatabaseImpl(backupFile, { readonly: true, fileMustExist: true });
  try {
    if (backupDb.pragma('user_version', { simple: true }) !== 8) {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', 'Backup database is not V8.');
    }
    validateV8(backupDb, msg => {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', `Backup V8 validation failed: ${msg}`);
    });
    backupPreflight = computePreflightEvidence(backupDb);
    expectedManifest = deriveExpectedV9SeedManifest(backupDb);
  } finally {
    backupDb.close();
  }

  if (backupPreflight.preflight_sha256 !== expectedPreflightSha256) {
    throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', 'Backup preflight token does not match expected preflight token.');
  }

  const backupFd = fsImpl.openSync(backupFile, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  let backupSha256;
  try {
    backupSha256 = sha256StreamFd(fsImpl, backupFd);
  } finally {
    fsImpl.closeSync(backupFd);
  }

  const db = new DatabaseImpl(authorityDb, { readonly: true, fileMustExist: true });
  let observedValidV9 = false;
  let verificationError;
  try {
    if (!isV9(db)) {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', 'Sensor authority database is not V9.');
    }
    validateV9(db, msg => {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', `V9 validation failed: ${msg}`);
    });
    observedValidV9 = true;

    const postflight = computePostflightEvidence(db, expectedPreflightSha256, {
      sha256: backupSha256,
      verified: true
    });

    for (const [tableName, preCount] of Object.entries(backupPreflight.report.table_counts)) {
      if (postflight.table_counts[tableName] !== preCount) {
        throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', `V8 table count changed for ${tableName}.`);
      }
      if (postflight.table_row_roots[tableName] !== backupPreflight.report.table_row_roots[tableName]) {
        throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', `V8 table row root changed for ${tableName}.`);
      }
    }

    const actualManifest = readV9SeedManifest(db);

    if (JSON.stringify(actualManifest.series) !== JSON.stringify(expectedManifest.series)) {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', 'V9 logical series seed manifest mismatch.');
    }
    if (JSON.stringify(actualManifest.reservations) !== JSON.stringify(expectedManifest.reservations)) {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', 'V9 name reservations seed manifest mismatch.');
    }
    if (JSON.stringify(actualManifest.memberships) !== JSON.stringify(expectedManifest.memberships)) {
      throw createError('SENSOR_AUTHORITY_FORWARD_VERIFY_FAILED', 'V9 memberships seed manifest mismatch.');
    }

    return {
      status: 'forward_verified_success',
      applied: true,
      preflight_sha256: expectedPreflightSha256,
      postflight,
      backup: {
        sha256: backupSha256,
        verified: true
      }
    };
  } catch (error) {
    verificationError = error;
    throw error;
  } finally {
    let finalizationError;
    try { db.close(); } catch (error) { finalizationError = error; }
    try { verifyPermissions(authorityDb, { fs: fsImpl, path: pathImpl }); } catch (error) { finalizationError ||= error; }
    if (finalizationError) {
      if (observedValidV9) {
        throw createError('SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED', 'Committed V9 finalization failed; repeat forward verification.', finalizationError);
      }
      if (!verificationError) throw finalizationError;
    }
  }
}

function validateApplyInput({ backupFile, expectedPreflightSha256, offlineConfirmation }) {
  if (!offlineConfirmation) {
    throw createError('SENSOR_AUTHORITY_USAGE_INVALID', '--offline-confirmation is required when --apply is specified.');
  }
  if (offlineConfirmation !== OFFLINE_CONFIRMATION_PHRASE) {
    throw createError('SENSOR_AUTHORITY_CONFIRMATION_INVALID', 'Invalid offline confirmation phrase.');
  }
  if (!expectedPreflightSha256) {
    throw createError('SENSOR_AUTHORITY_USAGE_INVALID', '--expected-preflight-sha256 is required when --apply is specified.');
  }
  if (!validateToken(expectedPreflightSha256)) {
    throw createError('SENSOR_AUTHORITY_USAGE_INVALID', '--expected-preflight-sha256 must be a lowercase 64-character hex string.');
  }
  if (!backupFile) {
    throw createError('SENSOR_AUTHORITY_USAGE_INVALID', '--backup-file is required when --apply is specified.');
  }
}

function alreadyV9Evidence(db) {
  validateV9(db, message => { throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', message); });
  const fingerprintSha256 = crypto.createHash('sha256').update(JSON.stringify(schemaFingerprint(db))).digest('hex');
  return {
    status: 'already_v9', applied: false, schema_version: 'v9', user_version: 9,
    fingerprint_sha256: fingerprintSha256,
    logical_series_count: db.prepare('SELECT COUNT(*) as count FROM sensor_logical_series').get().count,
    name_reservations_count: db.prepare('SELECT COUNT(*) as count FROM sensor_logical_name_reservations').get().count,
    memberships_count: db.prepare('SELECT COUNT(*) as count FROM sensor_logical_memberships').get().count,
    integrity_check: 'ok', foreign_key_violations: 0
  };
}

function dryRunSensorAuthorityV9({ authorityDb, fs: fsImpl, path: pathImpl, Database: DatabaseImpl }) {
  const readDb = new DatabaseImpl(authorityDb, { readonly: true, fileMustExist: true });
  try {
    if (isV9(readDb)) return alreadyV9Evidence(readDb);
    const preflight = computePreflightEvidence(readDb);
    return { status: 'dry_run_success', applied: false, preflight_sha256: preflight.preflight_sha256, preflight: preflight.report };
  } finally {
    readDb.close();
    verifyPermissions(authorityDb, { fs: fsImpl, path: pathImpl });
  }
}

function loadExpectedSeedManifest(backupFile, DatabaseImpl) {
  return loadExpectedSeedManifestHelper(backupFile, DatabaseImpl, createError);
}

function assertPostflightMatches({ db, preflight, expectedManifest, backupInfo }) {
  const postflight = computePostflightEvidence(db, preflight.preflight_sha256, { sha256: backupInfo.sha256, verified: true });
  for (const [tableName, preCount] of Object.entries(preflight.report.table_counts)) {
    if (postflight.table_counts[tableName] !== preCount) throw createError('SENSOR_AUTHORITY_POSTFLIGHT_FAILED', `V8 table count changed for ${tableName}.`);
    if (postflight.table_row_roots[tableName] !== preflight.report.table_row_roots[tableName]) throw createError('SENSOR_AUTHORITY_POSTFLIGHT_FAILED', `V8 table row root changed for ${tableName}.`);
  }
  const actualManifest = readV9SeedManifest(db);
  for (const [key, label] of [['series', 'logical series'], ['reservations', 'name reservations'], ['memberships', 'memberships']]) {
    if (JSON.stringify(actualManifest[key]) !== JSON.stringify(expectedManifest[key])) throw createError('SENSOR_AUTHORITY_POSTFLIGHT_FAILED', `V9 ${label} seed manifest mismatch.`);
  }
  return postflight;
}

function migrateAndVerify({ db, preflight, expectedPreflightSha256, expectedManifest, backupInfo, step, markCommitted }) {
  migrateV8ToV9(db, message => { throw createError('SENSOR_AUTHORITY_MIGRATION_FAILED', message); }, (migrationStep, migrationDb) => {
    if (migrationStep === 'v9-after-commit') markCommitted();
    step(migrationStep, migrationDb);
  }, { expectedPreflightCheck: lockedDb => {
    if (computePreflightEvidence(lockedDb).preflight_sha256 !== expectedPreflightSha256) throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', 'Preflight token mismatch under transaction lock: database has drifted.');
  } });
  const postflight = assertPostflightMatches({ db, preflight, expectedManifest, backupInfo });
  return { status: 'applied_success', applied: true, preflight_sha256: preflight.preflight_sha256,
    postflight, backup: { sha256: backupInfo.sha256, verified: true } };
}

async function applySensorAuthorityV9(options) {
  const { authorityDb, backupFile, expectedPreflightSha256, fs: fsImpl, path: pathImpl, Database: DatabaseImpl, step } = options;

  let db;
  let committed = false;
  let result;
  try {
    db = new DatabaseImpl(authorityDb, { fileMustExist: true });
    db.pragma('busy_timeout = 5000');

    if (isV9(db)) {
      committed = true;
      db.close();
      db = null;
      result = await verifyForward({
        authorityDb,
        backupFile,
        expectedPreflightSha256,
        fs: fsImpl,
        path: pathImpl,
        Database: DatabaseImpl
      });
      return result;
    }

    const preflight = computePreflightEvidence(db);
    if (expectedPreflightSha256 !== preflight.preflight_sha256) {
      throw createError('SENSOR_AUTHORITY_PREFLIGHT_FAILED', 'Expected preflight token does not match live database preflight token.');
    }

    const backupInfo = loadVerifiedBackup(backupFile, authorityDb, expectedPreflightSha256, {
      fs: fsImpl, Database: DatabaseImpl, path: pathImpl
    }) || await createBackup(db, backupFile, expectedPreflightSha256, { fs: fsImpl, Database: DatabaseImpl, path: pathImpl });
    const expectedManifest = loadExpectedSeedManifest(backupFile, DatabaseImpl);

    try {
      result = migrateAndVerify({ db, preflight, expectedPreflightSha256, expectedManifest, backupInfo, step, markCommitted: () => { committed = true; } });
      return result;
    } catch (error) {
      if (committed) {
        throw createError('SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED', 'Migration commit may have succeeded; run forward verification.', error);
      }
      throw error;
    }
  } finally {
    let finalizationError;
    if (db) {
      try { db.close(); } catch (error) { finalizationError = error; }
    }
    try { verifyPermissions(authorityDb, { fs: fsImpl, path: pathImpl }); } catch (error) { finalizationError ||= error; }
    if (finalizationError) {
      if (committed) {
        throw createError('SENSOR_AUTHORITY_FORWARD_VERIFICATION_REQUIRED', 'Migration commit may have succeeded; run forward verification.', finalizationError);
      }
    }
  }
}

async function migrateSensorAuthorityV9({
  authorityDb, backupFile, apply = false, verifyForward: runVerifyForward = false,
  expectedPreflightSha256, offlineConfirmation, fs: fsImpl = fs, path: pathImpl = path,
  Database: DatabaseImpl = Database, step = () => {}
} = {}) {
  if (!authorityDb) throw createError('SENSOR_AUTHORITY_USAGE_INVALID', 'Sensor authority database path is required.');
  const deps = { authorityDb, backupFile, expectedPreflightSha256, offlineConfirmation,
    fs: fsImpl, path: pathImpl, Database: DatabaseImpl, step };
  if (runVerifyForward) return verifyForward(deps);
  inspectDatabasePath(authorityDb, { fs: fsImpl, path: pathImpl });
  if (!apply) return dryRunSensorAuthorityV9(deps);
  validateApplyInput(deps);
  return applySensorAuthorityV9(deps);
}

module.exports = {
  OFFLINE_CONFIRMATION_PHRASE,
  canonicalJson,
  parseArgs,
  assertSafePathChain,
  inspectDatabasePath,
  inspectBackupPath,
  loadVerifiedBackup,
  computeTableEvidence,
  computeRowRoot,
  computePreflightEvidence,
  deriveExpectedV9SeedManifest,
  readV9SeedManifest,
  seedManifestEvidence,
  computePostflightEvidence,
  sha256StreamFd,
  fsyncDirectory,
  createBackup,
  verifyPermissions,
  verifyForward,
  validateApplyInput,
  alreadyV9Evidence,
  dryRunSensorAuthorityV9,
  loadExpectedSeedManifest,
  assertPostflightMatches,
  migrateAndVerify,
  applySensorAuthorityV9,
  migrateSensorAuthorityV9,
  migrate: migrateSensorAuthorityV9
};
