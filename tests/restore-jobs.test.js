'use strict';

// Focused unit coverage for the Project Blue Whale BW-02 restore job queue's disk-backed staging,
// durable job index, and apply-lock primitives (lib/restore-jobs.js). Complements
// tests/routes-backup-restore-jobs.test.js (full router-level upload -> preview -> apply
// lifecycle, concurrency, and crash/restart behavior) and tests/restore-apply.test.js (the
// shared registry-merge/audit/write-loop engine).

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const {
  RestoreDiskFullError,
  RestoreLockedError,
  isRestoreDiskFullError,
  resolveRestoreStagingDir,
  assertRestoreStagingDirSafe,
  ensureRestoreStagingDir,
  restoreJobPaths,
  restoreLockPath,
  createRestoreUploadStorage,
  createRestoreJobUploadMiddleware,
  writeRestoreJobRecord,
  readRestoreJobRecord,
  restoreJobExpired,
  restoreJobTtlMs,
  hashFileAtPath,
  acquireRestoreLock,
  readRestoreLock,
  releaseRestoreLock,
  removeRestoreJobFiles,
  sweepRestoreStagingDir
} = require('../lib/restore-jobs');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-jobs-'));

function freshDir(name) {
  const dir = path.join(testRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

describe('isRestoreDiskFullError / RestoreDiskFullError / RestoreLockedError', () => {
  test('recognizes its own error class and raw ENOSPC codes, rejects everything else', () => {
    expect(isRestoreDiskFullError(new RestoreDiskFullError('full'))).toBe(true);
    const enospc = new Error('no space');
    enospc.code = 'ENOSPC';
    expect(isRestoreDiskFullError(enospc)).toBe(true);
    expect(isRestoreDiskFullError(new Error('other'))).toBe(false);
    expect(isRestoreDiskFullError(null)).toBe(false);
  });

  test('RestoreLockedError carries the holding job id in its message and heldBy', () => {
    const err = new RestoreLockedError('job-123');
    expect(err.name).toBe('RestoreLockedError');
    expect(err.code).toBe('RESTORE_LOCKED');
    expect(err.heldBy).toBe('job-123');
    expect(err.message).toContain('job-123');
  });
});

describe('resolveRestoreStagingDir / assertRestoreStagingDirSafe / ensureRestoreStagingDir', () => {
  test('defaults to a notesDir sibling and honors an env override', () => {
    const notesDir = path.join(testRoot, 'resolve', 'notes');
    expect(resolveRestoreStagingDir({ env: {}, notesDir })).toBe(path.join(testRoot, 'resolve', 'backup-restore-staging'));
    expect(resolveRestoreStagingDir({ notesDir })).toBe(path.join(testRoot, 'resolve', 'backup-restore-staging'));
    expect(resolveRestoreStagingDir({ env: { BACKUP_RESTORE_STAGING_DIR: '/custom/dir' }, notesDir })).toBe('/custom/dir');
    expect(resolveRestoreStagingDir({ env: { BACKUP_RESTORE_STAGING_DIR: '   ' }, notesDir }))
      .toBe(path.join(testRoot, 'resolve', 'backup-restore-staging'));
    // Exercises the whole-arguments-object default (`= {}`) itself, i.e. a call with no arguments
    // at all rather than an explicit (possibly empty) options object.
    expect(() => resolveRestoreStagingDir()).toThrow();
  });

  test('rejects a staging directory equal to or inside notesDir', () => {
    const notesDir = path.join(testRoot, 'unsafe', 'notes');
    expect(() => assertRestoreStagingDirSafe(notesDir, notesDir)).toThrow();
    expect(() => assertRestoreStagingDirSafe(path.join(notesDir, 'inside'), notesDir)).toThrow();
  });

  test('creates the staging directory with mode 0700', () => {
    const dir = path.join(freshDir('ensure'), 'staging');
    ensureRestoreStagingDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  });
});

describe('restoreJobPaths / restoreLockPath', () => {
  test('derives the upload/record/lock paths from a staging dir and job id', () => {
    const dir = '/staging';
    expect(restoreJobPaths(dir, 'abc')).toEqual({
      uploadPath: path.join(dir, 'restore-job-abc.upload'),
      recordPath: path.join(dir, 'restore-job-abc.json')
    });
    expect(restoreLockPath(dir)).toBe(path.join(dir, 'restore.lock'));
  });
});

describe('createRestoreUploadStorage (_handleFile / _removeFile)', () => {
  function fakeSource() {
    const source = new EventEmitter();
    source.pipe = jest.fn(dest => {
      // Mimic a real readable's pipe(): flush any queued writes/end asynchronously.
      source.on('data', chunk => dest.write(chunk));
      source.on('end', () => dest.end());
    });
    return source;
  }

  test('streams the file into the staging dir, hashing as it writes, and resolves with path/size/sha256', async () => {
    const dir = freshDir('handle-file-happy');
    const storage = createRestoreUploadStorage({ stagingDir: dir });
    const source = fakeSource();

    const resultPromise = new Promise((resolve, reject) => {
      storage._handleFile({}, { stream: source }, (err, info) => (err ? reject(err) : resolve(info)));
    });
    await new Promise(resolve => setImmediate(resolve));
    source.emit('data', Buffer.from('hello restore world'));
    source.emit('end');

    const info = await resultPromise;
    expect(info.size).toBe(Buffer.byteLength('hello restore world'));
    expect(info.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readFileSync(info.path, 'utf8')).toBe('hello restore world');
    expect(fs.statSync(info.path).mode & 0o777).toBe(0o600);
    expect(path.basename(info.path)).toMatch(/^restore-upload-[a-f0-9]{32}\.tmp$/);
  });

  test('classifies an ENOSPC source failure as RestoreDiskFullError', async () => {
    const dir = freshDir('handle-file-disk-full');
    const storage = createRestoreUploadStorage({ stagingDir: dir });
    const source = fakeSource();

    const resultPromise = new Promise((resolve, reject) => {
      storage._handleFile({}, { stream: source }, (err, info) => (err ? reject(err) : resolve(info)));
    });
    await new Promise(resolve => setImmediate(resolve));
    const enospc = new Error('no space left on device');
    enospc.code = 'ENOSPC';
    source.emit('error', enospc);

    await expect(resultPromise).rejects.toBeInstanceOf(RestoreDiskFullError);
  });

  test('propagates a non-disk-full source failure unmodified', async () => {
    const dir = freshDir('handle-file-other-error');
    const storage = createRestoreUploadStorage({ stagingDir: dir });
    const source = fakeSource();

    const resultPromise = new Promise((resolve, reject) => {
      storage._handleFile({}, { stream: source }, (err, info) => (err ? reject(err) : resolve(info)));
    });
    await new Promise(resolve => setImmediate(resolve));
    source.emit('error', new Error('totally unrelated failure'));

    await expect(resultPromise).rejects.toThrow('totally unrelated failure');
  });

  test('_removeFile unlinks the given path and tolerates it already being gone', done => {
    const dir = freshDir('remove-file');
    const filePath = path.join(dir, 'to-remove.tmp');
    fs.writeFileSync(filePath, 'x');
    const storage = createRestoreUploadStorage({ stagingDir: dir });
    storage._removeFile({}, { path: filePath }, err => {
      expect(err).toBeNull();
      expect(fs.existsSync(filePath)).toBe(false);
      storage._removeFile({}, { path: filePath }, err2 => {
        expect(err2).toBeNull();
        done();
      });
    });
  });

  test('_removeFile forwards a real (non-ENOENT) unlink failure to its callback', done => {
    const dir = freshDir('remove-file-real-error');
    const notAFile = path.join(dir, 'a-directory');
    fs.mkdirSync(notAFile);
    const storage = createRestoreUploadStorage({ stagingDir: dir });
    storage._removeFile({}, { path: notAFile }, err => {
      expect(err).toBeTruthy();
      expect(err.code).not.toBe('ENOENT');
      done();
    });
  });
});

describe('createRestoreJobUploadMiddleware', () => {
  const express = require('express');
  const request = require('supertest');

  function mountedMiddleware(storage) {
    const dir = freshDir(`middleware-${storage ? 'fake' : 'real'}-${Math.random().toString(36).slice(2)}`);
    const middleware = createRestoreJobUploadMiddleware(storage ? { stagingDir: dir, storage } : { stagingDir: dir });
    const app = express();
    app.use(middleware, (req, res) => res.json({ ok: true, file: req.file || null }));
    app.use((err, req, res, _next) => res.status(500).json({ error: err.message }));
    return request(app);
  }

  test('translates a disk-full storage failure into a 500 RESTORE_DISK_FULL response', async () => {
    const fakeDiskFullStorage = {
      _handleFile(req, file, cb) {
        cb(new RestoreDiskFullError('no space left on device'));
      },
      _removeFile(req, file, cb) {
        cb(null);
      }
    };
    const res = await mountedMiddleware(fakeDiskFullStorage)
      .post('/')
      .attach('archive', Buffer.from('bytes'), 'archive.zip');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Restore upload failed because the disk is full.', code: 'RESTORE_DISK_FULL' });
  });

  test('translates a generic storage failure into a 400 with the underlying error code', async () => {
    const fakeFailingStorage = {
      _handleFile(req, file, cb) {
        const err = new Error('boom');
        err.code = 'EACCES';
        cb(err);
      },
      _removeFile(req, file, cb) {
        cb(null);
      }
    };
    const res = await mountedMiddleware(fakeFailingStorage)
      .post('/')
      .attach('archive', Buffer.from('bytes'), 'archive.zip');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Failed to read backup archive upload.', code: 'EACCES' });
  });

  test('falls back to RESTORE_JOB_UPLOAD_FAILED when a generic storage failure has no error code', async () => {
    const fakeFailingStorage = {
      _handleFile(req, file, cb) {
        cb(new Error('boom with no code'));
      },
      _removeFile(req, file, cb) {
        cb(null);
      }
    };
    const res = await mountedMiddleware(fakeFailingStorage)
      .post('/')
      .attach('archive', Buffer.from('bytes'), 'archive.zip');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Failed to read backup archive upload.', code: 'RESTORE_JOB_UPLOAD_FAILED' });
  });

  test('translates a LIMIT_FILE_SIZE failure with a size-specific message and a fallback code when the error has none', async () => {
    const fakeFailingStorage = {
      _handleFile(req, file, cb) {
        const err = new Error('too big');
        err.code = 'LIMIT_FILE_SIZE';
        cb(err);
      },
      _removeFile(req, file, cb) {
        cb(null);
      }
    };
    const res = await mountedMiddleware(fakeFailingStorage)
      .post('/')
      .attach('archive', Buffer.from('bytes'), 'archive.zip');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Backup archive is too large for a restore job upload.', code: 'LIMIT_FILE_SIZE' });
  });

  test('calls next() with the real staged file when the upload succeeds', async () => {
    const res = await mountedMiddleware(null)
      .post('/')
      .attach('archive', Buffer.from('real archive bytes'), 'archive.zip');
    expect(res.status).toBe(200);
    expect(res.body.file.size).toBe(Buffer.byteLength('real archive bytes'));
    expect(res.body.file.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test('calls next() with no file when the request has no attachment', async () => {
    const res = await mountedMiddleware(null).post('/').send();
    expect(res.status).toBe(200);
    expect(res.body.file).toBeNull();
  });
});


describe('writeRestoreJobRecord / readRestoreJobRecord', () => {
  test('round-trips a record atomically with mode 0600', () => {
    const dir = freshDir('record-roundtrip');
    const recordPath = path.join(dir, 'restore-job-abc.json');
    writeRestoreJobRecord(recordPath, { id: 'abc', status: 'uploaded' });
    expect(fs.statSync(recordPath).mode & 0o777).toBe(0o600);
    expect(readRestoreJobRecord(recordPath)).toEqual({ id: 'abc', status: 'uploaded' });
  });

  test('readRestoreJobRecord returns null for a missing file', () => {
    const dir = freshDir('record-missing');
    expect(readRestoreJobRecord(path.join(dir, 'nope.json'))).toBeNull();
  });

  test('readRestoreJobRecord returns null for corrupt JSON rather than throwing', () => {
    const dir = freshDir('record-corrupt');
    const recordPath = path.join(dir, 'restore-job-abc.json');
    fs.writeFileSync(recordPath, '{not json');
    expect(readRestoreJobRecord(recordPath)).toBeNull();
  });

  test('readRestoreJobRecord rethrows a non-ENOENT read failure', () => {
    const dir = freshDir('record-eacces');
    const recordPath = path.join(dir, 'restore-job-abc.json');
    fs.writeFileSync(recordPath, '{}');
    fs.chmodSync(dir, 0o000);
    try {
      expect(() => readRestoreJobRecord(recordPath)).toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});

describe('restoreJobExpired', () => {
  test('evaluates TTL dynamically against createdAt, not a frozen expiresAt', () => {
    expect(restoreJobExpired({ createdAt: 1000 }, 1000 + 60_000, 60_000)).toBe(true);
    expect(restoreJobExpired({ createdAt: 1000 }, 1000 + 59_999, 60_000)).toBe(false);
    expect(restoreJobExpired(null, 100, 60_000)).toBe(false);
    expect(restoreJobExpired({ createdAt: 'not a number' }, 100, 60_000)).toBe(false);
    expect(restoreJobExpired({ createdAt: 1000 }, 1000, -5)).toBe(true);
  });
});

describe('restoreJobTtlMs', () => {
  test('uses a positive configured TTL and otherwise falls back to fifteen minutes', () => {
    expect(restoreJobTtlMs({ BACKUP_RESTORE_JOB_TTL_MS: '60000' })).toBe(60_000);
    expect(restoreJobTtlMs({ BACKUP_RESTORE_JOB_TTL_MS: '0' })).toBe(15 * 60 * 1000);
    expect(restoreJobTtlMs({ BACKUP_RESTORE_JOB_TTL_MS: 'not-a-number' })).toBe(15 * 60 * 1000);
    expect(restoreJobTtlMs()).toBe(15 * 60 * 1000);
  });
});

describe('hashFileAtPath', () => {
  test('streams the SHA-256 of a file without buffering it whole', async () => {
    const dir = freshDir('hash-file');
    const filePath = path.join(dir, 'sample.txt');
    fs.writeFileSync(filePath, 'hash me');
    const crypto = require('crypto');
    const expected = crypto.createHash('sha256').update('hash me').digest('hex');
    await expect(hashFileAtPath(filePath)).resolves.toBe(expected);
  });

  test('rejects for a missing file', async () => {
    const dir = freshDir('hash-file-missing');
    await expect(hashFileAtPath(path.join(dir, 'nope.txt'))).rejects.toThrow();
  });
});

describe('acquireRestoreLock / readRestoreLock / releaseRestoreLock', () => {
  test('acquires an exclusive lock and reports its contents', () => {
    const dir = freshDir('lock-acquire');
    const lockPath = restoreLockPath(dir);
    const lock = acquireRestoreLock(lockPath, 'job-a');
    expect(lock.jobId).toBe('job-a');
    expect(readRestoreLock(lockPath)).toEqual(lock);
  });

  test('re-acquiring for the SAME job id is an idempotent no-op re-acquire', () => {
    const dir = freshDir('lock-reacquire-same');
    const lockPath = restoreLockPath(dir);
    const first = acquireRestoreLock(lockPath, 'job-a');
    const second = acquireRestoreLock(lockPath, 'job-a');
    expect(second).toEqual(first);
  });

  test('acquiring for a DIFFERENT job id throws RestoreLockedError (fail-closed)', () => {
    const dir = freshDir('lock-conflict');
    const lockPath = restoreLockPath(dir);
    acquireRestoreLock(lockPath, 'job-a');
    expect(() => acquireRestoreLock(lockPath, 'job-b')).toThrow(RestoreLockedError);
    try {
      acquireRestoreLock(lockPath, 'job-b');
    } catch (err) {
      expect(err.heldBy).toBe('job-a');
    }
  });

  test('readRestoreLock returns null when no lock exists', () => {
    const dir = freshDir('lock-missing');
    expect(readRestoreLock(restoreLockPath(dir))).toBeNull();
  });

  test('readRestoreLock returns null for a corrupt lock file', () => {
    const dir = freshDir('lock-corrupt');
    const lockPath = restoreLockPath(dir);
    fs.writeFileSync(lockPath, 'not json');
    expect(readRestoreLock(lockPath)).toBeNull();
  });

  test('readRestoreLock rethrows a non-ENOENT read failure', () => {
    const dir = freshDir('lock-eacces');
    const lockPath = restoreLockPath(dir);
    fs.writeFileSync(lockPath, '{}');
    fs.chmodSync(dir, 0o000);
    try {
      expect(() => readRestoreLock(lockPath)).toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  test('releaseRestoreLock removes the lock and tolerates it already being gone', () => {
    const dir = freshDir('lock-release');
    const lockPath = restoreLockPath(dir);
    acquireRestoreLock(lockPath, 'job-a');
    releaseRestoreLock(lockPath);
    expect(readRestoreLock(lockPath)).toBeNull();
    expect(() => releaseRestoreLock(lockPath)).not.toThrow();
  });
});

describe('removeRestoreJobFiles', () => {
  test('removes both the upload and record files, tolerating either already being gone', () => {
    const dir = freshDir('remove-job-files');
    const { uploadPath, recordPath } = restoreJobPaths(dir, 'job-a');
    fs.writeFileSync(uploadPath, 'archive bytes');
    writeRestoreJobRecord(recordPath, { id: 'job-a' });
    removeRestoreJobFiles(dir, 'job-a');
    expect(fs.existsSync(uploadPath)).toBe(false);
    expect(fs.existsSync(recordPath)).toBe(false);
    expect(() => removeRestoreJobFiles(dir, 'job-a')).not.toThrow();
  });
});

describe('sweepRestoreStagingDir', () => {
  test('returns an empty result when the staging directory does not exist yet', () => {
    const dir = path.join(testRoot, 'sweep-missing-dir');
    expect(sweepRestoreStagingDir(dir)).toEqual({ jobs: [], lock: null });
  });

  test('rethrows a non-ENOENT readdirSync failure rather than swallowing it', () => {
    const dir = freshDir('sweep-eacces');
    fs.chmodSync(dir, 0o000);
    try {
      expect(() => sweepRestoreStagingDir(dir)).toThrow();
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  test('rehydrates a complete, unexpired, unlocked job record as-is', () => {
    const dir = freshDir('sweep-happy');
    const { uploadPath, recordPath } = restoreJobPaths(dir, 'aaaaaaaa');
    fs.writeFileSync(uploadPath, 'archive bytes');
    writeRestoreJobRecord(recordPath, { id: 'aaaaaaaa', createdAt: Date.now(), status: 'uploaded' });

    const { jobs, lock } = sweepRestoreStagingDir(dir, { now: Date.now(), ttlMs: 60_000 });
    expect(lock).toBeNull();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: 'aaaaaaaa', status: 'uploaded' });
  });

  test('rejects malformed continuity plans and releases terminal continuity publication locks', () => {
    const invalidDir = freshDir('sweep-invalid-continuity');
    const invalidPaths = restoreJobPaths(invalidDir, 'eeeeeeee');
    fs.writeFileSync(invalidPaths.uploadPath, 'archive bytes');
    writeRestoreJobRecord(invalidPaths.recordPath, { id: 'eeeeeeee', createdAt: Date.now(),
      continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: 'bad', event_count: -1 } });
    expect(sweepRestoreStagingDir(invalidDir).jobs).toEqual([]);

    const terminalDir = freshDir('sweep-terminal-continuity');
    const terminalPaths = restoreJobPaths(terminalDir, 'ffffffff');
    fs.writeFileSync(terminalPaths.uploadPath, 'archive bytes');
    const sha = 'a'.repeat(64);
    writeRestoreJobRecord(terminalPaths.recordPath, { id: 'ffffffff', createdAt: Date.now(), status: 'applied',
      continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: sha, event_count: 1 },
      continuityCheckpoint: { phase: 'publication' }, result: { success: true } });
    acquireRestoreLock(restoreLockPath(terminalDir), 'ffffffff');
    const swept = sweepRestoreStagingDir(terminalDir);
    expect(swept.jobs[0]).toMatchObject({ id: 'ffffffff', status: 'applied' });
    expect(readRestoreLock(restoreLockPath(terminalDir))).toBeNull();
  });

  test.each([
    null,
    [],
    { archive_scope: 'other', archive_sha256: 'a'.repeat(64), event_count: 1 },
    { archive_scope: 'keeper_continuity', archive_sha256: null, event_count: 1 },
    { archive_scope: 'keeper_continuity', archive_sha256: 'bad', event_count: 1 },
    { archive_scope: 'keeper_continuity', archive_sha256: 'a'.repeat(64), event_count: 1.5 },
    { archive_scope: 'keeper_continuity', archive_sha256: 'a'.repeat(64), event_count: -1 },
    { archive_scope: 'keeper_continuity', archive_sha256: 'a'.repeat(64), event_count: 10001 },
    { archive_scope: 'keeper_continuity', archive_sha256: 'a'.repeat(64), event_count: 1, protectedPlan: {} },
    { archive_scope: 'keeper_continuity', archive_sha256: 'a'.repeat(64), event_count: 1, protectedSidecar: {} }
  ])('rejects continuity plan shape %#', continuityPlan => {
    const dir = freshDir(`sweep-continuity-shape-${Math.random()}`);
    const { uploadPath, recordPath } = restoreJobPaths(dir, 'abababab');
    fs.writeFileSync(uploadPath, 'archive bytes');
    const record = { id: 'abababab', createdAt: Date.now(), continuityPlan };
    if (continuityPlan?.protectedPlan) { record.protectedPlan = continuityPlan.protectedPlan; delete continuityPlan.protectedPlan; }
    if (continuityPlan?.protectedSidecar) { record.protectedSidecar = continuityPlan.protectedSidecar; delete continuityPlan.protectedSidecar; }
    writeRestoreJobRecord(recordPath, record);
    expect(sweepRestoreStagingDir(dir).jobs).toEqual([]);
  });

  test('deletes an orphaned upload with no record, and a record with no upload', () => {
    const dir = freshDir('sweep-orphans');
    const { uploadPath: onlyUploadPath } = restoreJobPaths(dir, 'bbbbbbbb');
    fs.writeFileSync(onlyUploadPath, 'orphan bytes');
    const { recordPath: onlyRecordPath } = restoreJobPaths(dir, 'cccccccc');
    writeRestoreJobRecord(onlyRecordPath, { id: 'cccccccc', createdAt: Date.now() });

    const { jobs } = sweepRestoreStagingDir(dir, { now: Date.now(), ttlMs: 60_000 });
    expect(jobs).toHaveLength(0);
    expect(fs.existsSync(onlyUploadPath)).toBe(false);
    expect(fs.existsSync(onlyRecordPath)).toBe(false);
  });

  test('deletes a record that fails to parse as JSON', () => {
    const dir = freshDir('sweep-corrupt-record');
    const { uploadPath, recordPath } = restoreJobPaths(dir, 'dddddddd');
    fs.writeFileSync(uploadPath, 'bytes');
    fs.writeFileSync(recordPath, 'not json');

    const { jobs } = sweepRestoreStagingDir(dir, { now: Date.now(), ttlMs: 60_000 });
    expect(jobs).toHaveLength(0);
    expect(fs.existsSync(uploadPath)).toBe(false);
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  test('deletes an expired job that is not currently protected by the lock', () => {
    const dir = freshDir('sweep-expired');
    const { uploadPath, recordPath } = restoreJobPaths(dir, 'eeeeeeee');
    fs.writeFileSync(uploadPath, 'bytes');
    writeRestoreJobRecord(recordPath, { id: 'eeeeeeee', createdAt: 0, status: 'uploaded' });

    const { jobs } = sweepRestoreStagingDir(dir, { now: 1_000_000, ttlMs: 60_000 });
    expect(jobs).toHaveLength(0);
    expect(fs.existsSync(uploadPath)).toBe(false);
  });

  test('always rehydrates the lock-held job as "interrupted", regardless of TTL or its recorded status', () => {
    const dir = freshDir('sweep-locked-interrupted');
    const { uploadPath, recordPath } = restoreJobPaths(dir, 'f0f0f0f0');
    fs.writeFileSync(uploadPath, 'bytes');
    writeRestoreJobRecord(recordPath, { id: 'f0f0f0f0', createdAt: 0, status: 'applying' });
    acquireRestoreLock(restoreLockPath(dir), 'f0f0f0f0');

    const { jobs, lock } = sweepRestoreStagingDir(dir, { now: 1_000_000, ttlMs: 60_000 });
    expect(lock.jobId).toBe('f0f0f0f0');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ id: 'f0f0f0f0', status: 'interrupted' });
    expect(fs.existsSync(uploadPath)).toBe(true);
  });

  test('rehydrates an incomplete lock-held job as abort-only instead of leaving the lock unreachable', () => {
    const dir = freshDir('sweep-locked-incomplete');
    const id = 'f1f1f1f1';
    fs.writeFileSync(restoreJobPaths(dir, id).uploadPath, 'bytes');
    acquireRestoreLock(restoreLockPath(dir), id);

    const { jobs, lock } = sweepRestoreStagingDir(dir, { now: 1_000_000, ttlMs: 60_000 });

    expect(lock.jobId).toBe(id);
    expect(jobs).toEqual([
      expect.objectContaining({
        id,
        status: 'interrupted',
        recoveryAbortRequired: true,
        error: expect.objectContaining({ code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED' })
      })
    ]);
  });

  test('cleans up stray upload/record tmp files left by a crash mid-write', () => {
    const dir = freshDir('sweep-tmp-files');
    fs.writeFileSync(path.join(dir, 'restore-upload-00000000000000000000000000000000.tmp'), 'x');
    fs.writeFileSync(path.join(dir, 'restore-job-abc.json.12345.999.tmp'), 'x');

    sweepRestoreStagingDir(dir, { now: Date.now(), ttlMs: 60_000 });
    expect(fs.readdirSync(dir)).toHaveLength(0);
  });
});
