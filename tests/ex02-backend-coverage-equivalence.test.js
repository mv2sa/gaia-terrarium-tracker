'use strict';

const path = require('path');
const { createBaselineActivationService } = require('../lib/baseline-activation');
const { createTrendWindowResolver, resolveInstallationTimezone } = require('../lib/trend-window');

// These five timezone arms also lacked hits in the historical expanded map.
// CI supplies TZ, so relying on the caller's environment never tests the literal
// defaults. Exercise public APIs with TZ genuinely absent; do not waive counters.
describe('timezone fallback behavior independent of the gate environment', () => {
  let originalTz;
  beforeEach(() => { originalTz = process.env.TZ; delete process.env.TZ; });
  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('baseline planning uses Etc/UTC when neither dependency nor environment specifies a timezone', () => {
    const registry = { terrariums: [] };
    const loadRegistry = jest.fn(() => registry);
    const registryFile = '/synthetic/terrariums.json';
    const readFileSync = jest.fn(file => {
      expect(file).toBe(registryFile);
      return Buffer.from(JSON.stringify(registry));
    });
    const persistBaseline = jest.fn();
    const service = createBaselineActivationService({
      fs: { readFileSync }, registryFile, notesDir: '/synthetic', loadRegistry,
      getTerrariumPaths: jest.fn(), persistBaseline, generateBaselineMarkdown: jest.fn()
    });
    const plan = service.migrationPlan('2026-09-07T12:00:00.000Z');
    expect(plan).toMatchObject({ installation_timezone: 'Etc/UTC', migration_required: false, entries: [] });
    expect(loadRegistry).toHaveBeenCalledWith({ strict: true });
    expect(readFileSync).toHaveBeenCalledTimes(1);
    expect(persistBaseline).not.toHaveBeenCalled();
  });

  test('unbound trend resolver defaults to UTC rolling and historical civil boundaries, not machine local time', () => {
    expect(resolveInstallationTimezone()).toBe('Etc/UTC');
    const resolver = createTrendWindowResolver({ now: () => Date.parse('2026-09-07T23:30:00.000Z') });
    expect(resolver.getTimezone()).toBe('Etc/UTC');
    expect(resolver.resolve({ range: '1d' })).toMatchObject({
      timezone: 'Etc/UTC', selected_date: '2026-09-07',
      start_at: '2026-09-06T23:30:00.000Z', end_at: '2026-09-07T23:30:00.000Z', duration_ms: 86400000,
      mode: 'rolling_24h', is_rolling: true
    });
    expect(resolver.resolve({ range: '1d', date: '2026-09-06' })).toMatchObject({
      timezone: 'Etc/UTC', selected_date: '2026-09-06',
      start_at: '2026-09-06T00:00:00.000Z', end_at: '2026-09-07T00:00:00.000Z', duration_ms: 86400000,
      mode: 'calendar_day', is_rolling: false
    });
  });

  function dependencies() {
    return {
      core: { fs: {}, path, crypto: { randomBytes: jest.fn(), randomUUID: jest.fn(), createHash: jest.fn() } }, observability: {},
      Database: jest.fn(() => { throw new Error('Disabled key management must not open storage.'); }), env: {},
      paths: { NOTES_DIR: '/synthetic', REGISTRY_FILE: '/synthetic/terrariums.json' },
      constants: {}, infrastructure: {}, registry: {}, helpers: {}, timelapse: {}, uploads: {},
      services: { sensorsService: {} }
    };
  }

  test('backup wiring passes Etc/UTC to the backup router when installation and environment timezones are omitted', () => {
    const router = { backupExportJobs: new Map(), cleanupBackupExportJobs: jest.fn() };
    const createBackupRouter = jest.fn(() => router);
    const diagnosticService = {};
    const createDiagnosticService = jest.fn(() => diagnosticService);
    const lifecycleRestoreHooks = { preflightRestore: jest.fn() };
    const createRestoreLifecycleAdapter = jest.fn(() => lifecycleRestoreHooks);
    jest.doMock('../routes/backup', () => ({ createBackupRouter }));
    jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter: () => ({}) }));
    jest.doMock('../lib/services/backup', () => ({ createBackupService: () => ({ parseRestoreArchiveUpload: jest.fn() }) }));
    jest.doMock('../lib/services/diagnostic', () => ({ createDiagnosticService }));
    const reportExecutor = {};
    const createReportExecutionGroup = jest.fn(() => reportExecutor);
    jest.doMock('../lib/server-wiring/report-execution-group', () => ({ createReportExecutionGroup }));
    jest.doMock('../lib/restore-lifecycle-adapter', () => ({ createRestoreLifecycleAdapter }));
    const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');
    const app = { locals: {}, use: jest.fn() };
    const deps = dependencies();
    deps.services.lifecycleService = {};
    const result = mountBackupDiagnosticsRoutes(deps, register => register(app));
    expect(deps.Database).not.toHaveBeenCalled();
    expect(deps.core.crypto.randomBytes).not.toHaveBeenCalled();
    expect(deps.core.crypto.randomUUID).not.toHaveBeenCalled();
    expect(createBackupRouter).toHaveBeenCalledWith(expect.objectContaining({ installationTimezone: 'Etc/UTC', lifecycleRestoreHooks }));
    expect(createReportExecutionGroup).toHaveBeenCalledWith(expect.objectContaining({ installationTimezone: 'Etc/UTC', crypto: deps.core.crypto }));
    expect(createDiagnosticService).toHaveBeenCalledWith(expect.objectContaining({ reportExecutor }));
    expect(createRestoreLifecycleAdapter.mock.calls[0][0].getTerrariumPathsStrict('fern-room')).toEqual({
      terrariumId: 'fern-room', terrarium: { id: 'fern-room' }, notesDir: '/synthetic/fern-room',
      baselineJsonFile: '/synthetic/fern-room/enclosure_baseline.json', baselineFile: '/synthetic/fern-room/enclosure_baseline.txt'
    });
    expect(createDiagnosticService.mock.calls[0][0].dateFactory()).toBeInstanceOf(Date);
    expect(app.locals.backupExportJobs).toBe(router.backupExportJobs);
    expect(app.locals.cleanupBackupExportJobs).toBe(router.cleanupBackupExportJobs);
    expect(app.use).toHaveBeenCalledWith(router);
    expect(result.diagnosticService).toBe(diagnosticService);
  });

  test('terrarium wiring passes UTC fallback to creation service and registers that same service', () => {
    const service = {}, router = {};
    const createTerrariumsService = jest.fn(() => service);
    const createTerrariumsRouter = jest.fn(() => router);
    jest.doMock('../lib/services/terrariums', () => ({ createTerrariumsService }));
    jest.doMock('../routes/terrariums', () => ({ createTerrariumsRouter }));
    jest.doMock('../routes/sensors', () => ({ createSensorsRouter: () => ({}) }));
    jest.doMock('../routes/sensor-trends', () => ({ createSensorTrendsRouter: () => ({}) }));
    jest.doMock('../routes/sensor-assignment-browser', () => ({ createSensorAssignmentBrowserRouter: () => ({}) }));
    const { mountTerrariumSensorRoutes } = require('../lib/route-wiring/terrarium-sensor-routes');
    const app = { use: jest.fn() };
    const result = mountTerrariumSensorRoutes(dependencies(), register => register(app), {
      demoScopeResolver: { getDemoTerrariumForSession: jest.fn() }
    });
    expect(createTerrariumsService).toHaveBeenCalledWith(expect.objectContaining({ installationTimezone: 'UTC' }));
    expect(createTerrariumsRouter).toHaveBeenCalledWith({ service });
    expect(app.use).toHaveBeenCalledWith(router);
    expect(result.terrariumsService).toBe(service);
  });
});
