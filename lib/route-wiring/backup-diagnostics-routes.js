'use strict';

// Backup/restore + diagnostics-bundle route group. Builds the backup export job bookkeeping
// (`backupExportJobs`/`backupExportState`) and the diagnostics service, then registers the backup
// router and the 'bundle' diagnostic route. `diagnosticService` is returned so sibling groups
// (residents-media's context-dump route) can reuse the same instance instead of constructing a
// second one.
//
// Split into one builder per service (buildBackupRouterMount, buildDiagnosticServiceMount) to
// keep each function's own line count under the complexity cap; both read straight from the same
// `deps` object the orchestrator receives, so there is no behavior/order change versus reading
// from already-destructured locals.

const multer = require('multer');
const { createBackupService } = require('../services/backup');
const { createBackupKeysService } = require('../services/backup-keys');
const { createBackupKeysRouter } = require('../../routes/backup-keys');
const { parseBackupKeyOwnerConfig } = require('../backup-key-owner-config');
const { createBackupOwnerAuthPorts } = require('../backup-owner-auth');
const { resolveExportStagingDir } = require('../backup-export-jobs');
const { createBackupExportArtifacts } = require('../backup-export-artifacts');
const { createArchiveCoverage } = require('../backup-archive-coverage');
const { createBackupDestinationJournal } = require('../backup-destination-journal');
const { createBackupDestinationConfig } = require('../backup-destination-config');
const { assessFutureAllocations } = require('../backup-capacity-preflight');
const { createBackupDestinationService } = require('../services/backup-destinations');
const { createBackupDestinationRouter } = require('../../routes/backup-destinations');
const { createBackupRetentionService } = require('../services/backup-retention');
const { createBackupRetentionRouter } = require('../../routes/backup-retention');
const { resolveRetentionAuditDir, resolveCameraRestoreScratchDirs } = require('../backup-retention-audit');
const { createBackupSensorRetentionService } = require('../services/backup-sensor-retention');
const { createBackupSensorRetentionRouter } = require('../../routes/backup-sensor-retention');
const { createBackupSchedulerService } = require('../services/backup-scheduler');
const { createBackupCameraObserver } = require('../backup-health-camera');
const { createBackupHealthService } = require('../services/backup-health');
const { createExperimentalFeaturesService } = require('../services/experimental-features');
const {
  resolveScheduleStateDir,
  extractScheduleStateDirForExclusion,
  extractCameraDestForExclusion
} = require('../backup-schedule-config');
const { createBackupArchiveToFile } = require('../backup-export');
const { resolveRestoreStagingDir } = require('../restore-jobs');
const { createDiagnosticService } = require('../services/diagnostic');
const { createReportLatestStore } = require('../report-latest-store');
const { createReportExecutionGroup } = require('../server-wiring/report-execution-group');
const { createBackupRouter } = require('../../routes/backup');
const { createDiagnosticRouter } = require('../../routes/diagnostic');
const { cameraConfigurationValidation } = require('../camera-filename');
const { createRestoreLifecycleAdapter } = require('../restore-lifecycle-adapter');
const { normalizeRole, ROLES } = require('../authorization');
const { resolveBrowserSentryConfig } = require('../sentry-bootstrap');

function mountBackupDiagnosticsRoutes(deps, registerApp) {
  const { backupExportJobs, backupExportState, backupScheduler } = buildBackupRouterMount(deps, registerApp);
  const diagnosticService = buildDiagnosticServiceMount(deps, registerApp);
  return { backupExportJobs, backupExportState, backupScheduler, diagnosticService };
}

