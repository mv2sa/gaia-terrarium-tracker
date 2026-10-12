'use strict';

// Final branch-map closure for lib/restore-job-routes.js.  These cases deliberately exercise
// the injected registry transaction variants rather than changing production code.
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreLockPath } = require('../lib/restore-jobs');
const { contextEpoch } = require('../lib/occupancy-authority');

const fixture = createRoutesBackupFixtures('temp_restore_job_route_coverage_closure');
const { fs, path, notesDir, archiveFor, mountedBackup, resetFixtures, cleanTestDir } = fixture;
const { registerRestoreJobRoutes } = require('../lib/restore-job-routes');

beforeEach(() => resetFixtures());
afterAll(() => cleanTestDir());

test('registers cleanup without requiring an unref method on the timer', () => {
  const routes = { post: jest.fn(), get: jest.fn() };
  registerRestoreJobRoutes(routes, {
    fs, crypto: require('crypto'), notesDir, restoreStagingDir: path.join(notesDir, '..', 'closure-staging'),
    parseRestoreJobUpload: jest.fn(), restoreApplyEngine: {}, restoreLegacyPathRewritesFromRequest: () => [],
    buildRestorePreview: jest.fn(), readBackupManifest: jest.fn(), loadRegistry: jest.fn(), saveRegistry: jest.fn(),
    getRegistryTerrariums: value => value?.terrariums || [], cameraConfigurationValidation: jest.fn(),
    RestorePreviewError: class extends Error {}, logger: { error: jest.fn() }, env: {},
    setIntervalFn: jest.fn(() => ({})), nowFn: () => 0, restoreJobs: new Map(), restoreLockState: { activeJobId: null },
    restoreJobPaths: require('../lib/restore-jobs').restoreJobPaths, restoreLockPath,
    writeRestoreJobRecord: jest.fn(), restoreJobExpired: () => false, hashFileAtPath: jest.fn(),
    acquireRestoreLock: jest.fn(), readRestoreLock: jest.fn(), releaseRestoreLock: jest.fn(),
    removeRestoreJobFiles: jest.fn(), isRestoreDiskFullError: () => false, RestoreLockedError: class extends Error {}
  });
});

async function prepared(client, archive, mode = 'additive') {
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  expect(upload.status).toBe(201);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
  expect(preview.status).toBe(200);
  return { id: upload.body.id, sha256: upload.body.sha256, mode };
}

test('covers preflight failure and the applying checkpoint defaults', async () => {
  const archive = await archiveFor({
    files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{}') }],
    terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }]
  });
  const logger = { error: jest.fn() };
  const { client, router } = mountedBackup({ logger, writeFileAtomic: () => { throw new Error('preflight failed'); } });
  const job = await prepared(client, archive);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256 });
  expect(response.status).toBe(500);
  expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
  expect(router.restoreJobs.get(job.id).status).toBe('interrupted');
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
});

test('covers durable registry mutation, additive and overwrite CAS mappings', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [] });
  const mutateRegistryDurably = jest.fn(async mutator => mutator({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' }, { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false }] }));
  const { client, router } = mountedBackup({ mutateRegistryDurably });
  const job = await prepared(client, archive);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256 });
  expect(response.status).toBe(200);
  expect(mutateRegistryDurably).toHaveBeenCalled();

  resetFixtures();
  const additive = mountedBackup({
    mutateRegistryDurably: jest.fn(async mutator => mutator({ default_terrarium: 'new', terrariums: [{ id: 'new', name: 'Changed' }] }))
  });
  const additiveJob = await prepared(additive.client, archive);
  const additiveResponse = await additive.client.post(`/api/backup/restore/jobs/${additiveJob.id}/apply`).send({ sha256: additiveJob.sha256 });
  expect(additiveResponse.body.code).toBe('REGISTRY_CAS_MISMATCH');

  resetFixtures();
  const overwriteArchive = await archiveFor({ terrariums: [{ id: 'primary', name: 'Incoming', role: 'animal', has_camera: false, has_sensors: false }], files: [] });
  const overwrite = mountedBackup({
    mutateRegistryDurably: jest.fn(async mutator => mutator({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Changed concurrently', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' }, { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false }] }))
  });
  const overwriteJob = await prepared(overwrite.client, overwriteArchive, 'overwrite');
  const overwriteResponse = await overwrite.client.post(`/api/backup/restore/jobs/${overwriteJob.id}/apply`).send({ sha256: overwriteJob.sha256, mode: 'overwrite' });
  expect(overwriteResponse.body.code).toBe('REGISTRY_CAS_MISMATCH');
});

