'use strict';

const {
  assertExportStagingDirSafe,
  resolveExportStagingDir,
  ensureExportStagingDir,
  sweepExportStagingDir,
  removeScratchDir,
  unlinkExportJobFile
} = require('../../lib/backup-export-jobs');
const { createRestoreApplyEngine, restoreLegacyPathRewritesFromRequest } = require('../../lib/restore-apply');
const { writeFileAtomicFromStream } = require('../../lib/atomic-write');
const {
  resolveRestoreStagingDir,
  assertRestoreStagingDirSafe,
  ensureRestoreStagingDir,
  sweepRestoreStagingDir,
  createRestoreJobUploadMiddleware,
  restoreJobPaths,
  restoreLockPath,
  writeRestoreJobRecord,
  restoreJobExpired,
  restoreJobTtlMs,
  hashFileAtPath,
  acquireRestoreLock,
  readRestoreLock,
  releaseRestoreLock,
  removeRestoreJobFiles,
  isRestoreDiskFullError,
  RestoreLockedError
} = require('../../lib/restore-jobs');
const { registerRestoreJobRoutes } = require('../../lib/restore-job-routes');
const { classifyRestoreManifest, buildProtectedRestorePreview } = require('../../lib/restore-protected-preview');
const { sweepRestoreAttempts } = require('../../lib/restore-job-attempts');

function initializeRestoreJobsInfrastructure(deps, { notesDir }) {
  const {
    fs,
    path,
    env,
    readZipEntryBuffer,
    correctLegacyJsonPaths,
    getRegistryTerrariums,
    isValidTrendDate,
    getLocalDateStr,
    RestorePreviewError,
    fileTargetPath,
    assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath,
    writeFileAtomic,
    generateBaselineMarkdown,
    installationTimezone,
    restoreJobs: providedRestoreJobs = new Map(),
    restoreLockState: providedRestoreLockState = { activeJobId: null },
    parseRestoreJobUpload: providedParseRestoreJobUpload
  } = deps;

  const restoreStagingDir = resolveRestoreStagingDir({ env, notesDir });
  assertRestoreStagingDirSafe(restoreStagingDir, notesDir);
  ensureRestoreStagingDir(restoreStagingDir);
  assertRestoreStagingDirSafe(restoreStagingDir, notesDir);
  const attemptCleanup = sweepRestoreAttempts(restoreStagingDir, fs);
  if (!attemptCleanup.cleanupComplete) deps.logger?.error('[backup/restore/jobs] Uncertain operation staging retained for review.');
  const parseRestoreJobUpload = providedParseRestoreJobUpload || createRestoreJobUploadMiddleware({ stagingDir: restoreStagingDir, runtimeLifecycle: deps.runtimeLifecycle });
  const restoreApplyEngine = createRestoreApplyEngine({
    readZipEntryBuffer,
    correctLegacyJsonPaths,
    getRegistryTerrariums,
    isValidTrendDate,
    getLocalDateStr,
    RestorePreviewError,
    fileTargetPath,
    assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath,
    writeFileAtomic,
    writeFileAtomicFromStream: deps.writeFileAtomicFromStream || ((file, readable, opts) => writeFileAtomicFromStream(fs, file, readable, opts)),
    generateBaselineMarkdown,
    installationTimezone,
    fs,
    path,
    lifecycleRestoreHooks: deps.lifecycleRestoreHooks,
    authorityRestoreEnabled: deps.evergreenCutover?.baseline_migration === true
  });

  // Merge durable records into the injected singleton without discarding pre-seeded entries.
  const restoreJobs = providedRestoreJobs;
  const restoreLockState = providedRestoreLockState;
  const { jobs: rehydratedRestoreJobs, lock: rehydratedRestoreLock } =
    sweepRestoreStagingDir(restoreStagingDir, { ttlMs: restoreJobTtlMs(env) });
  for (const job of rehydratedRestoreJobs) restoreJobs.set(job.id, job);
  if (rehydratedRestoreLock) restoreLockState.activeJobId = rehydratedRestoreLock.jobId;

  return { restoreStagingDir, parseRestoreJobUpload, restoreApplyEngine, restoreJobs, restoreLockState };
}

