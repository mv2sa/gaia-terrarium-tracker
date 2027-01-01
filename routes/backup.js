'use strict';

const { baselineWriteTerrariumIds } = require('../lib/restore-lifecycle-adapter');
const { careSnapshots, isCareRestoreValidationError } = require('../lib/resident-care-backup');

const express = require('express');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { parseSelectionRequest } = require('../lib/backup-v2-selection');
const { createBackupExportOptionsHandler } = require('./backup/export-options');
const {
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
  markExportJobCompletionUncertain,
  markExportJobPreservedFailure,
  serializeBackupExportJob: serializeBackupExportJobRecord,
  backupExportJobFailure,
  createBackupExportJob,
  updateBackupExportJobProgress,
  isBackupExportJobActive
} = require('./backup/helpers');
const {
  parseManagedExportRequest,
  detachedSelectionMatches,
  createManagedExportArchive,
  isBackupKeyAccountingUncertain,
  managedSelectionFailure
} = require('./backup/managed-export');
const {
  exportJobFilePaths,
  unlinkExportJobFile
} = require('../lib/backup-export-jobs');
const { restoreLegacyPathRewritesFromRequest } = require('../lib/restore-apply');
const {
  readRestoreLock,
  restoreLockPath
} = require('../lib/restore-jobs');
const { registerBackupOperation, applyRegistryPlan, registryEntryMatches } = require('../lib/restore-job-routes');
const { acquireRestoreStagingSharedFenceAsync } = require('../lib/backup-retention-fences');
const { classifyRestoreManifest } = require('../lib/restore-protected-preview');
const { buildKeeperContinuityArchiveForEvents } = require('../lib/continuity-archive');

const EXPORT_CONFLICT_ERROR = 'Another backup is running. Try again when it finishes.';
const NO_STORE_CACHE_CONTROL = 'no-store, no-cache, must-revalidate';

function sameStringSet(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  const expectedSet = new Set(expected);
  return expectedSet.size === expected.length && new Set(actual).size === actual.length && actual.every(item => expectedSet.has(item));
}

function assertManifestMatchesSelectionPlan(manifest, selectionPlan) {
  if (manifest?.version !== 2 || manifest.archive_scope !== 'selective') {
    throw Object.assign(new Error('Backup archive scope did not match requested selective export.'), {
      code: 'BACKUP_EXPORT_SELECTION_MISMATCH'
    });
  }
  if (!sameStringSet(manifest.selection?.terrariums, selectionPlan.terrariums) ||
      !sameStringSet(manifest.selection?.categories, selectionPlan.categories)) {
    throw Object.assign(new Error('Backup archive selection did not match requested export.'), {
      code: 'BACKUP_EXPORT_SELECTION_MISMATCH'
    });
  }
}

