'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { retentionError, evaluateRetentionPreview } = require('./backup-retention-preview');
const {
  inspectArchiveDestinationReadOnlyAsync,
  inspectRawCameraDestReadOnlyAsync,
  inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly,
  inspectScheduleAndDeliveryAnchorsReadOnlyAsync
} = require('./backup-retention-inventory');
const { acquireDirectoryFenceAsync, assertRootsDisjoint } = require('./backup-retention-fences');
const {
  DEFAULT_ARCHIVE_SCRUB_TIMEOUT_MS,
  openApplyDestinationRoot,
  acquireDestinationExclusiveLockAsync,
  detectApplyContention,
  readArchivePins,
  scrubSurvivingArchivePointAsync,
  assertArchiveSurvivorWitnessSync,
  assertArchiveSurvivorsIntactAsync,
  openArchiveUnlinkJournalAsync,
  unlinkPinnedArchivePointAsync,
  openCameraPruneSession
} = require('./backup-retention-apply');
const { sanitizeAuditRecord } = require('./backup-retention-audit');

const DEFAULT_CAMERA_SESSION_TIMEOUT_MS = 20 * 60 * 1000;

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
    status: scope.candidates.length > 0 ? 'pending' : 'noop',
    surviving_verified: survivingVerified,
    reclaimed_bytes: 0,
    preserved_shared_links: 0,
    pending_point: null,
    planned_candidates: scope.candidates.map(p => ({
      point_id: p.point_id, category: p.category, source_kind: p.source_kind,
      sha256: p.sha256, manifest_sha256: p.manifest_sha256
    })),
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

