'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { advanceMarkerToFormat2, renderFormat2Marker } = require('../scripts/evergreen/app-data-format-marker');
const { acquireOperation, transitionJournal, releaseOperation } = require('../scripts/evergreen/update-journal');
const { createRegistryService } = require('../lib/services/registry');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { createOccupancyAuthority } = require('../lib/occupancy-authority');
const { createBaselineService } = require('../lib/services/baseline');
const { writeCameraLiveConfig } = require('../lib/camera-credentials');
const { sha256Hex } = require('../lib/archive-helper');
const { REGENERATION_NOTICE } = require('../lib/occupancy-persistence');
const { parse } = require('../tools/offline-restore/files');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { offlineCase, hash, read, pin, write, snapshot, completedHistories, checkCompletedHistory,
  interruptCompletion } = require('./helpers/offline-restore');

const { testDir, archiveFor, mountedBackup, cleanTestDir } = createRoutesBackupFixtures('offline-layout');
afterEach(cleanTestDir);
const { generateBaselineMarkdown } = createBaselineService({});
const mode = 'additive';
const mount = path.join(testDir, 'mnt/gaia-rescue');
const data = path.join(mount, 'data');
const notes = path.join(data, 'notes');
const stage = path.join(data, 'backup-restore-staging');
const state = path.join(data, 'evergreen-installation-state');
const registryFile = path.join(notes, 'terrariums.json');
const marker = path.join(state, 'app-data-format.json');
const before = { default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary', role: 'animal' }] };
const incoming = ['fern', 'aloe'].map(id => ({ id, name: id, role: 'animal', has_camera: false, has_sensors: false }));
const baseline = createOccupancyAuthority({ baseline: { residents: [], primary_resident_id: null }, installationTimezone: 'Etc/UTC' });
const paths = (id, runtimeNotes = '/data/notes') => ({
  terrariumId: id, terrarium: { id }, notesDir: path.join(notes, id),
  baselineJsonFile: path.join(notes, id, 'enclosure_baseline.json'),
  // Only the embedded target uses the service namespace. Actual I/O is under testDir.
  baselineFile: `${runtimeNotes}/${id}/enclosure_baseline.txt`
});

function migrateMarker() {
  const stateDir = path.join(testDir, 'migration');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const artifacts = {};
  for (const role of ['notesBackup', 'oldImage', 'environment', 'compose', 'evidence', 'piBaseline']) {
    artifacts[role] = path.join(stateDir, role);
    write(artifacts[role], { synthetic: role });
  }
  const operationId = crypto.randomUUID(), planSha256 = 'c'.repeat(64), instant = '2026-01-01T00:00:00.000Z';
  const rendered = renderFormat2Marker({ operationId, planSha256, migrationInstant: instant });
  const { token } = acquireOperation({ stateDir, operationId, identities: {
    source_image_id: `sha256:${'1'.repeat(64)}`,
    target_image_ref: `ghcr.io/mv2sa/gaia-terrarium-tracker@sha256:${'2'.repeat(64)}`,
    old_image_archive_sha256: hash(artifacts.oldImage), environment_sha256: hash(artifacts.environment),
    compose_sha256: hash(artifacts.compose), pi_baseline_sha256: hash(artifacts.piBaseline),
    release_version: '2.1.12', release_revision: 'a'.repeat(40),
    authority_state: 'disabled', operation_config_sha256: 'f'.repeat(64)
  }, migration: { required: true, state: 'planned', plan_sha256: planSha256, instant,
    preimage_sha256: 'd'.repeat(64), output_sha256: 'e'.repeat(64),
    preimage_manifest_sha256: '9'.repeat(64), marker_preimage_sha256: null } });
  transitionJournal({ stateDir, token, phase: 'verified', nextAction: 'initialize-marker', incompatibleWrites: true,
    identities: { notes_backup_sha256: hash(artifacts.notesBackup), evidence_manifest_sha256: hash(artifacts.evidence) },
    migration: { state: 'verified', marker_output_sha256: rendered.sha256 }, completedStep: 'migration' });
  // Only the installer's 10001 ownership check and chown are translated.
  // All storage operations, modes, journal validation and marker bytes are real.
  const fsImpl = { ...fs,
    lstatSync(file) {
      const stat = fs.lstatSync(file);
      if (file === state) stat.uid = stat.gid = 10001;
      return stat;
    },
    fchownSync(fd, uid, gid) {
      expect([uid, gid]).toEqual([10001, 10001]);
      fs.fchownSync(fd, process.getuid(), process.getgid());
    }
  };
  const init = advanceMarkerToFormat2({ stateDir, token, operationId, planSha256,
    artifacts, markerStateDir: state, fsImpl, apply: true });
  releaseOperation({ stateDir, token });
  expect(init.applied).toBe(true);
  expect(hash(marker)).toBe(rendered.sha256);
  return rendered.sha256;
}

function layout(service) {
  const base = fs.readFileSync(path.resolve(__dirname, '../docker-compose.yml'), 'utf8');
  const internal = fs.readFileSync(path.resolve(__dirname, '../docker-compose.internal.yml'), 'utf8');
  expect(internal).toContain('user: "10001:10001"');
  expect(internal).toContain('BACKUP_RESTORE_STAGING_DIR: /data/backup-restore-staging');
  function bind(dir, env, source) {
    const name = path.basename(dir);
    const destination = `/data/${name}`;
    const target = source === internal ? destination : '${' + env + '_DIR:-' + destination + '}';
    expect(source).toContain('${' + env + '_HOST_DIR:-./data/' + name + '}:' + target);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (service === 'native') return { kind: 'native', source: `/srv/gaia/data/${name}`, destination: `/srv/gaia/data/${name}` };
    return { kind: 'bind', source: `/srv/gaia/data/${name}`, destination };
  }
  const bindings = { notes: bind(notes, 'NOTES', base), stage: bind(stage, 'BACKUP_RESTORE_STAGING', internal),
    state: bind(state, 'EVERGREEN_INSTALLATION_STATE', base) };
  migrateMarker();
  write(registryFile, before);
  fs.mkdirSync(path.join(notes, 'primary'), { mode: 0o700 });
  write(paths('primary').baselineJsonFile, baseline);
  writeCameraLiveConfig({ authDir: path.join(notes, 'auth'), terrariumId: 'fern',
    host: 'fixture.invalid', username: 'sample', password: 'synthetic' });
  const record = sha256Hex(Buffer.from(JSON.stringify(['synthetic original volume', bindings])));
  return { boot: testDir, deployment: { record, volume: '/srv/gaia', uid: process.getuid(), gid: process.getgid(),
    bindings, runtimeDevice: null } };
}

function legacyClient(runtimeNotes, { interrupt = true } = {}) {
  const storage = Object.create(fs);
  storage.rmSync = (file, ...args) => {
    if (interrupt && file === registryFile + '.publication-journal') throw new Error('interrupted legacy journal cleanup');
    fs.rmSync(file, ...args);
  };
  const registry = createRegistryService({ fs: storage, path, notesDir: notes, registryFile });
  const lifecycleService = createResidentLifecycleService({ fs, ...registry });
  const lifecycleRestoreHooks = createRestoreLifecycleAdapter({ fs, ...registry, lifecycleService,
    // Completed-job fixtures use the full reference lock set. No devices are configured.
    assertSmartPlugRestoreAllowed: interrupt ? undefined : () => {},
    getTerrariumPathsStrict: id => paths(id, runtimeNotes) });
  return mountedBackup({ notesDir: notes, restoreStagingDir: stage, crypto, generateBaselineMarkdown,
    evergreenCutover: { baseline_migration: true }, lifecycleRestoreHooks, loadRegistry: registry.loadRegistry,
    mutateRegistryDurably: registry.mutateRegistryDurably, nowFn: Date.now }).client;
}

async function strand(kind, buffer, history, { reference = false, mode = 'additive', preimages, afterPreview } = {}) {
  const client = legacyClient(history.deployment.bindings.notes.destination);
  const original = path.join(testDir, 'owner-backup.zip');
  fs.writeFileSync(original, buffer, { mode: 0o600 });
  const ids = incoming.map(row => row.id).sort();
  let job, response;
  if (kind === 'direct') {
    const body = { archiveBase64: buffer.toString('base64'), mode };
    const preview = await client.post('/api/backup/restore/dry-run').send(body).expect(200);
    // Independent operator record. No serialized intent, installation-time
    // birth stamps or request timestamp. Only the overwrite case has a preimage.
    for (const id of ids) expect(fs.existsSync(paths(id).notesDir)).toBe(Boolean(preimages && id === 'aloe'));
    history.request = { method: 'POST', route: '/api/backup/restore/apply', mode, archive: hash(original),
      deployment: sha256Hex(Buffer.from(JSON.stringify(history.deployment))), enclosures: ids,
      default_terrarium: before.default_terrarium, preimages: preimages || Object.fromEntries(ids.flatMap(id =>
        ['json', 'txt'].map(ext => [`notes/${id}/enclosure_baseline.${ext}`, null]))) };
    response = await client.post(history.request.route).send({ ...body, care_preimage_token: preview.body.care_preimage_token });
    expect(response.status).toBe(503);
    expect(response.body.partial_apply).toBe(true);
  } else {
    job = (await client.post('/api/backup/restore/jobs').attach('archive', buffer, 'ordinary.zip').expect(201)).body;
    expect(job.sha256).toBe(hash(original));
    const url = `/api/backup/restore/jobs/${job.id}`;
    const preview = await client.post(url + '/preview').send({ mode }).expect(200);
    expect(preview.body.review_id).toMatch(/^[0-9a-f]{64}$/);
    afterPreview?.();
    response = await client.post(url + '/apply').send({ sha256: job.sha256, mode, review_id: preview.body.review_id });
  }
  expect(response.body.code).toBe('REGISTRY_PUBLICATION_PENDING');
  const registry = createRegistryGroup({ fs, path, notesDir: notes, registryFile });
  registry.setCameraRecovery(createRegistryRestoreRecovery({ fsImpl: fs, stagingDir: stage, notesDir: notes,
    readRegistryPublicationState: registry.readRegistryPublicationState, readRegistrySnapshot: registry.readRestoreRegistrySnapshot }));
  expect(read(registryFile + '.publication-journal').version).toBe(1);
  registry.recoverPendingPublicationAtStartup(createResidentLifecycleService({ fs, ...registry }));
  expect(fs.existsSync(registryFile + '.publication-journal')).toBe(false);
  expect(fs.existsSync(registryFile + '.camera-restore')).toBe(false);
  expect(read(registryFile + '.camera-review')).toContain('fern');
  // The staged operator has only the independent original and the persisted
  // incident tree. Do not pass any upload or preview response to recovery.
  return offlineCase({ mount, notes, stage, state, ids: reference ? [...ids, 'room'] : ids, repairIds: ids,
    job: kind === 'staged' && { id: read(path.join(stage, 'restore.lock')).jobId },
    history, archive: { buffer: fs.readFileSync(original) } });
}

const room = { id: 'room', role: 'reference', name: 'Room Reference', has_camera: false, has_sensors: true };
const file = (id, ext) => `notes/${id}/enclosure_baseline.${ext}`;
const animalFiles = value => incoming.flatMap(({ id }) => [
  { path: file(id, 'json'), buffer: Buffer.from(JSON.stringify(value)) },
  { path: file(id, 'txt'), buffer: Buffer.from('old projection') }
]);

async function refuseBoth(f, args) {
  const initial = snapshot(mount);
  for (const flags of [[], args]) {
    expect(await f.run(flags)).toMatchObject({ status: 1, stdout: '' });
    expect(snapshot(mount)).toEqual(initial);
  }
}

async function finish(f) {
  const plan = await f.preview();
  const args = f.approve(plan);
  expect((await f.run(args)).result).toMatchObject({ state: 'retired', plan: plan.plan });
  expect(fs.existsSync(f.lock)).toBe(false);
  const after = snapshot(mount);
  expect((await f.run(args)).result.state).toBe('retired');
  expect(snapshot(mount)).toEqual(after);
}

function refreshCheckpoint(f, update) {
  const job = read(f.checkpoint);
  update(job);
  write(f.checkpoint, job);
  f.config.origin.job = hash(f.checkpoint);
  f.install();
}

test('re-preview after interruption preserves the original review and remains eligible', async () => {
  const history = layout('native');
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand('staged', buffer, history);
  const old = read(f.checkpoint);
  const client = legacyClient(history.deployment.bindings.notes.destination);
  const preview = await client.post(`/api/backup/restore/jobs/${old.id}/preview`).send({ mode }).expect(200);
  expect(preview.body.status).toBe('interrupted');
  expect(preview.body.review_id).toBe(old.reviewId);
  const fresh = read(f.checkpoint);
  expect(fresh.previewedAt).toBeGreaterThan(read(f.lock).startedAt);
  expect(fresh).toEqual({ ...old, previewedAt: fresh.previewedAt, error: null });
  f.config.origin.job = hash(f.checkpoint);
  f.install();
  await finish(f);
});

test.each(['additive', 'overwrite'])('identical observation arriving between Preview and Apply: %s', async mode => {
  const history = layout('native');
  const name = 'notes/fern/observations/2026-06-20-observations.jsonl';
  const content = Buffer.from('{"value":1}\n');
  const file = path.join(data, name);
  const { buffer } = await archiveFor({ terrariums: incoming, files: [...animalFiles(baseline), { path: name, buffer: content }] });
  const f = await strand('staged', buffer, history, { mode, afterPreview() {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, content, { mode: 0o600 });
  } });
  const job = read(f.checkpoint);
  expect(job.targetSnapshots[name]).toBeNull();
  expect(job.observationBaselines[name]).toEqual({ exists: true, sha256: hash(file) });
  expect(job.filesWritten).not.toContain(name);
  const args = f.approve(await f.preview());
  for (const alter of [j => { j.observationBaselines[name].sha256 = '1'.repeat(64); },
    j => { delete j.observationBaselines[name]; }, j => { j.filesWritten.push(name); }]) {
    refreshCheckpoint(f, alter);
    await refuseBoth(f, args);
    refreshCheckpoint(f, j => Object.assign(j, job));
  }
  fs.appendFileSync(file, 'changed');
  await refuseBoth(f, args);
  fs.writeFileSync(file, content);
  const original = snapshot(file);
  await finish(f);
  expect(snapshot(file)).toEqual(original);
});

