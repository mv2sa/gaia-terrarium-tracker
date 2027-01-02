'use strict';

const {
  removeScratchDir,
  unlinkExportJobFile,
  isBackupExportDiskFullError
} = require('../../lib/backup-export-jobs');
const { createBackupExportArtifacts } = require('../../lib/backup-export-artifacts');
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
const { createRestoreReloadGuard } = require('../../lib/restore-job/reload');
const { preserveContinuityReleases, continuityFence } = require('../../lib/restore-job/continuity-release');
const { classifyRestoreManifest, buildProtectedRestorePreview } = require('../../lib/restore-protected-preview');
const { sweepRestoreAttempts } = require('../../lib/restore-job-attempts');

const BACKUP_EXPORT_JOB_PHASES = new Set(['queued', 'scanning', 'hashing', 'archiving', 'ready', 'failed']);
const BACKUP_EXPORT_ACTIVE_PHASES = new Set(['queued', 'scanning', 'hashing', 'archiving']);

function sanitizeBackupArchiveItem(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const normalized = value.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.includes('../') || normalized.includes('/..') || normalized === '..') {
    return '[redacted]';
  }
  if (normalized === 'backup-manifest.json' || normalized.startsWith('notes/')) return normalized;
  return '[redacted]';
}

function sanitizeBackupRelativeName(value) {
  if (typeof value !== 'string' || value.length === 0) return '[redacted]';
  const normalized = value.replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(normalized) || normalized.startsWith('/') || normalized.includes('../') ||
      normalized.includes('/..') || normalized === '..') return '[redacted]';
  return normalized;
}

function sanitizeExcludedRoots(excludedRoots) {
  if (!Array.isArray(excludedRoots)) return [];
  return excludedRoots.map(item => ({
    root: sanitizeBackupRelativeName(item?.root),
    reason: typeof item?.reason === 'string' ? item.reason : 'excluded'
  }));
}

function createBackupExportJob(crypto, nowFn) {
  const now = nowFn();
  return {
    id: crypto.randomUUID(),
    status: 'queued',
    phase: 'queued',
    counts: { files_processed: 0, files_total: 0 },
    bytes: { processed: 0, total: 0, archive: 0 },
    currentItem: null,
    excludedRoots: [],
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    filename: null,
    sha256: null,
    path: null,
    error: null,
    pendingCleanupPaths: []
  };
}

function updateBackupExportJobProgress(job, event = {}) {
  if (BACKUP_EXPORT_JOB_PHASES.has(event.phase) && event.phase !== 'ready' && event.phase !== 'failed') {
    job.phase = event.phase;
    job.status = event.phase === 'queued' ? 'queued' : 'running';
  }
  job.counts = {
    files_processed: Math.max(0, Number(event.filesProcessed) || 0),
    files_total: Math.max(0, Number(event.filesTotal) || 0)
  };
  job.bytes = {
    processed: Math.max(0, Number(event.bytesProcessed) || 0),
    total: Math.max(0, Number(event.bytesTotal) || 0),
    archive: job.bytes.archive
  };
  job.currentItem = sanitizeBackupArchiveItem(event.currentItem);
  job.excludedRoots = sanitizeExcludedRoots(event.excludedRoots);
  if (event.preflight) job.preflight = event.preflight;
}

