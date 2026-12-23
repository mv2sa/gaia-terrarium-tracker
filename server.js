'use strict';

// Load opt-in Sentry instrumentation before Express or HTTP modules are required.
// Inert (zero network calls, no SDK init) whenever SENTRY_DSN is unset/blank or under Jest.
const { initializeSentry, getSentry, closeSentry, createMonitoredCronRunner, createSentryDiagnosticsSink } = require('./lib/sentry-bootstrap');
if (require.main === module && process.env.TERRARIUM_HELPERS_ONLY !== '1') initializeSentry();

const { createRuntimeLifecycle } = require('./lib/runtime-lifecycle');
const { createRuntimeProcess, resolveListenTarget } = require('./lib/runtime-process');
const runtimeLifecycle = createRuntimeLifecycle();
const runtimeProcess = require.main === module ? createRuntimeProcess({ runtimeLifecycle }) : null;

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const cron = require('node-cron');
const Database = require('better-sqlite3');
const { createRuntimeConstants } = require('./lib/server-wiring/runtime-constants');
const { createRegistryGroup, createBaselineResidentGroup } = require('./lib/server-wiring/registry-baseline-group');
const { createCareBaselineConfigGroup } = require('./lib/server-wiring/care-baseline-config-group');
const { createTimelapseServiceGroup } = require('./lib/server-wiring/timelapse-service-group');
const { resolveExportStagingDir } = require('./lib/backup-export-jobs');
const { resolveRestoreStagingDir } = require('./lib/restore-jobs');
const { createRegistryRestoreRecovery } = require('./lib/restore-job/registry-recovery');
const { validateRegistryRestoreBinding, registryRepairIntentSha256 } = require('./lib/restore-job/registry-publication-proof');
const { createMediaSensorsGroup } = require('./lib/server-wiring/media-sensors-group');
const { createDiagnosticsObservabilityGroup } = require('./lib/server-wiring/diagnostics-observability-group');
const { createSensorAuthorityGroup } = require('./lib/server-wiring/sensor-authority-group');
const { resolveManagedSourceLease } = require('./lib/server-wiring/managed-source-group');
const { resolveRestoredInstallationContext } = require('./lib/server-wiring/restored-installation-group');
const { createBaselineActivationGroup } = require('./lib/server-wiring/baseline-activation-group');
const { createProtectedResidentProfileGroup } = require('./lib/server-wiring/protected-resident-profile-group');
const { buildRouteWiringDeps } = require('./lib/server-wiring/route-wiring-deps');
const { wireServerRoutes } = require('./lib/server-route-wiring');
const { createServerRuntimeApp } = require('./lib/server-app-runtime');
const { createAuthService } = require('./lib/services/auth');
const { createMailer } = require('./lib/services/mailer');
const { createInvitationEmailDeliveryHook } = require('./lib/services/invitation-email');
const { createPasswordResetEmailHook } = require('./lib/services/password-reset-email');
const { createKeeperContinuityService } = require('./lib/services/keeper-continuity');
const { createResidentsService } = require('./lib/services/residents');
const { createFeedbackService } = require('./lib/services/feedback');
const { createResidentLifecycleService } = require('./lib/services/resident-lifecycle');
const { createResidentProfileAuthorityService } = require('./lib/services/resident-profile-authority');
const { createResidentReferenceMediaService } = require('./lib/services/resident-reference-media');
const { createProtectedResidentExportService } = require('./lib/services/protected-resident-export');
const { createResidentlessPublication } = require('./lib/residentless-creation');
const { effectiveResidentProfileIsolationRoots } = require('./lib/resident-profile-config');
const { isWithinPath, pathInsideDir } = require('./lib/path-safety');
const { createAtomicWriter } = require('./lib/atomic-write');
const { snapshotResidentContext, commitIfResidentContextEpoch } = require('./lib/occupancy-persistence');
const { createResidentContextReader } = require('./lib/resident-context-read');
const { recoverFeedbackBeforeStartup } = require('./lib/feedback-startup-recovery');
const { DEFAULT_PI_API_URL, createPiClient, piOfflinePayload } = require('./lib/pi-fetch');
const { isDemoTerrariumId } = require('./lib/demo-mode');
const { wrapPiClientForDemo } = require('./lib/arcadia/demo-pi-adapter');
const { startSchedulers } = require('./lib/schedulers');
const { ensureAuthStorage } = require('./lib/auth-bootstrap');
const { createLocalAuthService, createRateLimiter } = require('./lib/local-auth');
const { createReauthGrantStore } = require('./lib/reauth-grants');
const { createAuthAuditRecorder } = require('./lib/auth-audit');
const { createLocalAuthCredentialCleanup } = require('./lib/auth-v2/credential-cleanup');
const { DEFAULT_WORKSPACE_IDLE_TTL_MS, sweepIdleSessionWorkspaces } = require('./lib/demo-workspace');
const { getLocalDateStr } = require('./lib/upload-delete-manager');
const { formatScheduleEntry } = require('./lib/environment-events');

