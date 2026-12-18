'use strict';

const defaultCrypto = require('node:crypto');
const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const { openDestinationRoot } = require('../backup-destination-config');
const { acquireDestinationSharedFenceAsync } = require('../backup-retention-fences');
const { createBackupDestinationExecution } = require('../backup-destination-execution');
const { createBackupDestinationOperationOwner, trackBackupDestinationSourceCleanup,
  requestBackupDestinationSourceRelease, createBackupDestinationSessionCloser } =
  require('../backup-destination-runtime');
const { createBackupDestinationSourceReleaseCoordinator } = require('../backup-destination-source-release');
const {
  MAX_RECEIPT_BYTES, safeCode, readOwnedFile,
  inspectOwnedLeaf, inspectReceipt, publishHardLink, removeOwnedLink, syncDirectory, fileNames
} = require('../backup-destination-publication');
const {
  MAX_BACKUP_UPLOAD_BYTES, exactRecord, validUuid, validSha256, deliveryError, fixedErrorCode: errorCode,
  parseCreationRequest, parsePreviewQuery, requestFingerprint, sameRequest,
  destinationJournalIdentity, riskCondition, isoInstant, safeCapacity,
  validateReceiptBytes, phaseIsPublished, cancellable, publicAttempt,
  sourceMetadataMatches, directoryIdentityMatches, progressPhase
} = require('../backup-destination-contract');

