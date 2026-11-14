'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');

const fixtures = [];
const DELIVERY_ID = '11111111-1111-4111-8111-111111111111';

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function privateFixtureRoot() {
  const repo = fs.realpathSync(path.resolve(__dirname, '..'));
  for (const candidate of ['/tmp', process.env.C09_TEST_ROOT, '/tmp/opencode', process.env.TMPDIR, os.tmpdir()].filter(Boolean)) {
    try {
      const parent = fs.realpathSync(candidate), stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || isWithin(repo, parent) || (stat.uid !== process.getuid() && stat.uid !== 0) ||
          ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))) continue;
      const root = fs.mkdtempSync(path.join(parent, 'blue-whale-c09-wiring-'));
      fs.chmodSync(root, 0o1700);
      return root;
    } catch (_) { /* Try the next existing private external parent. */ }
  }
  throw new Error('Generated C09 wiring tests require a private external fixture parent.');
}

function makeDirectory(root, name) {
  const directory = path.join(root, name);
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  return directory;
}

function expectedRoot(directory) {
  const stat = fs.lstatSync(directory);
  return { dev: String(stat.dev), ino: String(stat.ino), uid: String(stat.uid), mode: 0o700 };
}

function createNativeAuth({ enabled = true, role = 'owner', anonymous = false, live = true } = {}) {
  const authService = {
    humanAuthAvailable: jest.fn(() => true),
    sessionFromRequest: jest.fn(() => anonymous ? null : ({
      user: { id: 'native-owner', role }, session: { id: 'native-session' }
    })),
    getAuthorityRevision: jest.fn(() => 4),
    isLiveActiveOwnerSession: jest.fn(() => live)
  };
  return {
    auth: { localAuthEnabled: jest.fn(() => enabled), getLocalAuthService: jest.fn(() => authService) },
    authService
  };
}

function trackedFsFor(destination) {
  const calls = [];
  const wrapped = new Proxy(fs, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      return (...args) => {
        const accessedPath = args.find(argument => typeof argument === 'string');
        if (accessedPath && isWithin(destination, path.resolve(accessedPath))) {
          calls.push({ operation: String(property), path: path.resolve(accessedPath) });
        }
        return value.apply(target, args);
      };
    }
  });
  return { fs: wrapped, calls };
}

function wrapFactory(requestPath, exportName, implementation) {
  const actual = jest.requireActual(requestPath);
  const original = actual[exportName];
  const factory = jest.fn((...args) => implementation(original, ...args));
  jest.doMock(requestPath, () => ({ ...actual, [exportName]: factory }));
  return factory;
}

function instrumentC09Factories(events, captures) {
  captures.journalFactory = wrapFactory('../lib/backup-destination-journal', 'createBackupDestinationJournal',
    (create, options) => {
      events.push('journal-create');
      const journal = create(options);
      const wrapped = { ...journal, loadBeforeCleanup: (...args) => {
        events.push('journal-load');
        return journal.loadBeforeCleanup(...args);
      } };
      captures.journal = wrapped;
      return wrapped;
    });
  captures.managerFactory = wrapFactory('../lib/backup-managed-export-staging', 'createBackupManagedExportStaging',
    (create, options) => {
      events.push('managed-manager-create');
      const manager = create(options);
      return { ...manager, initialize: (...args) => {
        events.push('managed-manager-initialize');
        return manager.initialize(...args);
      } };
    });
  captures.artifactFactory = wrapFactory('../lib/backup-export-artifacts', 'createBackupExportArtifacts',
    (create, options) => {
      events.push('artifact-provider-create');
      const provider = create({ ...options, managedExportStagingFactory: captures.managerFactory });
      const wrapped = { ...provider, initialize: (...args) => {
        events.push('artifact-provider-initialize');
        return provider.initialize(...args);
      } };
      captures.provider = wrapped;
      return wrapped;
    });
  captures.configFactory = wrapFactory('../lib/backup-destination-config', 'createBackupDestinationConfig',
    (create, options) => {
      events.push('destination-config-create');
      captures.configOptions = options;
      const config = create(options);
      return { ...config, snapshot: (...args) => {
        events.push('destination-config-snapshot');
        return config.snapshot(...args);
      } };
    });
  captures.serviceFactory = wrapFactory('../lib/services/backup-destinations', 'createBackupDestinationService',
    (create, options) => {
      events.push('destination-service-create');
      captures.serviceOptions = options;
      const service = create(options);
      captures.service = service;
      return service;
    });
  captures.routerFactory = wrapFactory('../routes/backup-destinations', 'createBackupDestinationRouter',
    (create, options) => {
      events.push('destination-router-create');
      return create(options);
    });
}

