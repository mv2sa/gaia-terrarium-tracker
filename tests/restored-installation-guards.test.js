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
  createRestoredInstallationGate,
  createRestoredSensorAuthorityGroup,
  parseStrictBoolean
} = require('../lib/server-wiring/restored-installation-group');
const { createSensorAssignmentBrowserRouter } = require('../routes/sensor-assignment-browser');
const { createSetupService } = require('../lib/services/setup');
const { mountSetupSafetyRoutes } = require('../lib/route-wiring/setup-safety-routes');
const { buildRouteWiringDeps } = require('../lib/server-wiring/route-wiring-deps');
const { createSensorsService } = require('../lib/services/sensors');
const { createValidEnvironmentFixture } = require('./helpers/restored-runtime-fixture');

describe('restored-installation-guards', () => {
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

  test('returns null when GAIA_RESTORED_JOB is not set', () => {
    const result = resolveRestoredInstallationContext({
      env: {},
      fs,
      Database
    });
    expect(result).toBeNull();
  });

  test('rejects if LOCAL_AUTH_DISABLED is set in restored mode', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    expect(() => {
      resolveRestoredInstallationContext({
        env: {
          ...fixture.restoredEnv,
          LOCAL_AUTH_DISABLED: '1'
        },
        configuredPaths: fixture.configuredPaths,
        fs,
        Database
      });
    }).toThrow(/Local Auth must be enabled in restored mode/);
  });

  test('rejects operational trust configurations in restored mode', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);

    const badConfigs = [
      { SENSOR_AUTHORITY_ENABLED: '1' },
      { SENSOR_ASSIGNMENT_CONTROLS_ENABLED: '1' },
      { SENSOR_ASSIGNMENT_PUBLISH_ENABLED: '1' },
      { SENSOR_PURPOSE_EDIT_ENABLED: '1' },
      { SMTP_HOST: 'mail.example.com' },
      { LIVE_MONITOR_MODE: '1' },
      { BACKUP_SCHEDULE_ENABLED: '1' },
      { BACKUP_DESTINATIONS_ENABLED: '1' }
    ];

    for (const badEnv of badConfigs) {
      expect(() => {
        resolveRestoredInstallationContext({
          env: {
            ...fixture.restoredEnv,
            ...badEnv
          },
          configuredPaths: fixture.configuredPaths,
          fs,
          Database
        });
      }).toThrow(expect.objectContaining({ code: 'RESTORED_OPERATIONAL_TRUST_REJECTED' }));
    }
  });

  test('requires an injected completed-job reader and does not accept a missing dependency', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    expect(() => resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: false
    })).toThrow(expect.objectContaining({ code: 'RESTORE_JOB_READER_UNAVAILABLE' }));
  });

  test('rejects an invalid reader result and incomplete applied-job checkpoint', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const invalidJobs = [null, {}, { ...fixture.job, status: 'applying' },
      { ...fixture.job, manualRecovery: { ...fixture.job.manualRecovery, point: { ...fixture.job.manualRecovery.point, sourceCutoff: 'invalid' } } },
      { ...fixture.job, manualRecovery: { ...fixture.job.manualRecovery, point: { ...fixture.job.manualRecovery.point, compatibility: { strategy: 'A', appDataFormatVersion: 2 } } } }];
    for (const job of invalidJobs) {
      expect(() => resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => job
      })).toThrow(expect.objectContaining({ code: 'RESTORED_JOB_INVALID' }));
    }
  });

  test('requires configured canonical paths to match the completed job', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const wrongPaths = { ...fixture.configuredPaths, notesDir: path.join(tmpRoot, 'wrong-notes') };
    expect(() => resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: wrongPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    })).toThrow(expect.objectContaining({ code: 'RESTORED_PATHS_MISMATCH' }));
    expect(() => resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: null,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    })).toThrow(expect.objectContaining({ code: 'RESTORED_CONFIGURED_PATHS_REQUIRED' }));
  });

  test('requires the explicit configured historical DLA path', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const { GAIA_RESTORED_HISTORY_DB, ...withoutHistoryPath } = fixture.restoredEnv;
    expect(() => resolveRestoredInstallationContext({
      env: withoutHistoryPath,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    })).toThrow(expect.objectContaining({ code: 'RESTORED_HISTORY_DB_REQUIRED' }));
  });

  test('restored API gate blocks machine plane, dangerous GETs, unsafe writes, and permits auth flows and reads', async () => {
    const gate = createRestoredInstallationGate();
    const app = express();
    app.use(gate);
    app.use(express.json());

    // Safe read routes
    app.get('/api/version', (_req, res) => res.json({ version: '3.14.0' }));
    app.get('/api/terrariums/terra/notes', (_req, res) => res.json({ notes: [] }));

    // Dangerous GET routes
    app.get('/api/camera/live', (_req, res) => res.json({ live: true }));
    app.get('/api/reports/generate', (_req, res) => res.json({ report: true }));

    // Machine routes
    app.post('/api/sensors/authority/batch', (_req, res) => res.json({ ok: true }));
    app.post('/api/sensors/ingest', (_req, res) => res.json({ ok: true }));
    app.post('/api/sensors/proof', (_req, res) => res.json({ ok: true }));
    app.post('/api/node/v1/sensor-batches', (_req, res) => res.json({ ok: true }));

    // Auth routes
    app.post('/api/auth/setup', (_req, res) => res.json({ setup: true }));
    app.post('/api/auth/login', (_req, res) => res.json({ login: true }));
    app.post('/api/passkey/reauth', (_req, res) => res.json({ reauth: true }));

    // Normal app mutation routes
    app.post('/api/terrariums/terra/notes', (_req, res) => res.json({ written: true }));
    app.put('/api/terrariums/terra/care', (_req, res) => res.json({ written: true }));
    app.delete('/api/terrariums/terra/residents/1', (_req, res) => res.json({ deleted: true }));

    // Safe reads succeed
    const vRes = await request(app).get('/api/version');
    expect(vRes.status).toBe(200);
    expect(vRes.headers['x-gaia-restored-mode']).toBe('read-only');
    expect(vRes.body.version).toBe('3.14.0');

    const notesRes = await request(app).get('/api/terrariums/terra/notes');
    expect(notesRes.status).toBe(200);

    // Dangerous GETs blocked
    const camRes = await request(app).get('/api/camera/live');
    expect(camRes.status).toBe(503);
    expect(camRes.body.code).toBe('RESTORED_HARDWARE_UNAVAILABLE');

    const repRes = await request(app).get('/api/reports/generate');
    expect(repRes.status).toBe(403);
    expect(repRes.body.code).toBe('RESTORED_INSTALLATION_READ_ONLY');
    const reportPost = await request(app).post('/api/reports');
    expect(reportPost.status).toBe(403);
    expect(reportPost.body.code).toBe('RESTORED_INSTALLATION_READ_ONLY');

    // Machine routes blocked
    const batchRes = await request(app).post('/api/sensors/authority/batch').send({});
    expect(batchRes.status).toBe(503);
    expect(batchRes.body.code).toBe('RESTORED_MACHINE_UNAVAILABLE');

    const ingestRes = await request(app).post('/api/sensors/ingest').send({});
    expect(ingestRes.status).toBe(503);
    expect(ingestRes.body.code).toBe('RESTORED_MACHINE_UNAVAILABLE');

    const proofRes = await request(app).post('/api/sensors/proof').send({});
    expect(proofRes.status).toBe(503);
    expect(proofRes.body.code).toBe('RESTORED_MACHINE_UNAVAILABLE');

    const nodeRes = await request(app).post('/api/node/v1/sensor-batches').set('content-type', 'application/json').send('{');
    expect(nodeRes.status).toBe(503);
    expect(nodeRes.body.code).toBe('RESTORED_MACHINE_UNAVAILABLE');

    // Auth flows permitted
    const setupRes = await request(app).post('/api/auth/setup').send({ token: 'abc' });
    expect(setupRes.status).toBe(200);
    expect(setupRes.body.setup).toBe(true);

    const loginRes = await request(app).post('/api/auth/login').send({ user: 'u', pass: 'p' });
    expect(loginRes.status).toBe(200);

    const passkeyRes = await request(app).post('/api/passkey/reauth').send({});
    expect(passkeyRes.status).toBe(200);

    // App mutations blocked
    const postNoteRes = await request(app).post('/api/terrariums/terra/notes').send({ text: 'hi' });
    expect(postNoteRes.status).toBe(403);
    expect(postNoteRes.body.code).toBe('RESTORED_INSTALLATION_READ_ONLY');

    const putCareRes = await request(app).put('/api/terrariums/terra/care').send({});
    expect(putCareRes.status).toBe(403);

    const delRes = await request(app).delete('/api/terrariums/terra/residents/1');
    expect(delRes.status).toBe(403);
  });

  test('assertHistoryReadReady throws when reader readiness historicalReadReady is falsy or reader is null', () => {
    const notReadyAuthority = createRestoredSensorAuthorityGroup({
      reader: { readiness: { historicalReadReady: false } },
      closedConfig: { authorityDir: '/tmp' },
      registry: { terrariums: [] },
      fs
    });
    expect(() => notReadyAuthority.service.assertHistoryReadReady()).toThrow(/Sensor history not ready/);

    const nullReaderAuthority = createRestoredSensorAuthorityGroup({
      reader: null,
      closedConfig: { authorityDir: '/tmp' },
      registry: { terrariums: [] },
      fs
    });
    expect(() => nullReaderAuthority.service.assertHistoryReadReady()).toThrow(/Sensor history not ready/);
  });

  test('resolveRestoredInstallationContext throws RESTORE_JOB_READER_UNAVAILABLE when reader resolution fails', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    expect(() => {
      resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: false
      });
    }).toThrow(expect.objectContaining({ code: 'RESTORE_JOB_READER_UNAVAILABLE' }));
  });

  test('default reader rejects an absent durable restore-job artifact', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    expect(() => resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database
    })).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  test('resolveRestoredInstallationContext supports registryLoader and registryService options', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);

    const loaderContext = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job,
      registryLoader: () => fixture.registry
    });
    expect(loaderContext.sensorAuthorityGroup.validateTerrarium('terra')).toBe(true);
    loaderContext.sensorAuthorityGroup.close();

    const serviceContext = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job,
      registryService: { loadRegistry: () => fixture.registry }
    });
    expect(serviceContext.sensorAuthorityGroup.validateTerrarium('terra')).toBe(true);
    serviceContext.sensorAuthorityGroup.close();
  });

  test('resolveRestoredInstallationContext rejects when configuredPaths is null', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);

    expect(() => {
      resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: null,
        fs,
        Database,
        readCompletedRestoreJob: () => fixture.job
      });
    }).toThrow(expect.objectContaining({ code: 'RESTORED_CONFIGURED_PATHS_REQUIRED' }));
  });

  test('restoredInstallationGate handles missing method and path properties', () => {
    const gate = createRestoredInstallationGate();
    const res = {
      set: jest.fn(),
      status: jest.fn(() => ({ json: jest.fn() }))
    };
    const next = jest.fn();

    // Call without method or path (non-GET, non-auth -> 403)
    gate({}, res, next);
    expect(res.status).toHaveBeenCalledWith(403);

    // Call with GET but no path -> next()
    const nextGet = jest.fn();
    gate({ method: 'GET' }, res, nextGet);
    expect(nextGet).toHaveBeenCalled();
  });

  test('createRestoredSensorAuthorityGroup handles null or empty registry', () => {
    const authority = createRestoredSensorAuthorityGroup({
      reader: { readiness: { historicalReadReady: true } },
      closedConfig: { authorityDir: '/tmp' },
      registry: null,
      fs
    });
    expect(authority.validateTerrarium('terra')).toBe(false);
  });

  test('resolveRestoredInstallationContext works when called with no arguments', () => {
    expect(resolveRestoredInstallationContext()).toBeNull();
  });

  test('resolveRestoredInstallationContext rejects missing required path in configuredPaths or job checkpoint', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);

    const partialConfigured = { ...fixture.configuredPaths };
    delete partialConfigured.notesDir;

    expect(() => {
      resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: partialConfigured,
        fs,
        Database,
        readCompletedRestoreJob: () => fixture.job
      });
    }).toThrow(expect.objectContaining({ code: 'RESTORED_PATHS_MISMATCH' }));

    const jobMissingPath = {
      ...fixture.job,
      manualRecovery: {
        ...fixture.job.manualRecovery,
        paths: { ...fixture.job.manualRecovery.paths }
      }
    };
    delete jobMissingPath.manualRecovery.paths.timelapseDir;

    expect(() => {
      resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => jobMissingPath
      });
    }).toThrow(expect.objectContaining({ code: 'RESTORED_PATHS_MISMATCH' }));
  });

  test('resolveRestoredInstallationContext registers reader close with runtimeLifecycle.registerResource and closes on composition failure', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const registeredResources = new Map();
    const runtimeLifecycle = {
      registerResource: jest.fn((name, fn) => registeredResources.set(name, fn))
    };

    const context = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      runtimeLifecycle,
      readCompletedRestoreJob: () => fixture.job
    });
    expect(context.enabled).toBe(true);
    expect(runtimeLifecycle.registerResource).toHaveBeenCalledWith('historical-sensor-reader', expect.any(Function));

    // Closing through registered resource closes reader
    registeredResources.get('historical-sensor-reader')();

    // Verify handle cleanup on composition failure
    const mockReader = {
      readiness: { historicalReadReady: true, liveIngestReady: false, hardwareReady: false, backupCutoff: fixture.job.manualRecovery.point.sourceCutoff },
      listEvents: jest.fn(),
      historyPresence: jest.fn(),
      logicalSeriesResolver: {},
      listLogicalSeries: jest.fn(),
      close: jest.fn()
    };

    const mockLifecycle = {
      registerResource: jest.fn(() => { throw new Error('registration failed'); })
    };

    expect(() => {
      resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => fixture.job,
        createHistoryReader: () => mockReader,
        runtimeLifecycle: mockLifecycle
      });
    }).toThrow(/registration failed/);
    expect(mockReader.close).toHaveBeenCalled();
  });

  test('resolveRestoredInstallationContext handles notes directory when terrariums.json is missing with registryLoader', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const emptyNotes = path.join(tmpRoot, 'notes-no-reg');
    fs.mkdirSync(emptyNotes, { mode: 0o700 });

    const configured = { ...fixture.configuredPaths, notesDir: emptyNotes };
    const job = {
      ...fixture.job,
      manualRecovery: {
        ...fixture.job.manualRecovery,
        paths: { ...fixture.job.manualRecovery.paths, notesDir: emptyNotes }
      }
    };

    const context = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: configured,
      fs,
      Database,
      readCompletedRestoreJob: () => job,
      registryLoader: () => fixture.registry
    });
    expect(context.enabled).toBe(true);
    context.sensorAuthorityGroup.close();
  });

  test('resolveRestoredInstallationContext handles notes directory without terrariums.json and when readerFactory fails', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const emptyNotes = path.join(tmpRoot, 'notes-no-reg-2');
    fs.mkdirSync(emptyNotes, { mode: 0o700 });

    const configured = { ...fixture.configuredPaths, notesDir: emptyNotes };
    const job = {
      ...fixture.job,
      manualRecovery: {
        ...fixture.job.manualRecovery,
        paths: { ...fixture.job.manualRecovery.paths, notesDir: emptyNotes }
      }
    };

    const mockReader = {
      readiness: { historicalReadReady: true, liveIngestReady: false, hardwareReady: false, backupCutoff: fixture.job.manualRecovery.point.sourceCutoff },
      listEvents: jest.fn(),
      historyPresence: jest.fn(),
      logicalSeriesResolver: {},
      listLogicalSeries: jest.fn(),
      close: jest.fn()
    };

    // 1. Without registryLoader: regFile does not exist -> registry is null -> mockReader accepts it
    const context = resolveRestoredInstallationContext({
      env: fixture.restoredEnv,
      configuredPaths: configured,
      fs,
      Database,
      readCompletedRestoreJob: () => job,
      createHistoryReader: () => mockReader
    });
    expect(context.enabled).toBe(true);
    context.sensorAuthorityGroup.close();

    // 2. readerFactory throws before reader is constructed (reader is null in catch block)
    expect(() => {
      resolveRestoredInstallationContext({
        env: fixture.restoredEnv,
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => fixture.job,
        createHistoryReader: () => {
          throw new Error('reader initialization error');
        }
      });
    }).toThrow(/reader initialization error/);
  });

  test('rejects unavailable historical readers and propagates reader cleanup failures', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    const input = {
      env: fixture.restoredEnv,
      configuredPaths: fixture.configuredPaths,
      fs,
      Database,
      readCompletedRestoreJob: () => fixture.job
    };
    expect(() => resolveRestoredInstallationContext({ ...input, createHistoryReader: () => null }))
      .toThrow(expect.objectContaining({ code: 'RESTORED_HISTORY_READER_INVALID' }));

    const cleanupError = new Error('reader cleanup failed');
    const reader = {
      readiness: { historicalReadReady: false },
      close: jest.fn(() => { throw cleanupError; })
    };
    let failure;
    try { resolveRestoredInstallationContext({ ...input, createHistoryReader: () => reader }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[0].code).toBe('RESTORED_HISTORY_READER_INVALID');
    expect(failure.errors[1]).toBe(cleanupError);
    expect(reader.close).toHaveBeenCalledTimes(1);
  });

  test('parseStrictBoolean parses boolean, numeric, and string flags canonically and rejects unknown inputs', () => {
    expect(parseStrictBoolean(true, 'FLAG')).toBe(true);
    expect(parseStrictBoolean(false, 'FLAG')).toBe(false);
    expect(parseStrictBoolean(undefined, 'FLAG')).toBe(false);
    expect(parseStrictBoolean(null, 'FLAG')).toBe(false);
    expect(parseStrictBoolean('', 'FLAG')).toBe(false);
    expect(parseStrictBoolean(1, 'FLAG')).toBe(true);
    expect(parseStrictBoolean(0, 'FLAG')).toBe(false);
    expect(parseStrictBoolean('1', 'FLAG')).toBe(true);
    expect(parseStrictBoolean('0', 'FLAG')).toBe(false);
    expect(parseStrictBoolean('true', 'FLAG')).toBe(true);
    expect(parseStrictBoolean('false', 'FLAG')).toBe(false);
    expect(parseStrictBoolean('enabled', 'FLAG')).toBe(true);
    expect(parseStrictBoolean('disabled', 'FLAG')).toBe(false);

    expect(() => parseStrictBoolean(99, 'FLAG')).toThrow(/Invalid boolean flag for FLAG: 99/);
    expect(() => parseStrictBoolean('not-a-bool', 'FLAG')).toThrow(/Invalid boolean flag for FLAG: not-a-bool/);
    expect(() => parseStrictBoolean({}, 'FLAG')).toThrow(/Invalid boolean flag for FLAG/);
  });

  test('rejects when LOCAL_AUTH_ENABLED is false in restored mode', () => {
    const fixture = createValidEnvironmentFixture(tmpRoot);
    expect(() => {
      resolveRestoredInstallationContext({
        env: {
          ...fixture.restoredEnv,
          LOCAL_AUTH_ENABLED: '0'
        },
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => fixture.job
      });
    }).toThrow(expect.objectContaining({ code: 'RESTORED_LOCAL_AUTH_REQUIRED' }));

    expect(() => {
      resolveRestoredInstallationContext({
        env: {
          ...fixture.restoredEnv,
          LOCAL_AUTH_ENABLED: 'false'
        },
        configuredPaths: fixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => fixture.job
      });
    }).toThrow(expect.objectContaining({ code: 'RESTORED_LOCAL_AUTH_REQUIRED' }));
  });
});