const MAX_PUBLIC_ATTEMPTS = 128;
const MAX_COPY_CHUNK_BYTES = 1024 * 1024;
const PROGRESS_CHECKPOINT_BYTES = 16 * 1024 * 1024;
const PUBLIC_DESTINATION_CODES = Object.freeze({ filesystem_unsupported: 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED' });

function fixedErrorCode(error) { return errorCode(error, safeCode); }

function publicDestinationCode(destination) {
  if (destination.state === 'available') return null;
  return PUBLIC_DESTINATION_CODES[destination.code] || 'BACKUP_DELIVERY_DESTINATION_UNAVAILABLE';
}

function handleTaskRejection(info, active, markUncertain) {
  if (active.get(info.attempt.attemptId) === info) active.delete(info.attempt.attemptId);
  return markUncertain(info, deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true));
}

function createBackupDestinationService(deps = {}) {
  const fs = deps.fs || defaultFs, path = deps.path || defaultPath, crypto = deps.crypto || defaultCrypto;
  const now = deps.now || Date.now;
  const { getOwner, isOwnerLive, artifactProvider, journal, assessFutureAllocations,
    runtimeLifecycle = null, config } = deps;
  if (typeof now !== 'function' || typeof getOwner !== 'function' || typeof isOwnerLive !== 'function' ||
      !artifactProvider || typeof artifactProvider.acquire !== 'function' || !journal ||
      typeof journal.status !== 'function' ||
      typeof journal.getAttempt !== 'function' || typeof journal.findByIdempotencyKey !== 'function' ||
      typeof journal.createAttempt !== 'function' || typeof journal.updateAttempt !== 'function' ||
      typeof assessFutureAllocations !== 'function' || !config || typeof crypto.createHash !== 'function') {
    throw new TypeError('Backup destination service dependencies are incomplete.');
  }

  const active = new Map(), pendingCreates = new Map(), attemptCache = new Map();
  const capacityByAttempt = new Map(), receiptTimeByAttempt = new Map();
  const overrides = new Map(), unsafeRuntime = new Set();
  const operationOwner = createBackupDestinationOperationOwner();
  let accepting = true;
  let resourceClosing = false;
  const closeDestinationSession = createBackupDestinationSessionCloser(unsafeRuntime,
    () => deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true));

  function currentTime() {
    let value;
    try { value = now(); } catch (_) { value = NaN; }
    if (value instanceof Date) value = value.getTime();
    if (!Number.isSafeInteger(value) || value < 0) throw deliveryError('BACKUP_DELIVERY_IO_FAILED', 503);
    return value;
  }

  function ownerFor(req) {
    let actor;
    try { actor = getOwner(req); } catch (_) { actor = null; }
    let live = false;
    try { live = Boolean(actor && isOwnerLive(actor) === true); } catch (_) {}
    if (!actor || !live) throw deliveryError('BACKUP_DELIVERY_AUTHORITY_REQUIRED', 403);
    return actor;
  }

  function sameActor(left, right) {
    return Boolean(left && right && left.userId === right.userId && left.sessionId === right.sessionId &&
      left.authorityRevision === right.authorityRevision);
  }

  function assertOwner(req, actor) {
    const fresh = ownerFor(req);
    if (actor && !sameActor(actor, fresh)) throw deliveryError('BACKUP_DELIVERY_AUTHORITY_REQUIRED', 403);
    return fresh;
  }

  function snapshot() {
    try {
      if (typeof config === 'function') return config();
      if (typeof config.snapshot === 'function') return config.snapshot();
      return config;
    } catch (_) { return Object.freeze({ enabled: true, state: 'invalid-configuration', revision: null, destinations: Object.freeze([]) }); }
  }

  function findDestination(current, id) {
    return Array.isArray(current?.destinations) ? current.destinations.find(item => item?.id === id) || null : null;
  }

  async function openRoot(destination) {
    let session;
    try {
      session = typeof config.openDestination === 'function'
        ? config.openDestination(destination)
        : openDestinationRoot({ destination, fs, path, effectiveUid: () => process.getuid(),
          readMountInfo: config.readMountInfo });
      if (!session || typeof session.assertPlacement !== 'function' || typeof session.close !== 'function' ||
          !Number.isSafeInteger(session.fd) || !directoryIdentityMatches(session.identity, destination.identity)) {
        throw deliveryError('BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 503);
      }
      session.assertPlacement();
      const fenceFn = typeof deps.acquireSharedFenceFn === 'function'
        ? deps.acquireSharedFenceFn : acquireDestinationSharedFenceAsync;
      await fenceFn({ fd: session.fd, spawn: deps.spawn, spawnSync: deps.spawnSync });
      return session;
    } catch (error) {
      let closeFailed = false;
      if (session) { try { session.close(); } catch (_) { closeFailed = true; } }
      if (closeFailed) {
        unsafeRuntime.add('backup:destinations:unbound-root');
        throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
      }
      if (error?.code === 'BACKUP_DELIVERY_CLOSE_UNCERTAIN') {
        unsafeRuntime.add('backup:destinations:unbound-root');
        throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
      }
      throw deliveryError('BACKUP_DELIVERY_DESTINATION_UNAVAILABLE', 503);
    }
  }

  function assertCurrentDestination(attempt, session) {
    const current = snapshot();
    const destination = findDestination(current, attempt.destinationId);
    if (!current?.enabled || current.state !== 'available' || current.revision !== attempt.configRevision ||
        !destination || destination.state !== 'available') throw deliveryError('BACKUP_DELIVERY_CONFIG_STALE', 409);
    const identity = destinationJournalIdentity(destination, crypto);
    if (!directoryIdentityMatches(identity, attempt.destinationIdentity)) throw deliveryError('BACKUP_DELIVERY_CONFIG_STALE', 409);
    session.assertPlacement();
    return { current, destination, identity };
  }

  function assessCapacity(destination, sourceBytes) {
    let result;
    try {
      result = assessFutureAllocations([{ id: 'backup-delivery', targetPath: destination.root,
        phases: { copy: { kind: 'exact', bytes: sourceBytes },
          receipt: { kind: 'estimate', bytes: MAX_RECEIPT_BYTES } } }],
      { fs, path, clock: () => new Date(currentTime()).toISOString(), effectiveUid: () => process.getuid() });
    } catch (_) { result = null; }
    let capacity;
    try { capacity = safeCapacity(result || {}); }
    catch (_) { capacity = Object.freeze({ status: 'unknown', checked_at: null, process_identity: 'unverified',
      members: Object.freeze([]), pools: Object.freeze([]) }); }
    if (capacity.status === 'insufficient') throw deliveryError('BACKUP_DELIVERY_CAPACITY_INSUFFICIENT', 507);
    return capacity;
  }

  function updateAttempt(attemptId, patch) {
    const current = journal.getAttempt(attemptId) || attemptCache.get(attemptId);
    if (!current) throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true);
    const requestedAt = Number.isSafeInteger(patch.updatedAt) ? patch.updatedAt : currentTime();
    const at = Math.max(current.updatedAt, requestedAt);
    const operation = ['completion-uncertain', 'reconciliation-required'].includes(current.status) &&
      typeof journal.reconcileAttempt === 'function' ? journal.reconcileAttempt : journal.updateAttempt;
    let updated;
    try { updated = operation.call(journal, attemptId, { ...patch, updatedAt: at }); }
    catch (_) { throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true); }
    if (!updated) throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true);
    attemptCache.set(attemptId, updated);
    overrides.delete(attemptId);
    return updated;
  }

  function markUncertain(info, error, phase = null) {
    const attemptId = info.attempt.attemptId;
    const code = fixedErrorCode(error);
    const current = journal.getAttempt(attemptId) || attemptCache.get(attemptId) || info.attempt;
    const requiresReconciliation = phase === 'reconciliation-required' ||
      current.status === 'reconciliation-required' || current.phase === 'complete';
    const nextPhase = requiresReconciliation ? 'reconciliation-required' : (phase || current.phase);
    const nextStatus = requiresReconciliation ? 'reconciliation-required' : 'completion-uncertain';
    const override = { status: nextStatus, phase: nextPhase,
      errorCode: code === 'BACKUP_DELIVERY_IO_FAILED' ? 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN' : code };
    overrides.set(attemptId, override);
    try {
      info.attempt = updateAttempt(attemptId, { status: nextStatus, phase: nextPhase,
        errorCode: override.errorCode });
    } catch (_) {}
    if (info.quiescent === false || safeCode(error) === 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' ||
        safeCode(error) === 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE') unsafeRuntime.add(attemptId);
    return publicAttempt(info.attempt, capacityByAttempt.get(attemptId) || null, override);
  }

  function currentRecord(attemptId) {
    let attempt;
    try { attempt = journal.getAttempt(attemptId); } catch (_) {}
    if (attempt) attemptCache.set(attemptId, attempt);
    return attempt || attemptCache.get(attemptId) || null;
  }

  function sourceReleaseDto(attempt, code = 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED') {
    return publicAttempt(attempt, capacityByAttempt.get(attempt.attemptId) || null,
      { errorCode: code }, receiptTimeByAttempt.get(attempt.attemptId) || null, true);
  }

  function dto(attempt, pending = null) {
    return publicAttempt(attempt, capacityByAttempt.get(attempt.attemptId) || null,
      overrides.get(attempt.attemptId) || null, receiptTimeByAttempt.get(attempt.attemptId) || null,
      sourceReleaseCoordinator.required(attempt, pending));
  }

  async function rootForAttempt(attempt, current) {
    const destination = findDestination(current, attempt.destinationId);
    if (!destination || destination.state !== 'available' || current.revision !== attempt.configRevision) {
      throw deliveryError('BACKUP_DELIVERY_CONFIG_STALE', 409);
    }
    const identity = destinationJournalIdentity(destination, crypto);
    if (!directoryIdentityMatches(identity, attempt.destinationIdentity)) throw deliveryError('BACKUP_DELIVERY_CONFIG_STALE', 409);
    return { destination, session: await openRoot(destination), identity, closeAttempted: false, closeFailed: false };
  }

  const sourceReleaseCoordinator = createBackupDestinationSourceReleaseCoordinator({ fs, crypto, journal,
    artifactProvider, unsafeRuntime, journalPendingAttempts,
    isActive: attemptId => active.has(attemptId),
    rememberAttempt: attempt => attemptCache.set(attempt.attemptId, attempt), rootForAttempt,
    closeDestinationSession, assertOwner, assertCurrentDestination, sourceReleaseDto, dto,
    snapshot });

  const execution = createBackupDestinationExecution({ fs, crypto, artifactProvider, updateAttempt,
    assertOwner, assertCurrentDestination, currentRecord, dto, markUncertain, fixedErrorCode,
    currentTime, receiptTimeByAttempt, unsafeRuntime,
    trackSourceCleanup: (consumerId, cleanup) => trackBackupDestinationSourceCleanup(
      operationOwner, unsafeRuntime, consumerId, cleanup),
    MAX_COPY_CHUNK_BYTES, PROGRESS_CHECKPOINT_BYTES });
  const { sourceLease, releaseLease, runAttempt, createReceipt } = execution;

  function launch(info) {
    const task = operationOwner.run(`attempt-run:${info.attempt.attemptId}`, () => runAttempt(info));
    info.task = task;
    active.set(info.attempt.attemptId, info);
    task.then(() => {
      if (active.get(info.attempt.attemptId) === info) active.delete(info.attempt.attemptId);
    }, handleTaskRejection.bind(null, info, active, markUncertain));
    return info;
  }

  function attemptRecord(attemptId) {
    let record;
    try { record = journal.getAttempt(attemptId); } catch (_) { record = null; }
    if (record) attemptCache.set(attemptId, record);
    if (!record && journal.status?.().blocked) throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true);
    return record || attemptCache.get(attemptId) || null;
  }

  async function startNewAttempt(req, actor, request, fingerprint, destination) {
    if (!accepting) throw deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true);
    let rootSession;
    let handle;
    let attempt;
    let consumerId = null;
    try {
      rootSession = await openRoot(destination);
      assertOwner(req, actor);
      rootSession.assertPlacement();
      consumerId = crypto.randomUUID();
      if (!validUuid(consumerId)) throw deliveryError('BACKUP_DELIVERY_IO_FAILED', 503);
      const acquired = sourceLease(request, consumerId);
      handle = acquired.handle;
      const metadata = acquired.metadata;
      assertOwner(req, actor);
      rootSession.assertPlacement();
      const destIdentity = destinationJournalIdentity(destination, crypto);
      const condition = riskCondition(metadata.identity, destIdentity);
      if (condition !== request.riskCondition) throw deliveryError('BACKUP_DELIVERY_CONFIG_STALE', 409);
      const capacity = assessCapacity(destination, request.sourceBytes);
      assertOwner(req, actor);
      rootSession.assertPlacement();
      const timestamp = currentTime();
      const record = { attemptId: consumerId, idempotencyKey: request.idempotencyKey, requestFingerprint: fingerprint,
        destinationId: request.destinationId, destinationLabel: destination.label, destinationKind: destination.kind,
        configRevision: request.configRevision, sourceJobId: request.sourceJobId,
        sourceSha256: request.sourceSha256, sourceBytes: request.sourceBytes,
        sourceFormatVersion: metadata.archiveVersion, sourceKind: metadata.kind,
        sourceSelection: metadata.selection ? { ...metadata.selection } : null,
        sourceIdentity: { ...metadata.identity }, destinationIdentity: destIdentity,
        riskAcknowledged: true, riskCondition: condition, status: 'accepted', phase: 'accepted', resumePhase: 'accepted',
        sourceHold: true, createdAt: timestamp, updatedAt: timestamp, verifiedAt: null, tempIdentity: null,
        publishedIdentity: null, receiptIdentity: null, copiedBytes: 0,
        outputSha256: null, outputBytes: null, errorCode: null };
      try { attempt = journal.createAttempt(record); }
      catch (_) { throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true); }
      if (!attempt) throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true);
      attemptCache.set(consumerId, attempt);
      try { attempt = updateAttempt(consumerId, { status: 'accepted', phase: 'source-acquired' }); }
      catch (_) { throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true); }
      capacityByAttempt.set(consumerId, capacity);
      const info = launch({ req, actor, attempt, request, handle, rootSession,
        sourceReleased: false, sourceClosed: false, writerFd: null, rootClosed: false,
        quiescent: true, copiedBytes: 0, published: false, cancelRequested: false });
      handle = null;
      rootSession = null;
      return dto(info.attempt);
    } catch (error) {
      if (handle) {
        try { await trackBackupDestinationSourceCleanup(operationOwner, unsafeRuntime, consumerId,
          () => releaseLease(handle)); }
        catch (cleanupError) { error = cleanupError; }
      }
      if (rootSession) {
        try { rootSession.close(); }
        catch (_) {
          unsafeRuntime.add(consumerId || 'backup:destinations:unbound-root');
          error = deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
        }
      }
      if (attempt) {
        if (consumerId && (unsafeRuntime.has(consumerId) ||
            unsafeRuntime.has(`backup:destinations:source-cleanup:${consumerId}`))) {
          return markUncertain({ attempt, quiescent: false }, error, 'reconciliation-required');
        }
        return dto(attempt);
      }
      throw error;
    }
  }

  async function previewSource(req, actor, current, preview) {
    const temporaryId = crypto.randomUUID();
    const request = { sourceJobId: preview.sourceJobId, sourceSha256: preview.sourceSha256,
      sourceBytes: preview.sourceBytes };
    assertOwner(req, actor);
    const acquired = sourceLease(request, temporaryId);
    try {
      assertOwner(req, actor);
      const results = new Map();
      for (const destination of current.destinations || []) {
        if (destination.state !== 'available') { results.set(destination.id, 'unknown'); continue; }
        let session;
        try {
          session = await openRoot(destination);
          assertOwner(req, actor);
          session.assertPlacement();
          results.set(destination.id, riskCondition(acquired.metadata.identity, destination.identity));
        } catch (_) { results.set(destination.id, 'unknown'); }
        finally { if (session) {
          try { session.close(); }
          catch (_) { results.set(destination.id, 'unknown'); unsafeRuntime.add('backup:destinations:preview-root'); }
        } }
      }
      return results;
    } finally {
      await trackBackupDestinationSourceCleanup(operationOwner, unsafeRuntime, temporaryId,
        () => releaseLease(acquired.handle));
      assertOwner(req, actor);
    }
  }

  function journalPendingAttempts() {
    let journalStatus;
    try { journalStatus = journal.status(); }
    catch (_) { return { attempts: [], blocked: true, missingList: false }; }
    if (journalStatus?.blocked) return { attempts: [], blocked: true, missingList: false };
    if (typeof journal.listPending !== 'function') return { attempts: [], blocked: false,
      missingList: (journalStatus?.attempts || 0) > 0 };
    try {
      const list = journal.listPending();
      if (!Array.isArray(list)) return { attempts: [], blocked: true, missingList: false };
      return { attempts: list.slice(0, MAX_PUBLIC_ATTEMPTS), blocked: false, missingList: false };
    } catch (_) { return { attempts: [], blocked: true, missingList: false }; }
  }

  function pendingAttempts() { return sourceReleaseCoordinator.projectPending(journalPendingAttempts()); }

  async function getStatus(req, query = {}, actor = null, preview = undefined) {
    actor = actor || ownerFor(req);
    preview = preview === undefined ? parsePreviewQuery(query) : preview;
    const current = snapshot();
    const pending = pendingAttempts();
    let risk = null;
    if (preview) risk = await previewSource(req, actor, current, preview);
    const destinationDtos = Array.isArray(current?.destinations) ? current.destinations.slice(0, 16).map(destination => ({
      id: destination.id, label: destination.label, kind: destination.kind,
      state: destination.state === 'available' ? 'available' : 'unavailable',
      code: publicDestinationCode(destination),
      risk_condition: preview ? (risk.get(destination.id) || 'unknown') : null,
      independence: 'unverified'
    })) : [];
    let state = ['disabled', 'invalid-configuration', 'available'].includes(current?.state)
      ? current.state : 'invalid-configuration';
    const unresolved = pending.attempts.some(attempt =>
      ['completion-uncertain', 'reconciliation-required'].includes(attempt.status) ||
      sourceReleaseCoordinator.required(attempt, pending));
    if (pending.blocked || pending.missingList || unresolved) state = 'reconciliation-required';
    else if (!current?.enabled && pending.attempts.length > 0) state = 'reconciliation-required';
    const attempts = pending.attempts.map(attempt => dto(attempt, pending));
    return Object.freeze({ enabled: current?.enabled === true, state,
      config_revision: validSha256(current?.revision) ? current.revision : null,
      destinations: Object.freeze(destinationDtos.map(Object.freeze)), attempts: Object.freeze(attempts) });
  }

  async function status(req, query = {}) {
    const actor = ownerFor(req);
    const preview = parsePreviewQuery(query);
    if (!preview) return getStatus(req, query, actor, preview);
    if (resourceClosing) return Promise.reject(deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true));
    return operationOwner.run(null, () => {
      if (resourceClosing) throw deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true);
      return getStatus(req, query, actor, preview);
    });
  }

  async function getDelivery(req, attemptId) {
    ownerFor(req);
    if (!validUuid(attemptId)) throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
    const attempt = attemptRecord(attemptId);
    if (!attempt) throw deliveryError('BACKUP_DELIVERY_NOT_FOUND', 404);
    return dto(attempt);
  }

  async function createDelivery(req, body) {
    const actor = ownerFor(req);
    const request = parseCreationRequest(body);
    const fingerprint = requestFingerprint(request, crypto);
    if (!accepting) throw deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true);
    const pendingCreate = pendingCreates.get(request.idempotencyKey);
    if (pendingCreate) {
      if (pendingCreate.fingerprint !== fingerprint) throw deliveryError('BACKUP_DELIVERY_CONFLICT', 409);
      assertOwner(req, actor);
      const result = await pendingCreate.promise;
      assertOwner(req, actor);
      return result;
    }
    let existing;
    try { existing = journal.findByIdempotencyKey(request.idempotencyKey); }
    catch (_) { throw deliveryError('BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503, true); }
    if (existing) {
      if (!sameRequest(existing, request, fingerprint)) throw deliveryError('BACKUP_DELIVERY_CONFLICT', 409);
      assertOwner(req, actor);
      if (active.has(existing.attemptId)) return reconcileExisting(req, actor, existing, request, fingerprint, false);
      const result = await operationOwner.run(`attempt-reconcile:${existing.attemptId}`,
        () => {
          if (!accepting) throw deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true);
          return reconcileExisting(req, actor, existing, request, fingerprint, false);
        }, true);
      assertOwner(req, actor);
      return result;
    }
    const current = snapshot();
    if (!current?.enabled || current.state !== 'available') {
      throw deliveryError(current?.state === 'disabled' || current?.state === 'invalid-configuration'
        ? 'BACKUP_DELIVERY_CONFIG_UNAVAILABLE' : 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE', 503);
    }
    if (request.configRevision !== current.revision) throw deliveryError('BACKUP_DELIVERY_CONFIG_STALE', 409);
    const destination = findDestination(current, request.destinationId);
    if (!destination || destination.state !== 'available') throw deliveryError('BACKUP_DELIVERY_CONFIG_UNAVAILABLE', 503);
    const promise = operationOwner.run(`new-create:${request.idempotencyKey}`,
      () => startNewAttempt(req, actor, request, fingerprint, destination));
    const entry = { fingerprint, promise };
    pendingCreates.set(request.idempotencyKey, entry);
    promise.then(() => {
      if (pendingCreates.get(request.idempotencyKey) === entry) pendingCreates.delete(request.idempotencyKey);
    }, () => {
      if (pendingCreates.get(request.idempotencyKey) === entry) pendingCreates.delete(request.idempotencyKey);
    });
    return promise;
  }

  async function cancelDelivery(req, attemptId, body) {
    const actor = ownerFor(req);
    if (!validUuid(attemptId) || !exactRecord(body, [])) throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
    if (!accepting) throw deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true);
    const attempt = attemptRecord(attemptId);
    if (!attempt) throw deliveryError('BACKUP_DELIVERY_NOT_FOUND', 404);
    assertOwner(req, actor);
    if (!cancellable(attempt)) return dto(attempt);
    if (!active.has(attemptId)) {
      const result = await operationOwner.run(`attempt-reconcile:${attemptId}`, async () => {
        if (!accepting) throw deliveryError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', 503, true);
        const current = attemptRecord(attemptId);
        if (!current) throw deliveryError('BACKUP_DELIVERY_NOT_FOUND', 404);
        assertOwner(req, actor);
        return cancelAttempt(req, actor, current);
      });
      assertOwner(req, actor);
      return result;
    }
    return cancelAttempt(req, actor, attempt);
  }

  async function cancelAttempt(req, actor, attempt) {
    const attemptId = attempt.attemptId;
    assertOwner(req, actor);
    if (!cancellable(attempt)) return dto(attempt);
    const info = active.get(attemptId);
    if (info) {
      if (info.cancelRequested || attempt.status === 'cancel-requested') {
        return dto(currentRecord(attemptId) || attempt);
      }
      try { info.attempt = updateAttempt(attemptId, { status: 'cancel-requested', phase: 'cancel-requested' }); }
      catch (error) { overrides.set(attemptId, { status: 'completion-uncertain', phase: attempt.phase,
        errorCode: fixedErrorCode(error) }); }
      info.cancelRequested = true;
      requestBackupDestinationSourceRelease(operationOwner, unsafeRuntime, execution.releaseLease, info);
      const current = currentRecord(attemptId) || attempt;
      return dto(current);
    }
    return reconcileExisting(req, actor, attempt, null, null, true);
  }

  async function reconcileExisting(req, actor, attempt, request, fingerprint, cancelRequested) {
    const activeInfo = active.get(attempt.attemptId);
    if (activeInfo) {
      assertOwner(req, actor);
      return dto(currentRecord(attempt.attemptId) || attempt);
    }
    const sourceReleasePending = sourceReleaseCoordinator.required(attempt);
    if (sourceReleasePending) {
      assertOwner(req, actor);
      return sourceReleaseCoordinator.reconcile(req, actor, attempt, request, fingerprint);
    }
    if (['verified', 'failed', 'cancelled'].includes(attempt.status)) return dto(attempt);
    if (unsafeRuntime.has(attempt.attemptId)) {
      const unresolved = { status: 'reconciliation-required', phase: 'reconciliation-required',
        errorCode: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' };
      overrides.set(attempt.attemptId, unresolved);
      return publicAttempt(attempt, capacityByAttempt.get(attempt.attemptId) || null, unresolved);
    }
    const current = snapshot();
    let destinationSession;
    try { destinationSession = await rootForAttempt(attempt, current); }
    catch (_) {
      assertOwner(req, actor);
      const unresolved = { status: 'reconciliation-required', phase: 'reconciliation-required',
        errorCode: 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED' };
      overrides.set(attempt.attemptId, unresolved);
      return publicAttempt(attempt, capacityByAttempt.get(attempt.attemptId) || null, unresolved);
    }
    try {
      assertOwner(req, actor);
    } catch (authError) {
      closeDestinationSession(destinationSession, attempt.attemptId);
      throw authError;
    }
    const attemptPhase = progressPhase(attempt);
    if (['accepted', 'source-acquired'].includes(attemptPhase) && !cancelRequested) {
      if (!request) { closeDestinationSession(destinationSession, attempt.attemptId); return dto(attempt); }
      let handle;
      try {
        const acquired = sourceLease(request, attempt.attemptId);
        handle = acquired.handle;
        if (!sourceMetadataMatches(attempt, acquired.metadata)) throw deliveryError('BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 409);
        const capacity = assessCapacity(destinationSession.destination, attempt.sourceBytes);
        capacityByAttempt.set(attempt.attemptId, capacity);
        const resumedAttempt = attemptPhase === 'accepted'
          ? updateAttempt(attempt.attemptId, { status: 'accepted', phase: 'source-acquired' }) : attempt;
        const info = launch({ req, actor, attempt: resumedAttempt, request, handle, rootSession: destinationSession.session,
          sourceReleased: false, sourceClosed: false, writerFd: null, rootClosed: false,
          quiescent: true, copiedBytes: 0, published: false, cancelRequested: false });
        handle = null; destinationSession = null;
        return dto(info.attempt);
      } catch (error) {
        let quiescent = true;
        if (handle) {
          try { await releaseLease(handle); }
          catch (closeError) { error = closeError; quiescent = false; unsafeRuntime.add(attempt.attemptId); }
        }
        if (destinationSession) {
          try { closeDestinationSession(destinationSession, attempt.attemptId); }
          catch (closeError) { error = closeError; quiescent = false; }
        }
        return markUncertain({ attempt, rootSession: destinationSession?.session,
          quiescent: quiescent && !unsafeRuntime.has(attempt.attemptId) }, error, 'reconciliation-required');
      }
    }
    if (['accepted', 'source-acquired'].includes(attemptPhase) && cancelRequested) {
      try { closeDestinationSession(destinationSession, attempt.attemptId); }
      catch (error) {
        return markUncertain({ attempt, rootSession: destinationSession.session, quiescent: false }, error,
          'reconciliation-required');
      }
      try {
        if (attempt.status !== 'cancel-requested') {
          updateAttempt(attempt.attemptId, { status: 'cancel-requested', phase: 'cancel-requested' });
        }
        return dto(updateAttempt(attempt.attemptId, { status: 'cancelled', phase: 'cancelled', sourceHold: false }));
      }
      catch (error) { return markUncertain({ attempt }, error, 'reconciliation-required'); }
    }
    if (!phaseIsPublished(attempt)) {
      return reconcileUnpublished(req, actor, attempt, destinationSession, cancelRequested, request, fingerprint);
    }
    return reconcilePublished(req, actor, attempt, destinationSession);
  }

  async function reconcileUnpublished(req, actor, attempt, destinationSession, cancelRequested, request, fingerprint) {
    const { session } = destinationSession;
    const names = fileNames(attempt.attemptId);
    try {
      assertOwner(req, actor);
      session.assertPlacement();
      const final = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archive,
        expectedIdentity: attempt.tempIdentity, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
      if (progressPhase(attempt) === 'temp-create-intent' && !attempt.tempIdentity) {
        const temporary = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
          expectedIdentity: null, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
        if (temporary.present) throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
      }
      if (final.present) throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
      if (attempt.tempIdentity) {
        const temporary = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
          expectedIdentity: attempt.tempIdentity, uid: process.getuid(), allowedLinks: [1], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
        if (temporary.present && temporary.owned) {
          removeOwnedLink({ fs, rootFd: session.fd, leaf: names.archiveTemp,
            expectedIdentity: attempt.tempIdentity, uid: process.getuid(), allowedLinks: [1] });
          syncDirectory({ fs, rootFd: session.fd });
        } else if (temporary.present) throw deliveryError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', 503, true);
      }
      assertOwner(req, actor);
      closeDestinationSession(destinationSession, attempt.attemptId);
      const cancelled = cancelRequested || attempt.status === 'cancel-requested' || progressPhase(attempt) === 'cancel-requested';
      const updated = updateAttempt(attempt.attemptId, { status: cancelled ? 'cancelled' : 'failed',
        phase: cancelled ? 'cancelled' : 'failed', tempIdentity: null, copiedBytes: attempt.copiedBytes,
        outputSha256: null, outputBytes: null, errorCode: cancelled ? null : 'BACKUP_DELIVERY_RECONCILIATION_REQUIRED',
        sourceHold: true });
      if (request && sourceReleaseCoordinator.required(updated)) {
        return sourceReleaseCoordinator.reconcile(req, actor, updated, request, fingerprint);
      }
      return dto(updated);
    } catch (error) {
      if (session) { try { closeDestinationSession(destinationSession, attempt.attemptId); } catch (_) {} }
      return markUncertain({ attempt, rootSession: session, quiescent: !unsafeRuntime.has(attempt.attemptId) }, error,
        'reconciliation-required');
    }
  }

  async function reconcilePublished(req, actor, attempt, destinationSession) {
    const { session } = destinationSession;
    const names = fileNames(attempt.attemptId);
    async function publishMissingReceipt(archive, durableArchive, reconciledAttempt) {
      const receiptTemp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receiptTemp,
        expectedIdentity: null, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
      const receiptFinal = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.receipt,
        expectedIdentity: null, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_RECEIPT_BYTES });
      if (receiptTemp.present || receiptFinal.present) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      const verifiedAt = isoInstant(Math.max(currentTime(), attempt.updatedAt));
      if (!verifiedAt) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      const info = { req, actor, attempt: currentRecord(attempt.attemptId) || reconciledAttempt,
        rootSession: session, sourceReleased: true, sourceClosed: true, writerFd: null,
        rootClosed: false, quiescent: true, copiedBytes: attempt.sourceBytes,
        published: true, publishedIdentity: durableArchive.identity, cancelRequested: false };
      const receipt = await createReceipt(info, verifiedAt);
      receiptTimeByAttempt.set(attempt.attemptId, receipt.verified_at);
      assertOwner(req, actor);
      assertCurrentDestination(currentRecord(attempt.attemptId) || info.attempt, session);
      closeDestinationSession(destinationSession, attempt.attemptId);
      const updated = updateAttempt(attempt.attemptId, { status: 'verified', phase: 'complete',
        publishedIdentity: durableArchive.identity, receiptIdentity: info.receiptIdentity,
        tempIdentity: null, outputSha256: archive.sha256, outputBytes: archive.bytes, errorCode: null,
        sourceHold: false, verifiedAt: Date.parse(receipt.verified_at), updatedAt: Date.parse(receipt.verified_at) });
      overrides.delete(attempt.attemptId);
      return dto(updated);
    }
    try {
      assertOwner(req, actor);
      session.assertPlacement();
      const proofIdentity = attempt.publishedIdentity || attempt.tempIdentity;
      if (!proofIdentity) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      let final = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archive,
        expectedIdentity: proofIdentity, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
      if (!final.present && progressPhase(attempt) === 'publication-intent') {
        const temp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
          expectedIdentity: attempt.tempIdentity, uid: process.getuid(), allowedLinks: [1], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
        if (!temp.present || !temp.owned) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
        const linked = publishHardLink({ fs, rootFd: session.fd, sourceLeaf: names.archiveTemp,
          finalLeaf: names.archive, expectedIdentity: attempt.tempIdentity, uid: process.getuid() });
        if (!linked.published) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
        final = { present: true, owned: true, identity: linked.identity };
      }
      if (!final.present || !final.owned) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      const archive = readOwnedFile({ fs, rootFd: session.fd, leaf: names.archive,
        expectedIdentity: final.identity, uid: process.getuid(), maxBytes: MAX_BACKUP_UPLOAD_BYTES,
        expectedLinks: [1, 2], crypto });
      if (archive.bytes !== attempt.sourceBytes || archive.sha256 !== attempt.sourceSha256) {
        throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      }
      const temp = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archiveTemp,
        expectedIdentity: attempt.tempIdentity, uid: process.getuid(), allowedLinks: [1, 2], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
      if (temp.present && temp.owned) {
        removeOwnedLink({ fs, rootFd: session.fd, leaf: names.archiveTemp,
          expectedIdentity: attempt.tempIdentity, uid: process.getuid(), allowedLinks: [2] });
      } else if (temp.present) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      syncDirectory({ fs, rootFd: session.fd });
      const durableArchive = inspectOwnedLeaf({ fs, rootFd: session.fd, leaf: names.archive,
        expectedIdentity: attempt.tempIdentity || final.identity, uid: process.getuid(), allowedLinks: [1], maxBytes: MAX_BACKUP_UPLOAD_BYTES });
      if (!durableArchive.present || !durableArchive.owned || durableArchive.identity.nlink !== 1) {
        throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      }
      let reconciledAttempt = currentRecord(attempt.attemptId) || attempt;
      if (!['published', 'receipt-published', 'complete'].includes(progressPhase(reconciledAttempt)) ||
          !reconciledAttempt.publishedIdentity) {
        reconciledAttempt = updateAttempt(attempt.attemptId, { status: 'verifying', phase: 'published',
          publishedIdentity: durableArchive.identity, copiedBytes: attempt.sourceBytes,
          outputSha256: attempt.sourceSha256, outputBytes: attempt.sourceBytes });
      }
      if (!attempt.receiptIdentity) return await publishMissingReceipt(archive, durableArchive, reconciledAttempt);
      const currentAttempt = currentRecord(attempt.attemptId) || reconciledAttempt;
      const receiptTemp = inspectReceipt({ fs, rootFd: session.fd, leaf: names.receiptTemp,
        expectedIdentity: currentAttempt.receiptIdentity, uid: process.getuid() });
      const receiptFinal = inspectReceipt({ fs, rootFd: session.fd, leaf: names.receipt,
        expectedIdentity: currentAttempt.receiptIdentity, uid: process.getuid() });
      if (!receiptTemp.present && !receiptFinal.present) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      if (receiptFinal.present && !receiptFinal.owned) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      if (receiptTemp.present && !receiptTemp.owned) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      let receipt = null;
      if (receiptFinal.present && receiptFinal.content) receipt = validateReceiptBytes(receiptFinal.content, currentAttempt);
      if (!receipt && receiptTemp.present && receiptTemp.content) receipt = validateReceiptBytes(receiptTemp.content, currentAttempt);
      receiptFinal.content?.fill(0); receiptTemp.content?.fill(0);
      if (!receipt) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      if (!receiptFinal.present && receiptTemp.present) {
        const linkedReceipt = publishHardLink({ fs, rootFd: session.fd, sourceLeaf: names.receiptTemp,
          finalLeaf: names.receipt, expectedIdentity: currentAttempt.receiptIdentity, uid: process.getuid() });
        if (!linkedReceipt.published) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
        const reread = inspectReceipt({ fs, rootFd: session.fd, leaf: names.receipt,
          expectedIdentity: currentAttempt.receiptIdentity, uid: process.getuid() });
        const checked = validateReceiptBytes(reread.content, currentAttempt);
        reread.content?.fill(0);
        if (!checked) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      }
      if (receiptTemp.present) {
        removeOwnedLink({ fs, rootFd: session.fd, leaf: names.receiptTemp,
          expectedIdentity: currentAttempt.receiptIdentity, uid: process.getuid(), allowedLinks: [2] });
        syncDirectory({ fs, rootFd: session.fd });
      }
      const finalReceipt = inspectReceipt({ fs, rootFd: session.fd, leaf: names.receipt,
        expectedIdentity: currentAttempt.receiptIdentity, uid: process.getuid() });
      const verifiedReceipt = finalReceipt.content ? validateReceiptBytes(finalReceipt.content, currentAttempt) : null;
      finalReceipt.content?.fill(0);
      if (!verifiedReceipt || finalReceipt.identity.nlink !== 1) throw deliveryError('BACKUP_DELIVERY_RECONCILIATION_REQUIRED', 503, true);
      syncDirectory({ fs, rootFd: session.fd });
      assertOwner(req, actor);
      assertCurrentDestination(currentAttempt, session);
      closeDestinationSession(destinationSession, attempt.attemptId);
      const completedAt = Date.parse(verifiedReceipt.verified_at);
      const updated = updateAttempt(attempt.attemptId, { status: 'verified', phase: 'complete',
        publishedIdentity: durableArchive.identity, receiptIdentity: finalReceipt.identity, tempIdentity: null,
        outputSha256: archive.sha256, outputBytes: archive.bytes, errorCode: null,
        sourceHold: false, verifiedAt: completedAt, updatedAt: completedAt });
      overrides.delete(attempt.attemptId);
      receiptTimeByAttempt.set(attempt.attemptId, verifiedReceipt.verified_at);
      return dto(updated);
    } catch (error) {
      if (session) { try { closeDestinationSession(destinationSession, attempt.attemptId); } catch (_) {} }
      const current = currentRecord(attempt.attemptId) || attempt;
      return markUncertain({ attempt: current, rootSession: session, quiescent: !unsafeRuntime.has(attempt.attemptId) }, error,
        phaseIsPublished(current) ? current.phase : 'reconciliation-required');
    }
  }

  async function stopAccepting() {
    accepting = false;
    await operationOwner.drain();
    if (active.size || unsafeRuntime.size) throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
    return true;
  }

  async function cancelActiveAtShutdown() {
    accepting = false;
    const tasks = [];
    for (const [attemptId, info] of active) {
      const attempt = currentRecord(attemptId) || info.attempt;
      if (cancellable(attempt)) {
        info.cancelRequested = true;
        try { info.attempt = updateAttempt(attemptId, { status: 'cancel-requested', phase: 'cancel-requested' }); }
        catch (_) { overrides.set(attemptId, { status: 'completion-uncertain', phase: attempt.phase,
          errorCode: 'BACKUP_DELIVERY_JOURNAL_UNAVAILABLE' }); }
        requestBackupDestinationSourceRelease(operationOwner, unsafeRuntime, execution.releaseLease, info);
      }
      if (info.task) tasks.push(info.task);
    }
    await Promise.allSettled(tasks);
    await operationOwner.drain();
  }

  async function close() {
    accepting = false;
    resourceClosing = true;
    await cancelActiveAtShutdown();
    if (active.size !== 0 || operationOwner.size !== 0 || unsafeRuntime.size !== 0) {
      throw deliveryError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', 503, true);
    }
    return Object.freeze({ closed: true, pending: 0 });
  }

  if (runtimeLifecycle) {
    if (typeof runtimeLifecycle.registerProducer === 'function') runtimeLifecycle.registerProducer('backup:destinations', stopAccepting);
    if (typeof runtimeLifecycle.registerCancellation === 'function') runtimeLifecycle.registerCancellation('backup:destinations', cancelActiveAtShutdown);
    if (typeof runtimeLifecycle.registerResource === 'function') runtimeLifecycle.registerResource('backup:destinations', close);
  }

  return Object.freeze({ status, create: createDelivery, get: getDelivery,
    cancel: cancelDelivery, close, waitForIdle: stopAccepting });
}

module.exports = Object.freeze({ createBackupDestinationService, handleTaskRejection });
