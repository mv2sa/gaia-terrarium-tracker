'use strict';

const { residentCareTerrarium, isCareRestoreValidationError } = require('../resident-care-backup');
const { executeSensorAuthorityDlaRestore } = require('../restore-sensor-authority');
const { checkDatasetSignal } = require('../restore-encrypted-dataset-io');
const {
  canonicalRegistryFromPreparedPlan,
  makeRegistryPlan,
  plannedRegistry,
  applyRegistryPlan,
  registryEntryMatches
} = require('./registry-plan');

// Apply the caller-supplied result decorator (if any) to the pipeline's authoritative base
// result. A decorator must return a result object; a non-function decorator is ignored and a
// function that returns a non-object falls back to the base result, so a malformed decorator can
// never erase the published result that later idempotent replays read from `job.result`.
function decorateApplyResult(decorator, job, baseResult) {
  if (typeof decorator !== 'function') return baseResult;
  const decorated = decorator(job, baseResult);
  return decorated && typeof decorated === 'object' ? decorated : baseResult;
}

function hasRestoreEvidence(job) {
  return job.status === 'interrupted' || (Array.isArray(job.filesWritten) && job.filesWritten.length > 0) ||
    Boolean(job.registryChange || job.registryPublication || job.restoredEpochs || job.lifecycleCheckpoint || job.registryPlan ||
      job.dlaCheckpoint || job.dlaPublished || job.recoveryId);
}

function failApplyForJob(job, error, { status, body }, { releaseLockFor, restoreLockState, failJobCleanly, persistJobSafely }) {
  if (!hasRestoreEvidence(job)) {
    try { releaseLockFor(job.id); } catch (_) {
      /* istanbul ignore next -- only a filesystem failure while removing this job's already owner-token-verified lock can reach the in-memory fallback. */
      if (restoreLockState.activeJobId === job.id) restoreLockState.activeJobId = null;
    }
    failJobCleanly(job, error);
    return { retainLock: false, status, body };
  }
  job.status = 'interrupted';
  job.error = error;
  job.recoveryAbortRequired = true;
  persistJobSafely(job, 'recording an interrupted resume failure');
  return { retainLock: true, status, body: { ...body, job_id: job.id } };
}

function interruptedApplyFailure(job, err, { isRestoreDiskFullError, persistJobSafely }) {
  const diskFull = isRestoreDiskFullError(err);
  job.status = 'interrupted';
  job.error = { code: diskFull ? 'RESTORE_DISK_FULL' : 'RESTORE_APPLY_INTERRUPTED', message: err.message };
  persistJobSafely(job, 'recording an interrupted apply');
  return {
    status: 500,
    body: diskFull
      ? { error: 'Restore apply was interrupted because the disk is full. Resume or abort this job to recover.', code: 'RESTORE_DISK_FULL', job_id: job.id }
      : { error: 'Restore apply was interrupted and must be resumed or aborted.', code: 'RESTORE_APPLY_INTERRUPTED', job_id: job.id }
  };
}

function registryApplyFailure(job, err, { persistJobSafely }) {
  job.status = 'interrupted';
  job.error = { code: err.code, message: err.message };
  persistJobSafely(job, 'recording a post-write registry conflict');
  return {
    ok: false,
    retainLock: true,
    status: err.code === 'REGISTRY_CAS_MISMATCH' ? 409 : 500,
    body: { error: err.message, code: err.code, retryable: true, job_id: job.id, files_written: [...job.filesWritten] }
  };
}

// A live/Python observation append landed after this restore was authorized (its persisted baseline)
// and before the observation lock was acquired. Fail-stop: the concurrent bytes are left intact, no
// further files are written, and — crucially — an ordinary re-POST apply must NOT be allowed to resume,
// because resuming would recompute a fresh baseline that silently absorbs the append. Recovery is an
// explicit abort followed by a fresh preview/apply authorization (gated in the apply route handler).
function observationConflictFailure(job, err, { persistJobSafely }) {
  job.status = 'interrupted';
  job.reapprovalRequired = true;
  job.error = { code: 'RESTORE_CONFLICT', message: err.message };
  persistJobSafely(job, 'recording a restore observation conflict');
  return {
    status: 409,
    body: {
      error: 'Restore stopped: an observation log changed since this restore was previewed. Abort and re-preview before applying again.',
      code: 'RESTORE_CONFLICT',
      job_id: job.id,
      file_conflicts: err.fileConflicts,
      files_written: err.filesWritten
    }
  };
}