async function lockArchiveDestinations({ destinations, openDestination, openApplyRootFn,
  acquireLockFn, fs, path, effectiveUid, spawn, spawnSync }) {
  const sorted = [...destinations].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const locked = [];
  try {
    for (const destination of sorted) {
      if (destination.state !== 'available') {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      const session = openApplyRootFn({ destination, openDestination, fs, path, effectiveUid });
      try {
        await acquireLockFn({ fd: session.fd, ...(spawn ? { spawn } : {}), ...(spawnSync ? { spawnSync } : {}) });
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

async function acquireAdmissionFences({ hasApp, restoreStagingDir, scheduleStateDir, requireExistingContentionRoots,
  requireScheduleFence = false, createScheduleFenceIfMissing = false, acquireDirFenceFn, fs, path, uid, spawn, spawnSync }) {
  const fences = [];
  try {
    if (hasApp && restoreStagingDir) {
      const f = await acquireDirFenceFn({
        root: restoreStagingDir, shared: false, fs, path, effectiveUid: () => uid,
        ...(spawn ? { spawn } : {}), ...(spawnSync ? { spawnSync } : {}),
        allowMissing: !requireExistingContentionRoots,
        conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
        unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
      });
      if (f) {
        f._fenceKind = 'restore';
        fences.push(f);
      }
    }
    if (requireScheduleFence && !scheduleStateDir) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    if (scheduleStateDir) {
      const f = await acquireDirFenceFn({
        root: scheduleStateDir, shared: true, fs, path, effectiveUid: () => uid,
        ...(spawn ? { spawn } : {}), ...(spawnSync ? { spawnSync } : {}),
        allowMissing: !requireExistingContentionRoots,
        createTarget: Boolean(createScheduleFenceIfMissing),
        conflictCode: 'BACKUP_RETENTION_ACTIVE_CONTENTION', conflictStatus: 409,
        unavailableCode: 'BACKUP_RETENTION_SCOPE_FAIL_CLOSED', unavailableStatus: 409
      });
      if (f) {
        f._fenceKind = 'schedule';
        fences.push(f);
      }
    }
    return fences;
  } catch (error) {
    for (const f of fences.reverse()) {
      try { f.close(); } catch (_) { /* already failing */ }
    }
    throw error;
  }
}

function mergePartialCamera(scopeState, partial) {
  const existingDeletedById = new Map(scopeState.deleted_points.map(p => [p.point_id, p]));
  const existingFailedIds = new Set(scopeState.failed_points.map(p => p.point_id));
  const existingPreservedIds = new Set(scopeState.preserved_points.map(p => p.point_id));
  let alreadyAccountedReclaimed = 0;
  let alreadyAccountedShared = 0;
  for (const item of partial.deleted_points || []) {
    if (existingDeletedById.has(item.run_id)) {
      const prior = existingDeletedById.get(item.run_id);
      alreadyAccountedReclaimed += prior.reclaimed_bytes || 0;
      alreadyAccountedShared += prior.preserved_shared_links || 0;
      continue;
    }
    const rec = {
      point_id: item.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: item.manifest_sha256,
      reclaimed_bytes: item.reclaimed_bytes,
      preserved_shared_links: item.preserved_shared_links
    };
    scopeState.deleted_points.push(rec);
    existingDeletedById.set(item.run_id, rec);
  }
  for (const item of partial.failed_points || []) {
    if (existingFailedIds.has(item.run_id) || existingDeletedById.has(item.run_id)) continue;
    scopeState.failed_points.push({
      point_id: item.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: item.manifest_sha256,
      error_code: item.error_code,
      retired: Boolean(item.retired),
      files_unlinked: Number.isSafeInteger(item.files_unlinked) ? item.files_unlinked : 0,
      ...(item.mutation_uncertain === true ? { mutation_uncertain: true } : {})
    });
    existingFailedIds.add(item.run_id);
  }
  for (const item of partial.preserved_points || []) {
    const id = item?.run_id || item?.point_id;
    if (!id || existingDeletedById.has(id) || existingFailedIds.has(id) || existingPreservedIds.has(id)) continue;
    const reasons = Array.isArray(item.protection_reasons) ? item.protection_reasons
      : (typeof item.reason === 'string' && item.reason ? [item.reason] : ['aborted_after_prior_error']);
    scopeState.preserved_points.push({
      point_id: id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: item.manifest_sha256 || null, reasons
    });
    existingPreservedIds.add(id);
  }
  scopeState.reclaimed_bytes += Math.max(0, (partial.reclaimed_bytes || 0) - alreadyAccountedReclaimed);
  scopeState.preserved_shared_links += Math.max(0, (partial.preserved_shared_links || 0) - alreadyAccountedShared);
  if (Number.isSafeInteger(partial.surviving_points_verified) && partial.surviving_points_verified > 0) {
    scopeState.surviving_verified = partial.surviving_points_verified;
  }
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
  enforceDestinationId, authorityEnabled, installationTimezone, uid, fs, crypto, signal, deadlineMs, nowFn, yieldOpts, scrubArchiveFn }) {
  const survivingByScope = new Map();
  const verifiedSurvivorsByScope = new Map();
  const hasAnyCandidate = freshPreview.totals.candidate_points > 0;
  for (const scope of freshPreview.scopes) {
    if (scope.category !== 'application_archives' || !hasAnyCandidate || !scope.protected_points.length) {
      survivingByScope.set(scope.scope_id, 0);
      verifiedSurvivorsByScope.set(scope.scope_id, []);
      continue;
    }
    const locked = lockedByScopeId.get(scope.scope_id);
    const pointMap = internalPointsByScope.get(scope.scope_id);
    const verifiedList = [];
    for (const point of scope.protected_points) {
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      const internal = pointMap.get(`${point.source_kind}:${point.point_id}`);
      const scrubbed = await scrubArchiveFn({
        session: locked.session, rootDev: locked.session.dev, point: internal,
        expectedDestinationId: locked.destination.id,
        enforceDestinationId: enforceDestinationId ?? Boolean(locked.destination.id),
        authorityEnabled, installationTimezone,
        uid, fs, crypto, signal, deadlineMs, nowFn, ...yieldOpts
      });
      if (scrubbed && scrubbed.archive_stat && scrubbed.receipt_stat) {
        verifiedList.push(scrubbed);
      } else if (internal && internal.archive_stat && internal.receipt_stat) {
        verifiedList.push({
          point_id: point.point_id,
          archive_prefix: internal.archive_prefix,
          archive_stat: internal.archive_stat,
          receipt_stat: internal.receipt_stat
        });
      }
    }
    survivingByScope.set(scope.scope_id, scope.protected_points.length);
    verifiedSurvivorsByScope.set(scope.scope_id, verifiedList);
  }
  return { survivingByScope, verifiedSurvivorsByScope };
}

function recordArchiveDeletionFailure(scopeState, candidate, error) {
  const code = error?.code?.startsWith('BACKUP_RETENTION_') ? error.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE';
  const keepJournal = Boolean(error?.fileQuarantined || error?.mutationUncertain ||
    (error?.partialUnlink && !(error?.receiptUnlinked && error?.archiveUnlinked)));
  if (error?.receiptUnlinked && error?.archiveUnlinked) {
    scopeState.reclaimed_bytes += error.reclaimedBytes || 0;
    scopeState.deleted_points.push({
      point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
      sha256: candidate.sha256, manifest_sha256: null,
      reclaimed_bytes: error.reclaimedBytes || 0, sync_uncertain: true
    });
    return { mutated: true, keepJournal };
  }
  const mutated = Boolean(error?.partialUnlink || error?.fileQuarantined);
  if (mutated) scopeState.reclaimed_bytes += error.reclaimedBytes || 0;
  scopeState.failed_points.push({
    point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
    sha256: candidate.sha256, manifest_sha256: null, error_code: code,
    receipt_unlinked: Boolean(error?.receiptUnlinked),
    archive_unlinked: Boolean(error?.archiveUnlinked),
    reclaimed_bytes: error?.partialUnlink ? (error.reclaimedBytes || 0) : 0,
    ...(error?.mutationUncertain || error?.fileQuarantined ? { mutation_uncertain: true } : {})
  });
  return { mutated, keepJournal };
}

async function applyArchiveScopeDeletions({ scope, scopeState, locked, pointMap, expectedPins,
  verifyConfigUnchanged, cameraSession, assertFencesAndSurvivorsAsync, assertAllSurvivorsIntactSync, assertAdmissionFences,
  uid, fs, crypto, spawn, spawnSync, applyId, unlinkArchiveFn, recheckAuthority, recheckContention, persistProgress,
  signal, yieldFn, priorError }) {
  let stoppedError = priorError;
  let anyDeleted = false;
  let keepJournal = false;
  const oldestFirst = [...scope.candidates].reverse();
  const pushPreserved = candidate => {
    scopeState.preserved_points.push({
      point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
      sha256: candidate.sha256, manifest_sha256: null, reasons: ['aborted_after_prior_error']
    });
  };
  let journal = null;
  if (!stoppedError && oldestFirst.length > 0 && unlinkArchiveFn === unlinkPinnedArchivePointAsync) {
    try {
      journal = await openArchiveUnlinkJournalAsync({
        fs, crypto, session: locked.session, rootDev: locked.session.dev, uid, applyId,
        ...(spawn ? { spawn } : {}), ...(spawnSync ? { spawnSync } : {})
      });
    } catch (journalErr) {
      stoppedError = journalErr;
    }
  }
  try {
    for (const [index, candidate] of oldestFirst.entries()) {
      if (index > 0) await yieldFn();
      if (stoppedError) { pushPreserved(candidate); continue; }
      try {
        await recheckContention();
        await assertFencesAndSurvivorsAsync?.({ revalidateCamera: true });
        if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        recheckAuthority?.();
        cameraSession?.assertAlive?.();
        if (typeof verifyConfigUnchanged === 'function' && !verifyConfigUnchanged()) {
          throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
        }
        assertAdmissionFences?.();
        locked.session.assertPlacement();
        if (!sameStringSet(readArchivePins({ session: locked.session, uid, fs }), expectedPins)) {
          throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
        }
        scopeState.pending_point = {
          point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
          sha256: candidate.sha256, manifest_sha256: null
        };
        try {
          await persistProgress();
          await recheckContention();
          await assertFencesAndSurvivorsAsync?.({ revalidateCamera: true });
          if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
          recheckAuthority?.();
          cameraSession?.assertAlive?.();
          if (typeof verifyConfigUnchanged === 'function' && !verifyConfigUnchanged()) {
            throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
          }
          assertAdmissionFences?.();
          locked.session.assertPlacement();
          if (!sameStringSet(readArchivePins({ session: locked.session, uid, fs }), expectedPins)) {
            throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
          }
        } catch (checkpointErr) {
          scopeState.pending_point = null;
          throw checkpointErr;
        }
      } catch (error) {
        stoppedError = error;
        pushPreserved(candidate);
        continue;
      }
      const syncPreUnlinkGuard = () => {
        if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        recheckAuthority?.();
        cameraSession?.assertAlive?.();
        if (typeof verifyConfigUnchanged === 'function' && !verifyConfigUnchanged()) {
          throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
        }
        assertAdmissionFences?.();
        locked.session.assertPlacement();
        assertAllSurvivorsIntactSync?.();
        if (!sameStringSet(readArchivePins({ session: locked.session, uid, fs }), expectedPins)) {
          throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
        }
      };
      const internal = pointMap.get(`${candidate.source_kind}:${candidate.point_id}`);
      try {
        const outcome = await unlinkArchiveFn({
          fs, crypto, session: locked.session, rootDev: locked.session.dev, point: internal, uid, journal,
          asyncPostRenameCheck: async () => {
            await recheckContention();
            await assertFencesAndSurvivorsAsync?.({ revalidateCamera: true });
            assertAdmissionFences?.();
          },
          syncPreUnlinkGuard,
          ...(spawn ? { spawn } : {}), ...(spawnSync ? { spawnSync } : {})
        });
        scopeState.pending_point = null;
        anyDeleted = true;
        scopeState.reclaimed_bytes += outcome.reclaimed_bytes;
        scopeState.deleted_points.push({
          point_id: candidate.point_id, category: candidate.category, source_kind: candidate.source_kind,
          sha256: candidate.sha256, manifest_sha256: null, reclaimed_bytes: outcome.reclaimed_bytes
        });
        try { await persistProgress(); }
        catch (progressErr) { stoppedError = progressErr; }
      } catch (error) {
        scopeState.pending_point = null;
        const recorded = recordArchiveDeletionFailure(scopeState, candidate, error);
        if (recorded.keepJournal) keepJournal = true;
        if (recorded.mutated) anyDeleted = true;
        stoppedError = error;
        if (anyDeleted) { try { await persistProgress(); } catch (_) { /* recorded in final outcome */ } }
      }
    }
  } finally {
    if (journal) {
      try {
        journal.close({ unlink: !keepJournal, strict: !stoppedError });
      } catch (closeErr) {
        if (!stoppedError) stoppedError = closeErr;
      }
    }
  }
  scopeState.status = (scopeState.failed_points.length || stoppedError)
    ? (anyDeleted ? 'partial_failure' : (scopeState.failed_points.length ? 'failed' : 'preserved'))
    : 'applied';
  return { stoppedError, anyDeleted };
}

async function applyCameraScopeDeletions({ cameraScope, cameraState, cameraSession,
  assertFencesAndSurvivorsAsync, assertAllSurvivorsIntactSync, assertAdmissionFences, recheckAuthority, recheckContention,
  persistProgress, signal, priorError }) {
  let stoppedError = priorError;
  let anyDeleted = false;
  const oldestFirst = [...cameraScope.candidates].reverse();
  const pushPreserved = candidate => {
    const accounted = cameraState.deleted_points.some(p => p.point_id === candidate.point_id) ||
      cameraState.failed_points.some(p => p.point_id === candidate.point_id) ||
      cameraState.preserved_points.some(p => p.point_id === candidate.point_id);
    if (accounted) return;
    cameraState.preserved_points.push({
      point_id: candidate.point_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
      sha256: null, manifest_sha256: candidate.manifest_sha256, reasons: ['aborted_after_prior_error']
    });
  };

  for (const candidate of oldestFirst) {
    if (stoppedError) { pushPreserved(candidate); continue; }
    try {
      await cameraSession.awaitReadyForPoint(candidate.point_id);
      await recheckContention();
      await assertFencesAndSurvivorsAsync?.({ revalidateCamera: false });
      if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      assertAdmissionFences?.();
      recheckAuthority?.();
      cameraState.pending_point = {
        point_id: candidate.point_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
        sha256: null, manifest_sha256: candidate.manifest_sha256
      };
      try {
        await persistProgress();
        await recheckContention();
        await assertFencesAndSurvivorsAsync?.({ revalidateCamera: true });
        if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        assertAdmissionFences?.();
        assertAllSurvivorsIntactSync?.();
        recheckAuthority?.();
      } catch (checkpointErr) {
        cameraState.pending_point = null;
        throw checkpointErr;
      }
    } catch (error) {
      stoppedError = error;
      pushPreserved(candidate);
      continue;
    }
    try {
      const deleted = await cameraSession.authorizeRetire(candidate);
      cameraState.pending_point = null;
      anyDeleted = true;
      cameraState.deleted_points.push({
        point_id: deleted.run_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
        sha256: null, manifest_sha256: deleted.manifest_sha256,
        reclaimed_bytes: deleted.reclaimed_bytes,
        preserved_shared_links: deleted.preserved_shared_links
      });
      cameraState.reclaimed_bytes += deleted.reclaimed_bytes;
      cameraState.preserved_shared_links += deleted.preserved_shared_links;
      try { await persistProgress(); }
      catch (progressErr) { stoppedError = progressErr; }
    } catch (error) {
      cameraState.pending_point = null;
      stoppedError = error;
      if (error?.partialCameraResult) {
        mergePartialCamera(cameraState, error.partialCameraResult);
        if (error.partialCameraResult.mutated || cameraState.deleted_points.length > 0) anyDeleted = true;
      } else {
        cameraState.failed_points.push({
          point_id: candidate.point_id, category: 'raw_camera_media', source_kind: 'raw_camera_point',
          sha256: null, manifest_sha256: candidate.manifest_sha256,
          error_code: error?.code?.startsWith('BACKUP_RETENTION_') ? error.code : 'BACKUP_RETENTION_APPLY_UNAVAILABLE',
          retired: false, files_unlinked: 0
        });
      }
      if (anyDeleted) { try { await persistProgress(); } catch (_) { /* recorded in final outcome */ } }
    }
  }
  if (stoppedError) {
    await cameraSession.abort();
    for (const candidate of oldestFirst) pushPreserved(candidate);
  } else {
    try { await cameraSession.finish(); }
    catch (finishError) { stoppedError = finishError; }
  }
  cameraState.status = (cameraState.failed_points.length || stoppedError)
    ? (anyDeleted ? 'partial_failure' : (cameraState.failed_points.length ? 'failed' : 'preserved'))
    : 'applied';
  return { stoppedError, anyDeleted };
}

async function inspectLockedScopes({ hasApp, hasCam, locked, previewRequest, archiveTargets, cameraTarget,
  restoreStagingDir, cameraAnchorsInspected, journalAnchors, inspectArchiveAsync, inspectCameraAsync,
  fs, path, crypto, uid, budgetOpts }) {
  const scopes = [];
  const lockedByScopeId = new Map();
  const internalPointsByScope = new Map();
  const pinsByScopeId = new Map();
  const requiredLatestByScopeId = new Map();
  const extraPinned = Array.isArray(archiveTargets.extraPinnedIds) ? archiveTargets.extraPinnedIds : [];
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
        latestScheduledAttemptId: (archiveTargets.enforceDestinationId !== false &&
          journalAnchors.latestScheduledDestinationId === destination.id)
          ? journalAnchors.latestScheduledAttemptId : null,
        activeAnchors: [],
        pinnedIds: extraPinned,
        ...budgetOpts
      });
      scope.restore_anchors_inspected = Boolean(restoreStagingDir);
      const pointMap = new Map();
      for (const pt of scope.points) pointMap.set(`${pt.source_kind}:${pt.point_id}`, pt);
      lockedByScopeId.set(scope.scope_id, entry);
      internalPointsByScope.set(scope.scope_id, pointMap);
      requiredLatestByScopeId.set(scope.scope_id, scope.required_latest_point_id || null);
      // Inventory prepends synthetic extraPinnedIds before file pins: slice only that exact prefix!
      pinsByScopeId.set(scope.scope_id, (scope.pinned_ids || []).slice(extraPinned.length));
      scopes.push(scope);
    }
  }
  if (hasCam) {
    const camScope = await inspectCameraAsync({
      destRoot: cameraTarget.destRoot,
      scopeId: cameraTarget.scopeId || 'camera:default',
      destinationLabel: cameraTarget.destinationLabel || 'Raw Camera Repository',
      mountWitnessFile: cameraTarget.targetConfig?.mountWitnessFile || null,
      fs, path, crypto, effectiveUid: () => uid,
      latestScheduledRunId: journalAnchors.latestScheduledRunId,
      activeAnchors: [], pinnedIds: [], ...budgetOpts
    });
    camScope.restore_anchors_inspected = cameraAnchorsInspected;
    scopes.push(camScope);
  }
  return { scopes, lockedByScopeId, internalPointsByScope, pinsByScopeId, requiredLatestByScopeId };
}

