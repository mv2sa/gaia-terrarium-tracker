'use strict';

// Focused end-to-end coverage for the Project Blue Whale BW-02 upload-once restore job routes
// (`lib/restore-job-routes.js`, wired into routes/backup.js): the explicit-confirmation apply
// flow (POST /api/backup/restore/jobs/:id/apply), including its conflict/camera/registry-failure
// paths. Split out of the original combined restore-jobs route suite to keep each test file
// under the repository's 800-line soft cap; see tests/routes-backup-restore-jobs-upload-
// preview.test.js for upload/preview coverage and tests/routes-backup-restore-jobs-
// lifecycle.test.js for abort/GET/concurrency/crash-restart/TTL coverage. Mirrors
// tests/routes-backup-demo.test.js's and tests/routes-backup-file-backed.test.js's fixture usage
// so this suite never duplicates router-mounting boilerplate.

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreJobPaths, restoreLockPath, acquireRestoreLock } = require('../lib/restore-jobs');

const {
  fs,
  path,
  notesDir,
  cleanTestDir,
  resetFixtures,
  writeRegistry,
  loadRegistry,
  archiveFor,
  mountedBackup,
  sha256Hex
} = createRoutesBackupFixtures('temp_routes_backup_restore_jobs_apply');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

function uploadJob(client, buffer, filename = 'backup.zip') {
  return client.post('/api/backup/restore/jobs').attach('archive', buffer, filename);
}

async function uploadPreviewedJob(client, archive, { mode } = {}) {
  const upload = await uploadJob(client, archive.buffer);
  expect(upload.status).toBe(201);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send(mode ? { mode } : {});
  expect(preview.status).toBe(200);
  return { id: upload.body.id, sha256: upload.body.sha256, preview };
}

