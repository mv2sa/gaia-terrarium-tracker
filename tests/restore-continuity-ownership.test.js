'use strict';
const writeTarget = require('./helpers/restore-write-target');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { BACKUP_WIRE_FORMAT } = require('../lib/backup-manifest-v2');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { buildKeeperContinuityArchiveForEvents } = require('../lib/continuity-archive');
const { buildProtectedResidentManifest } = require('../lib/protected-resident-manifest');
const { restoreJobPaths, restoreLockPath, acquireRestoreLock, readRestoreJobRecord, writeRestoreJobRecord } = require('../lib/restore-jobs');

const f = createRoutesBackupFixtures('temp_restore_continuity_ownership');
const { fs, path } = f;
const base = '/api/backup/restore/jobs';
const generatedAt = '2026-08-14T12:00:00.000Z';
const event = { event_id: '550e8400-e29b-41d4-a716-446655440000', timestamp: '2026-08-14T11:59:00.000Z',
  transition: 'self_owner_demoted', actor_label: 'Keeper', subject_label: 'Keeper' };
const bytes = file => fs.existsSync(file) ? fs.readFileSync(file) : null;
const authority = path.join(f.notesDir, 'keeper-continuity', 'events.json');
const snapshot = () => [bytes(authority), fs.statSync(authority, { throwIfNoEntry: false })?.ino];
beforeEach(f.resetFixtures);
afterEach(() => { jest.restoreAllMocks(); });
afterAll(f.cleanTestDir);

async function upload({ client, router }, buffer) {
  const { body: { id, sha256 } } = await client.post(base).attach('archive', buffer, 'synthetic.zip').expect(201);
  const url = `${base}/${id}`;
  const { recordPath, uploadPath } = restoreJobPaths(router.restoreStagingDir, id);
  const apply = (actor, options = {}) => actor.post(`${url}/apply`).send({ mode: 'additive', sha256, ...options });
  const preview = actor => actor.post(`${url}/preview`).send({});
  const abort = actor => actor.post(`${url}/abort`).send({});
  const get = actor => actor.get(url);
  const status = async actor => (await get(actor).expect(200)).body;
  const evidence = () => [bytes(recordPath), bytes(uploadPath)];
  const record = () => readRestoreJobRecord(recordPath);
  const lock = restoreLockPath(router.restoreStagingDir);
  return { client, router, id, sha256, recordPath, uploadPath, apply, preview, abort, get, status, evidence,
    record, lock, renamed: `${lock}.releasing-${id}-${process.pid}` };
}

function invalidPreview(kind) {
  const file = { path: 'notes/terrariums.json', size: 2, sha256: 'a'.repeat(64) };
  if (kind === 'ordinary') {
    return f.archiveFor({ files: [{ path: file.path, buffer: Buffer.from('{}') }], extraManifest: { files: [file] } });
  }
  const manifest = kind === 'selective' ? {
    format: BACKUP_WIRE_FORMAT, version: 2, archive_scope: 'selective', generated_at: generatedAt,
    selection: { terrariums: ['primary'], categories: ['core'] }, default_terrarium: 'primary',
    terrariums: [{ id: 'primary', name: 'Primary', role: 'animal', has_camera: true, has_sensors: true }],
    categories: [{ id: 'core', status: 'included' },
      ...['observations', 'reports', 'uploads', 'sensor_cache'].map(id => ({ id, status: 'excluded', reason: 'category-not-selected' })),
      { id: 'sensor_authority', status: 'unavailable' }],
    exclusions: ['auth-protected-paths', 'unselected-categories'], excluded_roots: [], exclusions_summary: [],
    omissions: [], sensor_authority: null,
    files: [{ ...file, category: 'core', terrarium_id: null, transform: 'registry-subset-v2', derived_from: 'registry' }]
  } : buildProtectedResidentManifest({
    generatedAt, terrariumId: 'forest-1', residentId: 'fern', sourceContextEpoch: 'a'.repeat(64),
    files: [
      { ...file, category: 'resident_history', path: 'protected/resident-history.json' },
      { ...file, category: 'resident_profile', path: 'protected/resident-profile.json' },
      { ...file, category: 'derived_index', path: 'protected/chronology.md' }
    ], omissions: []
  });
  return f.createZipBuffer([{ name: 'backup-manifest.json', content: JSON.stringify(manifest) },
    ...manifest.files.map(entry => ({ name: entry.path, buffer: Buffer.from('{}') }))]);
}

test.each(['ordinary', 'selective', 'protected'])('%s first preview failure survives status and permits Cancel and expiry', async kind => {
  const mount = () => f.mountedBackup({ nowFn: Date.now, registryFile: path.join(f.notesDir, 'terrariums.json') });
  const archive = await invalidPreview(kind);
  const server = mount();
  const t = await upload(server, archive.buffer);
  const other = await upload(server, archive.buffer);
  const before = t.record();
  const code = kind === 'protected' ? 'PROTECTED_TERRARIUM_NOT_FOUND' : 'CHECKSUM_MISMATCH';
  const rejection = await t.preview(t.client).expect(kind === 'protected' ? 409 : 400);
  expect(rejection.body.code).toBe(code);
  expect(rejection.body.error).not.toContain('forest-1');
  const failed = await t.status(t.client);
  expect(failed).toMatchObject({ status: 'failed', mode: null, files_written_count: 0, error: { code }, live_writes_performed: false });
  expect(failed.error.message).toBe(kind === 'protected' ? 'Protected restore requires review or recovery.' : rejection.body.error);
  expect(t.record()).toEqual({ ...before, status: 'failed', error: failed.error });
  expect(bytes(t.uploadPath)).toEqual(archive.buffer);
  await other.preview(t.client).expect(rejection.status);
  const reopened = mount();
  expect(await t.status(reopened.client)).toEqual(failed);
  await t.abort(t.client).expect(200);
  expect(t.evidence()).toEqual([null, null]);
  expect((await other.status(reopened.client)).error.code).toBe(code);
  await reopened.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
  await other.get(reopened.client).expect(404);
  expect([...other.evidence(), bytes(t.lock)]).toEqual([null, null, null]);
});

async function staged(first = false, targetAge = 0) {
  const source = createKeeperContinuityService({ notesDir: path.join(f.testDir, 'source') });
  await source.applyMerge([event]);
  const { buffer } = await buildKeeperContinuityArchiveForEvents({ continuityService: source, eventIds: [event.event_id], generatedAt });
  const service = createKeeperContinuityService({ notesDir: f.notesDir });
  const merge = jest.spyOn(service, 'applyMergeAtBoundary');
  let age = 0;
  const mount = () => f.mountedBackup({ continuityService: service, nowFn: () => Date.now() - age });
  const server = mount();
  const sibling = await upload(server, buffer);
  await sibling.preview(server.client).expect(200);
  const original = sibling.evidence();
  age = targetAge;
  const t = await upload(server, buffer);
  age = 0;
  const review = first ? null : await t.preview(server.client);
  expect(review?.status).toBe(first ? undefined : 200);
  const intact = () => expect(sibling.evidence()).toEqual(original);
  const subsequent = async actor => {
    intact();
    expect([bytes(t.lock), bytes(t.renamed)]).toEqual([null, null]);
    expect((await service.snapshot()).events).toEqual([event]);
    const before = snapshot();
    expect((await sibling.apply(actor).expect(200)).body).toMatchObject({ success: true, additions: 0, no_ops: 1 });
    expect(snapshot()).toEqual(before);
    expect((await service.snapshot()).events).toEqual([event]);
  };
  return { ...t, sibling, service, merge, mount, intact, subsequent };
}

const fault = () => Object.assign(new Error('synthetic storage failure'), { code: 'EIO' });