async function completeReference(history, terrariums, files, { mode = 'additive', afterPreview, status = 200, resume } = {}) {
  const client = legacyClient(history.deployment.bindings.notes.destination, { interrupt: false });
  const other = await archiveFor({ terrariums, files });
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', other.buffer, 'reference.zip').expect(201);
  const url = `/api/backup/restore/jobs/${upload.body.id}`;
  const preview = await client.post(url + '/preview').send({ mode }).expect(200);
  afterPreview?.();
  const apply = () => client.post(url + '/apply').send({ sha256: upload.body.sha256, mode, review_id: preview.body.review_id });
  if (resume) await interruptCompletion(apply, resume);
  await apply().expect(status);
  return ['json', 'upload'].map(ext => path.join(stage, `restore-job-${upload.body.id}.${ext}`));
}

test.each(completedHistories)('completed %s %s before %s retirement: %s', async (mode, publication, kind, scenario) => {
  const history = layout('native');
  await checkCompletedHistory({ mode, publication, scenario, room, baseline, before, registryFile, notes,
    complete: (...args) => completeReference(history, ...args), refuseBoth, finish, async incident() {
      const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
      return strand(kind, buffer, history);
    } });
});

test.each(['json', 'txt'])('matching reference refuses divergent late %s at Apply', async ext => {
  const history = layout('native');
  write(registryFile, { ...before, terrariums: [...before.terrariums, room] });
  fs.mkdirSync(paths('room').notesDir, { mode: 0o700 });
  const files = [{ path: file('room', ext), buffer: Buffer.from(ext === 'json' ? JSON.stringify(baseline) : 'original') }];
  const target = path.join(data, files[0].path);
  await completeReference(history, [room], files, { status: 409, afterPreview() {
    fs.writeFileSync(target, '{}', { mode: 0o600 });
  } });
  expect(fs.readFileSync(target, 'utf8')).toBe('{}');
});

