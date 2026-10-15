'use strict';

const express = require('express');
const request = require('supertest');

const { createApp } = require('../lib/create-app');
const { createRuntimeContext } = require('../lib/runtime-context');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { wireServerRoutes } = require('../lib/server-route-wiring');
const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');

describe('lib/create-app.js composition coverage (lines 41, 48, 50)', () => {
  function makeRuntime(overrides = {}) {
    return createRuntimeContext({
      publicDir: '/tmp',
      paths: { defaultTimelapseVideoPath: '/video.mp4' },
      setAppShellNoCacheHeaders: jest.fn(),
      middleware: {
        localAuth: { localAuthEnabled: () => false },
        terrariumScoping: {
          explicitTerrariumId: req => req.query?.terrarium || 'orchard',
          invalidTerrariumId: 'INVALID',
          getTerrariumPaths: () => ({ terrarium: { id: 'orchard' } }),
          rejectUnresolvedTerrariumScope: () => false
        },
        arcadiaScopePolicy: { globalSurfacePolicies: [] },
        authorization: { localAuthEnabled: () => false },
        aiExecutionPolicy: {
          evaluateAiExecutionPolicy: () => ({ allowed: true }),
          safetyAcceptancePayload: a => a,
          betaPrivacyConsentPayload: c => c
        }
      },
      mountAuthRoutes: () => {},
      mountImageRoutes: () => {},
      mountRoutes: app => {
        // Handle POST /api/reports with different writeHead forms
        app.post('/api/reports', (req, res) => {
          const form = req.query?.form;
          if (form === 'obj') {
            res.writeHead(200, { 'X-Custom-A': 'val-a', 'Cache-Control': 'public, max-age=3600' });
            res.end('ok');
          } else if (form === 'msg_no_headers') {
            res.writeHead(200, 'Custom Message');
            res.end('ok');
          } else {
            res.status(200).send('ok');
          }
        });

        // Handle GET /api/reports/latest with different writeHead forms
        app.get('/api/reports/latest', (req, res) => {
          const form = req.query?.form;
          if (form === 'obj') {
            res.writeHead(200, { 'X-Custom-A': 'val-a', 'Cache-Control': 'public' });
            res.end('ok');
          } else if (form === 'msg') {
            res.writeHead(200, 'OK Message', { 'X-Custom-B': 'val-b', 'Cache-Control': 'public' });
            res.end('ok');
          } else if (form === 'null') {
            res.writeHead(200, null, { 'X-Custom-C': 'val-c' });
            res.end('ok');
          } else if (form === 'array') {
            res.writeHead(200, [['X-Custom-D', 'val-d']]);
            res.end('ok');
          } else if (form === 'none') {
            res.writeHead(200);
            res.end('ok');
          } else {
            res.status(200).send('ok');
          }
        });

        // Handle HEAD /api/reports/latest
        app.head('/api/reports/latest', (req, res) => {
          res.writeHead(200, { 'Cache-Control': 'public' });
          res.end();
        });
      },
      ...overrides
    });
  }

  test('line 41: non-string and falsy req.path evaluates fallback empty string safely', () => {
    const runtime = makeRuntime();
    const app = createApp(runtime);

    // Extract the report cache-control middleware layer from the app router stack
    const reportMiddlewareLayer = app._router.stack.find(layer => (
      layer.handle?.toString().includes('reportPath')
    ));
    expect(reportMiddlewareLayer).toBeDefined();
    const reportMiddleware = reportMiddlewareLayer.handle;

    const nonStringPaths = [
      { startsWith: () => false },
      { startsWith: () => false, toString: () => 'not-a-string' }
    ];
    for (const badPath of nonStringPaths) {
      const req = { path: badPath, method: 'POST' };
      const res = { set: jest.fn() };
      const next = jest.fn();

      reportMiddleware(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(res.set).not.toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    }
  });

  test('lines 48 & 50: reportNoStoreWriteHead enforces private, no-store across all writeHead argument shapes', () => {
    const runtime = makeRuntime();
    const app = createApp(runtime);

    const reportMiddleware = app._router.stack.find(layer => (
      layer.handle?.toString().includes('reportPath')
    )).handle;

    function invokeWrappedWriteHead(method, routePath, writeHeadCall) {
      let returnedArgs;
      const nativeWriteHead = jest.fn((...args) => {
        returnedArgs = args;
        return res;
      });
      const res = {
        headers: {},
        set: jest.fn((name, value) => { res.headers[name.toLowerCase()] = value; return res; }),
        setHeader: jest.fn((name, value) => { res.headers[name.toLowerCase()] = value; return res; }),
        writeHead: nativeWriteHead
      };
      const req = { method, path: routePath };
      reportMiddleware(req, res, () => {});
      writeHeadCall(res);
      return { res, nativeWriteHead, returnedArgs };
    }

    // Form A: writeHead(status, headersObj) -> headersIndex 1, object mutated with private, no-store
    const callA = invokeWrappedWriteHead('POST', '/api/reports', res => {
      res.writeHead(200, { 'X-Custom-A': 'val-a', 'Cache-Control': 'public, max-age=3600' });
    });
    expect(callA.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callA.returnedArgs[1]).toEqual({ 'X-Custom-A': 'val-a', 'Cache-Control': 'private, no-store' });

    // Form B: writeHead(status, statusMessage, headersObj) -> headersIndex 2, object mutated with private, no-store
    const callB = invokeWrappedWriteHead('GET', '/api/reports/latest', res => {
      res.writeHead(200, 'Custom OK', { 'X-Custom-B': 'val-b', 'Cache-Control': 'public' });
    });
    expect(callB.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callB.returnedArgs[2]).toEqual({ 'X-Custom-B': 'val-b', 'Cache-Control': 'private, no-store' });

    // Form C1: writeHead(status) -> no headers object passed, setHeader enforces private, no-store
    const callC1 = invokeWrappedWriteHead('GET', '/api/reports/latest/', res => {
      res.writeHead(200);
    });
    expect(callC1.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC1.returnedArgs).toEqual([200]);

    // Form C2: writeHead(status, statusMessage) without headers object -> args[2] undefined
    const callC2 = invokeWrappedWriteHead('POST', '/api/reports/', res => {
      res.writeHead(200, 'Custom Message');
    });
    expect(callC2.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC2.returnedArgs).toEqual([200, 'Custom Message']);

    // Form C3: writeHead(status, null, headersObj) -> args[1] null -> headersIndex 2
    const callC3 = invokeWrappedWriteHead('HEAD', '/api/reports/latest', res => {
      res.writeHead(200, null, { 'X-Custom-C': 'val-c' });
    });
    expect(callC3.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC3.returnedArgs[2]).toEqual({ 'X-Custom-C': 'val-c', 'Cache-Control': 'private, no-store' });

    // Form C4: writeHead(status, arrayHeaders) -> Array.isArray is true, not an object to spread
    const callC4 = invokeWrappedWriteHead('GET', '/api/reports/latest', res => {
      res.writeHead(200, [['X-Custom-D', 'val-d']]);
    });
    expect(callC4.res.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
    expect(callC4.returnedArgs[1]).toEqual([['X-Custom-D', 'val-d']]);
  });

  test('lines 19-20, 27, 55-64, 69-72, 88-89: handlers, trustProxy, sensors no-store, import limit, and static defaults', async () => {
    // line 27: trustProxy configuration
    const proxyRuntime = makeRuntime({ trustProxy: 1 });
    const proxyApp = createApp(proxyRuntime);
    expect(proxyApp.get('trust proxy')).toBe(1);

    // lines 19-20: handlers provided in runtime
    const lifecycle = createRuntimeLifecycle();
    const handledRuntime = makeRuntime({ runtimeLifecycle: lifecycle });
    const handledApp = createApp(handledRuntime);
    expect(handledRuntime.handlers).toBeDefined();

    // lines 55-64: sensor assignment paths receive no-store
    const sensorRes = await request(handledApp).put('/api/sensors/map');
    expect(sensorRes.headers['cache-control']).toBe('no-store');

    // lines 69-72: logical series import size exceeded error handler
    const importRes = await request(handledApp)
      .post('/api/sensors/logical-series/import')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(1024 * 1024 + 10));
    expect(importRes.status).toBe(400);
    expect(importRes.headers['cache-control']).toBe('no-store');
    expect(importRes.body.code).toBe('SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');

    // lines 88-89: static router options defaults when services omitted
    const minimalRuntime = makeRuntime({
      services: {
        diagnosticsLogger: { info: jest.fn(), error: jest.fn() },
        isActiveDemoSession: jest.fn(() => false),
        findLatestGeneratedTimelapseVideo: undefined,
        getRenderState: undefined
      }
    });
    const app = createApp(minimalRuntime);
    expect(app).toBeDefined();

    // GET /timelapse.mp4 invokes findLatestGeneratedTimelapseVideo and getRenderState fallbacks
    const tlRes = await request(app).get('/timelapse.mp4');
    expect(tlRes.status).toBe(404);
  });

  test('line 33: mounts machine routes when runtime.mountMachineRoutes is a function, and skips when null/omitted', () => {
    const mountMachineRoutes = jest.fn();
    const runtime = makeRuntime({ mountMachineRoutes });
    const app = createApp(runtime);
    expect(mountMachineRoutes).toHaveBeenCalledWith(app, runtime);

    const noMachineRuntime = Object.assign({}, makeRuntime(), { mountMachineRoutes: null });
    const app2 = createApp(noMachineRuntime);
    expect(app2).toBeDefined();
  });
});

describe('lib/server-route-wiring.js restore mutation callback (lines 125..127 and 265..269)', () => {
  function makeWiringDeps(overrides = {}) {
    const registeredTerrariums = [{ id: 'orchard', name: 'Orchard', role: 'animal' }];
    const lifecycle = createRuntimeLifecycle();
    return {
      core: { fs: require('fs'), path: require('path'), spawn: jest.fn() },
      paths: {
        NOTES_DIR: '/tmp/notes',
        DEMO_NOTES_DIR: '/tmp/demo',
        STAGING_DIR: '/tmp/staging',
        PUBLIC_DIR: '/tmp/public',
        TIMELAPSE_DIR: '/tmp/tl',
        REGISTRY_FILE: '/tmp/notes/terrariums.json',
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
        getTerrariumPaths: jest.fn(() => ({ notesDir: '/tmp/notes/orchard' })),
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

  test('lines 125..127: onRestoreMutation increments reportRestoreEpoch, preserves previous callback, and revokes scopes', () => {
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

  test('lines 265..269: mountAuthRoutes logout handler revokes overview timeline session on success and handles disabled auth', async () => {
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

describe('lib/route-wiring/backup-diagnostics-routes.js resolveRegisteredReportScope (lines 134..141, 199)', () => {
  function setupDiagnosticMount(registryTerrariums, isReferenceFn = t => t?.role === 'reference') {
    let capturedOptions = null;
    jest.isolateModules(() => {
      jest.doMock('../lib/services/diagnostic', () => ({
        createDiagnosticService: jest.fn(options => {
          capturedOptions = options;
          return options;
        })
      }));
      jest.doMock('../routes/diagnostic', () => ({
        createDiagnosticRouter: jest.fn(() => (req, res, next) => next())
      }));
      jest.doMock('../routes/backup', () => ({
        createBackupRouter: jest.fn(() => (req, res, next) => next())
      }));
      jest.doMock('../lib/restore-lifecycle-adapter', () => ({
        createRestoreLifecycleAdapter: jest.fn(options => {
          options.getTerrariumPathsStrict?.('orchard');
          return { withRestoreLocks: jest.fn() };
        })
      }));

      const { mountBackupDiagnosticsRoutes: mountFn } = require('../lib/route-wiring/backup-diagnostics-routes');
      const deps = {
        core: { fs: require('fs'), path: require('path'), crypto: require('crypto') },
        observability: { backupLogger: {}, diagnosticLogger: {} },
        paths: { NOTES_DIR: '/tmp/notes', TIMELAPSE_DIR: '', PUBLIC_DIR: '', REGISTRY_FILE: '' },
        constants: { REFERENCE_ZONE_ID: 'ambient' },
        infrastructure: {
          createDiagnosticsBundle: jest.fn(),
          buildSetupChecks: jest.fn(),
          smtpValidationCheck: jest.fn()
        },
        registry: {
          loadRegistry: jest.fn(() => ({ terrariums: registryTerrariums })),
          getRegistryTerrariums: jest.fn(() => registryTerrariums),
          isReferenceZone: isReferenceFn,
          getSensorTerrariumParam: jest.fn(t => t?.id || t),
          getTerrariumPaths: jest.fn(() => ({}))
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
          mutateRegistryDurably: jest.fn()
        },
        services: {
          piClient: {},
          sensorsService: { historySource: 'pi' },
          lifecycleService: { setRestoreLocked: jest.fn() }
        },
        routeRuntime: {}
      };

      mountFn(deps, jest.fn());
    });
    return capturedOptions;
  }

  test('lines 137, 138/139, 140: resolveRegisteredReportScope all matching, mismatching, and kind branches', () => {
    const registryTerrariums = [
      { id: 'encl-enclosure', role: 'animal' },
      { id: 'ref-zone', role: 'reference' }
    ];
    const isReferenceZone = t => t?.role === 'reference';
    const opts = setupDiagnosticMount(registryTerrariums, isReferenceZone);
    const { resolveRegisteredReportScope, dateFactory } = opts;

    // 1. Line 137: !registered (unregistered terrarium id) -> returns null
    expect(resolveRegisteredReportScope('unregistered-id', { terrarium: { id: 'unregistered-id' } })).toBeNull();

    // 2. Line 137: tPaths.terrarium.id !== id (mismatched tPaths or missing) -> returns null
    expect(resolveRegisteredReportScope('encl-enclosure', { terrarium: { id: 'different-id' } })).toBeNull();
    expect(resolveRegisteredReportScope('encl-enclosure', null)).toBeNull();
    expect(resolveRegisteredReportScope('encl-enclosure', {})).toBeNull();
    expect(resolveRegisteredReportScope('encl-enclosure', { terrarium: null })).toBeNull();

    // 3. Lines 138-140: Both enclosure (matching kinds) -> returns { id, kind: 'enclosure' }
    expect(resolveRegisteredReportScope('encl-enclosure', {
      terrarium: { id: 'encl-enclosure', role: 'animal' }
    })).toEqual({ id: 'encl-enclosure', kind: 'enclosure' });

    // 4. Lines 138-140: Both reference (matching kinds) -> returns { id, kind: 'reference' }
    expect(resolveRegisteredReportScope('ref-zone', {
      terrarium: { id: 'ref-zone', role: 'reference' }
    })).toEqual({ id: 'ref-zone', kind: 'reference' });

    // 5. Line 140: Kind mismatch (registered is reference, resolved tPaths is enclosure) -> returns null
    expect(resolveRegisteredReportScope('ref-zone', {
      terrarium: { id: 'ref-zone', role: 'animal' }
    })).toBeNull();

    // 6. Line 140: Kind mismatch (registered is enclosure, resolved tPaths is reference) -> returns null
    expect(resolveRegisteredReportScope('encl-enclosure', {
      terrarium: { id: 'encl-enclosure', role: 'reference' }
    })).toBeNull();

    // 7. Line 199: dateFactory defaults to new Date()
    expect(dateFactory()).toBeInstanceOf(Date);
  });

  test('lines 138-139: isReferenceZone is not a function defaults both kinds to enclosure', () => {
    const registryTerrariums = [{ id: 't-plain' }];
    const opts = setupDiagnosticMount(registryTerrariums, null); // isReferenceZone = null
    const { resolveRegisteredReportScope } = opts;

    const res = resolveRegisteredReportScope('t-plain', { terrarium: { id: 't-plain' } });
    expect(res).toEqual({ id: 't-plain', kind: 'enclosure' });
  });
});