function isBackupExportJobActive(phase) { return BACKUP_EXPORT_ACTIVE_PHASES.has(phase); }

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

  const restoreStagingDir = deps.restoreStagingDir || resolveRestoreStagingDir({ env, notesDir });
  const registryRestoreProof = deps.registryRestoreRecovery?.probe();
  assertRestoreStagingDirSafe(restoreStagingDir, notesDir);
  ensureRestoreStagingDir(restoreStagingDir);
  assertRestoreStagingDirSafe(restoreStagingDir, notesDir);
  if (!registryRestoreProof) {
    const attemptCleanup = sweepRestoreAttempts(restoreStagingDir, fs);
    if (!attemptCleanup.cleanupComplete) deps.logger?.error('[backup/restore/jobs] Uncertain operation staging retained for review.');
  }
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
  const preserved = new Set(registryRestoreProof ? [registryRestoreProof.jobId] : []);
  const releaseFence = continuityFence(fs, restoreStagingDir);
  const publications = preserveContinuityReleases(fs, restoreStagingDir, preserved, releaseFence);
  const { jobs: rehydratedRestoreJobs, lock: rehydratedRestoreLock } =
    sweepRestoreStagingDir(restoreStagingDir, { ttlMs: restoreJobTtlMs(env),
      preserveRegistryRestoreJobs: preserved,
      verifyRegistryRestoreTerminal: deps.registryRestoreRecovery?.verifyTerminal,
      verifyRegistryRestoreAbortTerminal: deps.registryRestoreRecovery?.verifyAbortTerminal,
      verifySettledRegistryRestoreTerminal: deps.registryRestoreRecovery?.verifySettledTerminal });
  for (const job of rehydratedRestoreJobs) {
    const mounted = publications.get(job.id) ?? job;
    releaseFence.reviews.rehydrate(mounted, rehydratedRestoreLock);
    restoreJobs.set(job.id, mounted);
  }
  if (rehydratedRestoreLock) {
    const held = releaseFence.lookup(rehydratedRestoreLock.jobId);
    if (!held || held.selective) restoreLockState.activeJobId ??= rehydratedRestoreLock.jobId;
  } else if (publications.size === 1) {
    const id = publications.keys().next().value;
    if (!releaseFence.lookup(id)) restoreLockState.activeJobId ??= id;
  }

  const restoreReload = createRestoreReloadGuard(deps, restoreStagingDir, restoreJobs);
  return { restoreStagingDir, parseRestoreJobUpload, restoreApplyEngine, restoreJobs, restoreLockState, restoreReload, releaseFence };
}

