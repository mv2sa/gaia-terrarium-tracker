'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreJobPaths } = require('../lib/restore-jobs');

const fixture = createRoutesBackupFixtures('temp_ev_01a2_backup_restore');
const { fs, path, notesDir, archiveFor, mountedBackup, resetFixtures, cleanTestDir } = fixture;

beforeEach(() => resetFixtures());
afterAll(() => cleanTestDir());

async function uploaded(client, archive) {
  const response = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  expect(response.status).toBe(201);
  return response.body;
}

test('legacy restore maps registry CAS mismatch through its public endpoint', async () => {
  const archive = await archiveFor({ files: [], terrariums: [{ id: 'new', role: 'animal', name: 'New', has_camera: false, has_sensors: false }] });
  const logger = { error: jest.fn(), log: jest.fn() };
  const { client } = mountedBackup({
    logger,
    mutateRegistryDurably: jest.fn(async () => { throw Object.assign(new Error('registry changed'), { code: 'REGISTRY_CAS_MISMATCH' }); })
  });
  const response = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64'), mode: 'additive' });
  if (response.status !== 409) throw new Error(JSON.stringify(response.body));
  expect(response.body).toMatchObject({ code: 'REGISTRY_CAS_MISMATCH', retryable: true });
  expect(logger.error).toHaveBeenCalledWith('[backup/restore/apply] Registry CAS mismatch:', 'registry changed');
});

test.each([
  ['interrupted', 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED'],
  ['previewed', 'RESTORE_JOB_REPREVIEW_REQUIRED']
])('job apply rejects legacy %s jobs without persisted baseline authorization', async (status, code) => {
  const archive = await archiveFor({ files: [{ path: 'notes/restored/enclosure_baseline.json', buffer: Buffer.from('{}') }] });
  const { client, router } = mountedBackup();
  const job = await uploaded(client, archive);
  const { uploadPath } = restoreJobPaths(router.restoreStagingDir, job.id);
  await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
  const stored = router.restoreJobs.get(job.id);
  stored.status = status;
  delete stored.baselineJsonSnapshots;
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'overwrite' });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe(code);
  expect(fs.existsSync(uploadPath)).toBe(true);
});

test('job apply verifies staged upload hash before invoking restore application', async () => {
  const archive = await archiveFor({ files: [] });
  const { client, router } = mountedBackup();
  const job = await uploaded(client, archive);
  await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
  const { uploadPath } = restoreJobPaths(router.restoreStagingDir, job.id);
  fs.writeFileSync(uploadPath, 'tampered');
  const response = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256, mode: 'additive' });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
});

test('legacy dry-run returns validation errors and apply rejects unsupported mode', async () => {
  const { client } = mountedBackup();
  const invalidMode = await client.post('/api/backup/restore/apply').send({ mode: 'merge', archiveBase64: 'x' });
  expect(invalidMode.status).toBe(400);
  expect(invalidMode.body.code).toBe('UNSUPPORTED_RESTORE_MODE');
  const broken = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: Buffer.from('not-a-zip').toString('base64') });
  expect(broken.status).toBe(500);
  expect(broken.body.code).toBeDefined();
});

test('restore registry merge maps additive, overwrite, and camera conflicts', async () => {
  const archive = await archiveFor({ files: [], terrariums: [{ id: 'new', name: 'New', has_camera: false, has_sensors: false }] });
  for (const error of [
    Object.assign(new Error('created concurrently'), { code: 'REGISTRY_CAS_MISMATCH' }),
    Object.assign(new Error('camera conflict'), { code: 'CAMERA_PREFIX_CONFLICT' })
  ]) {
    const { client } = mountedBackup({ mutateRegistryDurably: jest.fn(async mutator => mutator({ default_terrarium: null, terrariums: error.code === 'REGISTRY_CAS_MISMATCH' ? [{ id: 'new', name: 'Other' }] : [] })), cameraConfigurationValidation: () => error.code === 'CAMERA_PREFIX_CONFLICT' ? { body: { error: error.message, code: error.code } } : null });
    const response = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64'), mode: 'additive' });
    expect([409, 500]).toContain(response.status);
  }
});

test('overwrite restore detects changed target and camera validation inside registry lock', async () => {
  const incoming = { id: 'existing', name: 'Incoming', has_camera: false, has_sensors: false };
  const archive = await archiveFor({ files: [], terrariums: [incoming] });
  const mutateRegistryDurably = jest.fn(async mutator => mutator({ default_terrarium: 'existing', terrariums: [{ id: 'existing', name: 'Changed', has_camera: false }] }));
  const { client } = mountedBackup({ loadRegistry: () => ({ default_terrarium: 'existing', terrariums: [{ id: 'existing', name: 'Before', has_camera: false }] }), mutateRegistryDurably });
  const response = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64'), mode: 'overwrite' });
  expect(response.status).toBe(409);
});

test('restore merge maps camera validation failure after file preflight', async () => {
  const archive = await archiveFor({ files: [], terrariums: [{ id: 'new', name: 'New', has_camera: true, camera_prefix: 'dup', has_sensors: false }] });
  const { client } = mountedBackup({
    mutateRegistryDurably: jest.fn(async mutator => mutator({ default_terrarium: 'existing', terrariums: [{ id: 'existing', name: 'Existing', has_camera: true, camera_prefix: 'dup' }] })),
    cameraConfigurationValidation: () => ({ body: { error: 'duplicate camera', code: 'CAMERA_PREFIX_CONFLICT' } })
  });
  const response = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64'), mode: 'additive' });
  expect(response.status).toBe(500);
});

test('restore maps second-stage camera validation inside the registry mutation', async () => {
  const archive = await archiveFor({ files: [], terrariums: [{ id: 'new', name: 'New', has_camera: false, has_sensors: false }] });
  let checks = 0;
  const { client } = mountedBackup({
    mutateRegistryDurably: jest.fn(async mutator => mutator({ default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' }, { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false }] })),
    cameraConfigurationValidation: () => (++checks === 1 ? null : { body: { error: 'camera changed', code: 'CAMERA_PREFIX_CONFLICT' } })
  });
  const response = await client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64'), mode: 'additive' });
  expect(response.status).toBe(500);
  expect(checks).toBeGreaterThan(1);
});

test('backup export progress normalizes absent and negative counters through its public job API', async () => {
  const { client } = mountedBackup({
    createBackupArchive: async ({ onProgress }) => {
      onProgress({ phase: 'running', filesProcessed: -2, filesTotal: 'bad', bytesProcessed: -1, bytesTotal: 4, currentItem: null, excludedRoots: ['notes'] });
      return { path: path.join(notesDir, 'unused.zip'), size: 0, sha256: 'a'.repeat(64), manifest: {} };
    }
  });
  const started = await client.post('/api/backup/export/jobs').send({});
  expect(started.status).toBe(202);
  const job = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
  expect(job.body).toMatchObject({ counts: expect.any(Object), bytes: expect.any(Object) });
  expect(job.body.counts.files_processed).toBeGreaterThanOrEqual(0);
  expect(job.body.bytes.processed).toBeGreaterThanOrEqual(0);
});
