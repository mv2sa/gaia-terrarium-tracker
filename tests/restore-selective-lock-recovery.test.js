'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  acquireRestoreLock,
  readRestoreLock,
  restoreJobPaths,
  restoreLockPath,
  sweepRestoreStagingDir,
  writeRestoreJobRecord
} = require('../lib/restore-jobs');

describe('selective restore terminal lock recovery', () => {
  let stagingDir;
  let id;

  beforeEach(() => {
    stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-selective-recovery-'));
    id = 'a'.repeat(32);
  });

  afterEach(() => fs.rmSync(stagingDir, { recursive: true, force: true }));

  function appliedRecord({ authority = false, overrides = {} } = {}) {
    const written = ['notes/terrariums.json', 'notes/habitat/enclosure_baseline.json'];
    const result = {
      success: true,
      job_id: id,
      archive_scope: 'selective',
      files_written: written,
      ...(authority ? { sensor_authority: { status: 'dormant', dla_root: 'b'.repeat(64) } } : {})
    };
    const record = {
      id,
      createdAt: Date.now(),
      appliedAt: 200,
      status: 'applied',
      sha256: 'c'.repeat(64),
      size: 123,
      filesWritten: written,
      selectivePlan: {
        archive_scope: 'selective',
        manifest: {
          version: 2,
          archive_scope: 'selective',
          files: written.map(file => ({ path: file })),
          sensor_authority: authority ? { dla_root: 'b'.repeat(64) } : null
        }
      },
      registryPlan: {
        repairIds: ['habitat'],
        expected: { habitat: null },
        target: { habitat: { id: 'habitat' } },
        targetRegistry: { terrariums: [{ id: 'habitat' }] },
        publication: { completed: true }
      },
      result,
      ...(authority ? {
        recoveryId: 'recovery-1',
        dlaPublished: true,
        dlaCheckpoint: { phase: 'published', recoveryId: 'recovery-1', dlaRoot: 'b'.repeat(64), publishedAt: 190 },
        sensorAuthorityResult: result.sensor_authority
      } : {}),
      ...overrides
    };
    const { recordPath, uploadPath } = restoreJobPaths(stagingDir, id);
    writeRestoreJobRecord(recordPath, record);
    fs.writeFileSync(uploadPath, 'immutable staged archive', { mode: 0o600 });
    return record;
  }

  test('restart releases the same selective job lock and subsequent sweeps keep the cached success', () => {
    const record = appliedRecord();
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.lock).toBeNull();
    expect(readRestoreLock(lockPath)).toBeNull();
    expect(recovered.jobs).toEqual([record]);
    const next = acquireRestoreLock(lockPath, 'b'.repeat(32));
    expect(next.jobId).toBe('b'.repeat(32));
    expect(readRestoreLock(lockPath)).toEqual(next);
    const { recordPath } = restoreJobPaths(stagingDir, id);
    const persisted = fs.readFileSync(recordPath, 'utf8');
    const again = sweepRestoreStagingDir(stagingDir);
    expect(again.jobs.find(job => job.id === id)).toEqual(record);
    expect(again.lock).toEqual(next);
    expect(fs.readFileSync(recordPath, 'utf8')).toBe(persisted);
    expect(held.token).not.toBe(next.token);
  });

  test('published sensor authority DLA is retained while its terminal selective lock is recovered', () => {
    const record = appliedRecord({ authority: true });
    const publishedDla = path.join(stagingDir, 'published-dla.sqlite');
    fs.writeFileSync(publishedDla, 'published DLA bytes', { mode: 0o600 });
    const before = fs.readFileSync(publishedDla);
    const lockPath = restoreLockPath(stagingDir);
    acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.jobs[0]).toMatchObject({
      status: 'applied',
      dlaPublished: true,
      dlaCheckpoint: { phase: 'published', recoveryId: 'recovery-1' },
      sensorAuthorityResult: { status: 'dormant' },
      result: { success: true, sensor_authority: { status: 'dormant' } }
    });
    expect(readRestoreLock(lockPath)).toBeNull();
    expect(fs.readFileSync(publishedDla)).toEqual(before);
    expect(fs.statSync(publishedDla).mode & 0o777).toBe(0o600);
    expect(record.dlaCheckpoint.phase).toBe('published');
  });

  test('pre-terminal applying record remains interrupted and keeps its lock for resume', () => {
    const record = appliedRecord({ overrides: { status: 'applying', appliedAt: undefined, result: undefined } });
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.jobs[0]).toMatchObject({ id, status: 'interrupted' });
    expect(recovered.lock).toEqual(held);
    expect(readRestoreLock(lockPath)).toEqual(held);
  });

  test('foreign job and operation-token locks are never released as selective-owned locks', () => {
    const record = appliedRecord();
    const lockPath = restoreLockPath(stagingDir);
    const foreign = acquireRestoreLock(lockPath, 'd'.repeat(32));

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(readRestoreLock(lockPath)).toEqual(foreign);
    expect(recovered.jobs.find(job => job.id === id)).toEqual(record);
    expect(recovered.jobs.find(job => job.id === foreign.jobId)).toMatchObject({
      id: foreign.jobId,
      status: 'interrupted',
      recoveryAbortRequired: true
    });

    fs.unlinkSync(lockPath);
    const operationLock = acquireRestoreLock(lockPath, id, 'protected-operation-token');
    const operationRecovery = sweepRestoreStagingDir(stagingDir);
    expect(operationRecovery.jobs[0]).toMatchObject({ status: 'applied', protectedLockCleanupPending: true });
    expect(readRestoreLock(lockPath)).toEqual(operationLock);
  });

  test.each([
    ['missing completion journal', { filesWritten: undefined }],
    ['wrong record identity', { id: 'e'.repeat(32) }],
    ['unpublished registry', { registryPlan: {
      repairIds: ['habitat'], expected: { habitat: null }, target: { habitat: { id: 'habitat' } },
      targetRegistry: { terrariums: [{ id: 'habitat' }] }, publication: { completed: false }
    } }]
  ])('malformed terminal proof (%s) fails closed without releasing lock', (_label, overrides) => {
    appliedRecord({ overrides });
    const lockPath = restoreLockPath(stagingDir);
    const held = acquireRestoreLock(lockPath, id);

    const recovered = sweepRestoreStagingDir(stagingDir);

    expect(recovered.jobs[0]).toMatchObject({ id, status: 'interrupted' });
    expect(readRestoreLock(lockPath)).toEqual(held);
  });

  test('terminal record with an already-released lock remains an idempotent cached success', () => {
    const record = appliedRecord();
    const recovered = sweepRestoreStagingDir(stagingDir);
    expect(recovered.lock).toBeNull();
    expect(recovered.jobs).toEqual([record]);
    expect(sweepRestoreStagingDir(stagingDir)).toEqual(recovered);
  });
});
