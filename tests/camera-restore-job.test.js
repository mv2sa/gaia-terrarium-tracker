'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { writeCameraLiveConfig } = require('../lib/camera-credentials');
const { fs, path, notesDir, testDir, resetFixtures, cleanTestDir, archiveFor, mountedBackup } =
  createRoutesBackupFixtures('camera-restore-job');

beforeEach(resetFixtures);
afterAll(cleanTestDir);

test.each(['plan only', 'file only'])('a valid locked %s job carries no authority to dispose of cameras', kind => {
  const f = open(fs);
  const stage = f.router.restoreStagingDir;
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
  const id = '12345678-1234-4123-8123-123456789abc';
  const before = f.registry.loadRegistry({ strict: true });
  const target = kind === 'file only' ? before : { ...before, terrariums: [...before.terrariums, { id: 'fern' }] };
  const plan = require('../lib/restore-job/registry-plan').makeRegistryPlan(before, target,
    [kind === 'file only' ? 'primary' : 'fern'], r => r.terrariums);
  const job = { id, mode: 'additive', status: 'interrupted', sha256: 'b'.repeat(64), registryPlan: plan,
    filesWritten: kind === 'file only' ? ['notes/primary/config.json'] : [] };
  const record = path.join(stage, `restore-job-${id}.json`);
  fs.writeFileSync(record, JSON.stringify(job), { mode: 0o600 });
  fs.writeFileSync(path.join(stage, 'restore.lock'), JSON.stringify({ jobId: id, token: 'c'.repeat(48) }), { mode: 0o600 });
  const authDir = path.join(notesDir, 'auth');
  writeCameraLiveConfig({ authDir, terrariumId: 'primary', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  f.registry.holdUnsettledCameras(null);
  f.registry.recoverPendingPublicationAtStartup(f.lifecycle);
  expect(f.registry.cameraRetirement.registration('primary')).toBeTruthy();
  expect(fs.readFileSync(record, 'utf8')).toBe(JSON.stringify(job));
  expect(fs.existsSync(f.registryFile + '.camera-review')).toBe(false);
});

function open(storage, baseline = false) {
  const registryFile = path.join(notesDir, 'terrariums.json');
  const registry = createRegistryGroup({ fs: storage, notesDir, registryFile, path });
  const restoreStagingDir = path.join(testDir, 'restore-staging');
  const registryRestoreRecovery = createRegistryRestoreRecovery({ fsImpl: storage, stagingDir: restoreStagingDir, notesDir,
    readRegistryPublicationState: registry.readRegistryPublicationState, readRegistrySnapshot: registry.readRestoreRegistrySnapshot });
  registry.setCameraRecovery(registryRestoreRecovery);
  const lifecycle = require('../lib/services/resident-lifecycle').createResidentLifecycleService({ fs, ...registry });
  const paths = id => ({ terrariumId: id, terrarium: { id }, notesDir: path.join(notesDir, id),
    baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json'), baselineFile: path.join(notesDir, id, 'enclosure_baseline.txt') });
  const hooks = require('../lib/restore-lifecycle-adapter').createRestoreLifecycleAdapter({ fs, ...registry,
    lifecycleService: lifecycle, getTerrariumPathsStrict: paths });
  const { client, router } = mountedBackup({ restoreStagingDir, registryRestoreRecovery, crypto: require('node:crypto'),
    ...(baseline ? { evergreenCutover: { baseline_migration: true }, lifecycleRestoreHooks: hooks } : {}),
    confirmOrdinaryRegistryPublication: registry.confirmOrdinaryRegistryPublication,
    loadRegistry: registry.loadRegistry, mutateRegistryDurably: registry.mutateBackupRegistryDurably });
  return { registry, client, router, registryFile, journal: registryFile + '.publication-journal', lifecycle, paths };
}

test.each(['direct', 'job', 'changed intent', 'journal refusal'])('canonical baseline recovery after camera storage repair: %s', async mode => {
  const storage = Object.create(fs);
  const f = open(storage, true);
  const authDir = path.join(notesDir, 'auth');
  writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  const baseline = { schema_version: 1, residents: [], primary_resident_id: null, periods: [],
    installation_timezone: 'UTC', provenance: { source: 'restore-test' } };
  baseline.context_epoch = require('../lib/occupancy-authority').contextEpoch(baseline);
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify(baseline)) },
      { path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') }] });
  const refused = mode === 'journal refusal';
  if (refused) storage.renameSync = (source, target) => {
    if (target === f.journal) throw new Error('journal unavailable');
    fs.renameSync(source, target);
  };
  else storage.linkSync = () => { throw new Error('camera storage unavailable'); };
  let resume;
  if (mode !== 'direct') {
    const upload = await f.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'fixture.zip');
    const url = `/api/backup/restore/jobs/${upload.body.id}`;
    await f.client.post(url + '/preview').send({ mode: 'additive' });
    resume = client => client.post(url + '/apply').send({ sha256: upload.body.sha256, mode: 'additive' });
  }
  const body = { archiveBase64: archive.buffer.toString('base64') };
  const direct = async () => {
    const preview = await f.client.post('/api/backup/restore/dry-run').send(body).expect(200);
    return f.client.post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
  };
  const response = resume ? await resume(f.client) : await direct();
  expect(response.body.code).toBe(refused ? 'RESTORE_APPLY_INTERRUPTED' : 'REGISTRY_PUBLICATION_PENDING');
  const paths = f.paths('fern');
  const files = [paths.baselineJsonFile, path.join(paths.notesDir, 'config.json')];
  const identities = () => files.map(file => [fs.statSync(file).ino, fs.readFileSync(file)]);
  const saved = identities();
  expect(f.lifecycle.hasPendingRepair(paths)).toBe(true);
  expect(fs.existsSync(f.journal)).toBe(!refused);
  storage.linkSync = fs.linkSync;
  storage.renameSync = fs.renameSync;
  const restart = open(storage, true);
  const journal = `${paths.baselineJsonFile}.restore-repair-journals/fern.json`;
  const original = fs.readFileSync(journal);
  const attempt = jest.fn(() => restart.registry.recoverPendingPublicationAtStartup(restart.lifecycle));
  if (mode === 'changed intent') {
    const different = { ...JSON.parse(original), alias_intent: { name: 'Other', species: 'Other' } };
    fs.writeFileSync(journal, JSON.stringify(different));
    try { attempt(); } catch { /* Check the exact rejection and unchanged journal below. */ }
  }
  expect(attempt.mock.results.map(item => item.value?.code)).toEqual(mode === 'changed intent' ? ['LIFECYCLE_REPAIR_PENDING'] : []);
  expect(JSON.parse(fs.readFileSync(journal)).publication_completed).toBe(false);
  if (mode === 'changed intent') fs.writeFileSync(journal, original);
  restart.registry.recoverPendingPublicationAtStartup(restart.lifecycle);
  restart.registry.ensureTerrariumManifests();
  const deferred = restart.registry.deferOrdinaryRestoreRepair?.(paths);
  expect(Boolean(deferred)).toBe(refused);
  if (!deferred) await restart.lifecycle.recoverAtStartup(paths);
  expect(restart.lifecycle.hasPendingRepair(paths)).toBe(refused);
  expect(fs.existsSync(path.join(authDir, 'camera-credentials/fern.json'))).toBe(refused);
  const settled = resume ? (await resume(restart.client)).body : restart.registry.loadRegistry({ strict: true });
  expect(settled).toMatchObject(resume ? { success: true } : { terrariums: expect.arrayContaining([expect.objectContaining({ id: 'fern' })]) });
  expect(restart.lifecycle.hasPendingRepair(paths)).toBe(false);
  expect(identities()).toEqual(saved);
  expect(fs.existsSync(path.join(authDir, 'camera-credentials/fern.json'))).toBe(false);
  expect(JSON.parse(fs.readFileSync(f.registryFile + '.camera-restore')).value.repairs).toEqual([]);

  // A later restore prepares another valid intent and crashes before writing
  // the new baseline. Its own preimage must drive normal startup recovery.
  const next = JSON.parse(saved[0][1]);
  next.provenance = { source: 'later-restore' };
  next.context_epoch = require('../lib/occupancy-authority').contextEpoch(next);
  const published = restart.registry.loadRegistry({ strict: true });
  restart.lifecycle.prepareRestoreRepairLocked(paths, { targetBytes: Buffer.from(JSON.stringify(next)),
    expectedRegistry: published, targetRegistry: published });
  const later = open(storage, true);
  later.registry.holdUnsettledCameras(null);
  later.registry.recoverPendingPublicationAtStartup(later.lifecycle);
  await later.lifecycle.recoverAtStartup(paths);
  expect(later.lifecycle.hasPendingRepair(paths)).toBe(false);
  expect(identities()).toEqual(saved);
});

test.each(['unchanged', 'appended'])('a no-op observation ledger remains %s across camera recovery', async state => {
  const storage = Object.create(fs);
  const f = open(storage);
  const file = path.join(notesDir, 'fern', 'observations', '2026-07-09-observations.jsonl');
  const bytes = '{"image":"synthetic.jpg"}\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  const ino = fs.statSync(file).ino;
  writeCameraLiveConfig({ authDir: path.join(notesDir, 'auth'), terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  const name = 'notes/fern/observations/2026-07-09-observations.jsonl';
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: name, buffer: Buffer.from(bytes) }, { path: 'notes/fern/config.json', buffer: Buffer.from('{}') }] });
  const upload = await f.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'fixture.zip').expect(201);
  const url = `/api/backup/restore/jobs/${upload.body.id}`;
  const preview = await f.client.post(url + '/preview').send({ mode: 'additive' }).expect(200);
  expect(preview.body.preview.files.find(entry => entry.path === name).ledger).toBe('identical');
  const apply = client => client.post(url + '/apply').send({ mode: 'additive', sha256: upload.body.sha256 });
  storage.linkSync = () => { throw new Error('camera storage unavailable'); };
  expect((await apply(f.client)).body.code).toBe('REGISTRY_PUBLICATION_PENDING');
  expect(f.router.restoreJobs.get(upload.body.id).filesWritten).not.toContain(name);
  storage.linkSync = fs.linkSync;
  const restart = open(storage);
  restart.registry.recoverPendingPublicationAtStartup(restart.lifecycle);
  const extra = state === 'appended' ? '{"image":"new.jpg"}\n' : '';
  if (extra) fs.appendFileSync(file, extra);
  const result = await apply(restart.client);
  expect(result.status).toBe(extra ? 409 : 200);
  expect(result.body.success === true).toBe(!extra);
  expect(fs.statSync(file).ino).toBe(ino);
  expect(fs.readFileSync(file, 'utf8')).toBe(bytes + extra);
});