describe('POST /api/backup/restore/jobs/:id/apply (explicit confirmation + apply)', () => {
  test('status reports Apply during archive validation even before the first write or durable status change', async () => {
    const { buildRestorePreview } = require('../lib/restore-preview');
    let enter, finish, validating = false;
    const entered = new Promise(resolve => { enter = resolve; });
    const gate = new Promise(resolve => { finish = resolve; });
    const { client, router } = mountedBackup({ buildRestorePreview: async options => {
      if (validating) { enter(); await gate; }
      return buildRestorePreview(options);
    } });
    const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [
      { path: 'notes/primary/config.json', buffer: Buffer.from('{"restored":true}') }
    ] });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    const url = `/api/backup/restore/jobs/${id}`;
    validating = true;
    const pending = client.post(`${url}/apply`).send({ sha256, mode: 'overwrite' }).then(value => value);
    await entered;
    let status, result;
    try {
      expect(router.restoreJobs.get(id).status).toBe('previewed');
      status = await client.get(url);
    } finally { finish(); result = await pending; }
    expect(status.body).toMatchObject({ status: 'applying', files_written_count: 0 });
    expect(status.body.live_writes_performed).toBeUndefined();
    expect(result.status).toBe(200);
    expect((await client.get(url)).body).toMatchObject({ status: 'applied', files_written_count: 1 });
    expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'primary/config.json')))).toEqual({ restored: true });
  });

  test.each(['changed', 'missing', 'matching', 'changed under lock', 'missing under lock'])('restart checks a %s ordinary overwrite checkpoint before publishing more files', async state => {
    const config = 'notes/primary/config.json';
    const next = 'notes/primary/second.json';
    const archive = await archiveFor({
      terrariums: [loadRegistry().terrariums[0]],
      files: [config, next].map(name => ({ path: name, buffer: Buffer.from('{"image":"/old/p"}') }))
    });
    let writes = 0;
    const first = mountedBackup({ writeFileAtomic(target, bytes) {
      if (++writes === 2) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      fs.writeFileSync(target, bytes);
    } });
    const { id, sha256 } = await uploadPreviewedJob(first.client, archive);
    const apply = client => client.post(`/api/backup/restore/jobs/${id}/apply`).send({
      sha256, mode: 'overwrite', legacyPathRewrites: [{ from: '/old', to: '/new' }]
    });
    expect((await apply(first.client)).body.code).toBe('RESTORE_DISK_FULL');
    expect(first.router.restoreJobs.get(id).filesWritten).toEqual([config]);
    const target = path.join(notesDir, 'primary/config.json');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"image":"/new/p"}');
    if (state === 'changed') fs.writeFileSync(target, 'newer');
    if (state === 'missing') fs.unlinkSync(target);
    const writeFileAtomic = jest.fn((name, bytes) => fs.writeFileSync(name, bytes));
    const { client, router } = mountedBackup({ writeFileAtomic, lifecycleRestoreHooks: {
      withRestoreLocks(options, run) {
        if (state === 'changed under lock') fs.writeFileSync(target, 'newer');
        if (state === 'missing under lock') fs.unlinkSync(target);
        return run({ baselineLocksHeld: new Set(options.terrariumIds) });
      }
    } });
    if (state === 'matching') {
      fs.writeFileSync(target, '{"image":"/other/p"}');
      const altered = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({
        sha256, mode: 'overwrite', legacyPathRewrites: [{ from: '/old', to: '/other' }]
      });
      expect(altered.status).toBe(409);
      expect(writeFileAtomic).not.toHaveBeenCalled();
      fs.writeFileSync(target, '{"image":"/new/p"}');
    } else {
      expect(fs.existsSync(target)).toBe(state !== 'missing');
    }
    const result = await apply(client);
    if (state === 'matching') {
      expect(result.status).toBe(200);
      expect(result.body.legacy_path_corrections.map(c => c.file)).toEqual([config, next]);
      expect(writeFileAtomic).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(path.join(notesDir, 'primary/second.json'), 'utf8')).toBe('{"image":"/new/p"}');
      expect(router.restoreLockState.activeJobId).toBeNull();
    } else {
      expect(result.status).toBe(409);
      expect(result.body.file_conflicts).toEqual([config]);
      expect(writeFileAtomic).not.toHaveBeenCalled();
      expect(router.restoreJobs.get(id).status).toBe('interrupted');
      expect(router.restoreLockState.activeJobId).toBe(id);
      expect(fs.existsSync(target) && fs.readFileSync(target, 'utf8')).toBe(state.startsWith('changed') ? 'newer' : false);
    }
  });

  test('applies an additive restore using the staged upload, requiring the exact confirmed hash', async () => {
      const archive = await archiveFor({
        terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
        files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
      });
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        success: true,
        job_id: id,
        mode: 'additive',
        terrariums_created: ['restored'],
        files_written: ['notes/restored/config.json']
      });
      expect(fs.readFileSync(path.join(notesDir, 'restored', 'config.json'), 'utf8')).toBe('{"restored":true}');
      expect(router.restoreJobs.get(id).status).toBe('applied');
      expect(router.restoreLockState.activeJobId).toBeNull();
      const { restoreLockPath: buildLockPath } = require('../lib/restore-jobs');
      expect(fs.existsSync(buildLockPath(router.restoreStagingDir))).toBe(false);
  });

  test('applies an overwrite restore, updating an existing terrarium and its files', async () => {
      const archive = await archiveFor({
        terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true }],
        files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"overwrite":true}', 'utf8') }]
      });
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });

      expect(response.status).toBe(200);
      expect(response.body.terrariums_updated).toEqual(['primary']);
      expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'primary', 'config.json'), 'utf8'))).toEqual({ overwrite: true });
      expect(router.restoreJobs.get(id).status).toBe('applied');
  });

  test('fails closed when the apply-time conflict-check preview cannot be built (coded and uncoded errors)', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { buildRestorePreview: realBuildRestorePreview } = require('../lib/restore-preview');

    // A coded+status error from the apply-time preview is surfaced verbatim (not defaulted).
    let codedCalls = 0;
    const coded = mountedBackup({
      buildRestorePreview: async args => {
        codedCalls += 1;
        if (codedCalls >= 2) throw Object.assign(new Error('unsupported at apply'), { code: 'UNSUPPORTED_MANIFEST', status: 422 });
        return realBuildRestorePreview(args);
      }
    });
    const codedJob = await uploadPreviewedJob(coded.client, archive);
    const codedResponse = await coded.client.post(`/api/backup/restore/jobs/${codedJob.id}/apply`).send({ sha256: codedJob.sha256, mode: 'additive' });
    expect(codedResponse.status).toBe(422);
    expect(codedResponse.body.code).toBe('UNSUPPORTED_MANIFEST');
    expect(coded.router.restoreJobs.get(codedJob.id).status).toBe('failed');
    const settled = await coded.client.get(`/api/backup/restore/jobs/${codedJob.id}`);
    expect(settled.body).toMatchObject({ status: 'failed', files_written_count: 0, live_writes_performed: false });

    // A plain error falls back to 400 / RESTORE_APPLY_FAILED.
    let plainCalls = 0;
    const plain = mountedBackup({
      buildRestorePreview: async args => {
        plainCalls += 1;
        if (plainCalls >= 2) throw new Error('preview unavailable at apply');
        return realBuildRestorePreview(args);
      }
    });
    const plainJob = await uploadPreviewedJob(plain.client, archive);
    const plainResponse = await plain.client.post(`/api/backup/restore/jobs/${plainJob.id}/apply`).send({ sha256: plainJob.sha256, mode: 'additive' });
    expect(plainResponse.status).toBe(400);
    expect(plainResponse.body.code).toBe('RESTORE_APPLY_FAILED');
    expect(plain.router.restoreJobs.get(plainJob.id).status).toBe('failed');
  });

  test('rejects applying before the mandatory preview', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client } = mountedBackup();
      const upload = await uploadJob(client, archive.buffer);

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256, mode: 'additive' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_PREVIEW_REQUIRED');
  });

  test('resumes a legacy non-interrupted job without snapshots when it cannot write baseline JSON', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    delete router.restoreJobs.get(id).baselineJsonSnapshots;

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  test('resumes a legacy interrupted job without snapshots when it cannot write baseline JSON', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    const job = router.restoreJobs.get(id);
    delete job.baselineJsonSnapshots;
    job.status = 'interrupted';

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  test.each([
    ['previewed', 'RESTORE_JOB_REPREVIEW_REQUIRED'],
    ['interrupted', 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED']
  ])('fails closed for a legacy %s job that can write baseline JSON', async (status, code) => {
    const archive = await archiveFor({ files: [{ path: 'notes/restored/enclosure_baseline.json', buffer: Buffer.from('{"generation":2}') }] });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });
    const job = router.restoreJobs.get(id); delete job.baselineJsonSnapshots; job.status = status;

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe(code);
  });

  test('keeps an interrupted legacy baseline job abort-required after re-previewing', async () => {
    const archive = await archiveFor({
      files: [{ path: 'notes/restored/enclosure_baseline.json', buffer: Buffer.from('{"generation":2}') }]
    });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });
    const job = router.restoreJobs.get(id);
    delete job.baselineJsonSnapshots;
    job.status = 'interrupted';

    const preview = await client.post(`/api/backup/restore/jobs/${id}/preview`).send({});
    expect(preview.status).toBe(200);
    expect(preview.body.status).toBe('interrupted');
    expect(router.restoreJobs.get(id).baselineJsonSnapshots).toBeUndefined();

    const apply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(apply.status).toBe(409);
    expect(apply.body.code).toBe('RESTORE_JOB_RECOVERY_ABORT_REQUIRED');
  });

  test('rejects an invalid restore mode before touching the lock or filesystem', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'replace' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('UNSUPPORTED_RESTORE_MODE');
  });

  test('rejects apply with a missing or wrong sha256 confirmation without ever reading the archive', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client } = mountedBackup();
      const { id } = await uploadPreviewedJob(client, archive);

      const missing = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ mode: 'additive' });
      expect(missing.status).toBe(409);
      expect(missing.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');

      const wrong = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: '0'.repeat(64), mode: 'additive' });
      expect(wrong.status).toBe(409);
      expect(wrong.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
  });

  test('marks the job failed and reports 410 when the staged upload has gone missing by apply time', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      const { uploadPath } = restoreJobPaths(router.restoreStagingDir, id);
      fs.unlinkSync(uploadPath);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(410);
      expect(response.body.code).toBe('RESTORE_JOB_UPLOAD_MISSING');
      expect(router.restoreJobs.get(id).status).toBe('failed');
      expect(router.restoreLockState.activeJobId).toBeNull();
  });

  test('rejects a second concurrent apply request for the SAME job that arrives while one is already in flight', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      router.restoreApplyInFlight.add(id);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_APPLY_IN_PROGRESS');
  });

  test('fails closed with a visible RESTORE_APPLY_FAILED response (never hangs) when acquiring the lock rejects for a reason other than RestoreLockedError', async () => {
      // acquireRestoreLock (lib/restore-jobs.js) is wired via routes/backup.js's own top-level
      // require, not through mountedBackup()'s overridable deps, so this failure is simulated by
      // spying on the real, shared `fs` module (require('fs') is a Node singleton) narrowly
      // targeted at THIS job's own lock file path, rather than via a dependency override.
      const archive = await archiveFor({ files: [], terrariums: [] });
      const logger = { error: jest.fn() };
      const { client, router } = mountedBackup({ logger });
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      const lockFilePath = restoreLockPath(router.restoreStagingDir);
      const realFs = require('fs');
      const originalReadFileSync = realFs.readFileSync;
      const corruption = new Error('EIO: i/o error reading lock file');
      corruption.code = 'EIO';
      const spy = jest.spyOn(realFs, 'readFileSync').mockImplementation((filePath, ...rest) => {
        if (filePath === lockFilePath) throw corruption;
        return originalReadFileSync.call(realFs, filePath, ...rest);
      });

      try {
        const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

        expect(response.status).toBe(500);
        expect(response.body.code).toBe('RESTORE_APPLY_FAILED');
        expect(router.restoreJobs.get(id).status).toBe('failed');
        expect(router.restoreLockState.activeJobId).toBeNull();
        expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Unexpected failure while applying restore job:', corruption.message);
      } finally {
        spy.mockRestore();
      }
  });

  test('detects a hash-swap of the staged file on disk between preview and apply, failing closed and releasing the lock', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      const { uploadPath } = restoreJobPaths(router.restoreStagingDir, id);
      fs.writeFileSync(uploadPath, 'swapped bytes after preview');

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
      expect(router.restoreJobs.get(id).status).toBe('failed');
      expect(router.restoreLockState.activeJobId).toBeNull();
  });

  test('rejects resubmitting apply under a different mode than the one already recorded', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      const first = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(first.status).toBe(200);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_MODE_MISMATCH');
  });

  test('replays an idempotent cached result for a double-apply of an already-applied job, without recomputing', async () => {
      const archive = await archiveFor({
        terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
        files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
      });
      const { client } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      const first = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(first.status).toBe(200);

      const replay = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(replay.status).toBe(200);
      expect(replay.body.idempotent_replay).toBe(true);
      expect(replay.body.terrariums_created).toEqual(['restored']);
  });

  test('completion-only persists an applied job with pending completion', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    const first = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(first.status).toBe(200);
    const job = router.restoreJobs.get(id);
    job.completionPersistPending = true;
    const lockPath = restoreLockPath(router.restoreStagingDir);
    acquireRestoreLock(lockPath, id);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`)
      .send({ sha256, mode: 'additive', completion_only: true });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, idempotent_replay: true });
    expect(job.completionPersistPending).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(restoreJobPaths(router.restoreStagingDir, id).recordPath, 'utf8')).status).toBe('applied');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test.each(['interrupted', 'previewed', 'uploaded'])('completion-only refuses %s without writes or lock release', async status => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}') }]
    });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    router.restoreJobs.get(id).status = status;
    const lockPath = restoreLockPath(router.restoreStagingDir);
    acquireRestoreLock(lockPath, id);
    const lock = fs.readFileSync(lockPath);
    const { recordPath, uploadPath } = restoreJobPaths(router.restoreStagingDir, id);
    const record = fs.readFileSync(recordPath);
    const upload = fs.readFileSync(uploadPath);
    const writeSpy = jest.spyOn(fs, 'writeFileSync');
    const renameSpy = jest.spyOn(fs, 'renameSync');
    try {
      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`)
        .send({ sha256, mode: 'additive', completion_only: true });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_NOT_APPLIED');
      expect(writeSpy).not.toHaveBeenCalled();
      expect(renameSpy).not.toHaveBeenCalled();
      expect(fs.readFileSync(lockPath)).toEqual(lock);
      expect(fs.readFileSync(recordPath)).toEqual(record);
      expect(fs.readFileSync(uploadPath)).toEqual(upload);
      expect(fs.existsSync(path.join(notesDir, 'restored', 'config.json'))).toBe(false);
    } finally {
      writeSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  test('rejects non-boolean completion-only flags', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`)
      .send({ sha256, mode: 'additive', completion_only: 'true' });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'Invalid completion_only flag.', code: 'UNSUPPORTED_RESTORE_MODE' });
  });

  test('rejects apply on an aborted job', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      await client.post(`/api/backup/restore/jobs/${id}/abort`);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(410);
      expect(response.body.code).toBe('RESTORE_JOB_ABORTED');
  });

  test('returns 404 for an unknown job id', async () => {
      const { client } = mountedBackup();
      const response = await client.post('/api/backup/restore/jobs/does-not-exist/apply').send({ sha256: 'x', mode: 'additive' });
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('RESTORE_JOB_NOT_FOUND');
  });
});
