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
  for (let attempt = 0; attempt < 20 && job.status === 'queued'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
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
  target.applyMergeAtBoundary = async () => { throw Object.assign(new Error(_name), { code }); };
  const mounted = fixtures.mountedBackup({ continuityService: target });
  const staged = await uploadAndPreview(mounted.client, archive);
  const response = await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/apply`)
    .send({ sha256: staged.sha256, mode: 'additive' });
  expect(response.status).toBe(409);
  expect(mounted.router.restoreJobs.get(staged.id).continuityCheckpoint).toBeUndefined();
  expect((await mounted.client.post(`/api/backup/restore/jobs/${staged.id}/abort`)).status).toBe(200);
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
    if (String(file).includes(`restore-job-${staged.id}.json.`)) throw new Error('boundary record disk failure');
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