function buildBackupRouterMount(deps, registerApp) {
  const { fs, path, crypto } = deps.core;
  const { backupLogger } = deps.observability;
  const { NOTES_DIR, REGISTRY_FILE } = deps.paths;
  const {
    createBackupArchive,
    decodeBackupBase64,
    readBackupManifest,
    readZipEntryBuffer,
    assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath,
    buildRestorePreview,
    fileTargetPath,
    RestorePreviewError,
    correctLegacyJsonPaths
  } = deps.infrastructure;
  const { generateBaselineMarkdown } = deps.helpers;
  const installationTimezone = deps.constants.INSTALLATION_TIMEZONE || process.env.TZ || 'Etc/UTC';
  const { loadRegistry, saveRegistry, mutateRegistryDurably, getRegistryTerrariums } = deps.registry;
  const { writeFileAtomic, isValidTrendDate, getLocalDateStr } = deps.helpers;
  const backupExportJobs = new Map();
  const backupExportState = { activeJobId: null };
  const env = deps.env || process.env;
  const destinationRuntime = buildBackupDestinationComposition(deps, backupExportJobs, env);
  const { destinationJournal, backupExportArtifacts, destinationRouter } = destinationRuntime;
  const backupScheduler = buildBackupSchedulerComposition({
    deps, destinationRuntime, backupExportState, env, installationTimezone
  });
  const { backupHealth, getCameraDestRoot, getCameraConfigState, getCameraTargetConfig } = buildBackupHealthComposition({
    deps, destinationRuntime, backupScheduler, env, installationTimezone
  });
  const retentionRouter = buildBackupRetentionComposition({ deps, destinationRuntime, backupScheduler, getCameraDestRoot,
    getCameraConfigState, getCameraTargetConfig, env, installationTimezone });
  const sensorRetentionRouter = buildBackupSensorRetentionComposition({ deps, destinationRuntime, backupScheduler, env });
  const authorizeBackupHealth = buildBackupHealthAuthorizer({ deps, notesDir: NOTES_DIR, fs, path });
  const lifecycleRestoreHooks = deps.services.lifecycleService ? createRestoreLifecycleAdapter({
    fs, lifecycleService: deps.services.lifecycleService, getTerrariumPaths: deps.registry.getTerrariumPaths,
    /* istanbul ignore next -- strict path resolver is pure dependency wiring. */
    getTerrariumPathsStrict: id => ({
      terrariumId: id,
      terrarium: { id },
      notesDir: path.join(NOTES_DIR, id),
      baselineJsonFile: path.join(NOTES_DIR, id, 'enclosure_baseline.json'),
      baselineFile: path.join(NOTES_DIR, id, 'enclosure_baseline.txt')
    }),
    loadRegistry, mutateRegistryDurably, generateBaselineMarkdown, getRegistryTerrariums,
    retireCompletedRepairs: deps.registry.retireCompletedRepairs,
    deferOrdinaryRestoreRepair: deps.registry.deferOrdinaryRestoreRepair,
    isDeferredRestoreRepair: deps.registry.isDeferredRestoreRepair,
    assertSmartPlugRestoreAllowed: async ids => {
      backupScheduler.assertRestoreFenceEstablished();
      if (typeof deps.smartPlugSync?.assertRestoreAllowed === 'function') {
        await deps.smartPlugSync.assertRestoreAllowed(ids);
      }
    }
  }) : null;

  const backupService = createBackupService({ multer });
  const backupKeys = buildBackupKeysService(deps, registerApp);
  const backupRouter = createBackupRouter({
    ...deps.routeRuntime,
    runtimeLifecycle: deps.runtimeLifecycle,
    fs,
    path,
    crypto,
    notesDir: NOTES_DIR,
    registryFile: REGISTRY_FILE,
    parseRestoreArchiveUpload: backupService.parseRestoreArchiveUpload,
    createBackupArchive,
    decodeBackupBase64,
    readBackupManifest,
    readZipEntryBuffer,
    assertNoSymlinkPathComponents,
    assertNotAuthProtectedPath,
    buildRestorePreview,
    fileTargetPath,
    RestorePreviewError,
    correctLegacyJsonPaths,
    generateBaselineMarkdown,
    persistBaseline: deps.services.baselineService?.persistBaseline,
    installationTimezone,
    evergreenCutover: deps.constants.EVERGREEN_CUTOVER || deps.constants.evergreenCutover,
    loadRegistry,
    saveRegistry,
    mutateRegistryDurably: deps.registry.mutateBackupRegistryDurably ?? mutateRegistryDurably,
    confirmOrdinaryRegistryPublication: deps.registry.confirmOrdinaryRegistryPublication,
    requireStagedCameraRestore: deps.registry.requireStagedCameraRestore,
    mutateRestoreRegistryDurably: deps.registry.mutateRestoreRegistryDurably,
    resumeRestoreRegistryPublication: deps.registry.resumeRestoreRegistryPublication,
    verifyCompletedRestoreRegistryPublication: deps.registry.verifyCompletedRestoreRegistryPublication,
    registryRestoreRecovery: deps.registryRestoreRecovery,
    reportRestoreFence: deps.reportRestoreFence,
    readRestoreRegistrySnapshot: deps.registry.readRestoreRegistrySnapshot,
    readRegistryPublicationState: deps.registry.readRegistryPublicationState,
    restoreStagingDir: deps.restoreStagingDir,
    getRegistryTerrariums,
    getTerrariumPaths: deps.registry.getTerrariumPaths,
    /* istanbul ignore next -- strict path resolver is pure dependency wiring consumed by protected preview. */
    getTerrariumPathsStrict: id => ({
      terrariumId: id, notesDir: path.join(NOTES_DIR, id), residentsDir: path.join(NOTES_DIR, id, 'residents'),
      baselineJsonFile: path.join(NOTES_DIR, id, 'enclosure_baseline.json'), baselineFile: path.join(NOTES_DIR, id, 'enclosure_baseline.txt')
    }),
    cameraConfigurationValidation,
    writeFileAtomic,
    isValidTrendDate,
    getLocalDateStr,
    backupExportJobs,
    backupExportState,
    backupExportArtifacts,
    backupDestinationJournal: destinationJournal,
    backupKeys,
    backupHealth,
    authorizeBackupHealth,
    env,
    logger: backupLogger,
    setImmediateFn: setImmediate,
    setIntervalFn: setInterval,
    nowFn: Date.now,
    dateFactory: () => new Date(),
    protectedResidentProfileGroup: deps.protectedResidentProfileGroup,
    continuityService: deps.keeperContinuityService,
    authorizeOwner: req => Boolean(req.auth?.user) && normalizeRole(req.auth.user.role) === ROLES.OWNER,
    lifecycleRestoreHooks,
    sensorRecoveryConfig: deps.sensorRecoveryConfig || null
  });
  deps.onRestoreCoordinator?.(backupRouter);
  registerApp(app => app.locals.backupExportJobs = backupRouter.backupExportJobs);
  registerApp(app => app.locals.cleanupBackupExportJobs = backupRouter.cleanupBackupExportJobs);
  registerApp(app => app.use(backupRouter));
  registerApp(app => app.use(destinationRouter));
  registerApp(app => app.use(retentionRouter));
  registerApp(app => app.use(sensorRetentionRouter));

  return { backupExportJobs, backupExportState, backupScheduler };
}

