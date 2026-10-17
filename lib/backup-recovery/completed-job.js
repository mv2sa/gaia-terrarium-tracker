'use strict';

const crypto = require('crypto');
const path = require('path');
const resources = require('./resources');
const { validatePointIndex } = require('./descriptor');
const { openDla } = require('../sensor-authority-dla');
const { readMarker, RESTORE_SOURCE } = require('../app-data-format-marker-core');
const { readRestoreJobRecord, restoreJobPaths } = require('../restore-jobs');
const { TARGET_LEDGER_FILENAME, validateExactLedger } = require('../sensor-recovery-paths-guards');

const REQUIRED_PATHS = Object.freeze(['notesDir', 'profileDir', 'timelapseDir', 'authorityDir', 'installationStateDir', 'historyDbPath']);
const REQUIRED_CATEGORIES = Object.freeze(['notes', 'resident_profiles', 'keeper_continuity', 'sensor_authority', 'timelapse']);
const ROOT_PATHS = Object.freeze({ notes: 'notesDir', profile: 'profileDir', timelapse: 'timelapseDir',
  authority: 'authorityDir', installationState: 'installationStateDir' });
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RECOVERY_ID = /^[0-9a-f]{32}$/;
const MAX_DLA_BYTES = 512 * 1024 * 1024;
const MAX_COMPLETED_JOB_BYTES = resources.MAX_FILE_BYTES;

function completedJobError(message, code = 'COMPLETED_RESTORE_JOB_INVALID') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function exactKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join('\0') !== [...expected].sort().join('\0')) {
    throw completedJobError(`${label} must contain exactly ${expected.join(', ')}`);
  }
}

function canonicalAbsolute(value, label) {
  if (typeof value !== 'string' || !value || value.includes('\0') || !path.isAbsolute(value) || path.resolve(value) !== value) {
    throw completedJobError(`${label} must be a canonical absolute path`, 'COMPLETED_RESTORE_PATH_INVALID');
  }
  return value;
}

function pathComponentsSafe(target, fsImpl, includeTarget) {
  const resolved = path.resolve(target), parts = resolved.split(path.sep).filter(Boolean);
  let current = path.parse(resolved).root;
  for (let index = 0; index < (includeTarget ? parts.length : parts.length - 1); index += 1) {
    current = path.join(current, parts[index]);
    const stat = fsImpl.lstatSync(current);
    if (stat.isSymbolicLink() || (index < parts.length - 1 && !stat.isDirectory())) {
      throw completedJobError(`Completed job path has an unsafe parent component: ${current}`, 'COMPLETED_RESTORE_PATH_UNSAFE');
    }
  }
}

function readPrivateFile(filePath, fsImpl, maxBytes) {
  pathComponentsSafe(filePath, fsImpl, false);
  const before = fsImpl.lstatSync(filePath, { bigint: true });
  if (!before.isFile() || BigInt(before.nlink) !== 1n || Number(BigInt(before.mode) & 0o777n) !== 0o600 ||
      (typeof process.getuid === 'function' && BigInt(before.uid) !== BigInt(process.getuid())) || BigInt(before.size) > BigInt(maxBytes)) {
    throw completedJobError(`Completed job evidence is unsafe or exceeds its bound: ${filePath}`, 'COMPLETED_RESTORE_FILE_UNSAFE');
  }
  const bytes = resources.readBoundedFile({ root: path.dirname(filePath), relativePath: path.basename(filePath),
    maxBytes, fs: fsImpl });
  const after = fsImpl.lstatSync(filePath, { bigint: true });
  if (after.isSymbolicLink() || BigInt(after.nlink) !== 1n || String(after.dev) !== String(before.dev) ||
      String(after.ino) !== String(before.ino) || BigInt(after.size) !== BigInt(before.size) || bytes.length !== Number(before.size)) {
    throw completedJobError('Completed job evidence identity changed while reading', 'COMPLETED_RESTORE_FILE_CHANGED');
  }
  return bytes;
}