function createBackupRouter(deps) {
  const {
    fs,
    crypto,
    notesDir,
    parseRestoreArchiveUpload,
    createBackupArchive,
    createBackupArchiveToFile: createExportArchiveFile = createBackupArchiveToFile,
    decodeBackupBase64,
    readBackupManifest,
    buildRestorePreview,
    RestorePreviewError,
    loadRegistry,
    saveRegistry,
    mutateRegistryDurably,
    getRegistryTerrariums,
    cameraConfigurationValidation,
    backupExportJobs,
    backupExportState,
    env,
    logger,
    setImmediateFn,
    setIntervalFn,
    nowFn,
    dateFactory,
    runtimeLifecycle,
    protectedResidentProfileGroup,
    createProtectedResidentArchive: injectedProtectedArchive,
    continuityService: injectedContinuityService,
    authorizeOwner = null,
    sensorRecoveryConfig = null
  } = deps;
  const backupKeys = deps.backupKeys;
  const serializeBackupExportJob = job => serializeBackupExportJobRecord(job, nowFn);
  const continuityService = injectedContinuityService || deps.keeperContinuityService;
  const createProtectedArchive = injectedProtectedArchive || protectedResidentProfileGroup?.exportService?.createArchive;
  // Server-composed sensor-authority recovery capability. Only a real, operational configuration
  // exposes the reserved `sensor_authority` category or a trusted recovery port; absent config keeps
  // the default-off baseline exactly (category unavailable, apply fails closed).
  const sensorAuthorityAvailable = Boolean(
    sensorRecoveryConfig?.archiveEnabled && sensorRecoveryConfig?.recoveryPort && sensorRecoveryConfig?.sourceOperational
  );
  const router = (deps.createRouter || express.Router)();
  const operation = (method, route, ...handlers) => registerBackupOperation(router, method, route, runtimeLifecycle, ...handlers);
  const dispatchExport = createExportDispatcher({ runtimeLifecycle, setImmediateFn, logger });
  const { exportStagingDir, managedExportStaging, backupExportArtifacts } = initializeBackupExportStaging({
    env, notesDir, fs, path: deps.path, nowFn, backupExportJobs,
    managedExportStagingFactory: deps.managedExportStagingFactory,
    backupExportArtifacts: deps.backupExportArtifacts,
    destinationJournal: deps.backupDestinationJournal
  });

  const restoreState = initializeRestoreJobsInfrastructure(deps, { notesDir });
  const { restoreStagingDir, restoreApplyEngine, restoreLockState, restoreReload } = restoreState;

  function backupExportJobTtlMs() {
    const configured = Number(env.BACKUP_EXPORT_JOB_TTL_MS);
    return Number.isFinite(configured) && configured >= 0 ? configured : 15 * 60 * 1000;
  }

  async function hasBackupExportAuthority(req) {
    const demoScope = req.tPaths?.demo === true;
    if (demoScope) return false;
    if (!req.auth?.user) return true;
    if (typeof authorizeOwner !== 'function') return false;
    return Boolean(await authorizeOwner(req));
  }

  function cleanupBackupExportJobs(now = nowFn()) {
    const ttlMs = backupExportJobTtlMs();
    for (const [id, job] of backupExportJobs.entries()) {
      if (backupExportArtifacts.isSourcePreserved(id)) continue;
      if (job.preserveArtifactEvidence) continue;
      if (job.downloadStream) continue;
      if (isBackupExportJobActive(job.phase)) continue;
      if (job.finishedAt === null || now - job.finishedAt < ttlMs) continue;
      let readyCleanupOk = true;
      if (job.managedExport && job.path) {
        try {
          if (!managedExportStaging.cleanupJob(job.id)) {
            markExportJobCompletionUncertain(job, { path: job.path, sha256: job.sha256,
              size: job.bytes?.archive }, job.path, now);
            readyCleanupOk = false;
          }
        } catch (_) {
          logger.error('[backup/export/jobs] Managed archive cleanup remains uncertain.');
          markExportJobCompletionUncertain(job, { path: job.path, sha256: job.sha256,
            size: job.bytes?.archive }, job.path, now);
          readyCleanupOk = false;
        }
      } else if (job.path && !job.managedExport) {
        try {
          unlinkExportJobFile(job.path);
        } catch (err) {
          logger.error('[backup/export/jobs] Failed to delete a stale export archive:', err.message);
          readyCleanupOk = false;
        }
      }
      // Also retry any tmp/ready/scratch cleanup a prior failed run of this same job could not
      // finish (see attemptExportJobCleanup() below). The Map entry -- and every path it still
      // references -- is only ever deleted once *both* this ready-path unlink and every pending
      // cleanup target have actually succeeded, so nothing on disk is silently abandoned and the
      // next timer tick keeps retrying exactly what is still left.
       const pendingCleanupOk = job.managedExport ? true : attemptExportJobCleanup(job, logger,
         { isSourcePreserved: backupExportArtifacts.isSourcePreserved });
      if (!readyCleanupOk || !pendingCleanupOk) continue;
      backupExportJobs.delete(id);
      if (backupExportState.activeJobId === id) backupExportState.activeJobId = null;
    }
    try {
      if (!managedExportStaging.cleanupExpired()) logger.error('[backup/export/jobs] Managed orphan cleanup remains uncertain.');
    } catch (_) { logger.error('[backup/export/jobs] Managed orphan cleanup remains uncertain.'); }
  }

  function activeBackupExportJob() {
    if (!backupExportState.activeJobId) return null;
    const job = backupExportJobs.get(backupExportState.activeJobId);
    if (job && isBackupExportJobActive(job.phase)) return job;
    backupExportState.activeJobId = null;
    return null;
  }

  async function runBackupExportJob(jobId, selectionPlan, managedExport) {
    const job = backupExportJobs.get(jobId);
    if (!job) return;
    job.startedAt = nowFn();
    const managedPaths = managedExport ? managedExport.paths : null;
    const { tmpPath, readyPath, scratchDir } = managedPaths || exportJobFilePaths(exportStagingDir, jobId);
    let archive;
    try {
      const archiveOptions = {
        notesDir,
        registry: loadRegistry(),
        selectionPlan,
        onProgress: event => updateBackupExportJobProgress(job, event),
        tmpPath,
        destPath: readyPath,
        scratchDir,
        // Threaded only when composition assembled a real, operational capability. The provider is
        // the machine-authority group's own G2 snapshot function (never cross-layer re-imported);
        // its registry/source-fingerprint context is resolved inside the exporter.
        ports: {
          ...(sensorAuthorityAvailable ? {
            sensorAuthorityArchiveEnabled: true,
            snapshotLogicalAuthorityForExport: sensorRecoveryConfig.snapshotProvider
          } : {}),
          ...(deps.effectiveUid ? { effectiveUid: deps.effectiveUid } : {})
        }
      };
      if (managedExport) {
        await createManagedExportArchive({
          backupKeys,
          authority: managedExport.authority,
          selection: managedExport.selection,
          expectedSelection: managedExport.expectedSelection,
          jobId,
          createExportArchiveFile,
          options: archiveOptions,
          captureArchive: result => { archive = result; },
          publishCompletion: result => {
            // Let key accounting settle before accepting any manifest. Even on an incomplete
            // producer result its uncertainty must preserve the managed evidence for recovery.
            assertManifestMatchesSelectionPlan(result?.manifest, selectionPlan);
            return managedExportStaging.publishCompletion({
              jobId, selection: managedExport.selection, archive: result, completedAt: nowFn()
            });
          }
        });
      } else {
        archive = await createExportArchiveFile(archiveOptions);
        assertManifestMatchesSelectionPlan(archive?.manifest, selectionPlan);
      }
      backupExportArtifacts.registerSettled(job, archive);
      job.status = 'ready';
      job.phase = 'ready';
      job.currentItem = null;
      job.path = archive.path;
      job.sha256 = archive.sha256;
      job.bytes = { ...job.bytes, archive: archive.size };
      job.filename = `terrarium-tracker-backup-${dateFactory().toISOString().replace(/[:.]/g, '-')}.zip`;
      job.finishedAt = nowFn();
      if (archive?.preflight) job.preflight = archive.preflight;
      if (archive?.manifest) {
        if (archive.manifest.archive_scope) job.archiveScope = archive.manifest.archive_scope;
        if (archive.manifest.selection) job.selection = archive.manifest.selection;
        if (archive.manifest.categories) job.categories = archive.manifest.categories;
        if (archive.manifest.omissions) job.omissions = archive.manifest.omissions;
        if (archive.manifest.exclusions_summary) job.exclusionsSummary = archive.manifest.exclusions_summary;
        const unclassified_counts = { oversize: 0, invalid_utf8: 0, unparseable: 0 };
        for (const file of (archive.manifest.files || [])) {
          if (file.candidate_filter?.unclassified) {
            for (const key of ['oversize', 'invalid_utf8', 'unparseable']) {
              unclassified_counts[key] += file.candidate_filter.unclassified[key] || 0;
            }
          }
        }
        job.unclassifiedCounts = unclassified_counts;
      }
    } catch (err) {
      if (managedExport && isBackupKeyAccountingUncertain(err)) {
        logger.error('[backup/export/jobs] Managed key accounting is uncertain; retaining encrypted archive evidence.');
        managedExportStaging.failJob(jobId, true);
        markExportJobAccountingUncertain(job, archive, readyPath, nowFn());
      } else if (managedExport && err?.code === 'BACKUP_EXPORT_COMPLETION_UNCERTAIN') {
        logger.error('[backup/export/jobs] Managed backup completion is uncertain; retaining encrypted archive evidence.');
        managedExportStaging.failJob(jobId, true);
        markExportJobCompletionUncertain(job, archive, readyPath, nowFn());
      } else if (managedExport) {
        logger.error('[backup/export/jobs] Managed backup export failed safely.');
        const resourceUnsettled = err?.resourceUnsettled === true || err?.publicationPending === true ||
          Boolean(err?.backupExportOwnedTempPath || err?.backupExportOwnedArchivePath || err?.backupExportOwnedScratchDir);
        const settled = managedExportStaging.failJob(jobId, resourceUnsettled);
        if (settled) markExportJobFailed(job, err, backupExportJobFailure, nowFn());
        else markExportJobPreservedFailure(job, err, backupExportJobFailure, readyPath, nowFn());
      } else {
        logger.error('[backup/export/jobs] Failed to create backup archive:', err.message);
        job.pendingCleanupPaths = pendingExportCleanupPathsForFailure(err, tmpPath, readyPath, scratchDir);
        // Best-effort first attempt now; anything that still fails stays on job.pendingCleanupPaths
        // for cleanupBackupExportJobs() to retry once this job is past its TTL (see above). Either
        // way, cleanup outcome never blocks reaching terminal 'failed' status below.
        attemptExportJobCleanup(job, logger, { isSourcePreserved: backupExportArtifacts.isSourcePreserved });
        markExportJobFailed(job, err, backupExportJobFailure, nowFn());
      }
    } finally {
      if (backupExportState.activeJobId === jobId) backupExportState.activeJobId = null;
      cleanupBackupExportJobs();
    }
  }

  async function runProtectedBackupExportJob(jobId, request) {
    const job = backupExportJobs.get(jobId);
    if (!job) return;
    job.startedAt = nowFn();
    const { tmpPath, readyPath, scratchDir } = exportJobFilePaths(exportStagingDir, jobId);
    try {
      const generatedAt = dateFactory().toISOString();
      const archive = await createProtectedArchive({
        profileService: protectedResidentProfileGroup.profileService,
        mediaService: protectedResidentProfileGroup.mediaService,
        terrariumId: request.terrarium_id,
        residentId: request.resident_id,
        expectedRevision: request.expected_revision,
        mediaIds: request.media_ids,
        onProgress: event => updateBackupExportJobProgress(job, event),
        tmpPath,
        destPath: readyPath,
        scratchDir,
        generatedAt
      });
      job.status = 'ready';
      job.phase = 'ready';
      job.currentItem = null;
      job.path = archive.path;
      job.sha256 = archive.sha256;
      job.bytes = { ...job.bytes, archive: archive.size };
      job.subject = archive.subject;
      job.omissions = archive.omissions;
      job.filename = `terrarium-tracker-protected-resident-profile-${request.terrarium_id}-${request.resident_id}-${generatedAt.replace(/[:.]/g, '-')}.zip`;
      job.finishedAt = nowFn();
    } catch (error) {
      logger.error('[backup/export/jobs/protected-resident-profile] Failed to create protected archive:', error.message);
      job.pendingCleanupPaths = pendingExportCleanupPathsForFailure(error, tmpPath, readyPath, scratchDir);
      attemptExportJobCleanup(job, logger, { isSourcePreserved: backupExportArtifacts.isSourcePreserved });
      job.status = 'failed';
      job.phase = 'failed';
      job.currentItem = null;
      job.path = null;
      job.error = error.code === 'PROFILE_REVISION_CONFLICT'
        ? { code: error.code, message: 'The saved profile changed. Reopen it and review the current version before exporting.' }
        : backupExportJobFailure(error);
      job.finishedAt = nowFn();
    } finally {
      if (backupExportState.activeJobId === jobId) backupExportState.activeJobId = null;
      cleanupBackupExportJobs();
    }
  }


  const backupExportCleanupTimer = startBackupExportCleanupTimer({ setIntervalFn, cleanupBackupExportJobs, runtimeLifecycle, logger });
  runtimeLifecycle?.registerProducer('backup:export-cleanup-timer', () => (deps.clearIntervalFn || clearInterval)(backupExportCleanupTimer));
  runtimeLifecycle?.registerCancellation('backup:downloads', () => {
    for (const job of backupExportJobs.values()) job.downloadStream?.destroy();
  });
  runtimeLifecycle?.registerResource('backup:export-cleanup', () => {
    cleanupBackupExportJobs(Infinity);
    for (const jobId of backupExportJobs.keys()) {
      if (backupExportArtifacts.canRetainSourceAtShutdown(jobId) !== true) {
        throw new Error('Backup export cleanup remains incomplete');
      }
    }
  });

  operation('post', '/api/backup/export/jobs', async (req, res) => {
    if (!await hasBackupExportAuthority(req)) {
      return res.status(403).json({ error: 'Owner authorization is required.', code: 'OWNER_AUTHORITY_REQUIRED' });
    }
    const managedRequest = parseManagedExportRequest(req.body);
    if (!managedRequest.ok) {
      return res.status(400).json({ error: 'Invalid managed backup encryption selection.', code: managedRequest.code });
    }
    const parseResult = parseSelectionRequest(managedRequest.selectionBody, loadRegistry(), { sensorAuthorityArchiveEnabled: sensorAuthorityAvailable });
    if (!parseResult.ok) {
      return res.status(400).json({ error: 'Invalid backup selection request.', code: parseResult.code });
    }
    const selectionPlan = parseResult.selection;
    let managedExport = null;
    if (managedRequest.encryption) {
      try { managedExportStaging.assertAvailable(); }
      catch (_) {
        return res.status(503).json({ error: 'Managed backup completion is uncertain; new encrypted exports are fenced.',
          code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' });
      }
      if (!backupKeys || typeof backupKeys.selectExport !== 'function') {
        return res.status(503).json({ error: 'Managed backup encryption is not available on this installation.', code: 'BACKUP_KEY_MANAGEMENT_UNAVAILABLE' });
      }
      try {
        const selected = await backupKeys.selectExport(req, managedRequest.encryption);
        if (!selected || typeof selected !== 'object' || Array.isArray(selected) ||
            !Object.hasOwn(selected, 'authority') || selected.authority === undefined || selected.authority === null ||
            !detachedSelectionMatches(selected.selection, managedRequest.encryption)) {
          return res.status(409).json({ error: 'The selected managed backup key is not available for encryption.', code: 'BACKUP_KEY_SELECTION_UNAVAILABLE' });
        }
        managedExport = {
          authority: selected.authority,
          selection: { ...selected.selection },
          expectedSelection: managedRequest.encryption
        };
      } catch (error) {
        const failure = managedSelectionFailure(error);
        return res.status(failure.status).json(failure.body);
      }
    }
    cleanupBackupExportJobs();
    const active = activeBackupExportJob();
    if (active) {
      return res.status(409).json({
        error: EXPORT_CONFLICT_ERROR,
        code: 'BACKUP_EXPORT_JOB_ACTIVE',
        active_job_id: active.id
      });
    }
    const job = createBackupExportJob(crypto, nowFn);
    job.archiveScope = 'selective';
    job.selection = selectionPlan;
    if (managedExport) {
      try {
        managedExport.paths = managedExportStaging.reserve(job.id, managedExport.selection);
      } catch (_) {
        return res.status(503).json({ error: 'Managed backup completion is uncertain; new encrypted exports are fenced.',
          code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' });
      }
      job.managedExport = true;
      job.encryption = managedExport.selection;
    }
    backupExportJobs.set(job.id, job);
    backupExportState.activeJobId = job.id;
    dispatchExport(() => runBackupExportJob(job.id, selectionPlan, managedExport));
    return res.status(202).json(serializeBackupExportJob(job));
  });

  operation('get', '/api/backup/export/options', createBackupExportOptionsHandler({
    loadRegistry, sensorAuthorityAvailable, exportStagingDir, fs, dateFactory,
    effectiveUid: deps.effectiveUid, backupHealth: deps.backupHealth,
    authorizeBackupHealth: deps.authorizeBackupHealth
  }));

  operation('post', '/api/backup/export/jobs/protected-resident-profile', (req, res) => {
    const body = req.body;
    const keys = ['terrarium_id', 'resident_id', 'expected_revision', 'media_ids', 'sensitive_media_acknowledged'];
    if (!protectedResidentProfileGroup?.profileService || !protectedResidentProfileGroup?.mediaService ||
        !body || Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key)) ||
        (body.expected_revision !== null && (typeof body.expected_revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.expected_revision))) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(body.terrarium_id || '') || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(body.resident_id || '') ||
        body.sensitive_media_acknowledged !== true || !Array.isArray(body.media_ids) || body.media_ids.length > 4 ||
        new Set(body.media_ids).size !== body.media_ids.length || body.media_ids.some(id => !/^resident-reference:(profile|head|body|side)$/.test(id))) {
      return res.status(400).json({ code: 'PROTECTED_EXPORT_REQUEST_INVALID', error: 'Invalid protected export request.' });
    }
    cleanupBackupExportJobs();
    const active = activeBackupExportJob();
    if (active) return res.status(409).json({ code: 'BACKUP_EXPORT_JOB_ACTIVE', error: EXPORT_CONFLICT_ERROR, active_job_id: active.id });
    const job = createBackupExportJob(crypto, nowFn);
    job.archiveScope = 'protected_resident_profile';
    job.subject = { terrarium_id: body.terrarium_id, resident_id: body.resident_id, source_context_epoch: null };
    job.omissions = [];
    backupExportJobs.set(job.id, job); backupExportState.activeJobId = job.id;
    dispatchExport(() => runProtectedBackupExportJob(job.id, body));
    return res.status(202).json(serializeBackupExportJob(job));
  });

  async function continuityExportHandler(req, res, next) {
    if (typeof authorizeOwner !== 'function') return res.status(403).json({ error: 'Owner authorization is required.', code: 'OWNER_AUTHORITY_REQUIRED' });
    const authorized = await authorizeOwner(req);
    if (!authorized) return res.status(403).json({ error: 'Owner authorization is required.', code: 'OWNER_AUTHORITY_REQUIRED' });
    const body = req.body;
    const ids = body?.event_ids;
    if (!continuityService || !Array.isArray(ids) || ids.length > 10000 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string')) {
      return res.status(400).json({ error: 'Explicit unique keeper continuity event IDs are required.', code: 'KEEPER_CONTINUITY_EXPORT_IDS_INVALID' });
    }
    cleanupBackupExportJobs();
    if (activeBackupExportJob()) return res.status(409).json({ code: 'BACKUP_EXPORT_JOB_ACTIVE', error: EXPORT_CONFLICT_ERROR });
    const job = createBackupExportJob(crypto, nowFn);
    job.archiveScope = 'keeper_continuity';
    job.subject = { event_count: ids.length };
    backupExportJobs.set(job.id, job); backupExportState.activeJobId = job.id;
    dispatchExport(async () => {
      const { tmpPath, readyPath, scratchDir } = exportJobFilePaths(exportStagingDir, job.id);
      try {
        const archive = await buildKeeperContinuityArchiveForEvents({ continuityService, eventIds: ids, generatedAt: dateFactory().toISOString() });
        fs.writeFileSync(tmpPath, archive.buffer, { flag: 'wx', mode: 0o600 });
        fs.renameSync(tmpPath, readyPath);
        job.status = 'ready'; job.phase = 'ready'; job.path = readyPath; job.sha256 = archive.sha256;
        job.bytes.archive = archive.buffer.length; job.filename = `terrarium-tracker-keeper-continuity-${dateFactory().toISOString().replace(/[:.]/g, '-')}.zip`; job.finishedAt = nowFn();
      } catch (error) {
        job.status = 'failed'; job.phase = 'failed'; job.error = { code: error.code || 'BACKUP_EXPORT_FAILED', message: error.message }; job.finishedAt = nowFn();
        job.pendingCleanupPaths = pendingExportCleanupPathsForFailure(error, tmpPath, readyPath, scratchDir);
        attemptExportJobCleanup(job, logger, { isSourcePreserved: backupExportArtifacts.isSourcePreserved });
      } finally {
        if (backupExportState.activeJobId === job.id) backupExportState.activeJobId = null;
        cleanupBackupExportJobs();
      }
    });
    return res.status(202).json(serializeBackupExportJob(job));
  }
  operation('post', '/api/backup/export/jobs/keeper-continuity', (req, res, next) => continuityExportHandler(req, res, next).catch(next));
  operation('post', '/api/backup/export/keeper-continuity', (req, res, next) => continuityExportHandler(req, res, next).catch(next));

  router.get('/api/backup/export/jobs/:id', (req, res) => {
    res.setHeader('Cache-Control', NO_STORE_CACHE_CONTROL);
    cleanupBackupExportJobs();
    const job = backupExportJobs.get(String(req.params.id));
    if (!job) {
      return res.status(404).json({ error: 'Backup export job not found.', code: 'BACKUP_EXPORT_JOB_NOT_FOUND' });
    }
    return res.json(serializeBackupExportJob(job));
  });

  operation('get', '/api/backup/export/jobs/:id/download', async (req, res) => {
    res.setHeader('Cache-Control', NO_STORE_CACHE_CONTROL);
    cleanupBackupExportJobs();
    const job = backupExportJobs.get(String(req.params.id));
    if (!job) {
      return res.status(404).json({ error: 'Backup export job not found.', code: 'BACKUP_EXPORT_JOB_NOT_FOUND' });
    }
    if (job.status !== 'ready' || typeof job.path !== 'string') {
      return res.status(409).json({
        error: 'Backup export job is not ready for download.',
        code: 'BACKUP_EXPORT_JOB_NOT_READY',
        job: serializeBackupExportJob(job)
      });
    }
    let managedDownloadHeld = false;
    if (job.managedExport) {
      try {
        managedExportStaging.acquireDownload(job.id, job.encryption);
        managedDownloadHeld = true;
      } catch (_) {
        return res.status(503).json({ error: 'Managed backup completion is uncertain; download is withheld.',
          code: 'BACKUP_EXPORT_COMPLETION_UNCERTAIN' });
      }
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${job.filename}"`);
    res.setHeader('X-Backup-SHA256', job.sha256);
    job.status = 'downloaded';
    job.phase = 'downloaded';
    let stream;
    try { stream = fs.createReadStream(job.path); }
    catch (error) {
      if (managedDownloadHeld) managedExportStaging.releaseDownload(job.id);
      throw error;
    }
      let closeDownload;
    const closed = new Promise(resolve => { closeDownload = resolve; });
    const disconnect = () => stream.destroy();
      job.downloadStream = stream;
      res.once('close', disconnect);
      stream.once('close', () => {
        delete job.downloadStream;
      res.removeListener('close', disconnect);
      if (managedDownloadHeld) managedExportStaging.releaseDownload(job.id);
      closeDownload();
    });
    stream.on('error', err => {
      logger.error('[backup/export/jobs] Failed to stream backup export archive:', err.message);
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'application/json');
        res.removeHeader('Content-Disposition');
        res.status(500).json({ error: 'Failed to read backup export archive.', code: 'BACKUP_EXPORT_DOWNLOAD_FAILED' });
      } else {
        res.destroy(err);
      }
    });
    try { stream.pipe(res); }
    catch (error) { stream.destroy(); throw error; }
    finally { await closed; }
  });

  operation('get', '/api/backup/export', async (req, res) => {
    try {
      const archive = await createBackupArchive({
        notesDir,
        registry: loadRegistry()
      });
      const filename = `terrarium-tracker-backup-${dateFactory().toISOString().replace(/[:.]/g, '-')}.zip`;
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Backup-SHA256', archive.sha256);
      res.send(archive.buffer);
    } catch (err) {
      logger.error('[backup/export] Failed to create backup archive:', err.message);
      res.status(500).json({ error: 'Failed to create backup archive.', code: 'BACKUP_EXPORT_FAILED' });
    }
  });

  function restoreArchiveBufferFromRequest(req) {
    if (req.file && Buffer.isBuffer(req.file.buffer)) return req.file.buffer;
    return decodeBackupBase64(req.body?.archiveBase64);
  }

  // Legacy two-upload care restores bind confirmation to the server's original
  // preimages and archive bytes; the upload-once job path persists these instead.
  const carePreviews = new Map();
  operation('post', '/api/backup/restore/dry-run', parseRestoreArchiveUpload, async (req, res) => {
    try {
      const buffer = restoreArchiveBufferFromRequest(req);
      const detected = await classifyRestoreManifest(buffer);
      if (detected.kind === 'protected') return res.status(409).json({ error: 'Protected resident restores require an upload-once restore job.', code: 'PROTECTED_RESTORE_JOB_REQUIRED' });
      if (detected.kind === 'selective') return res.status(409).json({ error: 'Selective v2 backup archives require an upload-once restore job.', code: 'SELECTIVE_RESTORE_JOB_REQUIRED' });
      /* istanbul ignore next -- unsupported classification always carries its strict validator error code. */
      if (detected.kind === 'unsupported') return res.status(409).json({ error: 'Backup manifest is unsupported.', code: detected.code || 'UNSUPPORTED_MANIFEST' });
      const preview = await buildRestorePreview({
        buffer,
        notesDir,
        existingRegistry: loadRegistry()
      });
      const snapshots = careSnapshots(preview.files);
      if (Object.keys(snapshots).length) {
        const token = crypto.randomUUID();
        if (carePreviews.size >= 100) carePreviews.delete(carePreviews.keys().next().value);
        carePreviews.set(token, { snapshots, hash: crypto.createHash('sha256').update(buffer).digest('hex'), at: dateFactory().getTime() });
        preview.care_preimage_token = token;
      }
      res.json(preview);
    } catch (err) {
      if (err instanceof RestorePreviewError || err.name === 'ProtectedRestorePreviewError' || err.name === 'ArchiveValidationError') {
        return res.status(err.status || (err.name === 'ProtectedRestorePreviewError' ? 409 : 400)).json({ error: err.message, code: err.code || 'RESTORE_PREVIEW_FAILED' });
      }
      logger.error('[backup/restore/dry-run] Failed to preview restore:', err.message);
      res.status(500).json({ error: 'Failed to preview restore archive.', code: 'RESTORE_PREVIEW_FAILED' });
    }
  });


  operation('post', '/api/backup/restore/apply', parseRestoreArchiveUpload, restoreReload.track(async (req, res) => {
    const requireJob = () => res.status(409).json({ code: 'RESTORE_JOB_REQUIRED', files_written: [], partial_apply: false,
      error: 'Start a fresh preview with an upload-once restore job so camera cleanup can be resumed safely.' });
    const mode = req.body?.mode || 'additive';
    if (!['additive', 'overwrite'].includes(mode)) {
      return res.status(400).json({ error: 'Restore mode must be additive or overwrite.', code: 'UNSUPPORTED_RESTORE_MODE' });
    }
    try {
      const buffer = restoreArchiveBufferFromRequest(req);
      const detected = await classifyRestoreManifest(buffer);
      if (detected.kind === 'protected') return res.status(409).json({ error: 'Protected resident restores require an upload-once restore job.', code: 'PROTECTED_RESTORE_JOB_REQUIRED' });
      if (detected.kind === 'selective') return res.status(409).json({ error: 'Selective v2 backup archives require an upload-once restore job.', code: 'SELECTIVE_RESTORE_JOB_REQUIRED' });
      /* istanbul ignore next -- unsupported classification always carries its strict validator error code. */
      if (detected.kind === 'unsupported') return res.status(409).json({ error: 'Backup manifest is unsupported.', code: detected.code || 'UNSUPPORTED_MANIFEST' });
    const readRestoreLockImpl = typeof deps.readRestoreLockFn === 'function' ? deps.readRestoreLockFn : readRestoreLock;
    const existingLock = readRestoreLockImpl(restoreLockPath(restoreStagingDir));
    const heldBy = restoreLockState.activeJobId || existingLock?.jobId || restoreState.releaseFence.running() || restoreState.releaseFence.blocker();
    if (heldBy) {
      return res.status(409).json({
        error: `A restore apply is already in progress or was interrupted (job ${heldBy}).`,
        code: 'RESTORE_LOCKED',
        held_by: heldBy
      });
    }
    // The legacy endpoint's archive exists only in this request's memory, so it cannot be
    // resumed after a process crash. It still participates in the router-wide in-process guard
    // and the shared kernel restoreStagingDir flock so it never races a durable BW-02 job apply,
    // another legacy apply, or confirmed BW-C15-b retention apply.
    let stagingFence;
    const acquireLegacyFence = typeof deps.acquireRestoreFenceFn === 'function'
      ? deps.acquireRestoreFenceFn : acquireRestoreStagingSharedFenceAsync;
    try { stagingFence = await acquireLegacyFence({ restoreStagingDir, fs, spawn: deps.spawn, spawnSync: deps.spawnSync }); }
    catch (fenceErr) {
      if (fenceErr?.code === 'RESTORE_LOCKED') {
        return res.status(409).json({ error: 'A backup retention apply is currently in progress.', code: 'RESTORE_LOCKED' });
      }
      return res.status(503).json({ error: 'Restore staging lock is unavailable.', code: 'RESTORE_FENCE_UNAVAILABLE' });
    }
    let postFenceLock;
    try {
      stagingFence.assertPlacement?.();
      postFenceLock = readRestoreLockImpl(restoreLockPath(restoreStagingDir));
    } catch (lockReadErr) {
      try { stagingFence.close(); } catch (_) { /* best effort */ }
      if (lockReadErr?.code === 'RESTORE_FENCE_UNAVAILABLE') {
        return res.status(503).json({ error: 'Restore staging lock is unavailable.', code: 'RESTORE_FENCE_UNAVAILABLE' });
      }
      throw lockReadErr;
    }
    const postFenceHeldBy = restoreLockState.activeJobId || postFenceLock?.jobId || restoreState.releaseFence.running() || restoreState.releaseFence.blocker();
    if (postFenceHeldBy) {
      try { stagingFence.close(); } catch (_) { /* best effort */ }
      return res.status(409).json({
        error: `A restore apply is already in progress or was interrupted (job ${postFenceHeldBy}).`,
        code: 'RESTORE_LOCKED',
        held_by: postFenceHeldBy
      });
    }
    const legacyRestoreId = `legacy-${crypto.randomUUID()}`;
    const relinquish = restoreState.releaseFence.claim(legacyRestoreId);
    restoreLockState.activeJobId = legacyRestoreId;
    let wroteFiles = false;
    let ordinaryWriteRefused = false;
    let publication = 'not-started';
    try {
      const existingRegistry = loadRegistry({ raw: true, strict: true });
      const preview = await buildRestorePreview({ buffer, notesDir, existingRegistry });
      let careFileSnapshots = careSnapshots(preview.files);
      if (req.body?.care_preimage_token !== undefined || Object.keys(careFileSnapshots).length) {
        const original = carePreviews.get(req.body?.care_preimage_token);
        const age = dateFactory().getTime() - original?.at;
        if (!original || !Number.isFinite(original.at) || !Number.isFinite(age) || age < 0 || age >= 15 * 60 * 1000 ||
            original.hash !== crypto.createHash('sha256').update(buffer).digest('hex')) {
          return res.status(409).json({ code: 'RESTORE_CARE_PREVIEW_REQUIRED', error: 'Preview this archive and confirm its care_preimage_token before restoring resident care files.' });
        }
        careFileSnapshots = original.snapshots;
      }
      const terrariumConflicts = preview.terrariums.filter(item => item.action === 'conflict');
      const fileConflicts = preview.files.filter(file => (mode === 'additive' && file.action === 'replace_conflict') || file.auth_protected);
      if ((mode === 'additive' && terrariumConflicts.length) || fileConflicts.length) {
        return res.status(409).json({
          error: 'Restore has conflicts. Use dry-run results and resolve them before applying.',
          code: 'RESTORE_CONFLICT',
          terrarium_conflicts: terrariumConflicts.map(item => item.id),
          file_conflicts: fileConflicts.map(item => item.path)
        });
      }

      const manifest = await readBackupManifest(buffer);
      const incomingRegistry = await restoreApplyEngine.restoreRegistryFromArchive(buffer, manifest, { logger });
      /* istanbul ignore next -- defensive guard preserved verbatim from pre-extraction server.js: restoreRegistryFromArchive always returns an array today, so the [] fallback is currently unreachable but retained to keep the animal-data restore path fail-safe. */
      const incomingTerrariums = Array.isArray(incomingRegistry.terrariums) ? incomingRegistry.terrariums : [];
      const merged = restoreApplyEngine.mergeRegistryForRestore(existingRegistry, incomingTerrariums, mode, incomingRegistry.default_terrarium);
      const cameraValidation = cameraConfigurationValidation(
        getRegistryTerrariums(existingRegistry),
        getRegistryTerrariums(merged.registry)
      );
      if (cameraValidation) {
        return res.status(cameraValidation.status).json(cameraValidation.body);
      }
      const writes = preview.files.filter(item => item.path !== 'notes/terrariums.json' && (item.action === 'write' || (mode === 'overwrite' && item.action === 'replace_conflict')));
      const legacyPathRewrites = restoreLegacyPathRewritesFromRequest(req);
      // Destination validation (including symlink rejection) is deliberately before the registry
      // transaction. The archive's terrariums.json is metadata, not an ordinary destination write.
      const preparedPlan = await restoreApplyEngine.preflightRestoreFiles({
        buffer, notesDir, writes, legacyPathRewrites, incomingTerrariums,
        requireBaselineFor: new Set(merged.created),
        migrationInstant: new Date().toISOString()
      });
      const canonicalRegistry = { ...merged.registry, terrariums: merged.registry.terrariums.map(item => {
        const entry = preparedPlan.entries[`notes/${item.id}/enclosure_baseline.json`];
        if (!entry) return item;
        const authority = JSON.parse(entry.buffer.toString('utf8'));
        const primary = authority.primary_resident_id && authority.residents.find(resident => resident.id === authority.primary_resident_id);
        const target = { ...item };
        if (primary) { target.resident = primary.name || primary.id; target.species = primary.species || ''; }
        else { delete target.resident; delete target.species; }
        return target;
      }) };
      const affectedIds = [...new Set(incomingTerrariums.map(item => item.id))];
      const registryPlan = {
        repairIds: affectedIds.sort(),
        expected: Object.fromEntries(affectedIds.map(id => [id, getRegistryTerrariums(existingRegistry).find(item => item.id === id) || null])),
        target: Object.fromEntries(affectedIds.map(id => [id, getRegistryTerrariums(canonicalRegistry).find(item => item.id === id)])),
        targetRegistry: canonicalRegistry,
        topLevel: {
          default_terrarium: { exists: Object.prototype.hasOwnProperty.call(existingRegistry, 'default_terrarium'), value: existingRegistry.default_terrarium },
          target: { default_terrarium: { exists: Object.prototype.hasOwnProperty.call(canonicalRegistry, 'default_terrarium'), value: canonicalRegistry.default_terrarium } }
        },
        publication: { completed: false }
      };
      const restoredEpochs = Object.fromEntries(incomingTerrariums.map(item => {
        const entry = preparedPlan.entries[`notes/${item.id}/enclosure_baseline.json`];
        let authority = null;
        try { authority = entry && JSON.parse(entry.buffer.toString('utf8')); } catch (_) { /* write path reports malformed input */ }
        return [item.id, authority?.context_epoch];
      }));
      const needsJob = () => deps.requireStagedCameraRestore?.({ created: merged.created, restoredEpochs, registryPlan });
      if (needsJob()) return requireJob();
      const registryChange = merged.created.length > 0 || merged.updated.length > 0;
      if (registryChange && typeof mutateRegistryDurably !== 'function' && deps.evergreenCutover?.baseline_migration === true) {
        return res.status(500).json({ code: 'RESTORE_APPLY_FAILED', files_written: [], partial_apply: false,
          error: 'Restore cannot safely publish the enclosure list. No files were restored.' });
      }
      const restoreAudit = restoreApplyEngine.createRestoreAudit(incomingTerrariums);
      let filesWritten;
      let legacyPathCorrections;
      await restoreApplyEngine.withOrderedRestoreApplyLocks({ terrariumIds: incomingTerrariums.map(item => item.id), baselineWriteIds: baselineWriteTerrariumIds(writes), incomingTerrariums, expectedRegistry: existingRegistry }, async ({ baselineLocksHeld }) => {
        restoreApplyEngine.validateCarePreimages({ notesDir, writes, careFileSnapshots, baselineLocksHeld });
        await restoreApplyEngine.validateCarePlan({ notesDir, writes, preparedPlan });
        if (needsJob()) throw Object.assign(new Error('Restore job required.'), { code: 'RESTORE_JOB_REQUIRED' });
        router.onRestoreMutation?.();
        await restoreApplyEngine.prepareRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs, incomingTerrariums, preparedPlan, registryPlan, expectedRegistry: existingRegistry, lockHeld: baselineLocksHeld });
        const result = await restoreApplyEngine.writeRestoreFiles({
          buffer, notesDir, writes, legacyPathRewrites, preparedPlan, audit: restoreAudit,
          onFileVisible: () => { wroteFiles = true; },
          onFileWritten: () => { wroteFiles = true; },
          onOrdinaryWriteRefused: () => { ordinaryWriteRefused = true; },
          baselineLocksHeld,
          careFileSnapshots,
          baselineJsonSnapshots: Object.fromEntries(preview.files.filter(file => file.baseline_json_snapshot !== undefined).map(file => [file.path, file.baseline_json_snapshot]))
        });
        filesWritten = result.filesWritten;
        legacyPathCorrections = result.legacyPathCorrections;
        await restoreApplyEngine.applyRestoreLifecycle({ terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs, incomingTerrariums, context: { mode }, lockHeld: baselineLocksHeld });
        if (registryChange) {
          publication = 'attempted';
          if (typeof mutateRegistryDurably !== 'function') saveRegistry(registryPlan.targetRegistry);
          else await mutateRegistryDurably(current => {
            const currentMerged = { registry: applyRegistryPlan(current, registryPlan, getRegistryTerrariums, { allowPublishedTarget: false }) };
            const validation = cameraConfigurationValidation(getRegistryTerrariums(current), getRegistryTerrariums(currentMerged.registry));
            if (validation) throw Object.assign(new Error(validation.body.error), { code: validation.body.code });
            Object.assign(merged, currentMerged); return currentMerged.registry;
          }, { registryPlan, restoredEpochs, onJournalVisible: () => { publication = 'journal-visible'; } });
          publication = 'completed';
          registryPlan.publication = { completed: true };
        }
        await restoreApplyEngine.markRestorePublicationCompleted({ terrariumIds: incomingTerrariums.map(item => item.id), incomingTerrariums, expectedRegistry: existingRegistry, lockHeld: baselineLocksHeld });
        await restoreApplyEngine.finalizeRestoreLifecycle({
          terrariumIds: incomingTerrariums.map(item => item.id), restoredEpochs, incomingTerrariums, lockHeld: baselineLocksHeld,
          registryPlan, expectedRegistry: existingRegistry,
          verifyRegistry: (id, target) => registryEntryMatches(loadRegistry({ raw: true, strict: true }), id, target, getRegistryTerrariums)
        });
      });

      res.json({
        success: true,
        mode,
        terrariums_created: merged.created,
        terrariums_updated: merged.updated,
        files_written: filesWritten,
        legacy_path_corrections: legacyPathCorrections,
        restore_audit: restoreApplyEngine.finalizeRestoreAudit(restoreAudit),
        preview
      });
    } catch (err) {
      // Locked validation can reject a registry-only request before any write.
      // Conversely, a later writer can fail before returning its file list.
      const pending = publication === 'journal-visible' || (publication !== 'not-started' && err?.code === 'REGISTRY_PUBLICATION_PENDING');
      const partial = wroteFiles || publication === 'completed' || pending || err?.partial_apply === true ||
        err?.replacementVisible === true || err?.filesWritten?.length > 0;
      if (err?.code === 'RESTORE_JOB_REQUIRED' && !partial) return requireJob();
      if (!partial && err?.code === 'SMART_PLUG_SYNC_RESTORE_BLOCKED') {
        return res.status(409).json({ error: 'Stop smart plug synchronization before restoring this terrarium.', code: err.code, files_written: [], partial_apply: false });
      }
      if (!partial && isCareRestoreValidationError(err)) {
        return res.status(409).json({ error: err.message, code: err.code, files_written: [], partial_apply: false });
      }
      if (!partial && (err instanceof RestorePreviewError || err?.name === 'ArchiveValidationError')) {
        return res.status(err.status || 400).json({ error: err.message, code: err.code || 'RESTORE_APPLY_FAILED' });
      }
      if (!pending && err?.code === 'RESTORE_CONFLICT') {
        // A concurrent observation append landed after this restore was previewed; writeRestoreFiles
        // fail-stopped (with array-valued fileConflicts/filesWritten) before overwriting it and before
        // the registry was saved. Report the partial state.
        return res.status(409).json({
          error: 'Restore stopped: data changed since it was previewed. Re-preview before applying again.',
          code: 'RESTORE_CONFLICT',
          file_conflicts: err.fileConflicts,
          files_written: err.filesWritten,
          partial_apply: partial
        });
      }
      if (!pending && err?.code === 'REGISTRY_CAS_MISMATCH') {
        logger.error('[backup/restore/apply] Registry CAS mismatch:', 'registry changed');
        if (partial) return res.status(409).json({ code: err.code, retryable: true, partial_apply: true,
          error: 'The enclosure list changed after file writes. Some files may already be restored. Preview the archive again before retrying.' });
        return res.status(409).json({ error: 'The enclosure list changed. Preview the archive again before retrying.', code: err.code, retryable: true });
      }
      const reason = err?.cause?.code || err?.code;
      const safe = ['ENOSPC', 'EACCES', 'EIO', 'CAMERA_RETIREMENT_FAILED', 'CAMERA_RECOVERY_REQUIRED',
        'LIFECYCLE_REPAIR_PENDING', 'REGISTRY_PUBLICATION_PENDING'].includes(reason) ? reason : null;
      if (partial) {
        logger.error('[backup/restore/apply] Restore interrupted:', safe || 'RESTORE_APPLY_INTERRUPTED');
        return res.status(ordinaryWriteRefused ? 500 : 503).json({ code: pending ? 'REGISTRY_PUBLICATION_PENDING' : 'RESTORE_APPLY_INTERRUPTED', partial_apply: true,
          error: pending ? 'Restore stopped during enclosure publication. Some files may already be restored. Check storage and recover the registry before retrying.'
            : 'Restore stopped after file writes. Check storage and the enclosure list, then preview the archive again before retrying.' });
      }
      logger.error('[backup/restore/apply] Failed to apply restore:', safe || 'RESTORE_APPLY_FAILED');
      res.status(500).json({ error: 'Failed to apply restore archive.', code: 'RESTORE_APPLY_FAILED' });
    } finally {
      if (restoreLockState.activeJobId === legacyRestoreId) restoreLockState.activeJobId = null;
      relinquish();
      stagingFence.close();
    }
    } catch (err) {
      if (err instanceof RestorePreviewError || err.name === 'ProtectedRestorePreviewError' || err.name === 'ArchiveValidationError') {
        return res.status(err.status || 400).json({ error: err.message, code: err.code || 'RESTORE_APPLY_FAILED' });
      }
      logger.error('[backup/restore/apply] Failed to decode or classify restore:', err.message);
      return res.status(500).json({ error: 'Failed to apply restore archive.', code: 'RESTORE_APPLY_FAILED' });
    }
  }));

  attachBackupExportProperties(router, {
    backupExportJobs,
    backupExportState,
    backupExportCleanupTimer,
    cleanupBackupExportJobs,
     exportStagingDir,
     managedExportStaging,
     backupExportArtifacts
  });

  attachRestoreJobRoutes(router, deps, restoreState);

  return router;
}

module.exports = { createBackupRouter };
