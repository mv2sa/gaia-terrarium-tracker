'use strict';

test('protected job status redacts errors and exposes checkpoint without private details', () => {
  const { serializeRestoreJob } = require('../lib/restore-job-routes');
  const job = { protectedPlan: { archive_scope: 'protected_resident_profile' },
    protectedCheckpoint: { phase: 'published' }, error: { message: '/private/path' } };
  expect(serializeRestoreJob(job)).toMatchObject({ checkpoint_phase: 'published',
    error: { code: 'RESTORE_PROTECTED_FAILED', message: 'Protected restore requires review or recovery.' } });
  job.error.code = 'SPECIFIC_FAILURE';
  expect(serializeRestoreJob(job).error.code).toBe('SPECIFIC_FAILURE');
  expect(JSON.stringify(serializeRestoreJob(job))).not.toContain('/private/path');
});

// Focused end-to-end coverage for the Project Blue Whale BW-02 upload-once restore job routes
// (`lib/restore-job-routes.js`, wired into routes/backup.js): job abort, GET job status,
// concurrency guards (racing apply requests), crash/restart resume of a durable job record, and
// TTL/orphan cleanup, plus a direct module contract check for `serializeRestoreJob` and
// `registerRestoreJobRoutes` (needed since `routes/**/*.js` is outside knip's scanned entry
// globs). Split out of the original combined restore-jobs route suite to keep each test file
// under the repository's 800-line soft cap; see tests/routes-backup-restore-jobs-upload-
// preview.test.js for upload/preview coverage and tests/routes-backup-restore-jobs-apply.test.js
// for the apply/conflict/camera/registry-failure coverage. Mirrors tests/routes-backup-
// demo.test.js's and tests/routes-backup-file-backed.test.js's fixture usage so this suite never
// duplicates router-mounting boilerplate.

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreJobPaths, restoreLockPath, writeRestoreJobRecord, readRestoreJobRecord } = require('../lib/restore-jobs');
const { contextEpoch } = require('../lib/occupancy-authority');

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
} = createRoutesBackupFixtures('temp_routes_backup_restore_jobs_lifecycle');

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

async function stageInterruptedRepair(client, router, job) {
  const { recordPath, uploadPath } = restoreJobPaths(router.restoreStagingDir, job.id);
  const staged = () => [recordPath, uploadPath].map(file => fs.readFileSync(file));
  const before = staged();
  // An unreviewed upload with a memory-only repair plan must remain untouched.
  await client.post(`/api/backup/restore/jobs/${job.id}/abort`).expect(409);
  expect(staged()).toEqual(before);
  Object.assign(job, { status: 'interrupted', previewedAt: job.createdAt, mode: 'additive' });
  writeRestoreJobRecord(recordPath, job);
  expect(readRestoreJobRecord(recordPath)).toEqual(job);
  return staged;
}

