import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateBackupHealthPayload } from '../../public/app/features/backup-restore/health-contract.js';
import { renderBackupHealthDashboard } from '../../public/app/features/backup-restore/health-view.js';

const require = createRequire(import.meta.url);
const { createBackupHealthService } = require('../../lib/services/backup-health');
const { createBackupSchedulerService } = require('../../lib/services/backup-scheduler');
const { createBackupCameraObserver } = require('../../lib/backup-health-camera');
const { createBackupScheduleJournal } = require('../../lib/backup-schedule-journal');

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

describe('BW-C11 real backend-to-browser wire contract', () => {
  it('validates and renders real disabled, C12 legacy mode:null, failed camera, corrupt/null registry, crash-stranded active cycle, and failed-storage payloads', async () => {
    const tmpRoot = fs.mkdtempSync(path.join('/tmp', 'bw-c11-contract-'));
    fs.chmodSync(tmpRoot, 0o700);
    try {
      const notesDir = privateDir(path.join(tmpRoot, 'notes'));
      const timelapseDir = privateDir(path.join(tmpRoot, 'timelapse'));
      const exportStagingDir = privateDir(path.join(tmpRoot, 'export-staging'));
      const stateDir = privateDir(path.join(tmpRoot, 'sched-state'));
      const cameraDestDir = privateDir(path.join(tmpRoot, 'c13-dest'));
      const c09DestDir = privateDir(path.join(tmpRoot, 'c09-dest'));
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
        default_terrarium: 't1',
        terrariums: [{ id: 't1', name: 'Terrarium 1', role: 'animal' }]
      }));
      fs.mkdirSync(path.join(notesDir, 't1', 'observations'), { recursive: true });
      fs.writeFileSync(path.join(notesDir, 't1', 'observations', '2026-12-09-observations.jsonl'), '{"ok":true}\n');
      fs.writeFileSync(path.join(timelapseDir, 'frame.jpg'), Buffer.alloc(128, 1));

      // 1. Disabled scheduler + real storage + C12 legacy mode:null camera + subsequent failure persistence
      let nowMs = Date.parse('2026-12-10T10:00:00.000Z');
      let failCamera = false;
      const legacyCameraStdout = JSON.stringify({
        ok: true,
        verified_point_count: 2,
        latest_point: {
          run_id: 'run-c12-legacy',
          mode: null,
          files: 42,
          bytes: 8192,
          inventory_ns: 1796893200000000000,
          published_seq: 2
        },
        corrupt_points: [],
        incomplete_publications: [],
        pending_dirs: [],
        allocation: { observed_bytes: 16384, unique_inodes: 42 },
        bitrot_scrub_note: 'metadata_only_not_full_scrub'
      });
      const cameraObserver = createBackupCameraObserver({
        env: {
          BACKUP_CAMERA_STATUS_JSON: JSON.stringify({
            version: 1, dest: cameraDestDir, scriptMode: 'module', pythonBin: '/usr/bin/python3'
          })
        },
        notesDir,
        timelapseDir,
        repoRoot: path.resolve(process.cwd()),
        nowFn: () => nowMs,
        invokeCameraFn: async () => {
          if (failCamera) throw Object.assign(new Error('offline'), { code: 'BACKUP_CAMERA_STATUS_UNAVAILABLE' });
          return { rawStdout: legacyCameraStdout };
        }
      });
      const disabledScheduler = createBackupSchedulerService({
        env: { BACKUP_SCHEDULE_ENABLED: '0' },
        notesDir,
        timelapseDir,
        repoRoot: path.resolve(process.cwd())
      });
      const service = createBackupHealthService({
        notesDir,
        timelapseDir,
        exportStagingDir,
        inspectScheduleStatus: () => disabledScheduler.inspectStatus(),
        getCameraStatus: () => cameraObserver.getCachedStatus(),
        refreshCameraStatus: opts => cameraObserver.refreshStatus(opts),
        clock: () => new Date(nowMs).toISOString()
      });

      const host = document.createElement('div');
      const okHealth = await service.getHealth({ includeCameraStatus: true });
      const validatedOk = validateBackupHealthPayload({ health: okHealth });
      expect(validatedOk.camera_repository.state).toBe('ok');
      expect(validatedOk.camera_repository.observed.latest_point.mode).toBeNull();
      renderBackupHealthDashboard(document, host, validatedOk);
      expect(host.textContent).toContain('Last checked');

      // Advance clock, fail explicit camera check, verify cached ordinary GET stays unavailable with older evidence
      nowMs += 3600_000;
      failCamera = true;
      await service.getHealth({ includeCameraStatus: true });
      const cachedAfterFail = await service.getHealth({ includeCameraStatus: false });
      const validatedCachedFail = validateBackupHealthPayload({ health: cachedAfterFail });
      expect(validatedCachedFail.camera_repository.state).toBe('unavailable');
      expect(validatedCachedFail.camera_repository.previous_observed.latest_point.mode).toBeNull();
      renderBackupHealthDashboard(document, host, validatedCachedFail);
      expect(host.textContent).toContain('Older recorded evidence');

      // 2. Crash-stranded activeCycle on disk (in_process: false) -> reconciliation-required
      const journal = createBackupScheduleJournal({ stateDir, nowFn: () => nowMs });
      journal.load();
      journal.beginCycle({
        cycleId: '10000000-0000-4000-8000-000000000011',
        attemptId: '10000000-0000-4000-8000-000000000012',
        scheduleDay: '2026-12-10',
        trigger: 'scheduled'
      });
      const stDest = fs.statSync(c09DestDir, { bigint: true });
      const schedService = createBackupSchedulerService({
        env: {
          BACKUP_SCHEDULE_ENABLED: '1',
          BACKUP_SCHEDULE_STATE_DIR: stateDir,
          BACKUP_SCHEDULE_JSON: JSON.stringify({
            version: 1, hour: 3, minute: 0, timezone: 'Etc/UTC', destinationId: 'local-main',
            encryptionMode: 'plain', scriptMode: 'module',
            camera: { dest: cameraDestDir, sourceMode: 'local', sourceDir: timelapseDir }
          })
        },
        notesDir,
        timelapseDir,
        repoRoot: path.resolve(process.cwd()),
        destinationConfig: {
          snapshot: () => ({
            enabled: true,
            state: 'available',
            destinations: [{
              id: 'local-main', label: 'Local', kind: 'local', root: c09DestDir,
              expectedRoot: { dev: stDest.dev.toString(10), ino: stDest.ino.toString(10), uid: stDest.uid.toString(10), mode: Number(stDest.mode & 0o7777n) }
            }]
          })
        },
        nowFn: () => nowMs
      });

      // 3. Valid JSON null registry + rejecting storage scan both stay schema-valid & preserve schedule/camera
      fs.writeFileSync(path.join(notesDir, 'terrariums.json'), 'null\n');
      const degradedRegService = createBackupHealthService({
        notesDir,
        timelapseDir,
        exportStagingDir,
        inspectScheduleStatus: () => schedService.inspectStatus(),
        getCameraStatus: () => cameraObserver.getCachedStatus(),
        clock: () => new Date(nowMs).toISOString()
      });
      const degradedReg = await degradedRegService.getHealth();
      const validatedDegradedReg = validateBackupHealthPayload({ health: degradedReg });
      expect(validatedDegradedReg.schedule.state).toBe('reconciliation-required');
      expect(validatedDegradedReg.schedule.active_run.in_process).toBe(false);
      expect(validatedDegradedReg.storage.registry_status).toBe('unavailable');
      renderBackupHealthDashboard(document, host, validatedDegradedReg);
      expect(host.textContent).toContain('Unconfirmed prior run record');

      const failedStorageService = createBackupHealthService({
        notesDir,
        timelapseDir,
        exportStagingDir,
        inspectScheduleStatus: () => schedService.inspectStatus(),
        getCameraStatus: () => cameraObserver.getCachedStatus(),
        measureBackupStorageFn: async () => { throw new Error('boom'); },
        clock: () => new Date(nowMs).toISOString()
      });
      const failedStorage = await failedStorageService.getHealth();
      const validatedFailedStorage = validateBackupHealthPayload({ health: failedStorage });
      expect(validatedFailedStorage.storage.status).toBe('unavailable');
      expect(validatedFailedStorage.schedule.state).toBe('reconciliation-required');
      expect(validatedFailedStorage.camera_repository.state).toBe('unavailable');
      renderBackupHealthDashboard(document, host, validatedFailedStorage);
      expect(host.textContent).toContain('Source storage breakdown');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