function copyBackupScheduleEnvironment(env) {
  const source = env && (typeof env === 'object' || typeof env === 'function') ? env : {};
  const scheduleEnv = {};
  for (const name of ['BACKUP_SCHEDULE_ENABLED', 'BACKUP_SCHEDULE_JSON', 'BACKUP_SCHEDULE_STATE_DIR']) {
    const descriptor = Object.getOwnPropertyDescriptor(source, name);
    if (descriptor) Object.defineProperty(scheduleEnv, name, descriptor);
  }
  return scheduleEnv;
}

function copyBackupCameraStatusEnvironment(env) {
  const source = env && (typeof env === 'object' || typeof env === 'function') ? env : {};
  const cameraEnv = {};
  const descriptor = Object.getOwnPropertyDescriptor(source, 'BACKUP_CAMERA_STATUS_JSON');
  if (descriptor) Object.defineProperty(cameraEnv, 'BACKUP_CAMERA_STATUS_JSON', descriptor);
  return cameraEnv;
}

function buildBackupHealthAuthorizer({ deps, notesDir, fs, path }) {
  const ownerAuth = createBackupOwnerAuthPorts(deps.auth || {});
  const experimentalFeatures = createExperimentalFeaturesService({ notesDir, fs, path });
  return req => {
    const owner = ownerAuth.getOwner(req);
    if (!owner) {
      return { ok: false, status: 403, code: 'OWNER_AUTHORITY_REQUIRED', error: 'Owner authorization is required.' };
    }
    try {
      if (experimentalFeatures.readExperimentalFeatures()?.features?.blue_whale !== true) {
        return {
          ok: false, status: 403, code: 'EXPERIMENTAL_FEATURE_DISABLED',
          error: 'Backup health and storage require Backup & Restore experimental features.'
        };
      }
    } catch (_) {
      return {
        ok: false, status: 403, code: 'EXPERIMENTAL_FEATURE_DISABLED',
        error: 'Backup health and storage are unavailable.'
      };
    }
    return { ok: true, actor: owner };
  };
}

function resolveBoundedTimeoutMs(env, key, maxMs = 3600 * 1000) {
  if (!env || typeof env !== 'object') return undefined;
  const desc = Object.getOwnPropertyDescriptor(env, key);
  if (!desc || !Object.hasOwn(desc, 'value') || desc.value === undefined || desc.value === '') return undefined;
  const parsed = Number(desc.value);
  if (!Number.isSafeInteger(parsed) || parsed < 1000 || parsed > maxMs) return undefined;
  return parsed;
}

function extractBackupDestinationRootsForExclusion(env, path) {
  if (!env || typeof env !== 'object') return [];
  const desc = Object.getOwnPropertyDescriptor(env, 'BACKUP_DESTINATIONS_JSON');
  if (!desc || !Object.hasOwn(desc, 'value') || typeof desc.value !== 'string' || !desc.value) return [];
  try {
    const parsed = JSON.parse(desc.value);
    if (!parsed || !Array.isArray(parsed.destinations)) return [];
    return parsed.destinations
      .map(d => d?.root)
      .filter(r => typeof r === 'string' && r.length > 0 && path.isAbsolute(r))
      .map(r => path.resolve(r));
  } catch (_) { return []; }
}

