const { setAppShellNoCacheHeaders, createServerRuntimeApp } = require('../lib/server-app-runtime');

test('app runtime wiring preserves static headers and app contracts', () => {
  const headers = {};
  setAppShellNoCacheHeaders({ setHeader: (name, value) => { headers[name] = value; } }, '/index.html');
  setAppShellNoCacheHeaders({ setHeader: (name, value) => { headers[name] = value; } }, '/image.png');
  expect(headers['Cache-Control']).toBe('no-store, max-age=0');

  const routeWiring = {
    backupExportJobs: new Map(),
    backupExportState: { activeJobId: null },
    setupRetestBuckets: new Map(),
    currentSafetyAcceptance: jest.fn(() => ({ accepted: true })),
    terrariumsService: { kind: 'terrariums' },
    machineAuthority: { kind: 'sensor-authority' },
    demoScopeResolver: {
      resolveDemoScope: jest.fn(),
      isActiveDemoSession: jest.fn()
    },
    mountAuthRoutes: jest.fn(),
    mountAuthV2PreParser: jest.fn(),
    mountRegisteredRoutes: jest.fn(),
    mountImageRoutes: jest.fn(),
    mountMachineRoutes: jest.fn()
  };
  const oracleRuntimeService = {
    runAiAgent: jest.fn(),
    prepareOracleImages: jest.fn(),
    createOracleImageDerivative: jest.fn(),
    analyzeTimelineBatchWithOracle: jest.fn(),
    recordOracleRuntimeAttempt: jest.fn(),
    activeOracleCooldown: jest.fn(),
    activeOracleProviderGate: jest.fn(),
    activeOracleProviderBudgetGate: jest.fn()
  };
  const automationService = {
    automationCatchUpDates: jest.fn(),
    selectTimelineLlmFiles: jest.fn(),
    cameraFilesForDate: jest.fn(),
    analyzedImagesForDate: jest.fn(),
    dailyReportExists: jest.fn(),
    terrariumHasCameraCapability: jest.fn(),
    catchUpTerrariumDate: jest.fn(),
    runAutomationCatchUp: jest.fn()
  };
  const diagnosticsLogRing = { snapshot: jest.fn() };
  const diagnosticsLogger = { info: jest.fn() };
  const localAuthPreAuthAssetPaths = new Set(['/app/domain/passkey-signin.js', '/vendor/simplewebauthn-browser/index.js']);
  const lifecycle = { admission: (req, res, next) => next() };
  const { app, runtime } = createServerRuntimeApp({
    lifecycle,
    paths: { notesDir: '/notes', timelapseDir: '/tl', publicDir: __dirname, defaultTimelapseVideoPath: '/video.mp4' },
    state: {
      lastAiStatus: {},
      feedbackCalibrationCache: new Map(),
      skippedTimelapseImageCache: new Map(),
      automationCatchUpState: {},
      renderStates: new Map(),
      oracleApiQueue: {}
    },
    services: {
      registryService: {},
      observationsService: {},
      sensorsService: {},
      trendsService: {},
      piClient: {},
      localAuthRuntime: {},
      getLocalAuthService: jest.fn(),
      findLatestGeneratedTimelapseVideo: jest.fn(),
      getRenderState: jest.fn(),
      diagnosticsLogRing,
      diagnosticsLogger,
      readLedger: jest.fn(),
      recordLedgerAttempt: jest.fn()
    },
    middleware: {
      restoredInstallationGate: jest.fn((req, res, next) => next()),
      explicitTerrariumId: jest.fn(),
      invalidTerrariumId: 'bad',
      getTerrariumPaths: jest.fn(),
      rejectUnresolvedTerrariumScope: jest.fn(),
      localAuthEnabled: jest.fn(() => false),
      localAuthApiPaths: new Set(),
      localAuthPreAuthAssetPaths,
      localAuthStyleguideBypass: jest.fn(() => false),
      localAuthStyleguidePaths: new Set(),
      safetyAcceptancePayload: jest.fn()
    },
    routeWiring,
    contracts: {
      generateStructuredEnvironmentTargets: jest.fn(),
      normalizeBaselineResidents: jest.fn(),
      generateBaselineMarkdown: jest.fn(),
      normalizeCameraLocation: jest.fn(),
      cameraLocationLabel: jest.fn(),
      applyCameraContextToCondensation: jest.fn(),
      structuredEnvironmentTargetPrompt: jest.fn(),
      oracleRuntimeService,
      automationService
    },
    startSchedulers: jest.fn()
  });
  expect(runtime.services.terrariums).toBe(routeWiring.terrariumsService);
  expect(runtime.services.sensorAuthority).toBe(routeWiring.machineAuthority);
  expect(runtime.services.diagnosticsLogRing).toBe(diagnosticsLogRing);
  expect(runtime.services.diagnosticsLogger).toBe(diagnosticsLogger);
  expect(runtime.services.isActiveDemoSession).toBe(routeWiring.demoScopeResolver.isActiveDemoSession);
  expect(runtime.middleware.restoredInstallationGate).toBeDefined();
  expect(runtime.middleware.localAuth.localAuthPreAuthAssetPaths).toBe(localAuthPreAuthAssetPaths);
  expect(routeWiring.mountAuthRoutes).toHaveBeenCalledWith(app, runtime);
  expect(routeWiring.mountAuthV2PreParser).toHaveBeenCalledWith(app, runtime);
  expect(routeWiring.mountRegisteredRoutes).toHaveBeenCalledWith(app, runtime);
  expect(routeWiring.mountImageRoutes).toHaveBeenCalledWith(app, runtime);
  expect(routeWiring.mountMachineRoutes).toHaveBeenCalledWith(app, runtime);
  expect(app).not.toHaveProperty('__oracleRuntime');
  expect(app).not.toHaveProperty('__automation');
  expect(app).not.toHaveProperty('generateStructuredEnvironmentTargets');
  expect(app).not.toHaveProperty('structuredEnvironmentTargetPrompt');
  expect(runtime.services).not.toHaveProperty('oracleLedger');
  expect(runtime.middleware).not.toHaveProperty('aiExecutionPolicy');
  expect(app.__runtimeContext).toBe(runtime);
  expect(runtime.lifecycle).toBe(lifecycle);
});
