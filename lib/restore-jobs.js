'use strict';

// Disk-backed staging, durable job index, and apply lock/journal primitives for the Project Blue
// Whale BW-02 upload-once restore job queue (`routes/backup.js`'s `/api/backup/restore/jobs*`
// routes). This module never touches NOTES_DIR: it only manages the restore job queue's own
// private staging directory, a sibling of NOTES_DIR, the same way `lib/backup-export-jobs.js`
// (BW-01) manages the export queue's staging directory. The genuinely generic staging-directory
// safety/atomic-write/disk-full-classification primitives that module already built are reused
// here as-is (see the require below) rather than re-derived, per the "move helpers rather than
// copying them" rule in `.github/instructions/backend.instructions.md`; only the pieces that are
// semantically specific to a *restore* job (upload storage engine, durable per-job record, apply
// lock) are new.
//
// Contract this module exists to uphold (see docs/backup-restore-semantics.md "Restore job
// upload-once staging (BW-02)"):
//   - An archive is uploaded exactly once, streamed straight to a private 0700 staging directory
//     and hashed while it is written (never buffered whole in memory).
//   - That immutable upload and its SHA-256 are recorded in a durable, atomically-written JSON
//     index entry (`restore-job-<id>.json`) that survives a process restart.
//   - A single global apply lock (`restore.lock`) and a per-job journal (folded into that same
//     durable record) make an interrupted apply resumable or safely reportable rather than
//     silently lost or duplicated.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { parseMultipart, retainMultipartFile, createMultipartCleanup } = require('./runtime-multipart');
const {
  assertExportStagingDirSafe,
  ensureExportStagingDir,
  unlinkExportJobFile,
  stageFileToScratch,
  isBackupExportDiskFullError
} = require('./backup-export-jobs');
const { fsyncDirectory } = require('./atomic-write');
const { MAX_BACKUP_UPLOAD_BYTES } = require('./backup-upload-limit');

const DEFAULT_STAGING_SUBDIR = 'backup-restore-staging';
const STAGED_FILE_MODE = 0o600;
const RESTORE_UPLOAD_TMP_PATTERN = /^restore-upload-[a-f0-9]{32}\.tmp$/;
const RESTORE_JOB_RECORD_PATTERN = /^restore-job-([a-f0-9-]+)\.json$/;
const RESTORE_JOB_RECORD_TMP_PATTERN = /^restore-job-[a-f0-9-]+\.json\..+\.tmp$/;
const RESTORE_JOB_UPLOAD_PATTERN = /^restore-job-([a-f0-9-]+)\.upload$/;
const RESTORE_LOCK_FILE = 'restore.lock';
const RESTORE_DISK_FULL_CODE = 'RESTORE_DISK_FULL';
const RESTORE_LOCKED_CODE = 'RESTORE_LOCKED';

class RestoreDiskFullError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RestoreDiskFullError';
    this.code = RESTORE_DISK_FULL_CODE;
  }
}

// Thrown by acquireRestoreLock() when a different job already holds the single global apply
// lock. `heldBy` is the job id currently holding it, surfaced so the caller can report which job
// must be resumed or aborted before a new apply can proceed.
class RestoreLockedError extends Error {
  constructor(heldBy) {
    super(`A restore apply is already in progress or was interrupted (job ${heldBy}).`);
    this.name = 'RestoreLockedError';
    this.code = RESTORE_LOCKED_CODE;
    this.heldBy = heldBy;
  }
}

function isRestoreDiskFullError(err) {
  return !!err && (err.code === RESTORE_DISK_FULL_CODE || err.code === 'ENOSPC' || isBackupExportDiskFullError(err));
}

// Resolves the private staging directory for restore job uploads/records/lock. Defaults to a
// sibling of NOTES_DIR (never inside it -- an uploaded archive can never itself be walked/backed
// up by a later export, and restore staging churn never lives inside the directory backup/restore
// protects) and is overridable via BACKUP_RESTORE_STAGING_DIR for a dedicated volume, mirroring
// BACKUP_EXPORT_STAGING_DIR.
function resolveRestoreStagingDir({ env = {}, notesDir } = {}) {
  const configured = typeof env.BACKUP_RESTORE_STAGING_DIR === 'string' ? env.BACKUP_RESTORE_STAGING_DIR.trim() : '';
  if (configured) return configured;
  return path.join(path.dirname(notesDir), DEFAULT_STAGING_SUBDIR);
}