const completedCases = [['direct', 'existing'], ['staged', 'existing'], ['staged', 'null'], ['staged', 'omitted'], ['staged', 'archive']];
test.each(completedCases)('unrelated completed matching Room Reference survives %s retirement (default: %s)', async (kind, prior) => {
  const history = layout('native');
  const first = { ...room, id: 'first' };
  const start = prior === 'existing' ? { ...before, terrariums: [...before.terrariums, room] }
    : { ...(prior === 'omitted' ? {} : { default_terrarium: null }), terrariums: [first, room] };
  write(registryFile, start);
  const archived = { default_terrarium: 'room', terrariums: [room] };
  const pair = await completeReference(history, [room], prior === 'archive' ? [
    { path: 'notes/terrariums.json', buffer: Buffer.from(JSON.stringify(archived)) }
  ] : []);
  const job = read(pair[0]);
  expect(job.registryChange).toBeUndefined();
  expect(job.registryPublication).toBeUndefined();
  expect(job.registryPlan.publication.completed).toBe(false);
  expect(read(registryFile)).toEqual(start);
  expect(job.registryPlan.targetRegistry.default_terrarium).toBe(prior === 'existing' ? 'primary' : prior === 'archive' ? 'room' : 'first');
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand(kind, buffer, history);
  const args = f.approve(await f.preview());
  const registry = read(registryFile);
  write(registryFile, { ...registry, default_terrarium: 'room' });
  await refuseBoth(f, args);
  write(registryFile, registry);
  for (const alter of [j => { j.registryPlan.expected.room.name = 'different'; },
    j => { j.registryPlan.topLevel.default_terrarium = { exists: true, value: prior === 'archive' ? 'first' : 'room' }; },
    j => {
      const proposed = prior === 'archive' ? 'first' : 'room';
      j.registryPlan.topLevel.target.default_terrarium.value = proposed;
      j.registryPlan.targetRegistry.default_terrarium = proposed;
    }, j => { j.registryPublication = { completed: true }; },
    j => { j.appliedAt = null; }, j => { j.result.terrariums_created.push('room'); }]) {
    const changed = structuredClone(job);
    alter(changed);
    write(pair[0], changed);
    await refuseBoth(f, args);
  }
  write(pair[0], job);
  const original = pair.map(snapshot);
  const installed = snapshot(registryFile);
  await finish(f);
  expect(pair.map(snapshot)).toEqual(original);
  expect(snapshot(registryFile)).toEqual(installed);
});

