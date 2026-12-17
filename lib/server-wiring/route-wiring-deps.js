'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { formatLocalDateTime } = require('../time-format');
const { pathInsideDir } = require('../path-safety');
const { isDemoTerrariumId } = require('../demo-mode');
const { getLocalDateStr, createUploadMiddleware } = require('../upload-delete-manager');
const { DEFAULT_PI_API_URL, createPiClient } = require('../pi-fetch');
const { buildSetupChecks } = require('../setup-checks');
const { smtpValidationCheck } = require('../smtp-config');
const { createBackupArchive, isReservedOperationalRootName } = require('../backup-export');
const { readZipEntryBuffer, assertNoSymlinkPathComponents } = require('../archive-helper');
const { assertNotAuthProtectedPath } = require('../auth-data-protection');
const { buildRestorePreview, decodeBackupBase64, readBackupManifest, fileTargetPath, RestorePreviewError } = require('../restore-preview');
const { correctLegacyJsonPaths } = require('../legacy-path-correction');
const { createDiagnosticsBundle } = require('../diagnostics-bundle');
const {
  DEFAULT_WORKSPACE_IDLE_TTL_MS, DEFAULT_WORKSPACE_MAX_BYTES, deriveWorkspaceKey, demoWorkspacePaths,
  provisionSessionWorkspace, deleteSessionWorkspace, sessionWorkspaceStatus, touchWorkspaceActivity,
  assertWorkspaceGeneration, withWorkspaceLifecycleLock, directorySizeBytes
} = require('../demo-workspace');
const { buildDemoFixtures, describeArcadiaFixtures, demoSetupValidationSnapshot } = require('../demo-fixtures');
const { checklistFilePath, loadChecklistState, saveChecklistState, buildOnboardingChecklist,
  dismissChecklistItem } = require('../onboarding-checklist');
const { clearSessionCookie } = require('../local-auth');
const { aggregateSensorTrends, normalizeRange, rangeDays } = require('../sensor-trends');
const { parseDate } = require('../trend-window');
const { canonicalizeBaselineSchedules, formatScheduleEntry } = require('../environment-events');
const { snapshotResidentContext, commitIfResidentContextEpoch } = require('../occupancy-persistence');
const { createResidentContextReader } = require('../resident-context-read');
const { effectiveResidentProfileIsolationRoots } = require('../resident-profile-config');
const { resolveExportStagingDir } = require('../backup-export-jobs');
const { resolveRestoreStagingDir } = require('../restore-jobs');
const {
  readCameraLiveConfig,
  writeCameraLiveConfig,
  deleteCameraLiveConfig,
  cameraLiveConfigExists
} = require('../camera-credentials');
const {
  readLiveMonitorMode,
  writeLiveMonitorMode
} = require('../live-monitor-mode');
const { createReolinkClient, defaultTlsConnect } = require('../reolink-client');
const { createSensorRecoveryConfig } = require('./sensor-recovery-config');
const { createRuntimeRouteDeps } = require('./runtime-route-deps');

function buildInfrastructure() {
  return {
    createUploadMiddleware, createPiClient, buildSetupChecks, smtpValidationCheck,
    createBackupArchive, decodeBackupBase64, readBackupManifest, readZipEntryBuffer,
    assertNoSymlinkPathComponents, assertNotAuthProtectedPath, buildRestorePreview, fileTargetPath,
    RestorePreviewError, correctLegacyJsonPaths, createDiagnosticsBundle, deriveWorkspaceKey, demoWorkspacePaths,
    provisionSessionWorkspace, deleteSessionWorkspace, sessionWorkspaceStatus,
    touchWorkspaceActivity, assertWorkspaceGeneration, withWorkspaceLifecycleLock, directorySizeBytes,
    demoWorkspaceIdleTtlMs: DEFAULT_WORKSPACE_IDLE_TTL_MS, demoWorkspaceMaxBytes: DEFAULT_WORKSPACE_MAX_BYTES,
    buildDemoFixtures, describeArcadiaFixtures, demoSetupValidationSnapshot, checklistFilePath,
    loadChecklistState, saveChecklistState, buildOnboardingChecklist,
    dismissChecklistItem, isReservedOperationalRootName
  };
}

