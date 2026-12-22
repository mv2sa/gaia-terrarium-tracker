'use strict';

// Orchestrates Express route registration for the whole app. Each cohesive group of routers lives
// in its own `lib/route-wiring/*.js` module (see docs/backend-architecture.md); this file threads
// the shared cross-cutting values (`arcadiaRouteDeps`, `demoScopeResolver`,
// `diagnosticService`, and the bound `mountUploadsRoute` factory) between them in the exact order
// the routes must be registered, then returns the mount functions `create-app.js` composes.

const { createAuthRouter, createAuthAuditRouter, createAuthAccountsRouter } = require('../routes/auth');
const { createVersionRouter } = require('../routes/version');
const { createMountAuthV2PreParser } = require('../lib/auth-v2/auth-v2-mount');
const { authStoragePaths } = require('../lib/auth-bootstrap');
const { createVersionService } = require('./services/version');
const { createInvitationService } = require('./services/invitations');
const { createRateLimiter } = require('./local-auth');
const { createInvitationAcceptanceRouter, createInvitationManagementRouter } = require('../routes/invitations');
const { createPasskeyRegistrationRouter } = require('./route-wiring/passkey-registration-wiring');
const { createPasskeySigninRouter } = require('./route-wiring/passkey-signin-wiring');
const { createPasskeyReauthRouter } = require('./route-wiring/passkey-reauth-wiring');
const { createArcadiaRouteDeps } = require('./route-wiring/arcadia-route-deps');
const { mountSetupSafetyRoutes } = require('./route-wiring/setup-safety-routes');
const { mountBackupDiagnosticsRoutes } = require('./route-wiring/backup-diagnostics-routes');
const { createSettingsComposition, mountDemoConfigRoutes } = require('./route-wiring/demo-config-routes');
const { createUploadsRouterMountFactory } = require('./route-wiring/uploads-mount');
const { mountObservationIntakeRoutes } = require('./route-wiring/observation-intake-routes');
const { createCameraRetirement } = require('./camera-retirement');
const { stageCameraRemoval } = require('./camera-retirement-store');
const { mountCameraLiveRoutes } = require('./route-wiring/camera-live-routes');
const { mountResidentsMediaRoutes } = require('./route-wiring/residents-media-routes');
const { mountMediaCareRoutes, createImagesRouterMount } = require('./route-wiring/media-care-routes');
const { mountTerrariumSensorRoutes } = require('./route-wiring/terrarium-sensor-routes');
const { mountMachineRoutes } = require('./route-wiring/machine-routes');
const { mountProtectedResidentProfileRoutes } = require('./route-wiring/protected-resident-profile-routes');
const { createResidentProfileRouter } = require('../routes/resident-profile');
const { createSensorAuthorityRouter } = require('../routes/sensor-authority');
const { createKeeperAiService } = require('./services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { createDemoSessionGuard } = require('./keeper-ai/runtime-guards');
const { createCareContextReader } = require('./route-wiring/keeper-ai-care-context');
const { createFleetBriefingContextReader } = require('./route-wiring/keeper-ai-fleet-context');
const { createTroubleshooterContextReader } = require('./route-wiring/keeper-ai-troubleshooter-context');
const { appendAuditEvent } = require('./auth-audit');
const { createSensorAssignmentBrowserService } = require('./services/sensor-assignment-browser');
const { mountOverviewTimelineRoutes } = require('./route-wiring/overview-timeline-routes');
const { mountFleetReviewRoutes } = require('./route-wiring/fleet-review-routes');
const { createFleetReviewService } = require('./services/fleet-review');
const { createFleetReviewRouter } = require('../routes/fleet-review');
const { mountResidentWeightRoutes } = require('./route-wiring/resident-weight-routes');
const { createResidentWeightsService } = require('./services/resident-weights');
const { createResidentWeightsRouter } = require('../routes/resident-weights');
const { mountResidentLengthRoutes } = require('./route-wiring/resident-length-routes');
const { createResidentLengthsService } = require('./services/resident-lengths');
const { createResidentLengthsRouter } = require('../routes/resident-lengths');
const { mountResidentNoteRoutes } = require('./route-wiring/resident-note-routes');
const { createResidentNotesService } = require('./services/resident-notes');
const { createResidentNotesRouter } = require('../routes/resident-notes');
const { createRuntimeRouter } = require('./runtime-router');
const { createRuntimeRouteDeps } = require('./server-wiring/runtime-route-deps');

// Cross-store activation bridge for SG-02 invited-account activation. When enabled, the invitation
// service (SQLite) is given callbacks that resolve the Local Auth service (JSON) LAZILY at call
// time — composition-root wiring only, so neither service imports the other. When disabled it
// returns an empty object so activate() stays dormant (fails closed with 503).
function createInvitedActivationBridge(getLocalAuthService, enabled) {
  if (!enabled) return {};
  return {
    activateLocalInvitedAccount: input => getLocalAuthService().activateInvitedAccount(input),
    findLocalInvitedAccountBinding: invitationId => getLocalAuthService().findInvitedAccountBinding(invitationId),
    localIdentifierExists: email => getLocalAuthService().identifierExists(email)
    , localInvitationEligible: email => getLocalAuthService().invitationIdentityEligible(email)
  };
}

function createPasskeyRouteGroup({ env, notesDir, getLocalAuthService, reauthGrantStore, logger, runtimeLifecycle, routeRuntime }) {
  const common = { env, notesDir, authStoragePaths, logger, runtimeLifecycle, ...routeRuntime };
  return {
    registration: createPasskeyRegistrationRouter({ ...common, getLocalAuthService }),
    signin: createPasskeySigninRouter({ ...common, getLocalAuthService }),
    reauth: createPasskeyReauthRouter({ ...common, getLocalAuthService, reauthGrantStore })
  };
}

function buildInvitationInfrastructure({ runtimeLifecycle, notesDir, invitationDeliveryHook, localAuthEnabled, getLocalAuthService }) {
  const invitationService = createInvitationService({
    runtimeLifecycle,
    notesDir,
    authV2Enabled: process.env.AUTH_V2_ENABLED === '1',
    deliveryHook: invitationDeliveryHook,
    localAuthEnabled,
    activationRateLimiter: createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000 }),
    ...createInvitedActivationBridge(getLocalAuthService, process.env.AUTH_V2_INVITED_ACTIVATION === '1')
  });
  const activationLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000 });
  return { invitationService, activationLimiter };
}