function createAuthRuntime({ notesDir: NOTES_DIR, env, runtimeLifecycle, enabled: LOCAL_AUTH_ENABLED }) {
const localAuthRuntime = { service: null };
const mailer = createMailer({ env, runtimeLifecycle,
  closeAfter: ['invitation-email', 'password-reset-email'] });
const appBaseUrl = env.APP_BASE_URL || '';
const invitationDeliveryHook = createInvitationEmailDeliveryHook({ mailer, appBaseUrl, runtimeLifecycle });
const resetEmailHook = createPasswordResetEmailHook({ mailer, appBaseUrl, runtimeLifecycle });
const reauthGrantStore = createReauthGrantStore();
const reauthActorLimiter = createRateLimiter({ maxAttempts: 5, windowMs: 5 * 60 * 1000 });
const reauthIpLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 5 * 60 * 1000 });
const reauthRateLimit = ({ actorUserId, ip }) => {
  const actor = reauthActorLimiter.check(actorUserId);
  const address = reauthIpLimiter.check(ip || 'noip');
  return actor.allowed && address.allowed ? { allowed: true, retryAfterMs: 0 } : {
    allowed: false, retryAfterMs: Math.max(actor.retryAfterMs, address.retryAfterMs)
  };
};
const ownerAuthorityAudit = createAuthAuditRecorder(NOTES_DIR);
const ownerAuthorityCredentialCleanup = createLocalAuthCredentialCleanup({ notesDir: NOTES_DIR });
const keeperContinuityService = createKeeperContinuityService({ notesDir: NOTES_DIR });
const portableContinuityEvent = event => ({ event_id: event.event_id, timestamp: event.timestamp,
  transition: event.transition, actor_label: event.actor_label, subject_label: event.subject_label });
const continuityPublisher = {
  reserve: event => keeperContinuityService.reserveEvent(portableContinuityEvent(event)),
  publish: async event => {
    const portable = portableContinuityEvent(event);
    await keeperContinuityService.reserveEvent(portable);
    return keeperContinuityService.publishReservedEvent(portable);
  },
  cancel: event => keeperContinuityService.cancelReservation(portableContinuityEvent(event)),
  reconcile: events => keeperContinuityService.reconcileReservations(events.map(portableContinuityEvent))
};
const authService = createAuthService({ notesDir: NOTES_DIR, env, localAuthRuntime,
  runtimeLifecycle,
  ensureAuthStorage, createLocalAuthService, localAuthEnabled: () => LOCAL_AUTH_ENABLED,
  invitationDeliveryHook, resetEmailHook, reauthGrantStore, reauthRateLimit, continuityPublisher,
  ownerAuthorityDependencies: () => ({
    runtimeLifecycle,
    grantStore: reauthGrantStore,
    cleanupReady: () => ownerAuthorityCredentialCleanup.ready(),
    credentialCleanup: operation => ownerAuthorityCredentialCleanup.deleteSessionsAndPasskeysForLocalUser(operation.target_id),
    publishAudit: event => ownerAuthorityAudit({ event: event.event, eventId: event.eventId,
      actorUserId: event.actorUserId, targetUserId: event.targetUserId, operationId: event.operationId,
      fromRole: event.fromRole, toRole: event.toRole, authorityRevision: event.authorityRevision,
      outcome: event.outcome, now: event.timestamp }),
    publishContinuity: continuityPublisher.publish, reserveContinuity: continuityPublisher.reserve,
    cancelContinuity: continuityPublisher.cancel
  })
});
return { localAuthRuntime, authService, keeperContinuityService };
}

