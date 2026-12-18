'use strict';

const {
  MAX_BACKUP_UPLOAD_BYTES, MAX_RECEIPT_BYTES, exactRecord, sameRequest, deliveryError,
  validateReceiptBytes, phaseIsPublished
} = require('./backup-destination-contract');
const {
  readOwnedFile, inspectOwnedLeaf, inspectReceipt, removeOwnedLink, syncDirectory, fileNames, safeCode
} = require('./backup-destination-publication');

const TERMINAL_STATUSES = Object.freeze(['verified', 'failed', 'cancelled']);
const MAX_SOURCE_RELEASE_PROJECTION = 128;
const SOURCE_IDENTITY_FIELDS = Object.freeze(['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']);
const SOURCE_SELECTION_FIELDS = Object.freeze(['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision']);

function reconciliationError() {
  return deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
}

function sameTerminalOutcome(left, right) {
  return Boolean(left && right && left.status === right.status && left.phase === right.phase &&
    left.resumePhase === right.resumePhase && left.verifiedAt === right.verifiedAt &&
    left.destinationId === right.destinationId && left.destinationLabel === right.destinationLabel &&
    left.destinationKind === right.destinationKind && left.configRevision === right.configRevision &&
    left.sourceJobId === right.sourceJobId && left.sourceSha256 === right.sourceSha256 &&
    left.sourceBytes === right.sourceBytes && left.sourceKind === right.sourceKind &&
    left.sourceFormatVersion === right.sourceFormatVersion &&
    JSON.stringify(left.sourceIdentity) === JSON.stringify(right.sourceIdentity) &&
    JSON.stringify(left.sourceSelection) === JSON.stringify(right.sourceSelection) &&
    JSON.stringify(left.destinationIdentity) === JSON.stringify(right.destinationIdentity) &&
    JSON.stringify(left.tempIdentity) === JSON.stringify(right.tempIdentity) &&
    JSON.stringify(left.publishedIdentity) === JSON.stringify(right.publishedIdentity) &&
    JSON.stringify(left.receiptIdentity) === JSON.stringify(right.receiptIdentity) &&
    left.copiedBytes === right.copiedBytes && left.outputSha256 === right.outputSha256 &&
    left.outputBytes === right.outputBytes && left.errorCode === right.errorCode);
}

function sameExactFields(left, right, fields) {
  return exactRecord(left, fields) && exactRecord(right, fields) &&
    fields.every(field => left[field] === right[field]);
}

function sameSourceSelection(left, right) {
  if (left === null || right === null) return left === right;
  return sameExactFields(left, right, SOURCE_SELECTION_FIELDS);
}

function sameSourceFamily(left, right) {
  return Boolean(left && right && left.sourceJobId === right.sourceJobId &&
    left.sourceKind === right.sourceKind && left.sourceFormatVersion === right.sourceFormatVersion &&
    left.sourceSha256 === right.sourceSha256 && left.sourceBytes === right.sourceBytes &&
    sameExactFields(left.sourceIdentity, right.sourceIdentity, SOURCE_IDENTITY_FIELDS) &&
    sameSourceSelection(left.sourceSelection, right.sourceSelection));
}

function assertVerifiedDestinationEvidence({ fs, crypto, session, attempt, uid = process.getuid() } = {}) {
  if (!session || !attempt || attempt.status !== 'verified' || attempt.phase !== 'complete' ||
      !attempt.publishedIdentity || !attempt.receiptIdentity || attempt.tempIdentity !== null ||
      !Number.isSafeInteger(attempt.verifiedAt)) throw reconciliationError();
  const names = fileNames(attempt.attemptId);
  session.assertPlacement();
  const archive = readOwnedFile({ fs, rootFd: session.fd, leaf: names.archive,
    expectedIdentity: attempt.publishedIdentity, uid, maxBytes: MAX_BACKUP_UPLOAD_BYTES,
    expectedLinks: [1], crypto });
  if (archive.bytes !== attempt.sourceBytes || archive.sha256 !== attempt.sourceSha256 ||
      archive.identity.nlink !== 1) throw reconciliationError();
  const receipt = inspectReceipt({ fs, rootFd: session.fd, leaf: names.receipt,
    expectedIdentity: attempt.receiptIdentity, uid });
  try {
    const checked = receipt.content ? validateReceiptBytes(receipt.content, attempt) : null;
    if (!receipt.present || !receipt.owned || !checked || receipt.identity.nlink !== 1 ||
        Date.parse(checked.verified_at) !== attempt.verifiedAt) throw reconciliationError();
  } finally { receipt.content?.fill(0); }
  const archiveTemp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
  const receiptTemp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receiptTemp,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
  if (archiveTemp.present || receiptTemp.present) throw reconciliationError();
  session.assertPlacement();
  return true;
}

