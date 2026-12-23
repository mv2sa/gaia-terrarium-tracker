'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { writeCameraLiveConfig } = require('../lib/camera-credentials');
const { independentChange, interruptRosterRetirement } = require('./helpers/camera-restore-faults');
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

function open(storage, baseline = false, { beforeLockedCheck, beforePublication, legacy = false } = {}) {
  const registryFile = path.join(notesDir, 'terrariums.json');
  const create = legacy ? require('../lib/services/registry').createRegistryService : createRegistryGroup;
  const registry = create({ fs: storage, notesDir, registryFile, path });
  const restoreStagingDir = path.join(testDir, 'restore-staging');
  const registryRestoreRecovery = createRegistryRestoreRecovery({ fsImpl: storage, stagingDir: restoreStagingDir, notesDir,
    readRegistryPublicationState: registry.readRegistryPublicationState, readRegistrySnapshot: registry.readRestoreRegistrySnapshot });
  if (!legacy) registry.setCameraRecovery(registryRestoreRecovery);
  const lifecycle = require('../lib/services/resident-lifecycle').createResidentLifecycleService({ fs, ...registry });
  const paths = id => ({ terrariumId: id, terrarium: { id }, notesDir: path.join(notesDir, id),
    baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json'), baselineFile: path.join(notesDir, id, 'enclosure_baseline.txt') });
  const hooks = require('../lib/restore-lifecycle-adapter').createRestoreLifecycleAdapter({ fs, ...registry,
    lifecycleService: lifecycle, getTerrariumPathsStrict: paths, assertSmartPlugRestoreAllowed: beforeLockedCheck });
  const { client, router } = mountedBackup({ restoreStagingDir, registryRestoreRecovery, crypto: require('node:crypto'),
    ...(baseline ? { evergreenCutover: { baseline_migration: true }, lifecycleRestoreHooks: hooks } : {}),
    confirmOrdinaryRegistryPublication: registry.confirmOrdinaryRegistryPublication,
    requireStagedCameraRestore: registry.requireStagedCameraRestore,
    loadRegistry: registry.loadRegistry, mutateRegistryDurably: (...args) => {
      beforePublication?.(registry);
      return legacy ? registry.mutateRegistryDurably(...args) : registry.mutateBackupRegistryDurably(...args);
    } });
  return { registry, client, router, registryFile, journal: registryFile + '.publication-journal', lifecycle, paths };
}

function legacyBaseline() {
  const baseline = { schema_version: 1, residents: [], primary_resident_id: null, periods: [],
    installation_timezone: 'UTC', provenance: { source: 'restore-test' } };
  baseline.context_epoch = require('../lib/occupancy-authority').contextEpoch(baseline);
  return Buffer.from(JSON.stringify(baseline));
}

async function directApply(client, archive, mode = 'additive') {
  const body = { archiveBase64: archive.buffer.toString('base64'), mode };
  const preview = await client.post('/api/backup/restore/dry-run').send(body).expect(200);
  return client.post('/api/backup/restore/apply').send({ ...body, care_preimage_token: preview.body.care_preimage_token });
}

async function independentRestore(client) {
  const second = await archiveFor({ terrariums: [{ id: 'primary', name: 'Independent', role: 'animal' }],
    files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"independent":true}') }] });
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', second.buffer, 'second.zip').expect(201);
  const url = `/api/backup/restore/jobs/${upload.body.id}`;
  await client.post(url + '/preview').send({ mode: 'overwrite' }).expect(200);
  return client.post(url + '/apply').send({ sha256: upload.body.sha256, mode: 'overwrite' });
}

test.each(['written target', 'lost confirmation', 'second boot', 'legacy direct', 'direct without camera', 'mixed additions', 'mixed preimage',
  'bindings missing', 'bindings corrupt', 'bindings unavailable', 'legacy removal', 'legacy edited preimage'])(
  'server reaches unrelated enclosures with an unconfirmed legacy baseline: %s', async phase => {
    const { spawnWorkerServer, stopWorkerServer } = require('./smoke/smoke-server-fixture');
    const { createOccupancyAuthority } = require('../lib/occupancy-authority');
    const storage = Object.create(fs);
    const vacant = phase === 'direct without camera';
    const mixed = phase.startsWith('mixed');
    const direct = phase === 'legacy direct' || vacant;
    const f = open(storage, true, { legacy: direct });
    fs.chmodSync(notesDir, 0o700);
    const workspaceDir = path.join(testDir, 'worker');
    const installation = path.join(workspaceDir, 'evergreen-installation-state');
    fs.mkdirSync(installation, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(installation, 'app-data-format.json'), JSON.stringify({
      schema_version: 1, app_data_format_version: 2, initialized_from: 'supervised_occupancy_schema_v2',
      initialized_at: '2020-01-01T00:00:00.000Z', migration_operation_id: '00000000-0000-4000-8000-000000000001',
      migration_plan_sha256: '0'.repeat(64)
    }), { mode: 0o600 });
    for (const { id } of f.registry.loadRegistry({ strict: true }).terrariums) {
      fs.writeFileSync(f.paths(id).baselineJsonFile, JSON.stringify(createOccupancyAuthority({
        baseline: { residents: [], primary_resident_id: null }, installationTimezone: 'Etc/UTC'
      }), null, 2));
    }
    const authDir = path.join(notesDir, 'auth');
    const camera = path.join(authDir, 'camera-credentials', 'fern.json');
    const seed = (terrariumId = 'fern') => writeCameraLiveConfig({ authDir, terrariumId, host: 'fixture.invalid', username: 'sample', password: 'synthetic' });
    if (!vacant) seed();
    seed('camera-off');
    const canonical = createOccupancyAuthority({ baseline: { residents: [], primary_resident_id: null }, installationTimezone: 'Etc/UTC' });
    const ids = mixed ? ['aloe', 'fern'] : ['fern'];
    const archive = await archiveFor({ terrariums: ids.map(id => ({ id, name: id, role: 'animal', has_camera: false, has_sensors: false })),
      files: [...ids.map(id => ({ path: `notes/${id}/enclosure_baseline.json`, buffer: Buffer.from(JSON.stringify(canonical)) })),
        { path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') }] });
    let job;
    const staged = async () => {
      const upload = await f.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'fixture.zip').expect(201);
      job = upload.body;
      const url = `/api/backup/restore/jobs/${upload.body.id}`;
      await f.client.post(url + '/preview').send({ mode: 'additive' }).expect(200);
      storage.linkSync = () => { throw new Error('camera storage unavailable'); };
      return f.client.post(url + '/apply').send({ sha256: upload.body.sha256, mode: 'additive' });
    };
    if (direct) storage.rmSync = (file, ...args) => {
      if (file === f.journal) throw new Error('journal cleanup interrupted');
      fs.rmSync(file, ...args);
    };
    const apply = direct ? await directApply(f.client, archive) : await staged();
    expect(apply.body.code).toBe('REGISTRY_PUBLICATION_PENDING');
    storage.linkSync = fs.linkSync;
    storage.rmSync = fs.rmSync;
    const { registry, manifests } = JSON.parse(fs.readFileSync(f.journal));
    fs.writeFileSync(f.journal, JSON.stringify({ version: 1, registry, manifests }));
    const interrupted = jest.fn(() => f.registry.recoverPendingPublicationAtStartup(f.lifecycle));
    if (phase === 'legacy edited preimage') {
      for (const [file, bytes] of [[f.registryFile, fs.readFileSync(f.registryFile)], [f.journal, Buffer.from(registry, 'base64')]]) {
        const edit = JSON.parse(bytes);
        edit.terrariums[0].name = 'New name';
        const updated = JSON.stringify(edit, null, 2);
        fs.writeFileSync(file, file === f.journal ? JSON.stringify({ version: 1, registry: Buffer.from(updated).toString('base64'), manifests }) : updated);
      }
    } else if (phase === 'lost confirmation') {
      storage.renameSync = (from, to) => {
        if (to.endsWith('.camera-restore')) throw new Error('confirmation unavailable');
        fs.renameSync(from, to);
      };
      try { interrupted(); } catch { /* Verify the exact intermediate below. */ }
      storage.renameSync = fs.renameSync;
      seed();
    } else fs.writeFileSync(f.registryFile, Buffer.from(registry, 'base64'));
    expect(interrupted.mock.results.map(item => item.type)).toEqual(phase === 'lost confirmation' ? ['throw'] : []);
    expect(fs.readFileSync(f.registryFile).equals(Buffer.from(registry, 'base64'))).toBe(phase !== 'legacy edited preimage');
    const removeLater = jest.fn(prior => prior.mutateRegistryDurablySync(r => ({ ...r, terrariums: r.terrariums.filter(item => item.id !== 'later') })));
    if (phase === 'legacy removal') {
      const prior = require('../lib/services/registry').createRegistryService({ fs: storage, path, notesDir, registryFile: f.registryFile });
      prior.recoverPendingPublicationAtStartup();
      prior.mutateRegistryDurablySync(r => { r.terrariums[0].name = 'New name'; r.terrariums.push({ id: 'later' }); return r; });
      storage.rmSync = (file, ...args) => {
        if (file === f.journal) throw new Error('cleanup interrupted');
        fs.rmSync(file, ...args);
      };
      try { removeLater(prior); } catch { /* Verify the interruption below. */ }
      storage.rmSync = fs.rmSync;
    }
    expect(removeLater.mock.results.map(r => r.value?.code)).toEqual(phase === 'legacy removal' ? ['REGISTRY_PUBLICATION_PENDING'] : []);
    if (phase === 'second boot') f.registry.recoverPendingPublicationAtStartup(f.lifecycle);
    if (mixed) {
      const target = JSON.parse(fs.readFileSync(f.registryFile));
      target.terrariums = target.terrariums.filter(item => item.id !== 'aloe');
      fs.writeFileSync(f.registryFile, JSON.stringify(target));
      fs.rmSync(f.journal);
      if (phase === 'mixed preimage') {
        fs.rmSync(f.paths('aloe').baselineJsonFile);
        const checkpoint = path.join(f.router.restoreStagingDir, `restore-job-${job.id}.json`);
        const pending = JSON.parse(fs.readFileSync(checkpoint));
        pending.filesWritten = pending.filesWritten.filter(file => !file.startsWith('notes/aloe/'));
        fs.writeFileSync(checkpoint, JSON.stringify(pending));
      }
    }
    const paths = f.paths('fern');
    const repair = `${paths.baselineJsonFile}.restore-repair-journals/fern.json`;
    expect(JSON.parse(fs.readFileSync(paths.baselineJsonFile))).toEqual(canonical);
    const files = [repair, paths.baselineJsonFile, path.join(paths.notesDir, 'config.json')];
    if (!vacant) files.push(camera);
    if (mixed) files.push(`${f.paths('aloe').baselineJsonFile}.restore-repair-journals/aloe.json`);
    const digest = data => require('node:crypto').createHash('sha256').update(data).digest('hex');
    const identities = () => files.map(file => [fs.statSync(file).ino, digest(fs.readFileSync(file))]);
    let original = identities();
    expect(JSON.parse(fs.readFileSync(repair)).publication_completed).toBe(false);
    const timelapseDir = path.join(testDir, 'timelapse');
    fs.mkdirSync(timelapseDir, { recursive: true });
    const stage = path.join(workspaceDir, 'backup-restore-staging');
    if (job) fs.renameSync(f.router.restoreStagingDir, stage);
    const jobEvidence = () => {
      const { registryPlan, registryChange, restoredEpochs, filesWritten } = JSON.parse(fs.readFileSync(path.join(stage, `restore-job-${job.id}.json`)));
      return [digest(JSON.stringify([registryPlan, registryChange, restoredEpochs, filesWritten])), digest(fs.readFileSync(path.join(stage, 'restore.lock'))),
        digest(fs.readFileSync(path.join(stage, `restore-job-${job.id}.upload`)))];
    };
    const checkpoint = job && jobEvidence();
    const boot = async check => {
      const server = await spawnWorkerServer({ notesDir, timelapseDir, workspaceDir, env: { BIND_HOST: '127.0.0.1' } });
      try {
        const client = require('supertest')(server.baseURL);
        const list = await client.get('/api/terrariums').expect(200);
        expect(list.body.terrariums.map(item => item.id)).toEqual(['primary', 'camera-off', 'fern']);
        await client.get('/api/config?terrarium=primary').expect(200);
        expect(fs.existsSync(f.paths('aloe').baselineJsonFile)).toBe(phase === 'mixed additions');
        await check(client, list.body.terrariums);
        expect(identities()).toEqual(original);
        expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
        expect(fs.existsSync(path.join(stage, 'restore.lock'))).toBe(!direct);
        expect(job && jobEvidence()).toEqual(checkpoint);
      } finally {
        // Keep the isolated installation and lock across supervisor cleanup.
        const retained = path.join(testDir, 'retained');
        fs.renameSync(workspaceDir, retained);
        try { await stopWorkerServer(server.child, workspaceDir, server.serverPid); }
        finally { fs.renameSync(retained, workspaceDir); }
      }
    };
    const url = '/api/terrariums/fern';
    await boot(async client => {
      await client.get('/api/cameras/fern/config').expect(vacant ? 200 : 503);
      await client.patch('/api/terrariums/primary').send({ name: 'Independent' }).expect(200);
      const edit = vacant ? client.delete(url).send({ preserveData: true }) : client.patch(url).send({ name: 'Conflict' });
      await edit.expect(409);
    });
    const review = f.registryFile + '.camera-review';
    const bindings = review + '.bindings';
    const failed = phase.startsWith('bindings');
    const siblingHeld = !mixed && phase !== 'legacy edited preimage';
    const held = JSON.parse(fs.readFileSync(review));
    expect(held.includes('fern')).toBe(!vacant);
    expect(held.includes('camera-off')).toBe(siblingHeld);
    fs.writeFileSync(review, JSON.stringify(held.filter(id => id !== 'fern')));
    if (failed) fs.rmSync(bindings);
    if (phase === 'bindings corrupt') fs.writeFileSync(bindings, '{');
    if (phase === 'bindings unavailable') fs.mkdirSync(bindings);
    await boot(async (client, rows) => {
      expect(rows[0].name).toBe('Independent');
      await client.get('/api/cameras/fern/config').expect(failed ? 503 : 200);
      await client.get('/api/cameras/camera-off/config').expect(siblingHeld ? 503 : 200);
      await client.patch('/api/terrariums/primary').send({ name: 'Independent update' }).expect(200);
      const resident = await client.post('/api/residents?terrarium=fern').send({
        operation_id: 'deadbeef-1234-4123-8123-123456789abc', expected_context_epoch: canonical.context_epoch
      });
      expect([resident.status, resident.body.code]).toEqual([409, 'LIFECYCLE_REPAIR_PENDING']);
      if (job) {
        const base = `/api/backup/restore/jobs/${job.id}`;
        const retry = await client.post(base + '/apply').send({ mode: 'additive', sha256: job.sha256 });
        expect([retry.status, retry.body.code]).toEqual([409, 'REGISTRY_CAS_MISMATCH']);
        const abort = await client.post(base + '/abort').send({}).expect(409);
        expect(abort.body.code).toBe('LIFECYCLE_REPAIR_PENDING');
        expect((await client.get(base).expect(200)).body.status).toBe('interrupted');
        const blocked = await independentRestore(client);
        expect(blocked.status).toBe(409);
        expect(blocked.body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: job.id });
      } else {
        const replacement = await directApply(client, archive, 'overwrite');
        expect([replacement.status, replacement.body.code]).toEqual([500, 'RESTORE_APPLY_FAILED']);
        expect((await independentRestore(client)).body.success).toBe(true);
        await client.patch('/api/terrariums/primary').send({ name: 'Independent update' }).expect(200);
      }
      await client.patch(url).send({ name: 'Still pending' }).expect(409);
      await client.delete('/api/terrariums/primary').send({ preserveData: true }).expect(409);
      for (const preserveData of [true, false]) await client.delete(url).send({ preserveData }).expect(409);
    });
    const current = open(fs, true);
    await expect(current.lifecycle.recoverAtStartup(paths)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
    await require('../lib/fs-mutation-lock').withFileMutationLock(`${paths.baselineJsonFile}.mutation-lock`,
      () => current.lifecycle.abandonRestoreRepairLocked(paths), { fsImpl: fs });
    expect(identities()).toEqual(original);
    if (phase === 'legacy direct') fs.writeFileSync(camera, fs.readFileSync(camera));
    else if (phase === 'second boot') {
      const copy = path.join(notesDir, 'replacement');
      fs.copyFileSync(f.registryFile, copy);
      fs.renameSync(copy, f.registryFile);
    }
    else if (phase === 'written target') seed();
    const changed = ['legacy direct', 'second boot', 'written target'].includes(phase);
    original = identities();
    await boot(async (client, rows) => {
      expect(rows[0].name).toBe('Independent update');
      await client.get('/api/cameras/fern/config').expect(changed || failed ? 503 : 200);
      await client.get('/api/cameras/camera-off/config').expect(siblingHeld ? 503 : 200);
      expect(JSON.parse(fs.readFileSync(review)).includes('fern')).toBe(changed || failed);
    });
    const { verifyOfflineRetirement } = require('./helpers/offline-restore');
    if (!failed) await verifyOfflineRetirement({ job, stage, installation, workspaceDir, ids, timelapseDir, vacant, archive,
      testDir, notesDir, held: changed, camera, registry: f.registryFile, independentRestore, review, phase });
  }, 45000);

test('an old direct baseline intent without a job or publication journal holds the orphan and keeps startup available', async () => {
  const storage = Object.create(fs);
  const prior = open(storage, true, { legacy: true });
  const authDir = path.join(notesDir, 'auth');
  const active = path.join(authDir, 'camera-credentials', 'fern.json');
  for (const id of ['primary', 'fern']) writeCameraLiveConfig({ authDir, terrariumId: id, host: 'fixture.invalid', username: 'sample', password: 'synthetic' });
  const original = fs.readFileSync(active);
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/enclosure_baseline.json', buffer: legacyBaseline() }] });
  storage.renameSync = (src, dest) => {
    if (dest === prior.journal) throw new Error('journal unavailable');
    fs.renameSync(src, dest);
  };
  const response = await directApply(prior.client, archive);
  expect(response.body.partial_apply).toBe(true);
  const paths = prior.paths('fern');
  expect(prior.lifecycle.hasPendingRepair(paths)).toBe(true);
  const baseline = fs.readFileSync(paths.baselineJsonFile);
  expect(fs.existsSync(prior.journal)).toBe(false);
  const current = open(fs, true);
  current.registry.holdUnsettledCameras(null);
  current.registry.recoverPendingPublicationAtStartup(current.lifecycle);
  current.registry.ensureTerrariumManifests();
  expect(current.registry.deferOrdinaryRestoreRepair(paths)).toBe(true);
  expect(current.registry.cameraRetirement.registration('primary')).toBeTruthy();
  expect(current.registry.cameraRetirement.registration('fern')).toBeNull();
  expect(current.registry.cameraRetirement.isHeld('fern')).toBe(true);
  expect(fs.readFileSync(active)).toEqual(original);
  expect(current.lifecycle.hasPendingRepair(paths)).toBe(true);
  // Only after simulated offline verification and isolation may the legacy
  // repair finish. No generic repair is allowed to dispose of credentials.
  fs.renameSync(active, path.join(testDir, 'isolated.json'));
  fs.writeFileSync(current.registryFile + '.camera-review', '[]');
  const again = open(fs, true);
  expect(again.registry.deferOrdinaryRestoreRepair(paths)).toBe(false);
  await again.lifecycle.recoverAtStartup(paths);
  expect(again.lifecycle.hasPendingRepair(paths)).toBe(false);
  expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(baseline);
  expect(again.registry.cameraRetirement.registration('fern')).toBeTruthy();
  expect(fs.existsSync(active)).toBe(false);
  expect(fs.readFileSync(path.join(testDir, 'isolated.json'))).toEqual(original);
});

test.each(['active', 'inactive', 'unreadable'])('mixed direct restore with %s camera storage refuses before any writes', async state => {
  const storage = Object.create(fs);
  const f = open(storage, true);
  const authDir = path.join(notesDir, 'auth');
  const active = path.join(authDir, 'camera-credentials', 'fern.json');
  const inactive = path.join(authDir, 'camera-credentials', '.fern.json.disconnecting');
  writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  if (state === 'inactive') fs.renameSync(active, inactive);
  if (state === 'unreadable') storage.openSync = (file, ...args) => {
    if (file.endsWith('/camera-credentials')) throw new Error('private fixture error');
    return fs.openSync(file, ...args);
  };
  const primary = f.registry.loadRegistry({ strict: true }).terrariums[0];
  const archive = await archiveFor({ terrariums: [primary, { id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"updated":true}') },
      { path: 'notes/fern/enclosure_baseline.json', buffer: legacyBaseline() }, { path: 'notes/fern/config.json', buffer: Buffer.from('{}') }] });
  const journalWrite = jest.fn();
  storage.renameSync = (from, to) => {
    if (to === f.journal) { journalWrite(); throw new Error('journal unavailable'); }
    return fs.renameSync(from, to);
  };
  const snapshot = () => fs.readdirSync(notesDir, { recursive: true }).sort().map(name => {
    const file = path.join(notesDir, name);
    const stat = fs.lstatSync(file);
    return [name, stat.ino, stat.isFile() ? fs.readFileSync(file) : null];
  });
  const before = snapshot();
  f.router.onRestoreMutation = jest.fn();
  const result = await directApply(f.client, archive, 'overwrite');
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ code: 'RESTORE_JOB_REQUIRED', files_written: [], partial_apply: false });
  expect(result.body.error).toMatch(/preview.*restore job/i);
  expect(JSON.stringify(result.body)).not.toMatch(/fixture|synthetic|camera-credentials|\.json/);
  expect(journalWrite).not.toHaveBeenCalled();
  expect(f.router.onRestoreMutation).not.toHaveBeenCalled();
  expect(snapshot()).toEqual(before);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(fs.existsSync(path.join(notesDir, 'fern'))).toBe(false);
  expect(f.lifecycle.hasPendingRepair(f.paths('fern'))).toBe(false);
  storage.openSync = fs.openSync;
  storage.renameSync = fs.renameSync;
  const restart = open(storage, true);
  expect(restart.registry.recoverPendingPublicationAtStartup(restart.lifecycle)).toBe(false);
  expect(restart.registry.cameraRetirement.registration('fern')).toBeNull();
  expect(snapshot()).toEqual(before);
  const upload = await restart.client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'fixture.zip').expect(201);
  const url = `/api/backup/restore/jobs/${upload.body.id}`;
  await restart.client.post(url + '/preview').send({ mode: 'overwrite' }).expect(200);
  const staged = await restart.client.post(url + '/apply').send({ mode: 'overwrite', sha256: upload.body.sha256 });
  expect(staged.body).toMatchObject({ success: true, job_id: upload.body.id });
  expect(fs.existsSync(active) || fs.existsSync(inactive)).toBe(false);
  expect(fs.readFileSync(path.join(notesDir, 'primary', 'config.json'), 'utf8')).toBe('{"updated":true}');
  expect(fs.existsSync(restart.paths('fern').baselineJsonFile)).toBe(true);
});

test('a collision appearing between preflight and the locked check stops before any write or repair', async () => {
  const authDir = path.join(notesDir, 'auth');
  const file = path.join(authDir, 'camera-credentials', 'fern.json');
  let identity;
  const beforeLockedCheck = jest.fn(() => {
    writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'sample', password: 'synthetic' });
    identity = [fs.statSync(file).ino, fs.readFileSync(file)];
  });
  const f = open(fs, true, { beforeLockedCheck });
  f.router.onRestoreMutation = jest.fn();
  const archive = await archiveFor({ terrariums: [{ id: 'fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/enclosure_baseline.json', buffer: legacyBaseline() }] });
  const before = fs.readFileSync(f.registryFile);
  const result = await directApply(f.client, archive);
  expect(beforeLockedCheck).toHaveBeenCalledTimes(1);
  expect(f.router.onRestoreMutation).not.toHaveBeenCalled();
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ code: 'RESTORE_JOB_REQUIRED', files_written: [], partial_apply: false });
  expect(fs.existsSync(f.paths('fern').baselineJsonFile)).toBe(false);
  expect(f.lifecycle.hasPendingRepair(f.paths('fern'))).toBe(false);
  expect(fs.existsSync(f.journal)).toBe(false);
  expect(fs.readFileSync(f.registryFile)).toEqual(before);
  expect([fs.statSync(file).ino, fs.readFileSync(file)]).toEqual(identity);
});