function buildBackupRetentionComposition({ deps, destinationRuntime, backupScheduler, getCameraDestRoot,
  getCameraConfigState, getCameraTargetConfig, env, installationTimezone = 'Etc/UTC' }) {
  const { fs, path, crypto, spawn } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const exportStagingDir = resolveExportStagingDir({ env, notesDir });
  const destinationRoots = extractBackupDestinationRootsForExclusion(env, path);
  const auditExcludedRoots = [...new Set([
    ...(destinationRuntime.auditExcludedRoots || []),
    ...destinationRoots
  ])];
  let auditDir = null;
  try { auditDir = resolveRetentionAuditDir({ env, notesDir, excludedRoots: auditExcludedRoots, path }); } catch (_) { auditDir = null; }
  const cameraScratchDirs = () => resolveCameraRestoreScratchDirs({ env, notesDir, path });
  const scheduleStateDir = backupScheduler.config?.stateDir || extractScheduleStateDirForExclusion(env, notesDir, path);
  let durableScheduleStateDir = scheduleStateDir;
  let scheduleStateConfigInvalid = false;
  if (!durableScheduleStateDir) {
    try { durableScheduleStateDir = resolveScheduleStateDir({ env, notesDir, path }); }
    catch (_) { durableScheduleStateDir = null; scheduleStateConfigInvalid = true; }
  }
  const applyScrubMaxDurationMs = resolveBoundedTimeoutMs(env, 'BACKUP_RETENTION_SCRUB_TIMEOUT_MS', 3600 * 1000);
  const applyCameraSessionMaxDurationMs = resolveBoundedTimeoutMs(env, 'BACKUP_RETENTION_CAMERA_SESSION_TIMEOUT_MS', 7200 * 1000);
  const cutover = deps.constants?.EVERGREEN_CUTOVER ?? deps.constants?.evergreenCutover;
  const authorityEnabled = typeof cutover === 'boolean' ? cutover : cutover?.baseline_migration === true;
  const service = createBackupRetentionService({ fs, path, crypto, spawn, now: Date.now,
    archiveCoverage: destinationRuntime.archiveCoverage,
    ...createBackupOwnerAuthPorts(deps.auth || {}), destinationConfig: destinationRuntime.destinationConfig,
    destinationJournal: destinationRuntime.destinationJournal, inspectScheduleStatus: () => backupScheduler.inspectStatus(),
    getCameraDestRoot, getCameraConfigState, getCameraTargetConfig,
    restoredInstallation: Boolean(deps.restoredInstallationContext?.enabled),
    auditDir, repoRoot: deps.rootDir, excludedRoots: destinationRuntime.excludedRoots,
    cameraScratchDirs, exportStagingDir, scheduleStateDir, durableScheduleStateDir,
    requireScheduleFence: true,
    scheduleStateConfigInvalid,
    createScheduleFenceIfMissing: true,
    authorityEnabled,
    installationTimezone: installationTimezone || deps.constants?.INSTALLATION_TIMEZONE || 'Etc/UTC',
    ...(applyScrubMaxDurationMs !== undefined ? { applyScrubMaxDurationMs } : {}),
    ...(applyCameraSessionMaxDurationMs !== undefined ? { applyCameraSessionMaxDurationMs } : {}),
    restoreStagingDir: deps.restoreStagingDir || resolveRestoreStagingDir({ env, notesDir }) });
  return createBackupRetentionRouter({ ...deps.routeRuntime, service });
}

function buildBackupSensorRetentionComposition({ deps, destinationRuntime, backupScheduler, env }) {
  const { fs, path, crypto } = deps.core;
  const service = createBackupSensorRetentionService({
    fs,
    path,
    crypto,
    Database: deps.Database,
    now: Date.now,
    ...createBackupOwnerAuthPorts(deps.auth || {}),
    sensorAuthorityConfig: deps.machineAuthority?.config || null,
    loadRegistry: deps.registry?.loadRegistry,
    getRegistryTerrariums: deps.registry?.getRegistryTerrariums,
    destinationConfig: destinationRuntime.destinationConfig,
    destinationJournal: destinationRuntime.destinationJournal,
    inspectScheduleStatus: () => backupScheduler.inspectStatus(),
    restoreStagingDir: deps.restoreStagingDir || resolveRestoreStagingDir({ env, notesDir: deps.paths.NOTES_DIR })
  });
  return createBackupSensorRetentionRouter({ ...deps.routeRuntime, service });
}