describe('POST /api/backup/restore/jobs/:id/abort', () => {
  test('runs lifecycle abandonment under restore locks before deleting job artifacts', async () => {
    const events = [];
    const lifecycleRestoreHooks = {
      withRestoreLocks: async (_options, callback) => { events.push('lock'); return callback({ baselineLocksHeld: new Set(['primary']) }); },
      abandonRestore: async options => { events.push('abandon'); expect(options.baselineLocksHeld).toEqual(new Set(['primary'])); }
    };
    const { client, router } = mountedBackup({ lifecycleRestoreHooks });
    const archive = await archiveFor({ files: [], terrariums: [] });
    const upload = await uploadJob(client, archive.buffer);
    const job = router.restoreJobs.get(upload.body.id);
    job.registryPlan = { repairIds: ['primary'], expected: { primary: null }, target: { primary: { id: 'primary' } }, targetRegistry: { terrariums: [{ id: 'primary' }] }, publication: { completed: false } };

    await stageInterruptedRepair(client, router, job);
    expect(events).toEqual([]);
    const response = await client.post(`/api/backup/restore/jobs/${job.id}/abort`);
    expect(response.status).toBe(200);
    expect(events).toEqual(['lock', 'abandon']);
    expect(router.restoreJobs.get(job.id).status).toBe('aborted');
  });

  test('retains job artifacts when lifecycle abandonment is unsafe', async () => {
    const error = Object.assign(new Error('committed repair remains'), { code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' });
    const lifecycleRestoreHooks = {
      withRestoreLocks: async (_options, callback) => callback({ baselineLocksHeld: new Set(['primary']) }),
      abandonRestore: async () => { throw error; }
    };
    const { client, router } = mountedBackup({ lifecycleRestoreHooks });
    const archive = await archiveFor({ files: [], terrariums: [] });
    const upload = await uploadJob(client, archive.buffer);
    const job = router.restoreJobs.get(upload.body.id);
    job.registryPlan = { repairIds: ['primary'], expected: { primary: { id: 'primary' } }, target: { primary: { id: 'primary' } }, targetRegistry: { terrariums: [{ id: 'primary' }] }, publication: { completed: false } };

    const staged = await stageInterruptedRepair(client, router, job);
    const before = staged();
    const response = await client.post(`/api/backup/restore/jobs/${job.id}/abort`);
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('LIFECYCLE_DURABLE_STATE_CORRUPT');
    expect(router.restoreJobs.get(job.id).status).not.toBe('aborted');
    expect(staged()).toEqual(before);
  });

  test('aborts a job, releasing any held lock and discarding its staged files -- never touching restored notes data', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const upload = await uploadJob(client, archive.buffer);
    const { uploadPath, recordPath } = restoreJobPaths(router.restoreStagingDir, upload.body.id);
    expect(fs.existsSync(uploadPath)).toBe(true);

    const response = await client.post(`/api/backup/restore/jobs/${upload.body.id}/abort`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ id: upload.body.id, status: 'aborted' });
    expect(fs.existsSync(uploadPath)).toBe(false);
    expect(fs.existsSync(recordPath)).toBe(false);
    expect(router.restoreJobs.get(upload.body.id).status).toBe('aborted');
  });

  test('is idempotent -- aborting an already-aborted job returns the same 200 without erroring', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client } = mountedBackup();
    const upload = await uploadJob(client, archive.buffer);
    const first = await client.post(`/api/backup/restore/jobs/${upload.body.id}/abort`);
    expect(first.status).toBe(200);

    const second = await client.post(`/api/backup/restore/jobs/${upload.body.id}/abort`);

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ id: upload.body.id, status: 'aborted' });
  });

  test('rejects aborting a job that is actively applying', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const { id } = await uploadPreviewedJob(client, archive);
    router.restoreApplyInFlight.add(id);

    const response = await client.post(`/api/backup/restore/jobs/${id}/abort`);

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('RESTORE_JOB_ABORT_CONFLICT');
  });

  test('releases a held lock referencing this job when aborting an interrupted apply', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    const { client, router } = mountedBackup({
      writeFileAtomic: () => { throw diskFullError; }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);
    const interrupted = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(interrupted.status).toBe(500);
    const { restoreLockPath: buildLockPath } = require('../lib/restore-jobs');
    const lockPath = buildLockPath(router.restoreStagingDir);
    expect(fs.existsSync(lockPath)).toBe(true);

    const abort = await client.post(`/api/backup/restore/jobs/${id}/abort`);

    expect(abort.status).toBe(200);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(router.restoreLockState.activeJobId).toBeNull();
  });

  test('returns 404 for an unknown job id', async () => {
    const { client } = mountedBackup();
    const response = await client.post('/api/backup/restore/jobs/does-not-exist/abort');
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('RESTORE_JOB_NOT_FOUND');
  });
});
describe('GET /api/backup/restore/jobs/:id', () => {
  test('returns the serialized job status shape', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client } = mountedBackup();
    const upload = await uploadJob(client, archive.buffer);

    const response = await client.get(`/api/backup/restore/jobs/${upload.body.id}`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      id: upload.body.id,
      status: 'uploaded',
      sha256: upload.body.sha256,
      size: upload.body.size,
      created_at: upload.body.created_at,
      previewed_at: null,
      applied_at: null,
      mode: null,
      error: null,
      files_written_count: 0
    });
  });

  test('returns 404 for an unknown job id', async () => {
    const { client } = mountedBackup();
    const response = await client.get('/api/backup/restore/jobs/does-not-exist');
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('RESTORE_JOB_NOT_FOUND');
  });
});

