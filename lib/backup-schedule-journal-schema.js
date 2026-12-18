'use strict';

// Host-safe, built-ins-only schema and private-file helpers shared by the
// runtime schedule journal, Compose preflight, and fresh-install initializer.

const JOURNAL_FILE = '.backup-schedule-journal.json';
const JOURNAL_TEMP = '.backup-schedule-journal.json.tmp';
const RESTORE_FENCE_FILE = '.backup-schedule.restore-fenced';
const RECONCILE_LOCK_ID = '00000000-0000-4000-8000-000000000000';
const JOURNAL_VERSION = 1;
const MAX_HISTORY_RUNS = 90;
const MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const FLOCK_TIMEOUT_MS = 2000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Z0-9_]{1,80}$/;
const DEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LEAF = /^[A-Za-z0-9._-]{1,128}$/;
const RUN_ID_HEX = /^[0-9a-f]{32}$/;

const TRIGGERS = new Set(['scheduled', 'startup_catchup', 'retry', 'manual_test']);
const CYCLE_PHASES = new Set(['preflight', 'track1_export', 'track1_publish', 'track2_camera', 'committing']);
const TERMINAL_STATUSES = new Set(['verified', 'failed', 'interrupted', 'cancelled']);
const TRACK1_STATUSES = new Set(['pending', 'running', 'verified', 'failed', 'cancelled', 'interrupted']);
const TRACK1_PHASES = new Set([
  'pending', 'exporting', 'temp-create-intent', 'temp-owned',
  'publication-intent', 'verified', 'failed', 'cancelled', 'interrupted'
]);
const TRACK2_STATUSES = new Set(['pending', 'running', 'verified', 'failed', 'cancelled', 'interrupted']);
const RISK_CONDITIONS = new Set(['same-filesystem', 'different-filesystem-unverified', 'unknown']);
const CAMERA_MODES = new Set(['full', 'bind', 'incremental']);

const TRACK1_FIELDS = Object.freeze([
  'status', 'phase', 'attemptId', 'destinationId', 'archiveLeaf', 'archiveTempLeaf', 'receiptLeaf',
  'sha256', 'bytes', 'generatedAt', 'sensorSnapshotTime', 'verifiedAt', 'riskCondition',
  'independence', 'errorCode'
]);
const TRACK2_FIELDS = Object.freeze([
  'status', 'runId', 'mode', 'files', 'bytes', 'transferredFiles', 'transferredBytes',
  'reusedFiles', 'manifestSha256', 'inventoryIso', 'publishedSeq', 'errorCode'
]);
const VERIFIED_FIELDS = Object.freeze([
  'cycleId', 'attemptId', 'scheduleDay', 'startedAt', 'completedAt',
  'cutoff', 'track1Cutoff', 'track2Cutoff', 'trackSkewSeconds',
  'encryption', 'appCaptureMode', 'mediaCaptureMode', 'track1', 'track2'
]);
const ACTIVE_FIELDS = Object.freeze([
  'cycleId', 'attemptId', 'scheduleDay', 'trigger', 'status', 'phase',
  'startedAt', 'updatedAt', 'track1', 'track2'
]);
const RUN_FIELDS = Object.freeze([
  'cycleId', 'attemptId', 'scheduleDay', 'trigger', 'status', 'startedAt', 'endedAt',
  'cutoff', 'track1Cutoff', 'track2Cutoff', 'trackSkewSeconds', 'errorCode', 'track1', 'track2'
]);
const RETRY_FIELDS = Object.freeze([
  'scheduleDay', 'attemptsForDay', 'nextRetryAt', 'terminalForDay', 'lastErrorCode', 'updatedAt'
]);
const LATCH_FIELDS = Object.freeze(['scheduleDay', 'attemptId', 'code', 'latchedAt']);
const STATE_FIELDS = Object.freeze([
  'version', 'rootIdentity', 'latestVerifiedCycle', 'activeCycle',
  'retryState', 'reconciliationLatched', 'restoreFenced', 'runs'
]);
const LOCK_FIELDS = Object.freeze(['version', 'pid', 'hostname', 'cycleId', 'attemptId', 'acquiredAt']);