async function loseReadback(t, action, predicate) {
  const { renameSync, readFileSync } = fs;
  let installed;
  let missed = false;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    renameSync(from, to);
    if (to === t.recordPath && predicate(JSON.parse(readFileSync(to)))) {
      installed = readFileSync(to);
      throw fault();
    }
  });
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (installed && file === t.recordPath) { missed = true; throw fault(); }
    return readFileSync(file, ...args);
  });
  let reply;
  try { reply = await action(t.client); } finally { read.mockRestore(); rename.mockRestore(); }
  expect([missed, reply.status >= 400, bytes(t.recordPath)]).toEqual([true, true, installed]);
  return installed;
}

test.each(['live', 'remount'])('installed first review after readback loss: %s', async phase => {
  const t = await staged(true);
  const installed = await loseReadback(t, t.preview, record => record.status === 'previewed');
  const cached = t.router.restoreJobs.get(t.id);
  expect(cached.status).toBe('uploaded');
  const record = JSON.parse(installed);
  writeRestoreJobRecord(t.recordPath, { ...record, createdAt: record.createdAt + 1 });
  const wrong = t.evidence();
  await t.get(t.client).expect(409);
  await t.abort(t.client).expect(409);
  await t.preview(t.client).expect(409);
  expect(t.evidence()).toEqual(wrong);
  writeRestoreJobRecord(t.recordPath, record);
  t.router.restoreOperationInFlight.add(t.id);
  try {
    expect((await t.status(t.client)).status).toBe('uploaded');
    await t.abort(t.client).expect(409);
  } finally { t.router.restoreOperationInFlight.delete(t.id); }
  expect(await t.status(t.client)).toMatchObject({ status: 'previewed', mode: null, continuity_abort_allowed: true });
  expect([cached.status, bytes(t.recordPath)]).toEqual(['uploaded', installed]);
  const actor = phase === 'live' ? t.client : t.mount().client;
  await t.abort(actor).expect(200);
  expect([t.evidence(), bytes(t.lock), (await t.service.snapshot()).events]).toEqual([[null, null], null, []]);
  t.intact();
  await t.sibling.apply(actor).expect(200);
  expect((await t.service.snapshot()).events).toEqual([event]);
});

function failWrites(t, shouldFail) {
  const { writeFileSync } = fs;
  return jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, ...args) => {
    if (writeTarget(file).startsWith(`${t.recordPath}.`) && shouldFail(JSON.parse(data))) throw fault();
    return writeFileSync(file, data, ...args);
  });
}

function substitute(t, file, change) {
  const held = `${file}.held`;
  const original = bytes(file);
  const ino = fs.statSync(file).ino;
  if (change === 'changed') {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original), startedAt: 5 }));
  } else {
    fs.renameSync(file, held);
    if (change === 'copy') fs.copyFileSync(held, file);
    if (change === 'replacement') acquireRestoreLock(t.lock, t.id);
  }
  expect([bytes(file)?.equals(original), fs.statSync(file, { throwIfNoEntry: false })?.ino === ino])
    .toEqual([change === 'absent' ? undefined : change === 'copy', change === 'changed']);
  return () => {
    if (change === 'changed') fs.writeFileSync(file, original);
    else {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      fs.renameSync(held, file);
    }
    expect([bytes(file), fs.statSync(file).ino]).toEqual([original, ino]);
  };
}

test.each(['changed', 'copy', 'replacement', 'absent'])('Resume cannot replace publication proof: %s', async change => {
  const t = await staged();
  const write = failWrites(t, record => record.status === 'applied');
  try { await t.apply(t.client).expect(500); } finally { write.mockRestore(); }
  const record = t.record();
  const before = [t.evidence(), snapshot()];
  expect(record).toMatchObject({ status: 'interrupted', result: { additions: 1 }, continuityCheckpoint: { phase: 'publication' } });
  expect(record.continuityCheckpoint.owner.digest).toHaveLength(64);
  const restore = substitute(t, t.lock, change);
  const wrong = bytes(t.lock);
  const { client } = t.mount();
  await t.apply(t.client).expect(409);
  await t.apply(client).expect(409);
  await t.abort(client).expect(409);
  expect([t.evidence(), snapshot(), bytes(t.lock)]).toEqual([...before, wrong]);
  expect(t.merge).toHaveBeenCalledTimes(1);
  restore();
  expect((await t.apply(client).expect(200)).body).toEqual(record.result);
  expect(t.record()).toEqual({ ...record, status: 'applied', error: null });
  expect(snapshot()).toEqual(before[1]);
  await t.subsequent(client);
});

test.each(['direct', 'finish', 'remount', 'copy', 'changed', 'replacement'])('installed receipt after lost readback: %s', async phase => {
  const t = await staged();
  const original = await loseReadback(t, t.apply, record => record.status === 'applied');
  const before = snapshot();
  const lock = bytes(t.lock);
  const result = t.record().result;
  const actor = phase === 'remount' ? t.mount().client : t.client;
  await t.apply(actor, { sha256: '0'.repeat(64) }).expect(409);
  await t.apply(actor, { mode: 'overwrite' }).expect(409);
  expect(await t.status(actor)).toMatchObject({ status: 'applied', mode: 'additive', completion_pending: true });
  expect([bytes(t.recordPath), bytes(t.lock)]).toEqual([original, lock]);
  await t.abort(actor).expect(409);
  t.router.restoreOperationInFlight.add(t.id);
  try { await t.apply(t.client).expect(409); }
  finally { t.router.restoreOperationInFlight.delete(t.id); }
  expect([bytes(t.recordPath), bytes(t.lock), snapshot()]).toEqual([original, lock, before]);
  if (['copy', 'changed', 'replacement'].includes(phase)) await refuseReplacement(t, t.lock, phase);
  const open = jest.spyOn(fs, 'openSync');
  let reply;
  try { reply = await t.apply(actor, phase === 'finish' ? { completion_only: true } : {}).expect(200); }
  finally {
    const creates = open.mock.calls.filter(([file, flags]) => file === t.lock && (flags & fs.constants.O_CREAT));
    open.mockRestore();
    expect(creates).toEqual([]);
  }
  expect(reply.body).toEqual({ ...result, idempotent_replay: true });
  expect([bytes(t.recordPath), snapshot()]).toEqual([original, before]);
  expect(t.merge).toHaveBeenCalledTimes(1);
  expect((await t.status(t.mount().client)).completion_pending).toBeUndefined();
  await t.subsequent(actor);
});

async function refuseReplacement(t, file, change) {
  const restore = substitute(t, file, change);
  const before = [t.evidence(), bytes(file), snapshot()];
  await t.apply(t.client).expect(409);
  const { client } = t.mount();
  await t.apply(client).expect(409);
  await t.abort(client).expect(409);
  expect([t.evidence(), bytes(file), snapshot()]).toEqual(before);
  t.intact();
  restore();
}

async function interruptClean(t, phase, fallback = false) {
  const { renameSync, fsyncSync } = fs;
  let reached = false;
  let renamed = false;
  const dir = fs.statSync(path.dirname(t.lock));
  const write = failWrites(t, record => record.status === 'applying' || (fallback && record.status === 'failed'));
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== t.lock) return renameSync(from, to);
    reached = true;
    if (phase === 'initial') throw fault();
    renameSync(from, to);
    renamed = true;
    if (phase === 'renamed') throw fault();
  });
  const flush = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const stat = fs.fstatSync(fd);
    if (renamed && stat.dev === dir.dev && stat.ino === dir.ino && !fs.existsSync(t.renamed)) throw fault();
    return fsyncSync(fd);
  });
  let reply;
  try { reply = await t.apply(t.client); }
  finally { flush.mockRestore(); rename.mockRestore(); write.mockRestore(); }
  expect([reached, reply.status >= 400, fs.existsSync(t.lock), fs.existsSync(t.renamed)])
    .toEqual([true, true, phase === 'initial', phase === 'renamed']);
  const record = t.record();
  expect(record).toMatchObject({ status: fallback ? 'previewed' : 'failed', mode: null, filesWritten: [], appliedAt: null, result: null });
  expect(record.continuityCheckpoint).toBeUndefined();
  expect(record.continuityRelease.owner.digest).toHaveLength(64);
  expect(JSON.stringify(record)).not.toContain('"token"');
  expect((await t.service.snapshot()).events).toEqual([]);
}

