'use strict';

// Focused end-to-end coverage for the Project Blue Whale BW-02 upload-once restore job routes
// (`lib/restore-job-routes.js`, wired into routes/backup.js): upload staging and the mandatory
// preview gate (POST /api/backup/restore/jobs and .../:id/preview). Split out of the original
// combined restore-jobs route suite to keep each test file under the repository's 800-line
// soft cap; see tests/routes-backup-restore-jobs-apply.test.js and
// tests/routes-backup-restore-jobs-lifecycle.test.js for the apply/abort/GET/concurrency/
// crash-restart/TTL coverage. Mirrors tests/routes-backup-demo.test.js's and
// tests/routes-backup-file-backed.test.js's fixture usage so this suite never duplicates router-
// mounting boilerplate.

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreJobPaths } = require('../lib/restore-jobs');

const {
  fs,
  path,
  testDir,
  notesDir,
  cleanTestDir,
  resetFixtures,
  archiveFor,
  mountedBackup,
  sha256Hex
} = createRoutesBackupFixtures('temp_routes_backup_restore_jobs_upload_preview');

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

describe('POST /api/backup/restore/jobs (upload-once staging)', () => {
  test('stages an uploaded archive exactly once and returns its immutable id/sha256/size', async () => {
    const archive = await archiveFor({
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const { client, router } = mountedBackup();

    const response = await uploadJob(client, archive.buffer);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      status: 'uploaded',
      sha256: sha256Hex(archive.buffer),
      size: archive.buffer.length,
      mode: null,
      files_written_count: 0
    });
    expect(response.body.id).toMatch(/^[a-f0-9-]+$/);
    expect(router.restoreJobs.get(response.body.id)).toBeTruthy();
    const { uploadPath, recordPath } = restoreJobPaths(router.restoreStagingDir, response.body.id);
    expect(fs.existsSync(uploadPath)).toBe(true);
    expect(fs.existsSync(recordPath)).toBe(true);
    expect((fs.statSync(uploadPath).mode & 0o777)).toBe(0o600);
    expect((fs.statSync(router.restoreStagingDir).mode & 0o777)).toBe(0o700);
  });

  test('rejects a request with no archive file attached', async () => {
    const { client } = mountedBackup();
    const response = await client.post('/api/backup/restore/jobs').send({});
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('RESTORE_JOB_UPLOAD_MISSING');
  });

  test('reports disk-full distinctly at upload time via the injectable storage engine', async () => {
    const diskFullStorage = {
      _handleFile(req, file, cb) {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'RESTORE_DISK_FULL';
        cb(err);
      },
      _removeFile(req, file, cb) {
        cb(null);
      }
    };
    const { createRestoreJobUploadMiddleware } = require('../lib/restore-jobs');
    const { client, router } = mountedBackup({
      parseRestoreJobUpload: createRestoreJobUploadMiddleware({
        stagingDir: path.join(testDir, 'restore-disk-full-staging'),
        storage: diskFullStorage
      })
    });
    fs.mkdirSync(path.join(testDir, 'restore-disk-full-staging'), { recursive: true, mode: 0o700 });

    const response = await uploadJob(client, Buffer.from('archive bytes'));

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESTORE_DISK_FULL');
    expect(router.restoreJobs.size).toBe(0);
  });

  test('surfaces a failure to finalize the staged upload as a distinct 500', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup({
      fs: { ...fs, renameSync: jest.fn(() => { throw new Error('rename failed'); }) },
      logger: { error: jest.fn() }
    });

    const response = await uploadJob(client, archive.buffer);

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESTORE_JOB_UPLOAD_FAILED');
    expect(fs.readdirSync(router.restoreStagingDir)).toEqual([]);
  });

  test('surfaces a failure to persist the durable job record as a distinct 500 and removes the finalized upload', async () => {
    // writeRestoreJobRecord (lib/restore-jobs.js) uses its own top-level `require('fs')`, not the
    // fs dependency injected into routes/backup.js, so this failure is simulated by spying on the
    // real, shared `fs` module (require('fs') is a Node singleton) rather than via mountedBackup
    // overrides -- narrowly targeted at the job record's own atomic-write temp-file naming
    // convention so it never interferes with the multer upload's own (stream-based) scratch write.
    const realFs = require('fs');
    const originalWriteFileSync = realFs.writeFileSync;
    const spy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, ...rest) => {
      if (/restore-job-.*\.json\..*\.tmp$/.test(String(filePath))) throw new Error('disk unavailable');
      return originalWriteFileSync.call(realFs, filePath, ...rest);
    });
    try {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const logger = { error: jest.fn() };
      const { client, router } = mountedBackup({ logger });

      const response = await uploadJob(client, archive.buffer);

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_JOB_UPLOAD_FAILED');
      expect(router.restoreJobs.size).toBe(0);
      expect(fs.readdirSync(router.restoreStagingDir)).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Failed to write restore job record:', 'disk unavailable');
    } finally {
      spy.mockRestore();
    }
  });

  test('keeps a failed cleanup on the owned retry list and tolerates that file disappearing before the retry', async () => {
    const realFs = require('fs');
    const originalWriteFileSync = realFs.writeFileSync;
    const recordWriteSpy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, ...rest) => {
      if (/restore-job-.*\.json\..*\.tmp$/.test(String(filePath))) throw new Error('record disk unavailable');
      return originalWriteFileSync.call(realFs, filePath, ...rest);
    });
    let failCleanup = true;
    const cleanupFailure = new Error('cleanup unavailable');
    cleanupFailure.code = 'EACCES';
    const injectedFs = {
      ...fs,
      unlinkSync: jest.fn(filePath => {
        if (failCleanup) throw cleanupFailure;
        return fs.unlinkSync(filePath);
      })
    };
    try {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const logger = { error: jest.fn() };
      const { client, router } = mountedBackup({ fs: injectedFs, logger });

      const response = await uploadJob(client, archive.buffer);

      expect(response.status).toBe(500);
      const [orphanedUpload] = fs.readdirSync(router.restoreStagingDir);
      expect(orphanedUpload).toMatch(/\.upload$/);
      fs.unlinkSync(path.join(router.restoreStagingDir, orphanedUpload));
      failCleanup = false;
      router.cleanupRestoreJobs();

      expect(fs.readdirSync(router.restoreStagingDir)).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Failed to clean up a staged restore upload:', 'cleanup unavailable');
    } finally {
      recordWriteSpy.mockRestore();
    }
  });
});

