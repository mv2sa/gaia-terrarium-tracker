'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { retentionError, validatePreviewRequest, validateApplyRequest, evaluateRetentionPreview } = require('../backup-retention-preview');
const { inspectArchiveDestinationReadOnly, inspectArchiveDestinationReadOnlyAsync,
  inspectRawCameraDestReadOnly, inspectRawCameraDestReadOnlyAsync,
  inspectActiveRestoreAnchorsReadOnly, inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly } = require('../backup-retention-inventory');
const { types } = require('node:util');
const { createBackupDestinationJournal } = require('../backup-destination-journal');
const { readScheduleJournalReadOnly } = require('../backup-health-schedule-readonly');
const { createBackupRetentionAuditStore } = require('../backup-retention-audit');
const { executeRetentionApply } = require('../backup-retention-apply-orchestrator');

function sameStagingIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode);
}

function createFreshDestinationJournalPort({ destinationJournal, exportStagingDir, fs, path }) {
  if (!exportStagingDir) return destinationJournal;
  let pinnedIdentity = null;
  const readCombined = () => {
    const liveStatus = typeof destinationJournal?.status === 'function' ? destinationJournal.status() : null;
    const livePending = (liveStatus && !liveStatus.blocked && typeof destinationJournal?.listPending === 'function')
      ? destinationJournal.listPending() : [];
    const expectedId = liveStatus?.stagingIdentity || pinnedIdentity;
    const fresh = createBackupDestinationJournal({ stagingDir: exportStagingDir, fs, path });
    const freshStatus = fresh.loadBeforeCleanup();
    if (expectedId && (!freshStatus.stagingIdentity || !sameStagingIdentity(expectedId, freshStatus.stagingIdentity))) {
      return {
        status: Object.freeze({ loaded: true, blocked: true, preserveAll: true, hasSourceHolds: true, stagingIdentity: null }),
        pending: Object.freeze([])
      };
    }
    if (!pinnedIdentity && freshStatus.stagingIdentity) pinnedIdentity = freshStatus.stagingIdentity;
    const blocked = Boolean(liveStatus?.blocked || freshStatus.blocked);
    const preserveAll = Boolean(liveStatus?.preserveAll || freshStatus.preserveAll);
    const freshPending = !freshStatus.blocked ? fresh.listPending() : [];
    const seen = new Set();
    const merged = [];
    for (const item of [...livePending, ...freshPending]) {
      const key = item?.attemptId || `${item?.sourceJobId}:${item?.sourceSha256}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    const hasSourceHolds = Boolean(liveStatus?.hasSourceHolds || freshStatus.hasSourceHolds || merged.length > 0);
    return {
      status: Object.freeze({
        loaded: true, blocked, preserveAll, hasSourceHolds,
        stagingIdentity: freshStatus.stagingIdentity || expectedId || null
      }),
      pending: Object.freeze(merged)
    };
  };
  return Object.freeze({
    snapshot: () => readCombined(),
    status: () => readCombined().status,
    listPending: () => {
      const combined = readCombined();
      if (combined.status.blocked) {
        throw new Error('destination journal unavailable');
      }
      return combined.pending;
    }
  });
}

function createScheduleLineageInspector({ inspectScheduleStatus, durableScheduleStateDir,
  scheduleStateConfigInvalid = false, requireScheduleFence = false, fs, path, effectiveUid }) {
  if (scheduleStateConfigInvalid || (requireScheduleFence && !durableScheduleStateDir)) {
    return () => ({ schedule_enabled: true, state: 'journal-unavailable', history_visibility: 'unavailable' });
  }
  if (!durableScheduleStateDir) return inspectScheduleStatus;
  return () => {
    const live = typeof inspectScheduleStatus === 'function' ? inspectScheduleStatus() : null;
    if (live && live.schedule_enabled === true) return live;
    const read = readScheduleJournalReadOnly({ stateDir: durableScheduleStateDir, fs, path, effectiveUid });
    if (!read.ok) {
      return { schedule_enabled: true, state: 'journal-unavailable', history_visibility: 'unavailable' };
    }
    const st = read.state;
    if (!st) return live || { schedule_enabled: false, state: 'disabled' };
    const latest = st.latestVerifiedCycle;
    return {
      schedule_enabled: true,
      state: st.reconciliationLatched ? 'reconciliation-required' : st.activeCycle ? 'running' : 'ready',
      history_visibility: 'inspected',
      reconciliation_latched: st.reconciliationLatched || null,
      active_run: st.activeCycle ? {
        cycle_id: st.activeCycle.cycleId, attempt_id: st.activeCycle.attemptId,
        track1: { attempt_id: st.activeCycle.track1?.attemptId || null },
        track2: { run_id: st.activeCycle.track2?.runId || null }
      } : null,
      latest_verified_cycle: latest ? {
        attempt_id: latest.attemptId,
        track1: { destination_id: latest.track1?.destinationId || null },
        track2: { run_id: latest.track2?.runId || null }
      } : null
    };
  };
}

function emptyScope({ id, category, label, status, reason = null, restoreAnchorsInspected = false }) {
  return { scope_id: category === 'application_archives' ? `dest:${id || 'none'}` : 'camera:default',
    category, destination_id: id, destination_label: label, status, fail_closed_reason: reason,
    byte_accounting_mode: category === 'application_archives' ? 'exact_file_size' : 'hardlink_exclusive_inodes',
    points: [], unverified_entries: [], pinned_ids: [], active_anchors: [], required_latest_point_id: null,
    inode_sizes: null, restore_anchors_inspected: restoreAnchorsInspected };
}

function archiveScope(id, status, reason = null, label = id || 'Application Archives', restoreAnchorsInspected = false) {
  return emptyScope({ id, category: 'application_archives', label, status, reason, restoreAnchorsInspected });
}

function overlay(scope, reason) {
  if (!reason || scope.fail_closed_reason || (Array.isArray(scope.unverified_entries) && scope.unverified_entries.length > 0)) {
    return scope;
  }
  return { ...scope, status: reason, fail_closed_reason: reason };
}

function createBackupRetentionService(deps = {}) {
  const fs = deps.fs || defaultFs, path = deps.path || defaultPath, crypto = deps.crypto || defaultCrypto;
  const now = deps.now || Date.now, effectiveUid = deps.effectiveUid || (() => process.getuid());
  const { getOwner, isOwnerLive, destinationConfig,
    getCameraDestRoot, getCameraConfigState, getCameraTargetConfig, restoreStagingDir, cameraScratchDirs,
    exportStagingDir = null, scheduleStateDir = null, durableScheduleStateDir = null,
    requireScheduleFence = false, scheduleStateConfigInvalid = false,
    createScheduleFenceIfMissing = false,
    authorityEnabled = true, installationTimezone = 'Etc/UTC',
    restoredInstallation = false, auditDir = null, auditStore = null,
    repoRoot = null, excludedRoots = [], spawn, spawnSync } = deps;
  const destinationJournal = createFreshDestinationJournalPort({
    destinationJournal: deps.destinationJournal, exportStagingDir, fs, path
  });
  const inspectScheduleStatus = createScheduleLineageInspector({
    inspectScheduleStatus: deps.inspectScheduleStatus, durableScheduleStateDir,
    scheduleStateConfigInvalid, requireScheduleFence, fs, path, effectiveUid
  });
  const inspectArchive = deps.inspectArchiveDestinationFn || inspectArchiveDestinationReadOnly;
  const inspectArchiveAsync = deps.inspectArchiveDestinationFn || inspectArchiveDestinationReadOnlyAsync;
  const inspectCamera = deps.inspectRawCameraDestFn || inspectRawCameraDestReadOnly;
  const inspectCameraAsync = deps.inspectRawCameraDestFn || inspectRawCameraDestReadOnlyAsync;
  const inspectRestore = deps.inspectActiveRestoreAnchorsFn || inspectActiveRestoreAnchorsReadOnly;
  const inspectRestoreAsync = deps.inspectActiveRestoreAnchorsFn || inspectActiveRestoreAnchorsReadOnlyAsync;
  const inspectJournals = deps.inspectScheduleAndDeliveryAnchorsFn || inspectScheduleAndDeliveryAnchorsReadOnly;
  const applyStore = auditStore || (auditDir ? createBackupRetentionAuditStore({
    auditDir, fs, path, crypto, effectiveUid, ...(spawn ? { spawn } : {})
  }) : null);
  const yieldOpts = {};
  if (deps.yieldFn !== undefined) yieldOpts.yieldFn = deps.yieldFn;
  if (deps.yieldEvery !== undefined) yieldOpts.yieldEvery = deps.yieldEvery;
  if (deps.yieldSliceMs !== undefined) yieldOpts.yieldSliceMs = deps.yieldSliceMs;
  if (typeof getOwner !== 'function' || typeof isOwnerLive !== 'function') {
    throw new TypeError('Backup retention owner authority is required.');
  }
  let inFlight = false;

  function currentTime() {
    let value;
    try { value = now(); } catch (_) { value = NaN; }
    if (!Number.isSafeInteger(value) || value < 0) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    return value;
  }

  function assertOwner(req, priorActor = null) {
    let actor;
    let live = false;
    try {
      actor = getOwner(req);
      live = Boolean(actor && isOwnerLive(actor) === true && (!priorActor ||
        (isOwnerLive(priorActor) === true && actor.userId === priorActor.userId &&
          actor.sessionId === priorActor.sessionId && actor.authorityRevision === priorActor.authorityRevision)));
    } catch (_) {}
    if (!live) throw retentionError('BACKUP_RETENTION_AUTHORITY_REQUIRED', 403);
    return actor;
  }

  function resolveArchiveSelection(request) {
    let snapshot;
    try { snapshot = destinationConfig?.snapshot?.(); }
    catch (_) { snapshot = { state: 'invalid-configuration' }; }
    if (snapshot?.state === 'invalid-configuration') {
      return { early: [archiveScope(null, 'inventory_unreadable', 'destination_config_invalid', undefined, Boolean(restoreStagingDir))] };
    }
    if (snapshot?.enabled === true && (snapshot.state !== 'available' || !Array.isArray(snapshot.destinations))) {
      return { early: [archiveScope(null, 'inventory_unreadable', 'destination_config_invalid', undefined, Boolean(restoreStagingDir))] };
    }
    const destinations = snapshot?.enabled === true && snapshot.state === 'available' &&
      Array.isArray(snapshot.destinations) ? snapshot.destinations : [];
    const selected = request.destination_ids ? request.destination_ids.map(id =>
      destinations.find(destination => destination.id === id) || { id, state: 'unavailable' }) : destinations;
    if (!selected.length && !request.destination_ids) {
      return { early: [archiveScope(null, 'not_configured', null, undefined, Boolean(restoreStagingDir))] };
    }
    return { selected };
  }

  function archiveInspectArgs(destination, restoreAnchors, journalAnchors, budgetOpts) {
    return { destination, openDestination: destinationConfig?.openDestination, fs, path, effectiveUid,
      latestScheduledAttemptId: journalAnchors.latestScheduledDestinationId === destination.id ?
        journalAnchors.latestScheduledAttemptId : null,
      activeAnchors: [...(restoreAnchors.appAnchors || []), ...(journalAnchors.deliveryAnchors || []),
        ...(journalAnchors.scheduleAppAnchors || [])], pinnedIds: [], ...budgetOpts };
  }

  function finalizeArchiveScope(scope, restoreAnchors, journalAnchors) {
    return overlay({ ...scope, restore_anchors_inspected: Boolean(restoreStagingDir) }, restoreAnchors.appFailClosedReason ||
      (journalAnchors.destinationJournalUnavailable && 'journal_unavailable') ||
      (journalAnchors.scheduleUnavailable && 'schedule_journal_unavailable') ||
      (journalAnchors.scheduleActiveRunUnresolved && 'active_scheduled_run_in_progress'));
  }

  function resolveCameraRoot(cameraAnchorsInspected) {
    let configState = null;
    try { configState = getCameraConfigState?.() ?? null; } catch (_) { configState = 'invalid_configuration'; }
    if (configState === 'invalid_configuration') {
      return { early: emptyScope({ id: null, category: 'raw_camera_media', label: 'Raw Camera Repository',
        status: 'inventory_unreadable', reason: 'camera_config_invalid', restoreAnchorsInspected: cameraAnchorsInspected }) };
    }
    let destRoot;
    try { destRoot = getCameraDestRoot?.() ?? null; }
    catch (_) {
      return { early: emptyScope({ id: null, category: 'raw_camera_media', label: 'Raw Camera Repository',
        status: 'inventory_unreadable', reason: 'inventory_unreadable', restoreAnchorsInspected: cameraAnchorsInspected }) };
    }
    return { destRoot };
  }

  function cameraInspectArgs(destRoot, restoreAnchors, journalAnchors, budgetOpts) {
    let mountWitnessFile = null;
    try { mountWitnessFile = getCameraTargetConfig?.()?.mountWitnessFile || null; } catch (_) { mountWitnessFile = null; }
    return { destRoot, scopeId: 'camera:default', destinationLabel: 'Raw Camera Repository',
      mountWitnessFile,
      fs, path, crypto, effectiveUid, latestScheduledRunId: journalAnchors.latestScheduledRunId,
      activeAnchors: [...(restoreAnchors.cameraAnchors || []), ...(journalAnchors.scheduleCameraAnchors || [])],
      pinnedIds: [], maxDurationMs: deps.maxDurationMs ?? 2500, ...budgetOpts };
  }

  function finalizeCameraScope(scope, restoreAnchors, journalAnchors, cameraAnchorsInspected) {
    const disclosedScope = { ...scope, restore_anchors_inspected: cameraAnchorsInspected };
    if (scope.status === 'not_configured') return disclosedScope;
    return overlay(disclosedScope, restoreAnchors.cameraFailClosedReason ||
      (journalAnchors.scheduleUnavailable && 'schedule_journal_unavailable') ||
      (journalAnchors.scheduleActiveRunUnresolved && 'active_scheduled_run_in_progress'));
  }

  function resolveScratchContext() {
    let resolvedScratchDirs, scratchResolveFailed = false;
    try { resolvedScratchDirs = (typeof cameraScratchDirs === 'function' ? cameraScratchDirs() : cameraScratchDirs) ?? []; }
    catch (_) { resolvedScratchDirs = []; scratchResolveFailed = true; }
    if (!Array.isArray(resolvedScratchDirs)) { resolvedScratchDirs = []; scratchResolveFailed = true; }
    return { resolvedScratchDirs, scratchResolveFailed,
      cameraAnchorsInspected: !scratchResolveFailed && resolvedScratchDirs.length > 0 };
  }

  function mergeRestoreAnchors(inspected, scratchResolveFailed) {
    return { ...inspected, cameraFailClosedReason: inspected.cameraFailClosedReason ||
      (scratchResolveFailed ? 'active_restore_state_unreadable' : null) };
  }

  function previewDirect(body) {
    const nowMs = currentTime();
    const request = validatePreviewRequest(body, nowMs);
    const budgetOpts = { deadlineMs: nowMs + (deps.maxDurationMs ?? 2500), nowFn: currentTime };
    const { resolvedScratchDirs, scratchResolveFailed, cameraAnchorsInspected } = resolveScratchContext();
    const restoreAnchors = mergeRestoreAnchors(inspectRestore({ restoreStagingDir,
      cameraScratchDirs: resolvedScratchDirs, fs, path, effectiveUid, ...budgetOpts }), scratchResolveFailed);
    const journalAnchors = inspectJournals({ destinationJournal, inspectScheduleStatus });
    const scopes = [];
    if (request.categories.includes('application_archives')) {
      const { early, selected } = resolveArchiveSelection(request);
      scopes.push(...(early || selected.map(destination => destination.state !== 'available'
        ? archiveScope(destination.id, 'destination_unavailable', 'destination_unavailable', destination.label, Boolean(restoreStagingDir))
        : finalizeArchiveScope(inspectArchive(archiveInspectArgs(destination, restoreAnchors, journalAnchors, budgetOpts)),
          restoreAnchors, journalAnchors))));
    }
    if (request.categories.includes('raw_camera_media')) {
      const { early, destRoot } = resolveCameraRoot(cameraAnchorsInspected);
      scopes.push(early || finalizeCameraScope(inspectCamera(cameraInspectArgs(destRoot, restoreAnchors, journalAnchors, budgetOpts)),
        restoreAnchors, journalAnchors, cameraAnchorsInspected));
    }
    return evaluateRetentionPreview({ request, scopes, nowMs, crypto });
  }

  async function previewAsync(body, { signal = null } = {}) {
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    const nowMs = currentTime();
    const request = validatePreviewRequest(body, nowMs);
    const budgetOpts = { deadlineMs: nowMs + (deps.maxDurationMs ?? 2500), nowFn: currentTime, signal, ...yieldOpts };
    const { resolvedScratchDirs, scratchResolveFailed, cameraAnchorsInspected } = resolveScratchContext();
    const restoreAnchors = mergeRestoreAnchors(await inspectRestoreAsync({ restoreStagingDir,
      cameraScratchDirs: resolvedScratchDirs, fs, path, effectiveUid, ...(spawn ? { spawn } : {}), ...budgetOpts }), scratchResolveFailed);
    const journalAnchors = inspectJournals({ destinationJournal, inspectScheduleStatus });
    const scopes = [];
    if (request.categories.includes('application_archives')) {
      const { early, selected } = resolveArchiveSelection(request);
      if (early) scopes.push(...early);
      else for (const destination of selected) {
        if (destination.state !== 'available') {
          scopes.push(archiveScope(destination.id, 'destination_unavailable', 'destination_unavailable', destination.label, Boolean(restoreStagingDir)));
        } else {
          const scope = await inspectArchiveAsync(archiveInspectArgs(destination, restoreAnchors, journalAnchors, budgetOpts));
          scopes.push(finalizeArchiveScope(scope, restoreAnchors, journalAnchors));
        }
      }
    }
    if (request.categories.includes('raw_camera_media')) {
      const { early, destRoot } = resolveCameraRoot(cameraAnchorsInspected);
      scopes.push(early || finalizeCameraScope(await inspectCameraAsync(cameraInspectArgs(destRoot, restoreAnchors, journalAnchors, budgetOpts)),
        restoreAnchors, journalAnchors, cameraAnchorsInspected));
    }
    return evaluateRetentionPreview({ request, scopes, nowMs, crypto });
  }

  async function preview(req, body, { signal = null } = {}) {
    const actor = assertOwner(req);
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    if (inFlight) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    inFlight = true;
    try {
      const result = await previewAsync(body, { signal });
      await new Promise(resolve => setImmediate(resolve));
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
      assertOwner(req, actor);
      return Object.freeze(result);
    } finally { inFlight = false; }
  }

  function resolveArchiveApplyTargets(request) {
    let snapshot;
    try { snapshot = destinationConfig?.snapshot?.(); }
    catch (_) { snapshot = { state: 'invalid-configuration' }; }
    if (snapshot?.state === 'invalid-configuration' ||
        (snapshot?.enabled === true && (snapshot.state !== 'available' || !Array.isArray(snapshot.destinations)))) {
      return { earlyFailure: true, destinations: [] };
    }
    const destinations = snapshot?.enabled === true && snapshot.state === 'available' &&
      Array.isArray(snapshot.destinations) ? snapshot.destinations : [];
    const selected = request.destination_ids ? request.destination_ids.map(id =>
      destinations.find(destination => destination.id === id) || { id, state: 'unavailable' }) : destinations;
    const initialRevision = snapshot?.revision ?? null;
    const verifyConfigUnchanged = () => {
      try {
        const fresh = destinationConfig?.snapshot?.();
        return (fresh?.revision ?? null) === initialRevision;
      } catch (_) { return false; }
    };
    return {
      earlyFailure: false,
      destinations: selected,
      openDestination: destinationConfig?.openDestination,
      enforceDestinationId: true,
      verifyConfigUnchanged
    };
  }

  function resolveCameraApplyTarget() {
    let configState = null;
    try { configState = getCameraConfigState?.() ?? null; } catch (_) { configState = 'invalid_configuration'; }
    if (configState === 'invalid_configuration') return { configState, destRoot: null, targetConfig: null };
    let destRoot = null;
    try { destRoot = getCameraDestRoot?.() ?? null; }
    catch (_) { return { configState: 'invalid_configuration', destRoot: null, targetConfig: null }; }
    let targetConfig = null;
    try { targetConfig = getCameraTargetConfig?.() ?? null; } catch (_) { targetConfig = null; }
    return { configState, destRoot, targetConfig, repoRoot, excludedRoots };
  }

  function resolveEffectiveScheduleFenceDir() {
    return scheduleStateDir || durableScheduleStateDir || null;
  }

  async function apply(req, body, { signal = null } = {}) {
    const actor = assertOwner(req);
    const isRestored = typeof restoredInstallation === 'function'
      ? Boolean(restoredInstallation()) : Boolean(restoredInstallation);
    if (isRestored) throw retentionError('BACKUP_RETENTION_RESTORED_READ_ONLY', 403);
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    if (inFlight) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    inFlight = true;
    try {
      const nowMs = currentTime();
      const applyRequest = validateApplyRequest(body, nowMs);
      const archiveTargets = applyRequest.previewRequest.categories.includes('application_archives')
        ? resolveArchiveApplyTargets(applyRequest.previewRequest) : { earlyFailure: false, destinations: [] };
      const cameraTarget = applyRequest.previewRequest.categories.includes('raw_camera_media')
        ? resolveCameraApplyTarget() : { configState: null, destRoot: null, targetConfig: null };
      const effectiveScheduleStateDir = resolveEffectiveScheduleFenceDir();
      let result;
      try {
        result = await executeRetentionApply({
          applyRequest, nowMs, nowFn: currentTime, interfaceKind: 'http', actorId: actor.userId,
          recheckAuthority: () => assertOwner(req, actor),
          archiveTargets, cameraTarget, restoreStagingDir, scheduleStateDir: effectiveScheduleStateDir,
          requireExistingContentionRoots: true,
          requireScheduleFence: Boolean(requireScheduleFence || scheduleStateConfigInvalid),
          createScheduleFenceIfMissing: Boolean(createScheduleFenceIfMissing && !scheduleStateDir && durableScheduleStateDir),
          authorityEnabled, installationTimezone,
          signal,
          scratchContext: resolveScratchContext(),
          destinationJournal, inspectScheduleStatus, auditStore: applyStore,
          fs, path, crypto, effectiveUid, spawn, spawnSync, yieldOpts,
          maxDurationMs: deps.applyMaxDurationMs ?? 30000,
          ...(deps.applyScrubMaxDurationMs !== undefined ? { scrubMaxDurationMs: deps.applyScrubMaxDurationMs } : {}),
          ...(deps.applyCameraSessionMaxDurationMs !== undefined
            ? { cameraSessionMaxDurationMs: deps.applyCameraSessionMaxDurationMs } : {}),
          inspectArchiveAsync, inspectCameraAsync, inspectRestoreAsync, inspectJournals,
          ...(deps.acquireLockFn ? { acquireLockFn: deps.acquireLockFn } : {}),
          ...(deps.acquireDirFenceFn ? { acquireDirFenceFn: deps.acquireDirFenceFn } : {}),
          ...(deps.scrubArchiveFn ? { scrubArchiveFn: deps.scrubArchiveFn } : {}),
          ...(deps.unlinkArchiveFn ? { unlinkArchiveFn: deps.unlinkArchiveFn } : {}),
          ...(deps.openCameraSessionFn ? { openCameraSessionFn: deps.openCameraSessionFn } : {})
        });
      } catch (applyError) {
        if (applyError?.code !== 'BACKUP_RETENTION_AUTHORITY_REQUIRED') {
          try {
            assertOwner(req, actor);
          } catch (authError) {
            if (applyError?.partialApply?.apply_id) {
              authError.auditReference = Object.freeze({
                apply_id: applyError.partialApply.apply_id,
                status: applyError.partialApply.status || 'partial_failure',
                audit_persisted: Boolean(applyError.partialApply.audit_persisted)
              });
            }
            throw authError;
          }
        }
        throw applyError;
      }
      await new Promise(resolve => setImmediate(resolve));
      try {
        assertOwner(req, actor);
      } catch (authError) {
        authError.auditReference = Object.freeze({
          apply_id: result.apply_id,
          status: result.status,
          audit_persisted: Boolean(result.audit_persisted)
        });
        throw authError;
      }
      return result;
    } finally { inFlight = false; }
  }

  async function reconcile(req, body = {}, { signal = null } = {}) {
    const actor = assertOwner(req);
    const checkReconcileEligibility = () => {
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      const isRestored = typeof restoredInstallation === 'function'
        ? Boolean(restoredInstallation()) : Boolean(restoredInstallation);
      if (isRestored) throw retentionError('BACKUP_RETENTION_RESTORED_READ_ONLY', 403);
      assertOwner(req, actor);
    };
    checkReconcileEligibility();
    if (!applyStore || typeof applyStore.reconcileInterrupted !== 'function') {
      throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    }
    const payload = body === undefined || body === null ? {} : body;
    if (typeof payload !== 'object' || Array.isArray(payload) || types.isProxy(payload)) {
      throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
    }
    const ownKeys = Reflect.ownKeys(payload);
    if (ownKeys.some(k => k !== 'apply_id' || !Object.hasOwn(Object.getOwnPropertyDescriptor(payload, k), 'value'))) {
      throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
    }
    const applyId = payload.apply_id === undefined || payload.apply_id === null ? null : payload.apply_id;
    if (applyId !== null && typeof applyId !== 'string') {
      throw retentionError('BACKUP_RETENTION_INVALID_INPUT', 400);
    }
    if (inFlight) throw retentionError('BACKUP_RETENTION_LOCK_HELD', 409);
    inFlight = true;
    try {
      const outcome = await applyStore.reconcileInterrupted({
        applyId, actorId: actor.userId, interfaceKind: 'http', nowFn: currentTime, spawnSync,
        beforeWrite: checkReconcileEligibility
      });
      await new Promise(resolve => setImmediate(resolve));
      assertOwner(req, actor);
      return Object.freeze({
        ok: true,
        reconciled_count: outcome.reconciled.length,
        remaining_in_progress: outcome.remaining_in_progress,
        reconciled: outcome.reconciled.map(r => Object.freeze({
          apply_id: r.apply_id,
          status: r.status,
          error_code: r.error_code,
          reconciled_at: r.reconciled_at,
          totals: r.totals
        }))
      });
    } finally { inFlight = false; }
  }

  return Object.freeze({ previewDirect, preview, apply, reconcile });
}

module.exports = Object.freeze({ createBackupRetentionService });