async function held(t, { client, router }) {
  const before = [t.evidence(), bytes(t.lock), bytes(t.renamed), snapshot()];
  const status = await t.status(client);
  expect(status).toMatchObject({ status: 'interrupted', mode: null, recovery_required: true, continuity_abort_allowed: false });
  expect([status.completion_pending, status.checkpoint_phase, status.live_writes_performed, status.continuityRelease])
    .toEqual([undefined, undefined, undefined, undefined]);
  await t.abort(client).expect(409);
  await t.apply(client, { completion_only: true }).expect(409);
  await t.apply(client, { sha256: '0'.repeat(64) }).expect(409);
  await t.sibling.apply(client).expect(409);
  router.restoreOperationInFlight.add(t.sibling.id);
  try { await router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
  finally { router.restoreOperationInFlight.delete(t.sibling.id); }
  expect(router.restoreBlocked()).toBe(true);
  expect([t.evidence(), bytes(t.lock), bytes(t.renamed), snapshot()]).toEqual(before);
  t.intact();
}

test.each([
  ['initial', false], ['initial', true], ['renamed', false], ['renamed', true], ['unlinked', false], ['unlinked', true]
])('fresh release interrupted at %s, remount %s: explicit retry before reacquisition', async (phase, remount) => {
  const t = await staged();
  const before = snapshot();
  await interruptClean(t, phase);
  await held(t, t);
  const next = remount ? t.mount() : t;
  await held(t, next);
  expect(snapshot()).toEqual(before);
  const acquired = [];
  const { openSync } = fs;
  const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
    if (file === t.lock && (flags & fs.constants.O_CREAT)) acquired.push([t.record().continuityRelease, bytes(t.renamed)]);
    return openSync(file, flags, ...args);
  });
  let reply;
  try { reply = await t.apply(next.client).expect(200); } finally { open.mockRestore(); }
  expect(acquired).toEqual([[undefined, null]]);
  expect(reply.body).toMatchObject({ success: true, additions: 1, no_ops: 0 });
  expect(t.record().continuityRelease).toBeUndefined();
  expect([next.router.restoreBlocked(), t.mount().router.restoreBlocked()]).toEqual([false, false]);
  await t.subsequent(next.client);
});

test.each([['initial', 'replacement'], ['initial', 'copy'], ['renamed', 'changed'], ['renamed', 'copy']])(
  'clean %s release rejects %s until the exact file returns', async (phase, change) => {
    const t = await staged();
    await interruptClean(t, phase, true);
    const file = phase === 'initial' ? t.lock : t.renamed;
    await refuseReplacement(t, file, change);
    const next = t.mount();
    await held(t, next);
    const review = await t.preview(next.client).expect(200);
    expect(review.body).toMatchObject({ status: 'previewed', mode: null, continuity_abort_allowed: true });
    expect([t.record().continuityRelease, bytes(file), (await t.service.snapshot()).events]).toEqual([undefined, null, []]);
    await t.apply(next.client).expect(200);
    await t.subsequent(next.client);
  });

test.each(['write', 'sync'])('fresh storage check fails at %s without replacing the predecessor', async phase => {
  const t = await staged();
  const before = [t.evidence(), snapshot(), fs.statSync(t.recordPath).ino];
  const { writeFileSync, fsyncSync } = fs;
  let probe;
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, ...args) => {
    if (writeTarget(file).includes(`${path.basename(t.recordPath)}.`)) {
      probe = writeTarget(file);
      if (phase === 'write') throw fault();
    }
    return writeFileSync(file, data, ...args);
  });
  const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (probe && fs.existsSync(probe) && fs.fstatSync(fd).ino === fs.statSync(probe).ino) throw fault();
    return fsyncSync(fd);
  });
  try { await t.apply(t.client).expect(409); } finally { sync.mockRestore(); write.mockRestore(); }
  expect(probe).toBeDefined();
  expect([bytes(probe), bytes(t.lock), t.merge.mock.calls.length]).toEqual([null, null, 0]);
  expect([t.evidence(), snapshot(), fs.statSync(t.recordPath).ino]).toEqual(before);
  expect((await t.status(t.client)).continuity_abort_allowed).toBe(true);
  const next = t.mount();
  await t.apply(next.client).expect(200);
  await t.subsequent(next.client);
});

test.each(['live', 'remount'])('storage disappears only after acquisition: %s', async phase => {
  const t = await staged();
  const original = [t.evidence(), snapshot()];
  const attempts = [];
  const write = failWrites(t, record => {
    attempts.push([record.status, fs.existsSync(t.lock), Boolean(record.continuityRelease)]);
    return true;
  });
  try { await t.apply(t.client).expect(409); } finally { write.mockRestore(); }
  expect(attempts).toEqual([['applying', true, false], ['failed', true, true], ['previewed', true, true]]);
  const heldLock = bytes(t.lock);
  expect(heldLock).not.toBeNull();
  const next = phase === 'live' ? t : t.mount();
  await t.abort(next.client).expect(409);
  expect(await t.status(next.client)).toMatchObject({ status: 'interrupted', mode: null, continuity_abort_allowed: false });
  expect([t.evidence(), snapshot(), bytes(t.lock)]).toEqual([...original, heldLock]);
  await t.apply(next.client).expect(200);
  await t.subsequent(next.client);
});

test.each([['intent', false], ['intent', true], ['clearing', false], ['clearing', true]])(
  'lost acknowledgement and readback of clean release %s, remount %s', async (step, remount) => {
    const t = await staged();
    const fail = failWrites(t, record => record.status === 'applying');
    let original;
    try {
      original = await loseReadback(t, t.apply, record => record.status === 'failed' &&
        Boolean(record.continuityRelease) === (step === 'intent'));
    } finally { fail.mockRestore(); }
    expect([fs.existsSync(t.lock), fs.existsSync(t.renamed), (await t.service.snapshot()).events])
      .toEqual([step === 'intent', false, []]);
    await t.abort(t.client).expect(409);
    expect(await t.status(t.client)).toMatchObject({ status: 'interrupted', mode: null, continuity_abort_allowed: false });
    expect(bytes(t.recordPath)).toEqual(original);
    const actor = remount ? t.mount().client : t.client;
    await t.apply(actor).expect(200);
    await t.subsequent(actor);
  });

test('altered release binding and an unowned fragment never authorize cleanup', async () => {
  const t = await staged();
  await interruptClean(t, 'renamed');
  const record = t.record();
  writeRestoreJobRecord(t.recordPath, { ...record, createdAt: record.createdAt + 1 });
  const wrong = [t.evidence(), bytes(t.renamed)];
  const { client } = t.mount();
  await t.preview(client).expect(409);
  await t.apply(client).expect(409);
  await t.abort(client).expect(409);
  expect([t.evidence(), bytes(t.renamed)]).toEqual(wrong);
  const { continuityRelease, ...unbound } = record;
  expect(continuityRelease.binding).toHaveLength(64);
  writeRestoreJobRecord(t.recordPath, unbound);
  const legacy = t.mount();
  await t.apply(legacy.client).expect(409);
  await t.abort(legacy.client).expect(409);
  expect([bytes(t.renamed), t.record(), (await t.service.snapshot()).events]).toEqual([wrong[1], unbound, []]);
  writeRestoreJobRecord(t.recordPath, record);
  const next = t.mount();
  await t.apply(next.client).expect(200);
  await t.subsequent(next.client);
});