function installLegacyMocks(events, captures) {
  const keys = { close: jest.fn() };
  const keyRouter = express.Router();
  const backupRouterFactory = jest.fn(options => {
    events.push('legacy-backup-router-create');
    const router = express.Router();
    router.get('/api/backup/export/jobs', (_req, res) => res.status(200).json({
      initialized: options.backupExportArtifacts.state().initialized,
      jobs: options.backupExportJobs.size
    }));
    router.backupExportJobs = options.backupExportJobs;
    router.cleanupBackupExportJobs = jest.fn();
    captures.backupRouter = router;
    return router;
  });
  jest.doMock('../routes/backup', () => ({ createBackupRouter: backupRouterFactory }));
  jest.doMock('../routes/backup-keys', () => ({ createBackupKeysRouter: jest.fn(() => keyRouter) }));
  jest.doMock('../lib/services/backup-keys', () => ({ createBackupKeysService: jest.fn(() => keys) }));
  jest.doMock('../lib/services/backup', () => ({ createBackupService: () => ({ parseRestoreArchiveUpload: jest.fn() }) }));
  jest.doMock('../routes/diagnostic', () => ({ createDiagnosticRouter: () => express.Router() }));
  jest.doMock('../lib/services/diagnostic', () => ({ createDiagnosticService: () => ({}) }));
  jest.doMock('../lib/server-wiring/report-execution-group', () => ({ createReportExecutionGroup: () => ({}) }));
  captures.backupRouterFactory = backupRouterFactory;
}