test('a competing registration after a direct write keeps its configuration and reports a partial 409', async () => {
  const authDir = path.join(notesDir, 'auth');
  const config = path.join(authDir, 'camera-credentials', 'fern.json');
  let saved;
  const f = open(fs, false, { beforePublication(registry) {
    registry.mutateRegistryDurablySync(current => ({ ...current, terrariums: [...current.terrariums, { id: 'fern', name: 'Other' }] }));
    writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'sample', password: 'synthetic' });
    saved = [fs.statSync(config).ino, fs.readFileSync(config)];
  } });
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') }] });
  const result = await directApply(f.client, archive);
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ retryable: true, code: 'REGISTRY_CAS_MISMATCH', partial_apply: true });
  expect(result.body.error).toMatch(/preview.*again/i);
  expect(fs.readFileSync(path.join(notesDir, 'fern', 'config.json'), 'utf8')).toBe('{"fixture":true}');
  expect(f.registry.loadRegistry({ strict: true }).terrariums.at(-1).name).toBe('Other');
  expect([fs.statSync(config).ino, fs.readFileSync(config)]).toEqual(saved);
});

test.each(['new', 'existing'])('safe direct canonical baseline remains compatible for a %s enclosure', async state => {
  const f = open(fs, true);
  const id = state === 'new' ? 'fern' : 'primary';
  const entry = state === 'new' ? { id, name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }
    : f.registry.loadRegistry({ strict: true }).terrariums[0];
  const authDir = path.join(notesDir, 'auth');
  writeCameraLiveConfig({ authDir, terrariumId: 'primary', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  const existing = path.join(authDir, 'camera-credentials', 'primary.json');
  const prior = fs.readFileSync(existing);
  const archive = await archiveFor({ terrariums: [entry], files: [
    { path: `notes/${id}/enclosure_baseline.json`, buffer: legacyBaseline() }] });
  const result = await directApply(f.client, archive, state === 'new' ? 'additive' : 'overwrite');
  expect(result.body.success).toBe(true);
  expect(fs.existsSync(f.paths(id).baselineJsonFile)).toBe(true);
  expect(fs.readFileSync(existing)).toEqual(prior);
});

test.each(['direct', 'job', 'changed intent', 'journal refusal', 'new camera', 'finished roster'])('canonical baseline recovery after camera storage repair: %s', async mode => {
  const storage = Object.create(fs);
  const f = open(storage, true);
  const authDir = path.join(notesDir, 'auth');
  const seed = () => writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  if (mode === 'direct') {
    // Simulate a late collision at the publication boundary. The preflight
    // was clean; the locked publisher must still enforce actual cleanup.
    storage.renameSync = (source, target) => {
      fs.renameSync(source, target);
      if (target === f.journal) seed();
    };
  } else seed();
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/enclosure_baseline.json', buffer: legacyBaseline() },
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
  const response = resume ? await resume(f.client) : await directApply(f.client, archive);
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
  if (refused) await require('./helpers/offline-restore').verifyResumable({
    testDir, notesDir, stage: f.router.restoreStagingDir, id: paths.terrariumId, archive
  });
  const attempt = jest.fn(() => restart.registry.recoverPendingPublicationAtStartup(restart.lifecycle));
  if (mode === 'changed intent') {
    const different = { ...JSON.parse(original), alias_intent: { name: 'Other', species: 'Other' } };
    fs.writeFileSync(journal, JSON.stringify(different));
    try { attempt(); } catch { /* Check the exact rejection and unchanged journal below. */ }
  }
  expect(attempt.mock.results.map(item => item.value?.code)).toEqual(mode === 'changed intent' ? ['LIFECYCLE_REPAIR_PENDING'] : []);
  expect(JSON.parse(fs.readFileSync(journal)).publication_completed).toBe(false);
  if (mode === 'changed intent') fs.writeFileSync(journal, original);
  if (mode === 'finished roster') interruptRosterRetirement(storage, restart.registry, restart.lifecycle);
  else {
    restart.registry.recoverPendingPublicationAtStartup(restart.lifecycle);
    restart.registry.ensureTerrariumManifests();
  }
  const deferred = restart.registry.deferOrdinaryRestoreRepair?.(paths);
  expect(Boolean(deferred)).toBe(refused);
  if (!deferred) await restart.lifecycle.recoverAtStartup(paths);
  expect(restart.lifecycle.hasPendingRepair(paths)).toBe(refused);
  expect(fs.existsSync(path.join(authDir, 'camera-credentials/fern.json'))).toBe(refused);
  const replacement = mode === 'new camera' || mode === 'finished roster';
  const active = path.join(authDir, 'camera-credentials/fern.json');
  if (replacement) {
    seed();
    restart.registry.mutateRegistryDurablySync(r => { r.terrariums[0].name = 'Another enclosure'; return r; });
  }
  const camera = replacement && [fs.statSync(active).ino, fs.readFileSync(active)];
  const current = open(storage, true);
  current.registry.holdUnsettledCameras(null);
  current.registry.recoverPendingPublicationAtStartup(current.lifecycle);
  current.registry.ensureTerrariumManifests();
  const settled = resume ? (await resume(current.client)).body : restart.registry.loadRegistry({ strict: true });
  expect(settled).toMatchObject(resume ? { success: true } : { terrariums: expect.arrayContaining([expect.objectContaining({ id: 'fern' })]) });
  expect(restart.lifecycle.hasPendingRepair(paths)).toBe(false);
  expect(identities()).toEqual(saved);
  expect(fs.existsSync(active) && [fs.statSync(active).ino, fs.readFileSync(active)]).toEqual(camera);
  expect(current.registry.cameraRetirement.registration('fern')).toBeTruthy();
  expect(fs.existsSync(path.join(current.router.restoreStagingDir, 'restore.lock'))).toBe(false);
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

test.each(['cleanup', 'journal', 'conflict'])('direct apply reports a partial %s failure without exposing private details', async fault => {
  const storage = Object.create(fs);
  const f = open(storage);
  const authDir = path.join(notesDir, 'auth');
  writeCameraLiveConfig({ authDir, terrariumId: 'fern', host: 'fixture.invalid', username: 'example', password: 'synthetic' });
  const archive = await archiveFor({ terrariums: [{ id: 'fern', name: 'Fern', role: 'animal', has_camera: false, has_sensors: false }],
    files: [{ path: 'notes/fern/config.json', buffer: Buffer.from('{"fixture":true}') }] });
  if (fault === 'conflict') storage.renameSync = (from, to) => {
    if (to === f.journal) throw Object.assign(new Error('private fixture error'), { code: 'REGISTRY_CAS_MISMATCH' });
    fs.renameSync(from, to);
  };
  else if (fault === 'cleanup') storage.linkSync = () => { throw new Error('private fixture error'); };
  else storage.renameSync = (from, to) => {
    if (to === f.journal) throw new Error('private fixture error');
    fs.renameSync(from, to);
  };
  const result = await f.client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') });
  expect(result.status).toBe(fault === 'conflict' ? 409 : 503);
  expect(result.body).toMatchObject({ partial_apply: true, code: { cleanup: 'REGISTRY_PUBLICATION_PENDING', journal: 'RESTORE_APPLY_INTERRUPTED', conflict: 'REGISTRY_CAS_MISMATCH' }[fault] });
  expect(result.body.error).toMatch(/preview|recover the registry/i);
  expect(JSON.stringify(result.body)).not.toMatch(/private fixture|fixture\.invalid|synthetic|camera-credentials/);
  expect(fs.readFileSync(path.join(notesDir, 'fern', 'config.json'), 'utf8')).toBe('{"fixture":true}');
  expect(fs.existsSync(f.journal)).toBe(fault === 'cleanup');
  storage.linkSync = fs.linkSync;
  storage.renameSync = fs.renameSync;
  expect(f.registry.recoverPendingPublicationAtStartup()).toBe(fault === 'cleanup');
  expect(fs.existsSync(path.join(authDir, 'camera-credentials', 'fern.json'))).toBe(fault !== 'cleanup');
});

async function interruptedInactiveCleanup(mode) {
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
  const checkpoint = f.router.restoreJobs.get(id);
  expect(checkpoint.registryPlan.expected.fern).toBeNull();
  expect(checkpoint.registryChange.registry.terrariums.map(t => t.id)).not.toContain('fern');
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
  return { f, storage, active, inactive, unrelated, otherBytes, apply, written, identity, id, journal, published };
}

test('an unbound already-written legacy target preserves the inactive file and keeps the job interrupted', async () => {
  const { f, storage, inactive, unrelated, otherBytes, apply, written, identity, id, published } = await interruptedInactiveCleanup('legacy target');
  const original = [fs.statSync(inactive).ino, fs.readFileSync(inactive)];
  storage.unlinkSync = fs.unlinkSync;
  const restarted = open(storage);
  restarted.registry.recoverPendingPublicationAtStartup();
  expect(fs.readFileSync(f.registryFile)).toEqual(published);
  expect(fs.existsSync(f.registryFile + '.camera-restore')).toBe(false);
  expect(() => restarted.registry.cameraRetirement.registration('fern')).toThrow();
  expect((await apply(restarted.client)).body.success).not.toBe(true);
  expect(restarted.router.restoreJobs.get(id).status).toBe('interrupted');
  expect([fs.statSync(inactive).ino, fs.readFileSync(inactive)]).toEqual(original);
  expect(fs.statSync(written).ino).toBe(identity);
  expect(fs.readFileSync(unrelated)).toEqual(otherBytes);
});

test.each(['before checkpoint', 'after checkpoint', 'rename before checkpoint', 'rename after checkpoint', 'interrupted rename',
  'interrupted receipt rename', 'occupied creation', 'interrupted occupied preimage', 'interrupted occupied target'])(
  'a confirmed current job resumes after an Owner configures its new registration: %s', async phase => {
  const { f, storage, active, apply, id } = await interruptedInactiveCleanup('current');
  storage.unlinkSync = fs.unlinkSync;
  f.registry.recoverPendingPublicationAtStartup();
  const rename = fs.renameSync;
  const failTerminal = jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
    if (target.endsWith(`restore-job-${id}.json`) && JSON.parse(fs.readFileSync(source)).status === 'applied') {
      throw new Error('terminal checkpoint unavailable');
    }
    return rename(source, target);
  });
  const completed = !phase.includes('before');
  let response;
  try { if (completed) response = await apply(f.client); } finally { failTerminal.mockRestore(); }
  expect(response?.status).toBe(completed ? 500 : undefined);
  expect(f.router.restoreJobs.get(id).registryPlan.publication.completed).toBe(completed);
  writeCameraLiveConfig({ authDir: path.join(notesDir, 'auth'), terrariumId: 'fern', host: 'new.invalid', username: 'example', password: 'synthetic' });
  const original = [fs.statSync(active).ino, fs.readFileSync(active)];
  independentChange(f, storage, phase);
  let next;
  for (let i = 0; i < 2; i++) {
    next = open(fs);
    next.registry.holdUnsettledCameras(null);
    next.registry.recoverPendingPublicationAtStartup(next.lifecycle);
    next.registry.ensureTerrariumManifests();
    expect(next.registry.cameraRetirement.registration('fern')).toBeTruthy();
    expect([fs.statSync(active).ino, fs.readFileSync(active)]).toEqual(original);
  }
  expect((await apply(next.client)).body.success).toBe(true);
  expect(next.registry.loadRegistry({ strict: true }).terrariums[0].name).toBe(phase.includes('rename') ? 'Unrelated edit' : 'Primary Habitat');
  expect(next.registry.loadRegistry({ strict: true }).terrariums.some(row => row.id === 'later')).toBe(phase.includes('occupied'));
  expect(fs.existsSync(path.join(next.router.restoreStagingDir, 'restore.lock'))).toBe(false);
  expect((await independentRestore(next.client)).body.success).toBe(true);
  expect([fs.statSync(active).ino, fs.readFileSync(active)]).toEqual(original);
});

test.each(['missing confirmation', 'lost during rename', 'lost during occupied creation', 'replaced registry', 'removed and re-created'])(
  'a later camera cannot establish Resume authority after %s', async fault => {
    const { f, storage, active, apply, id } = await interruptedInactiveCleanup('current');
    storage.unlinkSync = fs.unlinkSync;
    f.registry.recoverPendingPublicationAtStartup();
    const edit = jest.fn(() => f.registry.mutateRegistryDurablySync(r => { r.terrariums[0].name = 'Later'; return r; }));
    if (fault === 'lost during rename') {
      storage.renameSync = (from, to) => {
        if (to === f.registryFile) throw new Error('interrupted registry write');
        fs.renameSync(from, to);
      };
      try { edit(); } catch { /* Verify the pending edit below. */ }
      fs.rmSync(f.registryFile + '.camera-restore');
    } else if (fault === 'lost during occupied creation') {
      independentChange(f, storage, 'interrupted occupied target');
      fs.rmSync(f.registryFile + '.camera-restore');
    } else if (fault === 'missing confirmation') fs.rmSync(f.registryFile + '.camera-restore');
    else if (fault === 'replaced registry') {
      const copy = path.join(notesDir, 'replacement');
      fs.copyFileSync(f.registryFile, copy);
      fs.renameSync(copy, f.registryFile);
    } else {
      const target = f.registry.loadRegistry({ strict: true });
      f.registry.mutateRegistryDurablySync(r => ({ ...r, terrariums: r.terrariums.filter(item => item.id !== 'fern') }));
      f.registry.mutateRegistryDurablySync(() => target);
    }
    expect(edit.mock.results[0]?.value?.code).toBe(fault === 'lost during rename' ? 'REGISTRY_PUBLICATION_PENDING' : undefined);
    writeCameraLiveConfig({ authDir: path.join(notesDir, 'auth'), terrariumId: 'fern', host: 'new.invalid', username: 'example', password: 'synthetic' });
    const original = [fs.statSync(active).ino, fs.readFileSync(active)];
    for (let i = 0; i < 2; i++) {
      const next = open(fs);
      next.registry.holdUnsettledCameras(null);
      next.registry.recoverPendingPublicationAtStartup(next.lifecycle);
      next.registry.ensureTerrariumManifests();
      expect(next.registry.loadRegistry({ strict: true }).terrariums[0].name).toBe(fault === 'lost during rename' ? 'Later' : 'Primary Habitat');
      expect(next.registry.cameraRetirement.isHeld('fern')).toBe(true);
      expect((await apply(next.client)).body.success).not.toBe(true);
      expect(next.router.restoreJobs.get(id).status).toBe('interrupted');
      expect(fs.existsSync(path.join(next.router.restoreStagingDir, 'restore.lock'))).toBe(true);
      expect([fs.statSync(active).ino, fs.readFileSync(active)]).toEqual(original);
    }
  });

test.each(['current', 'legacy preimage', 'receipt interruption'])('a written file survives failed inactive cleanup and same-job resume: %s', async mode => {
  const { f, storage, active, inactive, unrelated, otherBytes, apply, written, identity, id, journal, published } = await interruptedInactiveCleanup(mode);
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
