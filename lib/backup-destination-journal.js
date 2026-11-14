'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { openPrivateStagingRoot, assertRootPlacement } = require('./backup-managed-export-staging');
const { inspectSourceFamily, sourceReleaseFamilyKey } = require('./backup-destination-source-fences');

const INDEX_FILE = '.backup-destination-journal.json';
const TEMP_FILE = `${INDEX_FILE}.tmp`;
const INDEX_VERSION = 1;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_ATTEMPTS = 2048;
const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STATUSES = new Set(['accepted', 'copying', 'verifying', 'completion-uncertain',
  'cancel-requested', 'cancelled', 'verified', 'failed', 'reconciliation-required']);
const PHASES = new Set(['accepted', 'source-acquired', 'temp-create-intent', 'temp-owned',
  'copying', 'readback', 'publication-intent', 'published', 'receipt-published',
  'complete', 'cancel-requested', 'cancelled', 'failed', 'reconciliation-required']);
const ORDERED_PHASES = Object.freeze(['accepted', 'source-acquired', 'temp-create-intent', 'temp-owned',
  'copying', 'readback', 'publication-intent', 'published', 'receipt-published', 'complete']);
const PROGRESS_PHASES = new Set([...ORDERED_PHASES, 'cancel-requested', 'cancelled', 'failed']);
const TERMINAL_STATUSES = new Set(['verified', 'failed', 'cancelled']);
const PHASE_INDEX = new Map(ORDERED_PHASES.map((phase, index) => [phase, index]));
const RECEIPT_LIMIT = 8 * 1024;
const ATTEMPT_FIELDS = Object.freeze([
  'attemptId', 'idempotencyKey', 'requestFingerprint', 'destinationId', 'destinationLabel',
  'destinationKind', 'configRevision', 'sourceJobId', 'sourceSha256', 'sourceBytes',
  'sourceFormatVersion', 'sourceKind', 'sourceSelection', 'sourceIdentity', 'destinationIdentity',
  'riskAcknowledged', 'riskCondition', 'status', 'phase', 'resumePhase', 'sourceHold',
  'createdAt', 'updatedAt', 'verifiedAt',
  'tempIdentity', 'publishedIdentity', 'receiptIdentity', 'copiedBytes', 'outputSha256',
  'outputBytes', 'errorCode'
]);
const MUTABLE_FIELDS = new Set(['status', 'phase', 'updatedAt', 'tempIdentity', 'publishedIdentity',
  'receiptIdentity', 'copiedBytes', 'outputSha256', 'outputBytes', 'errorCode', 'sourceHold', 'verifiedAt']);

function journalError() { return Object.assign(new Error('Backup destination evidence is unavailable.'), { code: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }); }