function createHttpRuntime({ runtimeConstants, runtimeLifecycle, registryService, mediaSensorsGroup,
  timelapseGroup, diagnosticsObservability, authService, localAuthRuntime, piClient,
  skippedTimelapseImageCache, renderStates, routeWiring, baselineResidentHelpers, generateBaselineMarkdown,
  restoredInstallationGate = null }) {
  const { NOTES_DIR, TIMELAPSE_DIR, PUBLIC_DIR, DEFAULT_TIMELAPSE_VIDEO_PATH, TRUST_PROXY,
    LOCAL_AUTH_API_PATHS, LOCAL_AUTH_PRE_AUTH_ASSET_PATHS, LOCAL_AUTH_STYLEGUIDE_BYPASS, LOCAL_AUTH_STYLEGUIDE_PATHS } = runtimeConstants;
  const { explicitTerrariumId, invalidTerrariumId, getTerrariumPaths, rejectUnresolvedTerrariumScope,
    isTerrariumScopedRequestPath } = registryService;
  const { getLocalAuthService, localAuthEnabled } = authService;
  const { normalizeBaselineResidents, normalizeCameraLocation, cameraLocationLabel } = baselineResidentHelpers;
  return createServerRuntimeApp({
    runtimeLifecycle,
    paths: { notesDir: NOTES_DIR, timelapseDir: TIMELAPSE_DIR, publicDir: PUBLIC_DIR,
      defaultTimelapseVideoPath: DEFAULT_TIMELAPSE_VIDEO_PATH },
    trustProxy: TRUST_PROXY, state: { skippedTimelapseImageCache, renderStates },
    services: { registryService, observationsService: mediaSensorsGroup.observationsService,
      sensorsService: mediaSensorsGroup.sensorsService, piClient, localAuthRuntime, getLocalAuthService,
      findLatestGeneratedTimelapseVideo: timelapseGroup.findLatestGeneratedTimelapseVideo,
      getRenderState: timelapseGroup.getRenderState,
      diagnosticsLogRing: diagnosticsObservability.diagnosticsLogRing,
      diagnosticsLogger: diagnosticsObservability.diagnosticsLogger },
    middleware: { restoredInstallationGate, explicitTerrariumId, invalidTerrariumId, getTerrariumPaths,
      rejectUnresolvedTerrariumScope, isTerrariumScopedRequestPath, isDemoTerrariumId, localAuthEnabled,
      localAuthApiPaths: LOCAL_AUTH_API_PATHS, localAuthPreAuthAssetPaths: LOCAL_AUTH_PRE_AUTH_ASSET_PATHS,
      localAuthStyleguideBypass: () => LOCAL_AUTH_STYLEGUIDE_BYPASS,
      localAuthStyleguidePaths: LOCAL_AUTH_STYLEGUIDE_PATHS },
    routeWiring, contracts: { normalizeBaselineResidents, generateBaselineMarkdown, normalizeCameraLocation, cameraLocationLabel },
    startSchedulers
  });
}

function initializeUploadDirectories({ fs, stagingDir, helpersOnly, getTerrariumPaths }) {
  if (!helpersOnly && !fs.existsSync(stagingDir)) fs.mkdirSync(stagingDir, { recursive: true });
  if (!helpersOnly) {
    const defaultTerrariumPaths = getTerrariumPaths();
    if (!fs.existsSync(defaultTerrariumPaths.photosDir)) fs.mkdirSync(defaultTerrariumPaths.photosDir, { recursive: true });
  }
}

function readSensorHistorySource(env = process.env) {
  // Disabled authority cannot serve canonical history; retain the explicit Pi compatibility path.
  const value = String(env.SENSOR_HISTORY_SOURCE || (env.SENSOR_AUTHORITY_ENABLED === '1' ? 'server' : 'pi')).trim().toLowerCase();
  if (value !== 'pi' && value !== 'server') {
    throw Object.assign(new Error('SENSOR_HISTORY_SOURCE must be pi or server.'), { code: 'SENSOR_HISTORY_SOURCE_INVALID' });
  }
  return value;
}