function journalError(code = 'BACKUP_SCHEDULE_JOURNAL_UNAVAILABLE', message = 'Backup schedule journal is unavailable.') {
  return Object.assign(new Error(message), { code });
}

function exactRecord(value, fields) {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field))
  );
}

function isNonNegInt(value) { return Number.isSafeInteger(value) && value >= 0; }
function isPosInt(value) { return Number.isSafeInteger(value) && value > 0; }
function isIso(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
function isNullable(value, check) { return value === null || check(value); }
function isRegex(re) { return value => typeof value === 'string' && re.test(value); }
const isUuid = isRegex(UUID);
const isSha256 = isRegex(SHA256);
const isDay = isRegex(DAY);
const isCode = isRegex(CODE);
const isDestId = isRegex(DEST_ID);
const isLeaf = isRegex(LEAF);
const isRunIdHex = isRegex(RUN_ID_HEX);

function createEmptyTrack1(attemptId) {
  if (!isUuid(attemptId)) throw journalError('BACKUP_SCHEDULE_JOURNAL_INVALID', 'Invalid Track 1 attemptId.');
  return Object.freeze({
    status: 'pending', phase: 'pending', attemptId, destinationId: null,
    archiveLeaf: null, archiveTempLeaf: null, receiptLeaf: null,
    sha256: null, bytes: null, generatedAt: null, sensorSnapshotTime: null,
    verifiedAt: null, riskCondition: null, independence: 'unverified', errorCode: null
  });
}

function createEmptyTrack2() {
  return Object.freeze({
    status: 'pending', runId: null, mode: null, files: null, bytes: null,
    transferredFiles: null, transferredBytes: null, reusedFiles: null,
    manifestSha256: null, inventoryIso: null, publishedSeq: null, errorCode: null
  });
}

function validRootIdentity(value, uid) {
  return exactRecord(value, ['dev', 'ino', 'uid', 'mode']) &&
    isNonNegInt(value.dev) && isPosInt(value.ino) &&
    value.uid === uid && value.mode === 0o700;
}

function sameRootIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode);
}

function sameFileIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && (left.mode & 0o7777) === (right.mode & 0o7777) &&
    left.nlink === right.nlink && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs);
}

function validateTrack1(value, requireVerified = false) {
  if (!exactRecord(value, TRACK1_FIELDS) || !TRACK1_STATUSES.has(value.status) ||
      !TRACK1_PHASES.has(value.phase) || !isUuid(value.attemptId) ||
      !isNullable(value.destinationId, isDestId) || !isNullable(value.archiveLeaf, isLeaf) ||
      !isNullable(value.archiveTempLeaf, isLeaf) || !isNullable(value.receiptLeaf, isLeaf) ||
      !isNullable(value.sha256, isSha256) || !isNullable(value.bytes, isPosInt) ||
      !isNullable(value.generatedAt, isIso) || !isNullable(value.sensorSnapshotTime, isIso) ||
      !isNullable(value.verifiedAt, isIso) ||
      !isNullable(value.riskCondition, v => RISK_CONDITIONS.has(v)) ||
      value.independence !== 'unverified' || !isNullable(value.errorCode, isCode)) return null;
  if (requireVerified && (
    value.status !== 'verified' || value.phase !== 'verified' || value.errorCode !== null ||
    !value.destinationId || !value.archiveLeaf || !value.receiptLeaf || !value.sha256 ||
    !value.bytes || !value.generatedAt || !value.verifiedAt || !value.riskCondition
  )) return null;
  return Object.freeze({ ...value });
}

