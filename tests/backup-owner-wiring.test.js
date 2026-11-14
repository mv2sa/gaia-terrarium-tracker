'use strict';

const path = require('node:path');

function fixture({ env, runtimeLifecycle, persistentRoots, rootDir, actualConfig = false } = {}) {
  const keys = { close: jest.fn() }, keyRouter = {}, backupRouter = {};
  const createBackupKeysService = jest.fn(() => keys);
  const createBackupKeysRouter = jest.fn(() => keyRouter);
  const parseBackupKeyOwnerConfig = jest.fn(input => ({ input }));
  jest.doMock('../lib/services/backup-keys', () => ({ createBackupKeysService }));
  jest.doMock('../routes/backup-keys', () => ({ createBackupKeysRouter }));
  if (actualConfig) jest.dontMock('../lib/backup-key-owner-config');
  else jest.doMock('../lib/backup-key-owner-config', () => ({ parseBackupKeyOwnerConfig }));
  jest.doMock('../routes/backup', () => ({ createBackupRouter: jest.fn(() => backupRouter) }));
  jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter: () => ({}) }));
  jest.doMock('../lib/services/backup', () => ({ createBackupService: () => ({ parseRestoreArchiveUpload: jest.fn() }) }));
  jest.doMock('../lib/services/diagnostic', () => ({ createDiagnosticService: () => ({}) }));
  jest.doMock('../lib/server-wiring/report-execution-group', () => ({ createReportExecutionGroup: () => ({}) }));
  const destinationJournal = { loadBeforeCleanup: jest.fn() };
  const backupExportArtifacts = { initialize: jest.fn() };
  const destinationService = {};
  const destinationRouter = {};
  jest.doMock('../lib/backup-destination-journal', () => ({
    createBackupDestinationJournal: jest.fn(() => destinationJournal)
  }));
  jest.doMock('../lib/backup-export-artifacts', () => ({
    createBackupExportArtifacts: jest.fn(() => backupExportArtifacts)
  }));
  jest.doMock('../lib/backup-destination-config', () => ({
    createBackupDestinationConfig: jest.fn(() => ({}))
  }));
  jest.doMock('../lib/backup-capacity-preflight', () => ({ assessFutureAllocations: jest.fn() }));
  jest.doMock('../lib/services/backup-destinations', () => ({
    createBackupDestinationService: jest.fn(() => destinationService)
  }));
  jest.doMock('../routes/backup-destinations', () => ({
    createBackupDestinationRouter: jest.fn(() => destinationRouter)
  }));
  const deps = {
    core: { fs: {}, path, crypto: {} }, observability: { backupLogger: {}, diagnosticLogger: {} },
    paths: { NOTES_DIR: '/generated/notes', TIMELAPSE_DIR: '/generated/camera', PUBLIC_DIR: '/source/public',
      REGISTRY_FILE: '/generated/notes/terrariums.json', STAGING_DIR: '/generated/uploads' },
    constants: {}, infrastructure: {}, registry: {}, helpers: {}, services: { piClient: {}, sensorsService: {} },
    Database: jest.fn(), env, runtimeLifecycle, persistentRoots, rootDir,
    auth: { localAuthEnabled: () => false, getLocalAuthService: jest.fn() }
  };
  const registerApp = jest.fn();
  const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');
  mountBackupDiagnosticsRoutes(deps, registerApp);
  const app = { locals: {}, use: jest.fn() };
  for (const [register] of registerApp.mock.calls) register(app);
  return { deps, keys, keyRouter, app, createBackupKeysService, createBackupKeysRouter,
    parseBackupKeyOwnerConfig, backup: require('../routes/backup').createBackupRouter.mock.calls[0][0] };
}