function createMediaAndSensorsPipeline({
  runtimeConstants,
  runtimeLifecycle,
  registryService,
  sensorAuthorityGroup,
  lifecycleService,
  writeBaselineFiles,
  normalizeBaselineResidents,
  piClient,
  SENSOR_HISTORY_SOURCE,
  spawn: pipelineSpawn = spawn,
  STAGING_DIR, restoreStagingDir
}) {
  const {
    NOTES_DIR, DEMO_NOTES_DIR, TIMELAPSE_DIR, PUBLIC_DIR, RESIDENT_PROFILE_AUTHORITY_DIR,
    LEGACY_TIMELAPSE_DIRS, TIMELAPSE_MAX_STAGING_BYTES, TERRARIUM_ID_PATTERN,
    RESIDENT_ID_PATTERN, RESIDENT_PHOTO_SLOTS, EVERGREEN_CUTOVER, trendWindowResolver
  } = runtimeConstants;
  const {
    getTerrariumPaths, resolveTerrarium, getTerrariumTimelapseOutputDir,
    getTerrariumTimelapseVideoPath, getTerrariumTimelapseVideoUrl, loadRegistry,
    getSensorTerrariumParam, sensorMapTargetsReference, ensureReferenceZone, writeSensorLogAtomic
  } = registryService;

  const skippedTimelapseImageCache = new Map();
  const renderStates = new Map();
  const timelapseGroup = createTimelapseServiceGroup({ fs, path, spawn: pipelineSpawn, rootDir: __dirname,
    runtimeLifecycle, Database, env: process.env,
    notesDir: NOTES_DIR,
    mediaQualityCacheForbiddenRoots: [...effectiveResidentProfileIsolationRoots({
      runtimeConstants, env: process.env, uploadStagingDir: STAGING_DIR, path
    }), RESIDENT_PROFILE_AUTHORITY_DIR, sensorAuthorityGroup.config?.authorityDir,
    process.env.SENSOR_RECOVERY_ROOT || path.join(path.dirname(NOTES_DIR), 'sensor-recovery'),
    runtimeConstants.EVERGREEN_INSTALLATION_STATE_DIR || process.env.EVERGREEN_INSTALLATION_STATE_DIR ||
      path.join(path.dirname(NOTES_DIR), 'evergreen-installation-state'),
    ...LEGACY_TIMELAPSE_DIRS].filter(Boolean).map(value => path.resolve(value)),
    stagingForbiddenRoots: [NOTES_DIR, DEMO_NOTES_DIR, TIMELAPSE_DIR, PUBLIC_DIR, RESIDENT_PROFILE_AUTHORITY_DIR,
      resolveExportStagingDir({ env: process.env, notesDir: NOTES_DIR }),
      restoreStagingDir].map(value => path.resolve(value)),
    timelapseDir: TIMELAPSE_DIR, legacyTimelapseDirs: LEGACY_TIMELAPSE_DIRS,
    maxStagingBytes: TIMELAPSE_MAX_STAGING_BYTES,
    skippedTimelapseImageCache, renderStates, isWithinPath,
    observationJsonlPath: (...args) => mediaSensorsGroup.observationJsonlPath(...args),
    getTerrariumPaths, pathInsideDir, resolveTerrarium, getTerrariumTimelapseOutputDir,
    getTerrariumTimelapseVideoPath, getTerrariumTimelapseVideoUrl, loadRegistry });
  const mediaSensorsGroup = createMediaSensorsGroup({ fs, path, spawn: pipelineSpawn, notesDir: NOTES_DIR,
    runtimeLifecycle,
    getLocalDateStr, cameraFramesForDate: timelapseGroup.cameraFramesForDate,
    timelapseImageUrl: timelapseGroup.timelapseImageUrl, pathInsideDir,
    terrariumIdPattern: TERRARIUM_ID_PATTERN, piClient, piOfflinePayload,
    getSensorTerrariumParam, sensorMapTargetsReference, ensureReferenceZone, writeSensorLogAtomic,
    sensorAuthority: sensorAuthorityGroup.service, sensorAuthorityRuntimeSchema: sensorAuthorityGroup.runtimeSchema,
    logicalSeriesResolver: sensorAuthorityGroup.logicalProjectionResolver,
    sensorHistorySource: SENSOR_HISTORY_SOURCE, trendWindowResolver });
  const residentsService = createResidentsService({ fs, path, crypto,
    residentIdPattern: RESIDENT_ID_PATTERN, residentPhotoSlots: RESIDENT_PHOTO_SLOTS,
    pathInsideDir, isLikelyJpeg: mediaSensorsGroup.isLikelyJpeg, normalizeBaselineResidents,
    writeBaselineFiles, evergreenCutover: EVERGREEN_CUTOVER,
    lifecycleRepairFence: (...args) => lifecycleService.assertRepairClearLocked(...args) });
  const feedbackRecovery = createFeedbackService({ fs, evergreenCutover: EVERGREEN_CUTOVER,
    snapshotResidentContext, commitResidentContextEpoch: commitIfResidentContextEpoch });

  return { skippedTimelapseImageCache, renderStates, timelapseGroup, mediaSensorsGroup, residentsService, feedbackRecovery };
}

function createResidentLifecycleGroup({
  runtimeConstants,
  registryService,
  careBaselineConfigGroup,
  generateBaselineMarkdown,
  STAGING_DIR
}) {
  const {
    NOTES_DIR, REGISTRY_FILE, REFERENCE_ROLE, RESIDENT_PROFILE_AUTHORITY_DIR,
    TERRARIUM_ID_PATTERN, RESIDENT_ID_PATTERN, EVERGREEN_CUTOVER
  } = runtimeConstants;
  const { writeFileAtomic, loadRegistry, getRegistryTerrariums, getTerrariumPaths } = registryService;

  const residentlessPublication = createResidentlessPublication({ fs, path, notesDir: NOTES_DIR,
    writeFileAtomic, saveRegistry: registryService.saveRegistry, loadRegistry,
    mutateRegistryDurably: registryService.mutateRegistryDurably });

  const baselineActivation = createBaselineActivationGroup({ capabilities: EVERGREEN_CUTOVER,
    fs, pathImpl: path, notesDir: NOTES_DIR, registryFile: REGISTRY_FILE, loadRegistry,
    mutateRegistryDurably: registryService.mutateRegistryDurably, getTerrariumPaths,
    persistBaseline: careBaselineConfigGroup.persistBaseline, generateBaselineMarkdown, writeFileAtomic,
    writeTerrariumManifest: registryService.writeTerrariumManifest,
    timezone: process.env.TZ || 'Etc/UTC', logger: console,
    requireFormatMarker: () => require('./scripts/evergreen/app-data-format-marker').readMarker({
      stateDir: process.env.EVERGREEN_INSTALLATION_STATE_DIR || path.join(path.dirname(NOTES_DIR), 'evergreen-installation-state') })
  });

  const lifecycleService = createResidentLifecycleService({ fs,
    mutateRegistryDurably: registryService.mutateRegistryDurably, loadRegistry,
    registryRestoreProof: { validateRegistryRestoreBinding, registryRepairIntentSha256 },
    generateMarkdown: generateBaselineMarkdown, now: () => new Date() });

  function protectedResidentPaths(id) {
    const registry = loadRegistry({ strict: true });
    const residentTerrarium = getRegistryTerrariums(registry).find(item => item.id === id && item.role !== REFERENCE_ROLE);
    if (!residentTerrarium) throw Object.assign(new Error('Resident profile terrarium is unavailable.'), { code: 'PROFILE_AUTHORITY_UNAVAILABLE' });
    const notesDir = path.join(NOTES_DIR, id);
    return { terrariumId: id, terrarium: residentTerrarium, notesDir,
      baselineJsonFile: path.join(notesDir, 'enclosure_baseline.json'), baselineFile: path.join(notesDir, 'enclosure_baseline.txt'),
      residentsDir: path.join(notesDir, 'residents') };
  }

  const protectedResidentProfileGroup = createProtectedResidentProfileGroup({ fs,
    profileRoot: RESIDENT_PROFILE_AUTHORITY_DIR, notesDir: NOTES_DIR,
    dataRoots: effectiveResidentProfileIsolationRoots({ runtimeConstants, env: process.env, uploadStagingDir: STAGING_DIR }),
    env: process.env,
    loadAuthority: id => JSON.parse(fs.readFileSync(protectedResidentPaths(id).baselineJsonFile, 'utf8')),
    tPathsFor: protectedResidentPaths,
    lifecycleRepairFence: (...args) => lifecycleService.assertRepairClearLocked(...args),
    terrariumIdPattern: TERRARIUM_ID_PATTERN, residentIdPattern: RESIDENT_ID_PATTERN,
    createResidentProfileAuthorityService, createResidentReferenceMediaService, createProtectedResidentExportService
  });

  registryService.setLifecycleRepairPending(id => lifecycleService.hasPendingRepair({
    baselineJsonFile: path.join(NOTES_DIR, id, 'enclosure_baseline.json') }));
  careBaselineConfigGroup.baselineService.setRepairFence(lifecycleService.assertRepairClearLocked);

  return { residentlessPublication, baselineActivation, lifecycleService, protectedResidentProfileGroup };
}