test.each(['null', 'omitted', 'existing', 'retained', 'direct'])('completed reference preserves unpublished aliases: %s', async prior => {
  const history = layout('native');
  const legacy = { ...room, resident: '', species: '' };
  const first = { ...room, id: 'first' };
  const start = prior === 'direct' ? { ...before, terrariums: [...before.terrariums, legacy] } : { terrariums: [first, legacy] };
  if (!['omitted', 'direct'].includes(prior)) start.default_terrarium = prior === 'existing' ? 'first' : null;
  write(registryFile, start);
  const name = file('room', 'json');
  const bytes = Buffer.from(JSON.stringify(baseline, null, 2));
  const kept = prior === 'retained';
  if (kept) {
    fs.mkdirSync(paths('room').notesDir, { mode: 0o700 });
    fs.writeFileSync(paths('room').baselineJsonFile, bytes, { mode: 0o600 });
  }
  const pair = await completeReference(history, [legacy], [{ path: name, buffer: bytes }]);
  const job = read(pair[0]);
  expect(job.registryChange).toBeUndefined();
  expect(job.registryPlan.expected.room).toEqual(legacy);
  expect(job.registryPlan.target.room).toEqual(kept ? legacy : room);
  expect(job.filesWritten).toEqual(kept ? [] : [name]);
  expect(read(registryFile)).toEqual(start);
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand(prior === 'direct' ? 'direct' : 'staged', buffer, history);
  const args = f.approve(await f.preview());
  for (const alter of [j => { j.registryPlan.expected.room.resident = 'changed'; }, j => {
    j.registryPlan.target.room.resident = 'changed';
    j.registryPlan.targetRegistry.terrariums[1].resident = 'changed';
  }, j => {
    j.registryPlan.target.room.name = 'different';
    j.registryPlan.targetRegistry.terrariums[1].name = 'different';
  }, j => { j.filesWritten = j.result.files_written = kept ? [name] : []; }, j => { j.restoredEpochs.room = 'a'.repeat(64); }]) {
    const changed = structuredClone(job);
    alter(changed);
    write(pair[0], changed);
    await refuseBoth(f, args);
  }
  write(pair[0], job);
  const original = [...pair, registryFile, paths('room').notesDir].map(snapshot);
  await finish(f);
  expect([...pair, registryFile, paths('room').notesDir].map(snapshot)).toEqual(original);
});

test.each(['published', 'unpublished'])('completed %s job must agree on archived writes', async state => {
  const history = layout('native');
  if (state === 'unpublished') write(registryFile, { ...before, terrariums: [...before.terrariums, room] });
  const name = file('room', 'txt');
  const pair = await completeReference(history, [room], [{ path: name, buffer: Buffer.from('room') }]);
  const job = read(pair[0]);
  expect(Boolean(job.registryChange)).toBe(state === 'published');
  expect(job.filesWritten).toEqual([name]);
  expect(job.result.files_written).toEqual(job.filesWritten);
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand('staged', buffer, history);
  const args = f.approve(await f.preview());
  for (const [filesWritten, result] of [[[], [name]], [[name], []], [[], []], [[name, name], [name, name]], [['unknown'], ['unknown']]]) {
    write(pair[0], { ...job, filesWritten, result: { ...job.result, files_written: result } });
    await refuseBoth(f, args);
  }
  write(pair[0], job);
  const saved = pair.map(snapshot);
  await finish(f);
  expect(pair.map(snapshot)).toEqual(saved);
});

