'use strict';

const { types } = require('node:util');
const {
  MAX_RECEIPT_BYTES, createOwnedTemp, writeAll, syncAndClose, readOwnedFile,
  inspectOwnedLeaf, inspectReceipt, publishHardLink, removeOwnedLink, syncDirectory, fileNames, safeCode
} = require('./backup-destination-publication');
const { MAX_BACKUP_UPLOAD_BYTES, deliveryError, isoInstant, receiptBytes,
  validateReceiptBytes, phaseIsPublished, validateSourceHandle } = require('./backup-destination-contract');

function createBackupDestinationExecution(deps = {}) {
  const { fs, crypto, artifactProvider, updateAttempt, assertOwner, assertCurrentDestination,
    currentRecord, dto, markUncertain, fixedErrorCode, currentTime,
    receiptTimeByAttempt, unsafeRuntime, trackSourceCleanup,
    MAX_COPY_CHUNK_BYTES, PROGRESS_CHECKPOINT_BYTES } = deps;
  const releaseByHandle = new WeakMap();

  function sourceLease(request, consumerId) {
    let handle;
    try { handle = artifactProvider.acquire({ jobId: request.sourceJobId,
      expectedSha256: request.sourceSha256, expectedBytes: request.sourceBytes, consumerId }); }
    catch (_) { throw deliveryError('BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 409); }
    try { return { handle, metadata: validateSourceHandle(handle, request) }; }
    catch (error) {
      if (typeof trackSourceCleanup === 'function') trackSourceCleanup(consumerId, () => releaseLease(handle));
      else void releaseLease(handle).catch(() => {});
      throw error;
    }
  }

  async function releaseLeaseOnce(handle) {
    if (!handle || typeof handle.release !== 'function') throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
    let released;
    try { released = await handle.release(); } catch (_) { throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true); }
    let closed;
    try { closed = await handle.closed; } catch (_) { throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true); }
    if (released?.closed !== true || released?.released !== true || closed?.closed !== true) {
      throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
    }
    return true;
  }

  function releaseLease(handle) {
    if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) {
      return releaseLeaseOnce(handle);
    }
    const previous = releaseByHandle.get(handle);
    if (previous) return previous;
    const pending = Promise.resolve().then(() => releaseLeaseOnce(handle));
    releaseByHandle.set(handle, pending);
    return pending;
  }

  async function settleSource(info) {
    if (info.sourceReleased) return true;
    try {
      await releaseLease(info.handle);
      info.sourceReleased = true;
      info.sourceClosed = true;
      return true;
    } catch (error) {
      info.quiescent = false;
      unsafeRuntime.add(info.attempt.attemptId);
      throw error;
    }
  }

  function closeWriter(info) {
    if (info.writerFd === null || info.writerFd === undefined) return;
    const fd = info.writerFd;
    info.writerFd = null;
    try { fs.closeSync(fd); }
    catch (_) {
      info.quiescent = false;
      unsafeRuntime.add(info.attempt.attemptId);
      throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
    }
  }

  function syncAndCloseOwnedFd(info, fd) {
    try { syncAndClose({ fs, fd }); }
    catch (error) {
      if (safeCode(error) === 'BACKUP_DELIVERY_CLOSE_UNCERTAIN') {
        info.quiescent = false;
        unsafeRuntime.add(info.attempt.attemptId);
      }
      throw error;
    }
  }

  async function copySource(info) {
    const { handle, attempt } = info;
    const digest = crypto.createHash('sha256');
    let copied = 0;
    try {
      for await (const chunk of handle.stream) {
        if (info.cancelRequested) throw deliveryError('BACKUP_DELIVERY_CANCELLED', 409);
        assertOwner(info.req, info.actor);
        if (!(Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) || types.isProxy(chunk) ||
            chunk.byteLength > MAX_COPY_CHUNK_BYTES || copied + chunk.byteLength > attempt.sourceBytes) {
          throw deliveryError('BACKUP_DELIVERY_SOURCE_MISMATCH', 409);
        }
        digest.update(chunk);
        writeAll({ fs, fd: info.writerFd, bytes: chunk });
        copied += chunk.byteLength;
        info.copiedBytes = copied;
        if (copied - (info.lastProgressCheckpoint || 0) >= PROGRESS_CHECKPOINT_BYTES || copied === attempt.sourceBytes) {
          updateAttempt(attempt.attemptId, { copiedBytes: copied, status: 'copying', phase: 'copying' });
          info.lastProgressCheckpoint = copied;
        }
      }
      await settleSource(info);
    } catch (error) {
      try { await settleSource(info); } catch (closeError) { throw closeError; }
      throw error;
    }
    const outputSha256 = digest.digest('hex');
    if (copied !== attempt.sourceBytes || outputSha256 !== attempt.sourceSha256) {
      throw deliveryError('BACKUP_DELIVERY_SOURCE_MISMATCH', 409);
    }
    return Object.freeze({ bytes: copied, sha256: outputSha256 });
  }

  function tempIdentityAtRoot(info, leaf, knownIdentity) {
    const found = inspectOwnedLeaf({ fs, rootFd: info.rootSession.fd, leaf,
      expectedIdentity: knownIdentity, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
    if (!found.present || !found.owned) throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
    return found.identity;
  }

  async function createReceipt(info, verifiedAt) {
    const names = fileNames(info.attempt.attemptId);
    const bytes = receiptBytes(info.attempt, verifiedAt);
    let receiptFd;
    let tempIdentity;
    try {
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      const temp = createOwnedTemp({ fs, rootFd: info.rootSession.fd,
        attemptId: info.attempt.attemptId, purpose: 'receipt', uid: process.getuid() });
      receiptFd = temp.fd;
      tempIdentity = temp.identity;
      info.receiptTempLeaf = temp.leaf;
      info.receiptIdentity = tempIdentity;
      assertOwner(info.req, info.actor);
      writeAll({ fs, fd: receiptFd, bytes });
      const closingFd = receiptFd;
      receiptFd = null;
      syncAndCloseOwnedFd(info, closingFd);
      const actualTempIdentity = tempIdentityAtRoot(info, names.receiptTemp, tempIdentity);
      if (actualTempIdentity.size !== bytes.length) throw deliveryError('BACKUP_DELIVERY_READBACK_UNCERTAIN', 503, true);
      const tempRead = readOwnedFile({ fs, rootFd: info.rootSession.fd, leaf: names.receiptTemp,
        expectedIdentity: actualTempIdentity, uid: process.getuid(), maxBytes: MAX_RECEIPT_BYTES,
        expectedLinks: [1], includeBytes: true, crypto });
      if (tempRead.sha256 !== crypto.createHash('sha256').update(bytes).digest('hex') || !tempRead.content.equals(bytes)) {
        tempRead.content.fill(0);
        throw deliveryError('BACKUP_DELIVERY_READBACK_UNCERTAIN', 503, true);
      }
      tempRead.content.fill(0);
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      const publication = publishHardLink({ fs, rootFd: info.rootSession.fd,
        sourceLeaf: names.receiptTemp, finalLeaf: names.receipt, expectedIdentity: actualTempIdentity,
        uid: process.getuid() });
      if (!publication.published) throw deliveryError('BACKUP_DELIVERY_CONFLICT', 503, true);
      info.receiptPublished = true;
      const finalRead = inspectReceipt({ fs, rootFd: info.rootSession.fd, leaf: names.receipt,
        expectedIdentity: actualTempIdentity, uid: process.getuid() });
      const receipt = validateReceiptBytes(finalRead.content, info.attempt);
      if (!receipt || finalRead.sha256 !== crypto.createHash('sha256').update(bytes).digest('hex')) {
        finalRead.content?.fill(0);
        throw deliveryError('BACKUP_DELIVERY_READBACK_UNCERTAIN', 503, true);
      }
      finalRead.content.fill(0);
      removeOwnedLink({ fs, rootFd: info.rootSession.fd, leaf: names.receiptTemp,
        expectedIdentity: actualTempIdentity, uid: process.getuid(), allowedLinks: [2] });
      syncDirectory({ fs, rootFd: info.rootSession.fd });
      const finalStat = inspectOwnedLeaf({ fs, rootFd: info.rootSession.fd, leaf: names.receipt,
        expectedIdentity: actualTempIdentity, uid: process.getuid(), allowedLinks: [1], maxBytes: MAX_RECEIPT_BYTES });
      if (!finalStat.present || !finalStat.owned || finalStat.identity.nlink !== 1) {
        throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
      }
      const finalIdentity = finalStat.identity;
      info.receiptIdentity = finalIdentity;
      info.receipt = receipt;
      info.attempt = updateAttempt(info.attempt.attemptId, { receiptIdentity: finalIdentity,
        status: 'verifying', phase: 'receipt-published', verifiedAt: Date.parse(verifiedAt),
        updatedAt: Date.parse(verifiedAt) });
      if (info.attempt.sourceKind === 'plain') info.handle?.recordCoverage?.(bytes);
      return receipt;
    } finally {
      bytes.fill(0);
      if (receiptFd !== null && receiptFd !== undefined) {
        const closing = receiptFd;
        receiptFd = null;
        try { fs.closeSync(closing); } catch (_) {
          info.quiescent = false;
          unsafeRuntime.add(info.attempt.attemptId);
          throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
        }
      }
    }
  }

  async function runAttempt(info) {
    const names = fileNames(info.attempt.attemptId);
    try {
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      info.rootSession.assertPlacement();
      if (info.cancelRequested) throw deliveryError('BACKUP_DELIVERY_CANCELLED', 409);
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'copying', phase: 'temp-create-intent' });
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      const temp = createOwnedTemp({ fs, rootFd: info.rootSession.fd,
        attemptId: info.attempt.attemptId, purpose: 'archive', uid: process.getuid() });
      info.archiveTempLeaf = temp.leaf;
      info.tempIdentity = temp.identity;
      info.writerFd = temp.fd;
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'copying', phase: 'temp-owned', tempIdentity: temp.identity });
      if (info.cancelRequested) throw deliveryError('BACKUP_DELIVERY_CANCELLED', 409);
      assertOwner(info.req, info.actor);
      info.rootSession.assertPlacement();
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'copying', phase: 'copying' });
      const copied = await copySource(info);
      if (info.cancelRequested) throw deliveryError('BACKUP_DELIVERY_CANCELLED', 409);
      const writerFd = info.writerFd;
      info.writerFd = null;
      syncAndCloseOwnedFd(info, writerFd);
      const actualTempIdentity = tempIdentityAtRoot(info, names.archiveTemp, info.tempIdentity);
      if (actualTempIdentity.size !== copied.bytes) throw deliveryError('BACKUP_DELIVERY_SOURCE_MISMATCH', 409);
      info.tempIdentity = actualTempIdentity;
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'verifying', phase: 'readback',
        tempIdentity: actualTempIdentity, copiedBytes: copied.bytes,
        outputSha256: copied.sha256, outputBytes: copied.bytes });
      assertOwner(info.req, info.actor);
      info.rootSession.assertPlacement();
      const tempRead = readOwnedFile({ fs, rootFd: info.rootSession.fd, leaf: names.archiveTemp,
        expectedIdentity: actualTempIdentity, uid: process.getuid(), maxBytes: MAX_BACKUP_UPLOAD_BYTES,
        expectedLinks: [1], crypto });
      if (tempRead.bytes !== info.attempt.sourceBytes || tempRead.sha256 !== info.attempt.sourceSha256) {
        throw deliveryError('BACKUP_DELIVERY_READBACK_UNCERTAIN', 503, true);
      }
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'verifying', phase: 'publication-intent',
        tempIdentity: tempRead.identity, outputSha256: tempRead.sha256, outputBytes: tempRead.bytes });
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      info.publicationPossible = true;
      const published = publishHardLink({ fs, rootFd: info.rootSession.fd,
        sourceLeaf: names.archiveTemp, finalLeaf: names.archive,
        expectedIdentity: tempRead.identity, uid: process.getuid() });
      if (!published.published) {
        info.publicationPossible = false;
        throw deliveryError('BACKUP_DELIVERY_CONFLICT', 409);
      }
      info.published = true;
      info.publishedIdentity = published.identity;
      assertOwner(info.req, info.actor);
      info.rootSession.assertPlacement();
      const finalRead = readOwnedFile({ fs, rootFd: info.rootSession.fd, leaf: names.archive,
        expectedIdentity: published.identity, uid: process.getuid(), maxBytes: MAX_BACKUP_UPLOAD_BYTES,
        expectedLinks: [2], crypto });
      if (finalRead.bytes !== info.attempt.sourceBytes || finalRead.sha256 !== info.attempt.sourceSha256) {
        throw deliveryError('BACKUP_DELIVERY_READBACK_UNCERTAIN', 503, true);
      }
      assertOwner(info.req, info.actor);
      const tempState = inspectOwnedLeaf({ fs, rootFd: info.rootSession.fd, leaf: names.archiveTemp,
        expectedIdentity: tempRead.identity, uid: process.getuid(), allowedLinks: [2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
      if (!tempState.present || !tempState.owned) throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
      removeOwnedLink({ fs, rootFd: info.rootSession.fd, leaf: names.archiveTemp,
        expectedIdentity: tempRead.identity, uid: process.getuid(), allowedLinks: [2] });
      syncDirectory({ fs, rootFd: info.rootSession.fd });
      const durableIdentity = tempIdentityAtRoot(info, names.archive, tempRead.identity);
      if (durableIdentity.nlink !== 1) throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
      info.publishedIdentity = durableIdentity;
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'verifying', phase: 'published',
        publishedIdentity: durableIdentity, tempIdentity: tempRead.identity,
        outputSha256: finalRead.sha256, outputBytes: finalRead.bytes });
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      const verifiedAt = isoInstant(Math.max(currentTime(), info.attempt.updatedAt));
      if (!verifiedAt) throw deliveryError('BACKUP_DELIVERY_IO_FAILED', 503, true);
      await createReceipt(info, verifiedAt);
      receiptTimeByAttempt.set(info.attempt.attemptId, info.receipt.verified_at);
      assertOwner(info.req, info.actor);
      assertCurrentDestination(info.attempt, info.rootSession);
      try { info.rootClosed = true; info.rootSession.close(); }
      catch (error) { info.quiescent = false; unsafeRuntime.add(info.attempt.attemptId); throw error; }
      const completedAt = Date.parse(verifiedAt);
      info.attempt = updateAttempt(info.attempt.attemptId, { status: 'verified', phase: 'complete',
        receiptIdentity: info.receiptIdentity, tempIdentity: null, outputSha256: info.attempt.sourceSha256,
        outputBytes: info.attempt.sourceBytes, errorCode: null, sourceHold: false,
        verifiedAt: completedAt, updatedAt: completedAt });
      info.completed = true;
    } catch (error) {
      await settleFailure(info, error);
    }
    return dto(currentRecord(info.attempt.attemptId) || info.attempt);
  }

  async function settleFailure(info, originalError) {
    const attemptId = info.attempt.attemptId;
    let error = originalError;
    if (!info.sourceReleased) {
      try { await settleSource(info); } catch (closeError) { error = closeError; }
    }
    try { closeWriter(info); } catch (closeError) { error = closeError; }
    const currentAttempt = currentRecord(attemptId) || info.attempt;
    const publicationPossible = info.published || info.publicationPossible || currentAttempt.publishedIdentity !== null ||
      ['published', 'receipt-published', 'complete'].includes(currentAttempt.phase);
    if (!publicationPossible &&
        info.quiescent !== false && !error?.uncertain) {
      let cleanupComplete = true;
      try {
        if (info.tempIdentity && info.rootSession && !info.rootClosed) {
          const names = fileNames(attemptId);
          const temp = inspectOwnedLeaf({ fs, rootFd: info.rootSession.fd, leaf: names.archiveTemp,
            expectedIdentity: info.tempIdentity, uid: process.getuid(), allowedLinks: [1], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
          if (temp.present && temp.owned) {
            removeOwnedLink({ fs, rootFd: info.rootSession.fd, leaf: names.archiveTemp,
              expectedIdentity: info.tempIdentity, uid: process.getuid(), allowedLinks: [1] });
            syncDirectory({ fs, rootFd: info.rootSession.fd });
          } else if (temp.present || !temp.owned) cleanupComplete = false;
        }
      } catch (_) { cleanupComplete = false; }
      if (info.rootSession && !info.rootClosed) {
        try { info.rootClosed = true; info.rootSession.close(); }
        catch (_) { cleanupComplete = false; info.quiescent = false; unsafeRuntime.add(attemptId); }
      }
      if (cleanupComplete && info.sourceClosed && info.quiescent !== false &&
          (error?.code === 'BACKUP_DELIVERY_CANCELLED' || !info.published)) {
        const cancelled = error?.code === 'BACKUP_DELIVERY_CANCELLED' || info.cancelRequested;
        const code = cancelled ? null : fixedErrorCode(error);
        try {
          info.attempt = updateAttempt(attemptId, { status: cancelled ? 'cancelled' : 'failed',
            phase: cancelled ? 'cancelled' : 'failed', tempIdentity: null,
            receiptIdentity: null, copiedBytes: info.copiedBytes || 0, outputSha256: null, outputBytes: null,
            errorCode: code, sourceHold: false });
          return;
        } catch (journalError) { error = journalError; }
      }
    }
    if (info.rootSession && !info.rootClosed) {
      try { info.rootClosed = true; info.rootSession.close(); }
      catch (_) { info.quiescent = false; unsafeRuntime.add(attemptId); }
    }
    markUncertain(info, error, phaseIsPublished(currentRecord(attemptId) || info.attempt)
      ? (currentRecord(attemptId)?.phase || info.attempt.phase) : 'reconciliation-required');
  }


  return Object.freeze({ sourceLease, releaseLease, settleSource, closeWriter, copySource,
    runAttempt, tempIdentityAtRoot, createReceipt });
}

module.exports = Object.freeze({ createBackupDestinationExecution });