async function mergeRestoreJobRegistryForApply(uploadPath, existingRegistry, mode, {
  readBackupManifest, restoreApplyEngine, logger, cameraConfigurationValidation, getRegistryTerrariums, options
}) {
  try {
    const manifest = await readBackupManifest(uploadPath, options);
    const incomingRegistry = await restoreApplyEngine.restoreRegistryFromArchive(uploadPath, manifest, { logger });
    // restoreRegistryFromArchive's contract always returns an array (every internal return path
    // is itself Array.isArray-guarded or the result of .filter()), so the fallback below is
    // defensive-only and unreachable through that engine; kept in case a future engine swap
    // relaxes that guarantee.
    /* istanbul ignore next -- see comment above: unreachable via the current restoreApplyEngine contract */
    const incomingTerrariums = incomingRegistry.terrariums;
    const merged = restoreApplyEngine.mergeRegistryForRestore(existingRegistry, incomingTerrariums, mode, incomingRegistry.default_terrarium);

    const cameraValidation = cameraConfigurationValidation(
      getRegistryTerrariums(existingRegistry),
      getRegistryTerrariums(merged.registry)
    );
    if (cameraValidation) {
      return { ok: false, status: cameraValidation.status, body: cameraValidation.body };
    }
    return { ok: true, merged, incomingTerrariums };
  } catch (err) {
    const code = err.code || 'RESTORE_APPLY_FAILED';
    return { ok: false, status: err.status || 400, body: { error: err.message, code } };
  }
}

function filterRestoreWritesForApply(files, mode, resumedFilePaths) {
  return files.filter(item => {
    if (item.path === 'notes/terrariums.json') return false;
    const baseline = /^notes\/[^/]+\/enclosure_baseline\.(?:json|txt(?:\.regeneration-required)?)$/.test(String(item.path).replace(/\\/g, '/'));
    return baseline || (residentCareTerrarium(item.path) && resumedFilePaths.has(item.path)) || item.action === 'write' || (mode === 'overwrite' && item.action === 'replace_conflict');
  });
}

function initializeRestoreJobApplying(job, mode, preview, persistJobSafely, failApplyForJob) {
  const wasInterrupted = job.status === 'interrupted';
  job.status = 'applying';
  job.mode = mode;
  job.filesWritten = Array.isArray(job.filesWritten) ? job.filesWritten : [];
  if (!job.observationBaselines) {
    job.observationBaselines = {};
    for (const file of preview.files) {
      if (file.observation_baseline !== undefined) job.observationBaselines[file.path] = file.observation_baseline;
    }
  }
  const startPersistenceError = persistJobSafely(job, 'starting apply');
  if (startPersistenceError) {
    job.status = wasInterrupted ? 'interrupted' : 'previewed';
    const body = { error: 'Failed to persist restore apply state before writing files.', code: 'RESTORE_APPLY_FAILED' };
    const failure = failApplyForJob(job, { code: body.code, message: body.error }, { status: 500, body });
    return { ok: false, ...failure };
  }
  return { ok: true };
}