// Wire restore handlers and expose the same state to composition/tests.
function attachRestoreJobRoutes(router, deps, restoreState) {
  const { fs, crypto, notesDir, registryFile, buildRestorePreview, readBackupManifest, loadRegistry, saveRegistry, mutateRegistryDurably, getRegistryTerrariums, getTerrariumPathsStrict, cameraConfigurationValidation, RestorePreviewError, logger, env, setIntervalFn, nowFn, installationTimezone, evergreenCutover, protectedResidentProfileGroup, generateBaselineMarkdown, persistBaseline, protectedRestoreApply, protectedRestoreFault } = deps;
  const { restoreStagingDir, parseRestoreJobUpload, restoreApplyEngine, restoreJobs, restoreLockState } = restoreState;
  const { cleanupRestoreJobs, restoreJobCleanupTimer, restoreApplyInFlight, restoreOperationInFlight } = registerRestoreJobRoutes(router, {
    restoreReload: restoreState.restoreReload,
    releaseFence: restoreState.releaseFence,
    acquireRestoreFenceFn: deps.acquireRestoreFenceFn,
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
    registryRestoreRecovery: deps.registryRestoreRecovery,
    confirmOrdinaryRegistryPublication: deps.confirmOrdinaryRegistryPublication,
    mutateRestoreRegistryDurably: deps.mutateRestoreRegistryDurably,
    resumeRestoreRegistryPublication: deps.resumeRestoreRegistryPublication,
    verifyCompletedRestoreRegistryPublication: deps.verifyCompletedRestoreRegistryPublication,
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
    backupKeys: deps.backupKeys,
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
    if (restoreLockState.activeJobId || restoreApplyInFlight.size || restoreState.releaseFence.running() || restoreState.releaseFence.blocker() ||
        [...restoreJobs.values()].some(job => ['applying', 'interrupted', 'aborting'].includes(job.status))) return true;
    // Strict metadata probe: absent is only ENOENT. Even an unreadable/corrupt
    // durable lock fences reads; readRestoreLock's legacy null-on-corrupt is not absence.
    try { fs.lstatSync(restoreLockPath(restoreStagingDir)); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
}

function initializeBackupExportStaging({ env, notesDir, fs: fsImpl = require('node:fs'), path,
  nowFn = Date.now, backupExportJobs = new Map(), managedExportStagingFactory,
  backupExportArtifacts = null, destinationJournal = null }) {
  const artifacts = backupExportArtifacts || createBackupExportArtifacts({ env, notesDir, fs: fsImpl, path,
    nowFn, backupExportJobs, managedExportStagingFactory, destinationJournal });
  artifacts.initialize();
  return { exportStagingDir: artifacts.exportStagingDir, managedExportStaging: artifacts.managedExportStaging,
    backupExportArtifacts: artifacts };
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
function attemptExportJobCleanup(job, logger, { isSourcePreserved = () => false } = {}) {
  try { if (isSourcePreserved(job.id) !== false) return false; }
  catch (_) { return false; }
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
  backupExportJobs, backupExportState, backupExportCleanupTimer, cleanupBackupExportJobs, exportStagingDir,
  managedExportStaging, backupExportArtifacts
}) {
  router.backupExportJobs = backupExportJobs;
  router.backupExportState = backupExportState;
  router.backupExportCleanupTimer = backupExportCleanupTimer;
  router.cleanupBackupExportJobs = cleanupBackupExportJobs;
  router.backupExportStagingDir = exportStagingDir;
  router.managedExportStaging = managedExportStaging;
  router.backupExportArtifacts = backupExportArtifacts;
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

function sanitizeRegistryPointer(pointer) {
  // A JSON pointer is structural metadata, not a value; admit only bounded `~0`/`~1`-escaped segments.
  if (typeof pointer !== 'string' || pointer.length > 512) return null;
  if (pointer !== '' && !/^(?:\/(?:[^/~]|~0|~1)*)*$/.test(pointer)) return null;
  return pointer;
}

function backupExportJobFailure(err) {
  if (isBackupExportDiskFullError(err)) {
    return { code: 'BACKUP_EXPORT_DISK_FULL', message: 'Backup export failed because the disk is full.' };
  }
  // Preserve measured details from the aggregate wrapper or its cause without conflating
  // uncompressed capture bytes with the compressed archive-size limit.
  const source = (err && typeof err.details === 'object' && err.details) ||
    (err && err.cause && typeof err.cause.details === 'object' ? err.cause.details : null) || {};
  if (err?.code === 'BACKUP_V2_LIMIT_EXCEEDED' || err?.cause?.code === 'BACKUP_V2_LIMIT_EXCEEDED') {
    const details = {
      total_bytes: Number.isSafeInteger(source.total_bytes) ? source.total_bytes : 0,
      category_totals: typeof source.category_totals === 'object' && source.category_totals ? { ...source.category_totals } : {},
      terrarium_totals: typeof source.terrarium_totals === 'object' && source.terrarium_totals ? { ...source.terrarium_totals } : {}
    };
    if (Number.isSafeInteger(source.archive_bytes)) details.archive_bytes = source.archive_bytes;
    const limit = typeof (err.limit || err.cause?.limit) === 'string' ? (err.limit || err.cause.limit) : null;
    const result = { code: 'BACKUP_V2_LIMIT_EXCEEDED',
      message: err.message || 'Backup selection exceeds archive limits.', details };
    if (limit) result.limit = limit;
    return result;
  }
  if (err?.code === 'REGISTRY_NUMBER_NOT_REPRESENTABLE') {
    const pointer = sanitizeRegistryPointer(err.pointer);
    return { code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE',
      message: 'A registry number cannot be restored without changing its value.',
      ...(pointer !== null ? { pointer } : {}) };
  }
  return { code: 'BACKUP_EXPORT_FAILED', message: 'Failed to create backup archive.' };
}

function markExportJobAccountingUncertain(job, archive, readyPath, now) {
  job.status = 'failed';
  job.phase = 'failed';
  job.currentItem = null;
  job.path = typeof archive?.path === 'string' ? archive.path : readyPath;
  job.sha256 = typeof archive?.sha256 === 'string' ? archive.sha256 : null;
  if (Number.isSafeInteger(archive?.size) && archive.size >= 0) {
    job.bytes = { ...job.bytes, archive: archive.size };
  }
  job.error = {
    code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN',
    message: 'Encrypted backup creation completed, but key accounting is uncertain. Download is withheld.'
  };
  job.preserveArtifactEvidence = true;
  job.pendingCleanupPaths = [];
  job.finishedAt = now;
}

function markExportJobCompletionUncertain(job, archive, readyPath, now) {
  job.status = 'failed';
  job.phase = 'failed';
  job.currentItem = null;
  job.path = typeof archive?.path === 'string' ? archive.path : readyPath;
  job.sha256 = typeof archive?.sha256 === 'string' ? archive.sha256 : null;
  if (Number.isSafeInteger(archive?.size) && archive.size >= 0) job.bytes = { ...job.bytes, archive: archive.size };
  job.error = { code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN',
    message: 'Encrypted backup completion could not be durably verified. Download is withheld.' };
  job.preserveArtifactEvidence = true;
  job.pendingCleanupPaths = [];
  job.finishedAt = now;
}

function markExportJobPreservedFailure(job, err, failureClassifier, artifactPath, now) {
  const pf = err?.preflight || err?.cause?.preflight;
  if (pf) job.preflight = pf;
  job.status = 'failed';
  job.phase = 'failed';
  job.currentItem = null;
  job.path = artifactPath;
  job.error = failureClassifier(err);
  job.preserveArtifactEvidence = true;
  job.pendingCleanupPaths = [];
  job.finishedAt = now;
}

function serializeBackupExportJob(job, nowFn = Date.now) {
  const result = {
    job_id: job.id,
    status: job.status,
    phase: job.phase,
    counts: job.counts,
    bytes: job.bytes,
    current_item: job.currentItem,
    excluded_roots: job.excludedRoots,
    elapsed_ms: Math.max(0, (job.finishedAt || nowFn()) - job.createdAt),
    error: job.error
  };
  if ((job.status === 'ready' || job.status === 'downloaded') && job.phase === job.status &&
      Number.isSafeInteger(job.finishedAt) &&
      typeof job.sha256 === 'string' && /^[0-9a-f]{64}$/.test(job.sha256)) {
    result.sha256 = job.sha256;
  }
  if (job.archiveScope) Object.assign(result, { archive_scope: job.archiveScope, subject: job.subject, omissions: job.omissions });
  if (job.archiveScope === 'selective') {
    if (job.selection) result.selection = job.selection;
    if (job.categories) result.categories = job.categories;
    if (job.exclusionsSummary) result.exclusions_summary = job.exclusionsSummary;
    if (job.unclassifiedCounts) result.unclassified_counts = job.unclassifiedCounts;
    if (job.preflight) result.preflight = job.preflight;
    if (job.encryption) result.encryption = job.encryption;
  }
  return result;
}

module.exports = {
  createBackupExportJob,
  updateBackupExportJobProgress,
  isBackupExportJobActive,
  initializeRestoreJobsInfrastructure,
  attachRestoreJobRoutes,
  initializeBackupExportStaging,
  createExportDispatcher,
  pendingExportCleanupPathsForFailure,
  attemptExportJobCleanup,
  startBackupExportCleanupTimer,
  attachBackupExportProperties,
  markExportJobFailed,
  markExportJobAccountingUncertain,
  serializeBackupExportJob,
  backupExportJobFailure,
  markExportJobCompletionUncertain,
  markExportJobPreservedFailure
};