function cleanupUnpublishedDestination({ fs, session, attempt, uid = process.getuid() } = {}) {
  if (!session || !attempt || !['failed', 'cancelled'].includes(attempt.status) ||
      attempt.phase !== attempt.status || attempt.publishedIdentity !== null || attempt.receiptIdentity !== null ||
      phaseIsPublished(attempt)) throw reconciliationError();
  const names = fileNames(attempt.attemptId);
  session.assertPlacement();
  const finalArchive = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archive,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
  const finalReceipt = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receipt,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
  const receiptTemp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receiptTemp,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
  if (finalArchive.present || finalReceipt.present || receiptTemp.present) throw reconciliationError();
  const temp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
    expectedIdentity: attempt.tempIdentity, uid, allowedLinks: [1], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
  if (temp.present) {
    if (!attempt.tempIdentity || !temp.owned) throw reconciliationError();
    removeOwnedLink({ fs, rootFd: session.fd, leaf: names.archiveTemp,
      expectedIdentity: attempt.tempIdentity, uid, allowedLinks: [1] });
    syncDirectory({ fs, rootFd: session.fd });
  }
  const finalAfterCleanup = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archive,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
  const receiptAfterCleanup = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receipt,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
  const receiptTempAfterCleanup = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receiptTemp,
    expectedIdentity: null, uid, allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
  if (finalAfterCleanup.present || receiptAfterCleanup.present || receiptTempAfterCleanup.present) throw reconciliationError();
  session.assertPlacement();
  return true;
}

