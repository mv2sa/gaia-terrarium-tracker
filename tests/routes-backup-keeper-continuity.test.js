'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { buildKeeperContinuityArchiveForEvents } = require('../lib/continuity-archive');
const { restoreJobPaths, restoreLockPath, readRestoreJobRecord, acquireRestoreLock, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { classifyRestoreManifest } = require('../lib/restore-protected-preview');

const EVENT = { event_id: '550e8400-e29b-41d4-a716-446655440000',
  timestamp: '2026-08-14T11:59:00.000Z', transition: 'self_owner_demoted',
  actor_label: 'Primary keeper', subject_label: 'Primary keeper' };
const fixtures = createRoutesBackupFixtures('temp_routes_backup_keeper_continuity');

beforeEach(fixtures.resetFixtures);
afterAll(fixtures.cleanTestDir);

async function archiveFor(service, events = [EVENT]) {
  await service.applyMerge(events);
  return buildKeeperContinuityArchiveForEvents({ continuityService: service,
    eventIds: events.map(event => event.event_id), generatedAt: '2026-08-14T12:00:00.000Z' });
}

async function uploadAndPreview(client, archive) {
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'continuity.zip');
  expect(upload.status).toBe(201);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
  expect(preview.status).toBe(200);
  return { ...upload.body, preview };
}

async function waitForTerminalExport(job) {
  const terminal = () => job.status === 'ready' || job.status === 'failed';
  for (let turn = 0; turn < 250 && !terminal(); turn++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  if (!terminal()) throw new Error(`Continuity export ${job.id} did not settle (status: ${job.status}).`);
}

test('Owner export is fail-closed and emits only the selected continuity manifest', async () => {
  const continuityService = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  await continuityService.applyMerge([EVENT]);
  const denied = fixtures.mountedBackup({ continuityService, authorizeOwner: async () => false });
  expect((await denied.client.post('/api/backup/export/jobs/keeper-continuity')
    .send({ event_ids: [EVENT.event_id] })).status).toBe(403);
  const missingAuthority = fixtures.mountedBackup({ continuityService });
  expect((await missingAuthority.client.post('/api/backup/export/keeper-continuity')
    .send({ event_ids: [EVENT.event_id] })).status).toBe(403);

  const allowed = fixtures.mountedBackup({ continuityService, authorizeOwner: async () => true });
  expect((await allowed.client.post('/api/backup/export/jobs/keeper-continuity')
    .send({ event_ids: [EVENT.event_id, EVENT.event_id] })).body.code)
    .toBe('KEEPER_CONTINUITY_EXPORT_IDS_INVALID');
  const accepted = await allowed.client.post('/api/backup/export/jobs/keeper-continuity')
    .send({ event_ids: [EVENT.event_id] });
  expect(accepted.status).toBe(202);
  const job = allowed.router.backupExportJobs.get(accepted.body.job_id);
  await waitForTerminalExport(job);
  expect(job).toMatchObject({ status: 'ready', archiveScope: 'keeper_continuity', subject: { event_count: 1 } });
  const entries = await fixtures.listZipEntries(job.path);
  expect(entries.map(entry => entry.name)).toEqual(['backup-manifest.json']);

  const active = fixtures.mountedBackup({ continuityService, authorizeOwner: async () => true,
    backupExportJobs: new Map([['active', { id: 'active', status: 'queued', phase: 'queued' }]]),
    backupExportState: { activeJobId: 'active' } });
  expect((await active.client.post('/api/backup/export/jobs/keeper-continuity')
    .send({ event_ids: [EVENT.event_id] })).status).toBe(409);

  const failingService = { snapshot: jest.fn(async () => { throw Object.assign(new Error('offline'), { code: 'CONTINUITY_OFFLINE' }); }) };
  const failing = fixtures.mountedBackup({ continuityService: failingService, authorizeOwner: async () => true });
  const failedResponse = await failing.client.post('/api/backup/export/jobs/keeper-continuity')
    .send({ event_ids: [EVENT.event_id] });
  const failedJob = failing.router.backupExportJobs.get(failedResponse.body.job_id);
  await waitForTerminalExport(failedJob);
  expect(failedJob).toMatchObject({ status: 'failed', error: { code: 'CONTINUITY_OFFLINE' } });

  const state = { activeJobId: null };
  const fallbackFailure = { snapshot: jest.fn(async () => {
    state.activeJobId = 'another-job';
    throw new Error('plain failure');
  }) };
  const unlink = jest.spyOn(fixtures.fs, 'unlinkSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
  });
  try {
    const fallback = fixtures.mountedBackup({ continuityService: fallbackFailure,
      authorizeOwner: async () => true, backupExportState: state });
    const response = await fallback.client.post('/api/backup/export/jobs/keeper-continuity')
      .send({ event_ids: [EVENT.event_id] });
    const fallbackJob = fallback.router.backupExportJobs.get(response.body.job_id);
    await waitForTerminalExport(fallbackJob);
    expect(fallbackJob).toMatchObject({ status: 'failed', error: { code: 'BACKUP_EXPORT_FAILED', message: 'plain failure' } });
    expect(state.activeJobId).toBe('another-job');
  } finally {
    unlink.mockRestore();
  }
});

