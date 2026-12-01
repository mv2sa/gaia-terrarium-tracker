'use strict';

// Real server-composition coverage for the BW-07 PR6a sensor-authority recovery capability.
//
// This suite exercises the ACTUAL `createBackupRouter` composition (not helpers in isolation):
// flag OFF keeps the baseline byte-for-byte unchanged (options omit sensor_authority, apply
// refuses), and flag ON + a trusted recovery port exposes the category, exports a real G2 archive,
// and drives upload-once preview -> SHA-confirmed apply into a dormant DLA plus notes. A synthetic
// temporary V10 authority snapshot is used; no production data is touched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');

const { createPositiveClosureFixture } = require('./helpers/dla-closure-fixture');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { createSensorLogicalAuthorityExportMaintenance } = require('../lib/sensor-logical-authority-export-maintenance');
const { createSensorRecoveryConfig, resolveSensorRecoveryConfig } = require('../lib/server-wiring/sensor-recovery-config');
const { createBackupRouter } = require('../routes/backup');
const { getBackupExportOptions } = require('../routes/backup/export-options');
const { restoreJobPaths } = require('../lib/restore-jobs');
const { createRegistryService } = require('../lib/services/registry');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');

describe('backup sensor authority composition', () => {
  let tmpDirs = [];
  let fixture;
  let authority;
  let routers = [];

  function makeTmpDir(prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tmpDirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    fixture = createPositiveClosureFixture();

    const root = makeTmpDir('bw07-composition-root-');
    const authorityDir = path.join(root, 'authority');
    fs.mkdirSync(authorityDir, { mode: 0o700 });
    const dbPath = path.join(authorityDir, 'source.sqlite');
    await fixture.v10Db.backup(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const notesDir = makeTmpDir('bw07-composition-notes-');
    const terraDir = path.join(notesDir, 'terra');
    fs.mkdirSync(terraDir, { mode: 0o700 });
    fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.json'), JSON.stringify({
      version: 1, name: 'Terra', role: 'animal', has_camera: false, has_sensors: true, bioactive: false
    }), 'utf8');
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }]
    }), 'utf8');

    const authDir = makeTmpDir('bw07-composition-auth-');
    const mediaDir = makeTmpDir('bw07-composition-media-');
    const config = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath };
    const service = createSensorAuthorityService({
      config,
      openStore: () => new Database(dbPath),
      hashPayload: hashSensorPayload,
      readCredentialSecret: () => Buffer.alloc(32),
      randomBytes: size => Buffer.alloc(size, 1),
      validateTerrarium: () => true,
      now: () => 1000
    });
    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config, service, Database, fs, notesDir, authDir, mediaDir
    });

    authority = {
      root, authorityDir, dbPath, notesDir, authDir, mediaDir, config, service,
      snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport
    };
  });

  afterAll(async () => {
    try {
      for (const router of routers) {
        router.cleanupBackupExportJobs(Infinity);
        router.cleanupRestoreJobs(Infinity);
      }
    } finally {
      try {
        if (authority?.service) await authority.service.close();
      } finally {
        try {
          if (fixture) {
            try { fixture.v10Db.close(); } catch (_) {}
            try { fixture.dlaDb.close(); } catch (_) {}
          }
        } finally {
          for (const dir of tmpDirs) {
            fs.rmSync(dir, { recursive: true, force: true });
            expect(fs.existsSync(dir)).toBe(false);
          }
          tmpDirs = [];
          routers = [];
        }
      }
    }
  });

  function makeRecoveryRoot() {
    const base = makeTmpDir('bw07-composition-recovery-');
    const recoveryRoot = path.join(base, 'recovery');
    fs.mkdirSync(recoveryRoot, { mode: 0o700 });
    return recoveryRoot;
  }

  function instrumentSnapshotProvider(provider, reportPhase) {
    return function (...args) {
      const startedAt = process.hrtime.bigint();
      reportPhase('source_snapshot_begin', 'success', startedAt);
      let result;
      try {
        result = provider.apply(this, args);
      } catch (error) {
        reportPhase('source_snapshot_end', 'failure', startedAt);
        throw error;
      }
      return Promise.resolve(result).then(snapshot => {
        reportPhase('source_snapshot_end', 'success', startedAt);
        return snapshot;
      }, error => {
        reportPhase('source_snapshot_end', 'failure', startedAt);
        throw error;
      });
    };
  }

  // Builds a real config from a real machine-authority-like provider, then mounts the actual
  // createBackupRouter. `database` is only provided for the flag-ON trusted-port case.
  function compose({ archiveEnabled, recoveryRoot = null, Database: Db = null, provider = true, notesDir = authority.notesDir, env: envOverrides = {}, snapshotPhaseLogger = null }) {
    const recoveryEnv = archiveEnabled ? { SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1' } : {};
    if (recoveryRoot) recoveryEnv.SENSOR_RECOVERY_ROOT = recoveryRoot;
    const stagingParent = makeTmpDir('bw07-composition-staging-');
    const runtimeEnv = {
      ...envOverrides,
      BACKUP_EXPORT_STAGING_DIR: Object.hasOwn(envOverrides, 'BACKUP_EXPORT_STAGING_DIR')
        ? envOverrides.BACKUP_EXPORT_STAGING_DIR
        : path.join(stagingParent, 'backup-export-staging'),
      BACKUP_RESTORE_STAGING_DIR: Object.hasOwn(envOverrides, 'BACKUP_RESTORE_STAGING_DIR')
        ? envOverrides.BACKUP_RESTORE_STAGING_DIR
        : path.join(stagingParent, 'backup-restore-staging')
    };
    fs.mkdirSync(runtimeEnv.BACKUP_EXPORT_STAGING_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(runtimeEnv.BACKUP_EXPORT_STAGING_DIR, 0o700);
    fs.mkdirSync(runtimeEnv.BACKUP_RESTORE_STAGING_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(runtimeEnv.BACKUP_RESTORE_STAGING_DIR, 0o700);
    const config = createSensorRecoveryConfig({
      env: recoveryEnv,
      runtimeConstants: { NOTES_DIR: notesDir },
      machineAuthority: {
        service: authority.service,
        runtimeSchema: 'v10',
        ...(provider ? {
          snapshotLogicalAuthorityForExport: snapshotPhaseLogger
            ? instrumentSnapshotProvider(authority.snapshotLogicalAuthorityForExport, snapshotPhaseLogger)
            : authority.snapshotLogicalAuthorityForExport
        } : {}),
        config: { enabled: true, authorityDir: authority.authorityDir, dbPath: authority.dbPath }
      },
      Database: Db,
      notesDir,
      authDir: authority.authDir,
      mediaDir: authority.mediaDir
    });
    const recoveryPort = config.recoveryPort;

    let seq = 0;
    const deps = {
      fs,
      path,
      crypto: {
        randomUUID: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`
      },
      notesDir,
      registryFile: path.join(notesDir, 'terrariums.json'),
      parseRestoreArchiveUpload: (req, res, next) => next(),
      createBackupArchive: undefined,
      parseSelectionRequest: require('../lib/backup-v2-selection').parseSelectionRequest,
      decodeBackupBase64: require('../lib/restore-preview').decodeBackupBase64,
      readBackupManifest: require('../lib/restore-preview').readBackupManifest,
      readZipEntryBuffer: require('../lib/archive-helper').readZipEntryBuffer,
      assertNoSymlinkPathComponents: require('../lib/archive-helper').assertNoSymlinkPathComponents,
      assertNotAuthProtectedPath: require('../lib/auth-data-protection').assertNotAuthProtectedPath,
      buildRestorePreview: require('../lib/restore-preview').buildRestorePreview,
      fileTargetPath: require('../lib/restore-preview').fileTargetPath,
      RestorePreviewError: require('../lib/restore-preview').RestorePreviewError,
      correctLegacyJsonPaths: require('../lib/legacy-path-correction').correctLegacyJsonPaths,
      loadRegistry: () => JSON.parse(fs.readFileSync(path.join(notesDir, 'terrariums.json'), 'utf8')),
      saveRegistry: registry => fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2)),
      getRegistryTerrariums: registry => (registry.terrariums || []),
      cameraConfigurationValidation: () => null,
      writeFileAtomic: (filePath, content) => { const tmp = `${filePath}.tmp`; fs.writeFileSync(tmp, content); fs.renameSync(tmp, filePath); },
      isValidTrendDate: () => true,
      getLocalDateStr: () => '2026-10-01',
      backupExportJobs: new Map(),
      backupExportState: { activeJobId: null },
      env: runtimeEnv,
      logger: { error: jest.fn(), log: jest.fn() },
      setImmediateFn: fn => fn(),
      setIntervalFn: jest.fn(() => ({ unref: jest.fn() })),
      nowFn: jest.fn(() => 1000),
      dateFactory: () => new Date('2026-10-01T00:00:00.000Z'),
      sensorRecoveryConfig: { ...config, recoveryPort }
    };
    const registryService = createRegistryService({
      fs, path, notesDir, registryFile: deps.registryFile,
      publicDir: makeTmpDir('bw07-composition-public-'),
      writeFileAtomic: deps.writeFileAtomic, logger: deps.logger
    });
    const registryRecovery = createRegistryRestoreRecovery({
      stagingDir: path.resolve(runtimeEnv.BACKUP_RESTORE_STAGING_DIR), notesDir: path.resolve(notesDir),
      fsImpl: fs, readRegistryPublicationState: registryService.readRegistryPublicationState,
      readRegistrySnapshot: registryService.readRestoreRegistrySnapshot
    });
    registryService.setRestoreRegistryMutationFence(() => {
      if (registryRecovery.probe()) {
        throw Object.assign(new Error('Registry restore recovery is active.'), { code: 'REGISTRY_PUBLICATION_PENDING' });
      }
    });
    Object.assign(deps, {
      registryRestoreRecovery: registryRecovery,
      mutateRestoreRegistryDurably: registryService.mutateRestoreRegistryDurably,
      resumeRestoreRegistryPublication: registryService.resumeRestoreRegistryPublication,
      verifyCompletedRestoreRegistryPublication: registryService.verifyCompletedRestoreRegistryPublication,
      lifecycleRestoreHooks: {
        withOrderedRestoreApplyLocks: async (_options, callback, prepare) => {
          await prepare();
          return callback({ baselineLocksHeld: new Set(), assertBaselineLocksOwned: () => {} });
        },
        prepareRestore: async ({ restoredEpochs, preparedPlan }) => {
          expect(Object.keys(restoredEpochs)).toEqual([]);
          expect(Object.keys(preparedPlan.entries).filter(file => /\/enclosure_baseline\.json$/.test(file))).toEqual([]);
          return { prepared: true, repairIntents: [] };
        },
        inspectRegistryRestoreRepairIntents: ({ terrariumIds }) => {
          expect(terrariumIds.every(id => id === 'terra')).toBe(true);
          return [];
        }
      }
    });
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    const router = createBackupRouter(deps);
    app.use(router);
    routers.push(router);
    return { client: request(app), router, deps, config, registryRecovery };
  }

  // A fresh destination notes dir with an empty registry, so an additive restore creates `terra`
  // rather than hitting a replace-conflict. Real writes still land here.
  function makeEmptyNotesDir() {
    const dir = makeTmpDir('bw07-composition-restore-notes-');
    fs.writeFileSync(path.join(dir, 'terrariums.json'), JSON.stringify({ terrariums: [] }), 'utf8');
    return dir;
  }

  function findDlaDb(root) {
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
      for (const entry of entries) {
        const candidate = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(candidate);
        else if (entry.name === 'dla.sqlite') return candidate;
      }
    }
    return null;
  }

  // Export jobs run through an async queue; yield the event loop until the job reaches a terminal
  // phase. Bounded so a real failure surfaces instead of hanging.
  async function waitForExport(client, jobId, { attempts = 200 } = {}) {
    for (let i = 0; i < attempts; i += 1) {
      const res = await client.get(`/api/backup/export/jobs/${jobId}`);
      if (res.body?.status === 'ready' || res.body?.status === 'failed') return res.body;
      await new Promise(resolve => setImmediate(resolve));
    }
    throw new Error(`Export job ${jobId} did not reach a terminal phase.`);
  }

  async function exportArchive(client, router, selection) {
    const exportRes = await client.post('/api/backup/export/jobs').send(selection);
    expect(exportRes.status).toBe(202);
    const jobId = exportRes.body.job_id;
    const jobState = await waitForExport(client, jobId);
    expect(jobState.status).toBe('ready');
    const job = router.backupExportJobs.get(jobId);
    return fs.readFileSync(job.path);
  }

  test('per-router staging roots isolate identical first job IDs and preserve explicit runtime env', async () => {
    const selection = { format_version: 2, categories: ['core'], terrariums: ['terra'] };
    const first = compose({ archiveEnabled: false, env: { TEST_RUNTIME_CONTROL: 'preserved' } });
    const firstExportDir = first.router.backupExportStagingDir;
    const firstRestoreDir = first.router.restoreStagingDir;
    const firstParent = path.dirname(firstExportDir);
    expect(path.dirname(firstRestoreDir)).toBe(firstParent);
    expect(fs.statSync(firstParent).mode & 0o777).toBe(0o700);
    expect(fs.statSync(firstExportDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(firstRestoreDir).mode & 0o777).toBe(0o700);
    expect(first.deps.env.TEST_RUNTIME_CONTROL).toBe('preserved');
    expect(first.deps.env.BACKUP_EXPORT_STAGING_DIR).toBe(firstExportDir);
    expect(first.deps.env.BACKUP_RESTORE_STAGING_DIR).toBe(firstRestoreDir);
    expect(firstExportDir).not.toBe(path.join(path.dirname(authority.notesDir), 'backup-export-staging'));
    expect(firstRestoreDir).not.toBe(path.join(path.dirname(authority.notesDir), 'backup-restore-staging'));

    const firstArchive = await exportArchive(first.client, first.router, selection);
    expect(firstArchive.length).toBeGreaterThan(0);
    const firstJobId = [...first.router.backupExportJobs.keys()][0];
    const firstJob = first.router.backupExportJobs.get(firstJobId);
    expect(firstJob).toBeDefined();
    expect(fs.existsSync(firstJob.path)).toBe(true);

    const second = compose({ archiveEnabled: false, env: { TEST_RUNTIME_CONTROL: 'also-preserved' } });
    expect(second.deps.env.TEST_RUNTIME_CONTROL).toBe('also-preserved');
    expect(second.router.backupExportStagingDir).not.toBe(firstExportDir);
    expect(second.router.restoreStagingDir).not.toBe(firstRestoreDir);
    const secondArchive = await exportArchive(second.client, second.router, selection);
    expect(secondArchive.length).toBeGreaterThan(0);
    const secondJobId = [...second.router.backupExportJobs.keys()][0];
    const secondJob = second.router.backupExportJobs.get(secondJobId);
    expect(secondJobId).toBe(firstJobId);
    expect(secondJob.path).not.toBe(firstJob.path);
    expect(fs.existsSync(firstJob.path)).toBe(true);
    expect(fs.existsSync(secondJob.path)).toBe(true);

    second.router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(secondJob.path)).toBe(false);
    expect(fs.existsSync(firstJob.path)).toBe(true);
    first.router.cleanupBackupExportJobs(Infinity);
    expect(fs.existsSync(firstJob.path)).toBe(false);
  });

  test('baseline: getBackupExportOptions omits sensor_authority when no availability is passed', () => {
    const options = getBackupExportOptions({ terrariums: [{ id: 'terra' }] });
    const authorityCategory = options.categories.find(c => c.id === 'sensor_authority');
    expect(authorityCategory).toMatchObject({ available: false, selected_by_default: false, reason: 'not-available-in-v2-pr-a' });
  });

  test('baseline: real router keeps flag OFF with an unavailable sensor_authority category', async () => {
    const { client } = compose({ archiveEnabled: false });
    const res = await client.get('/api/backup/export/options');
    expect(res.status).toBe(200);
    const authorityCategory = res.body.categories.find(c => c.id === 'sensor_authority');
    expect(authorityCategory.available).toBe(false);
    expect(authorityCategory.reason).toBe('not-available-in-v2-pr-a');
  });

  test('baseline: flag OFF rejects selecting sensor_authority before any work', async () => {
    const { client } = compose({ archiveEnabled: false });
    const res = await client.post('/api/backup/export/jobs').send({
      format_version: 2,
      categories: ['core', 'sensor_authority'],
      terrariums: ['terra']
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BACKUP_SELECTION_UNAVAILABLE_CATEGORY');
  });

  test('baseline: resolveSensorRecoveryConfig leaves the root unset and the capability off', () => {
    const base = resolveSensorRecoveryConfig({ env: {} });
    expect(base).toMatchObject({ archiveEnabled: false, recoveryRoot: null });
  });

  test('flag ON: options advertise sensor_authority as available', async () => {
    const recoveryRoot = makeRecoveryRoot();
    const { client, config } = compose({ archiveEnabled: true, recoveryRoot, Database });
    expect(config.recoveryPort).not.toBeNull();
    const res = await client.get('/api/backup/export/options');
    expect(res.status).toBe(200);
    const authorityCategory = res.body.categories.find(c => c.id === 'sensor_authority');
    expect(authorityCategory.available).toBe(true);
    expect(authorityCategory.selected_by_default).toBe(true);
    expect(authorityCategory.reason).toBeUndefined();
  });

  test('flag ON without a recovery root stays inert and keeps the category unavailable', async () => {
    const { client, config } = compose({ archiveEnabled: true, Database });
    expect(config.recoveryPort).toBeNull();
    const res = await client.get('/api/backup/export/options');
    const authorityCategory = res.body.categories.find(c => c.id === 'sensor_authority');
    expect(authorityCategory.available).toBe(false);
  });

  test('flag ON without a source provider stays inert and keeps the category unavailable', async () => {
    const recoveryRoot = makeRecoveryRoot();
    const { client, config } = compose({ archiveEnabled: true, recoveryRoot, Database, provider: false });
    expect(config.sourceOperational).toBe(false);
    // The port itself only requires root+Database+protected roots, so it is assembled; the
    // route-level availability gate additionally requires the real source provider.
    expect(config.recoveryPort).not.toBeNull();
    const res = await client.get('/api/backup/export/options');
    expect(res.body.categories.find(c => c.id === 'sensor_authority').available).toBe(false);
  });

  test('flag ON: full composition exports a real archive, previews, and applies a dormant DLA plus notes', async () => {
    const origin = process.hrtime.bigint();
    let previousPhaseAt = origin;
    const reportPhase = (phase, status, intervalStart = previousPhaseAt) => {
      const now = process.hrtime.bigint();
      const cumulativeMs = Number(now - origin) / 1e6;
      const deltaMs = Number(now - intervalStart) / 1e6;
      previousPhaseAt = now;
      console.log(`BW07_COMPOSITION_PHASE phase=${phase} status=${status} cumulativeMs=${cumulativeMs.toFixed(1)} deltaMs=${deltaMs.toFixed(1)}`);
    };
    const measurePhase = async (phase, operation) => {
      const startedAt = process.hrtime.bigint();
      reportPhase(`${phase}_begin`, 'success', startedAt);
      try {
        const result = await operation();
        reportPhase(phase, 'success', startedAt);
        return result;
      } catch (error) {
        reportPhase(phase, 'failure', startedAt);
        throw error;
      }
    };
    reportPhase('test_start', 'success', origin);

    const executeComposition = async () => {
      const recoveryRoot = makeRecoveryRoot();
      // This case exercises the legitimate no-lifecycle-intents DLA path with ordinary notes.
      // Keep the shared baseline-bearing source used by the other cases unchanged.
      const exportNotes = makeTmpDir('bw07-composition-dla-export-notes-');
      fs.copyFileSync(path.join(authority.notesDir, 'terrariums.json'), path.join(exportNotes, 'terrariums.json'));
      fs.mkdirSync(path.join(exportNotes, 'terra'), { mode: 0o700 });
      fs.writeFileSync(path.join(exportNotes, 'terra', 'config.json'), '{"synthetic":true}\n');
      const exportMount = await measurePhase('export_router_ready', () =>
        compose({ archiveEnabled: true, recoveryRoot, Database, notesDir: exportNotes, snapshotPhaseLogger: reportPhase }));

      // Export a real selective v2 archive through the queued export job path (source notes registry).
      const archiveBuffer = await measurePhase('export_ready', () => exportArchive(exportMount.client, exportMount.router, {
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      }));
      expect(archiveBuffer.length).toBeGreaterThan(0);
      const exportJob = exportMount.router.backupExportJobs.get([...exportMount.router.backupExportJobs.keys()].at(-1));
      expect(exportJob.archiveScope).toBe('selective');

      // Restore into a fresh destination notes dir so additive create (not replace) is exercised.
      const restoreNotes = makeEmptyNotesDir();
      const restoreMount = await measurePhase('restore_router_ready', () =>
        compose({ archiveEnabled: true, recoveryRoot, Database, notesDir: restoreNotes }));

      // Upload once, preview (dormant summary), then SHA-confirmed apply.
      const upload = await measurePhase('upload_end', async () => {
        const response = await restoreMount.client.post('/api/backup/restore/jobs').attach('archive', archiveBuffer, 'backup.zip');
        expect(response.status).toBe(201);
        return response;
      });
      await measurePhase('preview_end', async () => {
        const preview = await restoreMount.client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
        expect(preview.status).toBe(200);
        expect(preview.body.preview.sensor_authority).toMatchObject({ status: 'dormant' });
        expect(preview.body.preview.sensor_authority.historical_sensor_events_count).toBeGreaterThan(0);
        expect(preview.body.preview.files.some(file => /\/enclosure_baseline\.json$/.test(file.path))).toBe(false);
        expect(preview.body.preview.files.some(file => file.path === 'notes/terra/config.json')).toBe(true);
      });

      const verifyTerminal = jest.spyOn(restoreMount.registryRecovery, 'verifyTerminal');
      await measurePhase('apply_end', async () => {
        const apply = await restoreMount.client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({
          sha256: upload.body.sha256,
          mode: 'additive'
        });
        expect(apply.status).toBe(200);
        expect(apply.body.success).toBe(true);
        expect(apply.body.sensor_authority).toMatchObject({ status: 'dormant' });
        expect(findDlaDb(recoveryRoot)).toBeTruthy();
      });

      const registry = JSON.parse(fs.readFileSync(path.join(restoreNotes, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.some(t => t.id === 'terra')).toBe(true);
      expect(fs.readFileSync(path.join(restoreNotes, 'terra', 'config.json'), 'utf8')).toBe('{"synthetic":true}\n');
      const { recordPath } = restoreJobPaths(restoreMount.router.restoreStagingDir, upload.body.id);
      const job = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      const receipt = restoreMount.registryRecovery.readReceipt(upload.body.id);
      expect(receipt).toMatchObject({ jobId: upload.body.id, archiveSha256: upload.body.sha256, lockToken: job.registryRestoreAuth.lockToken });
      expect(verifyTerminal).toHaveReturnedWith(true);
      expect(verifyTerminal.mock.calls.some(([_job, lock]) => lock.jobId === upload.body.id && lock.token === receipt.lockToken)).toBe(true);
      expect(require('../lib/restore-jobs').readRestoreLock(require('../lib/restore-jobs').restoreLockPath(restoreMount.router.restoreStagingDir))).toBeNull();
      verifyTerminal.mockRestore();
    };

    return executeComposition().then(() => {
      reportPhase('test_end', 'success', origin);
    }, error => {
      reportPhase('test_end', 'failure', origin);
      throw error;
    });
  }, 30000);

  test('flag ON: apply without an immutable SHA confirmation is rejected before any DLA or notes write', async () => {
    const recoveryRoot = makeRecoveryRoot();
    const exportMount = compose({ archiveEnabled: true, recoveryRoot, Database });
    const archiveBuffer = await exportArchive(exportMount.client, exportMount.router, {
      format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
    });
    const restoreNotes = makeEmptyNotesDir();
    const restoreMount = compose({ archiveEnabled: true, recoveryRoot, Database, notesDir: restoreNotes });
    const upload = await restoreMount.client.post('/api/backup/restore/jobs').attach('archive', archiveBuffer, 'backup.zip');
    await restoreMount.client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

    const wrong = await restoreMount.client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: '0'.repeat(64), mode: 'additive' });
    expect(wrong.status).toBe(409);
    expect(wrong.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
    expect(findDlaDb(recoveryRoot)).toBeNull();
    const registry = JSON.parse(fs.readFileSync(path.join(restoreNotes, 'terrariums.json'), 'utf8'));
    expect(registry.terrariums.some(t => t.id === 'terra')).toBe(false);
  }, 30000);

  test('flag ON: default-off archive path still exports a plain baseline archive unchanged', async () => {
    const { client, router } = compose({ archiveEnabled: false });
    const archiveBuffer = await exportArchive(client, router, {
      format_version: 2, categories: ['core'], terrariums: ['terra']
    });
    const { readBackupManifest } = require('../lib/restore-preview');
    const manifest = await readBackupManifest(archiveBuffer, {});
    expect(manifest.sensor_authority).toBeNull();
  });

  test('restoreJobPaths resolves a stable per-job path (composition seam sanity)', () => {
    const paths = restoreJobPaths('/data/staging', 'job-1');
    expect(paths.uploadPath).toContain('restore-job-job-1.upload');
    expect(paths.recordPath).toContain('restore-job-job-1.json');
  });
});