function createBackupDestinationSourceReleaseCoordinator(deps = {}) {
  const { fs, crypto, journal, artifactProvider, unsafeRuntime,
    journalPendingAttempts, isActive, rememberAttempt, rootForAttempt,
    closeDestinationSession, assertOwner = () => {}, assertCurrentDestination, sourceReleaseDto, dto } = deps;
  const localProjection = new Map();
  let projectionOverflow = false;

  function usableJournalStatus() {
    if (typeof journal.status !== 'function') return null;
    try {
      const status = journal.status();
      return status && typeof status === 'object' && !Array.isArray(status) &&
        status.loaded === true && status.blocked === false &&
        (!Object.hasOwn(status, 'preserveAll') || status.preserveAll === false) ? status : null;
    } catch (_) { return null; }
  }

  function readAttempt(attemptId) {
    if (typeof journal.getAttempt !== 'function') return null;
    try {
      const record = journal.getAttempt(attemptId);
      return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
    } catch (_) { return null; }
  }

  function sourceReleaseQuery(attemptId) {
    if (typeof journal.needsSourceReleaseReconciliation !== 'function') return null;
    try {
      const result = journal.needsSourceReleaseReconciliation(attemptId);
      return typeof result === 'boolean' ? result : null;
    } catch (_) { return null; }
  }

  function pendingRecords() {
    if (typeof journal.listPending !== 'function') return null;
    try {
      const records = journal.listPending();
      if (!Array.isArray(records) || records.some(record =>
        !record || typeof record !== 'object' || typeof record.attemptId !== 'string' ||
        typeof record.status !== 'string' || typeof record.sourceHold !== 'boolean')) return null;
      return records;
    } catch (_) { return null; }
  }

  function journalEvidenceClear(attempt, request, fingerprint) {
    if (!usableJournalStatus()) return null;
    const record = readAttempt(attempt.attemptId);
    if (!record || record.sourceHold !== false || !sameRequest(attempt, request, fingerprint) ||
        !sameRequest(record, request, fingerprint) || !sameTerminalOutcome(attempt, record)) return null;
    if (sourceReleaseQuery(attempt.attemptId) !== false) return null;
    const pending = pendingRecords();
    if (!pending || pending.some(item => item.attemptId === attempt.attemptId)) return null;
    return record;
  }

  function journalEvidenceDeferred(attempt, request, fingerprint) {
    if (!usableJournalStatus()) return false;
    const record = readAttempt(attempt.attemptId);
    if (!record || typeof record.sourceHold !== 'boolean' || !sameRequest(attempt, request, fingerprint) ||
        !sameRequest(record, request, fingerprint) || !sameTerminalOutcome(attempt, record)) return false;
    if (sourceReleaseQuery(attempt.attemptId) !== true) return false;
    const pending = pendingRecords();
    return Boolean(pending?.some(item => item.attemptId === attempt.attemptId &&
      item.sourceHold === record.sourceHold));
  }

  function retainPending(attempt, request, fingerprint) {
    const attemptId = attempt.attemptId;
    const current = localProjection.get(attemptId);
    if (!current && localProjection.size >= MAX_SOURCE_RELEASE_PROJECTION) {
      projectionOverflow = true;
      return false;
    }
    if (current) {
      current.state = 'pending';
      current.eligible = false;
    } else {
      localProjection.set(attemptId, { attempt, request: Object.freeze({ ...request }), fingerprint,
        state: 'pending', eligible: false });
    }
    return true;
  }

  function journalRequiresRelease(attempt, pending) {
    if (!attempt || !TERMINAL_STATUSES.includes(attempt.status)) return false;
    if (attempt.sourceHold === true) return true;
    const releaseRequired = sourceReleaseQuery(attempt.attemptId);
    if (releaseRequired === true) return true;
    const journalStatus = usableJournalStatus();
    if (!journalStatus) return true;
    const projection = pending || journalPendingAttempts();
    if (projection.blocked || projection.missingList) return true;
    if (projection.attempts.some(item => item?.attemptId === attempt.attemptId && item?.sourceHold === false)) return true;
    return releaseRequired === null && journalStatus.hasSourceHolds === true;
  }

  function required(attempt, pending = null) {
    if (!attempt) return false;
    const entry = localProjection.get(attempt.attemptId);
    if (entry?.state === 'pending') return true;
    if (entry?.state === 'cleared') {
      return !journalEvidenceClear(entry.attempt, entry.request, entry.fingerprint) ||
        !sameTerminalOutcome(entry.attempt, attempt);
    }
    return Boolean((projectionOverflow && TERMINAL_STATUSES.includes(attempt.status)) ||
      journalRequiresRelease(attempt, pending));
  }

  function projectPending(pending) {
    const records = new Map();
    let localBlocked = false;
    for (const [attemptId, entry] of localProjection) {
      if (entry.state === 'cleared' &&
          journalEvidenceClear(entry.attempt, entry.request, entry.fingerprint) &&
          sameTerminalOutcome(entry.attempt, readAttempt(attemptId))) continue;
      if (entry.state === 'cleared') localBlocked = true;
      records.set(attemptId, entry.attempt);
      if (records.size >= MAX_SOURCE_RELEASE_PROJECTION) break;
    }
    for (const record of pending.attempts || []) {
      if (records.size >= MAX_SOURCE_RELEASE_PROJECTION) break;
      const entry = record?.attemptId ? localProjection.get(record.attemptId) : null;
      if (entry?.state === 'cleared' && !localBlocked &&
          journalEvidenceClear(entry.attempt, entry.request, entry.fingerprint)) continue;
      if (record?.attemptId && !records.has(record.attemptId)) records.set(record.attemptId, record);
    }
    return { attempts: [...records.values()].slice(0, MAX_SOURCE_RELEASE_PROJECTION),
      blocked: Boolean(pending.blocked || localBlocked || projectionOverflow), missingList: pending.missingList };
  }

  async function reconcile(req, actor, attempt, request, fingerprint) {
    const attemptId = attempt.attemptId;
    const entry = localProjection.get(attemptId);
    const pinned = entry?.attempt || attempt;
    if (!request || !sameRequest(pinned, request, fingerprint) || !required(pinned)) {
      return sourceReleaseDto(pinned);
    }
    if (entry) entry.eligible = false;
    if (!TERMINAL_STATUSES.includes(attempt.status) || !TERMINAL_STATUSES.includes(pinned.status)) {
      return sourceReleaseDto(pinned);
    }
    if (projectionOverflow && !entry) return sourceReleaseDto(pinned);
    if (!retainPending(pinned, request, fingerprint)) return sourceReleaseDto(pinned);
    const projection = localProjection.get(attemptId);
    rememberAttempt(pinned);
    if (isActive(attemptId) || unsafeRuntime.has(attemptId) ||
        typeof journal.needsSourceReleaseReconciliation !== 'function' ||
        typeof artifactProvider.reconcileSourceRelease !== 'function') return sourceReleaseDto(pinned);

    let before;
    try { before = journal.getAttempt(attemptId); } catch (_) { before = null; }
    if (!sameTerminalOutcome(pinned, before)) return sourceReleaseDto(pinned);

    let destinationSession;
    try { destinationSession = await rootForAttempt(pinned, deps.snapshot()); }
    catch (_) {
      assertOwner(req, actor);
      return sourceReleaseDto(pinned);
    }
    try {
      assertOwner(req, actor);
      destinationSession.session.assertPlacement();
      if (pinned.status === 'verified') {
        assertVerifiedDestinationEvidence({ fs, crypto, session: destinationSession.session, attempt: pinned,
          uid: process.getuid() });
      } else {
        cleanupUnpublishedDestination({ fs, session: destinationSession.session, attempt: pinned,
          uid: process.getuid() });
      }
      assertOwner(req, actor);
      assertCurrentDestination(pinned, destinationSession.session);
      closeDestinationSession(destinationSession, attemptId);
    } catch (error) {
      if (!destinationSession.closeAttempted) {
        try { closeDestinationSession(destinationSession, attemptId); } catch (_) {}
      }
      if (safeCode(error) === 'BACKUP_DELIVERY_AUTHORITY_REQUIRED') throw error;
      return sourceReleaseDto(pinned, safeCode(error) || 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED');
    }

    let result;
    try { result = await artifactProvider.reconcileSourceRelease(attemptId); }
    catch (error) {
      unsafeRuntime.add(attemptId);
      assertOwner(req, actor);
      return sourceReleaseDto(pinned, safeCode(error) || 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED');
    }
    assertOwner(req, actor);
    let updated;
    try { updated = journal.getAttempt(attemptId); } catch (_) { updated = null; }
    const unchangedOutcome = updated && sameRequest(updated, request, fingerprint) && sameTerminalOutcome(pinned, updated);
    const affirmative = exactRecord(result, ['sourceReleased', 'cleanupComplete', 'reconciliationRequired']) &&
      result.sourceReleased === true && result.cleanupComplete === true && result.reconciliationRequired === false;
    if (affirmative && unchangedOutcome && !unsafeRuntime.has(attemptId) &&
        journalEvidenceClear(pinned, request, fingerprint)) {
      finalizeFamilyProjection(projection, pinned);
      return dto(updated);
    }
    const deferred = exactRecord(result, ['sourceReleased', 'cleanupComplete', 'reconciliationRequired']) &&
      result.sourceReleased === false && result.cleanupComplete === false && result.reconciliationRequired === true;
    if (deferred && unchangedOutcome && journalEvidenceDeferred(pinned, request, fingerprint)) {
      projection.eligible = true;
    }
    return sourceReleaseDto(pinned);
  }

  function finalizeFamilyProjection(success, attempt) {
    const cleared = [attempt.attemptId];
    for (const [attemptId, candidate] of localProjection) {
      if (attemptId === attempt.attemptId || candidate.state !== 'pending' || !candidate.eligible ||
          unsafeRuntime.has(attemptId) || !sameSourceFamily(candidate.attempt, attempt)) continue;
      if (sameRequest(candidate.attempt, candidate.request, candidate.fingerprint) &&
          journalEvidenceClear(candidate.attempt, candidate.request, candidate.fingerprint)) {
        cleared.push(attemptId);
      }
    }
    if (projectionOverflow) {
      for (const attemptId of cleared) {
        const entry = localProjection.get(attemptId);
        entry.state = 'cleared';
        entry.eligible = false;
      }
    } else {
      for (const attemptId of cleared) localProjection.delete(attemptId);
    }
  }

  return Object.freeze({ required, reconcile, projectPending });
}

module.exports = Object.freeze({ assertVerifiedDestinationEvidence, cleanupUnpublishedDestination,
  createBackupDestinationSourceReleaseCoordinator });