function resolveServerExecutionContext({ notesDir, runtimeConstants, env, fs, path, spawn, Database, runtimeLifecycle, loadRegistry }) {
  const managedSourceContext = resolveManagedSourceLease({
    notesDir,
    runtimeConstants,
    env,
    fsImpl: fs,
    pathImpl: path,
    baseSpawn: spawn
  });
  const configuredPaths = {
    notesDir: path.resolve(notesDir),
    profileDir: path.resolve(runtimeConstants.RESIDENT_PROFILE_AUTHORITY_DIR),
    timelapseDir: path.resolve(runtimeConstants.TIMELAPSE_DIR),
    authorityDir: path.resolve(env.SENSOR_AUTHORITY_DIR || path.join(path.dirname(notesDir), 'sensor-authority')),
    installationStateDir: path.resolve(env.EVERGREEN_INSTALLATION_STATE_DIR || path.join(path.dirname(notesDir), 'evergreen-installation-state')),
    historyDbPath: env.GAIA_RESTORED_JOB
      ? (env.GAIA_RESTORED_HISTORY_DB ? path.resolve(env.GAIA_RESTORED_HISTORY_DB) : '')
      : path.resolve(env.SENSOR_AUTHORITY_DIR || path.join(path.dirname(notesDir), 'sensor-authority'), 'sensor-authority.db')
  };
  const restoredContext = resolveRestoredInstallationContext({
    env,
    configuredPaths,
    fs,
    Database,
    runtimeLifecycle,
    localAuthEnabled: runtimeConstants.LOCAL_AUTH_ENABLED,
    registryLoader: () => loadRegistry({ strict: true })
  });
  const effectiveEnv = restoredContext?.sanitizedEnv || env;
  return { activeSpawn: managedSourceContext.spawn, restoredContext, effectiveEnv };
}