// Wire restore handlers and expose the same state to composition/tests.
function attachRestoreJobRoutes(router, deps, restoreState) {
  const { fs, crypto, notesDir, registryFile, buildRestorePreview, readBackupManifest, loadRegistry, saveRegistry, mutateRegistryDurably, getRegistryTerrariums, getTerrariumPathsStrict, cameraConfigurationValidation, RestorePreviewError, logger, env, setIntervalFn, nowFn, installationTimezone, evergreenCutover, protectedResidentProfileGroup, generateBaselineMarkdown, persistBaseline, protectedRestoreApply, protectedRestoreFault } = deps;
  const { restoreStagingDir, parseRestoreJobUpload, restoreApplyEngine, restoreJobs, restoreLockState } = restoreState;
  const { cleanupRestoreJobs, restoreJobCleanupTimer, restoreApplyInFlight, restoreOperationInFlight } = registerRestoreJobRoutes(router, {
    runtimeLifecycle: deps.runtimeLifecycle,
    clearIntervalFn: deps.clearIntervalFn,
    beforeMutation: () => router.onRestoreMutation?.(),
    fs,
    crypto,
    notesDir,
    restoreStagingDir,
    parseRestoreJobUpload,
    restoreApplyEngine,
    restoreLegacyPathRewritesFromRequest,
    buildRestorePreview,
    readBackupManifest,
    loadRegistry,
    saveRegistry,
    mutateRegistryDurably,
    getRegistryTerrariums,
    cameraConfigurationValidation,
    RestorePreviewError,
    classifyRestoreManifest,
    buildProtectedRestorePreview,
    profileService: protectedResidentProfileGroup?.profileService,
    getTerrariumPathsStrict,
    registryFile,
    generateBaselineMarkdown,
    persistBaseline,
    protectedRestoreApply,
    protectedRestoreFault,
    logger,
    env,
    setIntervalFn,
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
    installationTimezone,
    authorityRestoreEnabled: evergreenCutover?.baseline_migration === true,
    lifecycleRestoreHooks: deps.lifecycleRestoreHooks,
    continuityService: deps.continuityService || deps.keeperContinuityService,
    // Sensor-authority recovery capability + trusted port are server-composed (never request
    // controlled). When absent, the flag stays off and no port is threaded, so a sensor-authority
    // archive is refused before any write.
    sensorAuthorityArchiveEnabled: Boolean(deps.sensorRecoveryConfig?.archiveEnabled),
    ...(deps.sensorRecoveryConfig?.recoveryPort ? { sensorRecoveryPort: deps.sensorRecoveryConfig.recoveryPort } : {}),
    ...(deps.sensorRecoveryConfig?.Database ? { Database: deps.sensorRecoveryConfig.Database } : {})
  });
  router.restoreJobs = restoreJobs;
  router.restoreLockState = restoreLockState;
  router.cleanupRestoreJobs = cleanupRestoreJobs;
  router.restoreJobCleanupTimer = restoreJobCleanupTimer;
  router.restoreStagingDir = restoreStagingDir;
  router.restoreApplyInFlight = restoreApplyInFlight;
  router.restoreOperationInFlight = restoreOperationInFlight;
  router.restoreBlocked = () => {
    if (restoreLockState.activeJobId || restoreApplyInFlight.size ||
        [...restoreJobs.values()].some(job => ['applying', 'interrupted', 'aborting'].includes(job.status))) return true;
    // Strict metadata probe: absent is only ENOENT. Even an unreadable/corrupt
    // durable lock fences reads; readRestoreLock's legacy null-on-corrupt is not absence.
    try { fs.lstatSync(restoreLockPath(restoreStagingDir)); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
}

function initializeBackupExportStaging({ env, notesDir }) {
  const exportStagingDir = resolveExportStagingDir({ env, notesDir });
  assertExportStagingDirSafe(exportStagingDir, notesDir);
  ensureExportStagingDir(exportStagingDir);
  assertExportStagingDirSafe(exportStagingDir, notesDir);
  sweepExportStagingDir(exportStagingDir);
  return exportStagingDir;
}

function createExportDispatcher({ runtimeLifecycle, setImmediateFn, logger }) {
  return function dispatchExport(fn) {
    if (!runtimeLifecycle) return setImmediateFn(fn);
    return runtimeLifecycle.defer('backup:export-job', setImmediateFn, fn).catch(error => {
      logger.error('[backup/export/jobs] Deferred export failed:', error.message);
    });
  };
}

// Builds a failed job's initial pending-cleanup list: its tmp and ready artifact paths are
// always included (unlinkExportJobFile() tolerates either never having existed), but its
// private scratch directory is included *only* when `err.backupExportOwnedScratchDir` is
// exactly this job's own server-derived `scratchDir`. That equality check is the sole thing
// that authorizes this router to ever delete a scratch directory: createBackupArchiveToFile()
// (lib/backup-export.js) only ever sets this annotation once its own exclusive-create
// ensureExportScratchDir() call already succeeded (so this job really did create, and
// therefore owns, that directory) *and* its own attempt to remove it again already failed. A
// scratch directory ensureExportScratchDir() refused to create in the first place (e.g. a
// pre-existing or attacker-planted directory, surfaced as an unannotated EEXIST failure) is
// never appended here, so this router never deletes it -- not immediately, and not on any
// later retry either.
function pendingExportCleanupPathsForFailure(err, tmpPath, readyPath, scratchDir) {
  const paths = [
    { kind: 'file', path: tmpPath },
    { kind: 'file', path: readyPath }
  ];
  if (err && err.backupExportOwnedScratchDir === scratchDir) {
    paths.push({ kind: 'dir', path: scratchDir });
  }
  return paths;
}

// Attempts every still-pending cleanup target on `job.pendingCleanupPaths` (built by
// pendingExportCleanupPathsForFailure() above). A target that is successfully removed is
// dropped from the list; one that fails is logged (never thrown, so it can never leave the job
// stuck in a non-terminal state or escape the caller) and kept so the very next retry -- either
// the immediate best-effort attempt right after a job fails, or a later cleanupBackupExportJobs()
// timer tick -- only ever re-attempts whatever is genuinely still left. Returns whether the
// job's pending-cleanup list is now empty.
function attemptExportJobCleanup(job, logger) {
  const remaining = [];
  for (const entry of job.pendingCleanupPaths || []) {
    try {
      if (entry.kind === 'dir') removeScratchDir(entry.path);
      else unlinkExportJobFile(entry.path);
    } catch (err) {
      const label = entry.kind === 'dir'
        ? '[backup/export/jobs] Failed to clean up an export job scratch directory after a failed job:'
        : '[backup/export/jobs] Failed to clean up an export artifact after a failed job:';
      logger.error(label, err.message);
      remaining.push(entry);
    }
  }
  job.pendingCleanupPaths = remaining;
  return remaining.length === 0;
}

function startBackupExportCleanupTimer({ setIntervalFn, cleanupBackupExportJobs, runtimeLifecycle, logger }) {
  const timer = setIntervalFn(() => {
    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) return;
    // Defense in depth beyond cleanupBackupExportJobs()'s own per-job try/catch: any unexpected
    // failure elsewhere in a cleanup pass (e.g. iterating a broken jobs map) is still logged rather
    // than thrown from a timer callback, which Node has no handler for and would otherwise crash
    // the process. The timer itself is the retry: it runs again on its next tick regardless.
    try {
      cleanupBackupExportJobs();
    } catch (err) {
      logger.error('[backup/export/jobs] Scheduled export job cleanup failed:', err.message);
    }
  }, 60 * 1000);
  if (typeof timer?.unref === 'function') timer.unref();
  return timer;
}

function attachBackupExportProperties(router, {
  backupExportJobs, backupExportState, backupExportCleanupTimer, cleanupBackupExportJobs, exportStagingDir
}) {
  router.backupExportJobs = backupExportJobs;
  router.backupExportState = backupExportState;
  router.backupExportCleanupTimer = backupExportCleanupTimer;
  router.cleanupBackupExportJobs = cleanupBackupExportJobs;
  router.backupExportStagingDir = exportStagingDir;
}

function markExportJobFailed(job, err, failureClassifier, now) {
  const pf = err?.preflight || err?.cause?.preflight;
  if (pf) job.preflight = pf;
  job.status = 'failed';
  job.phase = 'failed';
  job.currentItem = null;
  job.path = null;
  job.error = failureClassifier(err);
  job.finishedAt = now;
}

module.exports = {
  initializeRestoreJobsInfrastructure,
  attachRestoreJobRoutes,
  initializeBackupExportStaging,
  createExportDispatcher,
  pendingExportCleanupPathsForFailure,
  attemptExportJobCleanup,
  startBackupExportCleanupTimer,
  attachBackupExportProperties,
  markExportJobFailed
};