function buildBackupHealthComposition({ deps, destinationRuntime, backupScheduler, env, installationTimezone }) {
  const { fs, path, crypto, spawn } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const exportStagingDir = resolveExportStagingDir({ env, notesDir });
  const getDynamicExcludedRoots = () => {
    const stateExclusion = extractScheduleStateDirForExclusion(env, notesDir, path);
    const snapshot = destinationRuntime.destinationConfig?.snapshot?.();
    const destRoots = snapshot?.enabled === true && snapshot.state === 'available' && Array.isArray(snapshot.destinations)
      ? snapshot.destinations.map(item => item?.root).filter(Boolean) : [];
    return [stateExclusion, ...destRoots].filter(Boolean);
  };
  const cameraObserver = createBackupCameraObserver({
    env: copyBackupCameraStatusEnvironment(env),
    scheduleConfig: backupScheduler.config,
    excludedRoots: destinationRuntime.excludedRoots,
    getDynamicExcludedRoots,
    notesDir,
    timelapseDir: deps.paths.TIMELAPSE_DIR,
    repoRoot: deps.rootDir,
    installationTimezone,
    restoredInstallation: Boolean(deps.restoredInstallationContext?.enabled),
    runtimeLifecycle: deps.runtimeLifecycle,
    fs, path, crypto, spawn
  });
  const shutdownController = new AbortController();
  deps.runtimeLifecycle?.registerProducer?.('backup-health-storage', () => shutdownController.abort());
  const destId = backupScheduler.config?.enabled === true && backupScheduler.config.state === 'available'
    ? backupScheduler.config.schedule?.destinationId : null;
  const openScheduledDestination = () => {
    const snapshot = destinationRuntime.destinationConfig?.snapshot?.();
    const entry = snapshot?.enabled === true && snapshot.state === 'available' && Array.isArray(snapshot.destinations)
      ? snapshot.destinations.find(item => item.id === destId) : null;
    if (entry?.state !== 'available') throw new Error('Scheduled destination unavailable');
    return destinationRuntime.destinationConfig.openDestination(entry);
  };
  const backupHealth = createBackupHealthService({
    notesDir,
    timelapseDir: deps.paths.TIMELAPSE_DIR,
    exportStagingDir,
    sensorAuthorityConfig: deps.machineAuthority?.config || null,
    inspectScheduleStatus: () => backupScheduler.inspectStatus(),
    openScheduledDestination: destId ? openScheduledDestination : null,
    getCameraDestRoot: () => cameraObserver.getTargetDest(),
    getCameraStatus: () => cameraObserver.getCachedStatus(),
    refreshCameraStatus: options => cameraObserver.refreshStatus(options),
    shutdownSignal: shutdownController.signal,
    fs, path, clock: () => new Date().toISOString()
  });
  return { backupHealth, getCameraDestRoot: () => cameraObserver.getTargetDest(),
    getCameraConfigState: () => cameraObserver.getCachedStatus()?.state || null,
    getCameraTargetConfig: () => cameraObserver.getTargetConfig() };
}

function buildBackupSchedulerComposition({ deps, destinationRuntime, backupExportState, env, installationTimezone }) {
  const { fs, path, crypto, spawn } = deps.core;
  const sensorRecoveryConfig = deps.sensorRecoveryConfig || null;
  const sensorAuthorityAvailable = Boolean(
    sensorRecoveryConfig?.archiveEnabled && sensorRecoveryConfig?.recoveryPort && sensorRecoveryConfig?.sourceOperational
  );
  return createBackupSchedulerService({
    archiveCoverage: destinationRuntime.archiveCoverage,
    env: copyBackupScheduleEnvironment(env),
    notesDir: deps.paths.NOTES_DIR,
    timelapseDir: deps.paths.TIMELAPSE_DIR,
    repoRoot: deps.rootDir,
    installationTimezone,
    destinationConfig: destinationRuntime.destinationConfig,
    excludedRoots: destinationRuntime.schedulerExcludedRoots || destinationRuntime.excludedRoots,
    sensorAuthorityAvailable,
    loadRegistry: deps.registry.loadRegistry,
    createBackupArchiveToFile,
    snapshotLogicalAuthorityForExport: sensorRecoveryConfig?.snapshotProvider || null,
    isRestoreBlocked: () => Boolean(deps.reportRestoreFence?.isBlocked?.()),
    isManualExportActive: () => Boolean(backupExportState.activeJobId),
    restoredInstallation: Boolean(deps.restoredInstallationContext?.enabled),
    fs, path, crypto, spawn, logger: deps.observability.backupLogger
  });
}

function extractStandaloneCameraDestForExclusion(env, pathImpl) {
  try {
    if (!env || (typeof env !== 'object' && typeof env !== 'function')) return null;
    const desc = Object.getOwnPropertyDescriptor(env, 'BACKUP_CAMERA_STATUS_JSON');
    const raw = desc && Object.hasOwn(desc, 'value') ? desc.value : null;
    if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw) > 8192) return null;
    const parsed = JSON.parse(raw);
    const dest = parsed?.dest;
    if (typeof dest !== 'string' || !dest || dest.includes('\0') || !pathImpl.isAbsolute(dest)) return null;
    return pathImpl.resolve(dest);
  } catch (_) {
    return null;
  }
}