function exactRecord(value, fields) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field)));
}
function validFileIdentity(value, optional) {
  if (optional && value === null) return true;
  return exactRecord(value, ['dev', 'ino', 'uid', 'mode', 'nlink', 'size']) &&
    ['dev', 'ino', 'uid', 'mode', 'nlink', 'size'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    value.ino > 0 && value.uid === process.getuid() && value.mode === 0o600 && value.nlink === 1;
}
function validSourceIdentity(value) {
  const fields = ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs'];
  return exactRecord(value, fields) && fields.slice(0, 6).every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    Number.isFinite(value.mtimeMs) && value.mtimeMs >= 0 && Number.isFinite(value.ctimeMs) && value.ctimeMs >= 0 &&
    value.ino > 0 && value.uid === process.getuid() && value.nlink === 1 && value.mode === 0o600 && value.size > 0;
}
function validDestinationIdentity(value) {
  return exactRecord(value, ['dev', 'ino', 'uid', 'mode', 'mountFingerprint']) &&
    ['dev', 'ino', 'uid', 'mode'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    value.ino > 0 && value.uid === process.getuid() && value.mode === 0o700 &&
    (value.mountFingerprint === null || (typeof value.mountFingerprint === 'string' && DIGEST.test(value.mountFingerprint)));
}
function validSelection(value) {
  if (value === null) return true;
  const fields = ['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision'];
  return exactRecord(value, fields) && value.mode === 'managed-key' && UUID.test(value.modelId) &&
    UUID.test(value.keyId) && DIGEST.test(value.fingerprint) &&
    Number.isSafeInteger(value.expectedRevision) && value.expectedRevision >= 0;
}
function validStatusPhase(attempt) {
  const { status, phase } = attempt;
  if (!STATUSES.has(status) || !PHASES.has(phase)) return false;
  if (status === 'accepted') return ['accepted', 'source-acquired'].includes(phase);
  if (status === 'copying') return ['source-acquired', 'temp-create-intent', 'temp-owned', 'copying'].includes(phase);
  if (status === 'verifying') return ['readback', 'publication-intent', 'published', 'receipt-published'].includes(phase);
  if (status === 'completion-uncertain') {
    return [...ORDERED_PHASES.slice(0, -1), 'cancel-requested'].includes(phase);
  }
  if (status === 'cancel-requested') return phase === 'cancel-requested';
  if (status === 'cancelled') return phase === 'cancelled';
  if (status === 'verified') return phase === 'complete';
  if (status === 'failed') return phase === 'failed';
  return status === 'reconciliation-required' && phase === 'reconciliation-required';
}
function validPhaseEvidence(attempt) {
  const { sourceBytes, copiedBytes, sourceSha256, outputSha256, outputBytes, verifiedAt, resumePhase,
    tempIdentity, publishedIdentity, receiptIdentity, destinationIdentity } = attempt;
  const phase = attempt.phase === 'reconciliation-required' ? resumePhase : attempt.phase;
  if (copiedBytes > sourceBytes || (outputSha256 === null) !== (outputBytes === null)) return false;
  if ((receiptIdentity === null) !== (verifiedAt === null) ||
      (verifiedAt !== null && (!Number.isSafeInteger(verifiedAt) || verifiedAt < 0))) return false;
  if (tempIdentity && (tempIdentity.dev !== destinationIdentity.dev || tempIdentity.size > sourceBytes)) return false;
  if (['temp-owned', 'copying', 'readback', 'publication-intent'].includes(phase) && !tempIdentity) return false;
  if (['readback', 'publication-intent', 'published', 'receipt-published', 'complete'].includes(phase) &&
      copiedBytes !== sourceBytes) return false;
  if (['publication-intent', 'published', 'receipt-published', 'complete'].includes(phase) &&
      (outputSha256 !== sourceSha256 || outputBytes !== sourceBytes)) return false;
  if (['published', 'receipt-published', 'complete'].includes(phase) &&
      (!publishedIdentity || publishedIdentity.size !== sourceBytes || publishedIdentity.dev !== destinationIdentity.dev)) return false;
  if (['receipt-published', 'complete'].includes(phase) &&
      (!receiptIdentity || receiptIdentity.dev !== destinationIdentity.dev || receiptIdentity.size <= 0 ||
       receiptIdentity.size > RECEIPT_LIMIT)) return false;
  if (phase === 'complete' && tempIdentity !== null) return false;
  if (phase === 'failed' || phase === 'cancelled') {
    if (tempIdentity !== null || publishedIdentity !== null || receiptIdentity !== null || verifiedAt !== null ||
        outputSha256 !== null || outputBytes !== null || resumePhase !== phase) return false;
  }
  return true;
}
function copyAttempt(attempt) {
  return Object.freeze({ ...attempt,
    sourceSelection: attempt.sourceSelection ? Object.freeze({ ...attempt.sourceSelection }) : null,
    sourceIdentity: Object.freeze({ ...attempt.sourceIdentity }),
    destinationIdentity: Object.freeze({ ...attempt.destinationIdentity }),
    tempIdentity: attempt.tempIdentity ? Object.freeze({ ...attempt.tempIdentity }) : null,
    publishedIdentity: attempt.publishedIdentity ? Object.freeze({ ...attempt.publishedIdentity }) : null,
    receiptIdentity: attempt.receiptIdentity ? Object.freeze({ ...attempt.receiptIdentity }) : null });
}
function validateAttempt(value) {
  if (!exactRecord(value, ATTEMPT_FIELDS) || !UUID.test(value.attemptId) || !UUID.test(value.idempotencyKey) ||
      !DIGEST.test(value.requestFingerprint) || typeof value.destinationId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(value.destinationId) || typeof value.destinationLabel !== 'string' ||
      value.destinationLabel.length < 1 || value.destinationLabel.length > 120 ||
      !['local', 'mounted'].includes(value.destinationKind) || !DIGEST.test(value.configRevision) ||
      !UUID.test(value.sourceJobId) || !DIGEST.test(value.sourceSha256) ||
      !Number.isSafeInteger(value.sourceBytes) || value.sourceBytes <= 0 || value.sourceFormatVersion !== 2 ||
       !['plain', 'managed'].includes(value.sourceKind) || !validSelection(value.sourceSelection) ||
       (value.sourceKind === 'managed') !== (value.sourceSelection !== null) ||
        !validSourceIdentity(value.sourceIdentity) || !validDestinationIdentity(value.destinationIdentity) ||
        value.riskAcknowledged !== true || !['same-filesystem', 'different-filesystem-unverified', 'unknown'].includes(value.riskCondition) ||
        typeof value.sourceHold !== 'boolean' || !PROGRESS_PHASES.has(value.resumePhase) ||
        !(value.verifiedAt === null || (Number.isSafeInteger(value.verifiedAt) && value.verifiedAt >= 0)) ||
        !Number.isSafeInteger(value.createdAt) || value.createdAt < 0 ||
      !Number.isSafeInteger(value.updatedAt) || value.updatedAt < value.createdAt ||
      !validFileIdentity(value.tempIdentity, true) || !validFileIdentity(value.publishedIdentity, true) ||
      !validFileIdentity(value.receiptIdentity, true) || !Number.isSafeInteger(value.copiedBytes) ||
      value.copiedBytes < 0 || !(value.outputSha256 === null || (typeof value.outputSha256 === 'string' && DIGEST.test(value.outputSha256))) ||
      !(value.outputBytes === null || (Number.isSafeInteger(value.outputBytes) && value.outputBytes >= 0)) ||
      !(value.errorCode === null || (typeof value.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.errorCode)))) return null;
  if (value.phase !== 'reconciliation-required' && value.resumePhase !== value.phase) return null;
  if (value.sourceIdentity.size !== value.sourceBytes || !validStatusPhase(value) || !validPhaseEvidence(value)) return null;
  if (value.sourceHold === false && !sourceReleaseAllowed(value)) return null;
  return copyAttempt(value);
}
function validateIndex(value) {
  if (!exactRecord(value, ['version', 'rootIdentity', 'attempts']) || value.version !== INDEX_VERSION ||
      !validRootIdentity(value.rootIdentity) ||
      !Array.isArray(value.attempts) || value.attempts.length > MAX_ATTEMPTS) return null;
  const attempts = [];
  const ids = new Set();
  const keys = new Set();
  for (const raw of value.attempts) {
    const attempt = validateAttempt(raw);
    if (!attempt || ids.has(attempt.attemptId) || keys.has(attempt.idempotencyKey)) return null;
    ids.add(attempt.attemptId);
    keys.add(attempt.idempotencyKey);
    attempts.push(attempt);
  }
  return Object.freeze({ version: INDEX_VERSION,
    rootIdentity: Object.freeze({ ...value.rootIdentity }),
    attempts: Object.freeze(attempts) });
}
function statIdentity(stat) {
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}
function sameFileObject(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid &&
    (left.mode & 0o7777) === (right.mode & 0o7777) && left.nlink === right.nlink;
}
function validRootIdentity(value) {
  return exactRecord(value, ['dev', 'ino', 'uid', 'mode']) &&
    ['dev', 'ino', 'uid', 'mode'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    value.ino > 0 && value.uid === process.getuid() && value.mode === 0o700;
}
function sameRootIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode);
}
function sameFileState(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid &&
    (left.mode & 0o7777) === (right.mode & 0o7777) && left.nlink === right.nlink &&
    left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}