function buildSensorAssignmentBrowserService({ machineAuthority, REFERENCE_ZONE_ID, sensorsService, fs, path, notesDir }) {
  return createSensorAssignmentBrowserService({
    withAssignmentRequest: machineAuthority.withAssignmentRequest,
    withAssignmentReadOnlyRequest: machineAuthority.withAssignmentReadOnlyRequest,
    withLogicalImportMaintenance: machineAuthority.withLogicalImportMaintenance,
    authorityService: machineAuthority.service,
    authorityDir: machineAuthority.config?.authorityDir,
    fs,
    path,
    runtimeSchema: machineAuthority.runtimeSchema,
    controlsEnabled: machineAuthority.assignmentControlsEnabled,
    purposeEditEnabled: machineAuthority.purposeEditEnabled,
    referenceZoneId: REFERENCE_ZONE_ID,
    ensureReferenceZone: sensorsService.ensureReferenceZone,
    validateTerrarium: machineAuthority.validateTerrarium,
    audit: appendAuditEvent.bind(null, notesDir),
    onAuditError: (error, fields) => console.error('[sensor-assignment] post-commit audit failed', { event: fields.event, operationId: fields.operationId, nodeId: fields.nodeId, reason: error.message })
  });
}

function mountCoreApplicationRoutes({ deps, registerApp, NOTES_DIR, arcadiaRouteDeps, fs }) {
  let restoreCoordinator;
  let reportRestoreEpoch = 0;
  const keeperAi = { service: null };
  const fleetReview = { service: null };
  registerApp(app => app.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && /^\/api\/(?:baseline|config|buzz|terrariums|experimental-features|sensors\/(?:map|assign|reassign|move|logical-series))(?:\/|$)/.test(req.path)) {
      res.once('finish', () => { if (res.statusCode >= 200 && res.statusCode < 300) fleetReview.service?.invalidateCache(); });
    }
    next();
  }));
  const isRestoreBlocked = () => !restoreCoordinator || restoreCoordinator.restoreBlocked();
  const restoreEpoch = () => reportRestoreEpoch;
  const settings = createSettingsComposition(deps, isRestoreBlocked, restoreEpoch);
  deps = { ...deps, ...settings };
  const reportRestoreFence = {
    isBlocked: isRestoreBlocked,
    epoch: restoreEpoch
  };
  const overviewTimeline = mountOverviewTimelineRoutes({ ...deps,
    restoreBlocked: isRestoreBlocked }, registerApp);
  const { setupRetestBuckets } = mountSetupSafetyRoutes(deps, registerApp);
  let backupSchedulerRef = null;
  const { backupExportJobs, backupExportState, backupScheduler, diagnosticService } = mountBackupDiagnosticsRoutes({ ...deps,
    reportRestoreFence,
    onRestoreCoordinator: coordinator => {
      restoreCoordinator = coordinator;
      const previousOnRestoreMutation = coordinator.onRestoreMutation;
      coordinator.onRestoreMutation = (...args) => {
        reportRestoreEpoch += 1;
        previousOnRestoreMutation?.(...args);
        overviewTimeline.scopes.revokeAll();
        keeperAi.service?.revokeAllReviews?.();
        fleetReview.service?.invalidateCache();
        backupSchedulerRef?.notifyRestoreMutation?.();
        settings.buzz?.notifyRestoreMutation?.();
      };
    } }, registerApp);
  backupSchedulerRef = backupScheduler;
  mountProtectedResidentProfileRoutes(deps, registerApp, deps.protectedResidentProfileGroup, createResidentProfileRouter, {
    references: overviewTimeline.references,
    resolveScope: overviewTimeline.scopes.request
  });
  const { demoScopeResolver } = mountDemoConfigRoutes({
    ...deps,
    onKeeperAiFlagChanged: enabled => { if (enabled) keeperAi.service?.notifyExperimentalChanged?.(); }
  }, registerApp);
  fleetReview.service = mountFleetReviewRoutes({ ...deps, demoScopeResolver, restoreBlocked: isRestoreBlocked,
    createFleetReviewService, createFleetReviewRouter }, registerApp);
  mountResidentWeightRoutes({ ...deps, restoreBlocked: isRestoreBlocked }, registerApp,
    { createResidentWeightsService, createResidentWeightsRouter });
  mountResidentLengthRoutes({ ...deps, restoreBlocked: isRestoreBlocked }, registerApp,
    { createResidentLengthsService, createResidentLengthsRouter });
  mountResidentNoteRoutes({ ...deps, restoreBlocked: isRestoreBlocked }, registerApp,
    { createResidentNotesService, createResidentNotesRouter });
  const mountUploadsRoute = createUploadsRouterMountFactory(deps, { arcadiaRouteDeps, demoScopeResolver });

  mountObservationIntakeRoutes(deps, registerApp, { arcadiaRouteDeps });
  mountCameraLiveRoutes(deps, registerApp);
  mountResidentsMediaRoutes(deps, registerApp, { arcadiaRouteDeps, demoScopeResolver, diagnosticService, mountUploadsRoute });
  mountMediaCareRoutes({
    ...deps,
    references: overviewTimeline.references,
    resolveScope: overviewTimeline.scopes.request,
    originals: overviewTimeline.originals
  }, registerApp);

  const careContextReader = createCareContextReader({
    baselineService: deps.services?.baselineService,
    capabilities: deps.constants?.evergreenCutover,
    fs,
    helpers: deps.helpers
  });
  const installationTimezone = deps.constants?.INSTALLATION_TIMEZONE || process.env.TZ || 'Etc/UTC';
  const resolveRegisteredWeeklyScope = (paths, id) => {
    const registry = deps.registry.loadRegistry({ strict: true });
    const found = deps.registry.getRegistryTerrariums(registry).find(item => item?.id === id);
    if (!found || paths?.demo === true) return null;
    const kind = typeof deps.registry.isReferenceZone === 'function' && deps.registry.isReferenceZone(found) ? 'reference' : 'enclosure';
    return { id: found.id, kind, name: found.name || found.id };
  };
  const keeperAiService = (deps.services && deps.services.keeperAiService) || createKeeperAiService({
    notesDir: NOTES_DIR,
    diagnosticService,
    reportRestoreFence,
    careContextReader,
    readFleetBriefingInputs: createFleetBriefingContextReader({ getFleetReviewService: () => fleetReview.service,
      registry: deps.registry, sensorsService: deps.services?.sensorsService, now: deps.core?.clock || Date.now }),
    readTroubleshooterInputs: createTroubleshooterContextReader({
      fs,
      path: deps.core.path,
      registry: deps.registry,
      getFleetReviewService: () => fleetReview.service,
      sensorsService: deps.services?.sensorsService,
      diagnosticService,
      backupScheduler,
      backupExportState,
      timelapse: deps.timelapse,
      readBuzzSnapshot: () => { try { return deps.buzz?.snapshot?.() || null; } catch (_) { return null; } },
      cameraLiveConfigExists: id => { try { return Boolean(deps.cameras?.cameraLiveConfigExists?.(id)); } catch (_) { return false; } },
      notesDir: NOTES_DIR,
      publicDir: deps.paths?.PUBLIC_DIR || '',
      timelapseDir: deps.paths?.TIMELAPSE_DIR || '',
      timelapseHostDirConfigured: Boolean(String((deps.env || process.env)?.TIMELAPSE_HOST_DIR || '').trim()),
      registryFile: deps.paths?.REGISTRY_FILE || '',
      piApiConfigured: () => Boolean(String((deps.env || process.env)?.PI_API_URL || '').trim()),
      restoreBlocked: isRestoreBlocked,
      restoredMode: () => Boolean(deps.restoredInstallationContext?.enabled),
      timezone: installationTimezone,
      now: deps.core?.clock || Date.now
    }),
    localAuthEnabled: deps.auth?.localAuthEnabled,
    getLocalAuthService: deps.auth?.getLocalAuthService,
    resolveDay: date => deps.helpers.getLocalDateStr(date),
    isExperimentalEnabled: () => {
      try { return deps.experimentalFeaturesService?.readExperimentalFeatures?.().features?.keeper_ai === true; }
      catch (_) { return false; }
    },
    listWeeklyScopes: () => deps.registry.getRegistryTerrariums(deps.registry.loadRegistry({ strict: true })),
    pathsForScope: id => deps.registry.getTerrariumPaths(id),
    resolveWeeklyScope: resolveRegisteredWeeklyScope,
    listWeeklyRevisions: scope => diagnosticService.weeklyReports?.listRevisions?.(scope) || [],
    getDeterministicWeeklyFailure: id => {
      const paths = deps.registry.getTerrariumPaths(id);
      const scope = resolveRegisteredWeeklyScope(paths, id);
      return scope ? (diagnosticService.weeklyReports?.getFailureForScope?.(scope, id) || null) : null;
    },
    timezone: installationTimezone,
    resolveCurrentScope: req => {
      const id = req.query?.terrarium;
      if (typeof id !== 'string' || req.tPaths?.demo) return null;
      const registry = deps.registry.loadRegistry({ strict: true });
      const found = deps.registry.getRegistryTerrariums(registry).find(item => item.id === id);
      if (!found) return null;
      const kind = typeof deps.registry.isReferenceZone === 'function' && deps.registry.isReferenceZone(found) ? 'reference' : 'enclosure';
      return { canonicalTerrariumId: id, workspaceKey: NOTES_DIR, isDemo: false, tPaths: deps.registry.getTerrariumPaths(id), kind, name: found.name || id };
    },
    isActiveDemoSession: createDemoSessionGuard(demoScopeResolver),
    fetch: deps.core?.fetch || globalThis.fetch,
    fs,
    path: deps.core.path,
    crypto: deps.core.crypto,
    clock: deps.core.clock || (() => Date.now()),
    logger: console
  });
  keeperAi.service = keeperAiService;
  diagnosticService.weeklyReports?.setOnWeeklyPublished?.(() => keeperAiService.notifyWeeklyPublished?.());
  registerApp(app => {
    app.use(createKeeperAiRouter({ ...deps.routeRuntime, service: keeperAiService }));
  });

  return {
    overviewTimeline,
    setupRetestBuckets,
    backupExportJobs,
    backupExportState,
    backupScheduler,
    diagnosticService,
    demoScopeResolver,
    keeperAiService,
    smartPlugSync: settings.smartPlugSync,
    revokeDisabledPush: settings.buzz.revokeDisabledPush,
    startBuzz: settings.startBuzz,
    startSmartPlugSync: settings.startSmartPlugSync
  };
}