function buildBackupDestinationComposition(deps, backupExportJobs, env) {
  const { fs, path, crypto } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const exportStagingDir = resolveExportStagingDir({ env, notesDir });
  const restoreStagingDir = deps.restoreStagingDir || resolveRestoreStagingDir({ env, notesDir });
  const destinationJournal = createBackupDestinationJournal({ stagingDir: exportStagingDir, fs, path, nowFn: Date.now });
  destinationJournal.loadBeforeCleanup();
  const archiveCoverage = createArchiveCoverage({ stagingDir: exportStagingDir, fs, path, logger: deps.observability?.backupLogger });
  const backupExportArtifacts = createBackupExportArtifacts({ env, notesDir, fs, path,
    nowFn: Date.now, backupExportJobs, destinationJournal, archiveCoverage });
  backupExportArtifacts.initialize();

  const { destinationEnv, recoveryDeliveryRoot } = copyBackupDestinationEnvironment(env, path);
  let cameraScratchExclusions = [];
  try { cameraScratchExclusions = [...resolveCameraRestoreScratchDirs({ env, notesDir, path })]; } catch (_) { cameraScratchExclusions = []; }
  let resolvedScheduleStateExclusion = null;
  try { resolvedScheduleStateExclusion = resolveScheduleStateDir({ env, notesDir, path }); } catch (_) { resolvedScheduleStateExclusion = null; }
  const activeScheduleStateExclusion = extractScheduleStateDirForExclusion(env, notesDir, path);
  const activeScheduleCameraDest = extractCameraDestForExclusion(env, path);
  const scheduleStateExclusions = [
    activeScheduleStateExclusion,
    resolvedScheduleStateExclusion,
    path.join(path.dirname(notesDir), 'backup-scheduler-state')
  ].filter(Boolean).map(value => path.resolve(value));
  const cameraDestExclusions = [
    activeScheduleCameraDest,
    extractStandaloneCameraDestForExclusion(env, path)
  ].filter(Boolean).map(value => path.resolve(value));
  const auditExcludedRoots = backupRetentionAuditExcludedRoots(deps, exportStagingDir, restoreStagingDir,
    recoveryDeliveryRoot, [
      ...cameraScratchExclusions,
      ...scheduleStateExclusions,
      ...cameraDestExclusions
    ]);
  let retentionAuditExclusion = null;
  try { retentionAuditExclusion = resolveRetentionAuditDir({ env, notesDir, excludedRoots: auditExcludedRoots, path }); }
  catch (_) { retentionAuditExclusion = null; }
  const auditStateExclusions = [
    retentionAuditExclusion,
    path.join(path.dirname(notesDir), 'backup-retention-audit')
  ].filter(Boolean).map(value => path.resolve(value));
  const baseExcludedRoots = backupDestinationExcludedRoots(deps, exportStagingDir, restoreStagingDir,
    recoveryDeliveryRoot, [...auditStateExclusions, ...cameraScratchExclusions]);
  const nonSchedulerExcludedRoots = [...new Set([
    ...baseExcludedRoots,
    ...(activeScheduleStateExclusion ? [path.resolve(activeScheduleStateExclusion)] : [])
  ])];
  const destinationExcludedRoots = [...new Set([
    ...nonSchedulerExcludedRoots,
    ...(activeScheduleCameraDest ? [path.resolve(activeScheduleCameraDest)] : [])
  ])];
  const config = createBackupDestinationConfig({ env: destinationEnv, fs, path, crypto, excludedRoots: destinationExcludedRoots });
  const service = createBackupDestinationService({ fs, path, crypto, now: Date.now,
    ...createBackupOwnerAuthPorts(deps.auth || {}), artifactProvider: backupExportArtifacts,
    journal: destinationJournal, assessFutureAllocations, runtimeLifecycle: deps.runtimeLifecycle, config });
  const router = createBackupDestinationRouter({ ...deps.routeRuntime,
    runtimeLifecycle: deps.runtimeLifecycle, service });
  return {
    destinationJournal, backupExportArtifacts, archiveCoverage, destinationRouter: router, destinationConfig: config,
    excludedRoots: nonSchedulerExcludedRoots, schedulerExcludedRoots: baseExcludedRoots, auditExcludedRoots
  };
}

function copyBackupDestinationEnvironment(env, path) {
  const source = env && (typeof env === 'object' || typeof env === 'function') ? env : {};
  const destinationEnv = {};
  for (const name of ['BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON']) {
    const descriptor = Object.getOwnPropertyDescriptor(source, name);
    if (descriptor) Object.defineProperty(destinationEnv, name, descriptor);
  }
  const recoveryDescriptor = Object.getOwnPropertyDescriptor(source, 'BACKUP_KEY_RECOVERY_DELIVERY_DIR');
  const recoveryValue = recoveryDescriptor && Object.hasOwn(recoveryDescriptor, 'value')
    ? recoveryDescriptor.value : null;
  const recoveryDeliveryRoot = typeof recoveryValue === 'string' && recoveryValue.length > 0 &&
    !recoveryValue.includes('\0') && path.isAbsolute(recoveryValue) && path.resolve(recoveryValue) === recoveryValue &&
    path.normalize(recoveryValue) === recoveryValue ? recoveryValue : null;
  return { destinationEnv, recoveryDeliveryRoot };
}

function backupRetentionAuditExcludedRoots(deps, exportStagingDir, restoreStagingDir, recoveryDeliveryRoot, extraRoots = []) {
  const { path } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const notesProtectedRoots = typeof notesDir === 'string'
    ? [path.join(notesDir, 'auth'), path.join(notesDir, 'auth', 'backup-keys'),
      path.join(notesDir, 'auth', 'backup-lifecycle')] : [];
  const legacyCameraRoots = Array.isArray(deps.constants?.LEGACY_TIMELAPSE_DIRS)
    ? deps.constants.LEGACY_TIMELAPSE_DIRS : [];
  const persistentRoots = Array.isArray(deps.persistentRoots) ? deps.persistentRoots : [];
  const repoPublicRoots = typeof deps.rootDir === 'string' && deps.rootDir
    ? [path.join(deps.rootDir, 'public'), path.join(deps.rootDir, 'data', 'timelapse')] : [];
  const roots = [notesDir, ...notesProtectedRoots, ...repoPublicRoots, deps.paths.PUBLIC_DIR, deps.paths.TIMELAPSE_DIR,
    deps.paths.STAGING_DIR, deps.paths.DEMO_NOTES_DIR, deps.paths.RESIDENT_PROFILE_AUTHORITY_DIR,
    deps.paths.LIFECYCLE_DIR, exportStagingDir, restoreStagingDir, recoveryDeliveryRoot,
    deps.sensorRecoveryConfig?.recoveryRoot, deps.protectedResidentProfileGroup?.profileRoot,
    ...legacyCameraRoots, ...persistentRoots, ...(Array.isArray(extraRoots) ? extraRoots : [])];
  return [...new Set(roots.filter(value => typeof value === 'string' && value.length > 0)
    .map(value => path.resolve(value)))];
}