function readPrivateIndex(fsImpl, root) {
  const indexPath = `/proc/self/fd/${root.fd}/${INDEX_FILE}`;
  const tempPath = `/proc/self/fd/${root.fd}/${TEMP_FILE}`;
  let tempStat;
  try { tempStat = fsImpl.lstatSync(tempPath); }
  catch (error) { if (error?.code !== 'ENOENT') throw journalError(); }
  if (tempStat) throw journalError();
  let pathStat;
  try { pathStat = fsImpl.lstatSync(indexPath); }
  catch (error) {
    if (error?.code === 'ENOENT') return { state: { version: INDEX_VERSION,
      rootIdentity: Object.freeze({ ...root.identity }), attempts: [] }, identity: null };
    throw journalError();
  }
  if (!pathStat.isFile() || pathStat.uid !== process.getuid() || (pathStat.mode & 0o7777) !== 0o600 ||
      pathStat.nlink !== 1 || !Number.isSafeInteger(pathStat.size) || pathStat.size <= 0 || pathStat.size > MAX_INDEX_BYTES) {
    throw journalError();
  }
  let fd;
  let bytes;
  try {
    fd = fsImpl.openSync(indexPath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC);
    const initial = fsImpl.fstatSync(fd);
    if (!sameFileState(initial, pathStat)) throw journalError();
    bytes = Buffer.alloc(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fsImpl.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(read) || read <= 0 || read > bytes.length - offset) throw journalError();
      offset += read;
    }
    const final = fsImpl.fstatSync(fd);
    const finalPath = fsImpl.lstatSync(indexPath);
    if (!sameFileState(initial, final) || !sameFileState(initial, finalPath)) throw journalError();
    const parsed = JSON.parse(bytes.toString('utf8'));
    const state = validateIndex(parsed);
    if (!state || state.rootIdentity.dev !== root.identity.dev ||
        state.rootIdentity.ino !== root.identity.ino || state.rootIdentity.uid !== root.identity.uid ||
        state.rootIdentity.mode !== root.identity.mode ||
        !Buffer.from(`${JSON.stringify(state)}\n`, 'utf8').equals(bytes)) throw journalError();
    const identity = statIdentity(initial);
    const closing = fd;
    fd = undefined;
    fsImpl.closeSync(closing);
    assertRootPlacement(fsImpl, root);
    return { state, identity };
  } catch (error) {
    if (error?.code === 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE') throw error;
    throw journalError();
  } finally {
    bytes?.fill(0);
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { throw journalError(); }
    }
  }
}

function openRootIfPresent(fsImpl, pathImpl, stagingDir) {
  try { fsImpl.lstatSync(stagingDir); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw journalError(); }
  try { return openPrivateStagingRoot(fsImpl, pathImpl, stagingDir, false); }
  catch (_) { throw journalError(); }
}