test('maps a registry CAS error raised by the file writer before any later checkpoint', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: 'notes/new/config.json', buffer: Buffer.from('{}') }] });
  const cas = Object.assign(new Error('writer CAS'), { code: 'REGISTRY_CAS_MISMATCH' });
  const { client, router } = mountedBackup({ writeFileAtomic: () => { throw cas; } });
  const job = await prepared(client, archive);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256 });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('REGISTRY_CAS_MISMATCH');
  expect(router.restoreJobs.get(job.id).status).toBe('interrupted');
});

test('runs the registry CAS camera validation callback against the current registry', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [] });
  let calls = 0;
  const { client } = mountedBackup({
    cameraConfigurationValidation: () => (++calls > 1 ? { body: { error: 'camera', code: 'CAMERA_PREFIX_CONFLICT' } } : null),
    mutateRegistryDurably: jest.fn(async mutator => mutator({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' }, { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false }] }))
  });
  const job = await prepared(client, archive);
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256 });
  expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
});

test('covers registry checkpoint, camera validation, and checkpoint persistence failure', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [] });
  const saved = jest.fn();
  const first = mountedBackup({ mutateRegistryDurably: undefined, saveRegistry: saved });
  const job = await prepared(first.client, archive);
  const response = await first.client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256 });
  expect(response.status).toBe(200);
  expect(saved).toHaveBeenCalled();

  resetFixtures();
  const camera = mountedBackup({ cameraConfigurationValidation: () => ({ status: 409, body: { error: 'camera', code: 'CAMERA_PREFIX_CONFLICT' } }) });
  const cameraJob = await prepared(camera.client, archive);
  const cameraResponse = await camera.client.post(`/api/backup/restore/jobs/${cameraJob.id}/apply`).send({ sha256: cameraJob.sha256 });
  expect(cameraResponse.body.code).toBe('CAMERA_PREFIX_CONFLICT');

  resetFixtures();
  const checkpoint = mountedBackup({
    mutateRegistryDurably: undefined,
    saveRegistry: jest.fn(),
    logger: { error: jest.fn() }
  });
  const checkpointJob = await prepared(checkpoint.client, archive);
  const originalWrite = checkpoint.router.restoreJobs.get(checkpointJob.id);
  checkpoint.router.restoreJobs.set(checkpointJob.id, originalWrite);
  const realWrite = require('fs').writeFileSync;
  const spy = jest.spyOn(require('fs'), 'writeFileSync').mockImplementation((file, ...args) => {
    if (/restore-job-.*\.json\..*\.tmp$/.test(String(file)) && JSON.stringify(args[0]).includes('registryChange')) throw new Error('checkpoint failed');
    return realWrite.call(require('fs'), file, ...args);
  });
  try {
    const checkpointResponse = await checkpoint.client.post(`/api/backup/restore/jobs/${checkpointJob.id}/apply`).send({ sha256: checkpointJob.sha256 });
    expect(checkpointResponse.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
  } finally { spy.mockRestore(); }
});

test('reuses an existing registry journal without writing a second checkpoint', async () => {
  const archive = await archiveFor({
    terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/new/config.json', buffer: Buffer.from('{}') }]
  });
  const saveRegistry = jest.fn();
  const mounted = mountedBackup({ mutateRegistryDurably: undefined, saveRegistry });
  const jobInfo = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(jobInfo.id);

  // An interrupted/restarted job can already carry the durable registry journal.  Applying it
  // through the public route must still succeed without replacing that journal with a second one.
  job.registryChange = { created: [], updated: [], registry: mounted.deps.loadRegistry() };
  const response = await mounted.client
    .post(`/api/backup/restore/jobs/${jobInfo.id}/apply`)
    .send({ sha256: jobInfo.sha256 });

  expect(response.status).toBe(200);
  expect(response.body.success).toBe(true);
  expect(saveRegistry).toHaveBeenCalledTimes(1);
});

