'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { createBackupRecoveryService } = require('../lib/services/backup-recovery');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
const { readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
const { restoreJobPaths, readRestoreJobRecord, restoreLockPath } = require('../lib/restore-jobs');
const { setupTestInstallation } = require('./helpers/backup-recovery-installation');

const engineDir = process.env.BW_C20_TEST_ENGINE_DIR;
(engineDir ? test : test.skip)('a cold native restore interrupted through cancellation resumes through the actual CLI job ID', async () => {
  expect(fs.existsSync(path.join(engineDir, 'restic'))).toBe(true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-restore-resume-'));
  fs.chmodSync(root, 0o700);
  let fixture;
  try {
    fixture = setupTestInstallation(root);
    const repos = {
      binaryPath: path.join(engineDir, 'restic'), appRepoDir: fixture.appRepoDir,
      mediaRepoDir: fixture.mediaRepoDir, passwordFile: fixture.passwordFile, scratchDir: fixture.scratchDir
    };
    const factory = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    const normal = createBackupRecoveryService({ createSensorAuthorityService, createKeeperContinuityService, createApplyContext: factory });
    const point = await normal.capture({ session: fixture.session, paths: fixture.roots, repos });
    fixture.session.close(); fixture.workspace.close();
    fs.rmSync(fixture.sourceDir, { recursive: true });
    const preview = await normal.previewRestore({ point, destinationRoot: fixture.destDir, repos });
    const abort = new AbortController();
    const interrupted = createBackupRecoveryService({
      createSensorAuthorityService, createKeeperContinuityService,
      createApplyContext: async args => {
        const context = await factory(args);
        abort.abort();
        return context;
      }
    });
    const jobId = '22222222-2222-4222-8222-222222222222';
    await expect(interrupted.applyRestore({
      point, destinationRoot: fixture.destDir, confirmationHash: preview.confirmationHash,
      repos, jobId, signal: abort.signal
    })).rejects.toThrow();
    const jobRoot = path.join(root, '.gaia-restore-jobs');
    const { recordPath } = restoreJobPaths(jobRoot, jobId);
    const partial = readRestoreJobRecord(recordPath);
    expect(partial.status).toBe('interrupted');
    expect(fs.existsSync(restoreLockPath(jobRoot))).toBe(false);
    expect(fs.readdirSync(path.join(fixture.destDir, 'sensor-authority'))).toEqual([]);
    expect(fs.readdirSync(path.join(fixture.destDir, 'notes', 'auth'))).toEqual([]);
    expect(() => readCompletedRestoreJob({ jobPath: recordPath, configuredPaths: partial.manualRecovery.paths, fs, Database })).toThrow();
    const pointPath = path.join(root, 'point.json');
    fs.writeFileSync(pointPath, JSON.stringify(point), { flag: 'wx', mode: 0o600 });
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/blue-whale-backup.js'),
      'apply', '--point', pointPath, '--destination', fixture.destDir,
      '--confirmation-hash', preview.confirmationHash, '--job-id', jobId, '--apply',
      '--binary-path', repos.binaryPath, '--app-repo', repos.appRepoDir, '--media-repo', repos.mediaRepoDir,
      '--password-file', repos.passwordFile, '--scratch-dir', repos.scratchDir
    ], {
      cwd: path.resolve(__dirname, '..'), timeout: 90000, maxBuffer: 1024 * 1024, encoding: 'utf8',
      env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: root, TMPDIR: root, LANG: 'C.UTF-8', TZ: 'Etc/UTC' }
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const response = JSON.parse(result.stdout);
    expect(response.ok).toBe(true);
    expect(response.job.id).toBe(jobId);
    expect(response.job.status).toBe('applied');
    expect(readCompletedRestoreJob({ jobPath: response.jobPath, configuredPaths: response.paths, fs, Database }).status).toBe('applied');
    expect(fs.existsSync(restoreLockPath(jobRoot))).toBe(false);
    expect(fs.existsSync(fixture.sourceDir)).toBe(false);
  } finally {
    if (fixture && fs.existsSync(fixture.sourceDir)) { fixture.session.close(); fixture.workspace.close(); }
    fs.rmSync(root, { recursive: true });
  }
}, 120000);