async function checkContentionAndAnchors({ categories, restoreStagingDir, resolvedScratchDirs,
  scratchResolveFailed, requireExistingContentionRoots, destinationJournal, inspectScheduleStatus,
  inspectRestoreAsync, inspectJournals, fs, path, uid, spawn, spawnSync, budgetOpts }) {
  const inspectedRestore = await inspectRestoreAsync({
    restoreStagingDir, cameraScratchDirs: resolvedScratchDirs,
    requireExistingRoots: Boolean(requireExistingContentionRoots),
    fs, path, effectiveUid: () => uid, ...(spawn ? { spawn } : {}), ...(spawnSync ? { spawnSync } : {}), ...budgetOpts
  });
  const restoreAnchors = {
    ...inspectedRestore,
    cameraFailClosedReason: inspectedRestore.cameraFailClosedReason ||
      (scratchResolveFailed ? 'active_restore_state_unreadable' : null)
  };
  const journalAnchors = inspectJournals === inspectScheduleAndDeliveryAnchorsReadOnly
    ? await inspectScheduleAndDeliveryAnchorsReadOnlyAsync({
      destinationJournal, inspectScheduleStatus,
      signal: budgetOpts?.signal || null, deadlineMs: budgetOpts?.deadlineMs ?? null, nowFn: budgetOpts?.nowFn || Date.now
    })
    : await Promise.resolve(inspectJournals({ destinationJournal, inspectScheduleStatus }));
  const contention = detectApplyContention({ categories, restoreAnchors, journalAnchors });
  if (contention === 'inventory_budget_exceeded') {
    throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
  }
  if (contention) {
    throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
  }
  return { restoreAnchors, journalAnchors };
}