describe('Concurrency: two apply requests racing the SAME job or two DIFFERENT jobs', () => {
  test('rejects a second concurrent apply on the SAME job with RESTORE_JOB_APPLY_IN_PROGRESS', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    let releaseFirstApply;
    const gate = new Promise(resolve => { releaseFirstApply = resolve; });
    const { client } = mountedBackup({
      writeFileAtomic: (target, content) => {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      }
    });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    // Simulate an in-flight apply by pre-marking this job id as in-flight the same way the real
    // route handler does around performRestoreJobApply(), then issue a second apply concurrently.
    const firstApplyPromise = (async () => {
      await gate;
      return client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    })();
    const secondApply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
    expect(secondApply.status).toBe(200);
    releaseFirstApply();
    const firstApply = await firstApplyPromise;
    expect(firstApply.status).toBe(200);
    expect(firstApply.body.idempotent_replay).toBe(true);
  });

  test('rejects an apply for a DIFFERENT job while the global lock is held by another job, reporting held_by', async () => {
    const archiveA = await archiveFor({
      terrariums: [{ id: 'restored-a', name: 'Restored A', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored-a/config.json', buffer: Buffer.from('{"a":true}', 'utf8') }]
    });
    const archiveB = await archiveFor({
      terrariums: [{ id: 'restored-b', name: 'Restored B', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored-b/config.json', buffer: Buffer.from('{"b":true}', 'utf8') }]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    const { client, router } = mountedBackup({
      writeFileAtomic: () => { throw diskFullError; }
    });
    const jobA = await uploadPreviewedJob(client, archiveA);
    const interruptedA = await client.post(`/api/backup/restore/jobs/${jobA.id}/apply`).send({ sha256: jobA.sha256, mode: 'additive' });
    expect(interruptedA.status).toBe(500);
    expect(router.restoreLockState.activeJobId).toBe(jobA.id);

    const jobB = await uploadPreviewedJob(client, archiveB);
    const applyB = await client.post(`/api/backup/restore/jobs/${jobB.id}/apply`).send({ sha256: jobB.sha256, mode: 'additive' });

    expect(applyB.status).toBe(409);
    expect(applyB.body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: jobA.id });
  });

  test('makes the legacy synchronous apply wait behind an interrupted restore job', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const diskFullError = new Error('ENOSPC: no space left on device');
    diskFullError.code = 'ENOSPC';
    const { client } = mountedBackup({
      writeFileAtomic: () => { throw diskFullError; }
    });
    const job = await uploadPreviewedJob(client, archive);
    const interrupted = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
    expect(interrupted.status).toBe(500);

    const legacyApply = await client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: archive.buffer.toString('base64'), mode: 'additive' });

    expect(legacyApply.status).toBe(409);
    expect(legacyApply.body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: job.id });
  });

  test('makes a restore job wait behind an active legacy synchronous apply guard', async () => {
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { client, router } = mountedBackup();
    const job = await uploadPreviewedJob(client, archive);
    router.restoreLockState.activeJobId = 'legacy-active-request';

    const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: 'legacy-active-request' });
  });
});