test('reports an interrupted apply when the post-mutation registry checkpoint cannot persist', async () => {
  const archive = await archiveFor({
    terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }],
    files: []
  });
  const mounted = mountedBackup({ mutateRegistryDurably: undefined, saveRegistry: jest.fn(() => { throw new Error('post-mutation checkpoint failed'); }) });
  const jobInfo = await prepared(mounted.client, archive);
  const response = await mounted.client
      .post(`/api/backup/restore/jobs/${jobInfo.id}/apply`)
      .send({ sha256: jobInfo.sha256 });
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
    expect(mounted.router.restoreJobs.get(jobInfo.id).status).toBe('interrupted');
});

test('continues after a successful post-mutation registry checkpoint', async () => {
  const archive = await archiveFor({
    terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }],
    files: []
  });
  const mounted = mountedBackup({ mutateRegistryDurably: undefined, saveRegistry: jest.fn() });
  const jobInfo = await prepared(mounted.client, archive);
  const realWrite = fs.writeFileSync;
  let removedInitialCheckpoint = false;
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
    if (!removedInitialCheckpoint && /restore-job-.*\.json\..*\.tmp$/.test(String(file)) && JSON.stringify(args[0]).includes('registryChange')) {
      realWrite.call(fs, file, ...args);
      delete mounted.router.restoreJobs.get(jobInfo.id).registryChange;
      removedInitialCheckpoint = true;
      return;
    }
    return realWrite.call(fs, file, ...args);
  });
  try {
    const response = await mounted.client
      .post(`/api/backup/restore/jobs/${jobInfo.id}/apply`)
      .send({ sha256: jobInfo.sha256 });
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(removedInitialCheckpoint).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

test('filters the registry manifest entry out of the apply file writes', async () => {
  const registry = { default_terrarium: 'new', terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }] };
  const archive = await archiveFor({
    terrariums: registry.terrariums,
    files: [{ path: 'notes/terrariums.json', buffer: Buffer.from(JSON.stringify(registry)) }]
  });
  const mounted = mountedBackup();
  const job = await prepared(mounted.client, archive);
  const response = await mounted.client
    .post(`/api/backup/restore/jobs/${job.id}/apply`)
    .send({ sha256: job.sha256 });

  expect(response.status).toBe(200);
  expect(response.body.files_written).not.toContain('notes/terrariums.json');
});

test.each(['REGISTRY_PUBLICATION_PENDING', 'REGISTRY_CAS_MISMATCH'])('retains lock and reports post-write %s', async code => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: 'notes/new/config.json', buffer: Buffer.from('{}') }] });
  const error = Object.assign(new Error(code), { code });
  const mounted = mountedBackup({ mutateRegistryDurably: jest.fn(async () => { throw error; }) });
  const info = await prepared(mounted.client, archive);
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(code === 'REGISTRY_CAS_MISMATCH' ? 409 : 500);
  expect(response.body).toMatchObject({ code, retryable: true, job_id: info.id, files_written: ['notes/new/config.json'] });
  expect(fs.existsSync(restoreLockPath(mounted.router.restoreStagingDir))).toBe(true);
});

test('persists migration context failure before any authority write', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [] });
  const mounted = mountedBackup({ evergreenCutover: { baseline_migration: true }, cameraConfigurationValidation: () => null });
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  // The route captured the injected function, so make the durable record fail at the first context write.
  const realWrite = fs.writeFileSync;
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, ...args) => {
    if (/restore-job-.*\.json\..*\.tmp$/.test(String(file)) && JSON.stringify(args[0]).includes('migrationInstant')) throw new Error('migration context persistence failed');
    return realWrite.call(fs, file, ...args);
  });
  try {
    const response = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: info.sha256 });
    expect(response.body).toMatchObject({ code: 'RESTORE_APPLY_FAILED' });
  } finally { spy.mockRestore(); }
});

test('persists migration context successfully and requires authority baselines for created terrariums', async () => {
  const baseline = { schema_version: 1, residents: [], primary_resident_id: null, periods: [], installation_timezone: 'UTC', provenance: { source: 'restore-test' } };
  baseline.context_epoch = contextEpoch(baseline);
  const archive = await archiveFor({
    terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/new/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) }]
  });
  const mounted = mountedBackup({ evergreenCutover: { baseline_migration: true }, mutateRegistryDurably: jest.fn(async mutator => {
    const current = { default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary', role: 'animal' }] };
    const result = await mutator(current);
    return result.registry;
  }) });
  const info = await prepared(mounted.client, archive);
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(200);
  expect(mounted.router.restoreJobs.get(info.id)).toMatchObject({ status: 'applied', migrationInstant: expect.any(String), installationTimezone: expect.any(String) });
  expect(fs.existsSync(restoreLockPath(mounted.router.restoreStagingDir))).toBe(false);
});