function checkpointRestoreApplyPreconditions({
  job, merged, incomingTerrariums, preparedPlan, existingRegistry, getRegistryTerrariums,
  persistJobSafely, interruptedApplyFailure, isRestoreDiskFullError
}) {
  if (!job.registryPlan) {
    const canonical = canonicalRegistryFromPreparedPlan(merged.registry, incomingTerrariums, preparedPlan, getRegistryTerrariums);
    job.registryPlan = makeRegistryPlan(existingRegistry, canonical, incomingTerrariums.map(item => item.id), getRegistryTerrariums);
    const planError = persistJobSafely(job, 'checkpointing the canonical registry plan');
    if (planError) throw planError;
  }
  const restoredEpochs = Object.fromEntries(incomingTerrariums.map(item => {
    const entry = preparedPlan.entries[`notes/${item.id}/enclosure_baseline.json`];
    const bytes = entry?.buffer;
    let authority = null;
    try { authority = bytes && JSON.parse(bytes.toString('utf8')); } catch (_) { /* canonical preflight owns JSON validation, not prepared I/O */ }
    return [item.id, authority?.context_epoch ?? job.restoredEpochs?.[item.id]];
  }));
  job.restoredEpochs = restoredEpochs;
  if (Object.values(restoredEpochs).some(epoch => typeof epoch === 'string')) {
    const epochCheckpointError = persistJobSafely(job, 'checkpointing restored lifecycle epochs');
    if (epochCheckpointError) throw epochCheckpointError;
  }
  if ((merged.created.length || merged.updated.length) && !job.registryChange) {
    job.registryChange = {
      created: merged.created,
      updated: merged.updated,
      registry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums)
    };
    const registryCheckpointError = persistJobSafely(job, 'checkpointing the registry change');
    if (registryCheckpointError) {
      const interrupted = interruptedApplyFailure(job, registryCheckpointError, { isRestoreDiskFullError, persistJobSafely });
      return { ok: false, retainLock: true, ...interrupted };
    }
  }
  return { ok: true };
}

async function publishRestoreJobRegistry({
  job, merged, authorityRestoreEnabled, mutateRegistryDurably, saveRegistry,
  persistJob, cameraConfigurationValidation, getRegistryTerrariums
}) {
  if (merged.created.length || merged.updated.length) {
    if (typeof mutateRegistryDurably !== 'function') {
      if (authorityRestoreEnabled) throw Object.assign(new Error('Durable registry mutation is unavailable.'), { code: 'RESTORE_APPLY_FAILED' });
      saveRegistry(job.registryPlan.targetRegistry);
      job.registryPlan.publication = { completed: true };
      job.registryPublication = { completed: true };
      persistJob(job);
    } else {
      await mutateRegistryDurably(current => {
        const currentMerged = { registry: applyRegistryPlan(current, job.registryPlan, getRegistryTerrariums) };
        const validation = cameraConfigurationValidation(getRegistryTerrariums(current), getRegistryTerrariums(currentMerged.registry));
        if (validation) throw Object.assign(new Error(validation.body.error), { code: validation.body.code });
        Object.assign(merged, currentMerged); return currentMerged.registry;
      });
      job.registryPlan.publication = { completed: true };
      job.registryPublication = { completed: true };
      persistJob(job);
    }
  }
}

function handleRestoreApplyError(job, err, {
  logger, persistJobSafely, observationConflictFailure, registryApplyFailure,
  interruptedApplyFailure, isRestoreDiskFullError
}) {
  if (isCareRestoreValidationError(err)) {
    job.status = 'interrupted'; job.error = { code: err.code, message: err.message };
    persistJobSafely(job, 'recording a care restore conflict');
    return { ok: false, retainLock: true, status: 409, body: { error: err.message, code: err.code, files_written: [...job.filesWritten] } };
  }
  if (err && err.code === 'RESTORE_CONFLICT') {
    logger.error('[backup/restore/jobs] Restore apply hit an observation conflict:', err.message);
    return { ok: false, retainLock: true, ...observationConflictFailure(job, err, { persistJobSafely }) };
  }
  if (err && (err.code === 'REGISTRY_CAS_MISMATCH' || err.code === 'REGISTRY_PUBLICATION_PENDING')) {
    return registryApplyFailure(job, err, { persistJobSafely });
  }
  const interrupted = interruptedApplyFailure(job, err, { isRestoreDiskFullError, persistJobSafely });
  logger.error('[backup/restore/jobs] Restore apply interrupted:', err.message);
  return { ok: false, retainLock: true, ...interrupted };
}

