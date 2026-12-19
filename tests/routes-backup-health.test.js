'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');
const request = require('supertest');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createBackupExportOptionsHandler } = require('../routes/backup/export-options');
const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');
const { createTerrariumScopingMiddleware } = require('../lib/middleware/terrarium-scoping');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');
const { createDemoScopeResolver } = require('../lib/services/demo-scope');

const REPO_ROOT = path.resolve(__dirname, '..');

function privateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
  return dirPath;
}

function statExpectedRoot(dirPath) {
  const st = fs.statSync(dirPath, { bigint: true });
  return {
    dev: st.dev.toString(10),
    ino: st.ino.toString(10),
    uid: st.uid.toString(10),
    mode: Number(st.mode & 0o7777n)
  };
}

function makeRegistry(terrariums) {
  return { default_terrarium: terrariums[0]?.id || null, terrariums };
}

function writeExperimentalFlag(notesDir, blueWhale) {
  const authDir = privateDir(path.join(notesDir, 'auth'));
  fs.writeFileSync(
    path.join(authDir, 'experimental-features.json'),
    `${JSON.stringify({ features: { keeper_ai: false, blue_whale: blueWhale } })}\n`,
    { mode: 0o600 }
  );
}

describe('BW-C11 backup health route and composition', () => {
  const fx = createRoutesBackupFixtures('routes_backup_health');

  beforeEach(() => {
    fx.resetFixtures();
  });

  afterAll(() => {
    fx.cleanTestDir();
  });

  test('plain GET /api/backup/export/options stays byte-compatible without calling backupHealth', async () => {
    const getHealth = jest.fn();
    const { client } = fx.mountedBackup({ backupHealth: { getHealth } });
    const res = await client.get('/api/backup/export/options');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store, no-cache, must-revalidate');
    expect(res.body.health).toBeUndefined();
    expect(Array.isArray(res.body.terrariums)).toBe(true);
    expect(getHealth).not.toHaveBeenCalled();
  });

  test('rejects invalid include_health and include_camera_status queries with 400', async () => {
    const getHealth = jest.fn();
    const { client } = fx.mountedBackup({
      backupHealth: { getHealth },
      authorizeBackupHealth: () => ({ ok: true })
    });
    const invalidUrls = [
      '/api/backup/export/options?include_health=0',
      '/api/backup/export/options?include_health=true',
      '/api/backup/export/options?include_health=1&include_health=1',
      '/api/backup/export/options?include_camera_status=1',
      '/api/backup/export/options?include_health=1&include_camera_status=0',
      '/api/backup/export/options?include_health=1&include_camera_status=1&include_camera_status=1'
    ];

    for (const url of invalidUrls) {
      const res = await client.get(url);
      expect(res.status).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store, no-cache, must-revalidate');
      expect(res.body.code).toBe('BACKUP_HEALTH_QUERY_INVALID');
    }
    expect(getHealth).not.toHaveBeenCalled();
  });

  test('fails closed when authorizeBackupHealth is missing or rejects, and returns 503 when service is missing', async () => {
    const getHealth = jest.fn();
    const { client: noAuthClient } = fx.mountedBackup({ backupHealth: { getHealth } });
    const noAuthRes = await noAuthClient.get('/api/backup/export/options?include_health=1');
    expect(noAuthRes.status).toBe(403);
    expect(noAuthRes.body.code).toBe('OWNER_AUTHORITY_REQUIRED');

    const { client: flagOffClient } = fx.mountedBackup({
      backupHealth: { getHealth },
      authorizeBackupHealth: () => ({ ok: false, status: 403, code: 'EXPERIMENTAL_FEATURE_DISABLED', error: 'Disabled.' })
    });
    const flagOffRes = await flagOffClient.get('/api/backup/export/options?include_health=1');
    expect(flagOffRes.status).toBe(403);
    expect(flagOffRes.body.code).toBe('EXPERIMENTAL_FEATURE_DISABLED');
    expect(getHealth).not.toHaveBeenCalled();

    const { client: missingClient } = fx.mountedBackup({
      backupHealth: null,
      authorizeBackupHealth: () => ({ ok: true })
    });
    const missingRes = await missingClient.get('/api/backup/export/options?include_health=1');
    expect(missingRes.status).toBe(503);
    expect(missingRes.body.code).toBe('BACKUP_HEALTH_UNAVAILABLE');
  });

  test('forwards handler errors, aborts on early close, survives throwing registry on opt-in, and skips response when headersSent', async () => {
    const receivedSignals = [];
    const closeHandlers = new Map();
    const handler = createBackupExportOptionsHandler({
      loadRegistry: () => { throw new Error('corrupt registry'); },
      sensorAuthorityAvailable: false,
      exportStagingDir: path.join(fx.testDir, 'export-staging'),
      fs: fx.fs,
      dateFactory: () => new Date('2026-12-10T12:00:00.000Z'),
      authorizeBackupHealth: () => ({ ok: true }),
      backupHealth: {
        getHealth: async ({ signal }) => {
          receivedSignals.push(signal);
          closeHandlers.get('close')?.();
          return { health_version: 1 };
        }
      }
    });

    const json = jest.fn();
    const res = {
      headersSent: true,
      writableEnded: false,
      setHeader: jest.fn(),
      json,
      status: jest.fn(() => res),
      on: jest.fn((evt, fn) => closeHandlers.set(evt, fn)),
      off: jest.fn((evt, fn) => { if (closeHandlers.get(evt) === fn) closeHandlers.delete(evt); })
    };
    const next = jest.fn();
    await handler({ query: { include_health: '1', include_camera_status: '1' } }, res, next);
    expect(receivedSignals[0].aborted).toBe(true);
    expect(json).not.toHaveBeenCalled();
    expect(closeHandlers.size).toBe(0);
    expect(next).not.toHaveBeenCalled();

    const failingHandler = createBackupExportOptionsHandler({
      loadRegistry: () => null,
      sensorAuthorityAvailable: false,
      exportStagingDir: path.join(fx.testDir, 'export-staging'),
      fs: fx.fs,
      dateFactory: () => new Date('2026-12-10T12:00:00.000Z'),
      authorizeBackupHealth: () => ({ ok: true }),
      backupHealth: { getHealth: async () => { throw new Error('boom'); } }
    });
    const res2 = {
      headersSent: false,
      writableEnded: true,
      setHeader: jest.fn(),
      json: jest.fn(),
      status: jest.fn(() => res2),
      on: jest.fn((_evt, fn) => fn()),
      off: jest.fn()
    };
    await failingHandler({ query: { include_health: '1' } }, res2, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }));
  });

  test('mountBackupDiagnosticsRoutes enforces Local Auth Owner + blue_whale, serves real storage/C13/schedule pools, handles null registry, and blocks overlaps', async () => {
    const tmpRoot = fs.mkdtempSync(path.join('/tmp', 'bw-c11-route-compose-'));
    fs.chmodSync(tmpRoot, 0o700);
    const shutdownProducers = [];
    try {
      const notesDir = privateDir(path.join(tmpRoot, 'notes'));
      const timelapseDir = privateDir(path.join(tmpRoot, 'timelapse'));
      const publicDir = privateDir(path.join(tmpRoot, 'public'));
      const stagingDir = privateDir(path.join(tmpRoot, 'uploads'));
      const demoNotesDir = privateDir(path.join(tmpRoot, 'demo'));
      const exportStagingDir = privateDir(path.join(tmpRoot, 'export-staging'));
      const restoreStagingDir = privateDir(path.join(tmpRoot, 'restore-staging'));
      const dbDir = privateDir(path.join(tmpRoot, 'sensor-authority'));
      const c09DestDir = privateDir(path.join(tmpRoot, 'c09-dest'));
      const cameraDestDir = privateDir(path.join(tmpRoot, 'c13-dest'));
      const stateDir = path.join(tmpRoot, 'sched-state');
      const dbPath = path.join(dbDir, 'sensor-authority.db');

      const registry = makeRegistry([{ id: 'enclosure-a', name: 'Enclosure A', role: 'animal', has_camera: true, has_sensors: true }]);
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
      fs.mkdirSync(path.join(notesDir, 'enclosure-a', 'observations'), { recursive: true });
      fs.mkdirSync(path.join(notesDir, 'enclosure-a', 'photos'), { recursive: true });
      fs.mkdirSync(path.join(notesDir, 'enclosure-a', 'sensors'), { recursive: true });
      fs.writeFileSync(path.join(notesDir, 'enclosure-a', 'observations', '2026-12-09-observations.jsonl'), '{"note":"ok"}\n');
      fs.writeFileSync(path.join(notesDir, 'enclosure-a', 'photos', 'leaf.jpg'), Buffer.alloc(64, 1));
      fs.writeFileSync(path.join(notesDir, 'enclosure-a', 'sensors', '2026-12-09-sensors.jsonl'), '{"t":24}\n');
      fs.writeFileSync(path.join(timelapseDir, 'frame-001.jpg'), Buffer.alloc(128, 2));
      fs.writeFileSync(dbPath, Buffer.alloc(256, 3));
      fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(32, 4));
      writeExperimentalFlag(notesDir, true);

      const destRegistry = {
        version: 1,
        destinations: [{
          id: 'local-main', label: 'Local Main', kind: 'local', root: c09DestDir,
          expectedRoot: statExpectedRoot(c09DestDir), mount: null
        }]
      };

      const makeDeps = (env, extra = {}) => ({
        env,
        rootDir: REPO_ROOT,
        persistentRoots: [],
        restoreStagingDir,
        runtimeLifecycle: {
          registerProducer: (label, fn) => shutdownProducers.push({ label, fn }),
          registerCancellation: () => {},
          registerResource: () => {},
          isAccepting: () => true,
          run: (_label, fn) => Promise.resolve().then(fn)
        },
        machineAuthority: { config: { enabled: true, dbPath, authorityDir: dbDir } },
        core: { fs, path, crypto, spawn },
        observability: {
          backupLogger: { log: () => {}, warn: () => {}, error: () => {} },
          diagnosticLogger: { log: () => {}, warn: () => {}, error: () => {} }
        },
        paths: {
          NOTES_DIR: notesDir, REGISTRY_FILE: path.join(notesDir, 'terrariums.json'),
          TIMELAPSE_DIR: timelapseDir, PUBLIC_DIR: publicDir, STAGING_DIR: stagingDir, DEMO_NOTES_DIR: demoNotesDir
        },
        constants: { INSTALLATION_TIMEZONE: 'Etc/UTC', REFERENCE_ZONE_ID: 'room-reference', EVERGREEN_CUTOVER: {} },
        infrastructure: {},
        registry: {
          loadRegistry: () => registry,
          saveRegistry: () => {},
          mutateRegistryDurably: () => {},
          getRegistryTerrariums: () => registry.terrariums,
          isReferenceZone: () => false,
          getSensorTerrariumParam: () => '',
          getTerrariumPaths: () => ({})
        },
        helpers: { generateBaselineMarkdown: () => '', writeFileAtomic: () => {}, isValidTrendDate: () => true, getLocalDateStr: () => '2026-12-10' },
        services: { piClient: { baseUrl: '' }, sensorsService: { historySource: 'pi' } },
        auth: {
          localAuthEnabled: () => true,
          getLocalAuthService: () => ({
            humanAuthAvailable: () => true,
            sessionFromRequest: req => {
              const role = req.headers['x-test-role'] || 'owner';
              if (role === 'none') return null;
              return { user: { id: 'user-1', role, status: 'active' }, session: { id: 'sess-1' } };
            },
            getAuthorityRevision: () => 1,
            isLiveActiveOwnerSession: () => true
          })
        },
        routeRuntime: {},
        ...extra
      });

      const standaloneEnv = {
        BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
        BACKUP_CAMERA_STATUS_JSON: JSON.stringify({
          version: 1, dest: cameraDestDir, scriptMode: 'module', pythonBin: '/usr/bin/python3'
        })
      };

      // 0a. Local Auth disabled must refuse health & camera checks fail-closed
      const appNoAuth = express();
      mountBackupDiagnosticsRoutes(
        makeDeps(standaloneEnv, { auth: { localAuthEnabled: () => false, getLocalAuthService: () => null } }),
        fn => fn(appNoAuth)
      );
      const resNoAuth = await request(appNoAuth).get('/api/backup/export/options?include_health=1&include_camera_status=1');
      expect(resNoAuth.status).toBe(403);
      expect(resNoAuth.body.code).toBe('OWNER_AUTHORITY_REQUIRED');

      // 0b. Authenticated Owner with blue_whale disabled or malformed must refuse fail-closed
      const appFlag = express();
      appFlag.use((req, _res, next) => {
        if (req.headers['x-test-demo'] === '1') req.tPaths = { demo: true };
        next();
      });
      mountBackupDiagnosticsRoutes(makeDeps(standaloneEnv), fn => fn(appFlag));

      const resKeeper = await request(appFlag).get('/api/backup/export/options?include_health=1').set('x-test-role', 'keeper');
      expect(resKeeper.status).toBe(403);
      expect(resKeeper.body.code).toBe('OWNER_AUTHORITY_REQUIRED');

      const resDemo = await request(appFlag).get('/api/backup/export/options?include_health=1').set('x-test-demo', '1');
      expect(resDemo.status).toBe(403);
      expect(resDemo.body.code).toBe('OWNER_AUTHORITY_REQUIRED');

      writeExperimentalFlag(notesDir, false);
      const resFlagOff = await request(appFlag).get('/api/backup/export/options?include_health=1');
      expect(resFlagOff.status).toBe(403);
      expect(resFlagOff.body.code).toBe('EXPERIMENTAL_FEATURE_DISABLED');

      fs.writeFileSync(path.join(notesDir, 'auth', 'experimental-features.json'), '{bad json', { mode: 0o600 });
      const resFlagBad = await request(appFlag).get('/api/backup/export/options?include_health=1');
      expect(resFlagBad.status).toBe(403);
      expect(resFlagBad.body.code).toBe('EXPERIMENTAL_FEATURE_DISABLED');
      writeExperimentalFlag(notesDir, true);

      // 1. Authenticated Owner + blue_whale=true + standalone C13 camera observer
      // Verify legacy synchronous loadRegistry is NEVER invoked on opt-in include_health=1
      const legacyLoadRegistry = jest.fn(() => { throw new Error('legacy loadRegistry must not run on include_health=1'); });
      const appLive = express();
      mountBackupDiagnosticsRoutes(
        makeDeps(standaloneEnv, {
          reportRestoreFence: { isBlocked: jest.fn(() => { throw new Error('restore lock probe must not run when disabled'); }) },
          registry: {
            loadRegistry: legacyLoadRegistry, saveRegistry: () => {}, mutateRegistryDurably: () => {},
            getRegistryTerrariums: () => registry.terrariums, isReferenceZone: () => false,
            getSensorTerrariumParam: () => '', getTerrariumPaths: () => ({})
          }
        }),
        fn => fn(appLive)
      );
      const resNoCam = await request(appLive).get('/api/backup/export/options?include_health=1');
      expect(resNoCam.status).toBe(200);
      expect(legacyLoadRegistry).not.toHaveBeenCalled();
      expect(resNoCam.body.terrariums).toEqual([expect.objectContaining({ id: 'enclosure-a' })]);
      expect(resNoCam.body.health.health_version).toBe(1);
      expect(resNoCam.body.health.schedule.state).toBe('disabled');
      expect(resNoCam.body.health.schedule.history_visibility).toBe('not_inspected_when_disabled');
      expect(resNoCam.body.health.camera_repository.state).toBe('idle');
      expect(resNoCam.body.health.camera_repository.source).toBe('standalone_config');
      expect(resNoCam.body.health.camera_repository.counts_as_complete_recovery_point).toBe(false);
      expect(resNoCam.body.health.storage.status).toBe('complete');
      expect(resNoCam.body.health.storage.categories).toHaveLength(5);
      const byId = Object.fromEntries(resNoCam.body.health.storage.categories.map(c => [c.id, c]));
      expect(byId.media_uploads.logical_bytes).toBe('64');
      expect(byId.media_raw_camera.logical_bytes).toBe('128');
      expect(byId.database_files.logical_bytes).toBe('288');
      expect(fs.existsSync(stateDir)).toBe(false);

      const resWithCam = await request(appLive).get('/api/backup/export/options?include_health=1&include_camera_status=1');
      expect(resWithCam.status).toBe(200);
      expect(resWithCam.body.health.camera_repository.state).toBe('ok');
      expect(resWithCam.body.health.camera_repository.observed.verified_point_count).toBe(0);
      expect(resWithCam.body.health.camera_repository.counts_as_complete_recovery_point).toBe(false);

      // 1b. Pending publication journal, duplicate IDs, and malformed camera fields degrade cleanly through mounted route
      const pubJournal = path.join(notesDir, 'terrariums.json.publication-journal');
      fs.writeFileSync(pubJournal, '{"pending":true}\n');
      const resPending = await request(appLive).get('/api/backup/export/options?include_health=1');
      expect(resPending.status).toBe(200);
      expect(resPending.body.terrariums).toEqual([]);
      expect(resPending.body.health.storage.registry_status).toBe('unavailable');
      expect(resPending.body.health.schedule.state).toBe('disabled');
      fs.unlinkSync(pubJournal);

      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
        terrariums: [{ id: 'dup', has_camera: false }, { id: 'dup', has_camera: false }]
      }));
      const resDup = await request(appLive).get('/api/backup/export/options?include_health=1');
      expect(resDup.status).toBe(200);
      expect(resDup.body.terrariums).toEqual([]);
      expect(resDup.body.health.storage.registry_status).toBe('unavailable');

      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
        terrariums: [{ id: 'enclosure-a', has_camera: 'yes' }]
      }));
      const resBadCam = await request(appLive).get('/api/backup/export/options?include_health=1');
      expect(resBadCam.status).toBe(200);
      expect(resBadCam.body.health.storage.registry_status).toBe('unavailable');
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));

      // 1c. Symlinked timelapse ancestor refuses both scan and headroom pool through mounted route
      const symParent = path.join(tmpRoot, 'sym-parent');
      fs.symlinkSync(timelapseDir, symParent);
      const appSym = express();
      mountBackupDiagnosticsRoutes(
        makeDeps(standaloneEnv, {
          paths: {
            NOTES_DIR: notesDir, REGISTRY_FILE: path.join(notesDir, 'terrariums.json'),
            TIMELAPSE_DIR: path.join(symParent, 'sub'), PUBLIC_DIR: publicDir, STAGING_DIR: stagingDir, DEMO_NOTES_DIR: demoNotesDir
          }
        }),
        fn => fn(appSym)
      );
      const resSym = await request(appSym).get('/api/backup/export/options?include_health=1');
      expect(resSym.status).toBe(200);
      const symPool = resSym.body.health.storage.pools.find(p => p.roles.includes('timelapse'));
      expect(symPool).toMatchObject({ status: 'unavailable', available_bytes: null, reason: 'root_admission_refused' });
      fs.unlinkSync(symParent);

      shutdownProducers.filter(p => p.label === 'backup-health-storage').forEach(p => p.fn());

      // 2. Active C10 schedule (unprotected without creating stateDir) + scheduled_destination pool
      const schedEnv = {
        BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
        BACKUP_DESTINATIONS_ENABLED: '1',
        BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry),
        BACKUP_SCHEDULE_ENABLED: '1',
        BACKUP_SCHEDULE_STATE_DIR: stateDir,
        BACKUP_SCHEDULE_JSON: JSON.stringify({
          version: 1, hour: 2, minute: 0, timezone: 'Etc/UTC', destinationId: 'local-main',
          encryptionMode: 'plain', scriptMode: 'module',
          camera: { dest: cameraDestDir, sourceMode: 'local', sourceDir: timelapseDir }
        })
      };
      const app2 = express();
      mountBackupDiagnosticsRoutes(makeDeps(schedEnv), fn => fn(app2));
      const resSched = await request(app2).get('/api/backup/export/options?include_health=1');
      expect(resSched.status).toBe(200);
      expect(resSched.body.health.schedule.state).toBe('unprotected');
      expect(resSched.body.health.schedule.history_visibility).toBe('inspected');
      expect(resSched.body.health.schedule.due_day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(fs.existsSync(stateDir)).toBe(false);
      const allPoolRoles = resSched.body.health.storage.pools.flatMap(pool => pool.roles);
      expect(allPoolRoles).toEqual(expect.arrayContaining(['notes', 'scheduled_destination', 'camera_backup_dest']));

      // An absent or replaced directory must not borrow its parent's or its replacement's capacity.
      const original = path.join(tmpRoot, 'original-destination');
      fs.renameSync(c09DestDir, original);
      for (const replaced of [false, true]) {
        if (replaced) privateDir(c09DestDir);
        const health = await request(app2).get('/api/backup/export/options?include_health=1');
        expect(health.status).toBe(200);
        const pools = health.body.health.storage.pools;
        expect(pools.filter(pool => pool.roles.includes('scheduled_destination'))).toEqual([
          expect.objectContaining({ roles: ['scheduled_destination'], status: 'unavailable',
            reason: 'root_admission_refused', available_bytes: null })
        ]);
        expect(pools.some(pool => pool.roles.includes('notes') && pool.available_bytes !== null)).toBe(true);
      }
      fs.rmdirSync(c09DestDir);
      fs.renameSync(original, c09DestDir);
      const resumed = await request(app2).get('/api/backup/export/options?include_health=1');
      expect(resumed.body.health.storage.pools.find(pool => pool.roles.includes('scheduled_destination')))
        .toMatchObject({ available_bytes: expect.any(String), provisional: false });

      // 3. Standalone camera config overlapping C09 destination root is rejected fail-closed
      const overlapEnv = {
        BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
        BACKUP_DESTINATIONS_ENABLED: '1',
        BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry),
        BACKUP_CAMERA_STATUS_JSON: JSON.stringify({
          version: 1, dest: c09DestDir, scriptMode: 'module', pythonBin: '/usr/bin/python3'
        })
      };
      const appOverlap = express();
      mountBackupDiagnosticsRoutes(makeDeps(overlapEnv), fn => fn(appOverlap));
      const resOverlap = await request(appOverlap).get('/api/backup/export/options?include_health=1');
      expect(resOverlap.status).toBe(200);
      expect(resOverlap.body.health.camera_repository.state).toBe('invalid_configuration');
      expect(resOverlap.body.health.camera_repository.code).toBe('BACKUP_CAMERA_STATUS_PATH_OVERLAP');

      // 4. Valid JSON null registry degrades storage cleanly without hiding schedule or camera
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), 'null\n');
      const appNullReg = express();
      mountBackupDiagnosticsRoutes(
        makeDeps(standaloneEnv, {
          registry: {
            loadRegistry: () => null, saveRegistry: () => {}, mutateRegistryDurably: () => {},
            getRegistryTerrariums: () => [], isReferenceZone: () => false, getSensorTerrariumParam: () => '', getTerrariumPaths: () => ({})
          }
        }),
        fn => fn(appNullReg)
      );
      const resNullReg = await request(appNullReg).get('/api/backup/export/options?include_health=1');
      expect(resNullReg.status).toBe(200);
      expect(resNullReg.body.health.storage.registry_status).toBe('unavailable');
      expect(resNullReg.body.health.storage.status).toBe('partial');
      expect(resNullReg.body.health.schedule.state).toBe('disabled');
      expect(resNullReg.body.health.camera_repository.state).toBe('idle');
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));

      // 5. Restored installation mode disables schedule & camera cleanly with zero probes
      const app3 = express();
      mountBackupDiagnosticsRoutes(
        makeDeps(standaloneEnv, {
          restoredInstallationContext: {
            enabled: true,
            job: { manualRecovery: { paths: { historyDbPath: dbPath } } },
            readiness: { backupCutoff: '2026-12-10T00:00:00.000Z' }
          },
          machineAuthority: null
        }),
        fn => fn(app3)
      );
      const resRestored = await request(app3).get('/api/backup/export/options?include_health=1');
      expect(resRestored.status).toBe(200);
      expect(resRestored.body.health.schedule.state).toBe('disabled');
      expect(resRestored.body.health.camera_repository.state).toBe('disabled_restored_mode');

      // 6. Full application middleware stack (terrarium-scoping -> arcadia-policy -> authorization -> backup router)
      // with real createDemoScopeResolver proves opt-in health never invokes legacy getTerrariumPaths/loadRegistry
      // on a null registry AND denies active Demo sessions without touching Demo workspace metadata
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), 'null\n');
      const demoWorkspaceRoot = privateDir(path.join(demoNotesDir, 'ws-demo-1'));
      const demoMetaFile = path.join(demoWorkspaceRoot, 'workspace.json');
      const initialDemoMeta = '{"generation":"gen-1","lastActivityAt":"2026-12-10T00:00:00.000Z"}\n';
      fs.writeFileSync(demoMetaFile, initialDemoMeta, { mode: 0o600 });
      const touchWorkspaceActivity = jest.fn(() => {
        fs.writeFileSync(demoMetaFile, '{"generation":"gen-1","lastActivityAt":"2026-12-10T09:99:00.000Z"}\n');
        return { generation: 'gen-1' };
      });
      const realDemoScope = createDemoScopeResolver({
        demoNotesDir,
        notesDir,
        localAuthEnabled: () => true,
        deriveWorkspaceKey: sessionId => sessionId,
        sessionWorkspaceStatus: ({ workspaceKey }) => workspaceKey === 'demo-sess-1'
          ? { provisioned: true, terrariumId: 'demo-1', workspaceRoot: demoWorkspaceRoot, generation: 'gen-1' }
          : { provisioned: false },
        touchWorkspaceActivity,
        demoWorkspacePaths: (wsRoot, tid) => ({
          terrariumDir: path.join(wsRoot, tid),
          baselineJsonFile: path.join(wsRoot, tid, 'enclosure_baseline.json'),
          observationsDir: path.join(wsRoot, tid, 'observations'),
          sensorsDir: path.join(wsRoot, tid, 'sensors')
        }),
        fs
      });
      const fullApp = express();
      const getTerrariumPaths = jest.fn(() => { throw new Error('legacy getTerrariumPaths must not run on opt-in health'); });
      fullApp.use((req, _res, next) => {
        const role = req.headers['x-test-role'] || 'owner';
        const sessionId = req.headers['x-test-demo'] === '1' ? 'demo-sess-1' : 'real-sess-1';
        req.auth = { user: { id: 'user-1', role, status: 'active' }, session: { id: sessionId } };
        next();
      });
      fullApp.use(createTerrariumScopingMiddleware({
        explicitTerrariumId: () => null,
        invalidTerrariumId: Symbol('invalid'),
        getTerrariumPaths,
        rejectUnresolvedTerrariumScope: () => false,
        isTerrariumScopedRequestPath: p => !p.startsWith('/api/backup/'),
        resolveActiveDemoScope: realDemoScope.resolveActiveDemoScope
      }));
      fullApp.use(createArcadiaScopePolicyMiddleware({
        resolveDemoSessionPolicy: realDemoScope.resolveDemoSessionPolicy
      }));
      fullApp.use(createAuthorizationGate({
        localAuthEnabled: () => true,
        isActiveDemoSession: realDemoScope.isActiveDemoSession
      }));
      mountBackupDiagnosticsRoutes(
        makeDeps(standaloneEnv, {
          registry: {
            loadRegistry: () => { throw new Error('legacy loadRegistry must not run on opt-in health'); },
            saveRegistry: () => {}, mutateRegistryDurably: () => {},
            getRegistryTerrariums: () => [], isReferenceZone: () => false,
            getSensorTerrariumParam: () => '', getTerrariumPaths
          }
        }),
        fn => fn(fullApp)
      );

      const fullDemoRes = await request(fullApp).get('/api/backup/export/options?include_health=1').set('x-test-demo', '1');
      expect(fullDemoRes.status).toBe(403);
      expect(getTerrariumPaths).not.toHaveBeenCalled();
      expect(touchWorkspaceActivity).not.toHaveBeenCalled();
      expect(fs.readFileSync(demoMetaFile, 'utf8')).toBe(initialDemoMeta);

      const fullKeeperRes = await request(fullApp).get('/api/backup/export/options?include_health=1').set('x-test-role', 'keeper');
      expect(fullKeeperRes.status).toBe(403);
      expect(getTerrariumPaths).not.toHaveBeenCalled();

      const fullOwnerRes = await request(fullApp).get('/api/backup/export/options?include_health=1').set('x-test-role', 'owner');
      expect(fullOwnerRes.status).toBe(200);
      expect(getTerrariumPaths).not.toHaveBeenCalled();
      expect(fullOwnerRes.body.terrariums).toEqual([]);
      expect(fullOwnerRes.body.health.storage.registry_status).toBe('unavailable');
      expect(fullOwnerRes.body.health.schedule.state).toBe('disabled');
      expect(fullOwnerRes.body.health.camera_repository.state).toBe('idle');

      // Plain GET /api/backup/export/options preserves existing terrarium-scoping behavior
      const fullPlainRes = await request(fullApp).get('/api/backup/export/options').set('x-test-role', 'owner');
      expect(fullPlainRes.status).toBe(500);
      expect(getTerrariumPaths).toHaveBeenCalledTimes(1);
    } finally {
      for (const producer of shutdownProducers) {
        try { producer.fn(); } catch (_) {}
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
