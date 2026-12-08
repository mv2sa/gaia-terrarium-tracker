'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');
const { createBlueWhaleC02aFixture, CREDENTIAL_DROP_CANARY } = require('./helpers/blue-whale-c02a-fixture');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { createBackupDestinationConfig } = require('../lib/backup-destination-config');
const { createBackupSchedulerService } = require('../lib/services/backup-scheduler');
const { createBackupScheduleJournal } = require('../lib/backup-schedule-journal');
const { readBackupManifest } = require('../lib/restore-preview');
const { listZipEntries } = require('../lib/archive-helper');
const { resolveRestoredInstallationContext } = require('../lib/server-wiring/restored-installation-group');
const { createValidEnvironmentFixture } = require('./helpers/restored-runtime-fixture');
const { mountBackupDiagnosticsRoutes } = require('../lib/route-wiring/backup-diagnostics-routes');

const ROOT_DIR = path.resolve(__dirname, '..');

function privateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  fs.chmodSync(dirPath, 0o700);
  return dirPath;
}

function privateFile(filePath, data) {
  privateDir(path.dirname(filePath));
  fs.writeFileSync(filePath, data, { mode: 0o600 });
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

function verifyCameraRepoAll(cameraDest) {
  const stdout = execFileSync('/usr/bin/python3', [
    '-I', '-S', '-B', '-c',
    'import sys; sys.path.insert(0, "."); from raw_camera_backup.cli import main; sys.exit(main(sys.argv[1:]))',
    'verify', '--dest', cameraDest, '--all'
  ], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: os.tmpdir() },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000
  });
  return JSON.parse(stdout);
}

