const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const { createPrivateFixtureScratch } = require('./helpers/private-fixture-scratch');
const { setAppShellNoCacheHeaders, createServerRuntimeApp } = require('../lib/server-app-runtime');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { wireServerRoutes } = require('../lib/server-route-wiring');

test('history defaults to canonical server only with enabled authority and never overrides explicit selection', () => {
  const fs = require('fs');
  const acorn = require('acorn');
  const source = fs.readFileSync(require.resolve('../server'), 'utf8');
  const declaration = acorn.parse(source, { ecmaVersion: 'latest' }).body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'readSensorHistorySource');
  const select = require('vm').runInNewContext(`(${source.slice(declaration.start, declaration.end)})`);
  expect(select({ SENSOR_AUTHORITY_ENABLED: '1' })).toBe('server');
  expect(select({ SENSOR_AUTHORITY_ENABLED: '0' })).toBe('pi');
  expect(select({})).toBe('pi');
  expect(select({ SENSOR_AUTHORITY_ENABLED: '1', SENSOR_HISTORY_SOURCE: 'pi' })).toBe('pi');
  expect(select({ SENSOR_AUTHORITY_ENABLED: '0', SENSOR_HISTORY_SOURCE: 'server' })).toBe('server');
  expect(() => select({ SENSOR_HISTORY_SOURCE: 'unknown' })).toThrow('SENSOR_HISTORY_SOURCE must be pi or server');
});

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