test.each(['additive', 'overwrite'])('staged %s text-only reference forbids an unreviewed JSON sibling', async mode => {
  const history = layout('native');
  write(registryFile, { ...before, terrariums: [...before.terrariums, room] });
  const { buffer } = await archiveFor({ terrariums: [...incoming, room], files: [
    ...animalFiles(baseline), { path: file('room', 'txt'), buffer: Buffer.from('standalone') }
  ] });
  const f = await strand('staged', buffer, history, { mode, reference: true });
  const job = read(f.checkpoint);
  expect(job.filesWritten).toContain(file('room', 'txt'));
  expect(job.targetSnapshots[file('room', 'json')]).toBeUndefined();
  const args = f.approve(await f.preview());
  const json = paths('room').baselineJsonFile;
  expect(fs.existsSync(json)).toBe(false);
  write(json, baseline);
  await refuseBoth(f, args);
  fs.unlinkSync(json);
  fs.mkdirSync(json, { mode: 0o700 });
  await refuseBoth(f, args);
  fs.rmdirSync(json);
  const original = snapshot(paths('room').notesDir);
  await finish(f);
  expect(snapshot(paths('room').notesDir)).toEqual(original);
});

test.each(['additive', 'overwrite'].flatMap(mode => ['retained', 'written', 'created'].map(state => [mode, state])))(
  'staged %s %s reference JSON checks regeneration only for a written generation', async (mode, state) => {
    const history = layout('native');
    if (state !== 'created') write(registryFile, { ...before, terrariums: [...before.terrariums, room] });
    const root = path.join(notes, 'room');
    fs.mkdirSync(root, { mode: 0o700 });
    const bytes = Buffer.from(JSON.stringify(baseline, null, 2));
    const text = path.join(root, 'enclosure_baseline.txt');
    const notice = text + '.regeneration-required';
    const kept = state === 'retained';
    if (kept) fs.writeFileSync(paths('room').baselineJsonFile, bytes, { mode: 0o600 });
    fs.writeFileSync(text, 'older text', { mode: 0o600 });
    const { buffer } = await archiveFor({ terrariums: [...incoming, room], files: [
      ...animalFiles(baseline), { path: file('room', 'json'), buffer: bytes }
    ] });
    const f = await strand('staged', buffer, history, { mode, reference: true });
    expect(read(f.checkpoint).filesWritten.includes(file('room', 'json'))).toBe(!kept);
    expect(fs.existsSync(f.repair('room'))).toBe(false);
    expect(fs.existsSync(notice) && fs.readFileSync(notice, 'utf8')).toBe(!kept && REGENERATION_NOTICE);
    const plan = await f.preview();
    const args = f.approve(plan);
    if (kept) {
      fs.writeFileSync(notice, REGENERATION_NOTICE, { mode: 0o600 });
      await refuseStaleApproval(f, args);
      fs.writeFileSync(notice, 'damaged');
      await refuseBoth(f, args);
      fs.unlinkSync(notice);
    } else {
      const intact = fs.readFileSync(notice);
      fs.unlinkSync(notice);
      await refuseBoth(f, args);
      fs.unlinkSync(text);
      await refuseBoth(f, args);
      fs.writeFileSync(notice, 'damaged', { mode: 0o600 });
      await refuseBoth(f, args);
      fs.unlinkSync(notice);
      fs.writeFileSync(text, generateBaselineMarkdown(baseline, room), { mode: 0o600 });
      await f.preview();
      if (state === 'created') {
        fs.writeFileSync(text, 'older text');
        fs.writeFileSync(notice, intact, { mode: 0o600 });
      }
    }
    const original = snapshot(root);
    await finish(f);
    expect(snapshot(root)).toEqual(original);
  });

async function refuseStaleApproval(f, args) {
  const before = snapshot(mount);
  expect((await f.preview()).state).toBe('preview');
  expect(await f.run(args)).toMatchObject({ status: 1, stdout: '' });
  expect(snapshot(mount)).toEqual(before);
}

test.each(['direct', 'staged'])('a landed JSON-only %s generation requires a real marker or exact regeneration', async kind => {
  const history = layout('native');
  const files = animalFiles(baseline).filter(item => item.path.endsWith('.json'));
  const { buffer } = await archiveFor({ terrariums: incoming, files });
  const f = await strand(kind, buffer, history);
  if (kind === 'direct') {
    f.request.preimages = Object.fromEntries(files.map(item => [item.path, null]));
    f.install();
  }
  const text = path.join(notes, 'fern/enclosure_baseline.txt');
  const notice = text + '.regeneration-required';
  expect(fs.readFileSync(notice, 'utf8')).toBe(REGENERATION_NOTICE);
  const args = f.approve(await f.preview());
  fs.writeFileSync(text, 'stale', { mode: 0o600 });
  expect((await f.preview()).state).toBe('preview');
  fs.unlinkSync(notice);
  await refuseBoth(f, args);
  fs.unlinkSync(text);
  await refuseBoth(f, args);
  fs.writeFileSync(notice, 'damaged', { mode: 0o600 });
  await refuseBoth(f, args);
  fs.unlinkSync(notice);
  const generated = generateBaselineMarkdown(baseline, incoming[0]);
  fs.writeFileSync(text, generated, { mode: 0o600 });
  await finish(f);
  expect(fs.readFileSync(text, 'utf8')).toBe(generated);
});