test.each(['cleanup', 'journal'])('direct apply reports a partial %s failure without exposing private details', async fault => {
  const storage = Object.create(fs);
  const f = open(storage);
  const authDir = path.join(notesDir, 'auth');
  writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') }] });
  if (fault === 'cleanup') storage.linkSync = () => { throw new Error('private fixture error'); };
  else storage.renameSync = (from, to) => {
    if (to === f.journal) throw new Error('private fixture error');
    fs.renameSync(from, to);
  };
  const result = await f.client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') });
  expect(result.status).toBe(503);
  expect(result.body).toMatchObject({ partial_apply: true, code: fault === 'cleanup' ? 'REGISTRY_PUBLICATION_PENDING' : 'RESTORE_APPLY_INTERRUPTED' });
  expect(JSON.stringify(result.body)).not.toMatch(/private fixture|fixture\.invalid|synthetic|camera-credentials/);
  expect(fs.readFileSync(path.join(notesDir, 'fern', 'config.json'), 'utf8')).toBe('{"fixture":true}');
  expect(fs.existsSync(f.journal)).toBe(fault === 'cleanup');
  storage.linkSync = fs.linkSync;
  storage.renameSync = fs.renameSync;
  expect(f.registry.recoverPendingPublicationAtStartup()).toBe(fault === 'cleanup');
  expect(fs.existsSync(path.join(authDir, 'camera-credentials', 'fern.json'))).toBe(fault === 'journal');
});