describe('Server route wiring restore mutation handling and session revocation', () => {
  let scratch;
  beforeEach(() => { scratch = createPrivateFixtureScratch('server-wiring-'); });
  afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });
  function makeWiringDeps(overrides = {}) {
    const registeredTerrariums = [{ id: 'orchard', name: 'Orchard', role: 'animal' }];
    const lifecycle = createRuntimeLifecycle();
    const fixtureRoot = fs.mkdtempSync(path.join(scratch, 'wiring-'));
    return {
      core: { fs: require('fs'), path: require('path'), crypto: require('crypto'), spawn: jest.fn() },
      Database: require('better-sqlite3'),
      env: { BACKUP_KEY_MANAGEMENT_ENABLED: '0' },
      paths: {
        NOTES_DIR: path.join(fixtureRoot, 'notes'),
        DEMO_NOTES_DIR: '/tmp/demo',
        STAGING_DIR: '/tmp/staging',
        PUBLIC_DIR: '/tmp/public',
        TIMELAPSE_DIR: '/tmp/tl',
        REGISTRY_FILE: path.join(fixtureRoot, 'notes', 'terrariums.json'),
        TIMELAPSE_HD_SCALE_FILTER: ''
      },
      constants: {
        REFERENCE_ZONE_ID: 'ambient',
        DIAGNOSTIC_MIN_DAYS: 1,
        DIAGNOSTIC_TIMEOUT_MS: 1000,
        DIAGNOSTIC_ID_RE: /^[a-z0-9-]+$/,
        evergreenCutover: {},
        TIMELAPSE_OUTPUT_FPS: 30
      },
      careAndBaseline: {
        emptyBaseline: jest.fn(() => ({}))
      },
      infrastructure: {
        createDiagnosticsBundle: jest.fn(),
        buildSetupChecks: jest.fn(),
        smtpValidationCheck: jest.fn(),
        createUploadMiddleware: jest.fn(() => (req, res, next) => next()),
        demoWorkspaceMaxBytes: 1000,
        directorySizeBytes: jest.fn(),
        touchWorkspaceActivity: jest.fn(),
        assertWorkspaceGeneration: jest.fn(),
        withWorkspaceLifecycleLock: jest.fn((key, fn) => fn()),
        deriveWorkspaceKey: jest.fn(),
        deleteSessionWorkspace: jest.fn()
      },
      auth: {
        getLocalAuthService: jest.fn(() => ({
          activateInvitedAccount: jest.fn(),
          sessionFromRequest: jest.fn(() => ({ session: { id: 'ses-active-1' } })),
          findInvitedAccountBinding: jest.fn(),
          identifierExists: jest.fn(),
          invitationIdentityEligible: jest.fn(),
          logout: jest.fn(req => ({
            status: req?.query?.fail ? 500 : 200,
            body: { success: !req?.query?.fail }
          }))
        })),
        localAuthEnabled: jest.fn(() => true),
        renderLocalAuthPage: jest.fn(),
        renderLocalAuthRecoveryPage: jest.fn(),
        renderInvitationAcceptPage: jest.fn(),
        renderPasswordResetPage: jest.fn(),
        renderPasswordResetRequestPage: jest.fn(),
        clearSessionCookie: jest.fn(() => 'session=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'),
        reauthGrantStore: {},
        reauthRateLimit: {}
      },
      machineAuthority: {
        service: { getJson: jest.fn() },
        validateTerrarium: jest.fn(),
        withAssignmentRequest: jest.fn(),
        withAssignmentReadOnlyRequest: jest.fn(),
        withLogicalImportMaintenance: jest.fn(),
        runtimeSchema: 'v8',
        assignmentControlsEnabled: false,
        purposeEditEnabled: false,
        config: { authorityDir: '/tmp/authority' }
      },
      services: {
        sensorsService: {
          ensureReferenceZone: jest.fn(),
          piOfflinePayload: {},
          fetchPiHistoryRange: jest.fn(),
          fetchAllCanonicalHistory: jest.fn(),
          historySource: 'pi'
        },
        piClient: { getJson: jest.fn() },
        lifecycleService: null,
        baselineService: { persistBaseline: jest.fn() },
        uploadsService: {
          isLikelyJpeg: jest.fn(() => true),
          moveUploadWithoutOverwrite: jest.fn(),
          resolveUploadTakenDate: jest.fn(() => new Date())
        }
      },
      observations: {
        observationJsonlPath: jest.fn(() => '/tmp/obs.jsonl')
      },
      helpers: {
        loadConfig: jest.fn(() => ({})),
        withConfigDefaults: jest.fn(c => c),
        normalizeBaselineResidents: jest.fn(r => r),
        formatScheduleEntry: jest.fn(),
        formatChangeValue: jest.fn(),
        cameraLocationLabel: jest.fn(),
        renderResidentCareOverridesMarkdown: jest.fn(),
        renderUntrustedCareSheetMarkdown: jest.fn(),
        activeCareProfiles: jest.fn(() => []),
        careProfileLabel: jest.fn(),
        careSheetHeadingSubject: jest.fn(),
        markdownHeadingText: jest.fn(),
        generateBaselineMarkdown: jest.fn(),
        writeFileAtomic: jest.fn(),
        isValidTrendDate: jest.fn(),
        getLocalDateStr: jest.fn(),
        buildSeedBaseline: jest.fn(),
        writeBaselineFiles: jest.fn(),
        aggregateSensorTrends: jest.fn(),
        formatLocalDateTime: jest.fn()
      },
      registry: {
        loadRegistry: jest.fn(() => ({ terrariums: registeredTerrariums })),
        saveRegistry: jest.fn(),
        mutateRegistryDurably: jest.fn(),
        mutateRegistryDurablySync: jest.fn(),
        getRegistryTerrariums: jest.fn(() => registeredTerrariums),
        isReferenceZone: jest.fn(t => t?.role === 'reference'),
        getSensorTerrariumParam: jest.fn(t => t?.id || t),
        getTerrariumPaths: jest.fn(() => ({ notesDir: path.join(fixtureRoot, 'notes', 'orchard') })),
        slugifyTerrariumId: jest.fn(id => id),
        terrariumDataExistsOnDisk: jest.fn(() => true),
        readTerrariumManifest: jest.fn(() => null),
        writeTerrariumManifest: jest.fn(),
        getTerrariumTimelapseOutputDir: jest.fn(() => '/tmp'),
        syncRegistryPrimaryResident: jest.fn()
      },
      observability: {
        backupLogger: { info: jest.fn(), error: jest.fn() },
        diagnosticLogger: { info: jest.fn(), error: jest.fn() }
      },
      timelapse: {
        findLatestImage: jest.fn(() => null),
        renderStates: new Map(),
        createScratchDirectory: jest.fn()
      },
      uploads: {
        isDemoTerrariumId: jest.fn(() => false)
      },
      protectedResidentProfileGroup: {
        profileService: {},
        mediaService: {}
      },
      runtimeLifecycle: lifecycle,
      ...overrides
    };
  }

  test('increments report restore epoch, preserves previous callback, and revokes scopes', () => {
    // 1. Test with previousOnRestoreMutation function present before root wrapper installation
    jest.isolateModules(() => {
      let capturedCoordinator = null;
      let capturedReportRestoreFence = null;
      const previousOnRestoreMutation = jest.fn();

      jest.doMock('../routes/backup', () => ({
        createBackupRouter: jest.fn(() => {
          const router = express.Router();
          router.onRestoreMutation = previousOnRestoreMutation;
          router.restoreBlocked = jest.fn(() => false);
          capturedCoordinator = router;
          return router;
        })
      }));

      jest.doMock('../lib/services/diagnostic', () => ({
        createDiagnosticService: jest.fn(options => {
          capturedReportRestoreFence = options.reportRestoreFence;
          return options;
        })
      }));

      const { wireServerRoutes: wireRoutes } = require('../lib/server-route-wiring');
      const deps = makeWiringDeps();
      const wiring = wireRoutes(deps);

      const revokeAllSpy = jest.spyOn(wiring.overviewTimeline.scopes, 'revokeAll');

      // Verify the coordinator wrapper was installed on the router
      expect(capturedCoordinator).toBeDefined();
      expect(capturedReportRestoreFence).toBeDefined();
      expect(capturedReportRestoreFence.epoch()).toBe(0);
      expect(capturedReportRestoreFence.isBlocked()).toBe(false);

      // Trigger the actual coordinator callback installed by wireServerRoutes
      capturedCoordinator.onRestoreMutation('arg-1', 'arg-2');

      // Verify actual production reportRestoreEpoch incremented to 1
      expect(capturedReportRestoreFence.epoch()).toBe(1);
      // Verify previous callback was invoked with exact same arguments
      expect(previousOnRestoreMutation).toHaveBeenCalledWith('arg-1', 'arg-2');
      // Verify overviewTimeline.scopes.revokeAll was called
      expect(revokeAllSpy).toHaveBeenCalledTimes(1);

      // Trigger second time -> epoch increments to 2
      capturedCoordinator.onRestoreMutation('arg-3');
      expect(capturedReportRestoreFence.epoch()).toBe(2);
      expect(previousOnRestoreMutation).toHaveBeenCalledWith('arg-3');
      expect(revokeAllSpy).toHaveBeenCalledTimes(2);
    });

    // 2. Test when coordinator has no previous onRestoreMutation (undefined branch)
    jest.isolateModules(() => {
      let capturedCoordinatorNoPrev = null;
      let capturedFenceNoPrev = null;

      jest.doMock('../routes/backup', () => ({
        createBackupRouter: jest.fn(() => {
          const router = express.Router();
          router.restoreBlocked = jest.fn(() => true);
          capturedCoordinatorNoPrev = router;
          return router;
        })
      }));

      jest.doMock('../lib/services/diagnostic', () => ({
        createDiagnosticService: jest.fn(options => {
          capturedFenceNoPrev = options.reportRestoreFence;
          return options;
        })
      }));

      const { wireServerRoutes: wireRoutes } = require('../lib/server-route-wiring');
      const deps = makeWiringDeps();
      const wiring = wireRoutes(deps);

      const revokeAllSpy = jest.spyOn(wiring.overviewTimeline.scopes, 'revokeAll');

      expect(capturedCoordinatorNoPrev).toBeDefined();
      expect(capturedFenceNoPrev).toBeDefined();
      expect(capturedFenceNoPrev.epoch()).toBe(0);
      expect(capturedFenceNoPrev.isBlocked()).toBe(true);

      // Trigger without previous callback
      expect(() => capturedCoordinatorNoPrev.onRestoreMutation('no-prev-payload')).not.toThrow();
      expect(capturedFenceNoPrev.epoch()).toBe(1);
      expect(revokeAllSpy).toHaveBeenCalledTimes(1);
    });
  });

  test('revokes overview timeline session on successful auth logout and handles disabled auth', async () => {
    const deps = makeWiringDeps();
    const wiring = wireServerRoutes(deps);
    const expressApp = express();
    wiring.mountAuthRoutes(expressApp);
    expressApp.all('/api/auth/logout', (req, res) => {
      res.status(req.query?.fail ? 500 : 200).send('logout done');
    });

    const logoutSpy = jest.spyOn(wiring.overviewTimeline.scopes, 'logout');

    // 1. Active session with status 200 -> calls scopes.logout on finish
    const res1 = await request(expressApp).post('/api/auth/logout');
    expect(res1.status).toBe(200);
    expect(logoutSpy).toHaveBeenCalledWith({ auth: { session: { id: 'ses-active-1' } } });

    // 2. Auth disabled -> session is null -> no logout call on finish
    deps.auth.localAuthEnabled.mockReturnValue(false);
    const res2 = await request(expressApp).post('/api/auth/logout');
    expect(res2.status).toBe(200);
    expect(logoutSpy).toHaveBeenCalledTimes(1); // not called again

    // 3. Response status not 2xx -> no logout call on finish
    deps.auth.localAuthEnabled.mockReturnValue(true);
    const res3 = await request(expressApp).post('/api/auth/logout?fail=true');
    expect(res3.status).toBe(500);
    expect(logoutSpy).toHaveBeenCalledTimes(1); // not called again
  });
});