test('a peer advancing during the storage check retains the stronger record and prevents acquisition', async () => {
  const t = await staged();
  const initial = t.record();
  const stronger = { ...initial, status: 'interrupted', mode: 'additive',
    continuityCheckpoint: { phase: 'roll_forward_boundary', at: 123 } };
  const { writeFileSync } = fs;
  let probe;
  const write = jest.spyOn(fs, 'writeFileSync').mockImplementation((file, data, ...args) => {
    const result = writeFileSync(file, data, ...args);
    if (!probe && writeTarget(file).includes(`${path.basename(t.recordPath)}.`)) {
      probe = writeTarget(file);
      writeRestoreJobRecord(t.recordPath, stronger);
    }
    return result;
  });
  try { await t.apply(t.client).expect(409); } finally { write.mockRestore(); }
  expect(probe).toBeDefined();
  await t.abort(t.client).expect(409);
  expect([t.record(), bytes(probe), bytes(t.lock), t.merge.mock.calls.length]).toEqual([stronger, null, null, 0]);
  expect((await t.status(t.client)).continuity_abort_allowed).toBe(false);
  t.intact();
  writeRestoreJobRecord(t.recordPath, initial);
  await t.apply(t.client).expect(200);
  await t.subsequent(t.client);
});

const { observeCreation, registerCreatorCustody } = require('./helpers/restore-selective-creation-tests');
registerCreatorCustody(f);
test.each(['write', 'sync', 'close', 'metadata', 'inspection'])(
  'continuity retains its creator through %s until explicit peer recovery', async phase => {
    const t = await staged();
    const early = t.mount();
    const before = [t.evidence(), snapshot()];
    const trace = observeCreation(fs, t.lock, phase);
    try {
      await t.apply(t.client).expect(phase === 'metadata' ? 409 : 500);
      expect(trace.events.slice(0, 3)).toEqual(['create', 'identity', 'write']);
      expect(trace.held()).toBe(phase === 'metadata');
      const peer = t.mount();
      const independent = t.mount();
      independent.router.restoreLockState.activeJobId = t.sibling.id;
      const changed = t.mount();
      const stale = changed.router.restoreJobs.get(t.id);
      stale.createdAt++;
      const original = bytes(t.lock);
      expect([t.evidence(), snapshot(), t.merge.mock.calls.length]).toEqual([...before, 0]);
      expect(t.router.restoreJobs.get(t.id).status).toBe('interrupted');
      trace.readable();
      expect(JSON.parse(original).jobId).toBe(t.id);
      const restore = substitute(t, t.lock, 'copy');
      try {
        await t.apply(peer.client).expect(409);
        await t.abort(t.client).expect(409);
        expect([t.evidence(), snapshot(), bytes(t.lock), t.router.restoreBlocked()]).toEqual([...before, original, true]);
      } finally { restore(); }
      const result = await t.apply(peer.client).expect(200);
      const saved = t.record();
      expect([saved.status, saved.result, t.merge.mock.calls.length]).toEqual(['applied', result.body, 1]);
      expect(trace.events.filter(step => step === 'create' || step === 'close')).toEqual(['create', 'close']);
      for (const instance of [t, early, peer, t.mount()]) {
        expect(instance.router.restoreJobs.get(t.id)).toEqual(saved);
        expect([instance.router.restoreBlocked(), (await t.status(instance.client)).completion_pending]).toEqual([false, undefined]);
      }
      expect([stale.status, changed.router.restoreBlocked(), independent.router.restoreLockState.activeJobId])
        .toEqual(['interrupted', true, t.sibling.id]);
      t.intact();
    } finally { trace.restore(); }
    await t.subsequent(t.client);
  });

test('verified preflight predecessor and interrupted successor both follow one peer completion', async () => {
  const t = await staged();
  const trace = observeCreation(fs, t.lock, 'sync');
  try { await t.apply(t.client).expect(500); } finally { trace.restore(); }
  const previous = t.mount();
  const initial = previous.router.restoreJobs.get(t.id);
  const held = bytes(t.lock);
  t.merge.mockRejectedValueOnce(fault());
  await t.apply(t.client).expect(409);
  const next = t.mount();
  const interrupted = t.record();
  expect(interrupted).toMatchObject({ status: 'interrupted', error: { code: 'EIO' } });
  expect([initial.error, bytes(t.lock), (await t.service.snapshot()).events]).toEqual([null, held, []]);
  const result = await t.apply(t.mount().client).expect(200);
  const saved = t.record();
  expect([saved.status, saved.result, bytes(t.lock)]).toEqual(['applied', result.body, null]);
  for (const peer of [previous, next, t]) {
    expect(peer.router.restoreJobs.get(t.id)).toEqual(saved);
    expect([peer.router.restoreBlocked(), await reload(peer.router)]).toEqual([false, true]);
  }
  await t.subsequent(t.client);
});

function lifecycleMount(t) {
  const runtime = require('../lib/runtime-lifecycle').createRuntimeLifecycle();
  const actor = f.mountedBackup({ nowFn: Date.now, continuityService: t.service, runtimeLifecycle: runtime,
    setIntervalFn: callback => ({ callback, unref: jest.fn() }), clearIntervalFn: jest.fn() });
  return { ...actor, runtime };
}

test.each(['timer', 'shutdown', 'unavailable'])('continuity creator custody closes exactly once through %s', async phase => {
  const t = await staged();
  const actor = lifecycleMount(t);
  const trace = observeCreation(fs, t.lock, 'metadata');
  try {
    await t.apply(actor.client).expect(409);
    const held = [t.evidence(), bytes(t.lock), snapshot()];
    expect(trace.held()).toBe(true);
    if (phase !== 'unavailable') trace.readable();
    if (phase === 'timer') actor.router.restoreJobCleanupTimer.callback();
    expect(trace.held()).toBe(phase !== 'timer');
    const result = await actor.runtime.shutdown('SIGTERM');
    expect(result).toMatchObject(phase === 'unavailable'
      ? { status: 'failed', failures: ['backup:restore-cleanup'] } : { status: 'drained' });
    expect([trace.held(), t.evidence(), bytes(t.lock), snapshot()]).toEqual([false, ...held]);
    trace.readable();
    expect(actor.router.restoreBlocked()).toBe(true);
    await t.apply(t.mount().client).expect(phase === 'unavailable' ? 409 : 200);
    expect([actor.router.restoreBlocked(), fs.existsSync(t.lock)]).toEqual([phase === 'unavailable', phase === 'unavailable']);
    expect(trace.events.filter(step => step === 'close')).toEqual(['close']);
    t.intact();
  } finally { trace.restore(); }
});

test.each(['timer', 'shutdown'])('bounded temporary descriptor across two mounted maps and %s', async phase => {
  const t = await staged();
  const actor = lifecycleMount(t);
  const before = [t.evidence(), snapshot()];
  const { openSync, fstatSync, closeSync } = fs;
  const opened = [];
  let fd, closes = 0, unavailable = true;
  const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
    const result = openSync(file, flags, ...args);
    if (flags === 'wx' && String(file).includes(`${path.basename(t.recordPath)}.`)) {
      opened.push(file);
      fd = result;
    }
    return result;
  });
  const metadata = jest.spyOn(fs, 'fstatSync').mockImplementation((descriptor, options) => {
    if (unavailable && descriptor === fd) throw fault();
    return fstatSync(descriptor, options);
  });
  const close = jest.spyOn(fs, 'closeSync').mockImplementation(descriptor => {
    if (descriptor === fd) { closes++; fd = undefined; }
    return closeSync(descriptor);
  });
  try {
    for (const peer of [actor, t, actor]) await t.apply(peer.client).expect(409);
    expect(opened).toHaveLength(1);
    expect(fstatSync(fd).ino).toBe(fs.statSync(opened[0]).ino);
    expect([closes, t.evidence(), snapshot(), bytes(t.lock)]).toEqual([0, ...before, null]);
    unavailable = phase === 'shutdown';
    actor.router.restoreJobCleanupTimer.callback();
    expect(closes).toBe(unavailable ? 0 : 1);
    const result = await actor.runtime.shutdown('SIGTERM');
    expect(result).toMatchObject(unavailable
      ? { status: 'failed', failures: ['backup:restore-cleanup'] } : { status: 'drained' });
    expect([closes, fs.existsSync(opened[0]), t.evidence(), snapshot()]).toEqual([1, unavailable, ...before]);
  } finally { close.mockRestore(); metadata.mockRestore(); open.mockRestore(); }
  await t.router.cleanupRestoreJobs();
  expect([fs.existsSync(opened[0]), await reload(t.router)]).toEqual([unavailable, !unavailable]);
  t.intact();
});