function backupDestinationExcludedRoots(deps, exportStagingDir, restoreStagingDir, recoveryDeliveryRoot, extraRoots = []) {
  const { path } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const notesProtectedRoots = typeof notesDir === 'string'
    ? [path.join(notesDir, 'auth'), path.join(notesDir, 'auth', 'backup-keys'),
      path.join(notesDir, 'auth', 'backup-lifecycle')] : [];
  const legacyCameraRoots = Array.isArray(deps.constants?.LEGACY_TIMELAPSE_DIRS)
    ? deps.constants.LEGACY_TIMELAPSE_DIRS : [];
  const persistentRoots = Array.isArray(deps.persistentRoots) ? deps.persistentRoots : [];
  const roots = [notesDir, ...notesProtectedRoots, deps.rootDir, deps.paths.PUBLIC_DIR, deps.paths.TIMELAPSE_DIR,
    deps.paths.STAGING_DIR, deps.paths.DEMO_NOTES_DIR, deps.paths.RESIDENT_PROFILE_AUTHORITY_DIR,
    deps.paths.LIFECYCLE_DIR, exportStagingDir, restoreStagingDir, recoveryDeliveryRoot,
    deps.sensorRecoveryConfig?.recoveryRoot, deps.protectedResidentProfileGroup?.profileRoot,
    ...legacyCameraRoots, ...persistentRoots, ...(Array.isArray(extraRoots) ? extraRoots : [])];
  return [...new Set(roots.filter(value => typeof value === 'string' && value.length > 0)
    .map(value => path.resolve(value)))];
}

function buildBackupKeysService(deps, registerApp) {
  const { fs, path, crypto } = deps.core;
  const notesDir = deps.paths.NOTES_DIR;
  const env = deps.env || process.env;
  // Node's process.env is not a plain record. Copy only this domain's declared configuration
  // descriptors, without invoking accessors or forwarding unrelated environment/credential fields.
  const keyEnv = {};
  for (const name of ['BACKUP_KEY_MANAGEMENT_ENABLED', 'BACKUP_KEY_MODEL_ID',
    'BACKUP_KEY_RECOVERY_DELIVERY_DIR', 'BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS',
    'BACKUP_KEY_CONFIRM_IP_ATTEMPTS', 'BACKUP_KEY_CONFIRM_WINDOW_MS']) {
    const descriptor = Object.getOwnPropertyDescriptor(env, name);
    if (descriptor) Object.defineProperty(keyEnv, name, descriptor);
  }
  const dataRoots = [...new Set([notesDir, deps.rootDir, deps.paths.TIMELAPSE_DIR,
    deps.paths.PUBLIC_DIR, deps.paths.STAGING_DIR, ...(deps.persistentRoots || []),
    resolveExportStagingDir({ env, notesDir }), deps.restoreStagingDir || resolveRestoreStagingDir({ env, notesDir })]
    .filter(value => typeof value === 'string' && value.length > 0).map(value => path.resolve(value)))];
  const service = createBackupKeysService({
    fs, Database: deps.Database, crypto, now: Date.now,
    config: parseBackupKeyOwnerConfig({ env: keyEnv, notesDir, dataRoots }),
    ...createBackupOwnerAuthPorts(deps.auth || {})
  });
  deps.runtimeLifecycle?.registerResource('backup:keys', () => service.close());
  registerApp(app => app.use(createBackupKeysRouter({ ...deps.routeRuntime,
    runtimeLifecycle: deps.runtimeLifecycle, service })));
  return service;
}