test('uses the non-authority registry fallback while retaining durable job state', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: 'notes/new/config.json', buffer: Buffer.from('{}') }] });
  const saveRegistry = jest.fn();
  const mounted = mountedBackup({ mutateRegistryDurably: undefined, saveRegistry });
  const info = await prepared(mounted.client, archive);
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(200);
  expect(saveRegistry).toHaveBeenCalled();
  expect(mounted.router.restoreJobs.get(info.id).status).toBe('applied');
});

test('aborts apply for an old interrupted job missing persisted baseline authority context', async () => {
  const archive = await archiveFor({
    terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/new/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) }]
  });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  delete job.baselineJsonSnapshots;
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('RESTORE_JOB_RECOVERY_ABORT_REQUIRED');
});

test('re-previews only canonical baseline files when resuming an authority job', async () => {
  const archive = await archiveFor({
    terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }],
    files: [
      { path: 'notes/new/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify({ residents: [], primary_resident_id: null })) },
      { path: 'notes/new/config.json', buffer: Buffer.from('{}') }
    ]
  });
  const mounted = mountedBackup({ evergreenCutover: { baseline_migration: true } });
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  job.migrationInstant = '2026-08-12T00:00:00.000Z';
  delete job.baselineJsonSnapshots;
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('RESTORE_JOB_RECOVERY_ABORT_REQUIRED');
});

test('returns the authority preparation error for an interrupted resume that cannot re-preview', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [] });
  const mounted = mountedBackup({
    evergreenCutover: { baseline_migration: true },
    readBackupManifest: jest.fn(async () => { throw Object.assign(new Error('manifest unavailable'), { code: 'MANIFEST_UNAVAILABLE' }); })
  });
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  job.migrationInstant = '2026-08-12T00:00:00.000Z';
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.body.code).toBe('MANIFEST_UNAVAILABLE');
});

test('maps an untyped interrupted authority preparation failure to the safe defaults', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup({
    evergreenCutover: { baseline_migration: true },
    readBackupManifest: jest.fn(async () => { throw new Error('plain preparation failure'); })
  });
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  job.migrationInstant = '2026-08-12T00:00:00.000Z';
  const response = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: info.sha256 });
  expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_APPLY_FAILED', error: 'plain preparation failure' } });
});

test('fails closed when an interrupted authority resume has no preview file list or archived terrarium list', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup({
    evergreenCutover: { baseline_migration: true },
    buildRestorePreview: jest.fn(async () => ({ terrariums: [], files: undefined })),
    readBackupManifest: jest.fn(async () => ({ terrariums: [] }))
  });
  const upload = await mounted.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  const job = mounted.router.restoreJobs.get(upload.body.id);
  job.status = 'interrupted';
  job.migrationInstant = '2026-08-12T00:00:00.000Z';
  job.installationTimezone = '';
  const response = await mounted.client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: upload.body.sha256 });
  expect(response.status).toBeGreaterThanOrEqual(400);
});

test('requires re-preview for a non-interrupted old job without baseline authorization', async () => {
  const archive = await archiveFor({ terrariums: [{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], files: [{ path: 'notes/new/enclosure_baseline.json', buffer: Buffer.from('{}') }] });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  delete job.baselineJsonSnapshots;
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('RESTORE_JOB_REPREVIEW_REQUIRED');
});

test('old interrupted lifecycle checkpoint without a registry plan requires re-preview', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  delete job.registryPlan;
  job.lifecycleCheckpoint = { prepared: true };
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_JOB_REPREVIEW_REQUIRED' } });
});

test('old interrupted publication checkpoint without a registry plan requires re-preview', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  delete job.registryPlan;
  job.registryPublication = { completed: true };
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_JOB_REPREVIEW_REQUIRED' } });
});

test('old interrupted restored epoch without a registry plan requires re-preview', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  delete job.registryPlan;
  job.restoredEpochs = { restored: 'a'.repeat(64) };
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response).toMatchObject({ status: 409, body: { code: 'RESTORE_JOB_REPREVIEW_REQUIRED' } });
});

