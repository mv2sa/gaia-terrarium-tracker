'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createApplyContextFactory } = require('../scripts/blue-whale-apply-context');
const { writeRestoreJobFilesForApply } = require('../lib/restore-job/apply-pipeline');
const { restoreJobPaths, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { createMinimalCaptureFixture, privateDirectory } = require('./helpers/backup-recovery-minimal-fixture');
const { buildPortableZipFromRestoredApp } = require('../lib/backup-recovery/materialize');
const { TARGET_LEDGER_FILENAME } = require('../lib/sensor-recovery-paths');

const roots = [];
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blue-whale-apply-context-'));
  fs.chmodSync(dir, 0o700);
  roots.push(dir);
  return dir;
}

function makeJob(archive, store) {
  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const paths = restoreJobPaths(store, id);
  fs.copyFileSync(archive.path, paths.uploadPath, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(paths.uploadPath, 0o600);
  const job = { id, createdAt: Date.now(), status: 'uploaded', sha256: archive.sha256, size: archive.size,
    filesWritten: [], error: null, result: null };
  writeRestoreJobRecord(paths.recordPath, job);
  return { job, ...paths, jobPath: paths.recordPath };
}

afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

describe('real CLI-owned manual restore apply context', () => {
  test('constructs without source roots and requires durable job persistence, checks and exact existing-job paths', async () => {
    const base = sandbox();
    const factory = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    await expect(factory({})).rejects.toThrow('uploadPath is required');
    await expect(factory({ uploadPath: '/restore.upload' })).rejects.toThrow('notesDir is required');
    await expect(factory({ uploadPath: '/restore.upload', notesDir: '/notes' })).rejects.toThrow('authorityDir is required');
    const jobRoot = privateDirectory(path.join(base, 'job-store'));
    const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const recordPath = restoreJobPaths(jobRoot, id).recordPath;
    const job = { id, status: 'uploaded', sha256: 'a'.repeat(64), filesWritten: [] };
    const required = { uploadPath: '/restore.upload', notesDir: '/notes', profileDir: '/profiles', timelapseDir: '/timelapse',
      authorityDir: '/authority', installationStateDir: '/state', job, point: {}, limits: {}, signal: null, check() {},
      fs, Database, persistJob() {}, persistJobSafely() { return null; }, jobPath: recordPath, restoreStagingDir: jobRoot };
    await expect(factory({ ...required, persistJob: undefined })).rejects.toThrow('persistJob collaborator');
    await expect(factory({ ...required, persistJobSafely: undefined })).rejects.toThrow('persistJobSafely collaborator');
    await expect(factory({ ...required, check: undefined })).rejects.toThrow('check callback collaborator');
    await expect(factory({ ...required, jobPath: path.join(jobRoot, 'restore-job-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.json') }))
      .rejects.toThrow('jobPath does not match');
    await expect(factory({ ...required, restoreStagingDir: 'relative' })).rejects.toThrow('canonical restoreStagingDir');
  });

  test('runs the real existing apply pipeline into fixed direct roots with durable job and managed DLA ports', async () => {
    const base = sandbox();
    const fixture = await createMinimalCaptureFixture(base);
    const store = privateDirectory(path.join(base, 'job-store'));
    const archivePath = path.join(base, 'portable.zip');
    const manifestBytes = fs.readFileSync(path.join(fixture.appStagingDir, 'backup-manifest.json'));
    const archive = await buildPortableZipFromRestoredApp({ extractedAppDir: fixture.appStagingDir, manifestBytes,
      zipPath: archivePath, limits: fixture.limits, fsImpl: fs, check() {} });
    const { job, uploadPath, jobPath } = makeJob(archive, store);
    fs.rmSync(fixture.installation.sourceDir, { recursive: true });
    expect(fs.existsSync(fixture.installation.sourceDir)).toBe(false);

    const outputRoot = privateDirectory(path.join(base, 'direct-installation-root'));
    const paths = {
      notesDir: privateDirectory(path.join(outputRoot, 'notes')),
      profileDir: privateDirectory(path.join(outputRoot, 'resident-profile-authority')),
      timelapseDir: privateDirectory(path.join(outputRoot, 'timelapse')),
      authorityDir: privateDirectory(path.join(outputRoot, 'sensor-authority')),
      installationStateDir: privateDirectory(path.join(outputRoot, 'evergreen-installation-state'))
    };
    privateDirectory(path.join(paths.notesDir, 'auth'));
    const historyRoot = privateDirectory(path.join(outputRoot, 'sensor-history'));
    const persisted = [];
    const persistJob = next => { Object.assign(job, next); writeRestoreJobRecord(jobPath, job); persisted.push(job.status); };
    const persistJobSafely = next => { try { persistJob(next); return null; } catch (error) { return error; } };
    const phases = [];
    const factory = createApplyContextFactory({ fsImpl: fs, DatabaseImpl: Database });
    const contextResult = await factory({ uploadPath, jobPath, restoreStagingDir: store, ...paths, job, point: fixture.point,
      limits: fixture.limits, check: phase => phases.push(phase), fs, Database, persistJob, persistJobSafely });

    expect(contextResult.mode).toBe('overwrite');
    expect(contextResult.context.restoreJobPaths).toBe(restoreJobPaths);
    expect(contextResult.context.persistJob).toBe(persistJob);
    expect(contextResult.context.persistJobSafely).toBe(persistJobSafely);
    expect(contextResult.context.recoveryPort.recoveryRoot).toBe(historyRoot);
    expect(contextResult.context.recoveryPort.protectedRoots).toEqual({ authorityDir: paths.authorityDir, notesDir: paths.notesDir,
      authDir: path.join(paths.notesDir, 'auth'), mediaDir: paths.timelapseDir });
    const applyResult = await writeRestoreJobFilesForApply({ job, mode: contextResult.mode,
      preview: contextResult.preview, incomingTerrariums: contextResult.incomingTerrariums, merged: contextResult.merged,
      existingRegistry: contextResult.existingRegistry, legacyPathRewrites: contextResult.legacyPathRewrites,
      resumedFilePaths: contextResult.resumedFilePaths, absentBaselinePaths: contextResult.absentBaselinePaths,
      context: contextResult.context });

    expect(applyResult.ok).toBe(true);
    expect(job.dlaPublished).toBe(true);
    expect(job.dlaCheckpoint.phase).toBe('published');
    expect(job.recoveryId).toMatch(/^[a-f0-9]{32}$/);
    expect(fs.existsSync(path.join(paths.notesDir, 'terrariums.json'))).toBe(true);
    expect(fs.existsSync(path.join(paths.notesDir, 'terra-1', 'enclosure_baseline.json'))).toBe(true);
    expect(fs.existsSync(path.join(historyRoot, job.recoveryId, TARGET_LEDGER_FILENAME))).toBe(true);
    expect(fs.readdirSync(paths.authorityDir)).toEqual([]);
    expect(fs.readdirSync(path.join(paths.notesDir, 'auth'))).toEqual([]);
    expect(persisted).toContain('applying');
    expect(phases).toContain('before-restore-registry-archive');
  // Real SQLite migration, DLA packing and durable fsync run under the full
  // four-worker Babel gate; this bounds the harness, not production deadlines.
  }, 60000);
});
