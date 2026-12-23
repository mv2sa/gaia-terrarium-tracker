const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');

test('server module exposes the preserved runtime contracts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'server-wiring-contract-'));
  try {
    process.env.TERRARIUM_HELPERS_ONLY = '1';
    process.env.NOTES_DIR = path.join(root, 'notes');
    process.env.TIMELAPSE_DIR = path.join(root, 'timelapse');
    process.env.PUBLIC_DIR = path.join(root, 'public');
    fs.mkdirSync(process.env.NOTES_DIR, { recursive: true });
    fs.mkdirSync(process.env.TIMELAPSE_DIR, { recursive: true });
    fs.mkdirSync(process.env.PUBLIC_DIR, { recursive: true });

    jest.resetModules();
    const mountWeights = jest.spyOn(require('../lib/route-wiring/resident-weight-routes'), 'mountResidentWeightRoutes');
    const createWeightsService = jest.spyOn(require('../lib/services/resident-weights'), 'createResidentWeightsService');
    const createWeightsRouter = jest.spyOn(require('../routes/resident-weights'), 'createResidentWeightsRouter');
    const app = require('../server');

    expect(mountWeights).toHaveBeenCalledTimes(1);
    expect(mountWeights.mock.calls[0][2]).toEqual({
      createResidentWeightsService: createWeightsService, createResidentWeightsRouter: createWeightsRouter
    });
    expect(createWeightsService).toHaveBeenCalledTimes(1);
    expect(createWeightsRouter).toHaveBeenCalledTimes(1);
    expect(createWeightsRouter.mock.calls[0][0].service).toBe(createWeightsService.mock.results[0].value);
    expect(mountWeights.mock.results[0].value).toBe(createWeightsService.mock.results[0].value);
    expect(app.locals.backupExportJobs).toBeInstanceOf(Map);
    expect(typeof app.locals.cleanupBackupExportJobs).toBe('function');
    expect(app.__runtimeContext).toBeTruthy();
    expect(app).not.toHaveProperty('__oracleRuntime');
    expect(app).not.toHaveProperty('__automation');
    expect(app.__runtimeContext.state.backupExportJobs).toBe(app.locals.backupExportJobs);
    const response = await request(app).post('/api/sensor-authority/nodes').send({ allowed_terrarium_ids: ['terra'] });
    expect(response.status).not.toBe(404);
    expect(response.headers['cache-control']).toBe('no-store');
  } finally {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

test('server composition wires the sensor-assignment audit-error callback', () => {
  let options;
  jest.resetModules();
  jest.doMock('../lib/services/sensor-assignment-browser', () => ({
    createSensorAssignmentBrowserService: jest.fn(value => {
      options = value;
      return {};
    })
  }));
  const auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'server-wiring-audit-'));
  try {
    process.env.TERRARIUM_HELPERS_ONLY = '1';
    process.env.NOTES_DIR = path.join(auditRoot, 'notes');
    process.env.TIMELAPSE_DIR = path.join(auditRoot, 'timelapse');
    process.env.PUBLIC_DIR = path.join(auditRoot, 'public');
    fs.mkdirSync(process.env.PUBLIC_DIR, { recursive: true });

    require('../server');
    const error = new Error('audit failed');
    const fields = { event: 'sensor_assignment_requested', operationId: 'op', nodeId: 'node' };
    expect(() => options.onAuditError(error, fields)).not.toThrow();
  } finally {
    fs.rmSync(auditRoot, { recursive: true, force: true });
  }
});