test('operation indexes count containers independently of literals up to the inventory bound', () => {
  const item = { inode: '1', birth: '2', mode: 384, uid: 1000, gid: 1000, size: 1, changed: '3', modified: '4', sha256: 'a'.repeat(64) };
  const files = Array.from({ length: 50000 }, (_, i) => [`notes/fern/fixture-${i}`, item]);
  const result = parse(Buffer.from(JSON.stringify({ plan: { files } })));
  expect(result.plan.files).toHaveLength(files.length);
  expect(result.plan.files.at(-1)).toEqual(files.at(-1));
  expect(() => parse(Buffer.from('[' + '[],'.repeat(250000) + '0]'))).toThrow();
  expect(() => parse(Buffer.from('[' + '0,'.repeat(999999) + '0]'))).toThrow();
});

test.each(['direct', 'staged'])('a %s Markdown target cannot be paired with a pending marker', async kind => {
  const history = layout('native');
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand(kind, buffer, history);
  const args = f.approve(await f.preview());
  const marker = path.join(notes, 'fern/enclosure_baseline.txt.regeneration-required');
  fs.writeFileSync(marker, REGENERATION_NOTICE, { mode: 0o600 });
  await refuseBoth(f, args);
});

test.each(['additive', 'overwrite'].flatMap(mode => ['retained', 'generated', 'new'].map(kind => [mode, kind])))(
  'staged %s with an identical reference and %s companion', async (mode, kind) => {
    const history = layout('native');
    write(registryFile, { ...before, terrariums: [...before.terrariums, room] });
    const roomDir = path.join(notes, room.id);
    fs.mkdirSync(roomDir, { mode: 0o700 });
    const json = paths(room.id).baselineJsonFile, text = path.join(roomDir, 'enclosure_baseline.txt');
    const roomJson = Buffer.from('{ "bioactive": false }\n');
    const roomText = Buffer.from('Retained reference\n');
    if (kind !== 'new') fs.writeFileSync(json, roomJson);
    if (kind === 'retained') fs.writeFileSync(text, roomText);
    const { buffer } = await archiveFor({ terrariums: [...incoming, room], files: [
      ...animalFiles(baseline), { path: file('room', 'json'), buffer: kind === 'new' ? Buffer.from(JSON.stringify(baseline)) : roomJson },
      { path: file('room', 'txt'), buffer: roomText }
    ] });
    const f = await strand('staged', buffer, history, { mode, reference: true });
    const job = read(f.checkpoint);
    expect(job.filesWritten.includes(file('room', 'json'))).toBe(kind === 'new');
    expect(job.filesWritten.includes(file('room', 'txt'))).toBe(kind !== 'retained');
    expect(Object.hasOwn(job.restoredEpochs, 'room')).toBe(kind === 'new');
    const plan = await f.preview();
    expect(plan.enclosures.at(-1)).toMatchObject({ registered: true, repair: false, camera: 'unchanged' });
    const args = f.approve(plan);
    const retainedRows = read(registryFile);
    write(registryFile, { ...retainedRows, terrariums: retainedRows.terrariums.map(r => r.id === 'room' ? { ...r, name: 'Changed' } : r) });
    await refuseBoth(f, args);
    write(registryFile, retainedRows);
    const roomBytes = fs.readFileSync(json);
    fs.appendFileSync(json, ' ');
    await refuseBoth(f, args);
    fs.writeFileSync(json, roomBytes);
    const saved = fs.readFileSync(text);
    fs.appendFileSync(text, 'changed');
    await refuseBoth(f, args);
    fs.writeFileSync(text, saved);
    const notice = text + '.regeneration-required';
    fs.writeFileSync(notice, REGENERATION_NOTICE, { mode: 0o600 });
    if (kind === 'retained') await refuseStaleApproval(f, args);
    else await refuseBoth(f, args);
    fs.unlinkSync(notice);
    const updated = snapshot(roomDir);
    await finish(f);
    expect(snapshot(roomDir)).toEqual(updated);
    expect(read(registryFile).terrariums.find(row => row.id === room.id)).toEqual(room);
  });

test.each(['null', 'absent'])('first staged animals after a reference-only registry with %s default', async descriptor => {
  const history = layout('native');
  write(registryFile, { ...(descriptor === 'null' ? { default_terrarium: null } : {}), terrariums: [room] });
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand('staged', buffer, history);
  const current = read(registryFile);
  expect(current.default_terrarium).toBe('fern');
  expect(read(f.checkpoint).registryPlan.topLevel.default_terrarium).toEqual(descriptor === 'null'
    ? { exists: true, value: null } : { exists: false });
  write(registryFile, { ...current, terrariums: current.terrariums.filter(row => row.id !== 'aloe') });
  const plan = await f.preview();
  const args = f.approve(plan);
  write(registryFile, { ...read(registryFile), default_terrarium: 'room' });
  await refuseBoth(f, args);
  write(registryFile, { ...read(registryFile), default_terrarium: 'fern' });
  await finish(f);
  expect(read(registryFile).default_terrarium).toBe('fern');
  expect(read(registryFile).terrariums.map(row => row.id)).toEqual(['room', 'fern']);
});

test.each(['weights', 'lengths', 'both'])('historical missing care snapshots: %s', async selection => {
  const kinds = selection === 'both' ? ['weights', 'lengths'] : [selection];
  const history = layout('native');
  const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(baseline) });
  const f = await strand('staged', buffer, history);
  const job = read(f.checkpoint);
  for (const kind of kinds) {
    const key = `notes/fern/care/resident-${kind}.jsonl`;
    expect(job.careFileSnapshots[key].exists).toBe(false);
    delete job.careFileSnapshots[key];
  }
  write(f.checkpoint, job);
  f.config.origin.job = hash(f.checkpoint);
  f.install();
  const args = f.approve(await f.preview());
  const dir = path.join(notes, 'fern/care');
  fs.mkdirSync(dir, { mode: 0o700 });
  const appeared = path.join(dir, `resident-${kinds[0]}.jsonl`);
  fs.writeFileSync(appeared, '');
  await refuseBoth(f, args);
  fs.unlinkSync(appeared);
  await finish(f);
});