function validateTrack2(value, requireVerified = false) {
  if (!exactRecord(value, TRACK2_FIELDS) || !TRACK2_STATUSES.has(value.status) ||
      !isNullable(value.runId, isRunIdHex) || !isNullable(value.mode, v => CAMERA_MODES.has(v)) ||
      !isNullable(value.files, isNonNegInt) || !isNullable(value.bytes, isNonNegInt) ||
      !isNullable(value.transferredFiles, isNonNegInt) || !isNullable(value.transferredBytes, isNonNegInt) ||
      !isNullable(value.reusedFiles, isNonNegInt) || !isNullable(value.manifestSha256, isSha256) ||
      !isNullable(value.inventoryIso, isIso) || !isNullable(value.publishedSeq, isPosInt) ||
      !isNullable(value.errorCode, isCode)) return null;
  if (requireVerified && (
    value.status !== 'verified' || value.errorCode !== null || !value.runId || !value.mode ||
    value.files === null || value.bytes === null || value.transferredFiles === null ||
    value.transferredBytes === null || value.reusedFiles === null ||
    !value.manifestSha256 || !value.inventoryIso || value.publishedSeq === null
  )) return null;
  return Object.freeze({ ...value });
}

function validateVerifiedCycle(value) {
  if (value === null) return null;
  if (!exactRecord(value, VERIFIED_FIELDS) || !isUuid(value.cycleId) || !isUuid(value.attemptId) ||
      !isDay(value.scheduleDay) || !isNonNegInt(value.startedAt) || !isNonNegInt(value.completedAt) ||
      value.completedAt < value.startedAt || !isIso(value.cutoff) || !isIso(value.track1Cutoff) ||
      !isIso(value.track2Cutoff) || !isNonNegInt(value.trackSkewSeconds) ||
      value.encryption !== 'plain' || value.appCaptureMode !== 'full-selective-v2-dla' ||
      value.mediaCaptureMode !== 'incremental-c13') return undefined;
  const track1 = validateTrack1(value.track1, true);
  const track2 = validateTrack2(value.track2, true);
  if (!track1 || !track2 || track1.attemptId !== value.attemptId) return undefined;
  return Object.freeze({ ...value, track1, track2 });
}

function validateActiveCycle(value) {
  if (value === null) return null;
  if (!exactRecord(value, ACTIVE_FIELDS) || !isUuid(value.cycleId) || !isUuid(value.attemptId) ||
      !isDay(value.scheduleDay) || !TRIGGERS.has(value.trigger) || value.status !== 'running' ||
      !CYCLE_PHASES.has(value.phase) || !isNonNegInt(value.startedAt) || !isNonNegInt(value.updatedAt) ||
      value.updatedAt < value.startedAt) return undefined;
  const track1 = validateTrack1(value.track1, false);
  const track2 = validateTrack2(value.track2, false);
  if (!track1 || !track2) return undefined;
  return Object.freeze({ ...value, track1, track2 });
}

function validateRunEntry(value) {
  if (!exactRecord(value, RUN_FIELDS) || !isUuid(value.cycleId) || !isUuid(value.attemptId) ||
      !isDay(value.scheduleDay) || !TRIGGERS.has(value.trigger) || !TERMINAL_STATUSES.has(value.status) ||
      !isNonNegInt(value.startedAt) || !isNonNegInt(value.endedAt) || value.endedAt < value.startedAt ||
      !isNullable(value.cutoff, isIso) || !isNullable(value.track1Cutoff, isIso) ||
      !isNullable(value.track2Cutoff, isIso) || !isNullable(value.trackSkewSeconds, isNonNegInt) ||
      !isNullable(value.errorCode, isCode)) return null;
  const verified = value.status === 'verified';
  const track1 = validateTrack1(value.track1, verified);
  const track2 = validateTrack2(value.track2, verified);
  if (!track1 || !track2) return null;
  return Object.freeze({ ...value, track1, track2 });
}

function validateRetryState(value) {
  if (value === null) return null;
  if (!exactRecord(value, RETRY_FIELDS) || !isDay(value.scheduleDay) || !isPosInt(value.attemptsForDay) ||
      !isNullable(value.nextRetryAt, isNonNegInt) || typeof value.terminalForDay !== 'boolean' ||
      !isCode(value.lastErrorCode) || !isNonNegInt(value.updatedAt)) return undefined;
  return Object.freeze({ ...value });
}

