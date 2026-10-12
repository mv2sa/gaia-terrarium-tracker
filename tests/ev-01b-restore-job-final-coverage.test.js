'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const fixture = createRoutesBackupFixtures('temp_ev_01b_restore_job_final');
const { fs, archiveFor, mountedBackup, resetFixtures, cleanTestDir, defaultRegistry } = fixture;

beforeEach(() => resetFixtures());
afterAll(() => cleanTestDir());

async function prepared(client, archive, mode = 'additive') {
  archive = await archive;
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  expect(upload.status).toBe(201);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
  expect(preview.status).toBe(200);
  return { id: upload.body.id, sha256: upload.body.sha256, mode };
}

async function archive(terrariums, files = []) {
  return await archiveFor({ terrariums, files: files.map(([path, body]) => ({ path, buffer: Buffer.from(body) })) });
}

function emptyAuthority() {
  const value = { schema_version: 1, installation_timezone: 'UTC', residents: [], primary_resident_id: null, periods: [], provenance: { source: 'test' } };
  value.context_epoch = require('../lib/occupancy-authority').contextEpoch(value);
  return JSON.stringify(value);
}

test('rejects an interrupted legacy registry conflict without an immutable plan', async () => {
  const incoming = [{ id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' }];
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive(incoming));
  const job = mounted.router.restoreJobs.get(info.id);
  job.status = 'interrupted';
  job.registryChange = { registry: { default_terrarium: 'primary', terrariums: incoming }, created: [], updated: ['primary'] };
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('RESTORE_JOB_REPREVIEW_REQUIRED');
});

test('reports a named restored-epoch checkpoint failure', async () => {
  const baseline = emptyAuthority();
  const mounted = mountedBackup({ evergreenCutover: { baseline_migration: true } });
  const info = await prepared(mounted.client, archive([{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], [['notes/new/enclosure_baseline.json', baseline]]));
  const realWrite = fs.writeFileSync;
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, content, ...args) => {
    const payload = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
    if (/restore-job-.*\.json\..*\.tmp$/.test(String(file)) && payload.includes('"restoredEpochs"')) throw new Error('epoch checkpoint failed');
    return realWrite.call(fs, file, content, ...args);
  });
  try {
    const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
    expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
  } finally { spy.mockRestore(); }
});

test('fails closed when authority restore has no durable registry mutator', async () => {
  const mounted = mountedBackup({ evergreenCutover: { baseline_migration: true } });
  const info = await prepared(mounted.client, archive([{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], [['notes/new/enclosure_baseline.json', emptyAuthority()]]));
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
  expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
});

test('publishes the immutable canonical target unchanged through the durable callback', async () => {
  let committed;
  const mutate = jest.fn(async mutator => {
    committed = await mutator(structuredClone(defaultRegistry));
    return committed;
  });
  const mounted = mountedBackup({
    mutateRegistryDurably: mutate,
    lifecycleRestoreHooks: { applyRestore: jest.fn(async ({ incomingTerrariums }) => ({ aliasIntents: { primary: null, [incomingTerrariums[1].id]: { name: 'Fern', species: 'plant' } } })) }
  });
  const info = await prepared(mounted.client, archive([
    { id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' },
    { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false },
    { id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }
  ]), 'overwrite');
  const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256, mode: 'overwrite' });
  if (response.status !== 200) throw new Error(JSON.stringify(response.body));
  expect(response.status).toBe(200);
  expect(mutate).toHaveBeenCalled();
  expect(committed.terrariums).toEqual(expect.arrayContaining([
    { id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' },
    { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false },
    { id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }
  ]));
  expect(committed.terrariums.map(item => item.id)).toEqual(expect.arrayContaining(['primary', 'camera-off', 'new']));
});

test('turns completion checkpoint persistence failure into an interrupted job', async () => {
  const mounted = mountedBackup();
  const info = await prepared(mounted.client, archive([]));
  const realWrite = fs.writeFileSync;
  const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, content, ...args) => {
    const payload = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
    if (/restore-job-.*\.json\..*\.tmp$/.test(String(file)) && payload.includes('"status":"applied"')) throw new Error('completion checkpoint failed');
    return realWrite.call(fs, file, content, ...args);
  });
  try {
    const response = await mounted.client.post(`/api/backup/restore/jobs/${info.id}/apply`).send({ sha256: info.sha256 });
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
  } finally { spy.mockRestore(); }
});

test('legacy restore rejects authority mode without a durable mutator', async () => {
  const mounted = mountedBackup({ crypto: require('crypto'), evergreenCutover: { baseline_migration: true } });
  const body = { archiveBase64: (await archive([{ id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }], [['notes/new/enclosure_baseline.json', emptyAuthority()]])).buffer.toString('base64') };
  const preview = await mounted.client.post('/api/backup/restore/dry-run').send(body);
  const response = await mounted.client.post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
  expect(response.body.code).toBe('RESTORE_APPLY_FAILED');
});

test('legacy restore publishes the immutable canonical target unchanged', async () => {
  let committed;
  const mutate = jest.fn(async mutator => { committed = await mutator(structuredClone(defaultRegistry)); return committed; });
  const mounted = mountedBackup({ mutateRegistryDurably: mutate, lifecycleRestoreHooks: { applyRestore: jest.fn(async () => ({ aliasIntents: { primary: null, new: { name: 'Fern', species: 'plant' } } })) } });
  const response = await mounted.client.post('/api/backup/restore/apply').send({ mode: 'overwrite', archiveBase64: (await archive([
    { id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' },
    { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false },
    { id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }
  ])).buffer.toString('base64') });
  expect(response.status).toBe(200);
  expect(committed.terrariums).toEqual(expect.arrayContaining([
    { id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, camera_prefix: 'primary' },
    { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false },
    { id: 'new', name: 'New', role: 'animal', has_camera: false, has_sensors: false }
  ]));
});
