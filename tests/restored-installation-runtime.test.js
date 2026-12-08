'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');
const {
  resolveRestoredInstallationContext,
  createInertPiClient,
} = require('../lib/server-wiring/restored-installation-group');
const { createSensorAssignmentBrowserRouter } = require('../routes/sensor-assignment-browser');
const { createSetupService } = require('../lib/services/setup');
const { mountSetupSafetyRoutes } = require('../lib/route-wiring/setup-safety-routes');
const { buildRouteWiringDeps } = require('../lib/server-wiring/route-wiring-deps');
const { createSensorsService } = require('../lib/services/sensors');
const { createValidEnvironmentFixture } = require('./helpers/restored-runtime-fixture');

describe('restored-installation-runtime', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-runtime-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('successful resolution provides truthful readiness, inert pi, and historical reader', async () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);

    const context = resolveRestoredInstallationContext({
      env: {
        ...fixture.restoredEnv,
        PI_API_URL: 'http://should-be-stripped',
        SMTP_HOST: ''
      },
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    });

    expect(context).not.toBeNull();
    expect(context.enabled).toBe(true);
    expect(context.bindHost).toBe('127.0.0.1');
    expect(context.status.historicalReadReady).toBe(true);
    expect(context.status.liveIngestReady).toBe(false);
    expect(context.status.hardwareReady).toBe(false);
    expect(context.status.backupCutoff).toBe(fixture.job.manualRecovery.point.sourceCutoff);
    expect(context.closedConfig.enabled).toBe(false);
    expect(context.closedConfig.dbPath).toBe(path.join(fixture.configuredPaths.authorityDir, 'sensor-authority.db'));
    expect(context.closedConfig.dbPath).not.toBe(fixture.configuredPaths.historyDbPath);
    expect(context.sensorAuthorityGroup.authDir).toBe(path.join(fixture.configuredPaths.notesDir, 'auth'));

    // Sanitized environment checks
    expect(context.sanitizedEnv.PI_API_URL).toBe('');
    expect(context.sanitizedEnv.SENSOR_AUTHORITY_ENABLED).toBe('0');
    expect(context.sanitizedEnv.SENSOR_ASSIGNMENT_CONTROLS_ENABLED).toBe('0');
    expect(context.sanitizedEnv.BACKUP_SCHEDULE_ENABLED).toBe('0');
    expect(context.sanitizedEnv.BACKUP_SCHEDULE_JSON).toBe('');
    expect(context.sanitizedEnv.BACKUP_SCHEDULE_STATE_DIR).toBe('');
    expect(context.sanitizedEnv.BACKUP_DESTINATIONS_ENABLED).toBe('0');
    expect(context.sanitizedEnv.BACKUP_DESTINATIONS_JSON).toBe('');

    // Historical reader queries
    const events = context.reader.listEvents({
      terrariumId: 'terra',
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-01T13:00:00.000Z'
    });
    expect(events.rows.length).toBeGreaterThan(0);

    // Inert Pi checks
    const pi = context.inertPi;
    expect(pi.baseUrl).toBe('');
    expect(pi.url('/test')).toBe('');
    await expect(pi.getJson('/test')).rejects.toThrow(/unavailable in restored installation/);
    await expect(pi.postJson('/test', {})).rejects.toThrow(/unavailable in restored installation/);
    await expect(pi.putJson('/test', {})).rejects.toThrow(/unavailable in restored installation/);
    await expect(pi.requestJson('/test')).rejects.toThrow(/unavailable in restored installation/);

    // Historical authority group checks
    const authority = context.sensorAuthorityGroup;
    expect(authority.runtimeSchema).toBe('v7');
    expect(authority.historicalCatalog).toBe(true);
    expect(authority.assignmentControlsEnabled).toBe(false);
    expect(() => authority.service.assertHistoryReadReady()).not.toThrow();

    // Exercise service methods directly
    const directEvents = authority.service.listEvents({
      terrariumId: 'terra',
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-01T13:00:00.000Z'
    });
    expect(directEvents.rows.length).toBeGreaterThan(0);

    const presence = authority.service.historyPresence({
      probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }]
    });
    expect(presence.probes.length).toBe(1);

    expect(authority.validateTerrarium('terra')).toBe(true);
    expect(authority.validateTerrarium('nonexistent')).toBe(false);
    expect(authority.validateTerrarium(123)).toBe(false);

    // withAssignmentRequest provides domain listLogicalSeries but rejects mutations
    authority.withAssignmentRequest(domain => {
      const v1 = domain.listLogicalSeries({ version: 1 });
      expect(v1.contract_version).toBe('sensor-logical-series-browser-v1');
      expect(v1.series.length).toBeGreaterThan(0);

      const v2 = domain.listLogicalSeries({ version: 2 });
      expect(v2.contract_version).toBe('sensor-logical-series-browser-v2');
      expect(v2.series.length).toBeGreaterThan(0);

      expect(domain.listNodeMaps()).toEqual([]);
      expect(domain.activeSigner()).toBeNull();
      expect(domain.checkReplay()).toBeNull();

      expect(() => domain.request()).toThrow(/unavailable in restored installation/);
      expect(() => domain.cancel()).toThrow(/unavailable in restored installation/);
      expect(() => domain.renameLogicalSeries()).toThrow(/unavailable in restored installation/);
      expect(() => domain.updatePurpose()).toThrow(/unavailable in restored installation/);
      expect(() => domain.assign()).toThrow(/unavailable in restored installation/);
      expect(() => domain.reassign()).toThrow(/unavailable in restored installation/);
      expect(() => domain.moveDestination()).toThrow(/unavailable in restored installation/);
    });

    authority.withAssignmentReadOnlyRequest(domain => {
      const v1 = domain.listLogicalSeries({ version: 1 });
      expect(v1.series.length).toBeGreaterThan(0);
    });

    expect(() => authority.withLogicalImportMaintenance({}, () => {})).toThrow(/unavailable in restored installation/);

    authority.service.close();
    authority.close();
  });

  test('sensor assignment browser route allows v1 and v2 logical-series read with historicalCatalog without marking runtime v10', async () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const context = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    });

    const browserService = {
      listLogicalSeries: jest.fn(format => {
        if (format === 2) {
          return { contract_version: 'sensor-logical-series-browser-v2', series: [{ series_id: 's1' }] };
        }
        return { contract_version: 'sensor-logical-series-browser-v1', series: [{ series_id: 's1' }] };
      }),
      list: jest.fn(() => []),
      reassign: jest.fn()
    };

    const router = createSensorAssignmentBrowserRouter({
      service: browserService,
      runtimeSchema: 'v7',
      historicalCatalog: true
    });

    const app = express();
    app.use(express.json());
    app.use(router);

    // GET /api/sensors/logical-series defaults to v1
    const resDefault = await request(app).get('/api/sensors/logical-series');
    expect(resDefault.status).toBe(200);
    expect(resDefault.body.contract_version).toBe('sensor-logical-series-browser-v1');
    expect(browserService.listLogicalSeries).toHaveBeenCalledWith(1);

    // GET /api/sensors/logical-series?format=v2 works under historicalCatalog even though schema is v7
    const resV2 = await request(app).get('/api/sensors/logical-series?format=v2');
    expect(resV2.status).toBe(200);
    expect(resV2.body.contract_version).toBe('sensor-logical-series-browser-v2');
    expect(browserService.listLogicalSeries).toHaveBeenCalledWith(2);

    // Invalid format gives 400
    const resInvalid = await request(app).get('/api/sensors/logical-series?format=v99');
    expect(resInvalid.status).toBe(400);

    // GET /api/sensors/map reflects historicalCatalog
    const resMap = await request(app).get('/api/sensors/map');
    expect(resMap.status).toBe(200);
    expect(resMap.headers['x-sensor-logical-series']).toBe('available');

    // Mutations are still blocked by schema check (409)
    const resMutate = await request(app).post('/api/sensors/reassign').send({});
    expect(resMutate.status).toBe(409);
    expect(resMutate.body.code).toBe('SENSOR_LOGICAL_SERIES_V9_REQUIRED');

    context.sensorAuthorityGroup.close();
  });

  test('setup service reports truthful readiness and historical statuses in restored mode', async () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const readiness = {
      historicalReadReady: true,
      liveIngestReady: false,
      hardwareReady: false,
      backupCutoff: '2026-10-15T12:00:00.000Z'
    };

    const setupService = createSetupService({
      fs,
      path,
      env: {},
      notesDir: fixture.notesDir,
      timelapseDir: fixture.timelapseDir,
      publicDir: path.join(tmpRoot, 'public'),
      registryFile: path.join(fixture.notesDir, 'terrariums.json'),
      setupLiveSensorTimeoutMs: 1000,
      setupRetestWindowMs: 60000,
      setupCameraFreshMs: 86400000,
      setupSensorFreshMs: 1800000,
      buildSetupChecks: require('../lib/setup-checks').buildSetupChecks,
      loadRegistry: () => fixture.registry,
      getRegistryTerrariums: r => r.terrariums,
      isReferenceZone: t => t.role === 'reference',
      smtpValidationCheck: () => ({ severity: 'info', summary: 'not configured' }),
      findLatestImage: () => null,
      getTerrariumPaths: id => ({ sensorsDir: path.join(fixture.notesDir, id, 'sensors') }),
      getSensorTerrariumParam: t => t.id,
      piClient: createInertPiClient(),
      nowMs: () => Date.now(),
      dateFactory: () => new Date(),
      readiness,
      backupCutoff: readiness.backupCutoff
    });

    const snapshot = setupService.currentSetupSnapshot();
    expect(snapshot.readiness).toEqual(readiness);
    expect(snapshot.backupCutoff).toBe(readiness.backupCutoff);

    const terrariumCheck = snapshot.terrariums.find(t => t.terrarium_id === 'terra');
    expect(terrariumCheck).toBeDefined();

    const cameraCheck = terrariumCheck.capability_checks.find(c => c.capability === 'camera');
    expect(cameraCheck.status).toBe('info');
    expect(cameraCheck.summary).toContain('Restored installation');

    const sensorCheck = terrariumCheck.capability_checks.find(c => c.capability === 'sensors');
    expect(sensorCheck.status).toBe('info');
    expect(sensorCheck.summary).toContain('Restored installation');

    // Retest truthful checks
    const retestCam = await setupService.runSetupRetest('camera', { terrarium: { id: 'terra', has_camera: true } });
    expect(retestCam.status).toBe('info');
    expect(retestCam.summary).toContain('Camera hardware is not connected in restored installation');

    const retestSensors = await setupService.runSetupRetest('sensors', { terrarium: { id: 'terra', has_sensors: true } });
    expect(retestSensors.status).toBe('info');
    expect(retestSensors.summary).toContain('Sensor hardware is not connected in restored installation');

    const liveEvidence = await setupService.liveSensorFreshnessEvidence({ id: 'terra', has_sensors: true });
    expect(liveEvidence.check_state).toBe('historical');
  });

  test('mountSetupSafetyRoutes mounts routers and threads restored installation readiness', async () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const registered = [];
    const registerApp = fn => registered.push(fn);
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.tPaths = {
        terrariumId: 'terra',
        terrarium: { id: 'terra', has_camera: true, has_sensors: true }
      };
      next();
    });

    const deps = {
      core: { fs, path },
      paths: {
        NOTES_DIR: fixture.notesDir,
        TIMELAPSE_DIR: fixture.timelapseDir,
        PUBLIC_DIR: path.join(tmpRoot, 'public'),
        REGISTRY_FILE: path.join(fixture.notesDir, 'terrariums.json')
      },
      constants: {
        SETUP_LIVE_SENSOR_TIMEOUT_MS: 1000,
        SETUP_RETEST_WINDOW_MS: 60000,
        SETUP_CAMERA_FRESH_MS: 86400000,
        SETUP_SENSOR_FRESH_MS: 1800000,
        SENSOR_CONTEXT_TIMEOUT_MS: 2500
      },
      infrastructure: {
        buildSetupChecks: require('../lib/setup-checks').buildSetupChecks,
        smtpValidationCheck: () => ({ severity: 'info', summary: 'not configured' }),
        demoSetupValidationSnapshot: () => ({}),
        checklistFilePath: () => path.join(fixture.notesDir, 'checklist.json'),
        loadChecklistState: () => ({}),
        saveChecklistState: () => {},
        buildOnboardingChecklist: () => ({}),
        dismissChecklistItem: () => {}
      },
      registry: {
        loadRegistry: () => fixture.registry,
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: t => t.role === 'reference',
        getTerrariumPaths: id => ({ sensorsDir: path.join(fixture.notesDir, id, 'sensors') }),
        getSensorTerrariumParam: t => t.id
      },
      timelapse: {
        findLatestImage: () => null
      },
      services: {
        piClient: createInertPiClient()
      },
      routeRuntime: {
        createRouter: () => express.Router()
      },
      restoredInstallationContext: {
        readiness: {
          historicalReadReady: true,
          liveIngestReady: false,
          hardwareReady: false,
          backupCutoff: '2026-10-15T12:00:00.000Z'
        }
      }
    };

    const result = mountSetupSafetyRoutes(deps, registerApp);
    expect(result.setupRetestBuckets).toBeInstanceOf(Map);
    registered.forEach(reg => reg(app));

    const res = await request(app).get('/api/setup-checks');
    expect(res.status).toBe(200);
    expect(res.body.readiness).toBeDefined();

    const retestRes = await request(app)
      .post('/api/setup-checks/retest')
      .send({ checkId: 'camera', terrarium: 'terra' });
    expect(retestRes.status).toBe(200);

    const emptyDeps = { ...deps, restoredInstallationContext: null };
    const emptyResult = mountSetupSafetyRoutes(emptyDeps, () => {});
    expect(emptyResult.setupRetestBuckets).toBeInstanceOf(Map);
  });

  test('buildRouteWiringDeps incorporates restored installation context and routeRuntime historicalCatalog', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const authDir = path.join(fixture.notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

    const deps = {
      rootDir: tmpRoot,
      runtimeConstants: {
        NOTES_DIR: fixture.notesDir,
        DEMO_NOTES_DIR: path.join(tmpRoot, 'demo'),
        TIMELAPSE_DIR: fixture.timelapseDir,
        PUBLIC_DIR: path.join(tmpRoot, 'public'),
        REGISTRY_FILE: path.join(fixture.notesDir, 'terrariums.json'),
        RESIDENT_PROFILE_AUTHORITY_DIR: fixture.profileDir,
        SETUP_LIVE_SENSOR_TIMEOUT_MS: 1000,
        SETUP_RETEST_WINDOW_MS: 60000,
        SETUP_CAMERA_FRESH_MS: 86400000,
        SETUP_SENSOR_FRESH_MS: 1800000,
        SENSOR_CONTEXT_TIMEOUT_MS: 2500,
        REFERENCE_ZONE_ID: 'ambient',
        RESERVED_TERRARIUM_IDS: new Set(['ambient']),
        REFERENCE_ROLE: 'reference',
        SINGLE_EMOJI_PATTERN: /^\p{RGI_Emoji}$/v,
        TERRARIUM_THEMES: new Set(['tropical', 'savannah']),
        TERRARIUM_THEME_ERROR: 'Invalid theme',
        TIMELAPSE_OUTPUT_FPS: 30,
        ALL_PHOTOS_FRAME_DURATION_SECONDS: 1 / 30,
        AUTH_V2_ENABLED: false,
        EVERGREEN_CUTOVER: {},
        INSTALLATION_TIMEZONE: 'UTC',
        trendWindowResolver: {}
      },
      registryService: {},
      baselineResidentHelpers: {},
      careBaselineConfigGroup: {},
      timelapseGroup: {},
      residentsService: {},
      mediaSensorsGroup: { uploadsService: {}, observationsService: {}, sensorsService: {} },
      diagnosticsObservability: {},
      authService: {},
      piClient: {},
      renderStates: new Map(),
      stagingDir: path.join(tmpRoot, 'staging'),
      writeFileAtomic: jest.fn(),
      machineAuthority: {
        service: {},
        logicalProjectionResolver: {},
        historicalCatalog: true,
        runtimeSchema: 'v7',
        config: { authorityDir: fixture.authorityDir }
      },
      lifecycleService: {},
      protectedResidentProfileGroup: {},
      keeperContinuityService: {},
      restoredInstallationContext: {
        readiness: {
          historicalReadReady: true,
          liveIngestReady: false,
          hardwareReady: false,
          backupCutoff: '2026-10-15T12:00:00.000Z'
        }
      },
      core: { fs, path, os, crypto, spawn: jest.fn() }
    };

    const result = buildRouteWiringDeps(deps);
    expect(result.restoredInstallationContext).toBe(deps.restoredInstallationContext);
    expect(result.routeRuntime.historicalCatalog).toBe(true);

    expect(result.liveMonitorMode.read()).toEqual({ enabled: false });
    expect(result.liveMonitorMode.write({ enabled: false })).toEqual({ enabled: false });
    expect(result.cameras.cameraLiveConfigExists('terra')).toBe(false);
    expect(result.cameras.readConfig('terra')).toBeNull();
    expect(result.cameras.deleteConfig('terra')).toEqual({ terrariumId: 'terra', deleted: false });

    const client = result.cameras.createClient({ host: '127.0.0.1', username: 'u', password: 'p' });
    expect(client).toBeDefined();
    expect(typeof client.getSnapshot).toBe('function');

    const tlsPromise = result.cameras.tlsConnect({ host: '127.0.0.1', port: 65534, timeoutMs: 50 });
    expect(tlsPromise).toBeInstanceOf(Promise);
    tlsPromise.catch(() => {});
  });

  test('asserts public history and trends shapes with truthful restored readiness', async () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const context = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    });
    expect(context.readiness.liveIngestReady).toBe(false);
    expect(context.readiness.hardwareReady).toBe(false);
    expect(context.readiness.historicalReadReady).toBe(true);
    expect(context.readiness.backupCutoff).toBe(fixture.job.manualRecovery.point.sourceCutoff);

    const sensorsService = createSensorsService({
      fs,
      path,
      notesDir: fixture.notesDir,
      terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
      piClient: context.inertPi,
      piOfflinePayload: () => ({ error: 'Pi offline' }),
      getSensorTerrariumParam: t => (typeof t === 'string' ? t : t.id),
      sensorMapTargetsReference: () => false,
      ensureReferenceZone: () => {},
      writeSensorLogAtomic: () => {},
      getLocalDateStr: () => '2026-10-01',
      selectedSource: 'server',
      canonicalPageReader: context.reader.listEvents,
      sensorAuthority: context.sensorAuthorityGroup.service,
      sensorAuthorityRuntimeSchema: context.sensorAuthorityGroup.runtimeSchema,
      logicalSeriesResolver: context.sensorAuthorityGroup.logicalProjectionResolver
    });

    // 1. Standard history fetch
    const history = await sensorsService.fetchHistory(
      'terra',
      '2026-10-01T00:00:00.000Z',
      '2026-10-01T13:00:00.000Z'
    );
    expect(history.source).toBe('server');
    expect(Array.isArray(history.rows)).toBe(true);
    expect(history.rows.length).toBeGreaterThan(0);
    // Assert public shape parity: row has timestamp and probes, but does NOT expose redundant event_rowid
    for (const row of history.rows) {
      expect(row).toHaveProperty('timestamp');
      expect(row).toHaveProperty('probes');
      expect(row).not.toHaveProperty('event_rowid');
      expect(row).not.toHaveProperty('rowid');
    }

    // 2. V2 telemetry envelope history fetch
    const v2History = await sensorsService.fetchHistory(
      'terra',
      '2026-10-01T00:00:00.000Z',
      '2026-10-01T13:00:00.000Z',
      { format: 'v2' }
    );
    expect(v2History.source).toBe('server');
    expect(v2History.contract_version).toBe('sensor-telemetry-v2');
    expect(Array.isArray(v2History.probe_series)).toBe(true);
    expect(Array.isArray(v2History.rows)).toBe(true);
    expect(v2History).not.toHaveProperty('event_rowid');
    for (const row of v2History.rows) {
      expect(row).toHaveProperty('timestamp');
      expect(row).toHaveProperty('readings');
      expect(row).not.toHaveProperty('event_rowid');
      expect(row).not.toHaveProperty('rowid');
    }

    context.sensorAuthorityGroup.close();
  });
});