async function createAllCategorySchedulerFixture() {
  const source = await createBlueWhaleC02aFixture();
  const externalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c10-int-'));
  fs.chmodSync(externalRoot, 0o700);

  const registryPath = path.join(source.notesDir, 'terrariums.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  for (const item of registry.terrariums) {
    if (item.id === 'terra') {
      item.has_camera = true;
      item.camera_prefix = 'terra_';
    }
  }
  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), { mode: 0o600 });

  const baseline = {
    schema_version: 2, terrarium_id: 'terra', bioactive: false, plants: [], equipment: [],
    installation_timezone: 'Etc/UTC', provenance: { source: 'seed' }, residents: [],
    primary_resident_id: null, periods: []
  };
  baseline.context_epoch = require('../lib/occupancy-authority').contextEpoch(baseline);
  privateFile(path.join(source.notesDir, 'terra', 'enclosure_baseline.json'), JSON.stringify(baseline));
  privateFile(path.join(source.notesDir, 'terra', 'config.json'), JSON.stringify({ min_temp_c: 20, max_temp_c: 30 }));
  privateFile(
    path.join(source.notesDir, 'terra', 'diagnostics', '2026-12-06T12-00-00-000Z.json'),
    JSON.stringify({ generated_at: '2026-12-06T12:00:00.000Z', summary: 'c10-diagnostic' })
  );
  privateFile(
    path.join(source.notesDir, 'terra', 'photos', 'c10-upload.jpg'),
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('c10-upload'), Buffer.from([0xff, 0xd9])])
  );
  privateFile(
    path.join(source.notesDir, 'terra', 'sensors', '2026-12-06-sensors.jsonl'),
    '{"timestamp":"2026-12-06T10:00:00.000Z","probes":{"temp":{"temp_c":21.5}}}\n'
  );
  privateFile(
    path.join(source.notesDir, 'terra', 'observations', '2026-12-06-observations.jsonl'),
    `${JSON.stringify({
      id: 'c10-confirmed', timestamp: '2026-12-06T11:00:00.000Z', type: 'caretaker_note',
      note: 'c10 confirmed observation', resident_sighted: true, resident_confirmed: true
    })}\n`
  );

  const timelapseDir = privateDir(path.join(externalRoot, 'timelapse-source'));
  const framePath = path.join(timelapseDir, '2026/12/06/terra_20261206120000.jpg');
  privateFile(
    framePath,
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('c10-camera-frame-1'), Buffer.from([0xff, 0xd9])])
  );
  fs.utimesSync(framePath, new Date('2026-12-06T12:00:00.000Z'), new Date('2026-12-06T12:00:00.000Z'));

  const c09DestDir = privateDir(path.join(externalRoot, 'c09-dest'));
  const cameraDestDir = privateDir(path.join(externalRoot, 'c13-camera-dest'));
  const stateDir = path.join(externalRoot, 'backup-scheduler-state');

  const destRegistry = {
    version: 1,
    destinations: [{
      id: 'local-primary',
      label: 'Local Primary',
      kind: 'local',
      root: c09DestDir,
      expectedRoot: statExpectedRoot(c09DestDir),
      mount: null
    }]
  };

  const destConfig = createBackupDestinationConfig({
    env: { BACKUP_DESTINATIONS_ENABLED: '1', BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry) },
    excludedRoots: [source.notesDir, timelapseDir, cameraDestDir, stateDir]
  });

  const schedulePayload = {
    version: 1,
    hour: 2,
    minute: 0,
    timezone: 'Etc/UTC',
    destinationId: 'local-primary',
    encryptionMode: 'plain',
    appPhaseTimeoutSeconds: 600,
    cameraPhaseTimeoutSeconds: 1800,
    scriptMode: 'module',
    camera: {
      dest: cameraDestDir,
      sourceMode: 'local',
      sourceDir: timelapseDir,
      registryFile: registryPath,
      minFreeBytes: 0,
      minFreeInodes: 0
    }
  };

  const scheduleEnv = {
    BACKUP_SCHEDULE_ENABLED: '1',
    BACKUP_SCHEDULE_JSON: JSON.stringify(schedulePayload),
    BACKUP_SCHEDULE_STATE_DIR: stateDir
  };

  function buildService({ nowFn, envOverride = scheduleEnv, restoredInstallation = false, isRestoreBlocked = () => false } = {}) {
    return createBackupSchedulerService({
      env: envOverride,
      notesDir: source.notesDir,
      timelapseDir,
      repoRoot: ROOT_DIR,
      installationTimezone: 'Etc/UTC',
      destinationConfig: destConfig,
      excludedRoots: [source.notesDir, timelapseDir],
      sensorAuthorityAvailable: true,
      loadRegistry: () => JSON.parse(fs.readFileSync(registryPath, 'utf8')),
      createBackupArchiveToFile,
      snapshotLogicalAuthorityForExport: source.snapshotProvider,
      isRestoreBlocked,
      restoredInstallation,
      nowFn,
      logger: { log: () => {}, warn: () => {}, error: () => {} }
    });
  }

  return {
    source,
    externalRoot,
    timelapseDir,
    c09DestDir,
    cameraDestDir,
    stateDir,
    scheduleEnv,
    buildService,
    cleanup() {
      source.cleanup();
      if (fs.existsSync(externalRoot)) fs.rmSync(externalRoot, { recursive: true, force: true });
    }
  };
}

