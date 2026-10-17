'use strict';

const { createApp } = require('./create-app');
const { createRuntimeContext } = require('./runtime-context');

function setAppShellNoCacheHeaders(res, filePath) {
  if (/\.(?:html|js|css)$/i.test(filePath)) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
  }
}

function buildRuntimeServices(services, routeWiring) {
  return {
    registry: services.registryService,
    observations: services.observationsService,
    terrariums: routeWiring.terrariumsService,
    sensors: services.sensorsService,
    sensorAuthority: routeWiring.machineAuthority,
    piClient: services.piClient,
    localAuthRuntime: services.localAuthRuntime,
    getLocalAuthService: services.getLocalAuthService,
    findLatestGeneratedTimelapseVideo: services.findLatestGeneratedTimelapseVideo,
    getRenderState: services.getRenderState,
    diagnosticsLogRing: services.diagnosticsLogRing,
    diagnosticsLogger: services.diagnosticsLogger,
    isActiveDemoSession: routeWiring.demoScopeResolver.isActiveDemoSession
  };
}

function createServerRuntimeApp(deps) {
  const {
    paths,
    state,
    services,
    middleware,
    routeWiring,
    contracts,
    startSchedulers,
    lifecycle,
    runtimeLifecycle = lifecycle,
    trustProxy
  } = deps;
  const runtime = createRuntimeContext({
    runtimeLifecycle,
    publicDir: paths.publicDir,
    trustProxy,
    setAppShellNoCacheHeaders,
    mountAuthRoutes: routeWiring.mountAuthRoutes,
    mountAuthV2PreParser: routeWiring.mountAuthV2PreParser,
    mountRoutes: routeWiring.mountRegisteredRoutes,
    mountImageRoutes: routeWiring.mountImageRoutes,
    mountMachineRoutes: routeWiring.mountMachineRoutes,
    paths: {
      notesDir: paths.notesDir,
      timelapseDir: paths.timelapseDir,
      publicDir: paths.publicDir,
      defaultTimelapseVideoPath: paths.defaultTimelapseVideoPath
    },
    state: {
      backupExportJobs: routeWiring.backupExportJobs,
      backupExportState: routeWiring.backupExportState,
      setupRetestBuckets: routeWiring.setupRetestBuckets,
      skippedTimelapseImageCache: state.skippedTimelapseImageCache,
      renderStates: state.renderStates
    },
    services: buildRuntimeServices(services, routeWiring),
    middleware: {
      restoredInstallationGate: middleware.restoredInstallationGate,
      terrariumScoping: {
        explicitTerrariumId: middleware.explicitTerrariumId,
        invalidTerrariumId: middleware.invalidTerrariumId,
        getTerrariumPaths: middleware.getTerrariumPaths,
        rejectUnresolvedTerrariumScope: middleware.rejectUnresolvedTerrariumScope,
        isTerrariumScopedRequestPath: middleware.isTerrariumScopedRequestPath,
        isDemoTerrariumId: middleware.isDemoTerrariumId,
        resolveDemoScope: routeWiring.demoScopeResolver.resolveDemoScope,
        resolveActiveDemoScope: routeWiring.demoScopeResolver.resolveActiveDemoScope
      },
      localAuth: {
        getLocalAuthService: services.getLocalAuthService,
        localAuthEnabled: middleware.localAuthEnabled,
        localAuthApiPaths: middleware.localAuthApiPaths,
        localAuthPreAuthAssetPaths: middleware.localAuthPreAuthAssetPaths,
        localAuthStyleguideBypass: middleware.localAuthStyleguideBypass,
        localAuthStyleguidePaths: middleware.localAuthStyleguidePaths
      },
      arcadiaScopePolicy: {
        explicitTerrariumId: middleware.explicitTerrariumId,
        invalidTerrariumId: middleware.invalidTerrariumId,
        isDemoTerrariumId: middleware.isDemoTerrariumId,
        resolveDemoScope: routeWiring.demoScopeResolver.resolveDemoScope,
        resolveDemoSessionPolicy: routeWiring.demoScopeResolver.resolveDemoSessionPolicy
      },
      authorization: {
        localAuthEnabled: middleware.localAuthEnabled,
        isDemoScope: req => Boolean(req.tPaths && req.tPaths.demo === true),
        isActiveDemoSession: routeWiring.demoScopeResolver.isActiveDemoSession,
        getRole: req => {
          const user = req.auth && req.auth.user;
          return user && user.role;
        }
      }
    },
    schedulers: {
      startSchedulers
    }
  });

  const app = createApp(runtime);
  app.normalizeBaselineResidents = contracts.normalizeBaselineResidents;
  app.generateBaselineMarkdown = contracts.generateBaselineMarkdown;
  app.normalizeCameraLocation = contracts.normalizeCameraLocation;
  app.cameraLocationLabel = contracts.cameraLocationLabel;
  app.__runtimeContext = runtime;
  app.locals.overviewTimeline = routeWiring.overviewTimeline;

  return { app, runtime };
}

module.exports = {
  setAppShellNoCacheHeaders,
  createServerRuntimeApp
};
