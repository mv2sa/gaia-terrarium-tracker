'use strict';

// Focused end-to-end coverage for the Project Blue Whale BW-01 file-backed export *job*
// lifecycle wired into routes/backup.js: queueing/active/ready/download/not-found state
// transitions, TTL sweep retry-on-failure semantics (including scratch-directory cleanup),
// disk-full classification, restart/orphan sweeping, and staging-directory safety (lexical and
// symlink-realpath rejection, including via an explicit env override). The synchronous
// /api/backup/export route and restore preview/apply live in tests/routes-backup-demo.test.js;
// both files share their fixture setup via tests/routes-backup-demo-fixtures.js so neither
// duplicates the router-mounting boilerplate.

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const {
  fs,
  path,
  testDir,
  notesDir,
  cleanTestDir,
  resetFixtures,
  binaryParser,
  backupDeps,
  fakeArchiveToFile,
  mountedBackup,
  createBackupRouter,
  resolveExportStagingDir,
  exportJobFilePaths,
  BackupExportDiskFullError
} = createRoutesBackupFixtures('temp_routes_backup_file_backed');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

describe('backup route factory (Blue Whale BW-01 file-backed export jobs)', () => {
  test.each(['absent', 'empty'])('real %s HTTP export job defaults to full V2 and retains stored disabled-capability photos', async body => {
    const { createBackupArchiveToFile } = require('../lib/backup-export');
    const { readBackupManifest } = require('../lib/restore-preview');
    const { readZipEntryBuffer } = require('../lib/archive-helper');
    const snapshotProvider = jest.fn(() => { throw new Error('held authority must not be read'); });
    const scheduled = [];
    const { client, router } = mountedBackup({ createBackupArchiveToFile, setImmediateFn: fn => scheduled.push(fn), sensorRecoveryConfig: { archiveEnabled: true, sourceOperational: true, recoveryPort: {}, snapshotProvider } });
    const req = client.post('/api/backup/export/jobs');
    const queued = await (body === 'empty' ? req.send({}) : req);
    expect(queued.status).toBe(202);
    expect(queued.body).toMatchObject({ archive_scope: 'selective', selection: { terrariums: ['camera-off', 'primary'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] } });
    expect(queued.body.omissions).toBeUndefined();
    await scheduled[0]();
    const ready = await client.get(`/api/backup/export/jobs/${queued.body.job_id}`);
    expect(ready.body).toMatchObject({ status: 'ready', archive_scope: 'selective', selection: queued.body.selection });
    const job = router.backupExportJobs.get(queued.body.job_id);
    const manifest = await readBackupManifest(job.path, { sensorAuthorityArchiveEnabled: true });
    expect(manifest).toMatchObject({ version: 2, archive_scope: 'selective', selection: queued.body.selection });
    expect(ready.body.omissions).toEqual(manifest.omissions);
    expect(ready.body.categories).toEqual(manifest.categories);
    expect(ready.body.counts.files_processed).toBe(manifest.files.length);
    const download = await client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`).buffer(true).parse(binaryParser);
    expect(download.status).toBe(200);
    expect(await readZipEntryBuffer(download.body, 'notes/camera-off/photos/excluded.jpg')).toEqual(Buffer.from('secret photo'));
    expect(snapshotProvider).not.toHaveBeenCalled();
  });

  test('empty HTTP registry explicitly rejects default jobs', async () => {
    const { client } = mountedBackup({ loadRegistry: () => ({ terrariums: [] }) });
    const response = await client.post('/api/backup/export/jobs');
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('BACKUP_SELECTION_EMPTY_REGISTRY');
  });

  test('runs export jobs through active, ready, download, TTL cleanup, and not-found states', async () => {
    const scheduled = [];
    let now = 1000;
    const createArchive = jest.fn(async ({ onProgress, destPath, selectionPlan }) => {
      onProgress();
      onProgress({ phase: 'scanning', filesProcessed: -1, filesTotal: -2, bytesProcessed: -3, bytesTotal: -4, currentItem: '', excludedRoots: 'bad' });
      onProgress({ phase: 'hashing', filesProcessed: 1, filesTotal: 2, bytesProcessed: 3, bytesTotal: 4, currentItem: '/private/root', excludedRoots: [{ root: '../secret', reason: 7 }, { root: 'staging_photos/', reason: 'staging-photos' }] });
      onProgress({ phase: 'archiving', filesProcessed: 2, filesTotal: 2, bytesProcessed: 5, bytesTotal: 5, currentItem: 'backup-manifest.json', excludedRoots: [{ root: 'C:\\private', reason: 'drive' }] });
      onProgress({ phase: 'queued', filesProcessed: 2, filesTotal: 2, bytesProcessed: 5, bytesTotal: 5, currentItem: 'notes/primary/config.json', excludedRoots: [{ root: 'safe-root', reason: 'safe' }] });
      onProgress({ phase: 'ready', filesProcessed: 3, filesTotal: 3, bytesProcessed: 9, bytesTotal: 9, currentItem: 'raw-secret', excludedRoots: [{ root: '', reason: null }] });
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, 'job-zip');
      return { path: destPath, size: Buffer.byteLength('job-zip'), sha256: 'a'.repeat(64),
        manifest: { version: 2, archive_scope: 'selective', selection: selectionPlan } };
    });
    const env = {};
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      env,
      nowFn: () => now
    });

    router.backupExportState.activeJobId = 'missing-job';
    const started = await client.post('/api/backup/export/jobs').send({});
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({
      job_id: '00000000-0000-4000-8000-000000000001',
      status: 'queued',
      phase: 'queued',
      current_item: null,
      error: null
    });

    const rejected = await client.post('/api/backup/export/jobs').send({});
    expect(rejected.status).toBe(409);
    expect(rejected.body).toMatchObject({
      code: 'BACKUP_EXPORT_JOB_ACTIVE',
      active_job_id: started.body.job_id
    });

    const missingStatus = await client.get('/api/backup/export/jobs/missing');
    expect(missingStatus.status).toBe(404);
    const missingDownload = await client.get('/api/backup/export/jobs/missing/download');
    expect(missingDownload.status).toBe(404);
    const notReady = await client.get(`/api/backup/export/jobs/${started.body.job_id}/download`);
    expect(notReady.status).toBe(409);
    expect(notReady.body.job.status).toBe('queued');

    now = 1100;
    await scheduled[0]();
    const ready = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      status: 'ready',
      phase: 'ready',
      bytes: expect.objectContaining({ archive: Buffer.byteLength('job-zip') }),
      excluded_roots: [{ root: '[redacted]', reason: 'excluded' }]
    });
    expect(JSON.stringify(ready.body)).not.toContain(notesDir);

    const download = await client.get(`/api/backup/export/jobs/${started.body.job_id}/download`).buffer(true).parse(binaryParser);
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toContain('application/zip');
    expect(download.headers['x-backup-sha256']).toBe('a'.repeat(64));
    expect(download.body.toString('utf8')).toBe('job-zip');

    const afterDownload = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(afterDownload.body.phase).toBe('downloaded');
    const secondDownload = await client.get(`/api/backup/export/jobs/${started.body.job_id}/download`);
    expect(secondDownload.status).toBe(409);

    router.backupExportState.activeJobId = started.body.job_id;
    env.BACKUP_EXPORT_JOB_TTL_MS = '0';
    now = 1200;
    const readyJobPath = router.backupExportJobs.get(started.body.job_id).path;
    expect(fs.existsSync(readyJobPath)).toBe(true);
    router.cleanupBackupExportJobs();
    const expired = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(expired.status).toBe(404);
    expect(router.backupExportJobs.has(started.body.job_id)).toBe(false);
    expect(fs.existsSync(readyJobPath)).toBe(false);
  });

  test('surfaces a distinct error when the ready archive cannot be streamed, before or after headers are sent', async () => {
    const { PassThrough } = require('stream');
    let mode = 'before-headers';
    const fakeFs = {
      ...fs,
      createReadStream: (...args) => {
        if (mode === 'real') return fs.createReadStream(...args);
        const stream = new PassThrough();
        if (mode === 'before-headers') {
          process.nextTick(() => stream.emit('error', new Error('disk read failed')));
        } else {
          // Write some bytes first and defer the failure past pipe()'s own flush of that data,
          // so headers/body have genuinely started flowing before the stream errors -- exercising
          // the res.headersSent branch (res.destroy) instead of the pre-flush 500 JSON branch.
          stream.write('partial-bytes');
          setImmediate(() => stream.emit('error', new Error('disk read failed')));
        }
        return stream;
      }
    };
    const createArchive = fakeArchiveToFile('job-zip', 'c'.repeat(64));
    const { client } = mountedBackup({
      fs: fakeFs,
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => fn()
    });

    const beforeHeaders = await client.post('/api/backup/export/jobs').send({});
    const failedBeforeHeaders = await client.get(`/api/backup/export/jobs/${beforeHeaders.body.job_id}/download`);
    expect(failedBeforeHeaders.status).toBe(500);
    expect(failedBeforeHeaders.body).toEqual({ error: 'Failed to read backup export archive.', code: 'BACKUP_EXPORT_DOWNLOAD_FAILED' });

    mode = 'after-headers';
    const afterHeaders = await client.post('/api/backup/export/jobs').send({});
    // Headers (and some body bytes) were already flushed, so the response can only be aborted --
    // supertest/superagent surfaces this as a rejected request rather than a clean HTTP response.
    await expect(client.get(`/api/backup/export/jobs/${afterHeaders.body.job_id}/download`)).rejects.toThrow();
  });

  test('handles export job runners when queued state disappears or active ownership changed', async () => {
    const scheduled = [];
    const createArchive = fakeArchiveToFile('ok', 'b'.repeat(64));
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); }
    });

    const abandoned = await client.post('/api/backup/export/jobs').send({});
    router.backupExportJobs.delete(abandoned.body.job_id);
    await scheduled.shift()();
    expect(createArchive).not.toHaveBeenCalled();
    expect(router.backupExportState.activeJobId).toBe(abandoned.body.job_id);

    router.backupExportState.activeJobId = null;
    const external = await client.post('/api/backup/export/jobs').send({});
    router.backupExportState.activeJobId = 'external-owner';
    await scheduled.shift()();
    expect(createArchive).toHaveBeenCalledTimes(1);
    expect(router.backupExportState.activeJobId).toBe('external-owner');
    const status = await client.get(`/api/backup/export/jobs/${external.body.job_id}`);
    expect(status.body.phase).toBe('ready');

    router.backupExportJobs.set('stale-unowned', { phase: 'downloaded', finishedAt: 0 });
    router.backupExportState.activeJobId = null;
    router.cleanupBackupExportJobs(20 * 60 * 1000);
    expect(router.backupExportJobs.has('stale-unowned')).toBe(false);
  });

  test('keeps active jobs through cleanup and exposes failed jobs without private paths', async () => {
    const scheduled = [];
    const logger = { error: jest.fn() };
    const env = {};
    const createArchive = jest.fn(async () => {
      throw new Error(`${notesDir}/primary/config.json cannot be read`);
    });
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      logger,
      env
    });

    const started = await client.post('/api/backup/export/jobs').send({});
    router.cleanupBackupExportJobs();
    expect(router.backupExportJobs.has(started.body.job_id)).toBe(true);

    await scheduled[0]();
    const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(status.body).toMatchObject({
      status: 'failed',
      phase: 'failed',
      error: { code: 'BACKUP_EXPORT_FAILED', message: 'Failed to create backup archive.' }
    });
    expect(JSON.stringify(status.body)).not.toContain(notesDir);
    expect(logger.error).toHaveBeenCalledWith('[backup/export/jobs] Failed to create backup archive:', expect.stringContaining('cannot be read'));
  });

  test('classifies a disk-full failure distinctly from other export job errors', async () => {
    const scheduled = [];
    const logger = { error: jest.fn() };
    const createArchive = jest.fn(async () => {
      throw new BackupExportDiskFullError('no space left on device');
    });
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      logger
    });

    const started = await client.post('/api/backup/export/jobs').send({});
    await scheduled[0]();
    const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(status.body).toMatchObject({
      status: 'failed',
      phase: 'failed',
      error: { code: 'BACKUP_EXPORT_DISK_FULL', message: 'Backup export failed because the disk is full.' }
    });
    expect(router.backupExportJobs.get(started.body.job_id).path).toBeNull();
  });

  test('retries on the next tick (without escaping or deleting the job entry) when the TTL sweep cannot delete a stale ready archive', async () => {
    const scheduled = [];
    const logger = { error: jest.fn() };
    let now = 1000;
    const createArchive = fakeArchiveToFile('job-zip', 'd'.repeat(64));
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      logger,
      nowFn: () => now
    });

    const started = await client.post('/api/backup/export/jobs').send({});
    await scheduled[0]();
    const readyJobPath = router.backupExportJobs.get(started.body.job_id).path;
    // Replace the ready archive with a directory at the same path, so the TTL sweep's own
    // unlinkExportJobFile(job.path) fails with a real (non-ENOENT) error instead of succeeding.
    fs.rmSync(readyJobPath, { force: true });
    fs.mkdirSync(readyJobPath);

    now = 1_000_000_000;
    router.cleanupBackupExportJobs();

    expect(logger.error).toHaveBeenCalledWith(
      '[backup/export/jobs] Failed to delete a stale export archive:',
      expect.stringContaining('EISDIR')
    );
    // The job entry (and its path) must be kept -- not deleted -- so the next timer tick retries
    // the same unlink instead of silently abandoning a file that is still on disk with no other
    // reference to it.
    expect(router.backupExportJobs.has(started.body.job_id)).toBe(true);
    expect(router.backupExportJobs.get(started.body.job_id).path).toBe(readyJobPath);

    // Once the offending path is actually removable, the next tick's retry succeeds and the job
    // entry is finally deleted.
    fs.rmSync(readyJobPath, { recursive: true, force: true });
    fs.writeFileSync(readyJobPath, 'job-zip');
    router.cleanupBackupExportJobs();
    expect(router.backupExportJobs.has(started.body.job_id)).toBe(false);
    fs.rmSync(readyJobPath, { force: true });
  });

  test('cleans up both tmp and ready export artifacts on job failure, logging (without escaping) when an artifact cleanup itself fails', async () => {
    const scheduled = [];
    const logger = { error: jest.fn() };
    const createArchive = jest.fn(async () => {
      throw new Error('archive build blew up');
    });
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      logger
    });

    const started = await client.post('/api/backup/export/jobs').send({});
    const { tmpPath, readyPath } = exportJobFilePaths(router.backupExportStagingDir, started.body.job_id);
    // Both artifact paths already exist as directories (simulating leftover state), so
    // cleanupFailedExportJobArtifacts' own unlink attempts on each fail with a real error.
    fs.mkdirSync(tmpPath, { recursive: true });
    fs.mkdirSync(readyPath, { recursive: true });

    await scheduled[0]();

    expect(logger.error).toHaveBeenCalledWith(
      '[backup/export/jobs] Failed to clean up an export artifact after a failed job:',
      expect.stringContaining('EISDIR')
    );
    expect(logger.error).toHaveBeenCalledTimes(3); // one "failed to create" + one per artifact cleanup failure
    const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(status.body.status).toBe('failed');
    fs.rmSync(tmpPath, { recursive: true, force: true });
    fs.rmSync(readyPath, { recursive: true, force: true });
  });

  test('cleans up a failed job\'s private scratch directory too', async () => {
    const scheduled = [];
    const createArchive = jest.fn(async ({ scratchDir }) => {
      fs.mkdirSync(scratchDir, { recursive: true });
      fs.writeFileSync(path.join(scratchDir, '000001.part'), 'leftover staged bytes');
      // Simulates createBackupArchiveToFile()'s real contract: this job's own attempt to remove
      // the scratch directory it just created has already failed (so it may still be on disk),
      // which is exactly -- and the only -- condition under which the real implementation
      // annotates the thrown error, authorizing the router to retry removing it.
      const err = new Error('archive build blew up after staging');
      err.backupExportOwnedScratchDir = scratchDir;
      throw err;
    });
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); }
    });

    const started = await client.post('/api/backup/export/jobs').send({});
    const { scratchDir } = exportJobFilePaths(router.backupExportStagingDir, started.body.job_id);

    await scheduled[0]();

    expect(fs.existsSync(scratchDir)).toBe(false);
    const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(status.body.status).toBe('failed');
  });

  test('never deletes a scratch directory this job never owned, even across repeated TTL retries', async () => {
    const scheduled = [];
    const logger = { error: jest.fn() };
    let now = 1000;
    const createArchive = jest.fn(async ({ scratchDir }) => {
      // Simulates ensureExportScratchDir() refusing to create scratchDir because it is already
      // occupied (a pre-existing directory, or one an attacker planted at a predictable path):
      // this job never owns that path, so the real implementation never annotates the thrown
      // error with it.
      throw new Error(`EEXIST: file already exists, mkdir '${scratchDir}'`);
    });
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      logger,
      nowFn: () => now
    });

    const started = await client.post('/api/backup/export/jobs').send({});
    const { scratchDir } = exportJobFilePaths(router.backupExportStagingDir, started.body.job_id);
    fs.mkdirSync(scratchDir, { recursive: true });
    const foreignFile = path.join(scratchDir, 'not-mine.txt');
    fs.writeFileSync(foreignFile, 'unrelated private data');

    await scheduled[0]();
    const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
    expect(status.body.status).toBe('failed');
    expect(fs.existsSync(foreignFile)).toBe(true);

    // Repeated TTL sweeps -- including well past the job's TTL -- must never touch it either.
    now = 1_000_000_000;
    router.cleanupBackupExportJobs();
    router.cleanupBackupExportJobs();
    expect(fs.existsSync(foreignFile)).toBe(true);
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe('unrelated private data');
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  test('logs (without escaping or blocking terminal failed status) when a failed job\'s scratch directory cannot be removed, then retries it to completion on a later tick', async () => {
    const scheduled = [];
    const logger = { error: jest.fn() };
    let stagingDir;
    let now = 1000;
    const createArchive = jest.fn(async ({ scratchDir }) => {
      fs.mkdirSync(scratchDir, { recursive: true });
      // Lock the staging directory (scratchDir's parent) only after the scratch directory was
      // actually created, so this failure is specific to removeScratchDir()'s later cleanup, not
      // to the mock's own setup.
      fs.chmodSync(stagingDir, 0o500);
      const err = new Error('archive build blew up after staging');
      err.backupExportOwnedScratchDir = scratchDir;
      throw err;
    });
    const { client, router } = mountedBackup({
      createBackupArchiveToFile: createArchive,
      setImmediateFn: fn => { scheduled.push(fn); },
      logger,
      nowFn: () => now
    });
    stagingDir = router.backupExportStagingDir;

    const started = await client.post('/api/backup/export/jobs').send({});
    const { scratchDir } = exportJobFilePaths(stagingDir, started.body.job_id);

    try {
      await scheduled[0]();

      expect(logger.error).toHaveBeenCalledWith(
        '[backup/export/jobs] Failed to clean up an export job scratch directory after a failed job:',
        expect.stringContaining('EACCES')
      );
      // A cleanup failure must never prevent the job from reaching terminal 'failed' status.
      const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
      expect(status.body.status).toBe('failed');

      // The still-failing scratch cleanup must keep the job entry (and its own pending-cleanup
      // reference to that path) alive across TTL sweeps -- while the staging directory remains
      // locked, a retry still fails, so nothing is deleted, and there is no other record of an
      // unremoved scratch directory to retry from.
      now = 1_000_000_000;
      router.cleanupBackupExportJobs();
      expect(router.backupExportJobs.has(started.body.job_id)).toBe(true);
      expect(fs.existsSync(scratchDir)).toBe(true);
    } finally {
      fs.chmodSync(stagingDir, 0o700);
    }

    // Once the underlying condition clears, the very next retry finishes the job off entirely.
    router.cleanupBackupExportJobs();
    expect(router.backupExportJobs.has(started.body.job_id)).toBe(false);
    expect(fs.existsSync(scratchDir)).toBe(false);
  });


  test('logs the scheduled TTL cleanup timer\'s own failures without crashing the process', () => {
    // routes/backup.js registers two sibling TTL timers -- the export queue's (BW-01) and the
    // Blue Whale BW-02 restore job queue's -- via the same injected setIntervalFn, in that order.
    // Only the FIRST registered callback is the export queue's own cleanup tick; capture that one
    // specifically so this assertion keeps exercising exactly the export cleanup failure path it
    // always has, regardless of the sibling restore timer's own (unrelated, non-throwing) tick.
    let tick;
    const logger = { error: jest.fn() };
    const brokenJobs = new Map();
    brokenJobs.entries = () => { throw new Error('jobs map is broken'); };
    createBackupRouter(backupDeps({
      setIntervalFn: jest.fn(fn => { if (!tick) tick = fn; return { unref: jest.fn() }; }),
      backupExportJobs: brokenJobs,
      logger
    }));

    expect(() => tick()).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith(
      '[backup/export/jobs] Scheduled export job cleanup failed:',
      'jobs map is broken'
    );
  });

  test('creates cleanup timers whether unref is available or not', () => {
    const withUnref = backupDeps({
      setIntervalFn: jest.fn(fn => {
        fn();
        return { unref: jest.fn() };
      })
    });
    const routerWithUnref = createBackupRouter(withUnref);
    // One timer for the BW-01 export job queue, one sibling timer for the BW-02 restore job queue.
    expect(withUnref.setIntervalFn).toHaveBeenCalledTimes(2);
    expect(routerWithUnref.backupExportCleanupTimer.unref).toHaveBeenCalledTimes(1);
    expect(routerWithUnref.restoreJobCleanupTimer.unref).toHaveBeenCalledTimes(1);

    const withoutUnref = backupDeps({ setIntervalFn: jest.fn(() => ({})) });
    const routerWithoutUnref = createBackupRouter(withoutUnref);
    expect(routerWithoutUnref.backupExportCleanupTimer).toEqual({});
    expect(routerWithoutUnref.restoreJobCleanupTimer).toEqual({});
  });

  test('defaults the export staging dir to a notesDir sibling, honors an env override, and sweeps orphans (files and scratch dirs) on construction', () => {
    const defaultRouter = createBackupRouter(backupDeps());
    expect(defaultRouter.backupExportStagingDir).toBe(resolveExportStagingDir({ env: {}, notesDir }));
    expect(fs.existsSync(defaultRouter.backupExportStagingDir)).toBe(true);
    expect(fs.statSync(defaultRouter.backupExportStagingDir).mode & 0o777).toBe(0o700);

    const orphanPath = path.join(defaultRouter.backupExportStagingDir, 'backup-export-orphan-from-a-crash.zip');
    fs.writeFileSync(orphanPath, 'leftover');
    const orphanScratchDir = path.join(defaultRouter.backupExportStagingDir, 'backup-export-orphan-job.d');
    fs.mkdirSync(orphanScratchDir, { recursive: true });
    fs.writeFileSync(path.join(orphanScratchDir, '000001.part'), 'leftover-bytes');
    expect(fs.existsSync(orphanPath)).toBe(true);
    expect(fs.existsSync(orphanScratchDir)).toBe(true);
    createBackupRouter(backupDeps()); // simulates a process restart re-constructing the router
    expect(fs.existsSync(orphanPath)).toBe(false);
    expect(fs.existsSync(orphanScratchDir)).toBe(false);

    const overrideDir = path.join(testDir, 'custom-export-staging');
    const overrideRouter = createBackupRouter(backupDeps({ env: { BACKUP_EXPORT_STAGING_DIR: overrideDir } }));
    expect(overrideRouter.backupExportStagingDir).toBe(overrideDir);
    expect(fs.existsSync(overrideDir)).toBe(true);
  });

  test('rejects an export staging directory lexically equal to or inside notesDir, even via an explicit override', () => {
    expect(() => createBackupRouter(backupDeps({ env: { BACKUP_EXPORT_STAGING_DIR: notesDir } })))
      .toThrow(/must not be NOTES_DIR/);
    const nestedInsideNotes = path.join(notesDir, 'backup-export-staging');
    expect(() => createBackupRouter(backupDeps({ env: { BACKUP_EXPORT_STAGING_DIR: nestedInsideNotes } })))
      .toThrow(/must not be NOTES_DIR/);
  });

  test('rejects an export staging directory that only resolves inside notesDir via a symlink, even via an explicit override', () => {
    const insideNotes = path.join(notesDir, 'nested-target');
    fs.mkdirSync(insideNotes, { recursive: true });
    const stagingLink = path.join(testDir, 'staging-symlink');
    fs.rmSync(stagingLink, { force: true });
    fs.symlinkSync(insideNotes, stagingLink, 'dir');
    try {
      expect(() => createBackupRouter(backupDeps({ env: { BACKUP_EXPORT_STAGING_DIR: stagingLink } })))
        .toThrow(/resolves \(via symlink\)/);
    } finally {
      fs.rmSync(stagingLink, { force: true });
    }
  });

});