function hashRegularFile(filePath, fsImpl, maxBytes = MAX_DLA_BYTES) {
  pathComponentsSafe(filePath, fsImpl, false);
  const before = fsImpl.lstatSync(filePath, { bigint: true });
  if (!before.isFile() || BigInt(before.nlink) !== 1n || Number(BigInt(before.mode) & 0o777n) !== 0o600 || BigInt(before.size) > BigInt(maxBytes)) {
    throw completedJobError(`Completed job output is unsafe or exceeds its bound: ${filePath}`, 'COMPLETED_RESTORE_FILE_UNSAFE');
  }
  const hashed = resources.hashBoundedFile({ root: path.dirname(filePath), relativePath: path.basename(filePath), maxBytes, fs: fsImpl });
  const after = fsImpl.lstatSync(filePath, { bigint: true });
  if (after.isSymbolicLink() || BigInt(after.nlink) !== 1n || String(after.dev) !== String(before.dev) ||
      String(after.ino) !== String(before.ino) || BigInt(after.size) !== BigInt(before.size) || hashed.size !== Number(before.size)) {
    throw completedJobError('Completed job output identity changed while hashing', 'COMPLETED_RESTORE_FILE_CHANGED');
  }
  return hashed.sha256;
}

function parseJson(bytes, label) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw completedJobError(`${label} is not valid UTF-8`, 'COMPLETED_RESTORE_EVIDENCE_INVALID');
  try { return JSON.parse(text); }
  catch (_) { throw completedJobError(`${label} is malformed JSON`, 'COMPLETED_RESTORE_EVIDENCE_INVALID'); }
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function validateRootIdentity(entry, label) {
  exactKeys(entry, ['dev', 'ino'], label);
  for (const field of ['dev', 'ino']) {
    if (typeof entry[field] !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(entry[field])) {
      throw completedJobError(`${label}.${field} must be a canonical unsigned decimal string`, 'COMPLETED_RESTORE_ROOT_IDENTITY_INVALID');
    }
  }
}