test('weight service restore fence fails closed before coordinator publication and follows real coordinator state', async () => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'weight-restore-composition-'));
  const env = { ...process.env };
  let coordinator, publishCoordinator, app;
  jest.resetModules();
  const mounts = jest.requireActual('../lib/route-wiring/backup-diagnostics-routes');
  jest.doMock('../lib/route-wiring/backup-diagnostics-routes', () => ({
    ...mounts,
    mountBackupDiagnosticsRoutes: (deps, registerApp) => mounts.mountBackupDiagnosticsRoutes({
      ...deps,
      onRestoreCoordinator: value => { coordinator = value; publishCoordinator = () => deps.onRestoreCoordinator(value); }
    }, registerApp)
  }));
  try {
    Object.assign(process.env, { TERRARIUM_HELPERS_ONLY: '1', LOCAL_AUTH_ENABLED: '0',
      NOTES_DIR: path.join(root, 'notes'), TIMELAPSE_DIR: path.join(root, 'timelapse'),
      PUBLIC_DIR: path.join(root, 'public'), DEMO_NOTES_DIR: path.join(root, 'demo'),
      BACKUP_EXPORT_STAGING_DIR: path.join(root, 'exports'), BACKUP_RESTORE_STAGING_DIR: path.join(root, 'restores') });
    for (const dir of ['notes', 'timelapse', 'public']) fs.mkdirSync(path.join(root, dir));
    const factory = jest.spyOn(require('../lib/services/resident-weights'), 'createResidentWeightsService');
    app = require('../server');
    expect(factory).toHaveBeenCalledTimes(1);
    const { restoreBlocked } = factory.mock.calls[0][0];
    expect(typeof restoreBlocked).toBe('function');
    expect(coordinator.restoreBlocked()).toBe(false);
    expect(restoreBlocked()).toBe(true);
    publishCoordinator();
    expect(restoreBlocked()).toBe(false);
    coordinator.restoreLockState.activeJobId = 'synthetic-restore';
    expect(restoreBlocked()).toBe(true);
    coordinator.restoreLockState.activeJobId = null;
    expect(restoreBlocked()).toBe(false);
    coordinator.restoreJobs.set('synthetic-interrupted', { status: 'interrupted' });
    expect(restoreBlocked()).toBe(true);
    coordinator.restoreJobs.delete('synthetic-interrupted');
    expect(restoreBlocked()).toBe(false);
  } finally {
    clearInterval(coordinator?.restoreJobCleanupTimer);
    await app?.locals.overviewTimeline?.close();
    jest.restoreAllMocks();
    jest.dontMock('../lib/route-wiring/backup-diagnostics-routes');
    process.env = env;
    fs.rmSync(root, { recursive: true, force: true });
    jest.resetModules();
  }
});

test('server source preserves lifecycle construction, injection, and fail-stop startup order', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  expect((source.match(/createResidentLifecycleService\(/g) || []).length).toBe(1);
  expect(source).toContain('lifecycleService, keeperContinuityService }), restoreStagingDir, registryRestoreRecovery });');
  expect((source.match(/createKeeperContinuityService\(/g) || []).length).toBe(1);
  expect(source).toMatch(/if \(LOCAL_AUTH_ENABLED\) \{\s+ensureAuthStorage\(NOTES_DIR\);/);
  expect(source).toContain("baselineJsonFile: path.join(NOTES_DIR, id, 'enclosure_baseline.json')");
  expect(source).toContain('careBaselineConfigGroup.baselineService.setRepairFence(lifecycleService.assertRepairClearLocked);');
  const order = [
    'const startupRestoreProof = registryRestoreRecovery.probe();',
    'registryService.holdUnsettledCameras(startupRestoreProof);',
    'if (!startupRestoreProof) {',
    'registryService.recoverPendingPublicationAtStartup(lifecycleService);',
    'ensureTerrariumManifests();',
    'const startupRegistry = startupRestoreProof',
    ': registryService.loadRegistry({ strict: true });',
    'const discovered = lifecycleService.discoverRestoreRepairIds({',
    'await lifecycleService.recoverAtStartup(tPaths);',
    'await residentlessPublication.recover();',
    'await baselineActivation.verify();',
    'await recoverFeedbackBeforeStartup(',
    'startSchedulers({ runtime, cron',
    'runtimeProcess.listen(app,'
  ].map(token => source.indexOf(token));
  expect(order.every(index => index >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(source).toContain('void runtimeProcess.start(async () => {');
  expect(source.indexOf('createRuntimeProcess({ runtimeLifecycle })')).toBeLessThan(source.indexOf('void runtimeProcess.start('));
  expect(source).toContain("runtimeProcess.reportInitializationFailure('composition', error);");
});