function createRestoreStagingRuntime({ runtimeConstants, effectiveEnv, registryService, getTerrariumPaths }) {
  const { NOTES_DIR, TERRARIUM_HELPERS_ONLY } = runtimeConstants;
  const STAGING_DIR = effectiveEnv.UPLOAD_STAGING_DIR || path.join(os.tmpdir(), `terrarium-tracker-upload-staging-${process.pid}`);
  const restoreStagingDir = path.resolve(resolveRestoreStagingDir({ env: effectiveEnv, notesDir: NOTES_DIR }));
  const protectedRoots = [...effectiveResidentProfileIsolationRoots({ runtimeConstants, env: effectiveEnv, uploadStagingDir: STAGING_DIR }).slice(0, -1),
    __dirname, path.join(NOTES_DIR, 'auth'), runtimeConstants.RESIDENT_PROFILE_AUTHORITY_DIR,
    effectiveEnv.SENSOR_RECOVERY_ROOT || path.join(path.dirname(NOTES_DIR), 'sensor-recovery'),
    effectiveEnv.EVERGREEN_INSTALLATION_STATE_DIR || path.join(path.dirname(NOTES_DIR), 'evergreen-installation-state'),
    effectiveEnv.BACKUP_KEY_RECOVERY_DELIVERY_DIR, ...runtimeConstants.LEGACY_TIMELAPSE_DIRS]
    .filter(value => typeof value === 'string' && value.length > 0)
    .map(value => path.resolve(value));
  const registryRestoreRecovery = createRegistryRestoreRecovery({
    stagingDir: restoreStagingDir, notesDir: path.resolve(NOTES_DIR), protectedRoots, fsImpl: fs,
    readRegistryPublicationState: registryService.readRegistryPublicationState,
    readRegistrySnapshot: registryService.readRestoreRegistrySnapshot
  });
  registryService.setRestoreRegistryMutationFence(() => {
    if (registryRestoreRecovery.probe()) {
      throw Object.assign(new Error('Registry restore publication requires authorized recovery.'), {
        code: 'REGISTRY_PUBLICATION_PENDING', retryable: true
      });
    }
  });
  const compositionRestoreProof = registryRestoreRecovery.probe();
  initializeUploadDirectories({ fs, stagingDir: STAGING_DIR,
    helpersOnly: TERRARIUM_HELPERS_ONLY || Boolean(compositionRestoreProof), getTerrariumPaths });
  return { STAGING_DIR, restoreStagingDir, registryRestoreRecovery };
}