test('shutdown drains distinct creator and temporary descriptors even if neither identity is available', async () => {
  const t = await staged();
  const actor = lifecycleMount(t);
  const { openSync, fstatSync, closeSync } = fs;
  const before = [t.evidence(), t.sibling.evidence(), snapshot()];
  let temporary, fd, opened = 0, closed = 0, creator, creatorCloses = 0;
  const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
    const result = openSync(file, flags, ...args);
    if (file === t.lock && (flags & fs.constants.O_EXCL)) creator = result;
    if (flags === 'wx' && String(file).startsWith(`${t.sibling.recordPath}.`)) {
      opened++;
      temporary = file;
      fd = result;
    }
    return result;
  });
  const metadata = jest.spyOn(fs, 'fstatSync').mockImplementation((descriptor, options) => {
    if (descriptor === fd || descriptor === creator) throw fault();
    return fstatSync(descriptor, options);
  });
  const close = jest.spyOn(fs, 'closeSync').mockImplementation(descriptor => {
    if (descriptor === fd) { closed++; fd = undefined; }
    if (descriptor === creator) { creatorCloses++; creator = undefined; }
    return closeSync(descriptor);
  });
  try {
    await t.apply(actor.client).expect(409);
    const lock = bytes(t.lock);
    await t.sibling.preview(t.client).expect(500);
    await t.sibling.preview(actor.client).expect(409);
    expect([fstatSync(creator).ino, opened, closed, fstatSync(fd).ino])
      .toEqual([fs.statSync(t.lock).ino, 1, 0, fs.statSync(temporary).ino]);
    const result = await actor.runtime.shutdown('SIGTERM');
    expect(result).toMatchObject({ status: 'failed', failures: ['backup:restore-cleanup'] });
    await t.router.cleanupRestoreJobs();
    expect([creatorCloses, opened, closed, fs.existsSync(temporary), bytes(t.lock)]).toEqual([1, 1, 1, true, lock]);
    expect([t.evidence(), t.sibling.evidence(), snapshot()]).toEqual(before);
    expect(t.router.restoreBlocked()).toBe(true);
  } finally { close.mockRestore(); metadata.mockRestore(); open.mockRestore(); }
});

test('a stale peer cannot acquire after unlink or overwrite expired release evidence on identity failure', async () => {
  const t = await staged();
  const peer = t.mount();
  const expiredAt = t.record().createdAt - 3600000;
  t.router.restoreJobs.get(t.id).createdAt = expiredAt;
  peer.router.restoreJobs.get(t.id).createdAt = expiredAt;
  writeRestoreJobRecord(t.recordPath, { ...t.record(), createdAt: expiredAt });
  await interruptClean(t, 'unlinked');
  const before = t.evidence();
  await t.sibling.apply(peer.client).expect(409);
  fs.renameSync(t.uploadPath, `${t.uploadPath}.held`);
  try {
    await t.preview(peer.client).expect(410);
    await t.apply(t.client).expect(410);
  } finally { fs.renameSync(`${t.uploadPath}.held`, t.uploadPath); }
  expect(t.evidence()).toEqual(before);
  const expired = t.mount();
  expect([expired.router.restoreBlocked(), t.evidence()]).toEqual([true, before]);
  await t.abort(expired.client).expect(409);
  expect((await t.status(expired.client)).status).toBe('interrupted');
  await t.apply(expired.client).expect(200);
  await t.subsequent(expired.client);
});

test('Finish cannot discharge an independent hold after readback loss', async () => {
  const t = await staged();
  const installed = await loseReadback(t, t.apply, record => record.status === 'applied');
  const before = snapshot();
  t.router.restoreLockState.activeJobId = t.sibling.id;
  const finish = await t.apply(t.client, { completion_only: true }).expect(200);
  expect(finish.body).toEqual({ ...JSON.parse(installed).result, idempotent_replay: true });
  expect([t.router.restoreLockState.activeJobId, t.router.restoreBlocked()]).toEqual([t.sibling.id, true]);
  expect([bytes(t.recordPath), snapshot(), t.merge.mock.calls.length]).toEqual([installed, before, 1]);
  t.router.restoreLockState.activeJobId = null;
  await t.subsequent(t.client);
});

test('expiry recognizes only the exact unclaimed first review after readback loss', async () => {
  const t = await staged(true);
  const installed = await loseReadback(t, t.preview, record => record.status === 'previewed');
  const original = JSON.parse(installed);
  t.router.restoreOperationInFlight.add(t.sibling.id);
  try {
    writeRestoreJobRecord(t.recordPath, { ...original, previewedAt: original.previewedAt + 1 });
    await t.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
    expect(t.record().previewedAt).toBe(original.previewedAt + 1);
    writeRestoreJobRecord(t.recordPath, original);
    await t.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
  } finally { t.router.restoreOperationInFlight.delete(t.sibling.id); }
  await t.get(t.client).expect(404);
  expect([t.evidence(), bytes(t.lock), t.merge.mock.calls.length]).toEqual([[null, null], null, 0]);
  t.intact();
});

async function reload(router) {
  const { createRestoreReloadGuard } = require('../lib/restore-job/reload');
  const guard = createRestoreReloadGuard({ fs, notesDir: f.notesDir,
    registryRestoreRecovery: { probe: () => null }, readRegistryPublicationState: () => null,
    readRestoreRegistrySnapshot: () => ({ registry: f.loadRegistry(), sha256: 'a'.repeat(64) }),
    reportRestoreFence: { epoch: () => 0, isBlocked: () => router.restoreBlocked() }
  }, router.restoreStagingDir, router.restoreJobs);
  const headers = {};
  await guard.inspect({ method: 'GET', params: { id: '99999999-0000-4000-8000-000000000000' },
    auth: { user: { id: 'owner', role: 'owner' }, session: { id: 'session' } },
    get: () => encodeURIComponent(JSON.stringify(['b'.repeat(32), 'owner', 'primary', 'c'.repeat(64), 'unknown']))
  }, { set: (name, value) => { headers[name] = value; } },
  { pending: new Set(), hasPending: () => false }, router.restoreOperationInFlight, new Set(), () => {});
  expect(headers['Cache-Control']).toContain('no-store');
  return /^b{32}\.[0-9a-f]{64}$/.test(headers['X-Restore-Reload']);
}

test('expired interrupted publication survives missing ownership; settled publication expires normally', async () => {
  const t = await staged(false, 3600000);
  const write = failWrites(t, record => record.status === 'applied');
  try { await t.apply(t.client).expect(500); } finally { write.mockRestore(); }
  const saved = t.record();
  expect(saved).toMatchObject({ status: 'interrupted', continuityCheckpoint: { phase: 'publication' }, result: { additions: 1 } });
  const parked = path.join(f.testDir, 'original-lock');
  fs.renameSync(t.lock, parked);
  const before = [t.evidence(), snapshot(), bytes(parked)];
  const next = t.mount();
  expect(await t.status(next.client)).toMatchObject({ status: 'interrupted', mode: 'additive', checkpoint_phase: 'publication' });
  await t.abort(next.client).expect(409);
  await t.apply(next.client).expect(409);
  expect([next.router.restoreBlocked(), bytes(t.lock), t.evidence(), snapshot(), bytes(parked)]).toEqual([true, null, ...before]);
  acquireRestoreLock(t.lock, t.id);
  const wrong = bytes(t.lock);
  await t.apply(next.client).expect(409);
  expect([bytes(t.lock), t.evidence(), snapshot()]).toEqual([wrong, before[0], before[1]]);
  fs.unlinkSync(t.lock);
  fs.renameSync(parked, t.lock);
  expect((await t.apply(next.client).expect(200)).body).toEqual(saved.result);
  expect([snapshot(), t.record()]).toEqual([before[1], { ...saved, status: 'applied', error: null }]);
  const settled = t.mount();
  await t.get(settled.client).expect(404);
  expect([t.evidence(), settled.router.restoreBlocked()]).toEqual([[null, null], false]);
  await t.subsequent(settled.client);
});