function buildPathsConstants(stagingDir, constants) {
  const { TIMELAPSE_DIR, NOTES_DIR, DEMO_NOTES_DIR, PUBLIC_DIR, TIMELAPSE_HD_SCALE_FILTER,
    REGISTRY_FILE, SENSOR_CONTEXT_TIMEOUT_MS, SETUP_LIVE_SENSOR_TIMEOUT_MS, SETUP_RETEST_WINDOW_MS,
    SETUP_CAMERA_FRESH_MS, SETUP_SENSOR_FRESH_MS, TERRARIUM_THEMES, TERRARIUM_THEME_ERROR,
    REFERENCE_ROLE, REFERENCE_ZONE_ID, RESERVED_TERRARIUM_IDS, SINGLE_EMOJI_PATTERN,
    TIMELAPSE_OUTPUT_FPS, ALL_PHOTOS_FRAME_DURATION_SECONDS, AUTH_V2_ENABLED, EVERGREEN_CUTOVER,
    INSTALLATION_TIMEZONE } = constants;
  return {
    paths: { NOTES_DIR, DEMO_NOTES_DIR, PUBLIC_DIR, REGISTRY_FILE, STAGING_DIR: stagingDir,
      TIMELAPSE_DIR, TIMELAPSE_HD_SCALE_FILTER, DEFAULT_PI_API_URL },
    constants: { SETUP_LIVE_SENSOR_TIMEOUT_MS, SETUP_RETEST_WINDOW_MS, SETUP_CAMERA_FRESH_MS,
      SETUP_SENSOR_FRESH_MS, SENSOR_CONTEXT_TIMEOUT_MS, REFERENCE_ZONE_ID, RESERVED_TERRARIUM_IDS,
      REFERENCE_ROLE, SINGLE_EMOJI_PATTERN, TERRARIUM_THEMES, TERRARIUM_THEME_ERROR,
      TIMELAPSE_OUTPUT_FPS, ALL_PHOTOS_FRAME_DURATION_SECONDS, AUTH_V2_ENABLED, EVERGREEN_CUTOVER,
      evergreenCutover: EVERGREEN_CUTOVER, INSTALLATION_TIMEZONE }
  };
}

