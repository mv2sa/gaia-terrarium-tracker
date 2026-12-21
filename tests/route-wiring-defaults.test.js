'use strict';

function registerSpy() {
  return jest.fn();
}

describe('route wiring sensor-history defaults', () => {
  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('backup diagnostics defaults an omitted history source to Pi', () => {
    const createBackupRouter = jest.fn(() => ({}));
    const createDiagnosticRouter = jest.fn(() => ({}));
    const createDiagnosticService = jest.fn(options => options);
    jest.doMock('../routes/backup', () => ({ createBackupRouter }));
    jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter }));
    jest.doMock('../lib/services/backup', () => ({ createBackupService: () => ({ parseRestoreArchiveUpload: jest.fn() }) }));
    jest.doMock('../lib/services/diagnostic', () => ({ createDiagnosticService }));
    const reportExecutor = {};
    const createReportExecutionGroup = jest.fn(() => reportExecutor);
    jest.doMock('../lib/server-wiring/report-execution-group', () => ({ createReportExecutionGroup }));
    const destinationJournal = { loadBeforeCleanup: jest.fn() };
    const backupExportArtifacts = { initialize: jest.fn() };
    jest.doMock('../lib/backup-destination-journal', () => ({
      createBackupDestinationJournal: jest.fn(() => destinationJournal)
    }));
    jest.doMock('../lib/backup-export-artifacts', () => ({
      createBackupExportArtifacts: jest.fn(() => backupExportArtifacts)
    }));
    jest.doMock('../lib/backup-destination-config', () => ({ createBackupDestinationConfig: jest.fn(() => ({})) }));
    jest.doMock('../lib/backup-capacity-preflight', () => ({ assessFutureAllocations: jest.fn() }));
    jest.doMock('../lib/services/backup-destinations', () => ({ createBackupDestinationService: jest.fn(() => ({})) }));
    jest.doMock('../routes/backup-destinations', () => ({ createBackupDestinationRouter: jest.fn(() => ({})) }));
    const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');
    const registerApp = registerSpy();
    const Database = jest.fn(() => { throw new Error('Disabled key management must not open storage.'); });
    const crypto = { randomBytes: jest.fn(), randomUUID: jest.fn(), createHash: jest.fn() };
    const deps = {
      core: { fs: {}, path: require('path'), crypto }, Database, observability: { backupLogger: {}, diagnosticLogger: {} },
      paths: { NOTES_DIR: '', TIMELAPSE_DIR: '', PUBLIC_DIR: '', REGISTRY_FILE: '' },
      constants: { DIAGNOSTIC_MIN_DAYS: 1, DIAGNOSTIC_TIMEOUT_MS: 1, DIAGNOSTIC_ID_RE: /.*/, REFERENCE_ZONE_ID: 'ambient' },
      infrastructure: {}, registry: {}, helpers: {},
      services: { piClient: {}, sensorsService: {}, baselineService: { persistBaseline: jest.fn() } }, observations: {}
    };
    mountBackupDiagnosticsRoutes(deps, registerApp);
    expect(Database).not.toHaveBeenCalled();
    expect(crypto.randomBytes).not.toHaveBeenCalled();
    expect(crypto.randomUUID).not.toHaveBeenCalled();
    expect(createDiagnosticService).toHaveBeenCalledWith(expect.objectContaining({ sensorHistorySource: 'pi' }));
    expect(createReportExecutionGroup).toHaveBeenCalledWith(expect.objectContaining({ sensorHistorySource: 'pi' }));
    expect(createDiagnosticService).toHaveBeenCalledWith(expect.objectContaining({ reportExecutor }));
    expect(createBackupRouter).toHaveBeenCalledWith(expect.objectContaining({ persistBaseline: expect.any(Function) }));
    expect(createBackupRouter.mock.calls[0][0].getTerrariumPathsStrict('forest')).toEqual({
      terrariumId: 'forest', notesDir: 'forest', residentsDir: 'forest/residents',
      baselineJsonFile: 'forest/enclosure_baseline.json', baselineFile: 'forest/enclosure_baseline.txt'
    });
    expect(createBackupRouter.mock.calls[0][0].authorizeOwner({ auth: { user: { role: 'owner' } } })).toBe(true);
    expect(createBackupRouter.mock.calls[0][0].authorizeOwner({ auth: { user: { role: 'keeper' } } })).toBe(false);
    expect(createBackupRouter.mock.calls[0][0].authorizeOwner({ auth: {} })).toBe(false);
    expect(createBackupRouter.mock.calls[0][0].dateFactory()).toBeInstanceOf(Date);
    const app = { locals: {}, use: jest.fn() };
    registerApp.mock.calls.forEach(([registration]) => registration(app));
    expect(app.locals.backupExportJobs).toBeUndefined();
    expect(app.locals.cleanupBackupExportJobs).toBeUndefined();
    expect(app.use).toHaveBeenCalled();

    mountBackupDiagnosticsRoutes({
      ...deps,
      services: { ...deps.services, piClient: { baseUrl: 'http://live.example' }, sensorsService: { historySource: 'server' } },
      machineAuthority: { config: { dbPath: '/live.sqlite' } },
      restoredInstallationContext: {
        enabled: true,
        job: { manualRecovery: { paths: { historyDbPath: '/restored/dla.sqlite' } } },
        readiness: { backupCutoff: '2026-10-01T12:00:00.000Z' }
      }
    }, registerSpy());
    expect(createReportExecutionGroup).toHaveBeenLastCalledWith(expect.objectContaining({
      sensorHistorySource: 'restored', piBaseUrl: '', dbPath: undefined,
      restoredHistoryDbPath: '/restored/dla.sqlite',
      backupCutoff: '2026-10-01T12:00:00.000Z'
    }));
  });

  test('terrarium sensor routes default both sensor-history sources to Pi', () => {
    const createSensorsRouter = jest.fn(() => ({}));
    const createSensorTrendsRouter = jest.fn(() => ({}));
    const createSensorAssignmentBrowserRouter = jest.fn(() => ({}));
    jest.doMock('../routes/terrariums', () => ({ createTerrariumsRouter: jest.fn(() => ({})) }));
    jest.doMock('../routes/sensors', () => ({ createSensorsRouter }));
    jest.doMock('../routes/sensor-trends', () => ({ createSensorTrendsRouter }));
    jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter: jest.fn(() => ({})) }));
    jest.doMock('../routes/sensor-assignment-browser', () => ({ createSensorAssignmentBrowserRouter }));
    jest.doMock('../lib/services/terrariums', () => ({ createTerrariumsService: jest.fn(() => ({})) }));
    const { mountTerrariumSensorRoutes } = require('../lib/route-wiring/terrarium-sensor-routes');
    const registerApp = registerSpy();
    const room = { id: 'ambient', role: 'reference', has_sensors: false };
    const loadRegistry = jest.fn(() => ({ terrariums: [room] }));
    const deps = {
      core: { fs: {}, path: {} }, paths: { NOTES_DIR: '', REGISTRY_FILE: '' },
      constants: { REFERENCE_ZONE_ID: 'ambient', RESERVED_TERRARIUM_IDS: [], REFERENCE_ROLE: 'reference', SINGLE_EMOJI_PATTERN: /.*/, TERRARIUM_THEMES: {}, TERRARIUM_THEME_ERROR: '' },
      infrastructure: {}, registry: { loadRegistry, getRegistryTerrariums: registry => registry.terrariums,
        isReferenceZone: item => item.role === 'reference' }, helpers: {}, timelapse: {}, uploads: {},
      services: { piClient: {}, sensorsService: {}, trendsService: {} }
    };
    expect(() => mountTerrariumSensorRoutes(deps, registerApp, {
      demoScopeResolver: { getDemoTerrariumForSession: jest.fn() }, diagnosticService: {}, machineAuthority: { runtimeSchema: 'v7' }, assignmentBrowserService: {}
    })).not.toThrow();
    const app = { use: jest.fn() };
    registerApp.mock.calls.forEach(([registration]) => registration(app));
    expect(createSensorsRouter).toHaveBeenCalledWith(expect.objectContaining({ sensorHistorySource: 'pi' }));
    expect(createSensorTrendsRouter).toHaveBeenCalledWith(expect.objectContaining({ sensorHistorySource: 'pi' }));
    const { resolveReferenceContext } = createSensorTrendsRouter.mock.calls[0][0];
    expect(resolveReferenceContext({ demo: true }).referenceZone).toBeNull();
    expect(loadRegistry).not.toHaveBeenCalled();
    expect(resolveReferenceContext({}).referenceZone).toEqual(room);
    expect(loadRegistry).toHaveBeenCalledWith({ strict: true });
    loadRegistry.mockReturnValueOnce({ terrariums: [{ id: 'other', role: 'reference' }] });
    expect(resolveReferenceContext({}).referenceZone).toBeNull();
    loadRegistry.mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(resolveReferenceContext({}).referenceZone).toBeNull();
    expect(createSensorAssignmentBrowserRouter).toHaveBeenCalledWith({
      service: {},
      runtimeSchema: 'v7',
      assignmentControlsEnabled: undefined,
      purposeEditEnabled: undefined
    });
  });

  test('terrarium sensor routes propagate machineAuthority controls and schema to browser router', () => {
    const createSensorAssignmentBrowserRouter = jest.fn(() => ({}));
    jest.doMock('../routes/terrariums', () => ({ createTerrariumsRouter: jest.fn(() => ({})) }));
    jest.doMock('../routes/sensors', () => ({ createSensorsRouter: jest.fn(() => ({})) }));
    jest.doMock('../routes/sensor-trends', () => ({ createSensorTrendsRouter: jest.fn(() => ({})) }));
    jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter: jest.fn(() => ({})) }));
    jest.doMock('../routes/sensor-assignment-browser', () => ({ createSensorAssignmentBrowserRouter }));
    jest.doMock('../lib/services/terrariums', () => ({ createTerrariumsService: jest.fn(() => ({})) }));
    const { mountTerrariumSensorRoutes } = require('../lib/route-wiring/terrarium-sensor-routes');
    const deps = {
      core: { fs: {}, path: {} }, paths: { NOTES_DIR: '', REGISTRY_FILE: '' },
      constants: { REFERENCE_ZONE_ID: 'ambient', RESERVED_TERRARIUM_IDS: [], REFERENCE_ROLE: 'reference', SINGLE_EMOJI_PATTERN: /.*/, TERRARIUM_THEMES: {}, TERRARIUM_THEME_ERROR: '' },
      infrastructure: {}, registry: {}, helpers: {}, timelapse: {}, uploads: {},
      services: { piClient: {}, sensorsService: {}, trendsService: {} }
    };
    const assignmentBrowserService = { kind: 'assignment-browser' };

    mountTerrariumSensorRoutes(deps, registerSpy(), {
      demoScopeResolver: { getDemoTerrariumForSession: jest.fn() },
      diagnosticService: {},
      machineAuthority: { runtimeSchema: 'v9', assignmentControlsEnabled: true },
      assignmentBrowserService
    });
    expect(createSensorAssignmentBrowserRouter).toHaveBeenLastCalledWith({
      service: assignmentBrowserService,
      runtimeSchema: 'v9',
      assignmentControlsEnabled: true,
      purposeEditEnabled: undefined
    });

    mountTerrariumSensorRoutes(deps, registerSpy(), {
      demoScopeResolver: { getDemoTerrariumForSession: jest.fn() },
      diagnosticService: {},
      machineAuthority: { runtimeSchema: 'v8', assignmentControlsEnabled: false },
      assignmentBrowserService
    });
    expect(createSensorAssignmentBrowserRouter).toHaveBeenLastCalledWith({
      service: assignmentBrowserService,
      runtimeSchema: 'v8',
      assignmentControlsEnabled: false,
      purposeEditEnabled: undefined
    });
    mountTerrariumSensorRoutes(deps, registerSpy(), {
      demoScopeResolver: { getDemoTerrariumForSession: jest.fn() },
      diagnosticService: {},
      machineAuthority: { runtimeSchema: 'v10', config: { enabled: false }, assignmentControlsEnabled: false },
      assignmentBrowserService
    });
    expect(createSensorAssignmentBrowserRouter).toHaveBeenLastCalledWith({
      service: assignmentBrowserService,
      runtimeSchema: 'v7',
      assignmentControlsEnabled: false,
      purposeEditEnabled: undefined
    });
  });
});