async function writeRestoreJobFilesForApply({
  job, mode, preview, incomingTerrariums, merged, existingRegistry, legacyPathRewrites,
  resumedFilePaths, absentBaselinePaths, context
}) {
  const {
    persistJob, persistJobSafely, failApplyForJob, restoreJobPaths, restoreStagingDir, restoreApplyEngine,
    authorityRestoreEnabled, nowFn, installationTimezone, notesDir, getRegistryTerrariums,
    cameraConfigurationValidation, mutateRegistryDurably, saveRegistry, loadRegistry, logger,
    isRestoreDiskFullError, beforeMutation, recoveryPort, sensorAuthorityArchiveEnabled, limits,
    fs, Database
  } = context;

  const initResult = initializeRestoreJobApplying(job, mode, preview, persistJobSafely, failApplyForJob);
  if (!initResult.ok) return initResult;

  const { uploadPath } = restoreJobPaths(restoreStagingDir, job.id);
  const archiveSource = context.archiveSource || uploadPath;
  const restoreAudit = restoreApplyEngine.createRestoreAudit(incomingTerrariums);
  const writes = filterRestoreWritesForApply(preview.files, mode, resumedFilePaths);
  let writeResult;
  try {
    const manifest = preview.manifest || job.selectivePlan?.manifest;
    checkDatasetSignal(context.signal);
    if (manifest && manifest.sensor_authority !== null && manifest.sensor_authority !== undefined) {
      await executeSensorAuthorityDlaRestore({
        manifest,
        uploadPath: archiveSource,
        job,
        options: {
          sensorAuthorityArchiveEnabled,
          recoveryPort,
          confirmationSha256: job.sha256,
          archiveSha256: job.sha256
        },
        limits,
        persistJobSafely,
        fsImpl: fs,
        Database,
        nowFn
      });
    }
    if (authorityRestoreEnabled && !job.migrationInstant) {
      job.migrationInstant = new Date(nowFn()).toISOString();
      job.installationTimezone = installationTimezone || 'Etc/UTC';
      const contextError = persistJobSafely(job, 'freezing restore migration context');
      if (contextError) {
        const body = { error: 'Failed to persist restore migration context.', code: 'RESTORE_APPLY_FAILED' };
        return { ok: false, ...failApplyForJob(job, { code: body.code, message: body.error }, { status: 500, body }) };
      }
    }
    const preparedPlan = await restoreApplyEngine.preflightRestoreFiles({
      buffer: archiveSource,
      notesDir,
      writes,
      legacyPathRewrites,
      incomingTerrariums,
      requireBaselineFor: authorityRestoreEnabled ? new Set(merged.created) : undefined,
      migrationInstant: job.migrationInstant,
      installationTimezone: job.installationTimezone || installationTimezone,
      preparedStore: context.preparedStore
    });

    const checkpointResult = checkpointRestoreApplyPreconditions({
      job, merged, incomingTerrariums, preparedPlan, existingRegistry, getRegistryTerrariums,
      persistJobSafely, interruptedApplyFailure, isRestoreDiskFullError
    });
    if (!checkpointResult.ok) return checkpointResult;

    await restoreApplyEngine.withRestoreLocks({ terrariumIds: incomingTerrariums.map(item => item.id), incomingTerrariums, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums) }, async ({ baselineLocksHeld }) => {
      checkDatasetSignal(context.signal);
      beforeMutation?.();
      restoreApplyEngine.validateCarePreimages({ notesDir, writes, careFileSnapshots: job.careFileSnapshots,
        baselineLocksHeld, resumedPaths: new Set(job.filesWritten), preparedPlan });
      await restoreApplyEngine.validateCarePlan({ notesDir, writes, preparedPlan });
      await restoreApplyEngine.prepareRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs, incomingTerrariums, preparedPlan, registryPlan: job.registryPlan, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums), lockHeld: baselineLocksHeld });
      writeResult = await restoreApplyEngine.writeRestoreFiles({
        buffer: archiveSource, notesDir, writes, legacyPathRewrites, audit: restoreAudit,
        observationBaselines: job.observationBaselines, baselineJsonSnapshots: job.baselineJsonSnapshots,
        careFileSnapshots: job.careFileSnapshots,
        resumedBaselinePaths: resumedFilePaths, absentBaselinePaths,
        checkpointedBaselinePaths: new Set(job.filesWritten), preparedPlan, baselineLocksHeld, signal: context.signal,
        runAtomicWrite: context.runAtomicWrite,
        onFileWritten: manifestPath => {
          job.filesWritten.push(manifestPath);
          const fileCheckpointError = persistJobSafely(job, 'checkpointing a restored file');
          if (fileCheckpointError) throw fileCheckpointError;
        }
      });
      checkDatasetSignal(context.signal);
      await restoreApplyEngine.applyRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs, incomingTerrariums, context: { job_id: job.id, mode }, lockHeld: baselineLocksHeld });
      checkDatasetSignal(context.signal);
      await publishRestoreJobRegistry({
        job, merged, authorityRestoreEnabled, mutateRegistryDurably, saveRegistry,
        persistJob, cameraConfigurationValidation, getRegistryTerrariums
      });
      await restoreApplyEngine.markRestorePublicationCompleted({ terrariumIds: incomingTerrariums.map(item => item.id), incomingTerrariums, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums), lockHeld: baselineLocksHeld });
      checkDatasetSignal(context.signal);
      await restoreApplyEngine.finalizeRestoreLifecycle({
        terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs: job.restoredEpochs,
        incomingTerrariums, lockHeld: baselineLocksHeld, registryPlan: job.registryPlan, expectedRegistry: plannedRegistry(existingRegistry, job.registryPlan, getRegistryTerrariums),
        verifyRegistry: (id, target) => {
          return registryEntryMatches(loadRegistry({ raw: true }), id, target, getRegistryTerrariums);
        }
      });
    });
  } catch (err) {
    return handleRestoreApplyError(job, err, {
      logger, persistJobSafely, observationConflictFailure, registryApplyFailure,
      interruptedApplyFailure, isRestoreDiskFullError
    });
  }

  return { ok: true, restoreAudit, writeResult };
}