test.each(['failed', 'previewed'])('second intent read fails after confirmed %s install, then recovers in place', async status => {
  const t = await staged();
  const { readFileSync } = fs;
  const write = failWrites(t, record => record.status === 'applying' || (status === 'previewed' && record.status === 'failed'));
  let reads = 0;
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    const value = readFileSync(file, ...args);
    if (file === t.recordPath && JSON.parse(value).continuityRelease && ++reads === 2) throw fault();
    return value;
  });
  try { await t.apply(t.client).expect(409); } finally { read.mockRestore(); write.mockRestore(); }
  expect([reads, t.record().status, t.record().continuityRelease.binding.length]).toEqual([2, status, 64]);
  await held(t, t);
  const saved = t.record();
  writeRestoreJobRecord(t.recordPath, { ...saved, previewedAt: saved.previewedAt + 1 });
  const wrong = [t.evidence(), bytes(t.lock), snapshot()];
  await t.apply(t.client).expect(409);
  expect([t.evidence(), bytes(t.lock), snapshot()]).toEqual(wrong);
  writeRestoreJobRecord(t.recordPath, saved);
  await t.preview(t.client).expect(200);
  expect([t.record().continuityRelease, bytes(t.lock), (await t.service.snapshot()).events]).toEqual([undefined, null, []]);
  await t.apply(t.client).expect(200);
  await t.subsequent(t.client);
});

test.each(['inherited', 'before mutation'])('contrary release fragment stops %s lock use without writes', async phase => {
  const t = await staged();
  acquireRestoreLock(t.lock, t.id);
  const { router, client } = t.mount();
  const before = [t.evidence(), bytes(t.lock), snapshot()];
  const contrary = () => fs.writeFileSync(t.renamed, 'unowned', { flag: 'wx', mode: 0o600 });
  if (phase === 'inherited') contrary();
  else router.onRestoreMutation = contrary;
  const open = jest.spyOn(fs, 'openSync');
  let creates;
  try { await t.apply(client).expect(409); }
  finally {
    creates = open.mock.calls.filter(([file, flags]) => file === t.lock && (flags & fs.constants.O_CREAT));
    open.mockRestore();
  }
  expect(creates).toEqual([]);
  expect(t.merge).toHaveBeenCalledTimes(phase === 'inherited' ? 0 : 1);
  expect([t.evidence(), bytes(t.lock), snapshot(), bytes(t.renamed)]).toEqual([...before, Buffer.from('unowned')]);
  await t.abort(client).expect(409);
  expect((await t.status(client)).continuity_abort_allowed).toBe(false);
  t.intact();
  fs.unlinkSync(t.renamed);
  delete router.onRestoreMutation;
  await t.apply(client).expect(200);
  await t.subsequent(client);
});

test.each(['origin', 'peer'])('post-unlink release blocks both mounted maps until %s settlement', async phase => {
  const t = await staged();
  const peer = t.mount();
  expect(await reload(peer.router)).toBe(true);
  await interruptClean(t, 'unlinked');
  const before = [t.evidence(), snapshot()];
  for (const instance of [t, peer]) {
    expect([instance.router.restoreBlocked(), await reload(instance.router)]).toEqual([true, false]);
    expect(await t.status(instance.client)).toMatchObject({ status: 'interrupted', continuity_abort_allowed: false });
    expect((await t.sibling.apply(instance.client).expect(409)).body).toMatchObject({ code: 'RESTORE_LOCKED', held_by: t.id });
  }
  expect([t.evidence(), snapshot(), bytes(t.lock)]).toEqual([...before, null]);
  const actor = phase === 'peer' ? peer : t;
  const other = actor === peer ? t : peer;
  other.router.restoreLockState.activeJobId = t.sibling.id;
  await t.preview(actor.client).expect(200);
  expect([other.router.restoreLockState.activeJobId, other.router.restoreBlocked(), t.record().continuityRelease])
    .toEqual([t.sibling.id, true, undefined]);
  other.router.restoreLockState.activeJobId = null;
  expect([t.router.restoreBlocked(), peer.router.restoreBlocked(), await reload(other.router)]).toEqual([false, false, true]);
  await t.apply(actor.client).expect(200);
  await t.subsequent(other.client);
});

test.each(['probe', 'intent', 'clearing', 'replacement'])('temporary %s disposal is scoped, retried and reload-visible', async phase => {
  const t = await staged();
  const { renameSync, unlinkSync } = fs;
  const probe = ['probe', 'replacement'].includes(phase);
  const before = [t.evidence(), snapshot()];
  const write = failWrites(t, record => !probe && record.status === 'applying');
  let tmp;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (!probe && to === t.recordPath && Boolean(JSON.parse(bytes(from)).continuityRelease) === (phase === 'intent')) {
      tmp = from;
      throw fault();
    }
    return renameSync(from, to);
  });
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (probe && String(file).includes(`${path.basename(t.recordPath)}.`)) tmp = file;
    if (file === tmp) throw fault();
    return unlinkSync(file);
  });
  let failed;
  try { failed = await t.apply(t.client); }
  finally { rename.mockRestore(); write.mockRestore(); unlink.mockRestore(); }
  expect(failed.status).toBeGreaterThanOrEqual(400);
  expect(tmp).toBeDefined();
  const original = bytes(tmp);
  expect(JSON.parse(original).id).toBe(t.id);
  expect([await reload(t.router), snapshot()]).toEqual([false, before[1]]);
  expect(probe ? [t.evidence(), bytes(t.lock), t.merge.mock.calls.length] : (await t.service.snapshot()).events)
    .toEqual(probe ? [before[0], null, 0] : []);
  let replacement;
  if (phase === 'replacement') {
    fs.renameSync(tmp, path.join(f.testDir, 'owned'));
    fs.writeFileSync(tmp, original, { flag: 'wx', mode: 0o600 });
    const ino = fs.statSync(tmp).ino;
    await t.router.cleanupRestoreJobs();
    replacement = [bytes(tmp), fs.statSync(tmp).ino === ino, await reload(t.router)];
    unlinkSync(tmp);
  }
  expect(replacement).toEqual(phase === 'replacement' ? [original, true, false] : undefined);
  await t.router.cleanupRestoreJobs();
  expect([bytes(tmp), await reload(t.router)]).toEqual([null, probe]);
  t.intact();
  await t.apply(t.client).expect(200);
  expect([t.record().status, await reload(t.router)]).toEqual(['applied', true]);
  await t.subsequent(t.client);
});