describe('BW-C10 scheduled all-category backup integration', () => {
  test('default-off creates zero state, while opt-in runs real all-category cycle, idempotency, incremental next day, restart catch-up, and honest failure RPO aging', async () => {
    const fixture = await createAllCategorySchedulerFixture();
    try {
      // 1. Default-off produces zero side effects
      const disabled = fixture.buildService({ envOverride: {}, nowFn: () => Date.parse('2026-12-07T02:05:00.000Z') });
      expect(disabled.getStatus().schedule_enabled).toBe(false);
      expect(disabled.getStatus().state).toBe('disabled');
      expect(fs.existsSync(fixture.stateDir)).toBe(false);

      // 2. Day 1 real end-to-end all-category scheduled cycle (real V10 DLA + C09 + real Python C13)
      let clockMs = Date.parse('2026-12-07T02:05:00.000Z');
      const svc = fixture.buildService({ nowFn: () => clockMs });
      expect(svc.getStatus().state).toBe('unprotected');
      expect(svc.getStatus().rpo_age_seconds).toBeNull();

      const day1 = await svc.runCycleIfDue({ trigger: 'scheduled' });
      expect(day1).toEqual({
        outcome: 'verified',
        scheduleDay: '2026-12-07',
        cycleId: expect.any(String),
        attemptId: expect.any(String),
        cutoff: expect.any(String)
      });

      const status1 = svc.getStatus();
      expect(status1.state).toBe('ready');
      expect(status1.encryption_mode).toBe('plain');
      expect(status1.missed_run_pending).toBe(false);
      expect(status1.latest_verified_cycle.scheduleDay).toBe('2026-12-07');
      expect(status1.latest_verified_cycle.track1.status).toBe('verified');
      expect(status1.latest_verified_cycle.track2.status).toBe('verified');
      expect(status1.latest_verified_cycle.track2.mode).toBe('full');
      expect(status1.specialized_authorities_excluded).toEqual(['protected_resident_profile', 'keeper_continuity']);

      // Independently inspect published C09 scheduled archive & receipt
      const zipPath = path.join(fixture.c09DestDir, status1.latest_verified_cycle.track1.archiveLeaf);
      const receiptPath = path.join(fixture.c09DestDir, status1.latest_verified_cycle.track1.receiptLeaf);
      const zipBytes = fs.readFileSync(zipPath);
      expect(crypto.createHash('sha256').update(zipBytes).digest('hex')).toBe(status1.latest_verified_cycle.track1.sha256);
      expect(zipBytes.toString('utf8')).not.toContain(CREDENTIAL_DROP_CANARY);

      const manifest = await readBackupManifest(zipBytes, { sensorAuthorityArchiveEnabled: true });
      expect(manifest.version).toBe(2);
      expect(manifest.categories.filter(c => c.status === 'included').map(c => c.id).sort()).toEqual([
        'core', 'observations', 'reports', 'sensor_authority', 'sensor_cache', 'uploads'
      ]);
      const zipEntries = await listZipEntries(zipBytes);
      expect(zipEntries.some(entry => entry.name.startsWith('sensor-authority/'))).toBe(true);

      const receiptDoc = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
      expect(receiptDoc.kind).toBe('scheduled_backup_app_archive');
      expect(receiptDoc.source.encryption).toBe('plain');
      expect(receiptDoc.source.sensor_authority_snapshot_time).toBe(manifest.sensor_authority.context.snapshot_time);
      expect(status1.latest_verified_cycle.track1.sensorSnapshotTime).toBe(manifest.sensor_authority.context.snapshot_time);
      expect(status1.latest_verified_cycle.track1Cutoff).toBe(
        Date.parse(manifest.sensor_authority.context.snapshot_time) <= Date.parse(status1.latest_verified_cycle.track1.generatedAt)
          ? manifest.sensor_authority.context.snapshot_time
          : status1.latest_verified_cycle.track1.generatedAt
      );
      expect(receiptDoc.destination.independence).toBe('unverified');

      // Independently scrub real C13 camera backup repository
      const camVerify = verifyCameraRepoAll(fixture.cameraDestDir);
      expect(camVerify.ok).toBe(true);
      expect(camVerify.hashes_verified).toBe(true);

      // 3. Same-day idempotency: second trigger is a clean no-op with zero duplicate archives
      const c09FilesBeforeNoop = fs.readdirSync(fixture.c09DestDir).sort();
      const repeat = await svc.runCycleIfDue({ trigger: 'scheduled' });
      expect(repeat).toEqual({ outcome: 'noop_already_verified', scheduleDay: '2026-12-07' });
      expect(fs.readdirSync(fixture.c09DestDir).sort()).toEqual(c09FilesBeforeNoop);

      // 4. Next civil day runs incremental Track 2 (0 unchanged JPEGs retransferred!)
      clockMs = Date.parse('2026-12-08T02:01:00.000Z');
      const day2 = await svc.runCycleIfDue({ trigger: 'scheduled' });
      expect(day2.outcome).toBe('verified');
      expect(day2.scheduleDay).toBe('2026-12-08');
      const status2 = svc.getStatus();
      expect(status2.latest_verified_cycle.track2.mode).toBe('incremental');
      expect(status2.latest_verified_cycle.track2.reusedFiles).toBe(1);
      expect(status2.latest_verified_cycle.track2.transferredFiles).toBe(0);

      // 5. Simulate SIGKILL crash-stranded running cycle (kernel released flock on process death), then restart 3 days later
      const crashJournal = createBackupScheduleJournal({
        stateDir: fixture.stateDir, nowFn: () => Date.parse('2026-12-09T02:01:00.000Z')
      });
      crashJournal.load();
      const crashCycleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const crashAttemptId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
      const crashLock = crashJournal.acquireLock({ cycleId: crashCycleId, attemptId: crashAttemptId, nowMs: Date.parse('2026-12-09T02:01:00.000Z') });
      crashJournal.beginCycle({
        cycleId: crashCycleId, attemptId: crashAttemptId, scheduleDay: '2026-12-09',
        trigger: 'scheduled', startedAt: Date.parse('2026-12-09T02:01:00.000Z')
      });
      crashJournal.releaseLock(crashLock);

      clockMs = Date.parse('2026-12-11T05:00:00.000Z');
      const restarted = fixture.buildService({ nowFn: () => clockMs });
      const catchup = await restarted.runCycleIfDue({ trigger: 'startup_catchup' });
      expect(catchup.outcome).toBe('verified');
      expect(catchup.scheduleDay).toBe('2026-12-11');
      const afterRestart = restarted.getStatus();
      expect(afterRestart.recent_runs.some(r => r.attemptId === crashAttemptId && r.status === 'interrupted')).toBe(true);
      expect(afterRestart.latest_verified_cycle.scheduleDay).toBe('2026-12-11');

      // 6. Anti-retry-storm & honest failure accounting: simulate mid-publication crash
      //    (rename latest point's receipt-<runId>.json -> pending-receipt-<runId>.json).
      const crashedRunId = afterRestart.latest_verified_cycle.track2.runId;
      fs.renameSync(
        path.join(fixture.cameraDestDir, `receipt-${crashedRunId}.json`),
        path.join(fixture.cameraDestDir, `pending-receipt-${crashedRunId}.json`)
      );

      clockMs = Date.parse('2026-12-12T02:05:00.000Z');
      const c09BeforeFailure = fs.readdirSync(fixture.c09DestDir).sort();
      const failedDay = await restarted.runCycleIfDue({ trigger: 'scheduled' });
      expect(failedDay.outcome).toBe('failed');
      expect(failedDay.code).toBe('INCOMPLETE_PUBLICATION');
      // Zero Track 1 ZIPs written because fast read-only preflight caught INCOMPLETE_PUBLICATION!
      expect(fs.readdirSync(fixture.c09DestDir).sort()).toEqual(c09BeforeFailure);

      // Prior verified recovery point survives and RPO age increases honestly over time
      const failedStatus1 = restarted.getStatus();
      expect(failedStatus1.state).toBe('reconciliation-required');
      expect(failedStatus1.latest_verified_cycle.scheduleDay).toBe('2026-12-11');
      const rpo1 = failedStatus1.rpo_age_seconds;
      clockMs += 3600 * 1000;
      const failedStatus2 = restarted.getStatus();
      expect(failedStatus2.rpo_age_seconds).toBe(rpo1 + 3600);

      // Repeat tick stays latched without re-running Track 1
      const latched = await restarted.runCycleIfDue({ trigger: 'scheduled' });
      expect(latched.outcome).toBe('latched');
      expect(fs.readdirSync(fixture.c09DestDir).sort()).toEqual(c09BeforeFailure);

      // 7. Restore mutation latches restore-fenced permanently in process and journal
      restarted.notifyRestoreMutation();
      expect(restarted.getStatus().state).toBe('restore-fenced');
      expect((await restarted.runCycleIfDue({ trigger: 'scheduled' })).outcome).toBe('fenced');
    } finally {
      fixture.cleanup();
    }
  }, 60000);

  test('restored-installation startup rejects enabled schedule/destination flags and leaves both disabled in sanitizedEnv', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c10-restored-'));
    fs.chmodSync(tmpRoot, 0o700);
    try {
      const envFixture = createValidEnvironmentFixture(tmpRoot);
      expect(() => resolveRestoredInstallationContext({
        env: { ...envFixture.restoredEnv, BACKUP_SCHEDULE_ENABLED: '1' },
        configuredPaths: envFixture.configuredPaths,
        fs,
        Database
      })).toThrow(expect.objectContaining({ code: 'RESTORED_OPERATIONAL_TRUST_REJECTED' }));

      expect(() => resolveRestoredInstallationContext({
        env: { ...envFixture.restoredEnv, BACKUP_DESTINATIONS_ENABLED: '1' },
        configuredPaths: envFixture.configuredPaths,
        fs,
        Database
      })).toThrow(expect.objectContaining({ code: 'RESTORED_OPERATIONAL_TRUST_REJECTED' }));

      const ctx = resolveRestoredInstallationContext({
        env: {
          ...envFixture.restoredEnv,
          BACKUP_SCHEDULE_JSON: '{"version":1}',
          BACKUP_DESTINATIONS_JSON: '{"version":1,"destinations":[]}'
        },
        configuredPaths: envFixture.configuredPaths,
        fs,
        Database,
        readCompletedRestoreJob: () => envFixture.job
      });
      try {
        expect(ctx.sanitizedEnv.BACKUP_SCHEDULE_ENABLED).toBe('0');
        expect(ctx.sanitizedEnv.BACKUP_SCHEDULE_JSON).toBe('');
        expect(ctx.sanitizedEnv.BACKUP_SCHEDULE_STATE_DIR).toBe('');
        expect(ctx.sanitizedEnv.BACKUP_DESTINATIONS_ENABLED).toBe('0');
        expect(ctx.sanitizedEnv.BACKUP_DESTINATIONS_JSON).toBe('');

        const scheduler = createBackupSchedulerService({
          env: ctx.sanitizedEnv,
          notesDir: envFixture.configuredPaths.notesDir,
          restoredInstallation: true
        });
        expect(scheduler.getStatus().schedule_enabled).toBe(false);
        expect(scheduler.getStatus().state).toBe('disabled');
        expect(scheduler.getStatus().restore_fenced).toBe(true);
      } finally {
        ctx.reader.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('real mountBackupDiagnosticsRoutes composition admits valid opted-in schedule without self-overlap and stays inert to C09 when disabled', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c10-compose-'));
    fs.chmodSync(tmpRoot, 0o700);
    try {
      const appRootDir = privateDir(path.join(tmpRoot, 'app-root'));
      const notesDir = privateDir(path.join(tmpRoot, 'notes'));
      const timelapseDir = privateDir(path.join(tmpRoot, 'timelapse'));
      const publicDir = privateDir(path.join(tmpRoot, 'public'));
      const stagingDir = privateDir(path.join(tmpRoot, 'uploads'));
      const demoNotesDir = privateDir(path.join(tmpRoot, 'demo'));
      const exportStagingDir = privateDir(path.join(tmpRoot, 'export-staging'));
      const restoreStagingDir = privateDir(path.join(tmpRoot, 'restore-staging'));
      const c09DestDir = privateDir(path.join(tmpRoot, 'c09-dest'));
      const cameraDestDir = privateDir(path.join(tmpRoot, 'c13-dest'));
      const stateDir = path.join(tmpRoot, 'sched-state');

      const destRegistry = {
        version: 1,
        destinations: [{
          id: 'local-main', label: 'Local Main', kind: 'local', root: c09DestDir,
          expectedRoot: statExpectedRoot(c09DestDir), mount: null
        }]
      };
      const coordinators = [];
      const makeDeps = env => ({
        env,
        rootDir: appRootDir,
        persistentRoots: [],
        restoreStagingDir,
        onRestoreCoordinator: coord => coordinators.push(coord),
        core: { fs, path, crypto, spawn: () => {} },
        observability: { backupLogger: { log: () => {}, warn: () => {}, error: () => {} }, diagnosticLogger: { log: () => {}, warn: () => {}, error: () => {} } },
        paths: { NOTES_DIR: notesDir, REGISTRY_FILE: path.join(notesDir, 'terrariums.json'), TIMELAPSE_DIR: timelapseDir, PUBLIC_DIR: publicDir, STAGING_DIR: stagingDir, DEMO_NOTES_DIR: demoNotesDir },
        constants: { INSTALLATION_TIMEZONE: 'Etc/UTC', REFERENCE_ZONE_ID: 'room-reference', EVERGREEN_CUTOVER: {} },
        infrastructure: {},
        registry: { loadRegistry: () => ({ terrariums: [] }), saveRegistry: () => {}, mutateRegistryDurably: () => {}, getRegistryTerrariums: () => [], isReferenceZone: () => false, getSensorTerrariumParam: () => '', getTerrariumPaths: () => ({}) },
        helpers: { generateBaselineMarkdown: () => '', writeFileAtomic: () => {}, isValidTrendDate: () => true, getLocalDateStr: () => '2026-12-08' },
        services: { piClient: { baseUrl: '' }, sensorsService: { historySource: 'pi' } },
        auth: {
          localAuthEnabled: () => true,
          getLocalAuthService: () => ({
            humanAuthAvailable: () => true,
            sessionFromRequest: () => ({ user: { id: 'owner-1', role: 'owner', status: 'active' }, session: { id: 'sess-1' } }),
            getAuthorityRevision: () => 1,
            isLiveActiveOwnerSession: () => true
          })
        },
        routeRuntime: {}
      });

      try {
        // 1. Valid opt-in through real mountBackupDiagnosticsRoutes MUST be available (zero self-overlap!)
        const optInEnv = {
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
        const mountedOptIn = mountBackupDiagnosticsRoutes(makeDeps(optInEnv), () => {});
        expect(mountedOptIn.backupScheduler.config.state).toBe('available');
        expect(mountedOptIn.backupScheduler.config.code).toBeNull();

        // 2. Default-off with stale schedule JSON pointing camera.dest at c09DestDir MUST stay 100% inert to mounted C09!
        const defaultOffEnv = {
          BACKUP_EXPORT_STAGING_DIR: exportStagingDir,
          BACKUP_DESTINATIONS_ENABLED: '1',
          BACKUP_DESTINATIONS_JSON: JSON.stringify(destRegistry),
          BACKUP_SCHEDULE_ENABLED: '0',
          BACKUP_SCHEDULE_STATE_DIR: c09DestDir,
          BACKUP_SCHEDULE_JSON: JSON.stringify({
            version: 1, hour: 2, minute: 0, timezone: 'Etc/UTC', destinationId: 'local-main',
            encryptionMode: 'plain', scriptMode: 'module',
            camera: { dest: c09DestDir, sourceMode: 'local', sourceDir: timelapseDir }
          })
        };
        const app = express();
        const mountedOff = mountBackupDiagnosticsRoutes(makeDeps(defaultOffEnv), fn => fn(app));
        expect(mountedOff.backupScheduler.getStatus().state).toBe('disabled');
        expect(fs.existsSync(stateDir)).toBe(false);
        const catalogRes = await request(app).get('/api/backup/destinations');
        expect(catalogRes.status).toBe(200);
        expect(catalogRes.body.state).toBe('available');
        expect(catalogRes.body.destinations[0]).toMatchObject({ id: 'local-main', state: 'available' });
      } finally {
        for (const coord of coordinators) {
          if (coord?.restoreJobCleanupTimer) clearInterval(coord.restoreJobCleanupTimer);
          if (coord?.backupExportCleanupTimer) clearInterval(coord.backupExportCleanupTimer);
        }
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 15000);
});