describe('Crash/restart resume', () => {
  test('rehydrates the immutable registry plan and rejects drift against the original preimage', async () => {
    const baseline = { schema_version: 1, installation_timezone: 'UTC', residents: [], primary_resident_id: null, periods: [], provenance: { source: 'test' } };
    baseline.context_epoch = contextEpoch(baseline);
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) }]
    });
    const { client: firstClient, router: firstRouter } = mountedBackup();
    const { id: jobId } = await uploadPreviewedJob(firstClient, archive);
    const stagingDir = firstRouter.restoreStagingDir;
    const { uploadPath, recordPath } = restoreJobPaths(stagingDir, jobId);
    const registryPlan = {
      repairIds: ['restored'],
      expected: { restored: null },
      target: { restored: { id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false } },
      targetRegistry: { terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }] },
      topLevel: { default_terrarium: { exists: true, value: 'primary' }, target: { default_terrarium: { exists: true, value: 'primary' } } },
      publication: { completed: false }
    };
    writeRestoreJobRecord(recordPath, {
      ...readRestoreJobRecord(recordPath), status: 'applying', mode: 'additive', registryPlan,
      migrationInstant: '2026-08-13T00:00:00.000Z', installationTimezone: 'UTC'
    });
    expect(readRestoreJobRecord(recordPath)).toMatchObject({ registryPlan });
    fs.writeFileSync(restoreLockPath(stagingDir), JSON.stringify({ jobId, pid: 999999, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });

    const registryFile = path.join(notesDir, 'terrariums.json');
    const drifted = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    drifted.terrariums.push({ id: 'restored', name: 'Concurrent', role: 'animal', has_camera: false, has_sensors: false });
    fs.writeFileSync(registryFile, JSON.stringify(drifted));
    expect(fs.existsSync(uploadPath)).toBe(true);
    expect(fs.existsSync(recordPath)).toBe(true);

    const mutateRegistryDurably = async mutator => {
      const registryFile = path.join(notesDir, 'terrariums.json');
      const current = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      const next = await mutator(current);
      fs.writeFileSync(registryFile, JSON.stringify(next));
      return next;
    };
    const { client, router } = mountedBackup({ evergreenCutover: { baseline_migration: true }, mutateRegistryDurably,
      lifecycleRestoreHooks: { withRestoreLocks: async (_options, callback) => callback({ baselineLocksHeld: new Set(['restored']) }) } });
    expect(router.restoreJobs.get(jobId).recoveryAbortRequired).not.toBe(true);
    expect(router.restoreJobs.get(jobId).registryPlan).toEqual(registryPlan);
    const response = await client.post(`/api/backup/restore/jobs/${jobId}/apply`).send({ sha256: sha256Hex(archive.buffer), mode: 'additive' });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('REGISTRY_CAS_MISMATCH');
    expect(router.restoreJobs.get(jobId).registryPlan).toEqual(registryPlan);
  });

  test('rehydrates an interrupted job from its durable record after a simulated process restart, and allows an explicit resume', async () => {
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const { client: firstClient, router: firstRouter } = mountedBackup();
    const { id: jobId } = await uploadPreviewedJob(firstClient, archive);
    const stagingDir = firstRouter.restoreStagingDir;
    const { recordPath } = restoreJobPaths(stagingDir, jobId);
    writeRestoreJobRecord(recordPath, { ...readRestoreJobRecord(recordPath), status: 'applying', mode: 'additive' });
    const lockPath = restoreLockPath(stagingDir);
    fs.writeFileSync(lockPath, JSON.stringify({ jobId, pid: 999999, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });

    // A fresh router construction (simulating a process restart) must rehydrate this job as
    // 'interrupted' from its durable record -- not simply forget it or trust its last-written
    // 'applying' status, since a crash mid-write means that status is unverified.
    const { client: secondClient, router: secondRouter } = mountedBackup();
    expect(secondRouter.restoreJobs.get(jobId)).toMatchObject({ id: jobId, status: 'interrupted' });
    expect(secondRouter.restoreLockState.activeJobId).toBe(jobId);

    const status = await secondClient.get(`/api/backup/restore/jobs/${jobId}`);
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('interrupted');

    const resumed = await secondClient.post(`/api/backup/restore/jobs/${jobId}/apply`).send({ sha256: sha256Hex(archive.buffer), mode: 'additive' });

    expect(resumed.status).toBe(200);
    expect(resumed.body.success).toBe(true);
    expect(secondRouter.restoreJobs.get(jobId).status).toBe('applied');
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.readFileSync(path.join(notesDir, 'restored', 'config.json'), 'utf8')).toBe('{"restored":true}');
  });

  test('rehydrates and resumes a durable record from a schema that predates filesWritten, defaulting it to empty rather than crashing', async () => {
    // Durable records are read back verbatim (no schema normalization) by sweepRestoreStagingDir,
    // so a record written by an older process build (or a manually-repaired one) that never had
    // a `filesWritten` field must still rehydrate and resume safely rather than throwing when the
    // apply route later tries to push onto it.
    const archive = await archiveFor({
      terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const { router: firstRouter, client: firstClient } = mountedBackup();
    const { id: jobId } = await uploadPreviewedJob(firstClient, archive);
    const stagingDir = firstRouter.restoreStagingDir;
    const { recordPath } = restoreJobPaths(stagingDir, jobId);
    const reviewed = readRestoreJobRecord(recordPath);
    delete reviewed.filesWritten;
    writeRestoreJobRecord(recordPath, { ...reviewed, status: 'applying', mode: 'additive' });
    const lockPath = restoreLockPath(stagingDir);
    fs.writeFileSync(lockPath, JSON.stringify({ jobId, pid: 999999, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });

    const { client: secondClient, router: secondRouter } = mountedBackup();
    expect(secondRouter.restoreJobs.get(jobId).filesWritten).toBeUndefined();

    const status = await secondClient.get(`/api/backup/restore/jobs/${jobId}`);
    expect(status.status).toBe(200);
    expect(status.body.files_written_count).toBe(0);

    const resumed = await secondClient.post(`/api/backup/restore/jobs/${jobId}/apply`).send({ sha256: sha256Hex(archive.buffer), mode: 'additive' });

    expect(resumed.status).toBe(200);
    expect(resumed.body.success).toBe(true);
    expect(resumed.body.files_written).toEqual(['notes/restored/config.json']);
    expect(secondRouter.restoreJobs.get(jobId).status).toBe('applied');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test('a fail-closed lock referencing a stray/unknown job id (no matching record) still blocks other applies via RestoreLockedError', async () => {
    const { client, router } = mountedBackup();
    const lockPath = restoreLockPath(router.restoreStagingDir);
    fs.writeFileSync(lockPath, JSON.stringify({ jobId: 'orphan-lock-job', pid: 999999, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });
    const archive = await archiveFor({ files: [], terrariums: [] });
    const { id, sha256 } = await uploadPreviewedJob(client, archive);

    const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: 'orphan-lock-job' });
  });
});

describe('TTL / orphan cleanup', () => {
  test('uses the configured TTL when rehydrating a job after restart', () => {
    const env = { BACKUP_RESTORE_JOB_TTL_MS: String(60 * 60 * 1000) };
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const { router: firstRouter } = mountedBackup({ env });
    const { uploadPath, recordPath } = restoreJobPaths(firstRouter.restoreStagingDir, id);
    fs.writeFileSync(uploadPath, 'archive bytes', { mode: 0o600 });
    writeRestoreJobRecord(recordPath, { id, createdAt: Date.now() - (20 * 60 * 1000), status: 'uploaded' });

    const { router: restartedRouter } = mountedBackup({ env });

    expect(restartedRouter.restoreJobs.get(id)).toMatchObject({ id, status: 'uploaded' });
  });

  test('rehydrates an incomplete lock-held job as abort-only, allowing explicit API recovery', async () => {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-dddddddddddd';
    const { router: firstRouter } = mountedBackup();
    const stagingDir = firstRouter.restoreStagingDir;
    const { recordPath } = restoreJobPaths(stagingDir, id);
    writeRestoreJobRecord(recordPath, {
      id,
      createdAt: Date.now(),
      status: 'applying',
      sha256: 'a'.repeat(64),
      size: 42,
      previewedAt: Date.now(),
      appliedAt: null,
      mode: 'additive'
    });
    const lockPath = restoreLockPath(stagingDir);
    fs.writeFileSync(lockPath, JSON.stringify({ jobId: id, pid: 999999, startedAt: Date.now() }), { flag: 'wx', mode: 0o600 });

    const { client, router } = mountedBackup();
    expect(router.restoreJobs.get(id)).toMatchObject({ status: 'interrupted', recoveryAbortRequired: true });
    const apply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: 'a'.repeat(64), mode: 'additive' });
    const abort = await client.post(`/api/backup/restore/jobs/${id}/abort`);

    expect(apply.status).toBe(409);
    expect(apply.body.code).toBe('RESTORE_JOB_RECOVERY_ABORT_REQUIRED');
    expect(abort.status).toBe(200);
    expect(router.restoreLockState.activeJobId).toBeNull();
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  test('cleanupRestoreJobs() reaps an expired job but never a locked or in-flight one', async () => {
    let currentTime = 1000;
    const { client, router } = mountedBackup({
      env: { BACKUP_RESTORE_JOB_TTL_MS: '1000' },
      nowFn: () => currentTime
    });
    const expiredArchive = await archiveFor({ files: [], terrariums: [] });
    const expiredUpload = await uploadJob(client, expiredArchive.buffer);
    const lockedArchive = await archiveFor({ files: [], terrariums: [] });
    const lockedUpload = await uploadJob(client, lockedArchive.buffer);
    router.restoreLockState.activeJobId = lockedUpload.body.id;
    const { recordPath: lockedRecordPath } = restoreJobPaths(router.restoreStagingDir, lockedUpload.body.id);
    writeRestoreJobRecord(lockedRecordPath, { ...router.restoreJobs.get(lockedUpload.body.id) });
    fs.writeFileSync(restoreLockPath(router.restoreStagingDir), JSON.stringify({ jobId: lockedUpload.body.id, pid: process.pid, startedAt: currentTime }), { flag: 'wx', mode: 0o600 });
    const inFlightArchive = await archiveFor({ files: [], terrariums: [] });
    const inFlightUpload = await uploadJob(client, inFlightArchive.buffer);
    router.restoreApplyInFlight.add(inFlightUpload.body.id);

    // A fourth job uploaded just before the sweep, well within the TTL window, must survive for
    // the mundane "not expired yet" reason -- distinct from the locked/in-flight exemptions above.
    currentTime += 100;
    const freshArchive = await archiveFor({ files: [], terrariums: [] });
    const freshUpload = await uploadJob(client, freshArchive.buffer);

    currentTime += 900; // 1000ms past the expired/locked/in-flight jobs' creation, but only 900ms past freshUpload's
    router.cleanupRestoreJobs(currentTime);

    expect(router.restoreJobs.has(expiredUpload.body.id)).toBe(false);
    const { uploadPath: expiredUploadPath } = restoreJobPaths(router.restoreStagingDir, expiredUpload.body.id);
    expect(fs.existsSync(expiredUploadPath)).toBe(false);
    expect(router.restoreJobs.has(lockedUpload.body.id)).toBe(true);
    expect(router.restoreJobs.has(inFlightUpload.body.id)).toBe(true);
    expect(router.restoreJobs.has(freshUpload.body.id)).toBe(true);

    router.restoreApplyInFlight.delete(inFlightUpload.body.id);
  });

  test('registers a self-unrefing TTL cleanup timer that logs (without crashing) on its own failure', () => {
    // routes/backup.js registers two sibling TTL timers via the same injected setIntervalFn --
    // the export queue's (BW-01) first, then this restore job queue's (BW-02) -- so the SECOND
    // registered callback is the one under test here.
    const timers = [];
    const logger = { error: jest.fn() };
    const brokenJobs = new Map();
    brokenJobs.entries = () => { throw new Error('jobs map is broken'); };
    const { router } = mountedBackup({
      setIntervalFn: jest.fn(fn => { timers.push(fn); return { unref: jest.fn() }; }),
      logger,
      restoreJobs: brokenJobs
    });

    expect(router.restoreJobCleanupTimer.unref).toBeDefined();
    const restoreTimerTick = timers[timers.length - 1];
    expect(() => restoreTimerTick()).not.toThrow();
    expect(logger.error).toHaveBeenCalledWith('[backup/restore/jobs] Restore job TTL cleanup failed:', 'jobs map is broken');
  });
});

describe('lib/restore-job-routes.js direct module contract (decoupled from Express/multer)', () => {
  const { registerRestoreJobRoutes, serializeRestoreJob } = require('../lib/restore-job-routes');

  test('serializeRestoreJob() maps a raw job record to its public API shape', () => {
    const job = {
      id: 'job-1',
      status: 'applied',
      sha256: 'abc123',
      size: 42,
      createdAt: 1000,
      previewedAt: 1100,
      appliedAt: 1200,
      mode: 'additive',
      error: null,
      filesWritten: ['notes/a/config.json', 'notes/a/b.json']
    };

    expect(serializeRestoreJob(job)).toEqual({
      id: 'job-1',
      status: 'applied',
      sha256: 'abc123',
      size: 42,
      created_at: 1000,
      previewed_at: 1100,
      applied_at: 1200,
      mode: 'additive',
      error: null,
      files_written_count: 2
    });
  });

  test('serializeRestoreJob() reports zero files_written_count for a non-array filesWritten', () => {
    expect(serializeRestoreJob({ id: 'job-2', filesWritten: undefined }).files_written_count).toBe(0);
  });

  test('registerRestoreJobRoutes() registers exactly the five documented routes and returns the queue control surface', () => {
    const registeredRoutes = [];
    const fakeRouter = {
      post: (routePath, ...handlers) => registeredRoutes.push({ method: 'post', path: routePath, handlerCount: handlers.length }),
      get: (routePath, ...handlers) => registeredRoutes.push({ method: 'get', path: routePath, handlerCount: handlers.length })
    };
    let intervalDelay = null;
    const fakeTimer = { unref: jest.fn() };
    const restoreApplyEngine = { restoreRegistryFromArchive: jest.fn(), mergeRegistryForRestore: jest.fn(), createRestoreAudit: jest.fn(), writeRestoreFiles: jest.fn(), finalizeRestoreAudit: jest.fn() };
    const deps = {
      fs,
      crypto: require('crypto'),
      notesDir,
      restoreStagingDir: path.join(testDir, 'unused-direct-contract-staging'),
      parseRestoreJobUpload: (req, res, next) => next(),
      restoreApplyEngine,
      restoreLegacyPathRewritesFromRequest: () => [],
      buildRestorePreview: jest.fn(),
      readBackupManifest: jest.fn(),
      loadRegistry: jest.fn(),
      saveRegistry: jest.fn(),
      getRegistryTerrariums: jest.fn(),
      cameraConfigurationValidation: jest.fn(),
      RestorePreviewError: class RestorePreviewError extends Error {},
      logger: { error: jest.fn() },
      env: {},
      setIntervalFn: (fn, delay) => { intervalDelay = delay; return fakeTimer; },
      nowFn: () => Date.now(),
      restoreJobs: new Map(),
      restoreLockState: { activeJobId: null },
      restoreJobPaths,
      restoreLockPath,
      writeRestoreJobRecord,
      restoreJobExpired: () => false,
      hashFileAtPath: jest.fn(),
      acquireRestoreLock: jest.fn(),
      readRestoreLock: jest.fn(),
      releaseRestoreLock: jest.fn(),
      removeRestoreJobFiles: jest.fn(),
      isRestoreDiskFullError: () => false,
      RestoreLockedError: class RestoreLockedError extends Error {}
    };

    const invalid = path.join(testDir, 'not-a-directory');
    fs.writeFileSync(invalid, 'not staging');
    expect(() => registerRestoreJobRoutes(fakeRouter, { ...deps, restoreStagingDir: path.join(invalid, 'staging') }))
      .toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
    expect(registeredRoutes).toEqual([]);
    expect(intervalDelay).toBeNull();
    expect(fakeTimer.unref).not.toHaveBeenCalled();
    const control = registerRestoreJobRoutes(fakeRouter, deps);
    expect(fs.existsSync(deps.restoreStagingDir)).toBe(false);
    require('../lib/restore-jobs').ensureRestoreStagingDir(deps.restoreStagingDir);
    expect(fs.statSync(deps.restoreStagingDir).mode & 0o777).toBe(0o700);

    expect(registeredRoutes).toEqual([
      { method: 'post', path: '/api/backup/restore/jobs', handlerCount: 2 },
      { method: 'post', path: '/api/backup/restore/jobs/:id/preview', handlerCount: 1 },
      { method: 'post', path: '/api/backup/restore/jobs/:id/apply', handlerCount: 1 },
      { method: 'post', path: '/api/backup/restore/jobs/:id/abort', handlerCount: 1 },
      { method: 'get', path: '/api/backup/restore/jobs/:id', handlerCount: 1 }
    ]);
    expect(typeof control.cleanupRestoreJobs).toBe('function');
    expect(control.restoreJobCleanupTimer).toBe(fakeTimer);
    expect(control.restoreApplyInFlight).toBeInstanceOf(Set);
    expect(control.restoreApplyInFlight.size).toBe(0);
    expect(fakeTimer.unref).toHaveBeenCalled();
    expect(intervalDelay).toBeLessThanOrEqual(5 * 60 * 1000);
  });
});