test.each([['ordinary', false], ['ordinary', true], ['legacy', false], ['legacy', true], ['selective', false], ['selective', true]])(
  '%s peer mounted before upload checks debt during fence await: %s', async (kind, during) => {
    const { acquireRestoreStagingSharedFenceAsync } = require('../lib/backup-retention-fences');
    let interrupt;
    const acquireRestoreFenceFn = jest.fn(async options => {
      const fence = await acquireRestoreStagingSharedFenceAsync(options);
      if (interrupt) await interrupt();
      return fence;
    });
    const peer = f.mountedBackup({ nowFn: Date.now, crypto: require('node:crypto'), acquireRestoreFenceFn });
    const conflict = kind === 'selective'
      ? await require('../lib/backup-export').createBackupArchive({ notesDir: f.notesDir, registry: f.loadRegistry(),
        selection: { terrariums: ['primary'], categories: ['core'] } })
      : await f.archiveFor({ files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"synthetic":true}') }] });
    const notesDir = path.join(f.testDir, 'peer-source');
    const restored = { id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false };
    const registry = { default_terrarium: restored.id, terrariums: [restored] };
    const buffer = Buffer.from('{"synthetic":true}');
    fs.mkdirSync(path.join(notesDir, restored.id), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
    fs.writeFileSync(path.join(notesDir, restored.id, 'config.json'), buffer);
    const archive = kind === 'selective'
      ? await require('../lib/backup-export').createBackupArchive({ notesDir, registry,
        selection: { terrariums: [restored.id], categories: ['core'] } })
      : await f.archiveFor({ terrariums: [restored], files: [{ path: 'notes/restored/config.json', buffer }] });
    const other = await upload(peer, archive.buffer);
    const review = await other.preview(peer.client).expect(200);
    const attempt = () => kind === 'legacy'
      ? peer.client.post('/api/backup/restore/apply').send({ archiveBase64: archive.buffer.toString('base64') })
      : other.apply(peer.client, { review_id: review.body.review_id });
    const t = await staged();
    expect(peer.router.restoreJobs.has(t.id)).toBe(false);
    const targets = [authority, path.join(f.notesDir, 'terrariums.json'), path.join(f.notesDir, 'restored/config.json'),
      path.join(f.notesDir, 'primary/config.json')];
    const evidence = () => [other.evidence(), ...targets.map(bytes)];
    const before = evidence();
    if (during) interrupt = () => interruptClean(t, 'unlinked');
    else await interruptClean(t, 'unlinked');
    acquireRestoreFenceFn.mockClear();
    const open = jest.spyOn(fs, 'openSync');
    let creates;
    let blocked;
    try { blocked = await attempt(); }
    finally {
      creates = open.mock.calls.filter(([file, flags]) => file === t.lock && (flags & fs.constants.O_CREAT)).length;
      open.mockRestore();
      interrupt = null;
    }
    expect(blocked).toMatchObject({ status: 409, body: { code: 'RESTORE_LOCKED', held_by: t.id } });
    expect([creates, acquireRestoreFenceFn.mock.calls.length]).toEqual([Number(during), Number(during)]);
    expect([evidence(), bytes(t.lock), peer.router.restoreBlocked(), await reload(peer.router)]).toEqual([before, null, true, false]);
    t.intact();
    await t.preview(t.client).expect(200);
    expect([t.record().continuityRelease, peer.router.restoreBlocked(), t.router.restoreBlocked()]).toEqual([undefined, false, false]);
    const invalid = await upload(peer, conflict.buffer);
    const invalidReview = await invalid.preview(peer.client).expect(200);
    const refused = kind === 'legacy'
      ? peer.client.post('/api/backup/restore/apply').send({ archiveBase64: conflict.buffer.toString('base64') })
      : invalid.apply(peer.client, { review_id: invalidReview.body.review_id });
    expect((await refused.expect(409)).body.code).toBe(kind === 'selective' ? 'RESTORE_CONFLICT' : 'CAMERA_PREFIX_REQUIRED');
    expect(evidence()).toEqual(before);
    expect((await attempt().expect(200)).body.success).toBe(true);
    expect(f.loadRegistry().terrariums.map(item => item.id)).toContain(restored.id);
    expect([bytes(t.lock), t.record().status, (await t.service.snapshot()).events]).toEqual([null, 'previewed', []]);
    t.intact();
  }, 15000);

test.each(['timer', 'shutdown', 'unavailable'])('probe disposal through %s honors outstanding cleanup', async phase => {
  const t = await staged();
  const runtime = require('../lib/runtime-lifecycle').createRuntimeLifecycle();
  const next = f.mountedBackup({ nowFn: Date.now, continuityService: t.service, runtimeLifecycle: runtime,
    setIntervalFn: callback => ({ callback, unref: jest.fn() }), clearIntervalFn: jest.fn() });
  const before = t.evidence();
  let tmp;
  const { unlinkSync } = fs;
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (String(file).includes(`${path.basename(t.recordPath)}.`)) {
      tmp = file;
      throw fault();
    }
    return unlinkSync(file);
  });
  let stopped;
  try {
    await t.apply(next.client).expect(409);
    expect([bytes(tmp), t.evidence(), bytes(t.lock)]).toEqual([before[0], before, null]);
    if (phase !== 'unavailable') unlink.mockRestore();
    if (phase === 'timer') next.router.restoreJobCleanupTimer.callback();
    expect(fs.existsSync(tmp)).toBe(phase !== 'timer');
    stopped = await runtime.shutdown('SIGTERM');
  } finally { unlink.mockRestore(); }
  expect(stopped).toMatchObject(phase === 'unavailable'
    ? { status: 'failed', failures: ['backup:restore-cleanup'] } : { status: 'drained' });
  expect([fs.existsSync(tmp), t.evidence()]).toEqual([phase === 'unavailable', before]);
  await next.router.cleanupRestoreJobs();
  expect([bytes(tmp), await reload(t.router)]).toEqual([null, true]);
  await t.apply(t.client).expect(200);
  await t.subsequent(t.client);
}, 15000);

const registerSettlementTests = require('./helpers/restore-continuity-settlement-tests');
registerSettlementTests({ f, event, bytes, snapshot, staged, failWrites, fault, reload, loseReadback });

test.each(['absent', 'copy', 'replacement'])('preflight keeps its first authenticated owner across remount: %s', async change => {
  const t = await staged();
  const before = [t.evidence(), snapshot()];
  const write = failWrites(t, () => true);
  try { await t.apply(t.client).expect(409); } finally { write.mockRestore(); }
  const original = bytes(t.lock);
  const peer = t.mount();
  const restore = substitute(t, t.lock, change);
  const contrary = bytes(t.lock);
  const next = t.mount();
  try {
    await t.apply(next.client).expect(409);
    await t.abort(peer.client).expect(409);
    expect([t.evidence(), snapshot(), bytes(t.lock), peer.router.restoreBlocked()]).toEqual([...before, contrary, true]);
    t.intact();
  } finally { restore(); }
  expect(bytes(t.lock)).toEqual(original);
  await t.apply(peer.client).expect(200);
  expect([t.record().status, t.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual(['applied', false, false]);
  await t.subsequent(peer.client);
});

function parkOwner(file) {
  const held = path.join(f.testDir, 'retained-original');
  fs.renameSync(file, held);
  return () => fs.renameSync(held, file);
}

test.each(['initial', 'renamed'])('clean release cannot infer an unlink from missing %s evidence', async phase => {
  const t = await staged();
  await interruptClean(t, phase);
  const file = phase === 'initial' ? t.lock : t.renamed;
  const restore = parkOwner(file);
  const before = [t.evidence(), snapshot()];
  const peer = t.mount();
  try {
    await t.preview(peer.client).expect(409);
    await t.apply(t.client).expect(409);
    expect([t.evidence(), snapshot(), bytes(t.lock), bytes(t.renamed)]).toEqual([...before, null, null]);
    await held(t, peer);
  } finally { restore(); }
  await t.preview(peer.client).expect(200);
  expect([bytes(file), t.record().continuityRelease, t.router.restoreBlocked(), peer.router.restoreBlocked()])
    .toEqual([null, undefined, false, false]);
  t.intact();
});

test.each(['initial', 'renamed'])('Finish keeps the published owner until verified unlink: %s', async phase => {
  const t = await staged();
  const { renameSync } = fs;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== t.lock) return renameSync(from, to);
    if (phase === 'renamed') renameSync(from, to);
    throw fault();
  });
  try { await t.apply(t.client).expect(500); } finally { rename.mockRestore(); }
  const before = [t.evidence(), snapshot()];
  const file = phase === 'initial' ? t.lock : t.renamed;
  const restore = parkOwner(file);
  const peer = t.mount();
  try {
    await t.apply(peer.client, { completion_only: true }).expect(409);
    expect((await t.status(peer.client)).completion_pending).toBe(true);
    expect([t.evidence(), snapshot(), peer.router.restoreBlocked()]).toEqual([...before, true]);
    t.intact();
  } finally { restore(); }
  await t.apply(peer.client, { completion_only: true }).expect(200);
  expect([t.evidence(), snapshot(), t.merge.mock.calls.length, t.router.restoreBlocked()]).toEqual([...before, 1, false]);
  await t.subsequent(peer.client);
});

const artifact = file => [bytes(file), fs.statSync(file, { throwIfNoEntry: false })?.ino];
const lineage = t => [artifact(t.recordPath), artifact(t.uploadPath), artifact(t.lock), snapshot()];

