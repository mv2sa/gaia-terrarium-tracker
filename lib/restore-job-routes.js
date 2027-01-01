'use strict';

const { registerBackupOperation } = require('./backup-operation');
const { restoreJobTtlMs, readRestoreJobRecord, removeSettledRegistryRestoreJobFiles } = require('./restore-jobs');
const { ProtectedRestorePreviewError, classifyRestoreManifest, buildProtectedRestorePreview } = require('./restore-protected-preview');
const { createProtectedRestoreApplyService } = require('./restore-protected-apply');
const { careSnapshots } = require('./resident-care-backup');
const {
  canonicalRegistryFromPreparedPlan,
  applyRegistryPlan,
  resumedRegistryConflictMatches,
  registryEntryMatches,
  serializeRestoreJob
} = require('./restore-job/registry-plan');
const { continuityPhase, createContinuityRecovery, safeFailure: continuityFailure } = require('./restore-job/continuity');
const { createContinuityRelease, continuityFence } = require('./restore-job/continuity-release');
const { acquireCapturedRestoreLock } = require('./restore-job/staging');
const {
  verifyRestoreJobUploadForApply,
  buildRestoreJobConflictCheck
} = require('./restore-job/conflict-check');
const {
  failApplyForJob,
  interruptedApplyFailure,
  mergeRestoreJobRegistryForApply,
  writeRestoreJobFilesForApply,
  performRestoreJobApply
} = require('./restore-job/apply-pipeline');
const { buildSelectiveRestorePlan } = require('./restore-job/selective');
const { reviewRestoreZones, zoneSnapshots } = require('./restore-job/zone-policy');
const { bindTargetReview, hasTargetReview, reviewMatches, reviewInterruptedLogs } = require('./restore-job/target-review');
const { isDeepStrictEqual } = require('util');
const { validateSelectiveManifest } = require('./backup-manifest-v2-validation');
const { isSensorAuthorityManifest, resolveOperationalRecoveryPort } = require('./restore-sensor-authority');
const { createRestoreJobOperations, classifyRestoreJobSource } = require('./restore-job-operation');
const { serializeRestoreJobForRoute, decorateAppliedResult, addKeyAccountingWarning, retryAccounting, replayResult } = require('./restore-job/serialization');
const { registryRestoreJobMatches } = require('./restore-job/registry-recovery');
const { abortTypedRestore } = require('./restore-job/typed-abort');
const { projectTypedGuidance } = require('./restore-job/status-guidance');
const { acquireRestoreStagingSharedFenceAsync } = require('./backup-retention-fences');

// See docs/backup-restore-semantics.md, BW-02. Preview and confirmed Apply share one
// immutable staged upload. A matching terminal request replays the result. Clean
// preflight failures release ownership; interrupted writes retain it across the
// startup sweep for explicit Resume or Abort. Cancellation removes staging only.

function recheckSelectiveWithSensorAuthority(kind, enabled) {
  if (!enabled || kind?.kind !== 'unsupported' || kind.manifest?.version !== 2 ||
      kind.manifest.archive_scope !== 'selective') return kind;
  const hasExcludedSensorAuthority = Array.isArray(kind.manifest.categories) &&
    kind.manifest.categories.some(item => item?.id === 'sensor_authority' && item.status === 'excluded');
  if (kind.manifest.sensor_authority === null && !hasExcludedSensorAuthority) return kind;
  const recheck = validateSelectiveManifest(kind.manifest, kind.entries?.map(e => e.name), null, {
    sensorAuthorityArchiveEnabled: true
  });
  return recheck.valid ? { kind: 'selective', entries: kind.entries, manifest: recheck.value } : kind;
}

function buildApplyContext(deps, sensorAuthorityOptions, helpers) {
  const { recoveryPort } = sensorAuthorityOptions;
  const {
    restoreLegacyPathRewritesFromRequest,
    notesDir,
    loadRegistry,
    buildRestorePreview,
    authorityRestoreEnabled,
    readBackupManifest,
    restoreApplyEngine,
    installationTimezone,
    logger,
    getRegistryTerrariums,
    cameraConfigurationValidation,
    restoreJobPaths,
    restoreStagingDir,
    mutateRegistryDurably,
    saveRegistry,
    isRestoreDiskFullError,
    nowFn,
    beforeMutation
  } = deps;
  const {
    releaseLockFor,
    restoreLockState,
    failJobCleanly,
    persistJobSafely,
    persistJob,
    hashFileAtPath,
    decorateAppliedResult
  } = helpers;
  return {
    restoreLegacyPathRewritesFromRequest,
    failApplyForJob: (j, err, resp) => {
      if (Object.prototype.hasOwnProperty.call(j, 'registryRestoreAuth')) {
        j.status = 'interrupted'; j.error = err;
        persistJobSafely(j, 'recording a typed restore failure');
        const recoveryInstruction = 'Abort this job before starting another restore, or resume it after resolving the reported failure.';
        return { ...resp, retainLock: true, body: { ...resp.body, job_id: j.id, recovery_required: true,
          error: [resp.body.error, recoveryInstruction].filter(Boolean).join(' '), recovery_instruction: recoveryInstruction } };
      }
      return failApplyForJob(j, err, resp, { releaseLockFor, restoreLockState, failJobCleanly, persistJobSafely });
    },
    verifyRestoreJobUploadForApply: (j) => verifyRestoreJobUploadForApply(j, { restoreJobPaths, restoreStagingDir, hashFileAtPath }),
    buildRestoreJobConflictCheck,
    mergeRestoreJobRegistryForApply,
    writeRestoreJobFilesForApply,
    releaseLockFor,
    failJobCleanly,
    persistJobSafely,
    persistJob,
    decorateAppliedResult,
    cameraConfigurationValidation,
    interruptedApplyFailure: (j, err) => interruptedApplyFailure(j, err, { isRestoreDiskFullError, persistJobSafely }),
    restoreApplyEngine,
    nowFn,
    conflictContext: {
      notesDir, loadRegistry, buildRestorePreview, authorityRestoreEnabled, readBackupManifest,
      restoreApplyEngine, installationTimezone, logger, getRegistryTerrariums,
      options: sensorAuthorityOptions, requireTargetReview: true
    },
    mergeContext: {
      readBackupManifest, restoreApplyEngine, logger, cameraConfigurationValidation, getRegistryTerrariums,
      options: sensorAuthorityOptions
    },
    recoveryPort,
    sensorAuthorityArchiveEnabled: deps.sensorAuthorityArchiveEnabled,
    limits: deps.limits,
    Database: deps.Database,
    fs: deps.fs,
    restoreJobPaths,
    restoreStagingDir,
    authorityRestoreEnabled,
    installationTimezone,
    notesDir,
    getRegistryTerrariums,
    mutateRegistryDurably,
    registryRestoreRecovery: deps.registryRestoreRecovery,
    confirmOrdinaryRegistryPublication: deps.confirmOrdinaryRegistryPublication,
    mutateRestoreRegistryDurably: deps.mutateRestoreRegistryDurably,
    resumeRestoreRegistryPublication: deps.resumeRestoreRegistryPublication,
    verifyCompletedRestoreRegistryPublication: deps.verifyCompletedRestoreRegistryPublication,
    saveRegistry,
    loadRegistry,
    logger,
    isRestoreDiskFullError,
    beforeMutation
  };
}

function registerRestoreJobCleanup(deps, { cleanupRestoreJobs, failedUploadCleanupPaths, release }) {
  const { setIntervalFn, env, logger, clearIntervalFn, runtimeLifecycle } = deps;
  const restoreJobCleanupTimer = setIntervalFn(() => {
    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) return;
    const failed = err => logger.error('[backup/restore/jobs] Restore job TTL cleanup failed:', err.message);
    try { cleanupRestoreJobs().catch(failed); } catch (err) { failed(err); }
  }, Math.min(restoreJobTtlMs(env), 5 * 60 * 1000));
  if (typeof restoreJobCleanupTimer.unref === 'function') restoreJobCleanupTimer.unref();
  runtimeLifecycle?.registerProducer('backup:restore-cleanup-timer', () => (clearIntervalFn || clearInterval)(restoreJobCleanupTimer));
  runtimeLifecycle?.registerResource('backup:restore-cleanup', async () => {
    try { await cleanupRestoreJobs(); } finally { release.shutdown(); }
    if (failedUploadCleanupPaths.size || release.incomplete()) throw new Error('Restore upload cleanup remains incomplete');
  });
  return restoreJobCleanupTimer;
}