test('upload-once continuity restore previews privately, applies under the global lock, and creates no auth', async () => {
  const sourceRoot = fixtures.path.join(fixtures.testDir, 'source');
  const source = createKeeperContinuityService({ notesDir: sourceRoot });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const realApply = target.applyMergeAtBoundary.bind(target); let sawLock = false;
  target.applyMergeAtBoundary = (events, boundary) => {
    sawLock = fixtures.fs.existsSync(restoreLockPath(router.restoreStagingDir));
    return realApply(events, boundary);
  };
  const mounted = fixtures.mountedBackup({ continuityService: target });
  const { client, router } = mounted;
  const staged = await uploadAndPreview(client, archive);
  expect(staged.preview.body.preview).toEqual({ source: 'keeper_continuity_restore_preview',
    live_writes_performed: false, archive_scope: 'keeper_continuity', event_count: 1,
    additions: 1, no_ops: 0, conflicting_ids: [], result_count: 1 });
  const applied = await client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(applied.status).toBe(200); expect(sawLock).toBe(true);
  expect((await target.snapshot()).events).toEqual([EVENT]);
  expect(fixtures.fs.existsSync(fixtures.path.join(fixtures.notesDir, 'auth'))).toBe(false);
  expect(fixtures.fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
});

test('continuity jobs require the service and additive mode', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source') });
  const archive = await archiveFor(source);
  const unavailable = fixtures.mountedBackup();
  const upload = await unavailable.client.post('/api/backup/restore/jobs')
    .attach('archive', archive.buffer, 'continuity.zip');
  const preview = await unavailable.client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
  expect(preview.status).toBe(500); expect(preview.body.code).toBe('KEEPER_CONTINUITY_SERVICE_UNAVAILABLE');

  const typedNoStatus = fixtures.mountedBackup({ continuityService: {
    previewMerge: async () => { throw Object.assign(new Error('unavailable'), { code: 'KEEPER_CONTINUITY_SERVICE_UNAVAILABLE' }); }
  } });
  const typedUpload = await typedNoStatus.client.post('/api/backup/restore/jobs')
    .attach('archive', archive.buffer, 'continuity.zip');
  const typedPreview = await typedNoStatus.client.post(`/api/backup/restore/jobs/${typedUpload.body.id}/preview`).send({});
  expect(typedPreview.status).toBe(500); expect(typedPreview.body.code).toBe('KEEPER_CONTINUITY_SERVICE_UNAVAILABLE');

  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const mounted = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(mounted.client, archive);
  const overwrite = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'overwrite' });
  expect(overwrite.status).toBe(400); expect(overwrite.body.code).toBe('UNSUPPORTED_RESTORE_MODE');
});

test('shared restore classifier rejects malformed continuity manifests without widening v1', async () => {
  const malformed = await fixtures.createZipBuffer([{ name: 'backup-manifest.json',
    content: '{"format":"terrarium-tracker-backup","version":2,"archive_scope":"keeper_continuity","events":[]}' }]);
  await expect(classifyRestoreManifest(malformed.buffer)).resolves.toMatchObject({ kind: 'unsupported',
    code: 'UNSUPPORTED_MANIFEST', continuity_code: 'KEEPER_CONTINUITY_MANIFEST_INVALID' });
  const v1 = await fixtures.archiveFor({ files: [], terrariums: [] });
  await expect(classifyRestoreManifest(v1.buffer)).resolves.toMatchObject({ kind: 'v1' });
});

test('preview exposes only a conflicting event ID for immutable-content conflict', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-conflict') });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  await target.applyMerge([{ ...EVENT, actor_label: 'Different snapshot' }]);
  const mounted = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(mounted.client, archive);
  expect(staged.preview.body.preview).toEqual({ source: 'keeper_continuity_restore_preview',
    live_writes_performed: false, archive_scope: 'keeper_continuity', event_count: 1,
    additions: 0, no_ops: 0, conflicting_ids: [EVENT.event_id], result_count: 1 });
  expect(JSON.stringify(staged.preview.body.preview)).not.toContain('Different snapshot');
});