test.each(['direct', 'staged'].flatMap(kind => ['', 'Named'].map(name => [kind, name])))(
  '%s preserves the writer’s resident alias for name %j', async (kind, name) => {
    const history = layout('native');
    const authority = createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: {
      residents: [{ id: 'resident-id', name, species: 'Synthetic' }], primary_resident_id: 'resident-id',
      periods: [{ resident_id: 'resident-id', primary: true, start_at: '2025-01-01T00:00:00.000Z', end_at: null }]
    } });
    const { buffer } = await archiveFor({ terrariums: incoming, files: animalFiles(authority) });
    const f = await strand(kind, buffer, history);
    const expected = kind === 'direct' ? name || 'resident-id' : name;
    const current = read(registryFile);
    expect(current.terrariums.at(-1).resident).toBe(expected);
    expect(read(f.repair('fern')).alias_intent.name).toBe(name);
    const args = f.approve(await f.preview());
    const wrong = { ...current.terrariums.find(r => r.id === 'fern'), resident: name ? 'other' : kind === 'direct' ? '' : 'resident-id' };
    const intent = read(f.repair('fern'));
    const bytes = Buffer.from(JSON.stringify(wrong));
    write(f.repair('fern'), { ...intent, target_registry: { exists: true, hash: sha256Hex(bytes), bytes: bytes.toString('base64') } });
    f.config.repairs.fern = hash(f.repair('fern'));
    f.install();
    write(registryFile, { ...current, terrariums: current.terrariums.map(r => r.id === 'fern' ? wrong : r) });
    await refuseBoth(f, args);
    write(f.repair('fern'), intent);
    f.config.repairs.fern = hash(f.repair('fern'));
    f.install();
    write(registryFile, current);
    await finish(f);
  });

test.each(['direct', 'staged'].flatMap(kind => ['absent', 'prior'].map(state => [kind, state])))(
  '%s absent overwrite sibling retains %s Markdown when JSON equals both hashes', async (kind, state) => {
    const history = layout('native');
    const previous = Buffer.from(JSON.stringify(baseline, null, 2));
    const md = path.join(notes, 'aloe/enclosure_baseline.txt');
    fs.mkdirSync(path.join(notes, 'aloe'), { mode: 0o700 });
    fs.writeFileSync(paths('aloe').baselineJsonFile, previous, { mode: 0o600 });
    if (state === 'prior') fs.writeFileSync(md, 'original\n', { mode: 0o600 });
    const files = animalFiles(baseline);
    const preimages = Object.fromEntries(files.map(item => [item.path, null]));
    preimages[file('aloe', 'json')] = hash(paths('aloe').baselineJsonFile);
    preimages[file('aloe', 'txt')] = state === 'prior' ? hash(md) : null;
    const { buffer } = await archiveFor({ terrariums: incoming, files });
    const f = await strand(kind, buffer, history, { mode: 'overwrite', preimages });
    const row = read(registryFile);
    write(registryFile, { ...row, terrariums: row.terrariums.filter(item => item.id !== 'aloe') });
    if (kind === 'staged') {
      const job = read(f.checkpoint);
      job.filesWritten = job.filesWritten.filter(key => !key.startsWith('notes/aloe/'));
      write(f.checkpoint, job);
      f.config.origin.job = hash(f.checkpoint);
      f.install();
    }
    const restorePrior = () => state === 'prior' ? fs.writeFileSync(md, 'original\n') : fs.rmSync(md, { force: true });
    restorePrior();
    const intent = read(f.repair('aloe'));
    expect(intent.expected_authority.hash).toBe(intent.target_authority.hash);
    const args = f.approve(await f.preview());
    write(registryFile, row);
    await refuseBoth(f, args);
    write(registryFile, { ...row, terrariums: row.terrariums.filter(item => item.id !== 'aloe') });
    fs.writeFileSync(md, 'unexpected\n', { mode: 0o600 });
    await refuseBoth(f, args);
    restorePrior();
    await finish(f);
    expect(fs.existsSync(md) && fs.readFileSync(md, 'utf8')).toBe(state === 'prior' && 'original\n');
    expect(read(registryFile).terrariums.some(item => item.id === 'aloe')).toBe(false);
  });

// A clean Node process per invocation. Use the same explicit system boundary
// as the unit fixtures; never change the production entry point or its defaults.
function invoke(f, args = []) {
  const script = `
    process.umask(0o077);
    const { rescueSystem } = require('./tests/helpers/offline-restore');
    const { main } = require('./tools/offline-restore/cli');
    const system = rescueSystem(...JSON.parse(process.argv[1]));
    main(process.argv.slice(2), system).then(code => { process.exitCode = code; });
  `;
  const system = JSON.stringify([mount, f.control, f.proc, process.pid]);
  const result = spawnSync(process.execPath, ['-e', script, '--', system, ...args], {
    cwd: path.resolve(__dirname, '..'), encoding: 'utf8',
    env: { PATH: process.env.PATH, TMPDIR: testDir, HOME: testDir }, timeout: 10000
  });
  expect(result.stderr).toBe('');
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout);
}