function createFixture({ auth = createNativeAuth(), destinationState = 'available', mutateEnv } = {}) {
  jest.resetModules();
  const root = privateFixtureRoot();
  const directories = {
    source: makeDirectory(root, 'source'),
    notes: makeDirectory(root, 'notes'),
    camera: makeDirectory(root, 'camera'),
    public: makeDirectory(root, 'public'),
    uploads: makeDirectory(root, 'uploads'),
    demoNotes: makeDirectory(root, 'demo-notes'),
    protected: makeDirectory(root, 'protected'),
    lifecycle: makeDirectory(root, 'lifecycle'),
    recoveryDelivery: makeDirectory(root, 'recovery-delivery'),
    sensorAuthority: makeDirectory(root, 'sensor-authority'),
    persistentCanonical: makeDirectory(root, 'persistent-canonical'),
    persistentDormantAlias: makeDirectory(root, 'persistent-dormant-alias'),
    destination: makeDirectory(root, 'destination')
  };
  const registry = { version: 1, destinations: [{ id: 'local-primary', label: 'Generated wiring target',
    kind: 'local', root: directories.destination, expectedRoot: expectedRoot(directories.destination), mount: null }] };
  const env = {
    BACKUP_EXPORT_STAGING_DIR: path.join(root, 'export-staging'),
    BACKUP_RESTORE_STAGING_DIR: path.join(root, 'restore-staging'),
    BACKUP_KEY_RECOVERY_DELIVERY_DIR: directories.recoveryDelivery
  };
  if (destinationState === 'available') Object.assign(env, {
    BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(registry)
  });
  else if (destinationState === 'invalid') Object.assign(env, {
    BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: '{invalid'
  });
  mutateEnv?.(env, directories);

  const trackedFs = trackedFsFor(directories.destination);
  const events = [], captures = {};
  instrumentC09Factories(events, captures);
  installLegacyMocks(events, captures);
  const lifecycle = {
    registerProducer: jest.fn(), registerCancellation: jest.fn(), registerResource: jest.fn()
  };
  const deps = {
    core: { fs: trackedFs.fs, path, crypto: require('node:crypto') },
    observability: { backupLogger: {}, diagnosticLogger: {} },
    paths: { NOTES_DIR: directories.notes, TIMELAPSE_DIR: directories.camera,
      PUBLIC_DIR: directories.public, REGISTRY_FILE: path.join(directories.notes, 'terrariums.json'),
      STAGING_DIR: directories.uploads, DEMO_NOTES_DIR: directories.demoNotes,
      RESIDENT_PROFILE_AUTHORITY_DIR: directories.protected, LIFECYCLE_DIR: directories.lifecycle },
    constants: { INSTALLATION_TIMEZONE: 'Etc/UTC', REFERENCE_ZONE_ID: 'ambient',
      LEGACY_TIMELAPSE_DIRS: [path.join(root, 'camera-legacy')] },
    infrastructure: {}, registry: {}, helpers: {},
    services: { piClient: {}, sensorsService: { historySource: 'pi' } },
    env, runtimeLifecycle: lifecycle, persistentRoots: [directories.notes, directories.public,
      directories.camera, directories.uploads, directories.protected, directories.lifecycle,
      directories.sensorAuthority, directories.persistentCanonical, directories.persistentDormantAlias,
      path.join(root, 'evergreen-installation-state'), path.join(root, 'backup-export-staging'),
      path.join(root, 'backup-restore-staging')],
    rootDir: directories.source, auth: auth.auth, routeRuntime: {}
  };
  const registerApp = jest.fn();
  const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');
  const mounted = mountBackupDiagnosticsRoutes(deps, registerApp);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get('x-c09-demo') === '1') req.tPaths = { demo: true };
    next();
  });
  registerApp.mock.calls.forEach(([registration]) => registration(app));
  const fixture = {
    root, directories, env, deps, app, lifecycle, trackedFs, events, captures, mounted,
    dispose: async () => {
      await captures.service?.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(fixture => fixture.dispose()));
  jest.resetModules();
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('C09 backup destination production wiring', () => {
  test('one provider and journal wrap the existing jobs Map, with holds loaded before cleanup and legacy mount', () => {
    const fixture = createFixture();
    const { captures, events, lifecycle } = fixture;
    const providerOptions = captures.artifactFactory.mock.calls[0][0];
    const backupOptions = captures.backupRouterFactory.mock.calls[0][0];

    expect(captures.journalFactory).toHaveBeenCalledTimes(1);
    expect(captures.artifactFactory).toHaveBeenCalledTimes(1);
    expect(captures.managerFactory).toHaveBeenCalledTimes(1);
    expect(providerOptions.destinationJournal).toBe(captures.journal);
    expect(providerOptions.backupExportJobs).toBe(backupOptions.backupExportJobs);
    expect(backupOptions.backupExportArtifacts).toBe(captures.provider);
    expect(backupOptions.backupDestinationJournal).toBe(captures.journal);
    expect(captures.serviceOptions.artifactProvider).toBe(captures.provider);
    expect(captures.serviceOptions.journal).toBe(captures.journal);
    expect(captures.serviceOptions.assessFutureAllocations).toBe(require('../lib/backup-capacity-preflight').assessFutureAllocations);
    expect(captures.serviceOptions.getOwner).toEqual(expect.any(Function));
    expect(captures.serviceOptions.isOwnerLive).toEqual(expect.any(Function));
    expect(lifecycle.registerProducer.mock.calls.filter(([name]) => name === 'backup:destinations')).toHaveLength(1);
    expect(lifecycle.registerCancellation.mock.calls.filter(([name]) => name === 'backup:destinations')).toHaveLength(1);
    expect(lifecycle.registerResource.mock.calls.filter(([name]) => name === 'backup:destinations')).toHaveLength(1);
    expect(events.indexOf('journal-load')).toBeLessThan(events.indexOf('managed-manager-initialize'));
    expect(events.indexOf('journal-load')).toBeLessThan(events.indexOf('legacy-backup-router-create'));
    expect(fixture.app.locals.backupExportJobs).toBe(backupOptions.backupExportJobs);
  });

  test('Owner catalog uses the real registry parser and returns frozen redacted DTOs at the installed API paths', async () => {
    const fixture = createFixture();
    const response = await request(fixture.app).get('/api/backup/destinations');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).toEqual({
      enabled: true,
      state: 'available',
      config_revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      destinations: [{ id: 'local-primary', label: 'Generated wiring target', kind: 'local',
        state: 'available', code: null, risk_condition: null, independence: 'unverified' }],
      attempts: []
    });
    expect(JSON.stringify(response.body)).not.toContain(fixture.directories.destination);
    expect(JSON.stringify(response.body)).not.toContain(fixture.directories.recoveryDelivery);

    const router = capturesRouter(fixture);
    const routes = router.stack.filter(layer => layer.route).map(layer => ({ path: layer.route.path,
      methods: Object.keys(layer.route.methods) }));
    expect(routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/api/backup/destinations', methods: expect.arrayContaining(['get']) }),
      expect.objectContaining({ path: '/api/backup/deliveries', methods: expect.arrayContaining(['post']) }),
      expect.objectContaining({ path: '/api/backup/deliveries/:id', methods: expect.arrayContaining(['get']) }),
      expect.objectContaining({ path: '/api/backup/deliveries/:id/cancel', methods: expect.arrayContaining(['post']) })
    ]));
    const dto = await fixture.captures.service.status({ headers: {} });
    expect(Object.isFrozen(dto)).toBe(true);
    expect(Object.isFrozen(dto.destinations)).toBe(true);
    expect(Object.isFrozen(dto.destinations[0])).toBe(true);
    expect(Object.isFrozen(dto.attempts)).toBe(true);

    const options = fixture.captures.configOptions;
    expect(Object.keys(options.env).sort()).toEqual(['BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON']);
    expect(options.excludedRoots).toEqual(expect.arrayContaining([
      fixture.directories.notes, path.join(fixture.directories.notes, 'auth'), fixture.directories.source,
      fixture.directories.public, fixture.directories.camera, fixture.directories.uploads,
      fixture.directories.demoNotes, fixture.directories.protected, fixture.directories.lifecycle,
      fixture.directories.recoveryDelivery, fixture.directories.sensorAuthority,
      fixture.directories.persistentCanonical, fixture.directories.persistentDormantAlias,
      fixture.env.BACKUP_EXPORT_STAGING_DIR, fixture.env.BACKUP_RESTORE_STAGING_DIR,
      path.join(fixture.root, 'camera-legacy')
    ].map(value => path.resolve(value))));

    for (const [method, target, payload, expectedStatus] of [
      ['post', '/api/backup/deliveries', {}, 400],
      ['get', `/api/backup/deliveries/${DELIVERY_ID}`, undefined, 404],
      ['post', `/api/backup/deliveries/${DELIVERY_ID}/cancel`, {}, 404]
    ]) {
      const result = await request(fixture.app)[method](target).send(payload);
      expect(result.status).toBe(expectedStatus);
      expect(result.headers['cache-control']).toBe('private, no-store');
      expect(result.headers['content-type']).toMatch(/application\/json/);
    }
  });

  test.each([
    ['auth disabled', { enabled: false }, false],
    ['anonymous', { anonymous: true }, true],
    ['Keeper', { role: 'keeper' }, true],
    ['Demo context', { role: 'owner' }, false]
  ])('%s is denied before destination metadata or effects', async (label, authOptions, authServiceExpected) => {
    const native = createNativeAuth(authOptions);
    const fixture = createFixture({ auth: native });
    const call = request(fixture.app).get('/api/backup/destinations');
    if (label === 'Demo context') call.set('x-c09-demo', '1');
    const response = await call;
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('BACKUP_DELIVERY_AUTHORITY_REQUIRED');
    expect(fixture.trackedFs.calls).toEqual([]);
    expect(native.auth.getLocalAuthService).toHaveBeenCalledTimes(authServiceExpected ? 1 : 0);
    expect(fixture.events).not.toContain('destination-config-snapshot');
  });

  test.each([
    ['default-off', 'disabled'],
    ['invalid registry', 'invalid']
  ])('%s keeps legacy backup routes usable without probing or mutating a destination', async (_label, destinationState) => {
    const fixture = createFixture({ destinationState });
    expect(fixture.trackedFs.calls).toEqual([]);
    const catalog = await request(fixture.app).get('/api/backup/destinations');
    expect(catalog.status).toBe(200);
    expect(catalog.body.state).toBe(destinationState === 'disabled' ? 'disabled' : 'invalid-configuration');
    expect(fixture.trackedFs.calls).toEqual([]);
    const legacy = await request(fixture.app).get('/api/backup/export/jobs');
    expect(legacy.status).toBe(200);
    expect(legacy.body).toEqual({ initialized: true, jobs: 0 });
    expect(fixture.captures.backupRouterFactory).toHaveBeenCalledTimes(1);
    expect(fixture.trackedFs.calls).toEqual([]);
  });

  test('copies only allowlisted own environment descriptors without invoking accessors', async () => {
    const accessors = [jest.fn(() => '1'), jest.fn(() => '{}'), jest.fn(() => '/unsafe/recovery'),
      jest.fn(() => 'do-not-read')];
    const fixture = createFixture({ mutateEnv: env => {
      for (const name of ['BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON',
        'BACKUP_KEY_RECOVERY_DELIVERY_DIR', 'UNRELATED_SECRET']) delete env[name];
      ['BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON',
        'BACKUP_KEY_RECOVERY_DELIVERY_DIR', 'UNRELATED_SECRET'].forEach((name, index) => {
        Object.defineProperty(env, name, { configurable: true, enumerable: true, get: accessors[index] });
      });
    } });
    const response = await request(fixture.app).get('/api/backup/destinations');
    expect(response.status).toBe(200);
    expect(response.body.state).toBe('invalid-configuration');
    accessors.forEach(getter => expect(getter).not.toHaveBeenCalled());
    expect(Object.keys(fixture.captures.configOptions.env).sort())
      .toEqual(['BACKUP_DESTINATIONS_ENABLED', 'BACKUP_DESTINATIONS_JSON']);
    expect(Object.getOwnPropertyDescriptor(fixture.captures.configOptions.env, 'BACKUP_DESTINATIONS_ENABLED'))
      .toHaveProperty('get', accessors[0]);
    expect(fixture.captures.configOptions.env).not.toHaveProperty('BACKUP_KEY_RECOVERY_DELIVERY_DIR');
    expect(fixture.captures.configOptions.env).not.toHaveProperty('UNRELATED_SECRET');
    expect(fixture.trackedFs.calls).toEqual([]);
  });
});

function capturesRouter(fixture) {
  return fixture.captures.routerFactory.mock.results[0].value;
}
