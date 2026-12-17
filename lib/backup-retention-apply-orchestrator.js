'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const {
  retentionError, evaluateRetentionPreview
} = require('./backup-retention-preview');
const {
  inspectArchiveDestinationReadOnlyAsync,
  inspectRawCameraDestReadOnlyAsync,
  inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly
} = require('./backup-retention-inventory');
const {
  openApplyDestinationRoot,
  acquireDestinationExclusiveLock,
  detectApplyContention,
  readArchivePins,
  scrubSurvivingArchivePointAsync,
  unlinkPinnedArchivePoint,
  executeCameraPruneApply
} = require('./backup-retention-apply');
const { sanitizeAuditRecord } = require('./backup-retention-audit');

function uidOf(effectiveUid) {
  return typeof effectiveUid === 'function' ? effectiveUid() : process.getuid();
}

function digestsEqual(expectedHex, actualHex, cryptoImpl) {
  return cryptoImpl.timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actualHex, 'hex'));
}

function sameStringSet(left, right) {
  if (left.length !== right.length) return false;
  const a = [...left].sort(), b = [...right].sort();
  return a.every((v, i) => v === b[i]);
}

function initScopeState(scope, survivingVerified) {
  return {
    category: scope.category,
    scope_id: scope.scope_id,
    destination_id: scope.destination_id,
    destination_label: scope.destination_label,
    status: scope.candidates.length > 0 ? 'pending' : 'noop',
    surviving_verified: survivingVerified,
    reclaimed_bytes: 0,
    preserved_shared_links: 0,
    deleted_points: [],
    preserved_points: scope.protected_points.map(p => ({
      point_id: p.point_id, category: p.category, source_kind: p.source_kind,
      sha256: p.sha256, manifest_sha256: p.manifest_sha256, reasons: [...p.protection_reasons]
    })),
    failed_points: []
  };
}

function computeTotals(scopeStates) {
  return scopeStates.reduce((acc, s) => {
    if (s.deleted_points.length > 0) acc.scopes_applied++;
    acc.deleted_points += s.deleted_points.length;
    acc.preserved_points += s.preserved_points.length;
    acc.failed_points += s.failed_points.length;
    acc.reclaimed_bytes += s.reclaimed_bytes;
    acc.surviving_verified += s.surviving_verified;
    acc.preserved_shared_links += s.preserved_shared_links;
    return acc;
  }, {
    scopes_applied: 0, deleted_points: 0, preserved_points: 0, failed_points: 0,
    reclaimed_bytes: 0, surviving_verified: 0, preserved_shared_links: 0
  });
}

function freezeDeep(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
  return value;
}