function validateManualRecovery(job, configuredPaths, fsImpl, Database) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw completedJobError('Completed restore job must be an object');
  if (typeof job.id !== 'string' || !UUID.test(job.id) || typeof job.sha256 !== 'string' || !SHA256.test(job.sha256) || job.status !== 'applied') {
    throw completedJobError('Existing restore job identity, upload hash, or applied status is invalid', 'COMPLETED_RESTORE_JOB_STATE_INVALID');
  }
  if (job.dlaPublished !== true || typeof job.recoveryId !== 'string' || !RECOVERY_ID.test(job.recoveryId) ||
      !job.dlaCheckpoint || job.dlaCheckpoint.phase !== 'published' || job.dlaCheckpoint.recoveryId !== job.recoveryId ||
      !job.sensorAuthorityResult || job.sensorAuthorityResult.recovery_id !== job.recoveryId) {
    throw completedJobError('Existing restore job does not prove managed DLA publication', 'COMPLETED_RESTORE_DLA_INVALID');
  }
  const recovery = job.manualRecovery;
  exactKeys(recovery, ['point', 'paths', 'completedCategories', 'rootIdentity', 'historySha256'], 'job.manualRecovery');
  const point = validatePointIndex(recovery.point);
  exactKeys(recovery.paths, REQUIRED_PATHS, 'job.manualRecovery.paths');
  for (const key of REQUIRED_PATHS) canonicalAbsolute(recovery.paths[key], `job.manualRecovery.paths.${key}`);
  if (typeof job.dlaCheckpoint.dlaRoot !== 'string' || !SHA256.test(job.dlaCheckpoint.dlaRoot) ||
      job.sensorAuthorityResult.dla_root !== job.dlaCheckpoint.dlaRoot) {
    throw completedJobError('Existing restore job DLA root binding is invalid', 'COMPLETED_RESTORE_DLA_INVALID');
  }
  if (!configuredPaths || typeof configuredPaths !== 'object' || Array.isArray(configuredPaths)) {
    throw completedJobError('Configured completed restore paths are required', 'COMPLETED_RESTORE_PATHS_INVALID');
  }
  exactKeys(configuredPaths, REQUIRED_PATHS, 'configuredPaths');
  for (const key of REQUIRED_PATHS) {
    if (canonicalAbsolute(configuredPaths[key], `configuredPaths.${key}`) !== recovery.paths[key]) {
      throw completedJobError(`Configured path mismatch for ${key}`, 'COMPLETED_RESTORE_PATHS_MISMATCH');
    }
  }
  const outputRoot = path.dirname(recovery.paths.notesDir);
  const fixedRoots = {
    notesDir: path.join(outputRoot, 'notes'),
    profileDir: path.join(outputRoot, 'resident-profile-authority'),
    timelapseDir: path.join(outputRoot, 'timelapse'),
    authorityDir: path.join(outputRoot, 'sensor-authority'),
    installationStateDir: path.join(outputRoot, 'evergreen-installation-state')
  };
  for (const key of Object.keys(fixedRoots)) {
    if (recovery.paths[key] !== fixedRoots[key]) {
      throw completedJobError(`Completed output path is not its fixed category root: ${key}`, 'COMPLETED_RESTORE_PATHS_INVALID');
    }
  }
  if (!Array.isArray(recovery.completedCategories) || recovery.completedCategories.length !== REQUIRED_CATEGORIES.length ||
      new Set(recovery.completedCategories).size !== REQUIRED_CATEGORIES.length ||
      REQUIRED_CATEGORIES.some(category => !recovery.completedCategories.includes(category))) {
    throw completedJobError('Completed categories must be the fixed unique five-category set', 'COMPLETED_RESTORE_CATEGORIES_INVALID');
  }
  if (!job.categoryCheckpoints || typeof job.categoryCheckpoints !== 'object' || Array.isArray(job.categoryCheckpoints) ||
      REQUIRED_CATEGORIES.some(category => job.categoryCheckpoints[category]?.phase !== 'complete')) {
    throw completedJobError('Existing restore job lacks completed checkpoints for every required category', 'COMPLETED_RESTORE_JOB_STATE_INVALID');
  }
  const roots = Object.keys(ROOT_PATHS);
  exactKeys(recovery.rootIdentity, roots, 'job.manualRecovery.rootIdentity');
  for (const key of roots) {
    const entry = recovery.rootIdentity[key];
    validateRootIdentity(entry, `job.manualRecovery.rootIdentity.${key}`);
    const target = recovery.paths[ROOT_PATHS[key]];
    pathComponentsSafe(target, fsImpl, true);
    const stat = fsImpl.lstatSync(target, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory() || Number(stat.mode & 0o777n) !== 0o700 ||
        String(stat.dev) !== entry.dev || String(stat.ino) !== entry.ino) {
      throw completedJobError(`Completed restore root identity mismatch: ${key}`, 'COMPLETED_RESTORE_ROOT_MISMATCH');
    }
  }
  if (typeof recovery.historySha256 !== 'string' || !SHA256.test(recovery.historySha256)) {
    throw completedJobError('manualRecovery.historySha256 must be lowercase SHA-256', 'COMPLETED_RESTORE_HASH_INVALID');
  }
  const historyRoot = path.join(outputRoot, 'sensor-history');
  const historyTarget = path.join(historyRoot, job.recoveryId);
  const historyPath = path.join(historyTarget, 'dla.sqlite');
  if (recovery.paths.historyDbPath !== historyPath) throw completedJobError('Completed DLA path is not the managed recovery database', 'COMPLETED_RESTORE_PATHS_INVALID');
  pathComponentsSafe(historyRoot, fsImpl, true);
  const outputStat = fsImpl.lstatSync(outputRoot, { bigint: true });
  const historyRootStat = fsImpl.lstatSync(historyRoot, { bigint: true });
  const historyTargetStat = fsImpl.lstatSync(historyTarget, { bigint: true });
  if (outputStat.isSymbolicLink() || !outputStat.isDirectory() || historyRootStat.isSymbolicLink() || !historyRootStat.isDirectory() ||
      historyTargetStat.isSymbolicLink() || !historyTargetStat.isDirectory() ||
      Number(BigInt(outputStat.mode) & 0o777n) !== 0o700 ||
      Number(BigInt(historyRootStat.mode) & 0o777n) !== 0o700 || Number(BigInt(historyTargetStat.mode) & 0o777n) !== 0o700 ||
      (typeof process.getuid === 'function' && (BigInt(outputStat.uid) !== BigInt(process.getuid()) ||
        BigInt(historyRootStat.uid) !== BigInt(process.getuid()) || BigInt(historyTargetStat.uid) !== BigInt(process.getuid()))) ||
      fsImpl.realpathSync(outputRoot) !== outputRoot || fsImpl.realpathSync(historyRoot) !== historyRoot ||
      fsImpl.realpathSync(historyTarget) !== historyTarget ||
      fsImpl.readdirSync(historyRoot).join('\0') !== job.recoveryId) {
    throw completedJobError('Managed history root or recovery directory is unsafe or not job-owned', 'COMPLETED_RESTORE_DLA_INVALID');
  }
  const ledgerPath = path.join(historyTarget, TARGET_LEDGER_FILENAME);
  const ledger = parseJson(readPrivateFile(ledgerPath, fsImpl, 4096), 'Managed DLA ledger');
  try { validateExactLedger(ledger, job.recoveryId, job.id, job.sha256); }
  catch (error) { throw completedJobError(`Managed DLA ledger does not bind to the existing job: ${error.message}`, 'COMPLETED_RESTORE_DLA_INVALID'); }
  if (hashRegularFile(historyPath, fsImpl) !== recovery.historySha256) {
    throw completedJobError('Materialized DLA database hash mismatch', 'COMPLETED_RESTORE_DLA_HASH_MISMATCH');
  }
  if (typeof Database !== 'function') throw completedJobError('Database constructor is required', 'DATABASE_REQUIRED');
  const db = openDla({ dbPath: historyPath, fs: fsImpl, Database });
  if (typeof db.close === 'function') db.close();
  return { point, recovery };
}