async function performRestoreJobApply(req, res, job, mode, context) {
  const {
    restoreLegacyPathRewritesFromRequest, failApplyForJob, verifyRestoreJobUploadForApply,
    buildRestoreJobConflictCheck, mergeRestoreJobRegistryForApply, writeRestoreJobFilesForApply,
    releaseLockFor, failJobCleanly, persistJobSafely, interruptedApplyFailure, restoreApplyEngine,
    nowFn, conflictContext, mergeContext
  } = context;

  let legacyPathRewrites;
  try {
    legacyPathRewrites = restoreLegacyPathRewritesFromRequest(req);
  } catch (err) {
    const body = { error: 'Legacy path rewrites must be valid JSON.', code: 'RESTORE_LEGACY_PATH_REWRITES_INVALID' };
    const failure = failApplyForJob(job, { code: body.code, message: err.message }, { status: 400, body });
    return res.status(failure.status).json(failure.body);
  }
  const uploadCheck = await verifyRestoreJobUploadForApply(job);
  /* istanbul ignore if -- failure requires the staged upload to change between the route's immediately preceding hash and this defense-in-depth recheck. */
  if (!uploadCheck.ok) {
    const failure = failApplyForJob(job, { code: uploadCheck.body.code, message: uploadCheck.body.error }, { status: uploadCheck.status, body: uploadCheck.body });
    return res.status(failure.status).json(failure.body);
  }
  const { uploadPath } = uploadCheck;
  const archiveSource = context.archiveSource || uploadPath;

  const conflictCheck = await buildRestoreJobConflictCheck(archiveSource, mode, job, legacyPathRewrites, conflictContext);
  if (!conflictCheck.ok) {
    if (job.status === 'interrupted') {
      job.error = { code: conflictCheck.body.code, message: conflictCheck.body.error };
      persistJobSafely(job, 'recording an interrupted apply conflict');
      return res.status(conflictCheck.status).json(conflictCheck.body);
    }
    const failure = failApplyForJob(job, { code: conflictCheck.body.code, message: conflictCheck.body.error }, { status: conflictCheck.status, body: conflictCheck.body });
    return res.status(failure.status).json(failure.body);
  }
  const { existingRegistry, preview, resumedFilePaths, absentBaselinePaths } = conflictCheck;

  const mergeCheck = await mergeRestoreJobRegistryForApply(archiveSource, existingRegistry, mode, mergeContext);
  if (!mergeCheck.ok) {
    const failure = failApplyForJob(job, { code: mergeCheck.body.code, message: mergeCheck.body.error }, { status: mergeCheck.status, body: mergeCheck.body });
    return res.status(failure.status).json(failure.body);
  }
  const { merged, incomingTerrariums } = mergeCheck;
  const writeCheck = await writeRestoreJobFilesForApply({
    job, mode, preview, incomingTerrariums, merged, existingRegistry, legacyPathRewrites,
    resumedFilePaths, absentBaselinePaths, context
  });
  if (!writeCheck.ok) {
    if (!writeCheck.retainLock) {
      releaseLockFor(job.id);
      failJobCleanly(job, { code: writeCheck.body.code, message: writeCheck.body.error });
    }
    return res.status(writeCheck.status).json(writeCheck.body);
  }
  const { restoreAudit, writeResult } = writeCheck;
  const registryChange = job.registryChange || { created: merged.created, updated: merged.updated };

  const baseResult = {
    success: true,
    job_id: job.id,
    mode,
    terrariums_created: registryChange.created,
    terrariums_updated: registryChange.updated,
    files_written: [...new Set([...job.filesWritten, ...writeResult.filesWritten])],
    legacy_path_corrections: writeResult.legacyPathCorrections,
    restore_audit: restoreApplyEngine.finalizeRestoreAudit(restoreAudit),
    preview,
    ...(job.sensorAuthorityResult ? { sensor_authority: job.sensorAuthorityResult } : {})
  };
  // Scope-controlled decorator hook: the route layer supplies the caller-specific metadata shape
  // (e.g. selective v2 archive_scope/selection/omissions) for the SAME authoritative result. This
  // runs BEFORE the single terminal applied-state persist below, so there is never a second
  // post-publication record write and no res.json monkeypatch is needed. A malformed decorator
  // that returns a non-object falls back to the pipeline's own base result so replay never breaks.
  const result = decorateApplyResult(context.decorateAppliedResult, job, baseResult);
  job.status = 'applied';
  job.appliedAt = nowFn();
  job.result = result;
  job.error = null;
  const completionPersistenceError = persistJobSafely(job, 'recording completed apply');
  if (completionPersistenceError) {
    // Preserve the frozen v1 completion-checkpoint recovery policy. The selective v2 decorator
    // must not change legacy jobs merely because both scopes use this same apply engine.
    if (!job.selectivePlan) {
      const interrupted = interruptedApplyFailure(job, completionPersistenceError);
      return res.status(interrupted.status).json(interrupted.body);
    }
    // Files and registry are already published and the in-memory job is terminal-applied: a
    // failed bookkeeping write must never be relabeled interrupted/failed and lose the replay.
    // Keep the lock until the terminal record is durable. The non-enumerable flag is process-local:
    // a restart still sees the lock plus the last applying record and uses normal interrupted resume.
    Object.defineProperty(job, 'completionPersistPending', { value: true, writable: true, configurable: true, enumerable: false });
    return res.status(200).json({
      ...result,
      persistence_warning: {
        code: 'RESTORE_APPLY_PERSIST_FAILED'
      }
    });
  }
  releaseLockFor(job.id);
  return res.json(result);
}

module.exports = {
  decorateApplyResult,
  failApplyForJob,
  interruptedApplyFailure,
  mergeRestoreJobRegistryForApply,
  writeRestoreJobFilesForApply,
  performRestoreJobApply
};