describe('POST /api/backup/restore/jobs/:id/preview (mandatory preview gate)', () => {
  test('previews the staged archive by reading the SAME immutable upload, never accepting a new one', async () => {
      const archive = await archiveFor({
        files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
      });
      const { client } = mountedBackup();
      const upload = await uploadJob(client, archive.buffer);

      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(preview.status).toBe(200);
      expect(preview.body.status).toBe('previewed');
      expect(preview.body.previewed_at).not.toBeNull();
      expect(preview.body.preview.files[0]).toMatchObject({ path: 'notes/restored/config.json', action: 'write' });
      expect(fs.existsSync(path.join(notesDir, 'restored', 'config.json'))).toBe(false);
  });

  test('returns 404 for an unknown job id', async () => {
      const { client } = mountedBackup();
      const response = await client.post('/api/backup/restore/jobs/does-not-exist/preview').send({});
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('RESTORE_JOB_NOT_FOUND');
  });

  test('rejects previewing an aborted job', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client } = mountedBackup();
      const upload = await uploadJob(client, archive.buffer);
      await client.post(`/api/backup/restore/jobs/${upload.body.id}/abort`);

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(response.status).toBe(410);
      expect(response.body.code).toBe('RESTORE_JOB_ABORTED');
  });

  test('marks the job failed (retryable) and reports 410 when the staged upload is missing at preview time', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client, router } = mountedBackup();
      const upload = await uploadJob(client, archive.buffer);
      const { uploadPath } = restoreJobPaths(router.restoreStagingDir, upload.body.id);
      fs.unlinkSync(uploadPath);

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(response.status).toBe(410);
      expect(response.body.code).toBe('RESTORE_JOB_UPLOAD_MISSING');
      expect(router.restoreJobs.get(upload.body.id).status).toBe('failed');
  });

  test('marks the job failed and reports 409 when the staged upload no longer matches its recorded hash', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const { client, router } = mountedBackup();
      const upload = await uploadJob(client, archive.buffer);
      const { uploadPath } = restoreJobPaths(router.restoreStagingDir, upload.body.id);
      fs.writeFileSync(uploadPath, 'tampered bytes');

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
      expect(router.restoreJobs.get(upload.body.id).status).toBe('failed');
  });

  test('maps a checksum-mismatch preview failure to its own 400 status/code and marks the job failed', async () => {
      const { createZipBuffer } = require('../lib/archive-helper');
      const badPayload = Buffer.from('{"restored":true}', 'utf8');
      const badArchive = await createZipBuffer([
        { name: 'backup-manifest.json', content: JSON.stringify({
          format: 'terrarium-tracker-backup',
          version: 1,
          files: [{ path: 'notes/restored/config.json', size: badPayload.length, sha256: 'bad' }]
        }) },
        { name: 'notes/restored/config.json', buffer: badPayload }
      ]);
      const { client, router } = mountedBackup();
      const upload = await uploadJob(client, badArchive.buffer);

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('CHECKSUM_MISMATCH');
      expect(router.restoreJobs.get(upload.body.id).status).toBe('failed');
  });

  test('logs and reports 500 for an unexpected preview failure', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const logger = { error: jest.fn() };
      const { client } = mountedBackup({
        buildRestorePreview: jest.fn(async () => { throw new Error('unexpected preview failure'); }),
        logger
      });
      const upload = await uploadJob(client, archive.buffer);

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_PREVIEW_FAILED');
      expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Failed to preview restore job:', 'unexpected preview failure');
  });

  test('falls back to RESTORE_PREVIEW_FAILED when an archive/preview error carries no explicit code', async () => {
      const archive = await archiveFor({ files: [], terrariums: [] });
      const codelessError = new Error('archive validation blew up with no code');
      codelessError.name = 'ArchiveValidationError';
      const { client, router } = mountedBackup({
        buildRestorePreview: jest.fn(async () => { throw codelessError; })
      });
      const upload = await uploadJob(client, archive.buffer);

      const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('RESTORE_PREVIEW_FAILED');
      expect(router.restoreJobs.get(upload.body.id).error.code).toBe('RESTORE_PREVIEW_FAILED');
  });

  test('re-previewing an already-applied job keeps its status "applied" rather than reverting it to "previewed"', async () => {
      const archive = await archiveFor({
        terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
        files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
      });
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);
      const applied = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(applied.status).toBe(200);
      expect(router.restoreJobs.get(id).status).toBe('applied');

      const rePreview = await client.post(`/api/backup/restore/jobs/${id}/preview`).send({});

      expect(rePreview.status).toBe(200);
      expect(rePreview.body.status).toBe('applied');
      expect(router.restoreJobs.get(id).status).toBe('applied');
  });
});