const layouts = [['internal Compose', 'direct'], ['internal Compose', 'staged'], ['native', 'direct'], ['native', 'staged']];
test.each(['zero major', 'overlay', 'ancestor', 'notes', 'stage', 'state', 'evidence'])(
  'rescue refuses an unsupported or mixed device at %s before any mutation', async fault => {
    const history = layout('native');
    const { buffer } = await archiveFor({ terrariums: incoming, files: incoming.flatMap(({ id }) => [
      { path: `notes/${id}/enclosure_baseline.json`, buffer: Buffer.from(JSON.stringify(baseline)) },
      { path: `notes/${id}/enclosure_baseline.txt`, buffer: Buffer.from('old projection') }
    ]) });
    const f = await strand('staged', buffer, history);
    const args = f.approve(await f.preview());
    const localStat = f.system.fs.lstatSync;
    const wrongDevice = { ancestor: data, notes, stage, state, evidence: f.evidence }[fault];
    f.system.fs.lstatSync = (file, options) => {
      const s = localStat(file, options);
      if (fault === 'zero major' && (file === mount || file.startsWith(mount + '/'))) {
        s.dev = options?.bigint ? 7n : 7;
      } else if (file === wrongDevice) s.dev += options?.bigint ? 1n : 1;
      return s;
    };
    const info = fs.readFileSync(f.mountinfo, 'utf8');
    if (fault === 'zero major') fs.writeFileSync(f.mountinfo, info.replace(/12 1 \d+:\d+ /, '12 1 0:7 '));
    if (fault === 'overlay') fs.writeFileSync(f.mountinfo, info.replace('ext4', 'overlay'));
    const before = snapshot(mount);
    for (const flags of [[], args]) {
      expect(await f.run(flags)).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('rescue boot') });
      expect(snapshot(mount)).toEqual(before);
    }
  });

test.each(layouts)('%s persistent layout: %s with original archive and incident pins', async (service, kind) => {
  const history = layout(service);
  const { buffer } = await archiveFor({ terrariums: incoming, files: [
    { path: 'notes/terrariums.json', buffer: Buffer.from(JSON.stringify({ default_terrarium: 'fern', terrariums: incoming })) },
    ...incoming.flatMap(({ id }) => [
      { path: `notes/${id}/enclosure_baseline.json`, buffer: Buffer.from(JSON.stringify(baseline)) },
      { path: `notes/${id}/enclosure_baseline.txt`, buffer: Buffer.from('old projection') }
    ])
  ] });
  const f = await strand(kind, buffer, history);
  expect(history.deployment.bindings.notes).not.toHaveProperty('birth');
  expect(f.config.bindings.notes).toMatchObject(pin(notes));
  if (kind === 'staged') {
    expect(history).not.toHaveProperty('request');
    expect(f.config.origin).not.toHaveProperty('review');
    expect(read(f.checkpoint).reviewId).toMatch(/^[0-9a-f]{64}$/);
    expect(hash(f.upload)).toBe(hash(path.join(testDir, 'owner-backup.zip')));
  } else {
    expect(history.request).not.toHaveProperty('startedAt');
    expect(history.request).not.toHaveProperty('repairs');
    expect(history.request.archive).toBe(hash(path.join(testDir, 'owner-backup.zip')));
  }
  const files = [f.repair('fern'), f.repair('aloe'), ...(kind === 'staged' ? [f.checkpoint, f.upload, f.lock] : [])];
  for (const file of [marker, ...files]) {
    const s = fs.statSync(file);
    expect([s.uid, s.gid, s.mode & 0o777]).toEqual([process.getuid(), process.getgid(), 0o600]);
  }
  const retained = [marker, registryFile, registryFile + '.camera-review', path.join(notes, 'auth/camera-credentials/fern.json')];
  for (const row of incoming) {
    const p = paths(row.id, service === 'native' ? '/srv/gaia/data/notes' : '/data/notes');
    const projection = path.join(p.notesDir, 'enclosure_baseline.txt');
    expect(hash(f.repair(row.id))).toBe(f.config.repairs[row.id]);
    expect(read(f.repair(row.id)).markdown.target).toBe(p.baselineFile);
    expect(read(p.baselineJsonFile)).toEqual(baseline);
    expect(fs.readFileSync(projection, 'utf8')).toBe(generateBaselineMarkdown(baseline, row));
    retained.push(p.baselineJsonFile, projection);
  }
  expect(read(registryFile)).toEqual({ ...before, terrariums: [...before.terrariums,
    ...incoming.toSorted((a, b) => a.id.localeCompare(b.id))] });
  const original = snapshot(data);
  const control = kind === 'direct' ? history.request : f.config.origin;
  const { mode: requested } = control;
  delete control.mode;
  f.install();
  expect(await f.run()).toMatchObject({ status: 1, stdout: '' });
  expect(snapshot(data)).toEqual(original);
  control.mode = requested;
  f.install();
  const identities = () => retained.map(file => [hash(file), pin(file)]);
  const retainedIdentities = identities();
  const plan = invoke(f);
  expect(plan.enclosures.map(row => row.camera)).toEqual(['vacant', 'held']);
  expect(invoke(f)).toEqual(plan);
  expect(snapshot(data)).toEqual(original);
  expect(fs.readdirSync(f.evidence)).toEqual([]);
  const args = f.approve(plan);
  expect(invoke(f, args)).toEqual({ ...plan, kind, state: 'retired' });
  const terminal = snapshot(mount);
  expect(invoke(f)).toEqual({ ...plan, kind, state: 'verify-retirement' });
  expect(invoke(f, args)).toEqual({ ...plan, kind, state: 'retired' });
  expect(snapshot(mount)).toEqual(terminal);
  expect(identities()).toEqual(retainedIdentities);
  expect(files.every(file => !fs.existsSync(file))).toBe(true);
  expect(fs.readdirSync(stage)).toEqual([]);
});