function composeServer() {
const SENSOR_HISTORY_SOURCE = readSensorHistorySource(process.env);
const runtimeConstants = createRuntimeConstants({ rootDir: __dirname, env: process.env });
const {
  TIMELAPSE_DIR, NOTES_DIR, DEMO_NOTES_DIR, PUBLIC_DIR, REGISTRY_FILE,
  TERRARIUM_ID_PATTERN, TERRARIUM_HELPERS_ONLY, LOCAL_AUTH_ENABLED, LOCAL_AUTH_API_PATHS,
  DIAGNOSTICS_LOG_MAX_EVENTS, DIAGNOSTICS_LOG_MAX_BYTES,
  MAX_ACTIVE_RESIDENTS, RESIDENT_ID_PATTERN, RESIDENT_PHOTO_SLOTS, RESIDENT_PHOTO_QUALITY,
  CAMERA_LOCATION_VALUES, CAMERA_LOCATION_LABELS, REFERENCE_ROLE, REFERENCE_ZONE_ID,
  REFERENCE_ZONE_NAME, RESERVED_TERRARIUM_IDS, EVERGREEN_CUTOVER
} = runtimeConstants;

const { writeFileAtomic } = createAtomicWriter({ fs });
const residentContextReader = createResidentContextReader({ capabilities: EVERGREEN_CUTOVER, snapshot: snapshotResidentContext });
const diagnosticsObservability = createDiagnosticsObservabilityGroup({
  maxEvents: DIAGNOSTICS_LOG_MAX_EVENTS, maxBytes: DIAGNOSTICS_LOG_MAX_BYTES,
  redactionOptions: { notesDir: NOTES_DIR, timelapseDir: TIMELAPSE_DIR,
    timelapseHostDir: process.env.TIMELAPSE_HOST_DIR || '', publicDir: PUBLIC_DIR },
  underlying: console, dateFactory: () => new Date(), onRecord: createSentryDiagnosticsSink()
});

const registryService = createRegistryGroup({ fs, path, notesDir: NOTES_DIR, publicDir: PUBLIC_DIR,
  registryFile: REGISTRY_FILE, terrariumIdPattern: TERRARIUM_ID_PATTERN,
  reservedTerrariumIds: RESERVED_TERRARIUM_IDS, referenceRole: REFERENCE_ROLE,
  referenceZoneId: REFERENCE_ZONE_ID, referenceZoneName: REFERENCE_ZONE_NAME,
  localAuthApiPaths: LOCAL_AUTH_API_PATHS, writeFileAtomic });
const { writeSensorLogAtomic, loadRegistry, getRegistryTerrariums,
  ensureTerrariumManifests, getSensorTerrariumParam, getTerrariumPaths } = registryService;

const { activeSpawn, restoredContext, effectiveEnv } = resolveServerExecutionContext({
  notesDir: NOTES_DIR,
  runtimeConstants,
  env: process.env,
  fs,
  path,
  spawn,
  Database,
  runtimeLifecycle,
  loadRegistry
});

const { localAuthRuntime, authService, keeperContinuityService } = createAuthRuntime({
  notesDir: NOTES_DIR, env: effectiveEnv, runtimeLifecycle, enabled: LOCAL_AUTH_ENABLED });
const { getLocalAuthService } = authService;
const piClient = restoredContext?.enabled
  ? restoredContext.inertPi
  : createPiClient({ runtimeLifecycle, baseUrl: Object.prototype.hasOwnProperty.call(effectiveEnv, 'PI_API_URL')
      ? effectiveEnv.PI_API_URL : DEFAULT_PI_API_URL });
if (!restoredContext?.enabled) {
  wrapPiClientForDemo(piClient);
}

const { STAGING_DIR, restoreStagingDir, registryRestoreRecovery } = createRestoreStagingRuntime({
  runtimeConstants, effectiveEnv, registryService, getTerrariumPaths });

const baselineResidentHelpers = createBaselineResidentGroup({
  path, residentIdPattern: RESIDENT_ID_PATTERN, residentPhotoSlots: RESIDENT_PHOTO_SLOTS,
  residentPhotoQuality: RESIDENT_PHOTO_QUALITY, maxActiveResidents: MAX_ACTIVE_RESIDENTS,
  cameraLocationValues: CAMERA_LOCATION_VALUES, cameraLocationLabels: CAMERA_LOCATION_LABELS,
  sanitizeEnvironmentTargets: (...args) => careBaselineConfigGroup.sanitizeEnvironmentTargets(...args),
  emptyBaseline: (...args) => careBaselineConfigGroup.emptyBaseline(...args),
  normalizeBaselineCareProfiles: (...args) => careBaselineConfigGroup.normalizeBaselineCareProfiles(...args),
  residentPhotoRelativePath: (...args) => residentsService.residentPhotoRelativePath(...args),
  safeResidentReferencePhotoPath: (...args) => residentsService.safeResidentReferencePhotoPath(...args)
});
const { normalizeBaselineResidents } = baselineResidentHelpers;
const sensorAuthorityGroup = restoredContext?.enabled
  ? restoredContext.sensorAuthorityGroup
  : createSensorAuthorityGroup({ env: effectiveEnv, notesDir: NOTES_DIR,
      runtimeLifecycle,
      authDir: path.join(NOTES_DIR, 'auth'), registryFile: REGISTRY_FILE, referenceZoneId: REFERENCE_ZONE_ID,
      loadRegistry, getRegistryTerrariums, fs, Database });
if (SENSOR_HISTORY_SOURCE === 'server' || restoredContext?.enabled) sensorAuthorityGroup.service.assertHistoryReadReady();
const careBaselineConfigGroup = createCareBaselineConfigGroup({ fs, getTerrariumPaths,
  residentContextReader, ...baselineResidentHelpers, formatScheduleEntry });
const { generateBaselineMarkdown, writeBaselineFiles } = careBaselineConfigGroup;
const {
  residentlessPublication, baselineActivation, lifecycleService, protectedResidentProfileGroup
} = createResidentLifecycleGroup({
  runtimeConstants, registryService, careBaselineConfigGroup, generateBaselineMarkdown, STAGING_DIR
});

const {
  skippedTimelapseImageCache, renderStates, timelapseGroup, mediaSensorsGroup, residentsService, feedbackRecovery
} = createMediaAndSensorsPipeline({
  runtimeConstants, runtimeLifecycle, registryService, sensorAuthorityGroup,
  lifecycleService, writeBaselineFiles, normalizeBaselineResidents, piClient,
  SENSOR_HISTORY_SOURCE: restoredContext?.enabled ? 'server' : SENSOR_HISTORY_SOURCE,
  spawn: activeSpawn, STAGING_DIR, restoreStagingDir
});

const routeWiring = wireServerRoutes({ ...buildRouteWiringDeps({ rootDir: __dirname, runtimeConstants,
  runtimeLifecycle, Database,
  registryService, baselineResidentHelpers, careBaselineConfigGroup, timelapseGroup, residentsService,
  mediaSensorsGroup, diagnosticsObservability, authService, piClient, renderStates,
  stagingDir: STAGING_DIR, writeFileAtomic, machineAuthority: sensorAuthorityGroup,
  protectedResidentProfileGroup,
  core: { fs, path, os, crypto, spawn: activeSpawn },
  restoredInstallationContext: restoredContext,
  env: effectiveEnv,
  lifecycleService, keeperContinuityService }), restoreStagingDir, registryRestoreRecovery });
const { app, runtime } = createHttpRuntime({ runtimeConstants, runtimeLifecycle, registryService,
  mediaSensorsGroup, timelapseGroup, diagnosticsObservability, authService, localAuthRuntime, piClient,
  skippedTimelapseImageCache, renderStates, routeWiring, baselineResidentHelpers, generateBaselineMarkdown,
  restoredInstallationGate: restoredContext?.restoredGate });
app.__baselineActivation = baselineActivation;

if (require.main === module) {
  const PORT = process.env.PORT || 3003;
  const listenTarget = resolveListenTarget({ port: PORT, bindHost: process.env.BIND_HOST, restored: restoredContext?.enabled });
  void runtimeProcess.start(async () => {
    const startupRestoreProof = registryRestoreRecovery.probe();
    if (!restoredContext?.enabled) {
      if (!TERRARIUM_HELPERS_ONLY) {
        registryService.holdUnsettledCameras(startupRestoreProof);
        if (!startupRestoreProof) {
          registryService.recoverPendingPublicationAtStartup(lifecycleService);
          ensureTerrariumManifests();
        }
        const startupRegistry = startupRestoreProof
          ? startupRestoreProof.registrySnapshot.registry
          : registryService.loadRegistry({ strict: true });
        const registered = registryService.getAnimalTerrariums(startupRegistry).map(terrarium => terrarium.id);
        const discovered = lifecycleService.discoverRestoreRepairIds({ notesDir: NOTES_DIR,
          terrariumIdPattern: TERRARIUM_ID_PATTERN,
          referenceIds: startupRegistry.terrariums.filter(terrarium => registryService.isReferenceZone(terrarium)).map(terrarium => terrarium.id) });
        for (const id of [...new Set([...registered, ...discovered, ...(startupRestoreProof?.repairIds || [])])].sort()) {
          const tPaths = registered.includes(id) ? getTerrariumPaths(id) : {
            terrariumId: id, terrarium: { id }, notesDir: path.join(NOTES_DIR, id),
            baselineFile: path.join(NOTES_DIR, id, 'enclosure_baseline.txt'),
            baselineJsonFile: path.join(NOTES_DIR, id, 'enclosure_baseline.json')
          };
          if (startupRestoreProof?.repairIds.includes(id)) {
            const intent = lifecycleService.inspectRegistryRestoreRepairIntentLocked(tPaths, startupRestoreProof.binding);
            const state = startupRestoreProof.job.registryRestoreState;
            const roster = state?.repairIntents;
            const expected = roster?.find(item => item.terrariumId === id);
            if ((intent && (intent.terrariumId !== id || (roster && intent.intentSha256 !== expected?.intentSha256))) ||
                (expected && !intent && !state.cleanupAuthorization)) {
              throw Object.assign(new Error('Registry restore repair intent does not match its authorized roster.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
            }
            continue;
          }
          if (startupRestoreProof && lifecycleService.hasPendingRepair(tPaths)) {
            throw Object.assign(new Error('Unrelated lifecycle recovery is blocked by pending registry restore proof.'), { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
          }
          if (!startupRestoreProof && !registryService.deferOrdinaryRestoreRepair(tPaths)) await lifecycleService.recoverAtStartup(tPaths);
        }
      }
      if (!startupRestoreProof) {
        if (EVERGREEN_CUTOVER.residentless_creation === true) await residentlessPublication.recover();
        await baselineActivation.verify();
        await recoverFeedbackBeforeStartup({ capabilities: EVERGREEN_CUTOVER, loadRegistry,
          getRegistryTerrariums, getTerrariumPaths,
          recoverPendingFeedbackTransactions: feedbackRecovery.recoverPendingFeedbackTransactions });
      }
    }
    if (LOCAL_AUTH_ENABLED) {
      ensureAuthStorage(NOTES_DIR);
      if (typeof getLocalAuthService().ready === 'function') await getLocalAuthService().ready();
      if (!getLocalAuthService().humanAuthAvailable()) throw new Error('Local Auth startup recovery incomplete');
      console.log('Local Auth storage ready. Setup token is stored in NOTES_DIR/setup-token.txt.');
    }
    if (!runtimeLifecycle.isAccepting()) return;
    if (!process.env.JEST_WORKER_ID && !TERRARIUM_HELPERS_ONLY && !restoredContext?.enabled && !startupRestoreProof) {
      startSchedulers({ runtime, cron, fs, path, piClient: runtime.services.piClient,
        loadRegistry, getRegistryTerrariums, getSensorTerrariumParam, getTerrariumPaths,
        writeSensorLogAtomic, sensorHistorySource: SENSOR_HISTORY_SOURCE,
        sweepIdleSessionWorkspaces: getSentry() ? createMonitoredCronRunner(sweepIdleSessionWorkspaces,
          { monitorSlug: 'gaia-demo-workspace-sweep', schedule: '17 * * * *' }) : sweepIdleSessionWorkspaces,
        demoNotesDir: DEMO_NOTES_DIR, notesDir: NOTES_DIR,
        demoWorkspaceIdleTtlMs: DEFAULT_WORKSPACE_IDLE_TTL_MS, logger: console, now: () => new Date() });
      routeWiring.startSmartPlugSync();
      routeWiring.startBuzz();
      routeWiring.weeklyReports.startSchedule(cron, runtimeLifecycle);
      routeWiring.keeperAiService?.startWeeklySchedule?.(runtimeLifecycle);
      routeWiring.backupScheduler?.startSchedule(cron, runtimeLifecycle);
    }
    const listener = runtimeProcess.listen(app, listenTarget, () =>
      console.log(`Gaia Terrarium Tracker Backend listening on port ${listener.address()?.port ?? PORT}`));
  });
}

if (runtimeProcess && getSentry()) runtimeProcess.registerAfterDrain(() => closeSentry(1500));
return app;
}

try { module.exports = composeServer(); }
catch (error) {
  if (!runtimeProcess) throw error;
  runtimeProcess.reportInitializationFailure('composition', error);
}