function buildDiagnosticServiceMount(deps, registerApp) {
  const { fs, path } = deps.core;
  const { diagnosticLogger } = deps.observability;
  const { NOTES_DIR, TIMELAPSE_DIR, PUBLIC_DIR, REGISTRY_FILE } = deps.paths;
  const { REFERENCE_ZONE_ID } = deps.constants;
  const { createDiagnosticsBundle, buildSetupChecks, smtpValidationCheck } = deps.infrastructure;
  const { loadRegistry, getRegistryTerrariums, isReferenceZone, getSensorTerrariumParam, getTerrariumPaths } = deps.registry;
  const reportLatestStore = createReportLatestStore({ fs, path, notesDir: NOTES_DIR });
  const resolveRegisteredReportScope = (id, tPaths) => {
    const registry = loadRegistry({ strict: true });
    const registered = getRegistryTerrariums(registry).find(item => item?.id === id);
    if (!registered || tPaths?.terrarium?.id !== id) return null;
    const registeredKind = typeof isReferenceZone === 'function' && isReferenceZone(registered) ? 'reference' : 'enclosure';
    const resolvedKind = typeof isReferenceZone === 'function' && isReferenceZone(tPaths.terrarium) ? 'reference' : 'enclosure';
    return registeredKind === resolvedKind ? { id, kind: registeredKind } : null;
  };
  const {
    loadConfig,
    withConfigDefaults,
    normalizeBaselineResidents,
    formatScheduleEntry,
    formatChangeValue,
    cameraLocationLabel,
    renderResidentCareOverridesMarkdown,
    renderUntrustedCareSheetMarkdown,
    activeCareProfiles,
    careProfileLabel,
    careSheetHeadingSubject,
    markdownHeadingText
  } = deps.helpers;
  const { piClient, sensorsService } = deps.services;

  const installationTimezone = sensorsService.trendWindowResolver?.getTimezone() || deps.constants.INSTALLATION_TIMEZONE || process.env.TZ || 'Etc/UTC';
  const diagnosticService = createDiagnosticService({
    installationTimezone,
    fs,
    path,
    notesDir: NOTES_DIR,
    timelapseDir: TIMELAPSE_DIR,
    timelapseHostDir: process.env.TIMELAPSE_HOST_DIR || '',
    publicDir: PUBLIC_DIR,
    registryFile: REGISTRY_FILE,
    env: process.env,
    loadRegistry,
    buildSetupChecks,
    getRegistryTerrariums,
    isReferenceZone,
    smtpValidationCheck,
    createDiagnosticsBundle,
    piOfflinePayload: sensorsService.piOfflinePayload,
    fetchPiHistoryRange: sensorsService.fetchPiHistoryRange,
    fetchAllCanonicalHistory: sensorsService.fetchAllCanonicalHistory,
    sensorHistorySource: sensorsService.historySource || 'pi',
    getSensorTerrariumParam,
    referenceZoneId: REFERENCE_ZONE_ID,
    getTerrariumPaths,
    loadConfig,
    withConfigDefaults,
    normalizeBaselineResidents,
    formatScheduleEntry,
    formatChangeValue,
    cameraLocationLabel,
    renderResidentCareOverridesMarkdown,
    renderUntrustedCareSheetMarkdown,
    activeCareProfiles,
    careProfileLabel,
    careSheetHeadingSubject,
    markdownHeadingText,
    piClient,
    sensorsService,
    logicalSeriesResolver: deps.logicalSeriesResolver,
    residentContextReader: deps.residentContextReader,
    reportLatestStore,
    resolveRegisteredReportScope,
    reportRestoreFence: deps.reportRestoreFence,
    hardwareCardsEnabled: deps.hardwareCardsEnabled,
    dateFactory: () => new Date(),
    logger: diagnosticLogger,
    reportExecutor: createReportExecutionGroup({
      logger: diagnosticLogger,
      fs,
      path,
      crypto: deps.core.crypto,
      notesDir: NOTES_DIR,
      timelapseDir: TIMELAPSE_DIR,
      timelapseHostDir: process.env.TIMELAPSE_HOST_DIR || '',
      publicDir: PUBLIC_DIR,
      registryFile: REGISTRY_FILE,
      env: { TZ: process.env.TZ || 'Etc/UTC', TIMELAPSE_HOST_DIR: process.env.TIMELAPSE_HOST_DIR || '' },
      runtimeLifecycle: deps.runtimeLifecycle,
      ...(deps.restoredInstallationContext?.enabled ? {
        piBaseUrl: '', sensorHistorySource: 'restored', dbPath: undefined,
        restoredHistoryDbPath: deps.restoredInstallationContext.job.manualRecovery.paths.historyDbPath,
        backupCutoff: deps.restoredInstallationContext.readiness.backupCutoff
      } : {
        piBaseUrl: piClient?.baseUrl, sensorHistorySource: sensorsService.historySource || 'pi',
        dbPath: deps.machineAuthority?.config?.dbPath
      }),
      referenceZoneId: REFERENCE_ZONE_ID,
      isReferenceZone,
      installationTimezone,
      residentContextEnabled: deps.residentContextReader?.enabled === true
    })
  });

  registerApp(app => app.use(createDiagnosticRouter({
    ...deps.routeRuntime,
    routes: ['bundle'],
    localAuthEnabled: deps.auth?.localAuthEnabled,
    getBrowserTelemetryConfig: () => resolveBrowserSentryConfig(deps.env || process.env),
    service: diagnosticService
  })));

  return diagnosticService;
}

module.exports = {
  mountBackupDiagnosticsRoutes,
  buildBackupDestinationComposition,
  buildBackupSchedulerComposition,
  buildBackupRetentionComposition
};