test.each(['swept', 'unreadable'])('enrollment survives a %s predecessor without accepting changed mirrors', async phase => {
  const t = await staged();
  const original = lineage(t);
  let missed = 0;
  let status;
  if (phase === 'swept') acquireRestoreLock(t.lock, t.id);
  else {
    const trace = observeCreation(fs, t.lock, 'sync');
    const { readFileSync } = fs;
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (file === t.recordPath && trace.events.includes('sync')) { missed++; throw fault(); }
      return readFileSync(file, ...args);
    });
    try { status = (await t.apply(t.client)).status; } finally { read.mockRestore(); trace.restore(); }
  }
  const peer = t.mount();
  const actor = t.mount();
  const changed = t.mount();
  changed.router.restoreJobs.get(t.id).createdAt++;
  expect(status).toBe(phase === 'unreadable' ? 500 : undefined);
  expect([missed > 0, ...lineage(t).slice(0, 2), t.merge.mock.calls.length]).toEqual([phase === 'unreadable', ...original.slice(0, 2), 0]);
  expect([peer, actor].map(m => m.router.restoreJobs.get(t.id).status)).toEqual(['interrupted', 'interrupted']);
  const result = await t.apply(actor.client).expect(200);
  const saved = t.record();
  expect([saved.result, bytes(t.lock), t.merge.mock.calls.length]).toEqual([result.body, null, 1]);
  expect([t, actor, peer].map(m => [m.router.restoreJobs.get(t.id), m.router.restoreBlocked()]))
    .toEqual(Array(3).fill([saved, false]));
  expect([changed.router.restoreJobs.get(t.id).status, changed.router.restoreBlocked()]).toEqual(['interrupted', true]);
  t.intact();
});

test('only the submitted interrupted successor settles an earlier pending review', async () => {
  const t = await staged();
  acquireRestoreLock(t.lock, t.id);
  const witness = t.mount();
  const lock = artifact(t.lock);
  t.merge.mockRejectedValueOnce(fault());
  const installed = await loseReadback(t, t.apply, record => record.status === 'interrupted');
  expect(t.record()).toMatchObject({ status: 'interrupted', error: { code: 'EIO' } });
  writeRestoreJobRecord(t.recordPath, { ...t.record(), createdAt: t.record().createdAt + 1 });
  const before = lineage(t);
  const unrelated = t.mount();
  await t.apply(unrelated.client).expect(409);
  expect([lineage(t), artifact(t.lock), t.merge.mock.calls.length]).toEqual([before, lock, 1]);
  fs.writeFileSync(t.recordPath, installed);
  const result = await t.apply(t.mount().client).expect(200);
  expect([t.record().result, bytes(t.lock), t.merge.mock.calls.length]).toEqual([result.body, null, 2]);
  expect([t, witness].map(m => [m.router.restoreJobs.get(t.id), m.router.restoreBlocked()])).toEqual(Array(2).fill([t.record(), false]));
  expect(unrelated.router.restoreBlocked()).toBe(true);
  const settled = lineage(t);
  await t.apply(t.client, { completion_only: true }).expect(200);
  expect([lineage(t), t.router.restoreBlocked()]).toEqual([settled, false]);
  t.intact();
});

test.each(['duplicate', 'empty'])('a publication-only %s Resume advances just the enrolled review', async phase => {
  const origin = await staged();
  await origin.service.applyMerge([event]);
  const empty = await buildKeeperContinuityArchiveForEvents({ continuityService: origin.service, eventIds: [] });
  const t = phase === 'empty' ? await upload(origin, empty.buffer) : origin;
  await t.preview(t.client).expect(200);
  const before = snapshot();
  acquireRestoreLock(t.lock, t.id);
  const lock = artifact(t.lock);
  const peer = origin.mount();
  const write = failWrites(t, record => record.status === 'applied');
  try { await t.apply(origin.mount().client).expect(500); } finally { write.mockRestore(); }
  const published = t.record();
  expect(published).toMatchObject({ status: 'interrupted', continuityCheckpoint: { phase: 'publication' },
    result: { additions: 0, no_ops: Number(phase === 'duplicate') } });
  const changed = origin.mount();
  changed.router.restoreJobs.get(t.id).appliedAt++;
  const held = lineage(t);
  await t.apply(changed.client).expect(409);
  expect([lineage(t), artifact(t.lock)]).toEqual([held, lock]);
  await t.apply(origin.mount().client).expect(200);
  expect([peer.router.restoreJobs.get(t.id), peer.router.restoreBlocked(), snapshot(), bytes(t.lock)])
    .toEqual([{ ...published, status: 'applied', error: null }, false, before, null]);
  expect(changed.router.restoreBlocked()).toBe(true);
  origin.intact();
});

test('a direct publication requires its submitted timestamp even with the original owner', async () => {
  const t = await staged();
  await t.service.applyMerge([event]);
  t.merge.mockClear();
  const installed = await loseReadback(t, t.apply, record => record.status === 'applied');
  const lock = artifact(t.lock);
  const published = t.record();
  writeRestoreJobRecord(t.recordPath, { ...published, appliedAt: published.appliedAt + 1 });
  const changed = t.mount();
  const held = lineage(t);
  await t.get(changed.client).expect(409);
  await t.apply(changed.client, { completion_only: true }).expect(409);
  expect([lineage(t), artifact(t.lock), changed.router.restoreBlocked()]).toEqual([held, lock, true]);
  fs.writeFileSync(t.recordPath, installed);
  const actor = t.mount();
  await t.apply(actor.client, { completion_only: true }).expect(200);
  expect([t.router.restoreJobs.get(t.id), bytes(t.lock), snapshot(), t.merge.mock.calls.length]).toEqual([published, null, held[3], 1]);
  expect([t.router.restoreBlocked(), actor.router.restoreBlocked()]).toEqual([false, false]);
  t.intact();
});

test.each(['drain', 'replacement'])('closed temporary remains the only allocation through %s', async phase => {
  const t = await staged();
  const peer = t.mount();
  const before = lineage(t);
  const { unlinkSync } = fs;
  const attempts = [];
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (String(file).includes(`${path.basename(t.recordPath)}.`)) { attempts.push(file); throw fault(); }
    return unlinkSync(file);
  });
  const replies = [];
  try {
    for (const client of [t.client, peer.client, t.client, peer.client]) replies.push((await t.apply(client)).status);
  } finally { unlink.mockRestore(); }
  expect([replies, new Set(attempts).size, attempts.length <= 8, t.merge.mock.calls.length]).toEqual([[409, 409, 409, 409], 1, true, 0]);
  const file = attempts[0];
  const restore = phase === 'replacement' ? substitute(t, file, 'copy') : null;
  const replacement = restore ? artifact(file) : [null, undefined];
  await peer.router.cleanupRestoreJobs();
  expect([artifact(file), await reload(t.router), lineage(t)]).toEqual([replacement, !restore, before]);
  if (restore) { restore(); unlinkSync(file); }
  await t.router.cleanupRestoreJobs();
  expect([bytes(file), await reload(peer.router)]).toEqual([null, true]);
  await t.apply(peer.client).expect(200);
  expect([bytes(t.lock), t.merge.mock.calls.length]).toEqual([null, 1]);
  t.intact();
});

test('explicit review anchors a lost boundary before peer Resume and Finish', async () => {
  const t = await staged();
  const original = await loseReadback(t, t.apply, record => record.status === 'applying');
  const restore = substitute(t, t.lock, 'copy');
  try { await t.preview(t.client).expect(409); } finally { restore(); }
  await t.preview(t.client).expect(200);
  expect(bytes(t.recordPath)).toEqual(original);
  await t.apply(t.mount().client).expect(200);
  expect([t.router.restoreJobs.get(t.id), t.router.restoreBlocked()]).toEqual([t.record(), false]);
  const saved = t.evidence();
  await t.apply(t.client, { completion_only: true }).expect(200);
  expect([t.evidence(), t.router.restoreBlocked()]).toEqual([saved, false]);
  t.intact();
});