function verifyRecoveryEvidence({ job, point, paths, fs: fsImpl }) {
  const evidenceDir = path.join(paths.installationStateDir, 'recovery-evidence');
  pathComponentsSafe(evidenceDir, fsImpl, true);
  const manifestBytes = readPrivateFile(path.join(evidenceDir, 'backup-manifest.json'), fsImpl, 50 * 1024 * 1024);
  const authorityBytes = readPrivateFile(path.join(evidenceDir, 'sensor-authority-manifest.json'), fsImpl, 50 * 1024 * 1024);
  const continuityBytes = readPrivateFile(path.join(evidenceDir, 'keeper-continuity-events.json'), fsImpl, 50 * 1024 * 1024);
  const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
  if (digest(manifestBytes) !== point.manifestSha256) {
    throw completedJobError('Persisted portable manifest hash mismatch', 'COMPLETED_RESTORE_EVIDENCE_MISMATCH');
  }
  const manifest = parseJson(manifestBytes, 'Portable manifest');
  const authority = parseJson(authorityBytes, 'Authority manifest');
  if (!manifest || manifest.format !== 'terrarium-tracker-backup' || manifest.version !== 2 ||
      manifest.archive_scope !== 'selective' || !Array.isArray(manifest.files) || !manifest.sensor_authority ||
      !authority || typeof authority !== 'object' || Array.isArray(authority)) {
    throw completedJobError('Persisted portable or authority manifest is invalid', 'COMPLETED_RESTORE_EVIDENCE_INVALID');
  }
  if (manifest.generated_at !== point.sourceCutoff) throw completedJobError('Persisted manifest cutoff differs from the O5 point index', 'COMPLETED_RESTORE_EVIDENCE_MISMATCH');
  if (manifest.sensor_authority.dla_root !== job.dlaCheckpoint.dlaRoot) {
    throw completedJobError('Persisted DLA root hash differs from its existing-job checkpoint', 'COMPLETED_RESTORE_EVIDENCE_MISMATCH');
  }
  if (authority.dla_root !== job.dlaCheckpoint.dlaRoot) {
    throw completedJobError('Persisted DLA manifest root differs from its existing-job checkpoint', 'COMPLETED_RESTORE_EVIDENCE_MISMATCH');
  }
  if (typeof job.sensorAuthorityManifestSha256 !== 'string' || digest(authorityBytes) !== job.sensorAuthorityManifestSha256) {
    throw completedJobError('Persisted DLA manifest evidence hash mismatch', 'COMPLETED_RESTORE_EVIDENCE_MISMATCH');
  }
  const manifestFiles = new Set();
  for (const file of manifest.files) {
    if (!file || typeof file.path !== 'string' || !file.path.startsWith('notes/') || manifestFiles.has(file.path) ||
        !Number.isSafeInteger(file.size) || file.size < 0 || typeof file.sha256 !== 'string' || !SHA256.test(file.sha256)) {
      throw completedJobError('Persisted portable manifest file inventory is invalid', 'COMPLETED_RESTORE_EVIDENCE_INVALID');
    }
    manifestFiles.add(file.path);
  }
  const captured = parseJson(continuityBytes, 'Captured continuity evidence');
  if (!job.continuityEvidenceSha256 || job.continuityEvidenceSha256 !== digest(continuityBytes)) {
    throw completedJobError('Persisted continuity evidence differs from its existing-job checkpoint', 'COMPLETED_RESTORE_EVIDENCE_MISMATCH');
  }
  if (!captured || captured.format !== 'terrarium-tracker-backup' || captured.version !== 2 ||
      captured.archive_scope !== 'keeper_continuity' || !Array.isArray(captured.events)) {
    throw completedJobError('Captured continuity evidence has an invalid shape', 'COMPLETED_RESTORE_EVIDENCE_INVALID');
  }
  const restoredBytes = readPrivateFile(path.join(paths.notesDir, 'keeper-continuity', 'events.json'), fsImpl, 50 * 1024 * 1024);
  const restored = parseJson(restoredBytes, 'Restored continuity authority');
  if (!restored || restored.format !== 'terrarium-tracker-keeper-continuity' || restored.version !== 1 || !Array.isArray(restored.events)) {
    throw completedJobError('Restored continuity authority has an invalid shape', 'COMPLETED_RESTORE_CONTINUITY_INVALID');
  }
  const byId = new Map();
  for (const event of restored.events) {
    if (!event || typeof event.event_id !== 'string' || byId.has(event.event_id)) {
      throw completedJobError('Restored continuity event IDs are invalid or duplicated', 'COMPLETED_RESTORE_CONTINUITY_INVALID');
    }
    byId.set(event.event_id, event);
  }
  const capturedIds = new Set();
  for (const event of captured.events) {
    if (!event || typeof event.event_id !== 'string' || capturedIds.has(event.event_id) ||
        canonicalJson(byId.get(event.event_id)) !== canonicalJson(event)) {
      throw completedJobError('A captured continuity event is missing or changed', 'COMPLETED_RESTORE_CONTINUITY_MISMATCH');
    }
    capturedIds.add(event.event_id);
  }
  const marker = readMarker({ stateDir: paths.installationStateDir, fsImpl });
  if (marker.initialized_from !== RESTORE_SOURCE || marker.restore_operation_id !== job.id ||
      marker.restore_point_binding !== job.sha256 || marker.app_data_format_version !== 2) {
    throw completedJobError('Restore marker does not match the completed job', 'COMPLETED_RESTORE_MARKER_MISMATCH');
  }
  return { manifest };
}