function registerRestoreJobRoutes(router, deps) {
  const {
    fs,
    crypto,
    notesDir,
    restoreStagingDir,
    parseRestoreJobUpload,
    restoreApplyEngine,
    buildRestorePreview,
    loadRegistry,
    RestorePreviewError,
    getTerrariumPathsStrict,
    logger,
    env,
    nowFn,
    restoreJobs,
    restoreLockState,
    restoreJobPaths,
    restoreLockPath,
    writeRestoreJobRecord,
    restoreJobExpired,
    hashFileAtPath,
    acquireRestoreLock,
    readRestoreLock,
    releaseRestoreLock,
    removeRestoreJobFiles,
    isRestoreDiskFullError,
    RestoreLockedError,
    profileService,
    registryFile,
    generateBaselineMarkdown,
    persistBaseline,
    protectedRestoreApply,
    protectedRestoreFault,
    continuityService,
    backupKeys
  } = deps;

  const restoreApplyInFlight = new Set();
  const track = deps.restoreReload?.track ?? (handler => handler);
  const restoreOperationInFlight = new Set();
  const failedUploadCleanupPaths = new Set();
  const lockPath = restoreLockPath(restoreStagingDir);
  const recoveryPort = deps.sensorRecoveryPort || deps.recoveryPort || (deps.recoveryRoot ? {
    recoveryRoot: deps.recoveryRoot,
    protectedRoots: deps.recoveryProtectedRoots || deps.protectedRoots,
    Database: deps.Database
  } : null);
  const sensorAuthorityOptions = {
    sensorAuthorityArchiveEnabled: deps.sensorAuthorityArchiveEnabled,
    recoveryPort
  };
  const protectedApply = protectedRestoreApply || createProtectedRestoreApplyService({
    profileService, registryFile, notesDir, generateBaselineMarkdown, persistBaseline,
    persistJob: persist => {
      // Protected apply publishes applying only after its locked target preflight.
      if (persist.status === 'applying' || persist.status === 'aborting') deps.beforeMutation?.();
      writeRestoreJobRecord(restoreJobPaths(restoreStagingDir, persist.id).recordPath, persist);
    },
    acquireRestoreLock, releaseRestoreLock, readRestoreLock, lockPath, restoreLockState, now: nowFn,
    fault: protectedRestoreFault
  });

  function persistJob(job) {
    release.reviews.write(job, () => writeRestoreJobRecord(restoreJobPaths(restoreStagingDir, job.id).recordPath, job));
  }

  function persistJobSafely(job, action) {
    try {
      if (release.reviews.pending.has(job)) return new Error('Restore review requires verification.');
      // The outer archive reader can report an identity failure before
      // dispatching to the scoped handler. A stale reader cannot demote a peer.
      if (job.status === 'failed') {
        if (job.continuityRelease !== undefined) return new Error('Restore release is pending.');
        const scope = recovery.scope(job);
        if (scope === 'unknown' || (scope === 'continuity' && !recovery.unclaimed(job))) {
          return new Error('Keeper continuity recovery evidence changed.');
        }
      }
      if (job.status === 'failed' && pristine(job) && !hasTypedState(job)) release.reviews.write(job, () => release.persist(job));
      else persistJob(job);
      return null;
    } catch (err) {
      logger.error(`[backup/restore/jobs] Failed to persist restore job while ${action}:`, err.message);
      return err;
    }
  }

  function failJobCleanly(job, error) {
    if (restoreJobs.get(job.id) !== job || ['interrupted', 'applied', 'aborted'].includes(job.status) || job.continuityRelease !== undefined) return;
    if (!release.reviews.writable(job)) return;
    job.status = 'failed';
    job.error = error;
    persistJobSafely(job, 'recording a pre-write failure');
  }

  const proofError = () => Object.assign(new Error('Registry restore recovery evidence requires verification.'), {
    code: 'RESTORE_REGISTRY_PROOF_REQUIRED', status: 409
  });
  const hasTypedState = job => Object.prototype.hasOwnProperty.call(job, 'registryRestoreAuth') ||
    Object.prototype.hasOwnProperty.call(job, 'registryRestoreState') ||
    Object.prototype.hasOwnProperty.call(job, 'registryRestoreAbort');
  function typedRecovery() {
    const recovery = deps.registryRestoreRecovery;
    if (!recovery || ['probe', 'verifyTerminal', 'verifyAuthority', 'readReceipt', 'sealReceipt'].some(k => typeof recovery[k] !== 'function') ||
        typeof deps.mutateRestoreRegistryDurably !== 'function' || typeof deps.resumeRestoreRegistryPublication !== 'function' ||
        typeof deps.verifyCompletedRestoreRegistryPublication !== 'function') throw proofError();
    return recovery;
  }
  function verifiedTypedJob(job, mode) {
    const recovery = typedRecovery();
    const proof = recovery.probe();
    const lock = readRestoreLock(lockPath);
    if (!registryRestoreJobMatches(proof, job, mode) || proof.lockToken !== lock?.token ||
        lock.jobId !== job.id || lock.operationToken !== undefined) throw proofError();
    return { proof, lock };
  }
  function pristine(job) {
    return Array.isArray(job.filesWritten) && job.filesWritten.length === 0 &&
      !['registryPlan', 'registryChange', 'registryPublication', 'restoredEpochs', 'lifecycleCheckpoint',
        'dlaCheckpoint', 'dlaPublished', 'recoveryId', 'sensorAuthorityResult', 'registryRestoreState']
        .some(key => Object.prototype.hasOwnProperty.call(job, key));
  }
  function canReviewTargets(job) {
    return !['interrupted', 'applied', 'applying', 'aborting'].includes(job.status) &&
      !hasTypedState(job) && pristine(job);
  }

  const fence = deps.releaseFence ?? continuityFence(fs, restoreStagingDir);
  const release = createContinuityRelease({ fs, lockPath, restoreLockState, restoreJobs, fence });
  const { ordinary } = release.reviews;
  const acquireCaptured = acquireCapturedRestoreLock.bind(null, acquireRestoreLock);
  const reviewUnavailable = res => res.status(409).json({ error: 'Restore status requires verification.', code: 'RESTORE_JOB_ABORT_CONFLICT' });
  const recovery = createContinuityRecovery({
    continuityService, nowFn, jobs: restoreJobs, beforeMutation: deps.beforeMutation,
    current: job => restoreJobs.get(job.id) === job && pristine(job) && !hasTypedState(job),
    active: job => restoreLockState.activeJobId === job.id,
    read: job => readRestoreJobRecord(restoreJobPaths(restoreStagingDir, job.id).recordPath),
    readLock() {
      const lock = readRestoreLock(lockPath);
      if (lock ? typeof lock.jobId !== 'string' || !lock.jobId : fs.existsSync(lockPath)) throw proofError();
      return lock;
    },
    acquire(job, onCreate) {
      const lock = acquireCaptured(lockPath, job.id, undefined, onCreate);
      restoreLockState.activeJobId = job.id;
      return lock;
    },
    release
  });
  const archiveOperations = createRestoreJobOperations({ fs, restoreStagingDir, restoreJobPaths, failJobCleanly, guard: release.reviews.guard,
    hashFileAtPath, active: restoreOperationInFlight, logger, persistJobSafely, manifestOptions: sensorAuthorityOptions, restoreJobs, backupKeys });

  function continuityDiscardable(job) {
    return ['upload', 'review'].includes(continuityPhase(job)) && recovery.unclaimed(job);
  }

  function operationBusy(job) {
    return restoreOperationInFlight.has(job.id) || restoreApplyInFlight.has(job.id) || archiveOperations.hasPending(job.id);
  }

  function finishContinuity(job, mode) {
    if (mode !== 'additive' || operationBusy(job) || fence.running()) return false;
    restoreOperationInFlight.add(job.id);
    try {
      if (job.status !== 'applied') {
        const publication = recovery.projection(job);
        if (publication?.status !== 'applied') return true;
        // A stale review may predate the lock. Keep the hold until final sync.
        if (recovery.completionPending(job, publication)) restoreLockState.activeJobId ??= job.id;
        Object.assign(job, publication);
      }
      return recovery.terminal(job);
    } catch { return false; }
    finally { restoreOperationInFlight.delete(job.id); }
  }

  function refuseContinuityAbort(res) {
    return res.status(409).json({ error: 'Keeper continuity restore cannot be cancelled. Check its current status.',
      code: 'KEEPER_CONTINUITY_ABORT_FORBIDDEN' });
  }

  // A re-preview can be the first response seen after an interrupted or lost
  // Apply reply. Give it the same ordinary recovery evidence as a status read.
  function reviewedJobStatus(job, previewing = false) {
    const serialized = serializeRestoreJobForRoute(job, fence.lookup(job.id)?.terminal);
    if (job.status === 'applied' && ordinary.owns(job)) serialized.completion_pending = true;
    if (job.continuityPlan) {
      if (job.mode === null && serialized.mode === 'additive' && !recovery.matches(job)) serialized.mode = null;
      if (recovery.completionPending(job)) serialized.completion_pending = true;
      serialized.continuity_abort_allowed = (previewing || !restoreOperationInFlight.has(job.id)) &&
        !restoreApplyInFlight.has(job.id) && !archiveOperations.hasPending(job.id) && continuityDiscardable(job);
    }
    // The durable job can still say previewed during hashing, decryption or
    // validation. A zero checkpoint count is not a terminal no-write result.
    if (restoreApplyInFlight.has(job.id)) return { ...serialized, status: 'applying' };
    if (job.protectedPlan || job.continuityPlan) return serialized;
    if ((job.status === 'failed' || (job.status === 'aborted' && release.reviews.unused.has(job) && !hasTypedState(job))) &&
        pristine(job) && release.reviews.ordinary.confirmed(job) && fence.running() !== job.id &&
        !restoreOperationInFlight.has(job.id) && !archiveOperations.hasPending(job.id)) {
      serialized.live_writes_performed = false;
    }
    if (job.status === 'interrupted' && hasTypedState(job)) {
      let proof, blocked = true;
      try {
        proof = verifiedTypedJob(job, job.mode).proof;
        const upload = restoreJobPaths(restoreStagingDir, job.id).uploadPath;
        const stat = fs.lstatSync(upload);
        fs.accessSync(upload, fs.constants.R_OK);
        blocked = !stat.isFile() || !hasTargetReview(job) ||
          (!previewing && restoreOperationInFlight.has(job.id)) || archiveOperations.hasPending(job.id);
      } catch (_) { blocked = true; }
      Object.assign(serialized, projectTypedGuidance(job, proof, pristine, blocked));
    } else if (job.status === 'interrupted' && (job.reapprovalRequired || job.recoveryAbortRequired || !hasTargetReview(job))) {
      serialized.cancel_required = true;
    }
    if (job.status === 'applied' && job.result?.restore_audit) serialized.restore_audit = job.result.restore_audit;
    return serialized;
  }

  async function captureReview(job, preview, manifest, registry) {
    if (!canReviewTargets(job)) return;
    const zones = zoneSnapshots(preview, registry);
    const targets = await restoreApplyEngine.reviewRestoreTargets(notesDir, preview, manifest);
    // Re-review refreshes ordinary conflicts but cannot mint a replacement
    // authorization for locked care, baseline or selective day-log writes.
    const snapshots = { careFileSnapshots: careSnapshots(preview.files), baselineJsonSnapshots: {} };
    if (manifest.version === 2) snapshots.observationBaselines = {};
    for (const file of preview.files) {
      if (file.baseline_json_snapshot !== undefined) snapshots.baselineJsonSnapshots[file.path] = file.baseline_json_snapshot;
      if (manifest.version === 2 && file.observation_baseline !== undefined) {
        snapshots.observationBaselines[file.path] = file.observation_baseline;
      }
    }
    for (const [key, value] of Object.entries(snapshots)) {
      job[key] ??= value;
      if (!isDeepStrictEqual(job[key], value)) preview.authorization_changed = true;
    }
    job.zoneSnapshots = zones;
    job.targetSnapshots = targets;
    bindTargetReview(job, manifest.version === 2);
  }
  function proofResponse(res, job) {
    return res.status(409).json({ error: 'Registry restore recovery evidence requires verification.',
      code: 'RESTORE_REGISTRY_PROOF_REQUIRED', job_id: job.id });
  }

  function releaseLockFor(id, abort, ordinaryLock) {
    const job = restoreJobs.get(id);
    // A failed initialization can also reach the outer pre-write handler.
    // Only a subsequent explicit request may resume a pending release.
    if (fence.running() === id && fence.lookup(id)?.release === 'clean') return;
    if (job && hasTypedState(job)) {
      const { lock } = verifiedTypedJob(job, job.registryRestoreAuth?.mode);
      if (!typedRecovery().verifyTerminal(job, lock)) throw proofError();
      releaseRestoreLock(lockPath, id, lock.token);
    } else if (!job || !release.reviews.unlock(job, abort)) {
      if (!job || (!ordinaryLock && !release.reviews.writable(job))) throw proofError();
      const releaseOwned = token => releaseRestoreLock(lockPath, id, token);
      if (release.reviews.plain(job)) ordinary.release(job, releaseOwned, abort);
      else releaseOwned(job.protectedLockToken);
    }
    /* istanbul ignore else -- every caller releases a job already retrieved from restoreJobs; the guard is defensive for future cleanup callers. */
    if (job) { delete job.protectedLockToken; delete job.protectedOperationToken; }
    if (restoreLockState.activeJobId === id) restoreLockState.activeJobId = null;
  }

  function cleanupFailedUpload(filePath) {
    try {
      fs.unlinkSync(filePath);
      failedUploadCleanupPaths.delete(filePath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        failedUploadCleanupPaths.delete(filePath);
        return;
      }
      failedUploadCleanupPaths.add(filePath);
      logger.error('[backup/restore/jobs] Failed to clean up a staged restore upload:', err.message);
    }
  }

  const cleanupRestoreJobs = track(function cleanup(now = nowFn()) {
    const attempts = archiveOperations.reconcile();
    release.retry();
    for (const filePath of failedUploadCleanupPaths) cleanupFailedUpload(filePath);
    const ttlMs = restoreJobTtlMs(env);
    const lock = readRestoreLock(lockPath);
    for (const [id, job] of restoreJobs.entries()) {
      if (['applying', 'interrupted', 'aborting'].includes(job.status) || restoreApplyInFlight.has(id) || restoreOperationInFlight.has(id)) continue;
      if (archiveOperations.hasPending(id)) continue;
      if (lock?.jobId === id || fence.running() === id || fence.lookup(id)?.selective) continue;
      if (!restoreJobExpired(job, now, ttlMs)) continue;
      if (job.completionPersistPending || job.encryptedCleanupPending || job.externalAtomicHold || !release.reviews.adopt(job)) continue;
      if (!release.reviews.ordinary.exact(job)) continue;
      // Neither a stale upload nor a stale review can expire a peer publication.
      if (job.continuityRelease !== undefined ||
          (['upload', 'review'].includes(continuityPhase(job)) && !recovery.expirable(job))) continue;
      if (job.continuityPlan && recovery.completionPending(job)) continue;
      if (hasTypedState(job)) {
        if (lock || restoreLockState.activeJobId) continue;
        let verified = false;
        try { verified = deps.registryRestoreRecovery?.verifySettledTerminal?.(job) === true; } catch (_) {}
        if (!verified) continue;
        removeSettledRegistryRestoreJobFiles(restoreStagingDir, id);
      } else removeRestoreJobFiles(restoreStagingDir, id);
      restoreJobs.delete(id);
    }
    return attempts;
  });

  const acquireRestoreFence = typeof deps.acquireRestoreFenceFn === 'function'
    ? deps.acquireRestoreFenceFn : acquireRestoreStagingSharedFenceAsync;

  async function parseRestoreJobUploadFenced(req, res, next) {
    let parserSettled = false;
    const isDisconnected = () => Boolean(
      res?.writableEnded || res?.writableFinished || res?.destroyed ||
      req?.aborted || (req?.destroyed && !req?.complete)
    );
    let responseClosed = isDisconnected();
    const releaseFence = () => { if (req._restoreStagingFence) { req._restoreStagingFence.close(); req._restoreStagingFence = null; } };
    const maybeReleaseFence = () => { if (parserSettled && responseClosed) releaseFence(); };
    const onResponseDone = () => { responseClosed = true; maybeReleaseFence(); };
    if (typeof res?.once === 'function') {
      res.once('finish', onResponseDone);
      res.once('close', onResponseDone);
    }
    if (typeof req?.once === 'function') req.once('aborted', onResponseDone);
    const detachListeners = () => {
      if (typeof res?.off === 'function') {
        res.off('finish', onResponseDone);
        res.off('close', onResponseDone);
      } else if (typeof res?.removeListener === 'function') {
        res.removeListener('finish', onResponseDone);
        res.removeListener('close', onResponseDone);
      }
      if (typeof req?.off === 'function') req.off('aborted', onResponseDone);
      else if (typeof req?.removeListener === 'function') req.removeListener('aborted', onResponseDone);
    };
    let fence;
    try { fence = await acquireRestoreFence({ restoreStagingDir, fs, spawn: deps.spawn, spawnSync: deps.spawnSync }); }
    catch (fenceErr) {
      detachListeners();
      if (fenceErr?.code === 'RESTORE_LOCKED') {
        res.status(409).json({ error: 'A backup retention apply is currently in progress.', code: 'RESTORE_LOCKED' });
        return;
      }
      res.status(503).json({ error: 'Restore staging lock is unavailable.', code: 'RESTORE_FENCE_UNAVAILABLE' });
      return;
    }
    if (responseClosed || isDisconnected()) {
      detachListeners();
      try { fence.close(); } catch (_) { /* best effort */ }
      return;
    }
    try { fence.assertPlacement?.(); }
    catch (_) {
      detachListeners();
      try { fence.close(); } catch (__) { /* best effort */ }
      res.status(503).json({ error: 'Restore staging lock is unavailable.', code: 'RESTORE_FENCE_UNAVAILABLE' });
      return;
    }
    req._restoreStagingFence = fence;
    let resolveCb;
    const cbDone = new Promise(resolve => { resolveCb = resolve; });
    try {
      const result = parseRestoreJobUpload(req, res, err => {
        if (err) {
          parserSettled = true;
          releaseFence();
        }
        const nextOut = err ? next(err) : next();
        resolveCb();
        return nextOut;
      });
      if (result && typeof result.then === 'function') {
        await result;
        parserSettled = true;
        maybeReleaseFence();
        return;
      }
      await cbDone;
      parserSettled = true;
      maybeReleaseFence();
    } catch (err) {
      parserSettled = true;
      releaseFence();
      throw err;
    }
  }

  registerBackupOperation(router, 'post', '/api/backup/restore/jobs', deps.runtimeLifecycle, track(parseRestoreJobUploadFenced), (req, res) => {
    try {
      if (!req.file || !req.file.path) {
        return res.status(400).json({ error: 'A backup archive file is required.', code: 'RESTORE_JOB_UPLOAD_MISSING' });
      }
      const id = crypto.randomUUID();
      const { uploadPath, recordPath } = restoreJobPaths(restoreStagingDir, id);
      try {
        fs.renameSync(req.file.path, uploadPath);
      } catch (err) {
        cleanupFailedUpload(req.file.path);
        logger.error('[backup/restore/jobs] Failed to finalize staged restore upload:', err.message);
        return res.status(500).json({ error: 'Failed to finalize staged restore upload.', code: 'RESTORE_JOB_UPLOAD_FAILED' });
      }
      const job = {
        id,
        createdAt: nowFn(),
        status: 'uploaded',
        sha256: req.file.sha256,
        size: req.file.size,
        previewedAt: null,
        appliedAt: null,
        mode: null,
        error: null,
        filesWritten: [],
        result: null
      };
      try {
        writeRestoreJobRecord(recordPath, job);
      } catch (err) {
        cleanupFailedUpload(uploadPath);
        logger.error('[backup/restore/jobs] Failed to write restore job record:', err.message);
        return res.status(500).json({ error: 'Failed to persist restore job record.', code: 'RESTORE_JOB_UPLOAD_FAILED' });
      }
      restoreJobs.set(id, job);
      release.reviews.remember(job, true);
      return res.status(201).json(serializeRestoreJobForRoute(job));
    } finally {
      if (req._restoreStagingFence) { req._restoreStagingFence.close(); req._restoreStagingFence = null; }
    }
  });

  registerBackupOperation(router, 'post', '/api/backup/restore/jobs/:id/preview', deps.runtimeLifecycle, track(async (req, res) => {
    const job = restoreJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' });
    if (job.status === 'aborted' || job.registryRestoreAbort || (hasTypedState(job) && job.status === 'aborting')) {
      return res.status(410).json({ error: 'Restore job was aborted.', code: 'RESTORE_JOB_ABORTED' });
    }
    if (restoreApplyInFlight.has(job.id)) return res.status(409).json({ error: 'This restore job is already being applied.', code: 'RESTORE_JOB_APPLY_IN_PROGRESS' });
    if (fence.running() === job.id) return reviewUnavailable(res);
    try {
      if (release.reviews.cancelOnly(job)) return res.json(reviewedJobStatus(job, true));
    } catch { return reviewUnavailable(res); }
    if (!release.reviews.adopt(job, true)) return reviewUnavailable(res);
    const admitted = release.reviews.ticket(job, restoreJobs);
    return archiveOperations.run(req, res, job, false, async (source, res, { binding }) => {
    const { uploadPath } = restoreJobPaths(restoreStagingDir, job.id);
    let protectedArchive = job.protectedArchiveDetected;
    try {
      const onDiskHash = await hashFileAtPath(uploadPath);
      if (onDiskHash !== job.sha256) {
        failJobCleanly(job, { code: 'RESTORE_JOB_HASH_MISMATCH', message: 'Staged restore upload no longer matches its recorded hash.' });
        return res.status(409).json({ error: 'Staged restore upload no longer matches its recorded hash.', code: 'RESTORE_JOB_HASH_MISMATCH' });
      }
      if (job.protectedPlan && job.protectedPublicPreview) {
        return res.json({ ...serializeRestoreJobForRoute(job), preview: job.protectedPublicPreview });
      }
      if (job.selectivePlan && job.selectivePublicPreview && ['interrupted', 'applied'].includes(job.status)) {
        if (fence.running() === job.id || !release.reviews.current(job)) return reviewUnavailable(res);
        return res.json({ ...reviewedJobStatus(job, true), preview: job.selectivePublicPreview, review_id: job.reviewId });
      }
      const kind = recheckSelectiveWithSensorAuthority(
        await classifyRestoreJobSource(source, classifyRestoreManifest),
        deps.sensorAuthorityArchiveEnabled
      );
      if (kind.kind === 'keeper_continuity') {
        try {
          const preview = await recovery.preview(job, uploadPath);
          return res.json({ ...reviewedJobStatus(job, true), preview });
        } catch (err) {
          if (err.code === 'RESTORE_JOB_ABORT_CONFLICT') return res.status(409).json({ error: err.message, code: err.code });
          const code = err.code === 'KEEPER_CONTINUITY_SERVICE_UNAVAILABLE' ? err.code : 'RESTORE_PREVIEW_FAILED';
          return res.status(500).json({ error: 'Failed to preview restore archive.', code });
        }
      }
      protectedArchive = kind.kind === 'protected';
      /* istanbul ignore next -- classification rejects unsupported manifests before protected preview. */
      if (kind.kind === 'unsupported') throw new ProtectedRestorePreviewError('Backup manifest is unsupported.', kind.code || 'UNSUPPORTED_MANIFEST', 409);
      if (kind.kind === 'selective') {
        if (!admitted()) return reviewUnavailable(res);
        const registry = loadRegistry({ raw: true, strict: true });
        const selectiveResult = await buildSelectiveRestorePlan({
          source,
          entries: kind.entries,
          manifest: kind.manifest,
          notesDir,
          existingRegistry: registry,
          options: { ...sensorAuthorityOptions, authorityRestoreEnabled: deps.authorityRestoreEnabled }
        });
        const preview = selectiveResult.publicPreview;
        const candidate = { ...job, ...(binding ? { encryption: binding } : {}) };
        await captureReview(candidate, preview, kind.manifest, registry);
        if (!['applied', 'interrupted'].includes(candidate.status)) candidate.status = 'previewed';
        Object.assign(candidate, { selectivePublicPreview: preview, selectivePlan: selectiveResult.selectivePlan,
          previewedAt: nowFn(), error: null });
        let installed;
        try { installed = release.reviews.install(job, candidate, admitted); }
        catch { return res.status(500).json({ error: 'Failed to preview restore archive.', code: 'RESTORE_PREVIEW_FAILED' }); }
        if (installed === null) return reviewUnavailable(res);
        if (!installed) throw new Error('Failed to preview restore archive.');
        return res.json({ ...reviewedJobStatus(job), preview, review_id: job.reviewId });
      }
      const protectedResult = kind.kind === 'protected'
        ? await buildProtectedRestorePreview({ archive: uploadPath, archiveSha256: job.sha256, notesDir,
          registry: loadRegistry({ raw: true, strict: true }), registryRawBytes: fs.readFileSync(registryFile),
          profileService, getTerrariumPathsStrict, generateBaselineMarkdown })
        : await buildRestorePreview({ buffer: source, notesDir, existingRegistry: loadRegistry(), options: sensorAuthorityOptions });
      const preview = kind.kind === 'protected' ? protectedResult.publicPreview : protectedResult;
      if (kind.kind === 'v1' && canReviewTargets(job)) {
        const incoming = await restoreApplyEngine.restoreRegistryFromArchive(source, kind.manifest, { logger });
        const registry = loadRegistry({ raw: true, strict: true });
        reviewRestoreZones(preview, incoming.terrariums, registry);
        await captureReview(job, preview, kind.manifest, registry);
        release.reviews.ordinary.start(job);
      } else if (kind.kind === 'v1' && job.status === 'interrupted') {
        await reviewInterruptedLogs({ job, preview, source, manifest: kind.manifest, notesDir,
          engine: restoreApplyEngine, rewrites: deps.restoreLegacyPathRewritesFromRequest(req) || [] });
      }
      if (job.status !== 'applied' && job.status !== 'interrupted') job.status = 'previewed';
      job.previewedAt = nowFn();
      if (kind.kind === 'protected') {
        job.protectedPreview = { archive_scope: preview.archive_scope };
        job.protectedPublicPreview = preview;
        job.protectedPlan = protectedResult.plan;
        try {
          protectedApply.stagePreview({ job, stagingDir: restoreStagingDir, artifacts: protectedResult.artifacts });
        } catch (error) {
          /* istanbul ignore next -- stagePreview failures are covered at its service boundary; these two assignments only discard the just-created in-memory aliases before rethrow. */
          delete job.protectedPlan; delete job.protectedPreview;
          /* istanbul ignore next -- the same stagePreview error is rethrown unchanged to the typed outer handler. */
          throw error;
        }
      }
      if (kind.kind === 'v1') job.protectedArchiveDetected = false;
      job.error = null;
      persistJob(job);
      res.json({ ...reviewedJobStatus(job), preview, review_id: job.reviewId });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        failJobCleanly(job, { code: 'RESTORE_JOB_UPLOAD_MISSING', message: 'Staged restore upload is missing.' });
        return res.status(410).json({ error: 'Staged restore upload is missing.', code: 'RESTORE_JOB_UPLOAD_MISSING' });
      }
      if (err instanceof RestorePreviewError || err.name === 'ArchiveValidationError' || err.name === 'ProtectedRestorePreviewError') {
        const safe = protectedArchive ? 'Protected restore preview could not be completed.'
          : binding ? 'Failed to preview restore archive.' : err.message;
        failJobCleanly(job, { code: err.code || 'RESTORE_PREVIEW_FAILED',
          message: protectedArchive ? 'Protected restore requires review or recovery.' : safe });
        return res.status(err.status || 400).json({ error: safe, code: err.code || 'RESTORE_PREVIEW_FAILED' });
      }
      if (err?.code === 'KEEPER_CONTINUITY_SERVICE_UNAVAILABLE') {
        failJobCleanly(job, { code: err.code, message: err.message });
        return res.status(err.status || 500).json({ error: err.message, code: err.code });
      }
      const message = binding ? 'Failed to preview restore archive.' : err.message;
      logger.error('[backup/restore/jobs] Failed to preview restore job:', message);
      failJobCleanly(job, { code: 'RESTORE_PREVIEW_FAILED', message: protectedArchive
        ? 'Protected restore requires review or recovery.' : message });
      res.status(500).json({ error: 'Failed to preview restore archive.', code: 'RESTORE_PREVIEW_FAILED' });
    }
    });
  }));

  const applyContext = buildApplyContext(deps, sensorAuthorityOptions, {
    releaseLockFor, restoreLockState, failJobCleanly, persistJobSafely, persistJob, hashFileAtPath, decorateAppliedResult
  });

  registerBackupOperation(router, 'post', '/api/backup/restore/jobs/:id/apply', deps.runtimeLifecycle, track(async (req, res) => {
    const job = restoreJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' });
    if (job.registryRestoreAbort || (hasTypedState(job) && job.status === 'aborting')) {
      return res.status(409).json({ error: 'Restore job abort requires completion.', code: 'RESTORE_JOB_ABORT_CONFLICT' });
    }

    if (req.body && Object.hasOwn(req.body, 'completion_only') && typeof req.body.completion_only !== 'boolean') {
      return res.status(400).json({ error: 'Invalid completion_only flag.', code: 'UNSUPPORTED_RESTORE_MODE' });
    }
    const mode = req.body?.mode || 'additive';
    if (job.protectedPlan && mode !== 'additive') {
      return res.status(400).json({ error: 'Protected restore requires additive mode.', code: 'UNSUPPORTED_RESTORE_MODE' });
    }
    if (!job.protectedPlan && !['additive', 'overwrite'].includes(mode)) {
      return res.status(400).json({ error: 'Restore mode must be additive or overwrite.', code: 'UNSUPPORTED_RESTORE_MODE' });
    }
    // The explicit confirmation: the caller must echo back the exact immutable hash it saw from
    // upload/preview. This never re-derives trust from a new upload -- it only confirms the
    // caller intends to apply the SAME staged bytes apply is about to re-verify on disk below.
    if (req.body?.sha256 !== job.sha256) {
      return res.status(409).json({
        error: 'Restore job apply must confirm the exact staged archive hash returned by upload/preview.',
        code: 'RESTORE_JOB_HASH_MISMATCH'
      });
    }
    if (restoreApplyInFlight.has(job.id)) return res.status(409).json({ error: 'This restore job is already being applied.', code: 'RESTORE_JOB_APPLY_IN_PROGRESS' });
    const running = fence.running();
    if (running) return res.status(409).json({ error: 'A restore apply is already in progress.', code: 'RESTORE_LOCKED', held_by: running });
    if (job.mode && job.mode !== mode) {
      return res.status(409).json({
        error: `Restore job was already applying under mode "${job.mode}".`,
        code: 'RESTORE_JOB_MODE_MISMATCH'
      });
    }
    try {
      if (job.status === 'applied' && ordinary.owns(job)) {
        if (operationBusy(job)) return reviewUnavailable(res);
        releaseLockFor(job.id, undefined, true);
        return res.json(replayResult(job, retryAccounting(job, persistJobSafely)));
      }
      if (release.reviews.held(job, mode)) return res.json(replayResult(job, retryAccounting(job, persistJobSafely)));
      if (release.reviews.cancelOnly(job) && !job.reapprovalRequired) {
        return res.status(409).json({ code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED', cancel_required: true,
          recovery_required: true, job_id: job.id, error: 'Cancel this interrupted restore before reviewing a new upload.' });
      }
      if (ordinary.diagnostic(job)) {
        const failure = await ordinary.validateDiagnostic(job, mode, req, applyContext, restoreJobs);
        return failure ? res.status(failure.status).json(failure.body) : reviewUnavailable(res);
      }
      if (fence.lookup(job.id)?.terminal && (operationBusy(job) ||
          (job.status !== 'applied' && job.reviewId && req.body?.completion_only !== true && !reviewMatches(job, req)))) return reviewUnavailable(res);
      const finished = release.reviews.finish(job, mode, persistJobSafely, releaseLockFor);
      if (finished) return res.json(addKeyAccountingWarning(job, { ...job.result, idempotent_replay: true, ...finished }));
    } catch { return reviewUnavailable(res); }
    const locked = (target, id) => target.status(409).json({
      error: `A restore apply is already in progress or was interrupted (job ${id}).`,
      code: 'RESTORE_LOCKED', held_by: id
    });
    // An unregistered preview can report contention, but current() below
    // must still prove its predecessor before any mutation or acquisition.
    if (!ordinary.unregistered(job) && !release.reviews.adopt(job, false, true)) {
      const held = restoreLockState.activeJobId;
      return held && held !== job.id ? locked(res, held) : reviewUnavailable(res);
    }
    const checkCompletion = job.status === 'applied' ? job.continuityPlan : req.body?.completion_only === true && mode === 'additive';
    if (checkCompletion && !finishContinuity(job, mode)) {
      return res.status(409).json({ error: 'Check the current keeper continuity restore status.', code: 'RESTORE_JOB_ABORT_CONFLICT' });
    }
    if (job.status === 'applied') {
      if (hasTypedState(job) && !job.completionPersistPending && readRestoreLock(lockPath)?.jobId === job.id) {
        try { releaseLockFor(job.id); } catch (_) { return proofResponse(res, job); }
      }
      const keyWarningPersistenceFailed = retryAccounting(job, persistJobSafely);
      if (job.completionPersistPending) {
        const error = persistJobSafely(job, 'recording completed apply');
        if (error) return res.json(addKeyAccountingWarning(job, {
          ...job.result, idempotent_replay: true, persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' }
        }));
        delete job.completionPersistPending;
        try { releaseLockFor(job.id); } catch (_) { return proofResponse(res, job); }
      }
      return res.json(replayResult(job, keyWarningPersistenceFailed));
    }
    if (job.status === 'aborted') {
      return res.status(410).json({ error: 'Restore job was aborted.', code: 'RESTORE_JOB_ABORTED' });
    }
    if (req.body?.completion_only === true) {
      return res.status(409).json({
        error: 'Restore job is not awaiting completion only. Refresh status and review before resuming.',
        code: 'RESTORE_JOB_NOT_APPLIED'
      });
    }
    if (job.recoveryAbortRequired) {
      return res.status(409).json({
        error: 'Restore job staging is incomplete. Abort this job before starting another restore.',
        code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED'
      });
    }
    if (job.reapprovalRequired) {
      // A concurrent observation append was detected mid-apply. Ordinary resume is forbidden here (it
      // would recompute a baseline that absorbs the append); the operator must abort and re-preview.
      return res.status(409).json({
        error: 'Restore stopped because an observation log changed since it was previewed. Abort this job and re-preview before applying again.',
        code: 'RESTORE_CONFLICT',
        job_id: job.id
      });
    }
    if (!job.previewedAt && job.status !== 'interrupted') {
      return res.status(409).json({ error: 'Restore job must be previewed before it can be applied.', code: 'RESTORE_JOB_PREVIEW_REQUIRED' });
    }
    // An interrupted plan cannot acquire new target evidence, but Resume must still confirm
    // its frozen review. An older tab may hold the same archive hash and a superseded review.
    if (job.reviewId && !reviewMatches(job, req)) {
      return res.status(409).json({ code: 'RESTORE_REVIEW_CHANGED', job_id: job.id, live_writes_performed: false,
        ...(job.status === 'interrupted' ? { recovery_required: true } : {}),
        error: 'This review no longer matches the staged restore. Preview the same archive again.' });
    }
    if (fence.lookup(job.id)?.release) {
      if (fence.lookup(job.id).release !== 'clean' || operationBusy(job)) return reviewUnavailable(res);
      try { releaseLockFor(job.id); } catch { return reviewUnavailable(res); }
    }
    const admitted = release.reviews.ticket(job, restoreJobs);
    fence.applying(job);
    restoreApplyInFlight.add(job.id);
    return archiveOperations.run(req, res, job, true, async (source, res, operation) => {
    let applyUploadHash;
    try { applyUploadHash = await hashFileAtPath(restoreJobPaths(restoreStagingDir, job.id).uploadPath); }
    catch (_) {
      failJobCleanly(job, { code: 'RESTORE_JOB_UPLOAD_MISSING', message: 'Staged restore upload is missing or unreadable.' });
      return res.status(410).json({ error: 'Staged restore upload is missing or unreadable.', code: 'RESTORE_JOB_UPLOAD_MISSING' });
    }
    if (applyUploadHash !== job.sha256) {
      failJobCleanly(job, { code: 'RESTORE_JOB_HASH_MISMATCH', message: 'Staged restore upload no longer matches its recorded hash.' });
      return res.status(409).json({ error: 'Staged restore upload no longer matches its recorded hash.', code: 'RESTORE_JOB_HASH_MISMATCH' });
    }
    const archiveKind = recheckSelectiveWithSensorAuthority(
      await classifyRestoreJobSource(source, classifyRestoreManifest),
      deps.sensorAuthorityArchiveEnabled
    );
    // A selective archive carrying sensor_authority is refused cleanly BEFORE the global apply
    // lock or any file write when no trusted operational recovery port was injected. This is the
    // route-level half of the same fail-closed precondition the DLA executor enforces, so an
    // operator sees a typed 400 instead of an interrupted job. (The DLA executor still re-validates
    // the port, confirmation and scope before it restores anything.)
    if (archiveKind.kind === 'selective' && isSensorAuthorityManifest(archiveKind.manifest) &&
        !resolveOperationalRecoveryPort(sensorAuthorityOptions)) {
      return res.status(400).json({
        error: 'Applying an archive containing sensor_authority is not supported; sensor authority recovery is offline and dormant.',
        code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED'
      });
    }
    const typedApply = archiveKind.kind === 'selective' && isSensorAuthorityManifest(archiveKind.manifest);
    if (hasTypedState(job) && !typedApply) return proofResponse(res, job);
    if (typedApply && !hasTargetReview(job, true)) return proofResponse(res, job);
    if (typedApply) {
      try {
        const recovery = typedRecovery();
        const proof = recovery.probe();
        const lock = readRestoreLock(lockPath);
        if (hasTypedState(job)) verifiedTypedJob(job, mode);
        else {
          recovery.assertEnrollmentReady();
          if (proof || !pristine(job) || recovery.readReceipt(job.id)) throw proofError();
          const diskJob = JSON.parse(fs.readFileSync(restoreJobPaths(restoreStagingDir, job.id).recordPath, 'utf8'));
          if (diskJob.status !== 'previewed' || !pristine(diskJob) || hasTypedState(diskJob) || diskJob.id !== job.id || diskJob.sha256 !== job.sha256 ||
              (diskJob.mode && diskJob.mode !== mode)) throw proofError();
          if (lock?.jobId === job.id) {
            if (lock.operationToken !== undefined ||
                !/^[a-f0-9]{48}$/.test(lock.token || '')) throw proofError();
          }
        }
      } catch (_) { return proofResponse(res, job); }
    }
    /* istanbul ignore next -- protected apply requires a durable preview and sidecar. */
    if (archiveKind.kind === 'protected' && (!job.protectedPlan || !job.protectedSidecar)) {
      return res.status(409).json({ error: 'Protected restore must be previewed again before apply.', code: 'PROTECTED_RESTORE_PLAN_REQUIRED' });
    }
    /* istanbul ignore next -- unsupported archives are rejected during preview classification. */
    if (archiveKind.kind === 'unsupported') {
      return res.status(409).json({ error: 'Backup manifest is unsupported.', code: archiveKind.code || 'UNSUPPORTED_MANIFEST' });
    }
    if (job.protectedPlan) {
      let uploadHash;
      /* istanbul ignore next -- the same immutable staged upload was successfully hashed and classified immediately above; this catches only a bounded deletion race. */
      try { uploadHash = await hashFileAtPath(restoreJobPaths(restoreStagingDir, job.id).uploadPath); }
      catch (_) { return res.status(410).json({ error: 'Staged restore upload is missing or unreadable.', code: 'RESTORE_JOB_UPLOAD_MISSING' }); }
      if (uploadHash !== job.sha256 || job.protectedPlan.archive_sha256 !== job.sha256) {
        return res.status(409).json({ error: 'Staged restore upload no longer matches its recorded hash.', code: 'RESTORE_JOB_HASH_MISMATCH' });
      }
      try { protectedApply.preflight({ job, stagingDir: restoreStagingDir }); }
      catch (error) { return res.status(error.status || 409).json({ error: 'Protected restore recovery state is invalid.', code: error.code || 'RESTORE_PROTECTED_SIDECAR_MISMATCH' }); }
    }
    if (archiveKind.kind === 'keeper_continuity') {
      if (mode !== 'additive') {
        return res.status(400).json({ error: 'Keeper continuity restore requires additive mode.', code: 'UNSUPPORTED_RESTORE_MODE' });
      }
    }
    const blocker = () => fence.running() || (restoreLockState.activeJobId !== job.id && restoreLockState.activeJobId) ||
      fence.blocker(archiveKind.kind === 'keeper_continuity' || fence.lookup(job.id)?.selective || ordinary.owns(job) ? job.id : null);
    const held = blocker();
    if (held) return locked(res, held);

    let stagingFence;
    try { stagingFence = await acquireRestoreFence({ restoreStagingDir, fs, spawn: deps.spawn, spawnSync: deps.spawnSync }); }
    catch (fenceErr) {
      if (fenceErr?.code === 'RESTORE_LOCKED') {
        return res.status(409).json({ error: 'A backup retention apply is currently in progress.', code: 'RESTORE_LOCKED' });
      }
      return res.status(503).json({ error: 'Restore staging lock is unavailable.', code: 'RESTORE_FENCE_UNAVAILABLE' });
    }
    try { stagingFence.assertPlacement?.(); }
    catch (_) {
      try { stagingFence.close(); } catch (__) { /* best effort */ }
      return res.status(503).json({ error: 'Restore staging lock is unavailable.', code: 'RESTORE_FENCE_UNAVAILABLE' });
    }
    const afterFence = blocker();
    if (afterFence) {
      try { stagingFence.close(); } catch (_) { /* best effort */ }
      return locked(res, afterFence);
    }
    const relinquish = fence.claim(job.id);
    try {
      if (!admitted() || !release.reviews.current(job) || !ordinary.ready(job)) return reviewUnavailable(res);
      if (archiveKind.kind === 'keeper_continuity') {
        try {
          return res.json(await recovery.apply(job, restoreJobPaths(restoreStagingDir, job.id).uploadPath));
        } catch (err) {
          if (err instanceof RestoreLockedError) {
            return res.status(409).json({ error: err.message, code: 'RESTORE_LOCKED', held_by: err.heldBy });
          }
          const code = err.code || (job.status === 'interrupted' ? 'KEEPER_CONTINUITY_APPLY_INTERRUPTED' : undefined);
          return res.status(err.status || 500).json({ error: continuityFailure(err), code, job_id: job.id });
        }
      }
      if (job.protectedPlan) {
        if (!job.protectedOperationToken) {
          job.protectedOperationToken = typeof crypto.randomBytes === 'function'
            ? crypto.randomBytes(24).toString('hex') : crypto.randomUUID().replaceAll('-', '');
          persistJob(job);
        }
      }
      let acquiredLock;
      const selectiveLock = archiveKind.kind === 'selective' && !typedApply && !job.protectedPlan;
      try {
        if (selectiveLock) acquiredLock = release.reviews.acquire(job, acquireCaptured);
        else if (archiveKind.kind === 'v1' && release.reviews.plain(job)) {
          acquiredLock = ordinary.acquire(job, capture => acquireCaptured(lockPath, job.id, undefined, capture));
        } else acquiredLock = acquireRestoreLock(lockPath, job.id, job.protectedOperationToken);
        if (!typedApply) release.reviews.bind(job, acquiredLock);
        if (job.protectedPlan) {
          job.protectedLockToken = acquiredLock.token;
          persistJob(job);
        }
        if (typedApply && !hasTypedState(job)) {
          if (acquiredLock.operationToken !== undefined || !/^[a-f0-9]{48}$/.test(acquiredLock.token || '')) throw proofError();
          job.mode = mode;
          job.registryRestoreAuth = { version: 1, lockToken: acquiredLock.token, mode };
          persistJob(job);
          verifiedTypedJob(job, mode);
          release.reviews.enrolled(job);
        }
      } catch (err) {
        if (err instanceof RestoreLockedError) {
          return res.status(409).json({ error: err.message, code: 'RESTORE_LOCKED', held_by: err.heldBy });
        }
        if (selectiveLock && fence.lookup(job.id)?.selective) {
          return res.status(500).json({ error: 'Failed to apply restore job.', code: 'RESTORE_APPLY_FAILED' });
        }
        throw err;
      }
      restoreLockState.activeJobId = job.id;
      if (!job.protectedPlan) {
        const assertRestoreLock = () => {
          const live = readRestoreLock(lockPath);
          if (live?.jobId !== job.id || live.token !== acquiredLock.token) throw new Error('Restore lock ownership changed.');
          if (!release.reviews.writable(job)) throw proofError();
        };
        const guarded = { ...applyContext, signal: operation.signal, assertRestoreLock };
        return await performRestoreJobApply(req, res, job, mode, operation.encrypted
          ? { ...guarded, archiveSource: source, preparedStore: operation.preparedStore,
            runAtomicWrite: operation.runAtomicWrite,
            conflictContext: { ...applyContext.conflictContext, preparedStore: operation.comparisonStore,
              runAtomicWrite: operation.runAtomicWrite } }
          : guarded);
      }
      try {
        const result = await protectedApply.apply({
          job, mode, stagingDir: restoreStagingDir, uploadPath: restoreJobPaths(restoreStagingDir, job.id).uploadPath
        });
        return res.json({ ...result, job_id: job.id });
      } catch (err) {
        if (!job.protectedCheckpoint) {
          try { releaseLockFor(job.id); } catch (_) {}
          failJobCleanly(job, { code: err.code || 'RESTORE_APPLY_FAILED', message: 'Protected restore failed before publication.' });
        }
        const code = err.code || 'RESTORE_APPLY_INTERRUPTED';
        return res.status(err.status || 500).json({ error: job.protectedCheckpoint
          ? 'Protected restore was interrupted and requires recovery.'
          : 'Protected restore could not be applied.', code, job_id: job.id });
      }
    } catch (err) {
      // Catch unexpected acquisition, pipeline and post-publication errors
      // before they escape the Express handler. Preserve outstanding claims.
      logger.error('[backup/restore/jobs] Unexpected failure while applying restore job:', err.message);
      if (hasTypedState(job) || err.code === 'RESTORE_REGISTRY_PROOF_REQUIRED') return proofResponse(res, job);
      // Publication is final even if the owner still owes a durable release.
      if (job.status === 'applied') {
        return res.status(200).json({ ...(job.result || { success: true, job_id: job.id, mode }),
          persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } });
      }
      if (job.status === 'applying' || job.status === 'interrupted') {
        const interrupted = interruptedApplyFailure(job, err, { isRestoreDiskFullError, persistJobSafely });
        return res.status(interrupted.status).json(interrupted.body);
      }
      try { releaseLockFor(job.id); } catch (_) {
        /* istanbul ignore next -- only a filesystem failure while removing this job's owner-token-verified lock can leave the in-memory mirror to clear. */
        if (restoreLockState.activeJobId === job.id) restoreLockState.activeJobId = null;
      }
      failJobCleanly(job, { code: 'RESTORE_APPLY_FAILED', message: err.message });
      return res.status(500).json({ error: 'Failed to apply restore job.', code: 'RESTORE_APPLY_FAILED' });
    } finally {
      relinquish();
      stagingFence.close();
    }
    }).finally(() => restoreApplyInFlight.delete(job.id));
  }));

  registerBackupOperation(router, 'post', '/api/backup/restore/jobs/:id/abort', deps.runtimeLifecycle, track(async (req, res) => {
    const job = restoreJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' });
    if (job.continuityCheckpoint !== undefined) return refuseContinuityAbort(res);
    if (job.protectedPlan && job.status === 'applied') {
      return res.status(409).json({ error: 'Applied protected restores are final and cannot be aborted.', code: 'RESTORE_JOB_ALREADY_APPLIED' });
    }
    // A Cancel issued against an earlier preview can arrive after publication.
    // Preserve the completion record, staged bytes and any lock still owed to Finish.
    if (!job.continuityPlan && !hasTypedState(job) && job.status === 'applied') {
      return res.status(409).json({ error: 'Applied restores cannot be aborted.', code: 'RESTORE_JOB_ALREADY_APPLIED' });
    }
    if (job.protectedPlan && job.status === 'aborted') return res.json({ id: job.id, success: true, status: 'aborted', idempotent_replay: true });
    if (restoreApplyInFlight.has(job.id) || restoreOperationInFlight.has(job.id)) {
      return res.status(409).json({ error: 'Cannot abort a restore job while an operation is active.', code: 'RESTORE_JOB_ABORT_CONFLICT' });
    }
    restoreOperationInFlight.add(job.id);
    try {
    if (fence.running() === job.id || !release.reviews.adopt(job) || !release.reviews.ordinary.exact(job)) return reviewUnavailable(res);
    recovery.claimReview(job);
    const scope = recovery.scope(job);
    const continuity = scope === 'continuity';
    if (scope === 'unknown' || (continuity && job.status !== 'aborted' && !continuityDiscardable(job))) return refuseContinuityAbort(res);
    if (!job.protectedPlan && !job.continuityPlan && !hasTypedState(job) &&
        isSensorAuthorityManifest(job.selectivePlan?.manifest)) {
      try {
        const recovery = typedRecovery();
        const proof = recovery.probe();
        if (proof || recovery.readReceipt(job.id) || !pristine(job) || readRestoreLock(lockPath)?.jobId === job.id) throw proofError();
      } catch (_) { return proofResponse(res, job); }
    }
    await archiveOperations.reconcile();
    if (job.status === 'applied' || fence.running() === job.id || !release.reviews.current(job) || !ordinary.exact(job)) return reviewUnavailable(res);
    if (archiveOperations.hasPending(job.id)) return res.status(409).json({ error: 'Restore operation cleanup still requires recovery.', code: 'RESTORE_DATASET_CLEANUP_FAILED' });
    const admitted = release.reviews.ticket(job, restoreJobs);
    const abortable = () => admitted() && job.status !== 'applied' && fence.running() !== job.id &&
      release.reviews.current(job) && ordinary.exact(job);
    if (hasTypedState(job)) {
      try {
        await abortTypedRestore(job, {
          recovery: typedRecovery(), engine: restoreApplyEngine, readLock: () => readRestoreLock(lockPath),
          persistJob, getRegistryTerrariums: deps.getRegistryTerrariums,
          releaseLock: lock => {
            releaseRestoreLock(lockPath, job.id, lock.token);
            if (restoreLockState.activeJobId === job.id) restoreLockState.activeJobId = null;
          }
        });
        return res.json({ id: job.id, status: 'aborted' });
      } catch (_) { return proofResponse(res, job); }
    }
    if (job.protectedPlan) {
      if (!job.protectedOperationToken) job.protectedOperationToken = typeof crypto.randomBytes === 'function'
        ? crypto.randomBytes(24).toString('hex') : crypto.randomUUID().replaceAll('-', '');
      persistJobSafely(job, 'claiming protected abort');
      try {
        if (job.protectedCheckpoint) protectedApply.preflight({ job, stagingDir: restoreStagingDir });
        const result = await protectedApply.abort({ job, stagingDir: restoreStagingDir });
        if (result.status === 'aborted' && !job.protectedCheckpoint) {
          try { removeRestoreJobFiles(restoreStagingDir, job.id); }
          catch (_error) { job.cleanupPending = true; persistJobSafely(job, 'recording protected abort cleanup'); }
        }
        return res.json({ id: job.id, ...result });
      } catch (error) {
        return res.status(error.status || 409).json({ error: 'Protected restore rollback could not complete and still requires recovery.', code: error.code || 'RESTORE_PROTECTED_ABORT_REQUIRED', job_id: job.id });
      }
    }
    if (job.status !== 'aborted') {
      try {
        const repairIds = job.registryPlan?.repairIds || [];
        const incomingTerrariums = repairIds.map(id => ({ id, ...job.registryPlan.target[id] }));
        await restoreApplyEngine.withRestoreLocks({ terrariumIds: repairIds, incomingTerrariums }, async ({ baselineLocksHeld }) => {
          if (!abortable()) throw proofError();
          await restoreApplyEngine.abandonRestoreLifecycle({ terrariumIds: repairIds, incomingTerrariums, lockHeld: baselineLocksHeld });
        });
        // Abandonment awaited lifecycle hooks. Check live and durable state
        // again under our operation claim before removing any staged bytes.
        if (recovery.scope(job) !== scope || (continuity && (!continuityDiscardable(job) || archiveOperations.hasPending(job.id)))) {
          return refuseContinuityAbort(res);
        }
        if (!abortable()) return reviewUnavailable(res);
        const lock = readRestoreLock(lockPath);
        const remove = () => removeRestoreJobFiles(restoreStagingDir, job.id);
        if (lock?.jobId === job.id && continuity) return refuseContinuityAbort(res);
        if (fence.lookup(job.id)?.selective) releaseLockFor(job.id, remove);
        else if (lock?.jobId === job.id || ordinary.owns(job)) releaseLockFor(job.id, remove, true);
        else remove();
        job.status = 'aborted';
        job.error = null;
      } catch (error) {
        return res.status(409).json({ error: error.message, code: error.code || 'RESTORE_JOB_ABORT_CONFLICT' });
      }
    }
    res.json({ id: job.id, status: 'aborted' });
    } finally { restoreOperationInFlight.delete(job.id); }
  }));

  router.get('/api/backup/restore/jobs/:id', async (req, res) => {
    const respond = () => {
      const job = restoreJobs.get(req.params.id);
      if (!job) return res.status(404).json({ error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' });
      if (operationBusy(job) && fence.lookup(job.id)?.terminal && !restoreApplyInFlight.has(job.id)) {
        try { if (release.reviews.held(job, job.mode)) return res.json(serializeRestoreJobForRoute(job)); }
        catch { /* Unverified holds stay busy. */ }
        return reviewUnavailable(res);
      }
      if (!operationBusy(job)) {
        try {
          if (release.reviews.cancelOnly(job)) return res.json(reviewedJobStatus(job));
          const review = release.reviews.view(job);
          if (review !== job) return res.json(reviewedJobStatus(review));
          const view = recovery.projection(job);
          if (view) {
            const status = serializeRestoreJobForRoute(view);
            if (recovery.completionPending(job, view)) status.completion_pending = true;
            return res.json(status);
          }
        } catch { return res.status(409).json({ error: 'Restore status requires verification.', code: 'RESTORE_JOB_ABORT_CONFLICT' }); }
      }
      res.json(reviewedJobStatus(job));
    };
    if (deps.restoreReload && req.get?.('X-Restore-Reload') &&
        (!restoreJobs.has(req.params.id) || restoreJobs.get(req.params.id).status === 'aborted')) {
      return deps.restoreReload.inspect(req, res, archiveOperations, restoreOperationInFlight, failedUploadCleanupPaths, respond);
    }
    respond();
  });

  const restoreJobCleanupTimer = registerRestoreJobCleanup(deps, { cleanupRestoreJobs, failedUploadCleanupPaths, release });

  return { cleanupRestoreJobs, restoreJobCleanupTimer, restoreApplyInFlight, restoreOperationInFlight };
}

module.exports = {
  registerBackupOperation,
  registerRestoreJobRoutes,
  serializeRestoreJob,
  canonicalRegistryFromPreparedPlan,
  applyRegistryPlan,
  resumedRegistryConflictMatches,
  registryEntryMatches
};