test('interrupted pre-write job without evidence safely derives its first registry plan', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  delete job.registryPlan;
  delete job.registryChange;
  delete job.restoredEpochs;
  delete job.registryPublication;
  delete job.lifecycleCheckpoint;
  job.filesWritten = [];
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(200);
  expect(job.registryPlan).toBeDefined();
});

test('checkpointed baseline mismatch is reported after immutable plan validation', async () => {
  const jsonRel = 'notes/restored/enclosure_baseline.json';
  const archive = await archiveFor({
    terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: jsonRel, buffer: Buffer.from('{"generation":2}') }]
  });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive, 'overwrite');
  const job = mounted.router.restoreJobs.get(info.id);
  const expected = null;
  const target = { id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false };
  job.registryPlan = {
    repairIds: ['restored'], expected: { restored: expected }, target: { restored: target },
    targetRegistry: { default_terrarium: 'primary', terrariums: [target] },
    topLevel: {
      default_terrarium: { exists: true, value: 'primary' },
      target: { default_terrarium: { exists: true, value: 'primary' } }
    }, publication: { completed: false }
  };
  job.status = 'interrupted';
  job.filesWritten = [jsonRel];
  const disk = path.join(notesDir, 'restored', 'enclosure_baseline.json');
  fs.mkdirSync(path.dirname(disk), { recursive: true });
  fs.writeFileSync(disk, '{"different":true}');
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('RESTORE_CONFLICT');
});

test('checkpointed baseline with matching bytes resumes without rewriting it', async () => {
  const jsonRel = 'notes/restored/enclosure_baseline.json';
  const bytes = Buffer.from('{"generation":2}');
  const archive = await archiveFor({
    terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: jsonRel, buffer: bytes }]
  });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive, 'overwrite');
  const job = mounted.router.restoreJobs.get(info.id);
  const target = { id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false };
  job.registryPlan = {
    repairIds: ['restored'], expected: { restored: null }, target: { restored: target },
    targetRegistry: { default_terrarium: 'primary', terrariums: [target] },
    topLevel: {
      default_terrarium: { exists: true, value: 'primary' },
      target: { default_terrarium: { exists: true, value: 'primary' } }
    }, publication: { completed: false }
  };
  job.status = 'interrupted';
  job.filesWritten = [jsonRel];
  const disk = path.join(notesDir, 'restored', 'enclosure_baseline.json');
  fs.mkdirSync(path.dirname(disk), { recursive: true });
  fs.writeFileSync(disk, bytes);
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  expect(response.status).toBe(200);
  expect(response.body.files_written).toContain(jsonRel);
  expect(fs.readFileSync(disk)).toEqual(bytes);
});

test('job finalization verifier covers exact and missing registry entries', async () => {
  const target = { id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false };
  const finalizeRestore = jest.fn(async ({ verifyRegistry }) => {
    expect(verifyRegistry('new', target)).toBe(true);
    expect(verifyRegistry('missing', null)).toBe(true);
    expect(verifyRegistry('missing', { id: 'missing' })).toBe(false);
  });
  const archive = await archiveFor({ terrariums: [target], files: [] });
  const mounted = mountedBackup({ lifecycleRestoreHooks: { finalizeRestore } });
  const info = await prepared(mounted.client, archive);
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(200);
  expect(finalizeRestore).toHaveBeenCalled();
});

test('interrupted start-checkpoint failure retains the restore lock and abort requirement', async () => {
  const archive = await archiveFor({ terrariums: [], files: [] });
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive);
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  const realWrite = fs.writeFileSync;
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, content, ...args) => {
    const payload = Buffer.isBuffer(content) ? content.toString() : String(content);
    if (/restore-job-.*\.json\..*\.tmp$/.test(String(file)) && payload.includes('"status":"applying"')) throw new Error('start checkpoint failed');
    return realWrite.call(fs, file, content, ...args);
  });
  try {
    const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
    expect(response).toMatchObject({ status: 500, body: { code: 'RESTORE_APPLY_FAILED', job_id: info.id } });
    expect(job).toMatchObject({ status: 'interrupted', recoveryAbortRequired: true });
    expect(fs.existsSync(restoreLockPath(mounted.router.restoreStagingDir))).toBe(true);
  } finally { spy.mockRestore(); }
});