// Reuses backup-export-jobs.js's staging-path safety check (equal-to-or-inside-NOTES_DIR
// rejection, lexical and symlink-realpath) unchanged -- it takes any (stagingDir, notesDir) pair
// and has no export-specific behavior baked in.
function assertRestoreStagingDirSafe(stagingDir, notesDir) {
  assertExportStagingDirSafe(stagingDir, notesDir);
}

function ensureRestoreStagingDir(stagingDir) {
  ensureExportStagingDir(stagingDir);
  return stagingDir;
}

function restoreJobPaths(stagingDir, jobId) {
  return {
    uploadPath: path.join(stagingDir, `restore-job-${jobId}.upload`),
    recordPath: path.join(stagingDir, `restore-job-${jobId}.json`)
  };
}

function restoreLockPath(stagingDir) {
  return path.join(stagingDir, RESTORE_LOCK_FILE);
}

// Multer StorageEngine (a plain object with _handleFile/_removeFile is all multer requires) that
// streams the incoming multipart file straight into a private, per-upload, exclusive-create
// (`wx`, mode 0600) scratch file while hashing it -- reusing stageFileToScratch() so the upload
// gets the exact same one-immutable-write, robust-cleanup-on-failure guarantees BW-01 built for
// export scratch files. The final job id is not known yet when the upload begins (multer runs
// ahead of the route handler that would mint it), so this writes to a randomly named `.tmp` file
// first; the route handler renames it to the job's own `restore-job-<id>.upload` path only once
// upload+hash have both actually succeeded, so a mid-upload crash always leaves an orphaned `.tmp`
// (always safe to delete, never mistaken for a real job) rather than a half-written "real" file.
function createRestoreUploadStorage({ stagingDir, cleanup = createMultipartCleanup(unlinkExportJobFile, 'backup:multipart-cleanup') }) {
  return {
    _handleFile(req, file, cb) {
      const tmpName = `restore-upload-${crypto.randomBytes(16).toString('hex')}.tmp`;
      const scratchPath = path.join(stagingDir, tmpName);
      retainMultipartFile(req, stageFileToScratch({ source: file.stream, scratchPath }).then(
        ({ size, sha256 }) => cb(null, { path: scratchPath, size, sha256 }),
        err => {
          // An aggregate from this helper means its owned file's unlink failed.
          // EEXIST without cleanup failure never grants ownership of that path.
          if (err instanceof AggregateError) cleanup.cleanup(scratchPath);
          cb(isRestoreDiskFullError(err) ? new RestoreDiskFullError(err.message) : err);
        }
      ));
    },
    _removeFile(req, file, cb) {
      cb(cleanup.cleanup(file.path) || null);
    }
  };
}

// Builds the multipart upload middleware for POST /api/backup/restore/jobs. Mirrors
// lib/services/backup.js's parseRestoreArchiveUpload error-translation shape (same 512 MB / 1
// file limit frozen in docs/backup-restore-semantics.md) but backs the upload with disk-based
// streaming storage instead of multer's in-memory storage, so the archive is never buffered whole
// in memory even once, let alone twice across a separate dry-run and apply upload. `storage` is
// injectable (defaulting to createRestoreUploadStorage({ stagingDir })) purely so a unit test can
// substitute a fake storage engine that fails on demand to exercise this function's own
// disk-full-vs-generic error-translation branches without needing a real full disk.
function createRestoreJobUploadMiddleware({ stagingDir, storage, runtimeLifecycle }) {
  const cleanup = createMultipartCleanup(unlinkExportJobFile, 'backup:multipart-cleanup');
  cleanup.register(runtimeLifecycle);
  const upload = multer({
    storage: storage || createRestoreUploadStorage({ stagingDir, cleanup }),
    limits: { fileSize: MAX_BACKUP_UPLOAD_BYTES, files: 1 }
  }).single('archive');
  return function parseRestoreJobUpload(req, res, next) {
    cleanup.register(req.runtimeLifecycle);
    return parseMultipart(upload, req, res, err => {
      if (!err) return next();
      if (err.code === RESTORE_DISK_FULL_CODE) {
        return res.status(500).json({ error: 'Restore upload failed because the disk is full.', code: RESTORE_DISK_FULL_CODE });
      }
      return res.status(400).json({
        error: err.code === 'LIMIT_FILE_SIZE'
          ? 'Backup archive is too large for a restore job upload.'
          : 'Failed to read backup archive upload.',
        code: err.code || 'RESTORE_JOB_UPLOAD_FAILED'
      });
    });
  };
}