describe('C07 singleton production composition', () => {
  afterEach(() => { jest.resetModules(); jest.clearAllMocks(); });

  test('constructs once with exact roots and native ports, reuses it for routes and jobs and closes it', () => {
    const lifecycle = { registerResource: jest.fn() };
    const env = { BACKUP_EXPORT_STAGING_DIR: '/generated/exports', BACKUP_RESTORE_STAGING_DIR: '/generated/restores' };
    const f = fixture({ env, runtimeLifecycle: lifecycle, rootDir: '/source',
      persistentRoots: ['/generated/notes', '/generated/protected', null, ''] });
    expect(f.createBackupKeysService).toHaveBeenCalledTimes(1);
    expect(f.parseBackupKeyOwnerConfig).toHaveBeenCalledWith({ env: {}, notesDir: '/generated/notes', dataRoots: [
      '/generated/notes', '/source', '/generated/camera', '/source/public', '/generated/uploads',
      '/generated/protected', '/generated/exports', '/generated/restores'
    ] });
    const options = f.createBackupKeysService.mock.calls[0][0];
    expect(options).toMatchObject({ fs: f.deps.core.fs, crypto: f.deps.core.crypto, Database: f.deps.Database,
      config: { input: f.parseBackupKeyOwnerConfig.mock.calls[0][0] }, now: Date.now });
    expect(options.getOwner({})).toBeNull();
    expect(options.isOwnerLive({})).toBe(false);
    expect(options.verifyPassword({})).toBeNull();
    expect(f.backup.backupKeys).toBe(f.keys);
    expect(f.createBackupKeysRouter).toHaveBeenCalledWith({ service: f.keys, runtimeLifecycle: lifecycle });
    expect(f.app.use).toHaveBeenCalledWith(f.keyRouter);
    const close = lifecycle.registerResource.mock.calls.find(([name]) => name === 'backup:keys')[1];
    close();
    expect(f.keys.close).toHaveBeenCalledTimes(1);
    expect(f.deps.auth.getLocalAuthService).not.toHaveBeenCalled();
  });

  test('default disabled environment supplies all staging roots without initialization or implicit auth', () => {
    const f = fixture();
    const configEnv = f.parseBackupKeyOwnerConfig.mock.calls[0][0].env;
    expect(Object.getPrototypeOf(configEnv)).toBe(Object.prototype);
    expect(Object.keys(configEnv).every(name => name.startsWith('BACKUP_KEY_'))).toBe(true);
    expect(f.parseBackupKeyOwnerConfig.mock.calls[0][0].dataRoots).toEqual(expect.arrayContaining([
      '/generated/backup-export-staging', '/generated/backup-restore-staging'
    ]));
    expect(f.backup.backupKeys).toBe(f.keys);
    expect(f.keys.close).not.toHaveBeenCalled();
  });

  test('real process.env reaches the real configuration parser without exposing unrelated values', () => {
    const names = ['BACKUP_KEY_MANAGEMENT_ENABLED', 'BACKUP_KEY_MODEL_ID', 'BACKUP_KEY_RECOVERY_DELIVERY_DIR'];
    const previous = names.map(name => process.env[name]);
    try {
      process.env.BACKUP_KEY_MANAGEMENT_ENABLED = '1';
      process.env.BACKUP_KEY_MODEL_ID = '04674a69-e99f-4eb9-af90-2e552e8f2130';
      process.env.BACKUP_KEY_RECOVERY_DELIVERY_DIR = '/generated/recovery-delivery';
      const f = fixture({ env: process.env, actualConfig: true });
      const config = f.createBackupKeysService.mock.calls[0][0].config;
      expect(config).toMatchObject({ enabled: true, configured: true, state: 'not-initialized',
        modelId: process.env.BACKUP_KEY_MODEL_ID, deliveryRoot: '/generated/recovery-delivery' });
      expect(config).not.toHaveProperty('PATH');
    } finally {
      names.forEach((name, index) => {
        if (previous[index] === undefined) delete process.env[name];
        else process.env[name] = previous[index];
      });
    }
  });

  test.each(['BACKUP_KEY_MANAGEMENT_ENABLED', 'BACKUP_KEY_MODEL_ID', 'BACKUP_KEY_RECOVERY_DELIVERY_DIR',
    'BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS', 'BACKUP_KEY_CONFIRM_IP_ATTEMPTS', 'BACKUP_KEY_CONFIRM_WINDOW_MS'])(
    'an accessor for %s is copied without execution and refused by the real parser', name => {
      const getter = jest.fn(() => 'unexpected');
      const env = { BACKUP_KEY_MANAGEMENT_ENABLED: '1',
        BACKUP_KEY_MODEL_ID: '04674a69-e99f-4eb9-af90-2e552e8f2130',
        BACKUP_KEY_RECOVERY_DELIVERY_DIR: '/generated/recovery-delivery' };
      Object.defineProperty(env, name, { get: getter, enumerable: true });
      const f = fixture({ env, actualConfig: true });
      expect(getter).not.toHaveBeenCalled();
      expect(f.createBackupKeysService.mock.calls[0][0].config).toMatchObject({
        configured: false, state: 'not-configured'
      });
    });
});