function wireServerRoutes(deps) {
  const cameraRetirement = deps.cameras?.deleteConfig && createCameraRetirement({
    loadRegistry: deps.registry.loadRegistry,
    stageConfig: (terrariumId, cleanupOnly) => stageCameraRemoval({ fs: deps.core.fs, path: deps.core.path, authDir: deps.cameras.authDir, terrariumId, cleanupOnly })
  });
  deps = { ...deps, cameraRetirement, routeRuntime: deps.routeRuntime || createRuntimeRouteDeps() };
  const pendingAppRegistrations = [];
  function registerApp(registration) {
    pendingAppRegistrations.push(registration);
  }

  const { fs } = deps.core;
  const { NOTES_DIR, DEMO_NOTES_DIR, STAGING_DIR } = deps.paths;
  const {
    createUploadMiddleware,
    demoWorkspaceMaxBytes,
    directorySizeBytes,
    touchWorkspaceActivity,
    assertWorkspaceGeneration,
    withWorkspaceLifecycleLock,
    deriveWorkspaceKey,
    deleteSessionWorkspace
  } = deps.infrastructure;
  const { getLocalAuthService, renderLocalAuthPage, renderLocalAuthRecoveryPage, renderInvitationAcceptPage, renderPasswordResetPage, renderPasswordResetRequestPage, localAuthEnabled, clearSessionCookie, reauthGrantStore, reauthRateLimit } = deps.auth;
  const machineAuthority = deps.machineAuthority;
  const sensorAuthorityRouter = createSensorAuthorityRouter({ ...deps.routeRuntime, service: machineAuthority.service, localAuthEnabled, appendAuditEvent: appendAuditEvent.bind(null, NOTES_DIR) });
  const versionService = createVersionService({ env: process.env, uptime: process.uptime });
  const mountAuthV2PreParser = createMountAuthV2PreParser({
    runtimeLifecycle: deps.runtimeLifecycle,
    env: process.env,
    authStoragePaths,
    notesDir: NOTES_DIR,
    logger: console
  });
  const { invitationService, activationLimiter } = buildInvitationInfrastructure({
    runtimeLifecycle: deps.runtimeLifecycle,
    notesDir: NOTES_DIR,
    invitationDeliveryHook: deps.auth.invitationDeliveryHook,
    localAuthEnabled,
    getLocalAuthService
  });

  const passkeyRoutes = createPasskeyRouteGroup({ env: process.env, notesDir: NOTES_DIR,
    routeRuntime: deps.routeRuntime,
    getLocalAuthService, reauthGrantStore, logger: console, runtimeLifecycle: deps.runtimeLifecycle });

  const arcadiaRouteDeps = createArcadiaRouteDeps({
    runtimeLifecycle: deps.runtimeLifecycle,
    fs,
    stagingDir: STAGING_DIR,
    createUploadMiddleware,
    maxBytes: demoWorkspaceMaxBytes,
    directorySizeBytes,
    touchWorkspaceActivity,
    assertWorkspaceGeneration,
    withWorkspaceLifecycleLock
  });

  const {
    overviewTimeline, setupRetestBuckets, backupExportJobs, backupExportState, backupScheduler, diagnosticService, demoScopeResolver,
    keeperAiService, smartPlugSync, startSmartPlugSync, startBuzz, revokeDisabledPush
  } = mountCoreApplicationRoutes({ deps, registerApp, NOTES_DIR, arcadiaRouteDeps, fs });

  const assignmentBrowserService = buildSensorAssignmentBrowserService({
    machineAuthority,
    REFERENCE_ZONE_ID: deps.constants.REFERENCE_ZONE_ID,
    sensorsService: deps.services.sensorsService,
    fs: deps.core.fs,
    path: deps.core.path,
    notesDir: NOTES_DIR
  });
  const { terrariumsService } = mountTerrariumSensorRoutes({
    ...deps,
    smartPlugSync,
    onBeforeDeleteTerrarium: (id, info) => keeperAiService.revokeScopeConsent?.(id, info)
  }, registerApp, {
    demoScopeResolver, diagnosticService, machineAuthority, assignmentBrowserService,
    appendAuditEvent
  });

  function mountRegisteredRoutes(app, runtime) {
    app = createRuntimeRouter(app);
    app.use(sensorAuthorityRouter);
    app.use(createInvitationManagementRouter({ ...deps.routeRuntime, service: invitationService }));
    app.use(createAuthAuditRouter({
      ...deps.routeRuntime,
      notesDir: NOTES_DIR,
      getLocalAuthService,
      localAuthEnabled,
      logger: console
    }));
    app.use(createAuthAccountsRouter({
      ...deps.routeRuntime,
      revokeDisabledPush,
      getLocalAuthService,
      localAuthEnabled,
      reauthGrantStore,
      clearSessionCookie: deps.auth.clearSessionCookie,
      logger: console
    }));
    app.use(passkeyRoutes.registration);
    app.use(passkeyRoutes.reauth);
    pendingAppRegistrations.forEach(registration => registration(app, runtime));
  }

  function mountAuthRoutes(app) {
    app = createRuntimeRouter(app);
    app.use('/api/auth/logout', (req, res, next) => {
      const session = localAuthEnabled() ? getLocalAuthService().sessionFromRequest(req)?.session?.id : null;
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300 && session) overviewTimeline.scopes.logout({ auth: { session: { id: session } } });
      });
      next();
    });
    app.use(createVersionRouter({ ...deps.routeRuntime, service: versionService }));
    app.use(createAuthRouter({
      ...deps.routeRuntime,
      getLocalAuthService,
      renderLocalAuthPage,
      renderLocalAuthRecoveryPage,
      renderPasswordResetPage,
      renderPasswordResetRequestPage,
      localAuthEnabled,
      reauthGrantStore,
      reauthRateLimit,
      clearSessionCookie,
      deriveWorkspaceKey,
      deleteSessionWorkspace,
      demoNotesDir: DEMO_NOTES_DIR,
      notesDir: NOTES_DIR,
      logger: console
    }));
    app.get('/accept-invite', renderInvitationAcceptPage);
    app.use(createInvitationAcceptanceRouter({ ...deps.routeRuntime, service: invitationService, activationLimiter }));
    app.use(passkeyRoutes.signin);
  }

  function mountImageRoutes(app) {
    app.use(createImagesRouterMount(deps));
  }

  function mountMachineRoutesRuntime(app) {
    mountMachineRoutes(createRuntimeRouter(app), machineAuthority);
  }

  return {
    mountRegisteredRoutes,
    mountAuthRoutes,
    mountAuthV2PreParser,
    mountImageRoutes,
    mountMachineRoutes: mountMachineRoutesRuntime,
    backupExportJobs,
    backupExportState,
    backupScheduler,
    setupRetestBuckets,
    demoScopeResolver,
    terrariumsService,
    overviewTimeline,
    machineAuthority: machineAuthority.service,
    keeperAiService,
    weeklyReports: diagnosticService.weeklyReports,
    startSmartPlugSync, startBuzz
  };
}

module.exports = { wireServerRoutes, createInvitedActivationBridge };