async function persistAndBuildResult({ auditStore, applyId, startedAt, completedAt, freshPreview, actorId,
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
  try { await auditStore.recordOutcome(applyId, finalRecord); auditPersisted = true; }
  catch (error) { auditError = error; }

  if (stoppedError) {
    const err = retentionError(failureInfo.code, failureInfo.status);
    err.auditPersisted = auditPersisted;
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
  pinsByScopeId, requiredLatestByScopeId, archiveTargets, cameraScope, cameraTarget, applyRequest, restoreStagingDir,
  resolvedScratchDirs, cameraAnchorsInspected, recheckContention, scrubArchiveFn,
  openCameraSessionFn, recheckAuthority, authorityEnabled, installationTimezone,
  applyId, auditDir, runLockFd, scheduleStateDir = null, scheduleFenceFd = null,
  uid, fs, path, crypto, spawn, signal, scrubMaxDurationMs, cameraSessionMaxDurationMs, maxDurationMs, nowFn, yieldOpts }) {
  const hasAnyCandidate = freshPreview.totals.candidate_points > 0;
  const hasArchiveCandidates = freshPreview.scopes.some(s => s.category === 'application_archives' && s.candidates.length > 0);
  const cameraConfigured = Boolean(cameraScope && cameraScope.status !== 'not_configured');
  const mustVerifyCameraSurvivors = Boolean(hasAnyCandidate && cameraConfigured &&
    (cameraScope.candidates.length > 0 || cameraScope.protected_points.length > 0));
  if (hasArchiveCandidates && !restoreStagingDir) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  if (hasAnyCandidate && cameraConfigured) {
    if (!cameraAnchorsInspected) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
    if (!cameraTarget.targetConfig) {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    const witness = cameraTarget.targetConfig.mountWitnessFile;
    if (typeof witness !== 'string' || !witness || witness.includes('\0') ||
        !path.isAbsolute(witness) || path.resolve(witness) !== witness || path.normalize(witness) !== witness) {
      throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
    }
  }

  let cameraSession = null;
  try {
    const scrubDeadlineMs = nowFn() + scrubMaxDurationMs;
    const { survivingByScope, verifiedSurvivorsByScope } = await scrubAllArchiveScopes({
      freshPreview, lockedByScopeId, internalPointsByScope, enforceDestinationId: archiveTargets.enforceDestinationId,
      authorityEnabled, installationTimezone,
      uid, fs, crypto, signal, deadlineMs: scrubDeadlineMs, nowFn, yieldOpts, scrubArchiveFn
    });
    const assertAllSurvivorsIntactSync = () => {
      for (const [scopeId, entry] of lockedByScopeId.entries()) {
        assertArchiveSurvivorWitnessSync({
          session: entry.session, rootDev: entry.session.dev,
          survivors: verifiedSurvivorsByScope.get(scopeId) || [],
          requiredLatestPointId: requiredLatestByScopeId?.get(scopeId) || null,
          uid, fs
        });
      }
    };
    const assertAllSurvivorsIntactAsync = async ({ revalidateCamera = false } = {}) => {
      const revalDeadline = nowFn() + maxDurationMs;
      if (revalidateCamera && cameraSession && typeof cameraSession.revalidateSurvivors === 'function') {
        await cameraSession.revalidateSurvivors();
      }
      for (const [scopeId, entry] of lockedByScopeId.entries()) {
        await assertArchiveSurvivorsIntactAsync({
          session: entry.session, rootDev: entry.session.dev,
          survivors: verifiedSurvivorsByScope.get(scopeId) || [],
          uid, fs, signal, deadlineMs: revalDeadline, nowFn, ...yieldOpts
        });
      }
    };
    if (mustVerifyCameraSurvivors) {
      const sessionTimeoutMs = Number.isSafeInteger(cameraSessionMaxDurationMs) && cameraSessionMaxDurationMs > 0
        ? cameraSessionMaxDurationMs
        : Math.max(DEFAULT_CAMERA_SESSION_TIMEOUT_MS, scrubMaxDurationMs * 2);
      cameraSession = await openCameraSessionFn({
        targetConfig: cameraTarget.targetConfig,
        cameraScope,
        pins: applyRequest.previewRequest.pinned_point_ids,
        activeAnchors: applyRequest.previewRequest.active_restore_anchors,
        cameraScratchDirs: resolvedScratchDirs,
        applyId,
        auditDir,
        runLockFd,
        scheduleStateDir,
        scheduleFenceFd,
        timeoutMs: sessionTimeoutMs,
        signal,
        repoRoot: cameraTarget.repoRoot,
        excludedRoots: cameraTarget.excludedRoots,
        fs, path, crypto, effectiveUid: () => uid, spawn
      });
      survivingByScope.set(cameraScope.scope_id, cameraSession.survivingPointsVerified);
    }
    if (typeof archiveTargets.verifyConfigUnchanged === 'function' && !archiveTargets.verifyConfigUnchanged()) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    await recheckContention();
    cameraSession?.assertAlive?.();
    await assertAllSurvivorsIntactAsync({ revalidateCamera: Boolean(cameraSession) });
    for (const [scopeId, entry] of lockedByScopeId.entries()) {
      const freshPins = readArchivePins({ session: entry.session, uid, fs });
      if (!sameStringSet(freshPins, pinsByScopeId.get(scopeId))) {
        throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
      }
      entry.session.assertPlacement();
    }
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    recheckAuthority?.();
    return { survivingByScope, cameraSession, assertAllSurvivorsIntactAsync, assertAllSurvivorsIntactSync };
  } catch (error) {
    if (cameraSession) { try { await cameraSession.abort(); } catch (_) { /* best effort */ } }
    throw error;
  }
}

async function runLockedApplyMutations({ freshPreview, stateByScopeId, lockedByScopeId, internalPointsByScope,
  pinsByScopeId, archiveTargets, cameraScope, cameraSession, assertFencesAndSurvivorsAsync, assertAllSurvivorsIntactSync,
  assertAdmissionFences, uid, fs, crypto, spawn, spawnSync, applyId, unlinkArchiveFn, recheckAuthority, recheckContention,
  persistProgress, signal, yieldFn }) {
  let stoppedError = null;
  let anyDeleted = false;
  if (freshPreview.totals.candidate_points <= 0) return { stoppedError, anyDeleted };
  for (const scope of freshPreview.scopes) {
    if (scope.category !== 'application_archives' || !scope.candidates.length) continue;
    const res = await applyArchiveScopeDeletions({
      scope, scopeState: stateByScopeId.get(scope.scope_id), locked: lockedByScopeId.get(scope.scope_id),
      pointMap: internalPointsByScope.get(scope.scope_id), expectedPins: pinsByScopeId.get(scope.scope_id),
      verifyConfigUnchanged: archiveTargets.verifyConfigUnchanged, cameraSession,
      assertFencesAndSurvivorsAsync, assertAllSurvivorsIntactSync, assertAdmissionFences,
      uid, fs, crypto, spawn, spawnSync, applyId, unlinkArchiveFn, recheckAuthority, recheckContention, persistProgress, signal, yieldFn,
      priorError: stoppedError
    });
    if (res.anyDeleted) anyDeleted = true;
    if (!stoppedError && res.stoppedError) stoppedError = res.stoppedError;
  }
  if (cameraScope && cameraScope.candidates.length > 0 && cameraSession) {
    const res = await applyCameraScopeDeletions({
      cameraScope, cameraState: stateByScopeId.get(cameraScope.scope_id), cameraSession,
      assertFencesAndSurvivorsAsync, assertAllSurvivorsIntactSync, assertAdmissionFences, recheckAuthority, recheckContention,
      persistProgress, signal, priorError: stoppedError
    });
    if (res.anyDeleted) anyDeleted = true;
    if (!stoppedError && res.stoppedError) stoppedError = res.stoppedError;
  } else if (cameraSession) {
    if (stoppedError) {
      await cameraSession.abort();
    } else {
      try { await cameraSession.finish(); }
      catch (finishError) { stoppedError = finishError; }
    }
  }
  return { stoppedError, anyDeleted };
}

async function acquireAuditRunLock(auditStore, applyId) {
  if (typeof auditStore.acquireRunLockAsync === 'function') return auditStore.acquireRunLockAsync(applyId);
  if (typeof auditStore.acquireRunLock === 'function') return auditStore.acquireRunLock(applyId);
  return null;
}

async function releaseApplyResources({ cameraSession, locked, admissionFences, runLock, outcomeRecorded }) {
  if (cameraSession) { try { await cameraSession.abort(); } catch (_) { /* best effort */ } }
  for (const entry of locked.reverse()) {
    try { entry.session.close(); } catch (_) { /* best effort close */ }
  }
  for (const f of admissionFences.reverse()) {
    try { f.close(); } catch (_) { /* best effort close */ }
  }
  if (runLock) { try { runLock.close({ unlink: outcomeRecorded }); } catch (_) { /* best effort */ } }
}

async function executeRetentionApply(options) {
  const {
    applyRequest, nowMs, nowFn, interfaceKind, actorId,
    recheckAuthority = null, archiveTargets, cameraTarget,
    restoreStagingDir = null, scheduleStateDir = null,
    requireExistingContentionRoots = true,
    requireScheduleFence = false,
    createScheduleFenceIfMissing = false,
    authorityEnabled = true, installationTimezone = 'Etc/UTC',
    scratchContext, destinationJournal = null,
    inspectScheduleStatus = null, auditStore, signal = null,
    fs = defaultFs, path = defaultPath, crypto = defaultCrypto,
    effectiveUid, spawn, spawnSync, yieldOpts = {},
    maxDurationMs = 30000, scrubMaxDurationMs = DEFAULT_ARCHIVE_SCRUB_TIMEOUT_MS,
    cameraSessionMaxDurationMs = null,
    inspectArchiveAsync = inspectArchiveDestinationReadOnlyAsync,
    inspectCameraAsync = inspectRawCameraDestReadOnlyAsync,
    inspectRestoreAsync = inspectActiveRestoreAnchorsReadOnlyAsync,
    inspectJournals = inspectScheduleAndDeliveryAnchorsReadOnly,
    openApplyRootFn = openApplyDestinationRoot,
    acquireLockFn = acquireDestinationExclusiveLockAsync,
    acquireDirFenceFn = acquireDirectoryFenceAsync,
    scrubArchiveFn = scrubSurvivingArchivePointAsync,
    unlinkArchiveFn = unlinkPinnedArchivePointAsync,
    openCameraSessionFn = openCameraPruneSession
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
  assertRootsDisjoint({
    leftRoots: [
      ...(hasApp && Array.isArray(archiveTargets.destinations) ? archiveTargets.destinations.map(d => d?.root) : []),
      ...(hasCam ? [cameraTarget?.destRoot] : [])
    ],
    rightRoots: [restoreStagingDir, scheduleStateDir],
    fs, path
  });
  const uid = uidOf(effectiveUid);
  const admissionFences = await acquireAdmissionFences({
    hasApp, restoreStagingDir, scheduleStateDir, requireExistingContentionRoots,
    requireScheduleFence, createScheduleFenceIfMissing, acquireDirFenceFn, fs, path, uid, spawn, spawnSync
  });
  let locked = [];
  let cameraSession = null;
  let runLock = null;
  let outcomeRecorded = false;
  try {
    locked = hasApp && Array.isArray(archiveTargets.destinations) && archiveTargets.destinations.length > 0
      ? await lockArchiveDestinations({
        destinations: archiveTargets.destinations, openDestination: archiveTargets.openDestination,
        openApplyRootFn, acquireLockFn, fs, path, effectiveUid: () => uid, spawn, spawnSync
      })
      : [];

    const deadlineMs = nowFn() + maxDurationMs;
    const budgetOpts = { deadlineMs, nowFn, signal, ...yieldOpts };
    if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    if (hasApp && typeof archiveTargets.verifyConfigUnchanged === 'function' && !archiveTargets.verifyConfigUnchanged()) {
      throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
    }
    const { resolvedScratchDirs, scratchResolveFailed, cameraAnchorsInspected } = scratchContext;
    const assertAdmissionFences = () => {
      for (const fence of admissionFences) {
        fence.assertPlacement?.();
        if (Number.isInteger(fence?.fd)) {
          const markers = fence._fenceKind === 'schedule'
            ? ['.backup-schedule.restore-fenced', '.backup-schedule-journal.json.tmp']
            : (fence._fenceKind === 'restore' ? ['restore.lock'] : []);
          for (const leaf of markers) {
            try {
              fs.lstatSync(`/proc/self/fd/${fence.fd}/${leaf}`);
              throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
            } catch (err) {
              if (err?.code === 'ENOENT') continue;
              if (err?.code?.startsWith('BACKUP_RETENTION_')) throw err;
              throw retentionError('BACKUP_RETENTION_ACTIVE_CONTENTION', 409);
            }
          }
        }
      }
      if (hasApp && typeof archiveTargets.verifyConfigUnchanged === 'function' && !archiveTargets.verifyConfigUnchanged()) {
        throw retentionError('BACKUP_RETENTION_PREVIEW_STALE', 409);
      }
    };
    const recheckContention = async () => {
      const checked = await checkContentionAndAnchors({
        categories, restoreStagingDir, resolvedScratchDirs, scratchResolveFailed,
        requireExistingContentionRoots, destinationJournal, inspectScheduleStatus,
        inspectRestoreAsync, inspectJournals, fs, path, uid, spawn, spawnSync,
        budgetOpts: { deadlineMs: nowFn() + maxDurationMs, nowFn, signal, ...yieldOpts }
      });
      assertAdmissionFences();
      return checked;
    };
    const { journalAnchors } = await recheckContention();
    const { scopes, lockedByScopeId, internalPointsByScope, pinsByScopeId, requiredLatestByScopeId } = await inspectLockedScopes({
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
    const applyId = crypto.randomUUID();
    runLock = await acquireAuditRunLock(auditStore, applyId);
    const scheduleFence = admissionFences.find(f => f?._fenceKind === 'schedule') || null;
    const preflight = await preflightAllSurvivorsAndRecheck({
      freshPreview, lockedByScopeId, internalPointsByScope, pinsByScopeId, requiredLatestByScopeId,
      archiveTargets, cameraScope, cameraTarget, applyRequest, restoreStagingDir,
      resolvedScratchDirs, cameraAnchorsInspected, recheckContention, scrubArchiveFn,
      openCameraSessionFn, recheckAuthority, authorityEnabled, installationTimezone,
      applyId, auditDir: auditStore.auditDir || null, runLockFd: runLock?.fd ?? null,
      scheduleStateDir, scheduleFenceFd: scheduleFence?.fd ?? null,
      uid, fs, path, crypto, spawn, signal, scrubMaxDurationMs, cameraSessionMaxDurationMs, maxDurationMs, nowFn, yieldOpts
    });
    cameraSession = preflight.cameraSession;

    const startedAt = new Date(nowFn()).toISOString();
    const scopeStates = freshPreview.scopes.map(s => initScopeState(s, preflight.survivingByScope.get(s.scope_id) || 0));
    const stateByScopeId = new Map(scopeStates.map(s => [s.scope_id, s]));
    const buildProgressRecord = () => ({
      apply_id: applyId, status: 'in_progress', error_code: null, started_at: startedAt, completed_at: null,
      preview_digest: freshPreview.preview_digest, actor_id: actorId, interface_kind: interfaceKind,
      policy: freshPreview.policy, totals: computeTotals(scopeStates), scopes: scopeStates
    });
    await auditStore.recordIntent(buildProgressRecord(), {
      beforeWrite: () => {
        if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
        recheckAuthority?.();
      }
    });
    const persistProgress = async () => {
      if (typeof auditStore.recordProgress === 'function') {
        await auditStore.recordProgress(applyId, buildProgressRecord());
      }
    };

    const assertFencesAndSurvivorsAsync = async opts => {
      assertAdmissionFences();
      await preflight.assertAllSurvivorsIntactAsync(opts);
    };
    const totalCandidates = freshPreview.totals.candidate_points;
    const yieldFn = yieldOpts.yieldFn || (() => new Promise(resolve => setImmediate(resolve)));
    const { stoppedError, anyDeleted } = await runLockedApplyMutations({
      freshPreview, stateByScopeId, lockedByScopeId, internalPointsByScope, pinsByScopeId,
      archiveTargets, cameraScope, cameraSession, assertFencesAndSurvivorsAsync,
      assertAllSurvivorsIntactSync: preflight.assertAllSurvivorsIntactSync, assertAdmissionFences,
      uid, fs, crypto, spawn, spawnSync, applyId, unlinkArchiveFn, recheckAuthority, recheckContention, persistProgress, signal, yieldFn
    });
    const finalResult = await persistAndBuildResult({
      auditStore, applyId, startedAt, completedAt: new Date(nowFn()).toISOString(), freshPreview,
      actorId, interfaceKind, scopeStates, stoppedError, anyDeleted, totalCandidates
    });
    outcomeRecorded = true;
    return finalResult;
  } catch (error) {
    if (error?.auditPersisted === true || error?.partialApply?.audit_persisted === true) outcomeRecorded = true;
    if (error?.code === 'BACKUP_RETENTION_ABORTED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    throw error;
  } finally {
    await releaseApplyResources({ cameraSession, locked, admissionFences, runLock, outcomeRecorded });
  }
}

module.exports = Object.freeze({ executeRetentionApply });
