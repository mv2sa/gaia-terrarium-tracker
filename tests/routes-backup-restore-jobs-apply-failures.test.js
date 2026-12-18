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
const { restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');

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
} = createRoutesBackupFixtures('temp_routes_backup_restore_jobs_apply_failures');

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


describe('POST /api/backup/restore/jobs/:id/apply -- conflict, camera, and registry failure paths', () => {
  test('rejects additive conflicts, releasing the lock and marking the job failed, safely retryable from scratch', async () => {
    writeRegistry({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: false, has_sensors: false }]
    });
    const archive = await archiveFor({
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"overwrite":true}', 'utf8') }]
    });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'RESTORE_CONFLICT',
      terrarium_conflicts: ['primary'],
      file_conflicts: ['notes/primary/config.json']
    });
    expect(router.restoreJobs.get(id).status).toBe('failed');
    expect(fs.readFileSync(path.join(notesDir, 'primary', 'config.json'), 'utf8')).toBe('{"ok":true}');
    const { restoreLockPath: buildLockPath } = require('../lib/restore-jobs');
    expect(fs.existsSync(buildLockPath(router.restoreStagingDir))).toBe(false);
  });

  test('rejects an overwrite role conflict, releasing the lock and marking the job failed', async () => {
    writeRegistry({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'Primary Habitat', has_camera: false, has_sensors: false }]
    });
    const archive = await archiveFor({
      terrariums: [{ id: 'primary', name: 'Primary Reference', role: 'reference', has_camera: false, has_sensors: false }],
      files: []
    });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RESTORE_ROLE_CONFLICT');
    expect(router.restoreJobs.get(id).status).toBe('failed');
    expect(router.restoreLockState.activeJobId).toBeNull();
  });

  test('rejects an apply that would violate camera-prefix uniqueness before any write, marking the job failed', async () => {
    writeRegistry({
      default_terrarium: 'primary',
      terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, camera_prefix: 'primary' }]
    });
    const archive = await archiveFor({
      terrariums: [{ id: 'secondary', name: 'Secondary', role: 'animal', has_camera: true, camera_prefix: '' }],
      files: []
    });
    const atomicWrite = jest.fn(fs.writeFileSync);
    const { client, router } = mountedBackup({ writeFileAtomic: (target, content) => { atomicWrite(); fs.writeFileSync(target, content); } });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CAMERA_PREFIX_REQUIRED');
    expect(atomicWrite).not.toHaveBeenCalled();
    expect(router.restoreJobs.get(id).status).toBe('failed');
    expect(loadRegistry().terrariums.map(item => item.id)).toEqual(['primary']);
  });

  test('marks the job interrupted (fail-closed, lock retained) when the write loop hits a disk-full error, and resumable afterward', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    let failNext = true;
    const { client, router } = mountedBackup({
      writeFileAtomic: (target, content) => {
        if (failNext) {
          failNext = false;
          throw diskFullError;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const interrupted = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(interrupted.status).toBe(500);
    expect(interrupted.body.code).toBe('RESTORE_DISK_FULL');
    expect(router.restoreJobs.get(id).status).toBe('interrupted');
    const { restoreLockPath: buildLockPath } = require('../lib/restore-jobs');
    const lockPath = buildLockPath(router.restoreStagingDir);
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).jobId).toBe(id);

    // Resume: re-POST apply with the same id/hash/mode; the lock is already held by this SAME
    // job id, so acquireRestoreLock() treats it as an idempotent re-acquire, not a conflict.
    const resumed = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(resumed.status).toBe(200);
    expect(resumed.body.success).toBe(true);
    expect(router.restoreJobs.get(id).status).toBe('applied');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test('resumes an additive restore after a checkpointed file by verifying and skipping its identical bytes', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/restored/config.json', buffer: Buffer.from('{"first":true}', 'utf8') },
        { path: 'notes/restored/next.json', buffer: Buffer.from('{"second":true}', 'utf8') }
      ]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    let writes = 0;
    const { client, router } = mountedBackup({
      writeFileAtomic: (target, content) => {
        writes += 1;
        if (writes === 2) throw diskFullError;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const interrupted = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(interrupted.body.code).toBe('RESTORE_DISK_FULL');
    expect(router.restoreJobs.get(id).filesWritten).toEqual(['notes/restored/config.json']);

    const resumed = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(resumed.status).toBe(200);
    expect(resumed.body.files_written).toEqual([
      'notes/restored/config.json',
      'notes/restored/next.json'
    ]);
    expect(fs.readFileSync(path.join(notesDir, 'restored', 'config.json'), 'utf8')).toBe('{"first":true}');
    expect(fs.readFileSync(path.join(notesDir, 'restored', 'next.json'), 'utf8')).toBe('{"second":true}');
  });

  test('keeps an interrupted journal resumable after a keeper re-previews it', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/restored/config.json', buffer: Buffer.from('{"first":true}', 'utf8') },
        { path: 'notes/restored/next.json', buffer: Buffer.from('{"second":true}', 'utf8') }
      ]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    let writes = 0;
    const { client, router } = mountedBackup({
      writeFileAtomic: (target, content) => {
        writes += 1;
        if (writes === 2) throw diskFullError;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const interrupted = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(interrupted.body.code).toBe('RESTORE_DISK_FULL');

    const preview = await client.post(`/api/backup/restore/jobs/${id}/preview`).send({});
    expect(preview.status).toBe(200);
    expect(preview.body.status).toBe('interrupted');
    expect(router.restoreJobs.get(id).filesWritten).toEqual(['notes/restored/config.json']);

    const resumed = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(resumed.status).toBe(200);
    expect(resumed.body.files_written).toEqual([
      'notes/restored/config.json',
      'notes/restored/next.json'
    ]);
  });

  test('keeps the lock when a previously checkpointed file differs before resume', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/restored/config.json', buffer: Buffer.from('{"first":true}', 'utf8') },
        { path: 'notes/restored/next.json', buffer: Buffer.from('{"second":true}', 'utf8') }
      ]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    let writes = 0;
    const { client, router } = mountedBackup({
      writeFileAtomic: (target, content) => {
        writes += 1;
        if (writes === 2) throw diskFullError;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    fs.writeFileSync(path.join(notesDir, 'restored', 'config.json'), '{"externally-changed":true}', 'utf8');

    const resumed = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(resumed.status).toBe(409);
    expect(resumed.body.code).toBe('RESTORE_CONFLICT');
    expect(router.restoreJobs.get(id).status).toBe('interrupted');
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
  });

  test('keeps the lock and returns a disk-full error when a post-write journal checkpoint cannot persist', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const realFs = require('fs');
    const originalWriteFileSync = realFs.writeFileSync;
    let jobRecordWrites = 0;
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    const spy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, ...rest) => {
      if (/restore-job-.*\.json\..*\.tmp$/.test(String(filePath))) {
        jobRecordWrites += 1;
        if (jobRecordWrites >= 5) throw diskFullError;
      }
      return originalWriteFileSync.call(realFs, filePath, ...rest);
    });
    try {
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_DISK_FULL');
      expect(router.restoreJobs.get(id).status).toBe('interrupted');
      expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test('releases the lock before any write when the initial applying checkpoint cannot persist', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const realFs = require('fs');
    const originalWriteFileSync = realFs.writeFileSync;
    let jobRecordWrites = 0;
    const unavailable = new Error('journal unavailable');
    const spy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, ...rest) => {
      if (/restore-job-.*\.json\..*\.tmp$/.test(String(filePath))) {
        jobRecordWrites += 1;
        if (jobRecordWrites === 3) throw unavailable;
      }
      return originalWriteFileSync.call(realFs, filePath, ...rest);
    });
    try {
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_APPLY_FAILED');
      expect(router.restoreJobs.get(id).status).toBe('failed');
      expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
      expect(fs.existsSync(path.join(notesDir, 'restored', 'config.json'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('retains the lock when the registry-change checkpoint cannot persist before writes', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const realFs = require('fs');
    const originalWriteFileSync = realFs.writeFileSync;
    let jobRecordWrites = 0;
    const unavailable = new Error('registry checkpoint unavailable');
    const spy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, ...rest) => {
      if (/restore-job-.*\.json\..*\.tmp$/.test(String(filePath))) {
        jobRecordWrites += 1;
        if (jobRecordWrites === 4) throw unavailable;
      }
      return originalWriteFileSync.call(realFs, filePath, ...rest);
    });
    try {
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(router.restoreJobs.get(id).status).toBe('interrupted');
      expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
      expect(fs.existsSync(path.join(notesDir, 'restored', 'config.json'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  test('rejects malformed legacy-path rewrites before reading or writing the staged archive', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({
      sha256,
      mode: 'additive',
      legacyPathRewrites: '{not-json'
    });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('RESTORE_LEGACY_PATH_REWRITES_INVALID');
    expect(router.restoreJobs.get(id).status).toBe('failed');
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
  });

  test('resumes from checkpointed file state before deferred registry publication', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const realFs = require('fs');
    const originalWriteFileSync = realFs.writeFileSync;
    let jobRecordWrites = 0;
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    const spy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, ...rest) => {
      if (/restore-job-.*\.json\..*\.tmp$/.test(String(filePath))) {
        jobRecordWrites += 1;
        if (jobRecordWrites === 6) throw diskFullError;
      }
      return originalWriteFileSync.call(realFs, filePath, ...rest);
    });
    try {
      const { client, router } = mountedBackup();
      const { id, sha256 } = await uploadPreviewedJob(client, archive);

      const interrupted = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(interrupted.status).toBe(500);
      expect(router.restoreJobs.get(id).status).toBe('interrupted');
      expect(loadRegistry().terrariums.some(item => item.id === 'restored')).toBe(false);
      spy.mockRestore();

      const resumed = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(resumed.status).toBe(200);
      expect(resumed.body.terrariums_created).toEqual(['restored']);
      expect(router.restoreJobs.get(id).status).toBe('applied');
    } finally {
      if (spy.mockRestore) spy.mockRestore();
    }
  });

  test('keeps the lock when an unexpected post-write audit-finalization failure escapes apply', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{
        path: 'notes/restored/observations/2026-07-09-observations.jsonl',
        buffer: Buffer.from('{"resident_sighted":true}\n', 'utf8')
      }]
    });
    const finalizationFailure = new Error('clock unavailable');
    const { client, router } = mountedBackup({
      getLocalDateStr: () => { throw finalizationFailure; }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
    expect(router.restoreJobs.get(id).status).toBe('interrupted');
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
  });

  test('marks the job interrupted (fail-closed, lock retained) for a non-disk-full write failure, distinguishing it from RESTORE_DISK_FULL', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const permissionError = new Error('EACCES: permission denied');
    permissionError.code = 'EACCES';
    const { client, router } = mountedBackup({
      writeFileAtomic: () => { throw permissionError; }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const interrupted = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(interrupted.status).toBe(500);
    expect(interrupted.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
    expect(interrupted.body.error).not.toMatch(/disk is full/);
    expect(router.restoreJobs.get(id).status).toBe('interrupted');
    expect(router.restoreJobs.get(id).error.code).toBe('RESTORE_APPLY_INTERRUPTED');
    const { restoreLockPath: buildLockPath } = require('../lib/restore-jobs');
    expect(fs.existsSync(buildLockPath(router.restoreStagingDir))).toBe(true);
  });

  test('defaults the apply mode to "additive" when the request body omits it', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256 });

    expect(response.status).toBe(200);
    expect(response.body.mode).toBe('additive');
    expect(router.restoreJobs.get(id).mode).toBe('additive');
  });

  test('marks the job interrupted (lock retained) when saving the registry fails after the write loop has already started', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const logger = { error: jest.fn() };
    const { client, router } = mountedBackup({
      saveRegistry: () => { throw new Error('registry disk unavailable'); },
      logger
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
    expect(router.restoreJobs.get(id).status).toBe('interrupted');
    const { restoreLockPath: buildLockPath } = require('../lib/restore-jobs');
    expect(fs.existsSync(buildLockPath(router.restoreStagingDir))).toBe(true);
    expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Restore apply interrupted:', 'registry disk unavailable');
  });

  test('releases the lock and marks the job failed when reading the manifest/registry fails before any write', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const logger = { error: jest.fn() };
    const { client, router } = mountedBackup({
      readBackupManifest: jest.fn(async () => { throw new Error('manifest disk unavailable'); }),
      logger
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('RESTORE_APPLY_FAILED');
    expect(router.restoreJobs.get(id).status).toBe('failed');
    expect(router.restoreLockState.activeJobId).toBeNull();
  });

  test.each(['identical', 'missing'])('fails closed (409) and blocks auto-resume when a concurrent observation append lands after preview of an %s log (issue #238)', async state => {
    writeRegistry({
      default_terrarium: 'restored',
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }]
    });
    const obsRel = 'notes/restored/observations/2026-07-09-observations.jsonl';
    const obsDisk = path.join(notesDir, 'restored', 'observations', '2026-07-09-observations.jsonl');
    fs.mkdirSync(path.dirname(obsDisk), { recursive: true });
    const incoming = '{"image":"a.jpg"}\n';
    const baseline = state === 'identical' ? incoming : '';
    if (baseline) fs.writeFileSync(obsDisk, baseline);
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [
        { path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') },
        { path: obsRel, buffer: Buffer.from(incoming) }
      ]
    });
    // The first (config.json) write stands in for time passing during apply: a live camera writer
    // appends a NEW observation to the log after its baseline was captured but before its lock turn.
    let injected = false;
    const { client, router } = mountedBackup({
      writeFileAtomic: (target, content) => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
        if (String(target).endsWith('config.json') && !injected) {
          injected = true;
          fs.appendFileSync(obsDisk, '{"image":"camera-frame.jpg"}\n');
        }
      }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });

    const conflict = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });

    expect(injected).toBe(true);
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ code: 'RESTORE_CONFLICT', job_id: id, file_conflicts: [obsRel], files_written: ['notes/restored/config.json'] });
    expect(router.restoreJobs.get(id)).toMatchObject({ status: 'interrupted', reapprovalRequired: true });
    // The concurrent append is preserved, not overwritten, and the lock is retained.
    expect(fs.readFileSync(obsDisk, 'utf8')).toBe(`${baseline}{"image":"camera-frame.jpg"}\n`);
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);

    // Acceptance: an ordinary re-POST apply must NOT resume and absorb the append into a fresh baseline.
    const reapply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(reapply.status).toBe(409);
    expect(reapply.body.code).toBe('RESTORE_CONFLICT');
    expect(fs.readFileSync(obsDisk, 'utf8')).toBe(`${baseline}{"image":"camera-frame.jpg"}\n`);
  });

  test('resumes a crash-after-replace observation file whose bytes already match, instead of failing conflict (issue #238)', async () => {
    // Simulate a crash between an observation file's durable replace and its journal checkpoint: the
    // file already holds EXACTLY the archive's restored bytes, but the job never recorded it in
    // filesWritten. An additive apply must recognize the idempotent state and succeed, not 409.
    const obsRel = 'notes/restored/observations/2026-07-09-observations.jsonl';
    const obsDisk = path.join(notesDir, 'restored', 'observations', '2026-07-09-observations.jsonl');
    const restoredBytes = Buffer.from('{"image":"a.jpg","restored":true}\n', 'utf8');
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: obsRel, buffer: restoredBytes }]
    });
    // Crash-after-replace state: the exact restored bytes are already on disk, never checkpointed.
    fs.mkdirSync(path.dirname(obsDisk), { recursive: true });
    fs.writeFileSync(obsDisk, restoredBytes);
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    // The idempotent file is not (re-)written and the bytes are preserved exactly.
    expect(response.body.files_written).not.toContain(obsRel);
    expect(fs.readFileSync(obsDisk, 'utf8')).toBe(restoredBytes.toString());
    expect(router.restoreJobs.get(id).status).toBe('applied');
  });

  test('fresh additive baseline conflicts are not treated as resume state', async () => {
    const jsonRel = 'notes/restored/enclosure_baseline.json'; const mdRel = 'notes/restored/enclosure_baseline.txt';
    const archive = await archiveFor({ terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: jsonRel, buffer: Buffer.from('{"generation":2}') }, { path: mdRel, buffer: Buffer.from('archive markdown') }] });
    const { client } = mountedBackup(); const { id, sha256 } = await uploadPreviewedJob(client, archive);
    const dir = path.join(notesDir, 'restored'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":2}');
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.txt'), 'different markdown');
    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RESTORE_CONFLICT');
  });

  test('interrupted overwrite resumes an exact baseline JSON and completes differing Markdown', async () => {
    const jsonRel = 'notes/restored/enclosure_baseline.json'; const mdRel = 'notes/restored/enclosure_baseline.txt';
    const archive = await archiveFor({ terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: jsonRel, buffer: Buffer.from('{"generation":2}') }, { path: mdRel, buffer: Buffer.from('archive markdown') }] });
    const { client, router } = mountedBackup(); const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });
    const dir = path.join(notesDir, 'restored'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":2}');
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.txt'), 'different markdown');
    router.restoreJobs.get(id).status = 'interrupted';
    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(dir, 'enclosure_baseline.txt'), 'utf8')).toBe('archive markdown');
  });

  test('fresh uncheckpointed missing baseline JSON uses in-lock expected-absence CAS', async () => {
    const jsonRel = 'notes/restored/enclosure_baseline.json';
    const archive = await archiveFor({ terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: jsonRel, buffer: Buffer.from('{"generation":2}') }] });
    const realFs = require('fs'); const originalRead = realFs.readFileSync; let injected = false;
    const { client } = mountedBackup(); const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });
    const jsonDisk = path.join(notesDir, 'restored', 'enclosure_baseline.json');
    const spy = jest.spyOn(realFs, 'readFileSync').mockImplementation((file, ...args) => {
      if (!injected && file === jsonDisk) { injected = true; fs.mkdirSync(path.dirname(jsonDisk), { recursive: true }); fs.writeFileSync(jsonDisk, '{"concurrent":true}'); }
      return originalRead.call(realFs, file, ...args);
    });
    try {
      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_CONFLICT');
      expect(fs.readFileSync(jsonDisk, 'utf8')).toBe('{"concurrent":true}');
    } finally { spy.mockRestore(); }
  });

  test('fresh missing baseline JSON restores from its previewed absence', async () => {
    const jsonRel = 'notes/restored/enclosure_baseline.json';
    const archive = await archiveFor({ terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: jsonRel, buffer: Buffer.from('{"generation":2}') }] });
    const { client } = mountedBackup(); const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });
    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(notesDir, 'restored', 'enclosure_baseline.json'), 'utf8')).toBe('{"generation":2}');
  });

  test.each([
    ['missing JSON', 'notes/restored/enclosure_baseline.json', null],
    ['different JSON', 'notes/restored/enclosure_baseline.json', 'different'],
    ['missing Markdown', 'notes/restored/enclosure_baseline.txt', null],
    ['different Markdown', 'notes/restored/enclosure_baseline.txt', 'different']
  ])('fails closed when checkpointed baseline sibling is %s', async (_label, changedPath, replacement) => {
    const jsonRel = 'notes/restored/enclosure_baseline.json'; const mdRel = 'notes/restored/enclosure_baseline.txt';
    const archive = await archiveFor({ terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: jsonRel, buffer: Buffer.from('{"generation":2}') }, { path: mdRel, buffer: Buffer.from('archive markdown') }] });
    const { client, router } = mountedBackup(); const { id, sha256 } = await uploadPreviewedJob(client, archive, { mode: 'overwrite' });
    const dir = path.join(notesDir, 'restored'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), '{"generation":2}');
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.txt'), 'archive markdown');
    const diskPath = path.join(notesDir, changedPath.slice('notes/'.length));
    if (replacement === null) fs.unlinkSync(diskPath); else fs.writeFileSync(diskPath, replacement);
    const job = router.restoreJobs.get(id); job.status = 'interrupted'; job.filesWritten = [jsonRel, mdRel];
    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RESTORE_JOB_REPREVIEW_REQUIRED');
  });
});