function persistIndex(fsImpl, pathImpl, stagingDir, currentIdentity, nextState) {
  let root;
  let fd;
  let bytes;
  let tempIdentity;
  let ownedTemp = false;
  try {
    root = openPrivateStagingRoot(fsImpl, pathImpl, stagingDir, false);
    if (!sameRootIdentity(root.identity, nextState.rootIdentity)) throw journalError();
    const indexPath = `/proc/self/fd/${root.fd}/${INDEX_FILE}`;
    const tempPath = `/proc/self/fd/${root.fd}/${TEMP_FILE}`;
    let current;
    try { current = fsImpl.lstatSync(indexPath); }
    catch (error) { if (error?.code !== 'ENOENT') throw journalError(); }
    if (currentIdentity === null ? Boolean(current) : !current || !sameFileState(current, currentIdentity)) throw journalError();
    try { fsImpl.lstatSync(tempPath); throw journalError(); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    bytes = Buffer.from(`${JSON.stringify(nextState)}\n`, 'utf8');
    if (bytes.length > MAX_INDEX_BYTES) throw journalError();
    fd = fsImpl.openSync(tempPath, fsImpl.constants.O_WRONLY | fsImpl.constants.O_CREAT |
      fsImpl.constants.O_EXCL | fsImpl.constants.O_NOFOLLOW | fsImpl.constants.O_CLOEXEC, 0o600);
    ownedTemp = true;
    const opened = fsImpl.fstatSync(fd);
    tempIdentity = statIdentity(opened);
    let offset = 0;
    while (offset < bytes.length) {
      const written = fsImpl.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(written) || written <= 0 || written > bytes.length - offset) throw journalError();
      offset += written;
    }
    fsImpl.fsyncSync(fd);
    const final = fsImpl.fstatSync(fd);
    if (!sameFileObject(opened, final) || final.size !== bytes.length) throw journalError();
    tempIdentity = statIdentity(final);
    const closing = fd;
    fd = undefined;
    fsImpl.closeSync(closing);
    assertRootPlacement(fsImpl, root);
    if (currentIdentity === null) {
      try { fsImpl.lstatSync(indexPath); throw journalError(); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    } else {
      current = fsImpl.lstatSync(indexPath);
      if (!sameFileState(current, currentIdentity)) throw journalError();
    }
    const tempCurrent = fsImpl.lstatSync(tempPath);
    if (!sameFileState(tempCurrent, final) || !sameFileState(tempCurrent, tempIdentity)) throw journalError();
    fsImpl.renameSync(tempPath, indexPath);
    ownedTemp = false;
    fsImpl.fsyncSync(root.fd);
    const persisted = fsImpl.lstatSync(indexPath);
    if (!persisted.isFile() || persisted.uid !== process.getuid() || (persisted.mode & 0o7777) !== 0o600 ||
        persisted.nlink !== 1 || persisted.size !== bytes.length) throw journalError();
    assertRootPlacement(fsImpl, root);
    const persistedIdentity = statIdentity(persisted);
    const readback = readPrivateIndex(fsImpl, root);
    if (!readback.identity || JSON.stringify(readback.state) !== JSON.stringify(nextState) ||
        !sameFileObject(readback.identity, persistedIdentity) || readback.identity.size !== bytes.length) {
      throw journalError();
    }
    return readback.identity;
  } catch (error) {
    let cleanupFailed = false;
    if (fd !== undefined) {
      const closing = fd;
      fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { cleanupFailed = true; }
    }
    if (ownedTemp && root && tempIdentity) {
      try {
        const tempPath = `/proc/self/fd/${root.fd}/${TEMP_FILE}`;
        const temp = fsImpl.lstatSync(tempPath);
        if (sameFileObject(temp, tempIdentity)) {
          fsImpl.unlinkSync(tempPath);
          fsImpl.fsyncSync(root.fd);
        }
      } catch (_) { cleanupFailed = true; }
    }
    if (cleanupFailed) throw journalError();
    if (error?.code === 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE') throw error;
    throw journalError();
  } finally {
    bytes?.fill(0);
    if (root?.fd !== undefined) {
      const closing = root.fd;
      root.fd = undefined;
      try { fsImpl.closeSync(closing); } catch (_) { throw journalError(); }
    }
  }
}

function sourceReleaseAllowed(attempt) {
  if (attempt.status === 'verified') {
    return attempt.phase === 'complete' && attempt.resumePhase === 'complete' &&
      Number.isSafeInteger(attempt.verifiedAt) && attempt.verifiedAt >= 0 &&
      attempt.publishedIdentity !== null && attempt.receiptIdentity !== null &&
      attempt.tempIdentity === null && attempt.publishedIdentity.size === attempt.sourceBytes &&
      attempt.receiptIdentity.size > 0 && attempt.receiptIdentity.size <= RECEIPT_LIMIT &&
      attempt.copiedBytes === attempt.sourceBytes && attempt.outputSha256 === attempt.sourceSha256 &&
      attempt.outputBytes === attempt.sourceBytes;
  }
  if (attempt.status === 'cancelled' || attempt.status === 'failed') {
    return attempt.phase === (attempt.status === 'cancelled' ? 'cancelled' : 'failed') &&
      attempt.resumePhase === attempt.phase && attempt.verifiedAt === null &&
      attempt.outputSha256 === null && attempt.outputBytes === null &&
      attempt.sourceHold === false && attempt.publishedIdentity === null &&
      attempt.receiptIdentity === null && attempt.tempIdentity === null;
  }
  return false;
}

function identityUnchanged(current, next, field) {
  const nextProgressPhase = next.phase === 'reconciliation-required' ? next.resumePhase : next.phase;
  if (current[field] && next[field]) {
    if (field === 'tempIdentity') {
      const before = current[field], after = next[field];
      return before.dev === after.dev && before.ino === after.ino && before.uid === after.uid &&
        before.mode === after.mode && before.nlink === after.nlink && after.size >= before.size;
    }
    return ['dev', 'ino', 'uid', 'mode', 'nlink', 'size']
      .every(key => current[field][key] === next[field][key]);
  }
  if (!current[field] && !next[field]) return true;
  if (field === 'tempIdentity' && current[field] && !next[field]) {
    return ['published', 'receipt-published', 'complete', 'failed', 'cancelled'].includes(nextProgressPhase);
  }
  if (!current[field] && next[field]) {
    return (field === 'tempIdentity' && nextProgressPhase === 'temp-owned') ||
      (field === 'publishedIdentity' && nextProgressPhase === 'published') ||
      (field === 'receiptIdentity' && nextProgressPhase === 'receipt-published') ||
      (current.status === 'reconciliation-required' && next.status === 'verified');
  }
  return false;
}

function verifiedAtUnchanged(current, next, allowReconciliation = false) {
  if (current.verifiedAt !== null) return next.verifiedAt === current.verifiedAt;
  if (next.verifiedAt === null) return true;
  const phase = next.phase === 'reconciliation-required' ? next.resumePhase : next.phase;
  const receiptCheckpoint = phase === 'receipt-published' && next.receiptIdentity !== null &&
    Number.isSafeInteger(next.verifiedAt) && next.verifiedAt >= 0;
  return receiptCheckpoint && (current.status === 'verifying' ||
    (allowReconciliation && ['completion-uncertain', 'reconciliation-required'].includes(current.status)));
}

function validTransition(current, next) {
  if (current.sourceHold !== true) return false;
  if (current.status === 'verified') {
    return next.status === 'verified' && current.phase === 'complete' && next.phase === 'complete' &&
      current.sourceHold && next.sourceHold === false && sourceReleaseAllowed(next);
  }
  if (['failed', 'cancelled'].includes(current.status)) {
    return next.status === current.status && next.phase === current.phase && next.resumePhase === current.resumePhase &&
      current.sourceHold === true && next.sourceHold === false && sourceReleaseAllowed(next);
  }
  if (['completion-uncertain', 'reconciliation-required'].includes(current.status)) return false;
  if (next.status === 'completion-uncertain') {
    return current.status !== 'failed' && current.status !== 'cancelled' &&
      next.phase === current.phase && next.sourceHold;
  }
  if (next.status === 'reconciliation-required') {
    return next.phase === 'reconciliation-required' && next.sourceHold;
  }
  if (next.status === 'cancel-requested') {
    const currentIndex = PHASE_INDEX.get(current.phase);
    return ['accepted', 'copying', 'verifying'].includes(current.status) && Number.isInteger(currentIndex) &&
      currentIndex < PHASE_INDEX.get('published') && next.phase === 'cancel-requested' && next.sourceHold;
  }
  if (next.status === 'cancelled') {
    return current.status === 'cancel-requested' && current.phase === 'cancel-requested' &&
      current.publishedIdentity === null && current.receiptIdentity === null && current.verifiedAt === null &&
      next.phase === 'cancelled' && next.resumePhase === 'cancelled' && next.sourceHold === true;
  }
  if (next.status === 'failed') {
    const currentIndex = PHASE_INDEX.get(current.phase);
    return ['accepted', 'copying', 'verifying'].includes(current.status) && Number.isInteger(currentIndex) &&
      currentIndex <= PHASE_INDEX.get('publication-intent') && current.publishedIdentity === null &&
      current.receiptIdentity === null && current.verifiedAt === null && next.phase === 'failed' &&
      next.resumePhase === 'failed' && next.sourceHold === true;
  }
  if (next.status === 'verified') {
    return current.status === 'verifying' && current.phase === 'receipt-published' && sourceReleaseAllowed(next);
  }
  if (!['accepted', 'copying', 'verifying'].includes(current.status)) return false;
  const currentIndex = PHASE_INDEX.get(current.phase);
  const nextIndex = PHASE_INDEX.get(next.phase);
  if (!Number.isInteger(currentIndex) || !Number.isInteger(nextIndex) ||
      nextIndex < currentIndex || nextIndex > currentIndex + 1) return false;
  if (nextIndex === currentIndex) return next.status === current.status ||
    (current.status === 'accepted' && next.status === 'copying' && current.phase === 'source-acquired');
  return true;
}

function validReconciliationTransition(current, next) {
  if (!['completion-uncertain', 'reconciliation-required'].includes(current.status)) return false;
  if (['failed', 'cancelled'].includes(next.status)) {
    const phaseIndex = PHASE_INDEX.get(current.resumePhase);
    const unpublished = current.publishedIdentity === null && current.receiptIdentity === null &&
      current.verifiedAt === null && next.tempIdentity === null && next.publishedIdentity === null &&
      next.receiptIdentity === null && next.verifiedAt === null &&
      next.outputSha256 === null && next.outputBytes === null && next.sourceHold === true;
    const failedBeforePublication = next.status === 'failed' && Number.isInteger(phaseIndex) &&
      phaseIndex <= PHASE_INDEX.get('publication-intent');
    const cancelledBeforePublication = next.status === 'cancelled' && current.resumePhase === 'cancel-requested';
    return unpublished && next.phase === next.status && next.resumePhase === next.status &&
      (failedBeforePublication || cancelledBeforePublication);
  }
  if (next.status === 'reconciliation-required') {
    const currentIndex = PHASE_INDEX.get(current.resumePhase);
    const nextIndex = PHASE_INDEX.get(next.resumePhase);
    if (current.resumePhase === 'cancel-requested') return next.resumePhase === 'cancel-requested';
    return next.phase === 'reconciliation-required' && Number.isInteger(currentIndex) &&
      Number.isInteger(nextIndex) && nextIndex >= currentIndex && nextIndex <= currentIndex + 1;
  }
  return next.status === 'verified' && next.phase === 'complete' && next.resumePhase === 'complete' &&
    ['receipt-published', 'complete'].includes(current.resumePhase) && sourceReleaseAllowed(next);
}

function createBackupDestinationJournal({ stagingDir, fs: fsImpl = fs, path: pathImpl = path,
  nowFn = Date.now } = {}) {
  if (typeof stagingDir !== 'string' || !pathImpl.isAbsolute(stagingDir) || typeof nowFn !== 'function') {
    throw journalError();
  }
  const resolvedStagingDir = pathImpl.resolve(stagingDir);
  let loaded = false;
  let blocked = false;
  let preserveAll = false;
  let state = Object.freeze({ version: INDEX_VERSION, rootIdentity: null, attempts: Object.freeze([]) });
  let stagingIdentity = null;
  let indexIdentity = null;
  const sourceReleaseBarriers = new Map();
  const sourceReleaseAcknowledgements = new Map();
  const acknowledgedAttempts = new Set();

  function applySourceReleaseBarriers(root, attempts, family) {
    if (!sameRootIdentity(root.identity, stagingIdentity)) throw journalError();
    const familyKey = sourceReleaseFamilyKey(family);
    const familyAttempts = attempts.filter(attempt => sourceReleaseFamilyKey(attempt) === familyKey &&
      TERMINAL_STATUSES.has(attempt.status) && attempt.sourceHold === false);
    if (familyAttempts.length === 0) return;
    const inspection = inspectSourceFamily({ fs: fsImpl, path: pathImpl,
      stagingDir: resolvedStagingDir, root, attempt: family });
    for (const attempt of familyAttempts) {
      if (inspection.present || inspection.unknown) sourceReleaseBarriers.set(attempt.attemptId, familyKey);
      else sourceReleaseBarriers.delete(attempt.attemptId);
    }
  }

  function deriveSourceReleaseBarriers(root, attempts) {
    sourceReleaseBarriers.clear();
    const families = new Set();
    for (const attempt of attempts) {
      const key = sourceReleaseFamilyKey(attempt);
      if (!TERMINAL_STATUSES.has(attempt.status) || attempt.sourceHold || families.has(key)) continue;
      families.add(key);
      applySourceReleaseBarriers(root, attempts, attempt);
    }
  }

  function refreshSourceReleaseBarriers(sourceFamilies) {
    if (sourceFamilies.length === 0) return;
    const root = openRootIfPresent(fsImpl, pathImpl, resolvedStagingDir);
    if (!root) throw journalError();
    try {
      if (!sameRootIdentity(root.identity, stagingIdentity)) throw journalError();
      for (const attempt of sourceFamilies) {
        const inspection = inspectSourceFamily({ fs: fsImpl, path: pathImpl,
          stagingDir: resolvedStagingDir, root, attempt });
        if (inspection.present || inspection.unknown) {
          sourceReleaseBarriers.set(attempt.attemptId, sourceReleaseFamilyKey(attempt));
        } else sourceReleaseBarriers.delete(attempt.attemptId);
      }
    } finally {
      const closing = root.fd;
      root.fd = undefined;
      fsImpl.closeSync(closing);
    }
  }

  function loadBeforeCleanup() {
    if (loaded) return status();
    try {
      const root = openRootIfPresent(fsImpl, pathImpl, resolvedStagingDir);
      if (root) {
        try {
          stagingIdentity = Object.freeze({ ...root.identity });
          const loadedState = readPrivateIndex(fsImpl, root);
          state = loadedState.state;
          indexIdentity = loadedState.identity;
          deriveSourceReleaseBarriers(root, state.attempts);
        } finally {
          const closing = root.fd;
          root.fd = undefined;
          fsImpl.closeSync(closing);
        }
      }
    } catch (_) {
      blocked = true;
      preserveAll = true;
      state = Object.freeze({ version: INDEX_VERSION, rootIdentity: null, attempts: Object.freeze([]) });
      sourceReleaseBarriers.clear();
      stagingIdentity = null;
      indexIdentity = null;
    }
    loaded = true;
    return status();
  }

  function status() {
    const hasSourceHolds = !loaded || blocked || preserveAll || sourceReleaseBarriers.size > 0 ||
      state.attempts.some(attempt => attempt.sourceHold);
    return Object.freeze({ loaded, blocked, preserveAll, hasSourceHolds,
      sourceReleaseBarriers: sourceReleaseBarriers.size, attempts: state.attempts.length,
      stagingIdentity: stagingIdentity ? Object.freeze({ ...stagingIdentity }) : null });
  }

  function listPending() {
    requireLoaded();
    return Object.freeze(state.attempts.filter(attempt => attempt.sourceHold ||
      sourceReleaseBarriers.has(attempt.attemptId)).map(copyAttempt));
  }

  function requireLoaded() {
    if (!loaded || blocked) throw journalError();
  }

  function persist(nextAttempts, refreshSourceFamilies = []) {
    requireLoaded();
    const nextState = validateIndex({ version: INDEX_VERSION, rootIdentity: stagingIdentity, attempts: nextAttempts });
    if (!nextState) throw journalError();
    let nextIdentity;
    try { nextIdentity = persistIndex(fsImpl, pathImpl, resolvedStagingDir, indexIdentity, nextState); }
    catch (error) { blocked = true; preserveAll = true; throw error; }
    state = nextState;
    indexIdentity = nextIdentity;
    try { refreshSourceReleaseBarriers(refreshSourceFamilies); }
    catch (_) { blocked = true; preserveAll = true; throw journalError(); }
    return status();
  }

  function getAttempt(attemptId) {
    if (!loaded || blocked || !UUID.test(String(attemptId || ''))) return null;
    const attempt = state.attempts.find(item => item.attemptId === attemptId);
    return attempt ? copyAttempt(attempt) : null;
  }

  function findByIdempotencyKey(idempotencyKey) {
    if (!loaded || blocked || !UUID.test(String(idempotencyKey || ''))) return null;
    const attempt = state.attempts.find(item => item.idempotencyKey === idempotencyKey);
    return attempt ? copyAttempt(attempt) : null;
  }

  function holdsSourceJob(jobId) {
    if (!loaded || blocked || preserveAll) return true;
    return state.attempts.some(attempt => attempt.sourceJobId === jobId && !acknowledgedAttempts.has(attempt.attemptId) &&
      (attempt.sourceHold || sourceReleaseBarriers.has(attempt.attemptId)));
  }

  function needsSourceReleaseReconciliation(attemptId) {
    if (!loaded || blocked || !UUID.test(String(attemptId || ''))) return true;
    const attempt = state.attempts.find(item => item.attemptId === attemptId);
    return Boolean(attempt && TERMINAL_STATUSES.has(attempt.status) &&
      (attempt.sourceHold || sourceReleaseBarriers.has(attemptId)));
  }

  function beginSourceReleaseReconciliation(attemptIds, sourceFamilyPresent = false) {
    requireLoaded();
    if (!Array.isArray(attemptIds) || attemptIds.length < 1 || attemptIds.length > MAX_ATTEMPTS ||
        typeof sourceFamilyPresent !== 'boolean' ||
        new Set(attemptIds).size !== attemptIds.length || attemptIds.some(attemptId => {
          const attempt = state.attempts.find(item => item.attemptId === attemptId);
          return !attempt || !TERMINAL_STATUSES.has(attempt.status) ||
            (!needsSourceReleaseReconciliation(attemptId) && !(sourceFamilyPresent && attempt.sourceHold === false)) ||
            acknowledgedAttempts.has(attemptId);
        })) throw journalError();
    const selected = attemptIds.map(attemptId => state.attempts.find(item => item.attemptId === attemptId));
    if (selected.some(attempt => sourceReleaseFamilyKey(attempt) !== sourceReleaseFamilyKey(selected[0]))) throw journalError();
    const token = Object.freeze({});
    const ids = Object.freeze([...attemptIds]);
    sourceReleaseAcknowledgements.set(token, ids);
    for (const attempt of selected) {
      if (sourceFamilyPresent && attempt.sourceHold === false) {
        sourceReleaseBarriers.set(attempt.attemptId, sourceReleaseFamilyKey(attempt));
      }
      acknowledgedAttempts.add(attempt.attemptId);
    }
    return token;
  }

  function finishSourceReleaseReconciliation(token, sourceFamilyPresent) {
    const ids = sourceReleaseAcknowledgements.get(token);
    if (!ids || typeof sourceFamilyPresent !== 'boolean') return false;
    sourceReleaseAcknowledgements.delete(token);
    for (const attemptId of ids) {
      acknowledgedAttempts.delete(attemptId);
      const attempt = state.attempts.find(item => item.attemptId === attemptId);
      if (!attempt || !TERMINAL_STATUSES.has(attempt.status) || attempt.sourceHold) continue;
      if (sourceFamilyPresent || blocked || preserveAll) {
        sourceReleaseBarriers.set(attemptId, sourceReleaseFamilyKey(attempt));
      }
      else sourceReleaseBarriers.delete(attemptId);
    }
    return true;
  }

  function rearmSourceReleaseReconciliation(attemptId) {
    requireLoaded();
    const attempt = state.attempts.find(item => item.attemptId === attemptId);
    if (!attempt || !TERMINAL_STATUSES.has(attempt.status)) throw journalError();
    if (!attempt.sourceHold) sourceReleaseBarriers.set(attemptId, sourceReleaseFamilyKey(attempt));
  }

  function bindStagingIdentity(identity) {
    requireLoaded();
    if (!validRootIdentity(identity) || identity === null) throw journalError();
    if (stagingIdentity && (stagingIdentity.dev !== identity.dev || stagingIdentity.ino !== identity.ino ||
        stagingIdentity.uid !== identity.uid || stagingIdentity.mode !== identity.mode)) {
      blocked = true;
      preserveAll = true;
      throw journalError();
    }
    stagingIdentity = Object.freeze({ ...identity });
    if (state.rootIdentity === null) state = Object.freeze({ ...state, rootIdentity: stagingIdentity });
    return status();
  }

  function createAttempt(value) {
    requireLoaded();
    const attempt = validateAttempt(value);
    if (state.attempts.length >= MAX_ATTEMPTS || !attempt || attempt.status !== 'accepted' ||
        attempt.phase !== 'accepted' || attempt.resumePhase !== 'accepted' || attempt.verifiedAt !== null ||
        attempt.sourceHold !== true ||
        state.attempts.some(item => item.attemptId === value.attemptId || item.idempotencyKey === value.idempotencyKey)) {
      throw journalError();
    }
    persist([...state.attempts, attempt]);
    return getAttempt(value.attemptId);
  }

  function updateAttempt(attemptId, patch) {
    requireLoaded();
    if (!UUID.test(String(attemptId || '')) || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
        Object.keys(patch).some(key => !MUTABLE_FIELDS.has(key)) ||
        (Object.hasOwn(patch, 'updatedAt') && (!Number.isSafeInteger(patch.updatedAt) || patch.updatedAt < 0))) {
      throw journalError();
    }
    const index = state.attempts.findIndex(item => item.attemptId === attemptId);
    if (index < 0) throw journalError();
    const current = state.attempts[index];
    const next = { ...current, ...patch,
      resumePhase: Object.hasOwn(patch, 'phase') && patch.phase !== 'reconciliation-required'
        ? patch.phase : current.resumePhase,
      updatedAt: Object.hasOwn(patch, 'updatedAt') ? patch.updatedAt : nowFn() };
    const releaseAfterSuccess = current.status !== 'verified' && patch.sourceHold === false && next.status === 'verified';
    const releaseAfterNegativeTerminal = patch.sourceHold === false &&
      ['failed', 'cancelled'].includes(next.status) && !['failed', 'cancelled'].includes(current.status);
    const releaseAfterTerminal = releaseAfterSuccess || releaseAfterNegativeTerminal;
    const writeCandidate = releaseAfterTerminal ? { ...next, sourceHold: true } : next;
    if (!identityUnchanged(current, writeCandidate, 'tempIdentity') ||
        !identityUnchanged(current, writeCandidate, 'publishedIdentity') ||
        !identityUnchanged(current, writeCandidate, 'receiptIdentity') || !verifiedAtUnchanged(current, writeCandidate)) {
      throw journalError();
    }
    const validated = validateAttempt(writeCandidate);
    if (!validated || next.updatedAt < current.updatedAt || !validTransition(current, validated) ||
        validated.copiedBytes < current.copiedBytes ||
        (Object.hasOwn(patch, 'sourceHold') && patch.sourceHold === false && !sourceReleaseAllowed(next))) {
      throw journalError();
    }
    const attempts = state.attempts.map((item, currentIndex) => currentIndex === index ? validated : item);
    persist(attempts, TERMINAL_STATUSES.has(validated.status) && validated.sourceHold === false ? [validated] : []);
    if (releaseAfterTerminal) return updateAttempt(attemptId, { sourceHold: false, updatedAt: validated.updatedAt });
    return getAttempt(attemptId);
  }

  // The caller must validate same-attempt filesystem ownership before each recovery checkpoint.
  // Live FAILED/CANCELLED outcomes use updateAttempt; uncertain outcomes can leave this state only
  // through validated reconciliation, with sourceHold released separately.
  function reconcileAttempt(attemptId, patch) {
    requireLoaded();
    if (!UUID.test(String(attemptId || '')) || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
        Object.keys(patch).some(key => !MUTABLE_FIELDS.has(key)) ||
        (Object.hasOwn(patch, 'updatedAt') && (!Number.isSafeInteger(patch.updatedAt) || patch.updatedAt < 0)) ||
        (patch.sourceHold === false && (patch.status !== 'verified' || patch.phase !== 'complete'))) throw journalError();
    const index = state.attempts.findIndex(item => item.attemptId === attemptId);
    if (index < 0) throw journalError();
    const current = state.attempts[index];
    const requestedStatus = Object.hasOwn(patch, 'status') ? patch.status : current.status;
    const requestedPhase = Object.hasOwn(patch, 'phase') ? patch.phase : current.phase;
    const releaseAfterSuccess = patch.sourceHold === false;
    let status;
    let phase;
    let resumePhase;
    if (['failed', 'cancelled'].includes(requestedStatus) && requestedPhase === requestedStatus) {
      status = requestedStatus;
      phase = requestedStatus;
      resumePhase = requestedStatus;
    } else if (requestedStatus === 'reconciliation-required' && requestedPhase === 'reconciliation-required') {
      status = 'reconciliation-required';
      phase = 'reconciliation-required';
      resumePhase = current.resumePhase;
    } else if (requestedStatus === 'verified' && requestedPhase === 'complete') {
      status = 'verified';
      phase = 'complete';
      resumePhase = 'complete';
    } else if ((requestedStatus === 'copying' &&
        ['source-acquired', 'temp-create-intent', 'temp-owned', 'copying'].includes(requestedPhase)) ||
        (requestedStatus === 'verifying' &&
        ['readback', 'publication-intent', 'published', 'receipt-published'].includes(requestedPhase))) {
      status = 'reconciliation-required';
      phase = 'reconciliation-required';
      resumePhase = requestedPhase;
    } else throw journalError();
    const next = { ...current, ...patch, status, phase, resumePhase,
      sourceHold: releaseAfterSuccess ? true : current.sourceHold,
      updatedAt: Object.hasOwn(patch, 'updatedAt') ? patch.updatedAt : nowFn() };
    if (!validReconciliationTransition(current, next)) throw journalError();
    const validated = validateAttempt(next);
    if (!validated || next.updatedAt < current.updatedAt ||
        !identityUnchanged(current, validated, 'tempIdentity') ||
        !identityUnchanged(current, validated, 'publishedIdentity') ||
        !identityUnchanged(current, validated, 'receiptIdentity') ||
        !verifiedAtUnchanged(current, validated, true) || validated.copiedBytes < current.copiedBytes) {
      throw journalError();
    }
    const attempts = state.attempts.map((item, currentIndex) => currentIndex === index ? validated : item);
    persist(attempts, TERMINAL_STATUSES.has(validated.status) && validated.sourceHold === false ? [validated] : []);
    if (releaseAfterSuccess) return updateAttempt(attemptId, { sourceHold: false, updatedAt: validated.updatedAt });
    return getAttempt(attemptId);
  }

  function sourceForConsumer(consumerId) {
    const attempt = getAttempt(consumerId);
    return attempt?.sourceHold && !['verified', 'failed', 'cancelled'].includes(attempt.status) ? attempt : null;
  }

  return Object.freeze({ loadBeforeCleanup, bindStagingIdentity, status, getAttempt, findByIdempotencyKey,
    listPending, holdsSourceJob, needsSourceReleaseReconciliation, createAttempt, updateAttempt,
    reconcileAttempt, sourceForConsumer,
    _beginSourceReleaseReconciliation: beginSourceReleaseReconciliation,
    _finishSourceReleaseReconciliation: finishSourceReleaseReconciliation,
    _rearmSourceReleaseReconciliation: rearmSourceReleaseReconciliation,
    _listSourceReleaseAttempts: sourceJobId => {
      requireLoaded();
      return Object.freeze(state.attempts.filter(attempt => attempt.sourceJobId === sourceJobId).map(copyAttempt));
    } });
}

module.exports = Object.freeze({ INDEX_FILE, TEMP_FILE, MAX_INDEX_BYTES, MAX_ATTEMPTS,
  validateAttempt, validateIndex, createBackupDestinationJournal });