function lockArchiveDestinations({ destinations, openDestination, allowDirectRoot, openApplyRootFn,
  acquireLockFn, fs, path, effectiveUid, spawnSync }) {
  const sorted = [...destinations].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const locked = [];
  try {
    for (const destination of sorted) {
      if (destination.state !== 'available') {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      const session = openApplyRootFn({ destination, openDestination, allowDirectRoot, fs, path, effectiveUid });
      try {
        acquireLockFn({ fd: session.fd, spawnSync });
        session.assertPlacement();
      } catch (error) {
        try { session.close(); } catch (_) { /* already failing */ }
        throw error;
      }
      locked.push({ destination, session });
    }
    return locked;
  } catch (error) {
    for (const entry of locked.reverse()) {
      try { entry.session.close(); } catch (_) { /* already failing */ }
    }
    throw error;
  }
}

function mergePartialCamera(scopeState, partial) {
  const existingDeleted = new Set(scopeState.deleted_points.map(p => p.point_id));
  for (const item of partial.deleted_points) {
    if (existingDeleted.has(item.run_id)) continue;
    scopeState.deleted_points.push({
      point_id: item.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: item.manifest_sha256,
      reclaimed_bytes: item.reclaimed_bytes,
      preserved_shared_links: item.preserved_shared_links
    });
  }
  for (const item of partial.failed_points) {
    scopeState.failed_points.push({
      point_id: item.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: item.manifest_sha256,
      error_code: item.error_code
    });
  }
  scopeState.reclaimed_bytes += partial.reclaimed_bytes;
  scopeState.preserved_shared_links += partial.preserved_shared_links;
  scopeState.surviving_verified = partial.surviving_points_verified;
  scopeState.status = (scopeState.deleted_points.length > 0 || partial.mutated) ? 'partial_failure' : 'failed';
}

function resolveTerminalFailure(stoppedError, anyDeleted) {
  if (!anyDeleted) {
    const code = stoppedError?.code?.startsWith('BACKUP_RETENTION_')
      ? stoppedError.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
    const status = Number.isInteger(stoppedError?.status) ? stoppedError.status : 503;
    return { code, status };
  }
  if (stoppedError?.code === 'BACKUP_RETENTION_DISK_FULL') return { code: 'BACKUP_RETENTION_DISK_FULL', status: 507 };
  if (stoppedError?.code === 'BACKUP_RETENTION_AUTHORITY_REQUIRED') {
    return { code: 'BACKUP_RETENTION_AUTHORITY_REQUIRED', status: 403 };
  }
  return { code: 'BACKUP_RETENTION_APPLY_PARTIAL', status: 503 };
}

async function scrubAllArchiveScopes({ freshPreview, lockedByScopeId, internalPointsByScope,
  enforceDestinationId, uid, fs, crypto, deadlineMs, nowFn, yieldOpts, scrubArchiveFn }) {
  const survivingByScope = new Map();
  const hasAnyCandidate = freshPreview.totals.candidate_points > 0;
  for (const scope of freshPreview.scopes) {
    if (scope.category !== 'application_archives' || !hasAnyCandidate || !scope.protected_points.length) {
      survivingByScope.set(scope.scope_id, 0);
      continue;
    }
    const locked = lockedByScopeId.get(scope.scope_id);
    const pointMap = internalPointsByScope.get(scope.scope_id);
    for (const point of scope.protected_points) {
      const internal = pointMap.get(`${point.source_kind}:${point.point_id}`);
      await scrubArchiveFn({
        session: locked.session, rootDev: locked.session.dev, point: internal,
        expectedDestinationId: locked.destination.id,
        enforceDestinationId: enforceDestinationId ?? Boolean(locked.destination.id),
        uid, fs, crypto, deadlineMs, nowFn, ...yieldOpts
      });
    }
    survivingByScope.set(scope.scope_id, scope.protected_points.length);
  }
  return survivingByScope;
}

async function applyArchiveScopeDeletions({ scope, scopeState, locked, pointMap, expectedPins, uid, fs,
  unlinkArchiveFn, recheckAuthority, recheckContention, signal, yieldFn, priorError }) {
  let stoppedError = priorError;
  let anyDeleted = false;
  const oldestFirst = [...scope.candidates].reverse();
  for (const [index, candidate] of oldestFirst.entries()) {
    if (index > 0) await yieldFn();
    if (stoppedError) {
      scopeState.preserved_points.push({
        point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
        sha256: candidate.sha256, manifest_sha256: null, reasons: ['aborted_after_prior_error']
      });
      continue;
    }
    try {
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      recheckAuthority?.();
      locked.session.assertPlacement();
      if (index > 0) {
        if (!sameStringSet(readArchivePins({ session: locked.session, uid, fs }), expectedPins)) {
          throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
        }
        await recheckContention();
      }
    } catch (error) {
      stoppedError = error;
      scopeState.preserved_points.push({
        point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
        sha256: candidate.sha256, manifest_sha256: null, reasons: ['aborted_after_prior_error']
      });
      continue;
    }
    const internal = pointMap.get(`${candidate.source_kind}:${candidate.point_id}`);
    try {
      const outcome = unlinkArchiveFn({
        fs, session: locked.session, rootDev: locked.session.dev, point: internal, uid
      });
      anyDeleted = true;
      scopeState.reclaimed_bytes += outcome.reclaimed_bytes;
      scopeState.deleted_points.push({
        point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
        sha256: candidate.sha256, manifest_sha256: null, reclaimed_bytes: outcome.reclaimed_bytes
      });
    } catch (error) {
      if (error?.partialUnlink) {
        anyDeleted = true;
        scopeState.reclaimed_bytes += error.reclaimedBytes;
      }
      scopeState.failed_points.push({
        point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
        sha256: candidate.sha256, manifest_sha256: null,
        error_code: error?.code?.startsWith('BACKUP_RETENTION_') ? error.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE'
      });
      stoppedError = error;
    }
  }
  scopeState.status = scopeState.failed_points.length
    ? (anyDeleted ? 'partial_failure' : 'failed')
    : (stoppedError ? (anyDeleted ? 'partial_failure' : 'preserved') : 'applied');
  return { stoppedError, anyDeleted };
}

async function applyCameraScopeDeletions({ cameraScope, cameraState, applyRequest, cameraTarget,
  resolvedScratchDirs, fs, path, crypto, effectiveUid, spawn, signal, executeCameraPruneFn,
  recheckAuthority, recheckContention, priorError }) {
  let stoppedError = priorError;
  let anyDeleted = false;
  const oldestFirst = [...cameraScope.candidates].reverse();
  const pushPreserved = candidate => {
    cameraState.preserved_points.push({
      point_id: candidate.point_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: candidate.manifest_sha256, reasons: ['aborted_after_prior_error']
    });
  };

  for (let idx = 0; idx < oldestFirst.length; idx++) {
    const candidate = oldestFirst[idx];
    if (stoppedError) {
      pushPreserved(candidate);
      continue;
    }
    try {
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      recheckAuthority?.();
      if (idx > 0) await recheckContention();
    } catch (error) {
      stoppedError = error;
      pushPreserved(candidate);
      continue;
    }
    // Prune one point at a time so Owner authority is revalidated before every camera point deletion.
    const remainingLater = oldestFirst.slice(idx + 1);
    const stepScope = {
      protected_points: [...cameraScope.protected_points, ...remainingLater],
      candidates: [candidate]
    };
    try {
      const camRes = await executeCameraPruneFn({
        targetConfig: cameraTarget.targetConfig,
        cameraScope: stepScope,
        pins: applyRequest.previewRequest.pinned_point_ids,
        activeAnchors: applyRequest.previewRequest.active_restore_anchors,
        cameraScratchDirs: resolvedScratchDirs,
        verifyOnly: false,
        signal,
        repoRoot: cameraTarget.repoRoot,
        excludedRoots: cameraTarget.excludedRoots,
        fs, path, crypto, effectiveUid, spawn
      });
      for (const item of camRes.deleted_points) {
        cameraState.deleted_points.push({
          point_id: item.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
          sha256: null, manifest_sha256: item.manifest_sha256,
          reclaimed_bytes: item.reclaimed_bytes,
          preserved_shared_links: item.preserved_shared_links
        });
      }
      if (camRes.deleted_points.length > 0) anyDeleted = true;
      cameraState.reclaimed_bytes += camRes.reclaimed_bytes;
      cameraState.preserved_shared_links += camRes.preserved_shared_links;
      cameraState.surviving_verified = camRes.surviving_points_verified;
    } catch (error) {
      stoppedError = error;
      if (error?.partialCameraResult) {
        mergePartialCamera(cameraState, error.partialCameraResult);
        if (error.partialCameraResult.mutated || cameraState.deleted_points.length > 0) anyDeleted = true;
      } else {
        cameraState.failed_points.push({
          point_id: candidate.point_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
          sha256: null, manifest_sha256: candidate.manifest_sha256,
          error_code: error?.code?.startsWith('BACKUP_RETENTION_') ? error.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE'
        });
      }
    }
  }
  cameraState.status = cameraState.failed_points.length
    ? (anyDeleted ? 'partial_failure' : 'failed')
    : (stoppedError ? (anyDeleted ? 'partial_failure' : 'preserved') : 'applied');
  return { stoppedError, anyDeleted };
}

async function inspectLockedScopes({ hasApp, hasCam, locked, previewRequest, archiveTargets, cameraTarget,
  restoreStagingDir, cameraAnchorsInspected, journalAnchors, inspectArchiveAsync, inspectCameraAsync,
  fs, path, crypto, uid, budgetOpts }) {
  const scopes = [];
  const lockedByScopeId = new Map();
  const internalPointsByScope = new Map();
  const pinsByScopeId = new Map();
  if (hasApp) {
    if (!locked.length && !previewRequest.destination_ids) {
      scopes.push({
        scope_id: 'dest:none', category: 'application_archives', destination_id: null,
        destination_label: 'Application Archives', status: 'not_configured', fail_closed_reason: null,
        byte_accounting_mode: 'exact_file_size', points: [], unverified_entries: [],
        pinned_ids: [], active_anchors: [], required_latest_point_id: null, inode_sizes: null,
        restore_anchors_inspected: Boolean(restoreStagingDir)
      });
    }
    for (const entry of locked) {
      const { destination, session } = entry;
      const scope = await inspectArchiveAsync({
        destination,
        openDestination: () => ({ fd: session.fd, assertPlacement: () => session.assertPlacement(), close: () => {} }),
        enforceDestinationId: archiveTargets.enforceDestinationId,
        includeInternalStats: true,
        fs, path, effectiveUid: () => uid,
        latestScheduledAttemptId: journalAnchors.latestScheduledDestinationId === destination.id
          ? journalAnchors.latestScheduledAttemptId : null,
        activeAnchors: [],
        pinnedIds: Array.isArray(archiveTargets.extraPinnedIds) ? archiveTargets.extraPinnedIds : [],
        ...budgetOpts
      });
      scope.restore_anchors_inspected = Boolean(restoreStagingDir);
      const pointMap = new Map();
      for (const pt of scope.points) pointMap.set(`${pt.source_kind}:${pt.point_id}`, pt);
      lockedByScopeId.set(scope.scope_id, entry);
      internalPointsByScope.set(scope.scope_id, pointMap);
      const extraSet = new Set(Array.isArray(archiveTargets.extraPinnedIds) ? archiveTargets.extraPinnedIds : []);
      pinsByScopeId.set(scope.scope_id, (scope.pinned_ids || []).filter(id => !extraSet.has(id)));
      scopes.push(scope);
    }
  }
  if (hasCam) {
    const camScope = await inspectCameraAsync({
      destRoot: cameraTarget.destRoot,
      scopeId: cameraTarget.scopeId || 'camera:default',
      destinationLabel: cameraTarget.destinationLabel || 'Raw Camera Repository',
      fs, path, crypto, effectiveUid: () => uid,
      latestScheduledRunId: journalAnchors.latestScheduledRunId,
      activeAnchors: [], pinnedIds: [], ...budgetOpts
    });
    camScope.restore_anchors_inspected = cameraAnchorsInspected;
    scopes.push(camScope);
  }
  return { scopes, lockedByScopeId, internalPointsByScope, pinsByScopeId };
}

async function checkContentionAndAnchors({ categories, restoreStagingDir, resolvedScratchDirs,
  scratchResolveFailed, destinationJournal, inspectScheduleStatus, inspectRestoreAsync, inspectJournals,
  fs, path, uid, spawnSync, budgetOpts }) {
  const inspectedRestore = await inspectRestoreAsync({
    restoreStagingDir, cameraScratchDirs: resolvedScratchDirs, fs, path,
    effectiveUid: () => uid, ...(spawnSync ? { spawnSync } : {}), ...budgetOpts
  });
  const restoreAnchors = {
    ...inspectedRestore,
    cameraFailClosedReason: inspectedRestore.cameraFailClosedReason ||
      (scratchResolveFailed ? 'active_restore_state_unreadable' : null)
  };
  const journalAnchors = inspectJournals({ destinationJournal, inspectScheduleStatus });
  const contention = detectApplyContention({ categories, restoreAnchors, journalAnchors });
  if (contention === 'inventory_budget_exceeded') {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  if (contention) {
    throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
  }
  return { restoreAnchors, journalAnchors };
}

function persistAndBuildResult({ auditStore, applyId, startedAt, completedAt, freshPreview, actorId,
  interfaceKind, scopeStates, stoppedError, anyDeleted, totalCandidates }) {
  const totals = computeTotals(scopeStates);
  const finalStatus = stoppedError ? (anyDeleted ? 'partial_failure' : 'failed')
    : (totalCandidates === 0 ? 'noop' : 'applied');
  const failureInfo = stoppedError ? resolveTerminalFailure(stoppedError, anyDeleted) : null;
  const finalRecord = sanitizeAuditRecord({
    apply_id: applyId, status: finalStatus, error_code: failureInfo ? failureInfo.code : null,
    started_at: startedAt, completed_at: completedAt, preview_digest: freshPreview.preview_digest,
    actor_id: actorId, interface_kind: interfaceKind, policy: freshPreview.policy,
    totals, scopes: scopeStates
  });
  let auditPersisted = false;
  let auditError = null;
  try { auditStore.recordOutcome(applyId, finalRecord); auditPersisted = true; }
  catch (error) { auditError = error; }

  if (stoppedError) {
    const err = retentionError(failureInfo.code, failureInfo.status);
    if (anyDeleted) err.partialApply = freezeDeep({ ...finalRecord, audit_persisted: auditPersisted });
    throw err;
  }
  if (!auditPersisted) {
    const err = auditError?.code?.startsWith('BACKUP_RETENTION_')
      ? auditError : retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
    if (anyDeleted) err.partialApply = freezeDeep({ ...finalRecord, audit_persisted: false });
    throw err;
  }
  return freezeDeep({
    contract_version: 1, apply_id: applyId, read_only: false, automatic_deletion_enabled: false,
    status: finalStatus, preview_digest: freshPreview.preview_digest, audit_persisted: true,
    started_at: startedAt, completed_at: completedAt, policy: finalRecord.policy,
    totals: finalRecord.totals, scopes: finalRecord.scopes
  });
}

async function preflightAllSurvivorsAndRecheck({ freshPreview, lockedByScopeId, internalPointsByScope,
  pinsByScopeId, archiveTargets, cameraScope, cameraTarget, applyRequest, restoreStagingDir,
  resolvedScratchDirs, scratchResolveFailed, cameraAnchorsInspected, destinationJournal, inspectScheduleStatus,
  inspectRestoreAsync, inspectJournals, scrubArchiveFn, executeCameraPruneFn, recheckAuthority,
  uid, fs, path, crypto, spawn, spawnSync, signal, maxDurationMs, nowFn, yieldOpts }) {
  const hasAnyCandidate = freshPreview.totals.candidate_points > 0;
  const hasArchiveCandidates = freshPreview.scopes.some(s => s.category === 'application_archives' && s.candidates.length > 0);
  const hasCameraCandidates = Boolean(cameraScope && cameraScope.candidates.length > 0);
  const mustVerifyCameraSurvivors = Boolean(hasAnyCandidate && cameraScope &&
    (cameraScope.candidates.length > 0 || (cameraScope.protected_points.length > 0 && cameraTarget.targetConfig)));
  if (hasArchiveCandidates && !restoreStagingDir) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if ((hasCameraCandidates || mustVerifyCameraSurvivors) && !cameraAnchorsInspected) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (hasCameraCandidates && !cameraTarget.targetConfig) {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  const scrubDeadlineMs = nowFn() + maxDurationMs;
  const survivingByScope = await scrubAllArchiveScopes({
    freshPreview, lockedByScopeId, internalPointsByScope, enforceDestinationId: archiveTargets.enforceDestinationId,
    uid, fs, crypto, deadlineMs: scrubDeadlineMs, nowFn, yieldOpts, scrubArchiveFn
  });
  if (mustVerifyCameraSurvivors) {
    await executeCameraPruneFn({
      targetConfig: cameraTarget.targetConfig,
      cameraScope,
      pins: applyRequest.previewRequest.pinned_point_ids,
      activeAnchors: applyRequest.previewRequest.active_restore_anchors,
      cameraScratchDirs: resolvedScratchDirs,
      verifyOnly: true,
      signal,
      repoRoot: cameraTarget.repoRoot,
      excludedRoots: cameraTarget.excludedRoots,
      fs, path, crypto, effectiveUid: () => uid, spawn
    });
  }
  // Revalidate config, live contention (with a fresh bounded deadline), pins, placement, and Owner authority!
  if (typeof archiveTargets.verifyConfigUnchanged === 'function' && !archiveTargets.verifyConfigUnchanged()) {
    throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
  }
  await checkContentionAndAnchors({
    categories: applyRequest.previewRequest.categories, restoreStagingDir, resolvedScratchDirs,
    scratchResolveFailed, destinationJournal, inspectScheduleStatus, inspectRestoreAsync, inspectJournals,
    fs, path, uid, spawnSync, budgetOpts: { deadlineMs: nowFn() + maxDurationMs, nowFn, ...yieldOpts }
  });
  for (const [scopeId, entry] of lockedByScopeId.entries()) {
    const freshPins = readArchivePins({ session: entry.session, uid, fs });
    if (!sameStringSet(freshPins, pinsByScopeId.get(scopeId))) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    entry.session.assertPlacement();
  }
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  recheckAuthority?.();
  return survivingByScope;
}

async function executeRetentionApply(options) {
  const {
    applyRequest, nowMs, nowFn, interfaceKind, actorId,
    recheckAuthority = null, archiveTargets, cameraTarget,
    restoreStagingDir = null, scratchContext, destinationJournal = null,
    inspectScheduleStatus = null, auditStore, signal = null,
    fs = defaultFs, path = defaultPath, crypto = defaultCrypto,
    effectiveUid, spawn, spawnSync, yieldOpts = {}, maxDurationMs = 30000,
    inspectArchiveAsync = inspectArchiveDestinationReadOnlyAsync,
    inspectCameraAsync = inspectRawCameraDestReadOnlyAsync,
    inspectRestoreAsync = inspectActiveRestoreAnchorsReadOnlyAsync,
    inspectJournals = inspectScheduleAndDeliveryAnchorsReadOnly,
    openApplyRootFn = openApplyDestinationRoot,
    acquireLockFn = acquireDestinationExclusiveLock,
    scrubArchiveFn = scrubSurvivingArchivePointAsync,
    unlinkArchiveFn = unlinkPinnedArchivePoint,
    executeCameraPruneFn = executeCameraPruneApply
  } = options;

  if (!auditStore || typeof auditStore.recordIntent !== 'function' || typeof auditStore.recordOutcome !== 'function') {
    throw retentionError('BACKUP_RETENTION_AUDIT_UNAVAILABLE', 503);
  }
  const { previewRequest, confirm_preview_digest: confirmDigest } = applyRequest;
  const categories = previewRequest.categories;
  const hasApp = categories.includes('application_archives');
  const hasCam = categories.includes('raw_camera_media');
  if ((hasApp && archiveTargets.earlyFailure) || (hasCam && cameraTarget.configState === 'invalid_configuration')) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const uid = uidOf(effectiveUid);
  const locked = hasApp && Array.isArray(archiveTargets.destinations) && archiveTargets.destinations.length > 0
    ? lockArchiveDestinations({
      destinations: archiveTargets.destinations, openDestination: archiveTargets.openDestination,
      allowDirectRoot: archiveTargets.allowDirectRoot === true,
      openApplyRootFn, acquireLockFn, fs, path, effectiveUid: () => uid, spawnSync
    })
    : [];

  try {
    const deadlineMs = nowFn() + maxDurationMs;
    const budgetOpts = { deadlineMs, nowFn, ...yieldOpts };
    if (hasApp && typeof archiveTargets.verifyConfigUnchanged === 'function' && !archiveTargets.verifyConfigUnchanged()) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    const { resolvedScratchDirs, scratchResolveFailed, cameraAnchorsInspected } = scratchContext;
    const { journalAnchors } = await checkContentionAndAnchors({
      categories, restoreStagingDir, resolvedScratchDirs, scratchResolveFailed,
      destinationJournal, inspectScheduleStatus, inspectRestoreAsync, inspectJournals,
      fs, path, uid, spawnSync, budgetOpts
    });
    const { scopes, lockedByScopeId, internalPointsByScope, pinsByScopeId } = await inspectLockedScopes({
      hasApp, hasCam, locked, previewRequest, archiveTargets, cameraTarget, restoreStagingDir,
      cameraAnchorsInspected, journalAnchors, inspectArchiveAsync, inspectCameraAsync,
      fs, path, crypto, uid, budgetOpts
    });
    const freshPreview = evaluateRetentionPreview({ request: previewRequest, scopes, nowMs, crypto });
    if (!digestsEqual(confirmDigest, freshPreview.preview_digest, crypto)) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    if (freshPreview.scopes.some(s => s.fail_closed_reason || (s.unverified_entries && s.unverified_entries.length > 0))) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    const cameraScope = freshPreview.scopes.find(s => s.category === 'raw_camera_media') || null;
    const recheckContention = () => checkContentionAndAnchors({
      categories, restoreStagingDir, resolvedScratchDirs, scratchResolveFailed,
      destinationJournal, inspectScheduleStatus, inspectRestoreAsync, inspectJournals,
      fs, path, uid, spawnSync, budgetOpts: { deadlineMs: nowFn() + maxDurationMs, nowFn, ...yieldOpts }
    });
    const survivingByScope = await preflightAllSurvivorsAndRecheck({
      freshPreview, lockedByScopeId, internalPointsByScope, pinsByScopeId,
      archiveTargets, cameraScope, cameraTarget, applyRequest, restoreStagingDir,
      resolvedScratchDirs, scratchResolveFailed, cameraAnchorsInspected, destinationJournal,
      inspectScheduleStatus, inspectRestoreAsync, inspectJournals, scrubArchiveFn,
      executeCameraPruneFn, recheckAuthority, uid, fs, path, crypto, spawn, spawnSync,
      signal, maxDurationMs, nowFn, yieldOpts
    });

    const applyId = crypto.randomUUID();
    const startedAt = new Date(nowFn()).toISOString();
    const scopeStates = freshPreview.scopes.map(s => initScopeState(s, survivingByScope.get(s.scope_id) || 0));
    const stateByScopeId = new Map(scopeStates.map(s => [s.scope_id, s]));
    auditStore.recordIntent({
      apply_id: applyId, status: 'in_progress', error_code: null, started_at: startedAt, completed_at: null,
      preview_digest: freshPreview.preview_digest, actor_id: actorId, interface_kind: interfaceKind,
      policy: freshPreview.policy, totals: computeTotals(scopeStates), scopes: scopeStates
    });

    let stoppedError = null, anyDeleted = false;
    const totalCandidates = freshPreview.totals.candidate_points;
    const yieldFn = yieldOpts.yieldFn || (() => new Promise(resolve => setImmediate(resolve)));
    if (totalCandidates > 0) {
      for (const scope of freshPreview.scopes) {
        if (scope.category !== 'application_archives' || !scope.candidates.length) continue;
        const res = await applyArchiveScopeDeletions({
          scope, scopeState: stateByScopeId.get(scope.scope_id), locked: lockedByScopeId.get(scope.scope_id),
          pointMap: internalPointsByScope.get(scope.scope_id), expectedPins: pinsByScopeId.get(scope.scope_id),
          uid, fs, unlinkArchiveFn, recheckAuthority, recheckContention, signal, yieldFn, priorError: stoppedError
        });
        if (res.anyDeleted) anyDeleted = true;
        if (!stoppedError && res.stoppedError) stoppedError = res.stoppedError;
      }
      if (cameraScope && cameraScope.candidates.length > 0) {
        const res = await applyCameraScopeDeletions({
          cameraScope, cameraState: stateByScopeId.get(cameraScope.scope_id), applyRequest, cameraTarget,
          resolvedScratchDirs, fs, path, crypto, effectiveUid: () => uid, spawn, signal,
          executeCameraPruneFn, recheckAuthority, recheckContention, priorError: stoppedError
        });
        if (res.anyDeleted) anyDeleted = true;
        if (!stoppedError && res.stoppedError) stoppedError = res.stoppedError;
      }
    }
    return persistAndBuildResult({
      auditStore, applyId, startedAt, completedAt: new Date(nowFn()).toISOString(), freshPreview,
      actorId, interfaceKind, scopeStates, stoppedError, anyDeleted, totalCandidates
    });
  } finally {
    for (const entry of locked.reverse()) {
      try { entry.session.close(); } catch (_) { /* best effort close */ }
    }
  }
}

module.exports = Object.freeze({ executeRetentionApply });