function validateCompletedRestoreJob(job, configuredPaths, fsImpl, Database) {
  if (!fsImpl || typeof fsImpl.lstatSync !== 'function' || typeof fsImpl.openSync !== 'function') {
    throw completedJobError('Filesystem collaborator is required', 'FILESYSTEM_REQUIRED');
  }
  const { point, recovery } = validateManualRecovery(job, configuredPaths, fsImpl, Database);
  verifyRecoveryEvidence({ job, point, paths: recovery.paths, fs: fsImpl });
  return job;
}

function readCompletedRestoreJob({ jobPath, configuredPaths, fs: fsImpl, Database } = {}) {
  if (!fsImpl || typeof fsImpl.openSync !== 'function') throw completedJobError('Filesystem collaborator is required', 'FILESYSTEM_REQUIRED');
  canonicalAbsolute(jobPath, 'jobPath');
  const jobId = /^restore-job-([a-f0-9-]+)\.json$/.exec(path.basename(jobPath))?.[1];
  if (!jobId || restoreJobPaths(path.dirname(jobPath), jobId).recordPath !== jobPath) {
    throw completedJobError('jobPath must name a canonical existing restore-job record', 'COMPLETED_RESTORE_PATHS_INVALID');
  }
  const bytes = readPrivateFile(jobPath, fsImpl, MAX_COMPLETED_JOB_BYTES);
  const job = parseJson(bytes, 'Completed restore job');
  if (job.id !== jobId) throw completedJobError('Restore-job path ID does not match its durable record', 'COMPLETED_RESTORE_JOB_STATE_INVALID');
  let loaded;
  try { loaded = readRestoreJobRecord(jobPath); }
  catch (error) { throw completedJobError(`Existing restore-job reader failed: ${error.message}`, 'COMPLETED_RESTORE_JOB_INVALID'); }
  if (!loaded || canonicalJson(loaded) !== canonicalJson(job)) {
    throw completedJobError('Existing restore-job reader did not validate the same record bytes', 'COMPLETED_RESTORE_JOB_INVALID');
  }
  return validateCompletedRestoreJob(job, configuredPaths, fsImpl, Database);
}

module.exports = {
  REQUIRED_CATEGORIES,
  completedJobError, validateCompletedRestoreJob, readCompletedRestoreJob
};