function buildRouteWiringDeps({ rootDir, runtimeConstants, registryService, baselineResidentHelpers,
  careBaselineConfigGroup, timelapseGroup, residentsService, mediaSensorsGroup, diagnosticsObservability,
  authService, piClient, renderStates, stagingDir, writeFileAtomic, machineAuthority,
  lifecycleService, protectedResidentProfileGroup, keeperContinuityService, runtimeLifecycle,
  core = {}, fs: injectedFs, sensorRecoveryConfig = null, Database = null,
  restoredInstallationContext = null, env = process.env }) {
  const fsImpl = injectedFs || core.fs || fs;
  const spawnImpl = core.spawn || spawn;
  const notesDir = runtimeConstants.NOTES_DIR, parent = path.dirname(notesDir);
  const resolvedSensorRecoveryConfig = sensorRecoveryConfig || createSensorRecoveryConfig({
    env,
    runtimeConstants,
    machineAuthority,
    Database,
    mediaDir: env.MEDIA_DIR || env.SENSOR_MEDIA_DIR || null,
    notesDir,
    authDir: path.join(notesDir, 'auth')
  });
  // Resolve persistent roots once in composition, including dormant/default aliases.
  // The read-model domain receives paths, never environment-variable selectors.
  const persistentRoots = [...effectiveResidentProfileIsolationRoots({ runtimeConstants, env, uploadStagingDir: stagingDir }),
    runtimeConstants.RESIDENT_PROFILE_AUTHORITY_DIR, machineAuthority.config?.authorityDir,
    env.EVERGREEN_INSTALLATION_STATE_DIR || path.join(parent, 'evergreen-installation-state'),
    env.BACKUP_RETENTION_AUDIT_DIR || path.join(parent, 'backup-retention-audit'),
    env.BACKUP_SCHEDULE_STATE_DIR || path.join(parent, 'backup-scheduler-state'),
    resolveExportStagingDir({ env, notesDir }), resolveRestoreStagingDir({ env, notesDir }),
    ...['resident-profile-authority', 'sensor-authority', 'evergreen-installation-state', 'backup-export-staging', 'backup-restore-staging', 'backup-retention-audit', 'backup-scheduler-state', 'terrarium-demo-notes'].map(name => path.join(parent, name)),
    path.join(rootDir, 'public'), path.join(rootDir, 'data/timelapse'),
    ...(runtimeConstants.LEGACY_TIMELAPSE_DIRS || [])].filter(Boolean).map(value => path.resolve(value));
  return {
    env,
    Database,
    persistentRoots: Object.freeze([...new Set(persistentRoots)]),
    runtimeLifecycle,
    rootDir,
    restoredInstallationContext,
    routeRuntime: {
      ...createRuntimeRouteDeps(),
      historicalCatalog: Boolean(machineAuthority?.historicalCatalog)
    },
    sensorRecoveryConfig: resolvedSensorRecoveryConfig,
    evergreenCutover: runtimeConstants.EVERGREEN_CUTOVER,
    residentContextReader: createResidentContextReader({ capabilities: runtimeConstants.EVERGREEN_CUTOVER, snapshot: snapshotResidentContext }),
    snapshotResidentContext, commitResidentContextEpoch: commitIfResidentContextEpoch,
    dateFactory: () => new Date(), machineAuthority,
    logicalSeriesResolver: machineAuthority.logicalProjectionResolver,
    core: { fs: fsImpl, path, os, crypto, spawn: spawnImpl },
    observability: diagnosticsObservability,
    infrastructure: buildInfrastructure(),
    ...buildPathsConstants(stagingDir, runtimeConstants),
    registry: registryService,
    helpers: {
      ...careBaselineConfigGroup, ...baselineResidentHelpers,
      getLocalDateStr, formatLocalDateTime, pathInsideDir, writeFileAtomic,
      isValidTrendDate: value => Boolean(parseDate(value)),
      trendWindowResolver: runtimeConstants.trendWindowResolver, normalizeRange, rangeDays,
      canonicalizeBaselineSchedules, formatScheduleEntry, aggregateSensorTrends
    },
    services: { piClient, uploadsService: mediaSensorsGroup.uploadsService,
      sensorsService: mediaSensorsGroup.sensorsService, observationsService: mediaSensorsGroup.observationsService,
      careService: careBaselineConfigGroup.careService, baselineService: careBaselineConfigGroup.baselineService,
      lifecycleService },
    protectedResidentProfileGroup, keeperContinuityService,
    auth: { ...authService, clearSessionCookie },
    timelapse: { ...timelapseGroup, renderStates },
    uploads: { ...mediaSensorsGroup.uploadsService, isDemoTerrariumId },
    residents: residentsService,
    observations: mediaSensorsGroup.observationsService,
    careAndBaseline: { emptyBaseline: careBaselineConfigGroup.emptyBaseline },
    cameras: {
      authDir: path.join(runtimeConstants.NOTES_DIR, 'auth'),
      readConfig: terrariumId => {
        const authDir = path.join(runtimeConstants.NOTES_DIR, 'auth');
        return readCameraLiveConfig({ authDir, terrariumId, fs: fsImpl });
      },
      writeConfig: opts => {
        const authDir = path.join(runtimeConstants.NOTES_DIR, 'auth');
        return writeCameraLiveConfig({ authDir, ...opts, fs: fsImpl });
      },
      deleteConfig: terrariumId => {
        const authDir = path.join(runtimeConstants.NOTES_DIR, 'auth');
        return deleteCameraLiveConfig({ authDir, terrariumId, fs: fsImpl });
      },
      cameraLiveConfigExists: terrariumId => {
        const authDir = path.join(runtimeConstants.NOTES_DIR, 'auth');
        return cameraLiveConfigExists({ authDir, terrariumId, fs: fsImpl, path });
      },
      createClient: config => createReolinkClient(config),
      tlsConnect: opts => defaultTlsConnect(opts)
    },
    liveMonitorMode: {
      read: () => readLiveMonitorMode({ notesDir: runtimeConstants.NOTES_DIR, fs: fsImpl }),
      write: ({ enabled }) => writeLiveMonitorMode({ notesDir: runtimeConstants.NOTES_DIR, enabled, fs: fsImpl })
    }
  };
}

module.exports = { buildRouteWiringDeps };