function validateLatch(value) {
  if (value === null) return null;
  if (!exactRecord(value, LATCH_FIELDS) || !isDay(value.scheduleDay) ||
      !isNullable(value.attemptId, isUuid) || !isCode(value.code) || !isNonNegInt(value.latchedAt)) {
    return undefined;
  }
  return Object.freeze({ ...value });
}

function validateState(value, uid) {
  if (!exactRecord(value, STATE_FIELDS) || value.version !== JOURNAL_VERSION ||
      !validRootIdentity(value.rootIdentity, uid) || typeof value.restoreFenced !== 'boolean' ||
      !Array.isArray(value.runs) || value.runs.length > MAX_HISTORY_RUNS) return null;
  const latestVerifiedCycle = validateVerifiedCycle(value.latestVerifiedCycle);
  const activeCycle = validateActiveCycle(value.activeCycle);
  const retryState = validateRetryState(value.retryState);
  const reconciliationLatched = validateLatch(value.reconciliationLatched);
  if (latestVerifiedCycle === undefined || activeCycle === undefined ||
      retryState === undefined || reconciliationLatched === undefined) return null;
  const runs = [];
  for (const item of value.runs) {
    const validated = validateRunEntry(item);
    if (!validated) return null;
    runs.push(validated);
  }
  return Object.freeze({
    version: JOURNAL_VERSION,
    rootIdentity: Object.freeze({ ...value.rootIdentity }),
    latestVerifiedCycle,
    activeCycle,
    retryState,
    reconciliationLatched,
    restoreFenced: value.restoreFenced,
    runs: Object.freeze(runs)
  });
}

function validateLockRecord(value) {
  if (!exactRecord(value, LOCK_FIELDS) || value.version !== 1 || !isPosInt(value.pid) ||
      typeof value.hostname !== 'string' || value.hostname.length === 0 || value.hostname.length > 255 ||
      !isUuid(value.cycleId) || !isUuid(value.attemptId) || !isNonNegInt(value.acquiredAt)) return null;
  return Object.freeze({ ...value });
}

function readExactPrivateFile(fsImpl, filePath, uid, maxBytes, errorCode) {
  const pathStat = fsImpl.lstatSync(filePath);
  if (!pathStat.isFile() || pathStat.uid !== uid || (pathStat.mode & 0o7777) !== 0o600 ||
      pathStat.nlink !== 1 || !isPosInt(pathStat.size) || pathStat.size > maxBytes) {
    throw journalError(errorCode);
  }
  const fd = fsImpl.openSync(filePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW |
    fsImpl.constants.O_CLOEXEC | (fsImpl.constants.O_NONBLOCK || 0));
  try {
    const initial = fsImpl.fstatSync(fd);
    if (!initial.isFile() || !sameFileIdentity(initial, pathStat)) throw journalError(errorCode);
    const bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fsImpl.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(read) || read <= 0 || read > bytes.length - offset) throw journalError(errorCode);
      offset += read;
    }
    const final = fsImpl.fstatSync(fd);
    const finalPath = fsImpl.lstatSync(filePath);
    if (!sameFileIdentity(initial, final) || !sameFileIdentity(initial, finalPath)) throw journalError(errorCode);
    return { bytes, stat: initial };
  } finally {
    fsImpl.closeSync(fd);
  }
}

function closePinnedRoot(fsImpl, root) {
  if (!root || root.fd === undefined) return;
  const fd = root.fd;
  root.fd = undefined;
  fsImpl.closeSync(fd);
}

module.exports = Object.freeze({
  JOURNAL_FILE, JOURNAL_TEMP, RESTORE_FENCE_FILE, RECONCILE_LOCK_ID, JOURNAL_VERSION,
  MAX_HISTORY_RUNS, MAX_JOURNAL_BYTES, FLOCK_TIMEOUT_MS,
  journalError,
  createEmptyTrack1, createEmptyTrack2, sameRootIdentity,
  validateTrack1, validateTrack2, validateState, validateLockRecord,
  readExactPrivateFile, closePinnedRoot
});
