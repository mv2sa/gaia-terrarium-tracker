'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const {
  initializeRestoreJobsInfrastructure,
  attachRestoreJobRoutes,
  pendingExportCleanupPathsForFailure,
  attemptExportJobCleanup,
  startBackupExportCleanupTimer,
  markExportJobFailed
} = require('../../routes/backup/helpers');
const { restoreLockPath } = require('../../lib/restore-jobs');

module.exports = function registerRouteHelperEdgeTests(getRootDir) {
  describe('routes/backup/helpers edge coverage', () => {
    test('line 62: uncertain attempt cleanup retains an unidentified staging attempt', () => {
      const rootDir = getRootDir();
      const notesDir = path.join(rootDir, 'notes');
      const stagingDir = path.join(rootDir, 'staging');
      fs.mkdirSync(notesDir, { recursive: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      fs.mkdirSync(path.join(stagingDir, 'restore-attempt-1-abc123'), { recursive: true });

      const logger = { error: jest.fn(), log: jest.fn() };
      const router = express.Router();
      initializeRestoreJobsInfrastructure({ router, logger, env: { BACKUP_RESTORE_STAGING_DIR: stagingDir }, fs, path }, { notesDir });

      expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Uncertain operation staging retained for review.');
      clearInterval(router.restoreJobCleanupTimer);
    });

    test('line 152: threads injected Database without constructing SQLite', () => {
      const rootDir = getRootDir();
      const notesDir = path.join(rootDir, 'notes-db');
      const stagingDir = path.join(rootDir, 'staging-db');
      fs.mkdirSync(notesDir, { recursive: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      const Database = jest.fn(function FakeDatabase() {});
      const router = express.Router();
      const deps = {
        router,
        logger: { error: jest.fn(), log: jest.fn() },
        env: { BACKUP_RESTORE_STAGING_DIR: stagingDir },
        fs,
        path,
        setIntervalFn: setInterval,
        clearIntervalFn: clearInterval,
        sensorRecoveryConfig: { archiveEnabled: true, Database }
      };
      const state = initializeRestoreJobsInfrastructure(deps, { notesDir });
      attachRestoreJobRoutes(router, deps, state);
      expect(router.restoreBlocked).toBeDefined();
      expect(Database).not.toHaveBeenCalled();
      clearInterval(router.restoreJobCleanupTimer);
    });

    test('lines 166-167: only ENOENT means unblocked; readonly operation does not fence preview', () => {
      const rootDir = getRootDir();
      const notesDir = path.join(rootDir, 'notes-blocked');
      const stagingDir = path.join(rootDir, 'staging-blocked');
      fs.mkdirSync(notesDir, { recursive: true });
      fs.mkdirSync(stagingDir, { recursive: true });
      const lockPath = restoreLockPath(stagingDir);
      const router = express.Router();
      const deps = {
        router,
        logger: { error: jest.fn(), log: jest.fn() },
        env: { BACKUP_RESTORE_STAGING_DIR: stagingDir },
        fs,
        path,
        setIntervalFn: setInterval,
        clearIntervalFn: clearInterval
      };
      const state = initializeRestoreJobsInfrastructure(deps, { notesDir });
      attachRestoreJobRoutes(router, deps, state);
      expect(router.restoreStagingDir).toBe(stagingDir);
      expect(router.restoreBlocked()).toBe(false);
      router.restoreOperationInFlight.add('read-only-preview');
      expect(router.restoreBlocked()).toBe(false);
      router.restoreOperationInFlight.clear();
      fs.writeFileSync(lockPath, '{"lock":true}');
      expect(router.restoreBlocked()).toBe(true);

      const origLstat = fs.lstatSync;
      const permError = Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      jest.spyOn(fs, 'lstatSync').mockImplementation(file => {
        if (file === lockPath) throw permError;
        return origLstat(file);
      });
      expect(() => router.restoreBlocked()).toThrow('Permission denied');
      fs.lstatSync.mockRestore();
      clearInterval(router.restoreJobCleanupTimer);
    });

    test('line 207: adds owned scratch cleanup while leaving foreign scratch alone', () => {
      expect(pendingExportCleanupPathsForFailure(
        { backupExportOwnedScratchDir: '/scratch/job-1' }, '/tmp/a', '/tmp/b', '/scratch/job-1'
      )).toContainEqual({ kind: 'dir', path: '/scratch/job-1' });
      expect(pendingExportCleanupPathsForFailure(new Error('other'), '/tmp/a', '/tmp/b', '/scratch/job-1')
        .some(entry => entry.kind === 'dir')).toBe(false);
    });

    test('lines 226-230: logs and retains cleanup targets when removal fails', () => {
      const logger = { error: jest.fn() };
      const rootDir = getRootDir();
      const job = { pendingCleanupPaths: [
        { kind: 'dir', path: path.join(rootDir, 'dir') },
        { kind: 'file', path: path.join(rootDir, 'file') }
      ] };
      const error = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      jest.spyOn(fs, 'rmSync').mockImplementation(() => { throw error; });
      jest.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw error; });
      try {
        expect(attemptExportJobCleanup(job, logger)).toBe(false);
        expect(job.pendingCleanupPaths).toHaveLength(2);
        expect(logger.error).toHaveBeenCalledTimes(2);
      } finally {
        fs.rmSync.mockRestore();
        fs.unlinkSync.mockRestore();
      }
    });

    test('line 247: timer catches and logs cleanup failure', () => {
      const logger = { error: jest.fn() };
      let tick;
      const timer = startBackupExportCleanupTimer({
        setIntervalFn: callback => { tick = callback; return { unref() {} }; },
        cleanupBackupExportJobs: () => { throw new Error('Scheduled export crash'); },
        runtimeLifecycle: { isAccepting: () => true },
        logger
      });
      expect(timer).toBeDefined();
      tick();
      expect(logger.error).toHaveBeenCalledWith('[backup/export/jobs] Scheduled export job cleanup failed:', 'Scheduled export crash');
    });

    test('line 266: retains preflight details when marking an export job failed', () => {
      const job = {};
      markExportJobFailed(job, { preflight: { ok: false, code: 'DISK_FULL' } }, err => err.message, Date.now());
      expect(job.preflight).toEqual({ ok: false, code: 'DISK_FULL' });
      expect(job.status).toBe('failed');
    });
  });
};