test('authority conflict inserted after preview aborts before mutation and releases the restore lock', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-late-conflict') });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const mounted = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(mounted.client, archive);

  await target.applyMerge([{ ...EVENT, actor_label: 'Inserted after preview' }]);
  const applied = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(applied.status).toBe(409);
  expect(applied.body.code).toBe('KEEPER_CONTINUITY_CONFLICT');
  expect((await target.snapshot()).events).toHaveLength(1);
  expect(fixtures.fs.existsSync(restoreLockPath(mounted.router.restoreStagingDir))).toBe(false);

  const aborted = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`).send({});
  expect(aborted.status).toBe(200);
  expect(aborted.body.status).toBe('aborted');
});

test('crash after authority publication retains the lock, forbids abort, and resumes idempotently after restart', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source') });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const first = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(first.client, archive);
  const originalApply = target.applyMergeAtBoundary.bind(target); let crash = true;
  target.applyMergeAtBoundary = async (events, boundary) => {
    const result = await originalApply(events, boundary);
    if (crash) { crash = false; throw new Error('crash after authority write'); }
    return result;
  };
  const interrupted = await first.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(interrupted.status).toBe(500);
  const interruptedStatus = await first.client.get(`/api/backup/restore/jobs/${staged.id}`);
  expect(interruptedStatus.body).toMatchObject({ restore_scope: 'keeper_continuity', recovery_required: true,
    checkpoint_phase: 'roll_forward_boundary' });
  expect(first.router.restoreJobs.get(staged.id)).toMatchObject({ status: 'interrupted',
    continuityCheckpoint: { phase: 'roll_forward_boundary' } });
  expect((await target.snapshot()).events).toEqual([EVENT]);
  expect((await first.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).body.code)
    .toBe('KEEPER_CONTINUITY_ABORT_FORBIDDEN');
  expect(fixtures.fs.existsSync(restoreLockPath(first.router.restoreStagingDir))).toBe(true);

  target.applyMergeAtBoundary = originalApply;
  const restarted = fixtures.mountedBackup({ continuityService: target });
  expect(restarted.router.restoreJobs.get(staged.id).status).toBe('interrupted');
  const resumed = await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(resumed.status).toBe(200);
  expect(resumed.body).toMatchObject({ additions: 0, no_ops: 1, result_count: 1 });
  expect(readRestoreJobRecord(restoreJobPaths(restarted.router.restoreStagingDir, staged.id).recordPath))
    .toMatchObject({ status: 'applied', continuityCheckpoint: { phase: 'publication' } });
  expect(fixtures.fs.existsSync(restoreLockPath(restarted.router.restoreStagingDir))).toBe(false);
});

test('upload-once continuity resume after a pre-apply crash checkpoints before authority write and recovers after restart', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-pre-apply-crash') });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const first = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(first.client, archive);
  const paths = restoreJobPaths(first.router.restoreStagingDir, staged.id);

  // Crash after the shared restore lock and interrupted record are durable, but
  // before applyContinuityJob can perform its preflight or write its boundary.
  acquireRestoreLock(restoreLockPath(first.router.restoreStagingDir), staged.id);
  const interruptedRecord = { ...first.router.restoreJobs.get(staged.id), status: 'interrupted' };
  delete interruptedRecord.continuityCheckpoint;
  writeRestoreJobRecord(paths.recordPath, interruptedRecord);

  const originalApply = target.applyMergeAtBoundary.bind(target);
  let crash = true;
  target.applyMergeAtBoundary = async (events, boundary) => {
    const result = await originalApply(events, async () => {
      await boundary();
      expect(readRestoreJobRecord(paths.recordPath)).toMatchObject({
        status: 'applying', continuityCheckpoint: { phase: 'roll_forward_boundary' }
      });
    });
    if (crash) { crash = false; throw new Error('crash after authority write'); }
    return result;
  };
  const restarted = fixtures.mountedBackup({ continuityService: target });
  expect(restarted.router.restoreJobs.get(staged.id)).toMatchObject({ status: 'interrupted' });

  const interrupted = await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(interrupted.status).toBe(500);
  expect(readRestoreJobRecord(paths.recordPath)).toMatchObject({ status: 'interrupted', continuityCheckpoint: { phase: 'roll_forward_boundary' } });
  expect((await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).body.code)
    .toBe('KEEPER_CONTINUITY_ABORT_FORBIDDEN');

  target.applyMergeAtBoundary = originalApply;
  const resumed = await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(resumed.status).toBe(200);
  expect(resumed.body).toMatchObject({ additions: 0, no_ops: 1, result_count: 1 });
  expect(readRestoreJobRecord(paths.recordPath)).toMatchObject({ status: 'applied', continuityCheckpoint: { phase: 'publication' } });
  expect((await target.snapshot()).events).toEqual([EVENT]);
  expect(fixtures.fs.existsSync(restoreLockPath(restarted.router.restoreStagingDir))).toBe(false);
});

test('post-boundary continuity preflight conflict remains non-abortable recovery', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-post-boundary-conflict') });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const first = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(first.client, archive);
  const paths = restoreJobPaths(first.router.restoreStagingDir, staged.id);

  acquireRestoreLock(restoreLockPath(first.router.restoreStagingDir), staged.id);
  const record = { ...first.router.restoreJobs.get(staged.id), status: 'interrupted', mode: 'additive',
    continuityCheckpoint: { phase: 'roll_forward_boundary', at: 2000 } };
  writeRestoreJobRecord(paths.recordPath, record);
  await target.applyMerge([{ ...EVENT, actor_label: 'Post-boundary conflicting publication' }]);

  const restarted = fixtures.mountedBackup({ continuityService: target });
  const resumed = await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(resumed.status).toBe(409);
  expect(resumed.body.code).toBe('KEEPER_CONTINUITY_CONFLICT');
  const status = await restarted.client.get(`/api/backup/restore/jobs/${staged.id}`).expect(200);
  expect(status.body).toMatchObject({ id: staged.id, sha256: staged.sha256, status: 'interrupted', mode: 'additive',
    restore_scope: 'keeper_continuity', checkpoint_phase: 'roll_forward_boundary', recovery_required: true,
    error: { code: 'KEEPER_CONTINUITY_CONFLICT' } });
  expect(status.body.live_writes_performed).toBeUndefined();
  expect(readRestoreJobRecord(paths.recordPath)).toMatchObject({ status: 'interrupted', continuityCheckpoint: { phase: 'roll_forward_boundary' } });
  expect((await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).body.code)
    .toBe('KEEPER_CONTINUITY_ABORT_FORBIDDEN');
  expect(fixtures.fs.existsSync(restoreLockPath(restarted.router.restoreStagingDir))).toBe(true);
});

test.each([
  ['conflict', 'KEEPER_CONTINUITY_CONFLICT'],
  ['capacity', 'KEEPER_CONTINUITY_CAP_EXCEEDED']
])('under-lock %s discovered after preview never persists the boundary', async (_name, code) => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, `source-${_name}`) });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  let observer;
  target.applyMergeAtBoundary = async () => {
    observer = await mounted.client.get(url);
    throw Object.assign(new Error(_name), { code });
  };
  // Use the same clock as the restart sweep so the unlocked job stays within its TTL.
  const mount = () => fixtures.mountedBackup({ continuityService: target, nowFn: Date.now });
  const mounted = mount();
  const staged = await uploadAndPreview(mounted.client, archive);
  const url = `/api/backup/restore/jobs/${staged.id}`;
  const response = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(response.status).toBe(409);
  expect(mounted.router.restoreJobs.get(staged.id).continuityCheckpoint).toBeUndefined();
  const scope = { id: staged.id, sha256: staged.sha256, restore_scope: 'keeper_continuity',
    mode: null, files_written_count: 0, recovery_required: false };
  expect(observer.status).toBe(200);
  expect(observer.body).toMatchObject({ ...scope, status: 'applying' });
  expect(fixtures.fs.existsSync(restoreLockPath(mounted.router.restoreStagingDir))).toBe(false);
  const restarted = mount();
  for (const client of [mounted.client, restarted.client]) {
    const { body } = await client.get(url).expect(200);
    expect(body).toMatchObject({ ...scope, status: 'failed', error: { code } });
    expect(body.checkpoint_phase).toBeUndefined();
    expect(body.live_writes_performed).toBeUndefined();
  }
  expect((await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).status).toBe(200);
  const cancelled = await mounted.client.get(url).expect(200);
  expect(cancelled.body).toMatchObject({ ...scope, status: 'aborted', error: null });
  expect(cancelled.body.live_writes_performed).toBeUndefined();
});

test('resume with an existing durable boundary applies without rewriting the boundary', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-existing-boundary') });
  const archive = await archiveFor(source); const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const first = fixtures.mountedBackup({ continuityService: target }); const staged = await uploadAndPreview(first.client, archive);
  const paths = restoreJobPaths(first.router.restoreStagingDir, staged.id);
  acquireRestoreLock(restoreLockPath(first.router.restoreStagingDir), staged.id);
  const checkpoint = { phase: 'roll_forward_boundary', at: 1234 };
  writeRestoreJobRecord(paths.recordPath, { ...first.router.restoreJobs.get(staged.id), status: 'interrupted',
    mode: 'additive', continuityCheckpoint: checkpoint });
  const restarted = fixtures.mountedBackup({ continuityService: target });
  const applied = await restarted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(applied.status).toBe(200); expect((await target.snapshot()).events).toEqual([EVENT]);
});

test('untyped under-lock pre-boundary failure uses the safe fallback and remains abortable', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-untyped') });
  const archive = await archiveFor(source); const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  target.applyMergeAtBoundary = async () => { throw new Error('plain pre-boundary failure'); };
  const mounted = fixtures.mountedBackup({ continuityService: target }); const staged = await uploadAndPreview(mounted.client, archive);
  const failed = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(failed.status).toBe(409); expect(failed.body.code).toBeUndefined();
  expect((await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).status).toBe(200);
});

test('failed boundary persistence leaves no false irreversible checkpoint', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-boundary-persist') });
  const archive = await archiveFor(source); const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const mounted = fixtures.mountedBackup({ continuityService: target }); const staged = await uploadAndPreview(mounted.client, archive);
  const realWrite = fixtures.fs.writeFileSync;
  const spy = jest.spyOn(fixtures.fs, 'writeFileSync').mockImplementation((file, ...args) => {
    if (require('./helpers/restore-write-target')(file).includes(`restore-job-${staged.id}.json.`)) throw new Error('boundary record disk failure');
    return realWrite.call(fixtures.fs, file, ...args);
  });
  try {
    const failed = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
      .send({ sha256: staged.sha256, mode: 'additive' });
    expect(failed.status).toBe(409);
    expect(mounted.router.restoreJobs.get(staged.id).continuityCheckpoint).toBeUndefined();
    expect((await target.snapshot()).events).toEqual([]);
    expect((await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).status).toBe(200);
  } finally { spy.mockRestore(); }
});

test('untyped post-boundary failure remains interrupted with fallback recovery code', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-untyped-post') });
  const archive = await archiveFor(source); const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const mounted = fixtures.mountedBackup({ continuityService: target }); const staged = await uploadAndPreview(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(staged.id);
  job.status = 'interrupted'; job.mode = 'additive'; job.continuityCheckpoint = { phase: 'roll_forward_boundary', at: 1 };
  target.applyMergeAtBoundary = async () => { throw Object.assign(new Error('plain post-boundary'), { beforeBoundary: true }); };
  const failed = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(failed.status).toBe(409);
  expect(job.error.code).toBe('KEEPER_CONTINUITY_APPLY_INTERRUPTED');
});

test('apply-time archive corruption and cap preflight fail before boundary', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-corrupt') });
  const archive = await archiveFor(source); const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const mounted = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(mounted.client, archive);
  const uploadPath = restoreJobPaths(mounted.router.restoreStagingDir, staged.id).uploadPath;
  fixtures.fs.writeFileSync(uploadPath, Buffer.from('not zip'));
  const corruptHash = require('crypto').createHash('sha256').update('not zip').digest('hex');
  mounted.router.restoreJobs.get(staged.id).sha256 = corruptHash;
  const corrupt = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: corruptHash, mode: 'additive' });
  expect(corrupt.status).toBe(400);
  expect(mounted.router.restoreJobs.get(staged.id).continuityCheckpoint).toBeUndefined();

  const cap = fixtures.mountedBackup({ continuityService: { previewMerge: async () => ({ added: [EVENT], noOps: [], conflicts: [], wouldExceedCap: true }) } });
  const capUpload = await cap.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'continuity.zip');
  const capPreview = await cap.client.post(`/api/backup/restore/jobs/${capUpload.body.id}/preview`).send({});
  expect(capPreview.status).toBe(200);
  expect(capPreview.body.preview.result_count).toBe(1);
  const capApply = await cap.client.post(`/api/backup/restore/jobs/${capUpload.body.id}/apply`)
    .send({ sha256: capUpload.body.sha256, mode: 'additive' });
  expect(capApply.status).toBe(409); expect(capApply.body.code).toBe('KEEPER_CONTINUITY_CAP_EXCEEDED');
});

async function stagedPair(overrides = {}) {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'source-pair') });
  const archive = await archiveFor(source);
  const service = () => createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const target = service();
  const mount = continuityService => fixtures.mountedBackup({ continuityService, nowFn: Date.now, ...overrides });
  const { client, router } = mount(target);
  const { id, sha256 } = await uploadAndPreview(client, archive);
  const sibling = await uploadAndPreview(client, archive);
  expect(sibling.id).not.toBe(id);
  const paths = key => restoreJobPaths(router.restoreStagingDir, key);
  const { uploadPath, recordPath } = paths(id);
  const lock = restoreLockPath(router.restoreStagingDir);
  const url = `/api/backup/restore/jobs/${id}`;
  const apply = () => client.post(`${url}/apply`).send({ sha256, mode: 'additive' });
  const siblingPaths = paths(sibling.id);
  const siblingBytes = () => [siblingPaths.recordPath, siblingPaths.uploadPath].map(path => fixtures.fs.readFileSync(path));
  const before = siblingBytes();
  const checkSibling = () => expect(siblingBytes()).toEqual(before);
  const reopen = () => mount(service());
  return { id, sha256, url, apply, client, target, lock, uploadPath, recordPath, reopen, checkSibling, service };
}

// Fail only the specified record transitions for this job.
function failRecords(recordPath, ...statuses) {
  const write = fixtures.fs.writeFileSync;
  return jest.spyOn(fixtures.fs, 'writeFileSync').mockImplementation((path, data, ...args) => {
    if (require('./helpers/restore-write-target')(path).startsWith(`${recordPath}.`) && statuses.includes(JSON.parse(data).status)) {
      throw Object.assign(new Error('synthetic record write failure'), { code: 'EIO' });
    }
    return write.call(fixtures.fs, path, data, ...args);
  });
}

test('a failed first review write can persist a diagnostic without acquiring the Apply lock', async () => {
  const source = createKeeperContinuityService({ notesDir: fixtures.path.join(fixtures.testDir, 'failed-preview') });
  const archive = await archiveFor(source);
  const target = createKeeperContinuityService({ notesDir: fixtures.notesDir });
  const { client, router } = fixtures.mountedBackup({ continuityService: target });
  const base = '/api/backup/restore/jobs';
  const { body: { id } } = await client.post(base).attach('archive', archive.buffer, 'history.zip').expect(201);
  const { recordPath } = restoreJobPaths(router.restoreStagingDir, id);
  const fault = failRecords(recordPath, 'previewed');
  try { await client.post(`${base}/${id}/preview`).send({}).expect(500); }
  finally { fault.mockRestore(); }
  expect(readRestoreJobRecord(recordPath)).toMatchObject({ status: 'failed', error: { code: 'RESTORE_PREVIEW_FAILED' } });
  expect(router.restoreBlocked()).toBe(false);
  await client.post(`${base}/${id}/preview`).send({}).expect(200);
  expect((await target.snapshot()).events).toEqual([]);
});

test.each(['peer', 'registration', 'bytes', 'lock'])('a fresh Apply rechecks %s after asynchronous staging inspection', async change => {
  const current = new Map();
  const t = await stagedPair({ restoreJobs: current });
  const before = readRestoreJobRecord(t.recordPath);
  const { readFile } = fixtures.fs.promises;
  let touched = false;
  const spy = jest.spyOn(fixtures.fs.promises, 'readFile').mockImplementation(async (name, ...args) => {
    const bytes = await readFile(name, ...args);
    if (!touched && name === t.recordPath) {
      touched = true;
      if (change === 'registration') current.set(t.id, { ...current.get(t.id) });
      if (change === 'bytes') fixtures.fs.appendFileSync(name, '\n');
      if (change === 'lock') acquireRestoreLock(t.lock, t.id);
      if (change === 'peer') await t.reopen().router.cleanupRestoreJobs();
    }
    return bytes;
  });
  let result;
  try { result = await t.apply(); } finally { spy.mockRestore(); }
  expect(touched).toBe(true);
  expect(result.status).toBe(409);
  expect(readRestoreJobRecord(t.recordPath)).toEqual(before);
  expect(fixtures.fs.existsSync(t.lock)).toBe(change === 'lock');
  expect((await t.target.snapshot()).events).toEqual([]);
  t.checkSibling();
});

test('continuity replay with a mismatched event count or a missing publication cannot merge', async () => {
  const { applyContinuityJob } = require('../lib/restore-job/continuity');
  const t = await stagedPair();
  const predecessor = readRestoreJobRecord(t.recordPath);
  const persistJob = jest.fn();
  const run = job => applyContinuityJob(job, t.uploadPath, { continuityService: t.target, nowFn: Date.now, persistJob });
  await expect(run({ ...predecessor, continuityPlan: { ...predecessor.continuityPlan, event_count: 2 } })).rejects.toThrow();
  await expect(run({ ...predecessor, status: 'interrupted', mode: 'additive', appliedAt: 1,
    continuityCheckpoint: { phase: 'publication', at: 1 }, result: { success: true, job_id: t.id, archive_scope: 'keeper_continuity',
      event_count: 1, additions: 1, no_ops: 0, result_count: 1 } })).rejects.toThrow('Published keeper continuity events are missing.');
  expect(persistJob).not.toHaveBeenCalled();
  expect((await t.target.snapshot()).events).toEqual([]);
});

test.each(['KEEPER_CONTINUITY_APPLY_FAILED', 'EIO'])('a persisted pre-boundary %s stays cancellable after remount', async code => {
  const t = await stagedPair();
  if (code !== 'EIO') t.target.applyMergeAtBoundary = async () => { throw new Error('untyped'); };
  const fault = code === 'EIO' ? failRecords(t.recordPath, 'applying') : null;
  try { await t.apply().expect(409); } finally { fault?.mockRestore(); }
  const failed = { id: t.id, sha256: t.sha256, status: 'failed', mode: null, error: { code } };
  const record = readRestoreJobRecord(t.recordPath);
  expect(record).toMatchObject({ ...failed, filesWritten: [], result: null });
  expect(record.continuityCheckpoint).toBeUndefined();
  expect(fixtures.fs.existsSync(t.lock)).toBe(false);
  const live = await t.client.get(t.url).expect(200);
  const { client } = t.reopen();
  const reloaded = await client.get(t.url).expect(200);
  expect(reloaded.body).toEqual(live.body);
  expect(live.body).toMatchObject({ ...failed, restore_scope: 'keeper_continuity', files_written_count: 0, recovery_required: false });
  expect([live.body.checkpoint_phase, live.body.live_writes_performed]).toEqual([undefined, undefined]);
  await client.post(`${t.url}/abort`).expect(200);
  const cancelled = await client.get(t.url).expect(200);
  expect(cancelled.body).toMatchObject({ ...failed, status: 'aborted', error: null });
  expect(cancelled.body.live_writes_performed).toBeUndefined();
  expect((await t.service().snapshot()).events).toEqual([]);
  t.checkSibling();
});

test('a failure that cannot itself persist leaves only the earlier preview on disk', async () => {
  const t = await stagedPair();
  const preview = readRestoreJobRecord(t.recordPath);
  const fault = failRecords(t.recordPath, 'applying', 'failed');
  try { await t.apply().expect(409); } finally { fault.mockRestore(); }
  const live = await t.client.get(t.url).expect(200);
  expect(live.body).toMatchObject({ status: 'failed', mode: null, error: { code: 'EIO' } });
  expect(readRestoreJobRecord(t.recordPath)).toEqual(preview);
  const { client } = t.reopen();
  const persisted = await client.get(t.url).expect(200);
  expect(persisted.body).toMatchObject({ status: 'previewed', mode: null, restore_scope: 'keeper_continuity', error: null });
  expect([live.body.live_writes_performed, persisted.body.live_writes_performed]).toEqual([undefined, undefined]);
  await client.post(`${t.url}/abort`).expect(200);
  expect((await t.service().snapshot()).events).toEqual([]);
  t.checkSibling();
});

test('an Abort holding the operation claim excludes Apply and leaves no restore to resume', async () => {
  let contender;
  const t = await stagedPair({ lifecycleRestoreHooks: {
    abandonRestore: async () => { contender = await t.apply(); }
  } });
  const abort = await t.client.post(`${t.url}/abort`).expect(200);
  expect(abort.body).toMatchObject({ id: t.id, status: 'aborted' });
  expect(contender.status).toBe(409);
  expect(contender.body.code).toBe('RESTORE_JOB_APPLY_IN_PROGRESS');
  await t.apply().expect(410);
  await t.reopen().client.get(t.url).expect(404);
  expect([t.recordPath, t.uploadPath, t.lock].map(path => fixtures.fs.existsSync(path))).toEqual([false, false, false]);
  expect((await t.service().snapshot()).events).toEqual([]);
  t.checkSibling();
});

test('Apply excludes Abort both before and after the durable continuity boundary', async () => {
  const t = await stagedPair();
  const merge = t.target.applyMergeAtBoundary;
  const attempts = [];
  const compete = async () => {
    const phase = readRestoreJobRecord(t.recordPath).continuityCheckpoint?.phase;
    const reply = await t.client.post(`${t.url}/abort`);
    attempts.push([phase, reply.status, reply.body.code, fixtures.fs.existsSync(t.lock)]);
  };
  t.target.applyMergeAtBoundary = async (events, boundary) => {
    await compete();
    return merge(events, async () => { await boundary(); await compete(); });
  };
  const applied = await t.apply().expect(200);
  expect(attempts).toEqual([[undefined, 409, 'RESTORE_JOB_ABORT_CONFLICT', true],
    ['roll_forward_boundary', 409, 'KEEPER_CONTINUITY_ABORT_FORBIDDEN', true]]);
  expect(t.reopen().router.restoreJobs.get(t.id)).toMatchObject({ status: 'applied', result: applied.body });
  expect((await t.service().snapshot()).events).toEqual([EVENT]);
  t.checkSibling();
});

test.each(['published', 'publication write failed', 'legacy interrupted'])(
  'delayed Abort preserves continuity evidence: %s', async phase => {
    const t = await stagedPair();
    const owed = phase !== 'published';
    const legacy = phase === 'legacy interrupted';
    if (legacy) {
      acquireRestoreLock(t.lock, t.id);
      writeRestoreJobRecord(t.recordPath, { ...readRestoreJobRecord(t.recordPath), mode: 'additive', status: 'interrupted' });
      expect(readRestoreJobRecord(t.recordPath).continuityCheckpoint).toBeUndefined();
    } else {
      const fault = owed ? failRecords(t.recordPath, 'applied') : null;
      try { await t.apply().expect(owed ? 500 : 200); } finally { fault?.mockRestore(); }
    }
    const client = legacy ? t.reopen().client : t.client;
    const before = await client.get(t.url).expect(200);
    const record = readRestoreJobRecord(t.recordPath);
    const expected = { id: t.id, sha256: t.sha256, mode: 'additive', status: owed ? 'interrupted' : 'applied' };
    expect(before.body).toMatchObject({ ...expected, restore_scope: 'keeper_continuity', recovery_required: owed });
    expect(before.body.checkpoint_phase).toBe(legacy ? undefined : 'publication');
    expect(record).toMatchObject({ ...expected, result: legacy ? null : { success: true, job_id: t.id, additions: 1 } });
    const bytes = path => fixtures.fs.existsSync(path) ? fixtures.fs.readFileSync(path) : null;
    const originals = [t.recordPath, t.uploadPath, t.lock].map(bytes);
    expect(originals.map(Boolean)).toEqual([true, true, owed]);
    const intact = () => [t.recordPath, t.uploadPath, t.lock].map((path, i) => {
      const current = bytes(path);
      return current === null ? originals[i] === null : Boolean(originals[i]?.equals(current));
    });
    const events = legacy ? [] : [EVENT];
    expect((await t.service().snapshot()).events).toEqual(events);
    t.checkSibling();
    const delayed = await client.post(`${t.url}/abort`);
    const live = await client.get(t.url);
    const after = intact();
    expect((await t.service().snapshot()).events).toEqual(events);
    t.checkSibling();
    const reopened = t.reopen();
    const durable = await reopened.client.get(t.url);
    expect((await t.service().snapshot()).events).toEqual(events);
    t.checkSibling();
    // Collect both observations before asserting so loss on disk cannot be hidden by a live map.
    expect([delayed.status, delayed.body.status === 'aborted', live.status, live.body.status === expected.status,
      ...after, durable.status, ...intact()]).toEqual([409, false, 200, true, true, true, true, 200, true, true, true]);
    expect(live.body).toEqual(before.body);
    expect(durable.body).toEqual(before.body);
    expect(reopened.router.restoreJobs.get(t.id).result).toEqual(record.result);
  });

test('a stale peer preview cannot reopen published continuity for cancellation', async () => {
  const t = await stagedPair();
  const applied = await t.apply().expect(200);
  const terminal = readRestoreJobRecord(t.recordPath);
  expect(terminal).toMatchObject({ status: 'applied', result: applied.body, continuityCheckpoint: { phase: 'publication' } });
  const preview = await t.client.post(`${t.url}/preview`).send({});
  const live = await t.client.get(t.url).expect(200);
  const disk = readRestoreJobRecord(t.recordPath);
  const delayed = await t.client.post(`${t.url}/abort`);
  const reopened = await t.reopen().client.get(t.url);
  t.checkSibling();
  expect((await t.service().snapshot()).events).toEqual([EVENT]);
  expect([preview.body.status === 'previewed', live.body.status, disk.status, delayed.status, reopened.body.status])
    .toEqual([false, 'applied', 'applied', 409, 'applied']);
  expect(readRestoreJobRecord(t.recordPath)).toEqual(terminal);
});