test.each(['current', 'legacy preimage', 'legacy target', 'receipt interruption'])('a written file survives failed inactive cleanup and same-job resume: %s', async mode => {
  const storage = Object.create(fs);
  const f = open(storage);
  const authDir = path.join(notesDir, 'auth');
  const active = path.join(authDir, 'camera-credentials', 'fern.json');
  const inactive = path.join(authDir, 'camera-credentials', '.fern.json.disconnecting');
  const unrelated = path.join(authDir, 'camera-credentials', 'primary.json');
  writeCameraLiveConfig({ authDir, terrariumId: 'primary', host: 'other.invalid', username: 'sample', password: 'synthetic' });
  const otherBytes = fs.readFileSync(unrelated);
  writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  fs.renameSync(active, inactive);
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') }] });
  const upload = await f.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'fixture.zip').expect(201);
  const { id, sha256 } = upload.body;
  const url = `/api/backup/restore/jobs/${id}`;
  await f.client.post(url + '/preview').send({ mode: 'additive' }).expect(200);
  const apply = client => client.post(url + '/apply').send({ sha256, mode: 'additive' });
  const prior = fs.readFileSync(f.registryFile);
  storage.unlinkSync = file => {
    if (file.endsWith('.disconnecting')) throw new Error('private fixture error');
    fs.unlinkSync(file);
  };
  const interrupted = await apply(f.client);
  expect(interrupted.status).toBe(500);
  expect(JSON.stringify(interrupted.body)).not.toContain('private fixture');
  expect(f.router.restoreJobs.get(id).status).toBe('interrupted');
  const written = path.join(notesDir, 'fern', 'config.json');
  const identity = fs.statSync(written).ino;
  expect(fs.readFileSync(written, 'utf8')).toBe('{"fixture":true}');
  expect(fs.readFileSync(f.registryFile)).toEqual(prior);
  if (mode.startsWith('legacy')) {
    const legacy = JSON.parse(fs.readFileSync(f.journal));
    legacy.version = 1;
    delete legacy.cameraTransition;
    fs.writeFileSync(f.journal, JSON.stringify(legacy));
    if (mode === 'legacy target') fs.writeFileSync(f.registryFile, Buffer.from(legacy.registry, 'base64'));
  }
  const journal = fs.readFileSync(f.journal);
  const published = fs.readFileSync(f.registryFile);
  expect(() => f.registry.recoverPendingPublicationAtStartup()).toThrow();
  expect(fs.readFileSync(f.registryFile)).toEqual(published);
  expect(fs.readFileSync(unrelated)).toEqual(otherBytes);
  expect(fs.existsSync(inactive)).toBe(true);
  expect(fs.readFileSync(f.journal)).toEqual(journal);
  storage.unlinkSync = fs.unlinkSync;
  if (mode === 'receipt interruption') {
    storage.renameSync = (from, to) => {
      if (to.endsWith('.camera-restore')) throw new Error('confirmation unavailable');
      fs.renameSync(from, to);
    };
  }
  const barrier = jest.fn(() => f.registry.recoverPendingPublicationAtStartup());
  if (mode === 'receipt interruption') {
    try { barrier(); } catch { /* Assert the retained journal and exact target below. */ }
  }
  expect(barrier.mock.results.map(result => result.type)).toEqual(mode === 'receipt interruption' ? ['throw'] : []);
  expect(fs.readFileSync(f.journal)).toEqual(journal);
  expect(fs.readFileSync(f.registryFile)).toEqual(mode === 'receipt interruption'
    ? Buffer.from(JSON.parse(journal).registry, 'base64') : published);
  storage.renameSync = fs.renameSync;
  const restarted = open(storage);
  restarted.registry.recoverPendingPublicationAtStartup();
  expect(fs.existsSync(inactive)).toBe(false);
  expect(fs.existsSync(f.journal)).toBe(false);
  const resumed = await apply(restarted.client);
  expect(resumed.body.code).toBeUndefined();
  expect(resumed.body).toMatchObject({ success: true, job_id: id });
  expect(fs.statSync(written).ino).toBe(identity);
  expect(fs.existsSync(active)).toBe(false);
  expect(fs.readFileSync(unrelated)).toEqual(otherBytes);
  expect(restarted.registry.cameraRetirement.registration('primary')).toBeTruthy();
  expect(restarted.registry.loadRegistry({ strict: true }).terrariums.map(t => t.id)).toContain('fern');
});