// Atomically (temp-file-plus-rename) writes a restore job's durable JSON record, mode 0600. This
// -- not an in-memory Map entry -- is the durable restore-job index: a job written here is still
// discoverable (by sweepRestoreStagingDir(), below) after a full process restart.
function writeRestoreJobRecord(recordPath, record) {
  const tmpPath = `${recordPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, { flag: 'wx', mode: STAGED_FILE_MODE });
  const descriptor = fs.openSync(tmpPath, 'r');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
  fs.renameSync(tmpPath, recordPath);
  fsyncDirectory(fs, path.dirname(recordPath));
}

// Reads and parses a durable job record, tolerating a missing or corrupt file by returning null
// (treated as an orphan/unrecoverable record by sweepRestoreStagingDir(), never a thrown crash).
function readRestoreJobRecord(recordPath) {
  let raw;
  try {
    raw = fs.readFileSync(recordPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const record = JSON.parse(raw);
    if (record.registryPlan !== undefined && !isValidRegistryPlan(record.registryPlan)) return null;
    return record;
  } catch {
    return null;
  }
}

// The plan is deliberately small and strict: it is an immutable per-id CAS
// contract, not a snapshot of the registry (unrelated registry fields must be
// allowed to evolve while a restore is staged).
function isValidRegistryPlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) ||
      !Array.isArray(plan.repairIds) || !plan.expected || !plan.target ||
      !plan.targetRegistry || typeof plan.targetRegistry !== 'object' || Array.isArray(plan.targetRegistry) ||
      !plan.publication || typeof plan.publication !== 'object' || Array.isArray(plan.publication) ||
      typeof plan.publication.completed !== 'boolean' ||
      typeof plan.expected !== 'object' || typeof plan.target !== 'object') return false;
  const ids = Object.keys(plan.expected);
  if (ids.length !== plan.repairIds.length || [...new Set(plan.repairIds)].length !== ids.length ||
      plan.repairIds.some(id => typeof id !== 'string') || ids.some(id => !plan.repairIds.includes(id)) ||
      Object.keys(plan.target).sort().join('\0') !== ids.slice().sort().join('\0')) return false;
  const validExpectedEntry = entry => entry === null || (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.id === 'string');
  const validTargetEntry = entry => entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.id === 'string';
  const targetRegistryEntries = Array.isArray(plan.targetRegistry.terrariums) ? plan.targetRegistry.terrariums : [];
  const validTopLevel = plan.topLevel === undefined || (plan.topLevel && typeof plan.topLevel === 'object' && !Array.isArray(plan.topLevel) &&
    plan.topLevel.default_terrarium && plan.topLevel.target && typeof plan.topLevel.target === 'object' && !Array.isArray(plan.topLevel.target) &&
    plan.topLevel.target.default_terrarium &&
    typeof plan.topLevel.default_terrarium.exists === 'boolean' && typeof plan.topLevel.target.default_terrarium.exists === 'boolean');
  return validTopLevel && ids.every(id => validExpectedEntry(plan.expected[id]) && validTargetEntry(plan.target[id]) &&
    (plan.expected[id] === null || plan.expected[id].id === id) &&
    (plan.target[id] === null || plan.target[id].id === id) &&
    JSON.stringify(targetRegistryEntries.find(entry => entry.id === id) || null) === JSON.stringify(plan.target[id]));
}

function isValidRegistryRestoreAuth(auth) {
  return !!auth && typeof auth === 'object' && !Array.isArray(auth) &&
    Object.keys(auth).sort().join(',') === 'lockToken,mode,version' &&
    auth.version === 1 && typeof auth.lockToken === 'string' &&
    /^[a-f0-9]{48}$/.test(auth.lockToken) && ['additive', 'overwrite'].includes(auth.mode);
}

// A job's TTL is evaluated dynamically against its immutable createdAt timestamp using
// whatever ttlMs is configured NOW, mirroring backupExportJobTtlMs()'s live env re-read in
// lib/backup-export-jobs.js's sibling queue -- not a fixed expiresAt frozen into the record at
// creation time, so an operator can widen/narrow the TTL without needing to touch already-staged
// jobs.
function restoreJobExpired(record, now, ttlMs) {
  if (!record || !Number.isFinite(record.createdAt)) return false;
  return now - record.createdAt >= Math.max(0, ttlMs);
}

function restoreJobTtlMs(env = {}) {
  const raw = Number(env.BACKUP_RESTORE_JOB_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60 * 1000;
}

// Streams a file's bytes through SHA-256 without ever holding the whole file in memory, used to
// re-verify a staged upload's immutability (the recorded hash still matches the actual bytes on
// disk) at preview/apply time -- the same bounded-memory discipline BW-01 already applies to
// every archive read.
function hashFileAtPath(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

// Exclusive-create (`wx`) the single global apply lock. A lock already held by a DIFFERENT job
// throws RestoreLockedError (fail-closed: only that job's own resume/abort can clear it); a lock
// already held by the SAME job id is treated as an idempotent re-acquire (a resume after an
// in-process retry or a rehydrated post-restart resume), not a conflict.
function acquireRestoreLock(lockPath, jobId, operationToken) {
  const existing = readRestoreLock(lockPath);
  if (existing && existing.jobId !== jobId) {
    throw new RestoreLockedError(existing.jobId);
  }
  if (existing && existing.jobId === jobId) {
    if (!operationToken) return existing;
    if (existing.operationToken === operationToken && existing.pid === process.pid) return existing;
    let active = false;
    try { process.kill(existing.pid, 0); active = true; } catch (_) {}
    if (active) throw new RestoreLockedError(existing.jobId);
    releaseRestoreLock(lockPath, jobId, existing.token);
  }
  const lock = { jobId, pid: process.pid, token: crypto.randomBytes(24).toString('hex'),
    ...(operationToken ? { operationToken } : {}), startedAt: Date.now() };
  const descriptor = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, STAGED_FILE_MODE);
  try { fs.writeFileSync(descriptor, JSON.stringify(lock)); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  fsyncDirectory(fs, path.dirname(lockPath));
  return lock;
}

function readRestoreLock(lockPath) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function releaseRestoreLock(lockPath, expectedJobId, expectedToken) {
  let lock;
  try { lock = readRestoreLock(lockPath); }
  catch (error) {
    if (expectedJobId) throw error;
    return unlinkExportJobFile(lockPath);
  }
  if (!lock) return false;
  if (expectedJobId && lock.jobId !== expectedJobId) {
    throw Object.assign(new Error('Restore lock is owned by another job.'), { code: 'RESTORE_LOCKED', heldBy: lock.jobId });
  }
  if (expectedToken && lock.token !== expectedToken) {
    throw Object.assign(new Error('Restore lock token changed.'), { code: 'RESTORE_LOCKED', heldBy: lock.jobId });
  }
  const tombstone = `${lockPath}.releasing-${lock.jobId}-${process.pid}`;
  fs.renameSync(lockPath, tombstone);
  fsyncDirectory(fs, path.dirname(lockPath));
  fs.unlinkSync(tombstone);
  fsyncDirectory(fs, path.dirname(lockPath));
  return true;
}

// Removes a job's own upload and record files (best-effort, ENOENT-tolerant), used both by TTL
// cleanup and by an explicit abort.
function removeRestoreJobFiles(stagingDir, jobId) {
  const sidecar = path.join(stagingDir, `restore-protected-${jobId}.d`);
  try { fs.rmSync(sidecar, { recursive: true }); fsyncDirectory(fs, stagingDir); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  removeSettledRegistryRestoreJobFiles(stagingDir, jobId);
}

function removeSettledRegistryRestoreJobFiles(stagingDir, jobId) {
  const { uploadPath, recordPath } = restoreJobPaths(stagingDir, jobId);
  unlinkExportJobFile(uploadPath);
  fsyncDirectory(fs, stagingDir);
  unlinkExportJobFile(recordPath);
  fsyncDirectory(fs, stagingDir);
}

function validProtectedRecord(record, stagingDir) {
  if (record.continuityPlan !== undefined) {
    return record.continuityPlan && typeof record.continuityPlan === 'object' && !Array.isArray(record.continuityPlan) &&
      record.continuityPlan.archive_scope === 'keeper_continuity' &&
      /^[a-f0-9]{64}$/.test(record.continuityPlan.archive_sha256 || '') &&
      Number.isInteger(record.continuityPlan.event_count) && record.continuityPlan.event_count >= 0 &&
      record.continuityPlan.event_count <= 10000 && record.protectedPlan === undefined && record.protectedSidecar === undefined;
  }
  if (record.protectedPlan === undefined && record.protectedSidecar === undefined) return true;
  if (!record.protectedPlan || typeof record.protectedPlan !== 'object' || Array.isArray(record.protectedPlan) ||
      record.protectedPlan.version !== 1 || !/^[a-f0-9]{64}$/.test(record.protectedPlan.archive_sha256 || '') ||
      !record.protectedPlan.subject || typeof record.protectedPlan.subject.terrarium_id !== 'string' ||
      !record.protectedSidecar || typeof record.protectedSidecar !== 'object' || Array.isArray(record.protectedSidecar) ||
      record.protectedSidecar.name !== `restore-protected-${record.id}.d` ||
      !record.protectedSidecar.files || typeof record.protectedSidecar.files !== 'object' || Array.isArray(record.protectedSidecar.files)) return false;
  const sidecar = path.join(stagingDir, record.protectedSidecar.name);
  return fs.existsSync(sidecar) && fs.lstatSync(sidecar).isDirectory() && !fs.lstatSync(sidecar).isSymbolicLink();
}

function isValidTerminalSelectivePublication(record, id) {
  const manifest = record?.selectivePlan?.manifest;
  const registryPlan = record?.registryPlan;
  const result = record?.result;
  const filesWritten = record?.filesWritten;
  const registryUnchanged = registryPlan && registryPlan.repairIds.every(repairId =>
    JSON.stringify(registryPlan.expected[repairId]) === JSON.stringify(registryPlan.target[repairId])) &&
    (!registryPlan.topLevel || JSON.stringify(registryPlan.topLevel.default_terrarium) ===
      JSON.stringify(registryPlan.topLevel.target.default_terrarium));
  if (record?.id !== id || record.status !== 'applied' || !Number.isFinite(record.appliedAt) ||
      !/^[a-f0-9]{64}$/.test(record.sha256 || '') || record.selectivePlan?.archive_scope !== 'selective' ||
      manifest?.version !== 2 || manifest.archive_scope !== 'selective' || !Array.isArray(manifest.files) ||
      !Array.isArray(filesWritten) || !result || result.success !== true || result.job_id !== id ||
      result.archive_scope !== 'selective' || !Array.isArray(result.files_written) ||
      result.files_written.some(file => !filesWritten.includes(file)) ||
      (!registryPlan || (registryPlan.publication.completed !== true && !registryUnchanged)) ||
      record.protectedPlan || record.continuityPlan ||
      record.protectedLockToken !== undefined || record.protectedOperationToken !== undefined) return false;
  if (manifest.sensor_authority !== null && manifest.sensor_authority !== undefined) {
    const checkpoint = record.dlaCheckpoint;
    const authority = record.sensorAuthorityResult;
    return record.dlaPublished === true && checkpoint?.phase === 'published' &&
      checkpoint.recoveryId && checkpoint.dlaRoot === manifest.sensor_authority.dla_root &&
      checkpoint.recoveryId === record.recoveryId && authority?.dla_root === checkpoint.dlaRoot &&
      result.sensor_authority?.dla_root === checkpoint.dlaRoot && authority.status === 'dormant';
  }
  return true;
}

function recoverRegistryRestoreJob({
  id, record, recordPath, hasRecord, hasUpload, isLocked, lock, lockPath, stagingDir,
  preserveRegistryRestoreJobs, verifyRegistryRestoreTerminal, verifyRegistryRestoreAbortTerminal,
  verifySettledRegistryRestoreTerminal, now, ttlMs
}) {
  // An invalid registry plan makes the normal reader return null; still inspect the
  // parsed envelope for the typed marker before any orphan cleanup.
  let envelope = record;
  if (hasRecord && !record) {
    try { envelope = JSON.parse(fs.readFileSync(recordPath, 'utf8')); } catch (_) {}
  }
  const typed = preserveRegistryRestoreJobs.has(id) ||
    (!!envelope && typeof envelope === 'object' &&
      ['registryRestoreAuth', 'registryRestoreState', 'registryRestoreAbort']
        .some(key => Object.prototype.hasOwnProperty.call(envelope, key)));
  if (!typed) return null;

  let verified = false;
  if (isLocked && lock.operationToken === undefined && hasRecord && hasUpload && record &&
      isValidRegistryRestoreAuth(record.registryRestoreAuth) &&
      lock.token === record.registryRestoreAuth.lockToken &&
      validProtectedRecord(record, stagingDir) && isValidTerminalSelectivePublication(record, id)) {
    try { verified = verifyRegistryRestoreTerminal(record, lock) === true; } catch (_) {}
  }
  if (verified) {
    releaseRestoreLock(lockPath, id, lock.token);
    return { job: record, lock: null };
  }
  if (isLocked && lock.operationToken === undefined && hasRecord && hasUpload && record &&
      isValidRegistryRestoreAuth(record.registryRestoreAuth) &&
      lock.token === record.registryRestoreAuth.lockToken) {
    try { verified = verifyRegistryRestoreAbortTerminal(record, lock) === true; } catch (_) {}
    if (verified) {
      releaseRestoreLock(lockPath, id, lock.token);
      return { job: record, lock: null };
    }
  }
  if (!lock && record && !['applying', 'interrupted', 'aborting'].includes(record.status) &&
      restoreJobExpired(record, now, ttlMs)) {
    try { verified = verifySettledRegistryRestoreTerminal(record) === true; } catch (_) {}
    if (verified) {
      removeSettledRegistryRestoreJobFiles(stagingDir, id);
      return { job: null, lock };
    }
  }
  if (isLocked || !record || !hasUpload || !validProtectedRecord(record, stagingDir)) {
    return { job: {
      ...(record || {}), id, status: 'interrupted',
      error: { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED',
        message: 'Registry restore recovery evidence requires verification.' }
    }, lock };
  }
  return { job: record, lock };
}

// Restart/orphan handling and durable-index rehydration, run once at router construction time
// (mirroring sweepExportStagingDir()'s restart sweep). Unlike the export queue's in-memory-only
// jobs, a restore job's record is durable, so this sweep does not unconditionally erase everything
// matching the naming convention -- it rebuilds the in-memory job list FROM the surviving valid
// records instead, only ever deleting: (a) upload `.tmp` files an interrupted upload never
// finished renaming, (b) a record/upload whose counterpart is missing (an incomplete two-file
// "commit" from a crash between staging and recording), (c) a record parsed as corrupt JSON, and
// (d) any job past its TTL that is not currently protected by the apply lock. A job the lock
// references is rehydrated with status 'interrupted' regardless of its last recorded status or TTL,
// except when a protected, continuity, or fully journaled selective job durably proves terminal
// publication and exact ownership. In that post-commit/pre-release crash window the applied state
// remains terminal and its stale owned lock is released. Every other crash mid-apply fails closed
// until explicitly resumed or aborted.
function sweepRestoreStagingDir(stagingDir, {
  now = Date.now(), ttlMs = restoreJobTtlMs(),
  preserveRegistryRestoreJobs = new Set(), verifyRegistryRestoreTerminal = () => false,
  verifyRegistryRestoreAbortTerminal = () => false, verifySettledRegistryRestoreTerminal = () => false
} = {}) {
  let entries;
  try {
    entries = fs.readdirSync(stagingDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { jobs: [], lock: null };
    throw err;
  }
  const lockPath = restoreLockPath(stagingDir);
  let lock = readRestoreLock(lockPath);
  const recordIds = new Set();
  const uploadIds = new Set();
  const sidecarIds = new Set();
  for (const name of entries) {
    const recordMatch = RESTORE_JOB_RECORD_PATTERN.exec(name);
    if (recordMatch) recordIds.add(recordMatch[1]);
    const uploadMatch = RESTORE_JOB_UPLOAD_PATTERN.exec(name);
    if (uploadMatch) uploadIds.add(uploadMatch[1]);
    const sidecarMatch = /^restore-protected-([a-f0-9-]+)\.d$/.exec(name);
    if (sidecarMatch) sidecarIds.add(sidecarMatch[1]);
    if (RESTORE_UPLOAD_TMP_PATTERN.test(name) || RESTORE_JOB_RECORD_TMP_PATTERN.test(name)) {
      unlinkExportJobFile(path.join(stagingDir, name));
    }
  }
  const jobs = [];
  const jobIds = new Set([...recordIds, ...uploadIds, ...sidecarIds, ...preserveRegistryRestoreJobs]);
  if (lock && typeof lock.jobId === 'string') jobIds.add(lock.jobId);
  for (const id of jobIds) {
    const { recordPath } = restoreJobPaths(stagingDir, id);
    const hasRecord = recordIds.has(id);
    const hasUpload = uploadIds.has(id);
    const record = hasRecord ? readRestoreJobRecord(recordPath) : null;
    const isLocked = !!lock && lock.jobId === id;
    const registryRecovery = recoverRegistryRestoreJob({
      id, record, recordPath, hasRecord, hasUpload, isLocked, lock, lockPath, stagingDir,
      preserveRegistryRestoreJobs, verifyRegistryRestoreTerminal, verifyRegistryRestoreAbortTerminal,
      verifySettledRegistryRestoreTerminal, now, ttlMs
    });
    if (registryRecovery) {
      lock = registryRecovery.lock;
      if (registryRecovery.job) jobs.push(registryRecovery.job);
      continue;
    }
    const terminalProtectedPublication = isLocked && record?.status === 'applied' && record.protectedPlan &&
      record.protectedCheckpoint?.phase === 'publication' && record.result?.success === true;
    const terminalContinuityPublication = isLocked && record?.status === 'applied' && record.continuityPlan &&
      record.continuityCheckpoint?.phase === 'publication' && record.result?.success === true;
    const terminalSelectivePublication = isLocked && hasRecord && hasUpload && record &&
      validProtectedRecord(record, stagingDir) && isValidTerminalSelectivePublication(record, id);
    if (terminalProtectedPublication || terminalContinuityPublication || terminalSelectivePublication) {
      const recovered = { ...record };
      const ownsLiveLock = terminalContinuityPublication || (terminalSelectivePublication && lock.operationToken === undefined &&
        /^[a-f0-9]{48}$/.test(lock.token || '')) ||
        (isLocked && record.protectedLockToken === lock.token && record.protectedOperationToken === lock.operationToken);
      if (ownsLiveLock) {
        releaseRestoreLock(lockPath, id, lock.token);
        lock = null;
      }
      if (ownsLiveLock) {
        delete recovered.protectedLockToken;
        delete recovered.protectedOperationToken;
        delete recovered.protectedLockCleanupPending;
      } else {
        recovered.protectedLockCleanupPending = true;
      }
      writeRestoreJobRecord(recordPath, recovered);
      jobs.push(recovered);
      continue;
    }
    if (!hasRecord || !hasUpload || !record || !validProtectedRecord(record, stagingDir)) {
      if (isLocked) {
        // The lock may guard a partial restore even though its staged job cannot be resumed.
        // Keep it fail-closed, but expose an abortable recovery record rather than stranding it.
        jobs.push({
          ...record,
          id,
          status: 'interrupted',
          error: {
            code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED',
            message: 'Restore job staging is incomplete. Abort this job before starting another restore.'
          },
          recoveryAbortRequired: true
        });
        continue;
      }
      removeRestoreJobFiles(stagingDir, id);
      continue;
    }
    if (isLocked) {
      const recovered = { ...record, id, status: 'interrupted' };
      if (lock.operationToken && record?.protectedOperationToken !== lock.operationToken) {
        recovered.recoveryAbortRequired = true;
        recovered.error = { code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED', message: 'Protected restore ownership evidence is inconsistent.' };
      }
      delete recovered.protectedLockToken;
      jobs.push(recovered);
      continue;
    }
    if (restoreJobExpired(record, now, ttlMs)) {
      removeRestoreJobFiles(stagingDir, id);
      continue;
    }
    jobs.push(record);
  }
  return { jobs, lock };
}

module.exports = {
  RestoreDiskFullError,
  RestoreLockedError,
  isRestoreDiskFullError,
  resolveRestoreStagingDir,
  assertRestoreStagingDirSafe,
  ensureRestoreStagingDir,
  restoreJobPaths,
  restoreLockPath,
  createRestoreUploadStorage,
  createRestoreJobUploadMiddleware,
  writeRestoreJobRecord,
  readRestoreJobRecord,
  isValidRegistryPlan,
  isValidRegistryRestoreAuth,
  restoreJobExpired,
  restoreJobTtlMs,
  hashFileAtPath,
  acquireRestoreLock,
  readRestoreLock,
  releaseRestoreLock,
  removeRestoreJobFiles,
  removeSettledRegistryRestoreJobFiles,
  sweepRestoreStagingDir
};
