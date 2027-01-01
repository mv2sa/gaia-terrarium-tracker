'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { buildKeeperContinuityArchiveForEvents } = require('../lib/continuity-archive');
const { restoreJobPaths, restoreLockPath, acquireRestoreLock, readRestoreJobRecord, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { createRestoreReloadGuard } = require('../lib/restore-job/reload');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { preserveContinuityReleases } = require('../lib/restore-job/continuity-release');

const f = createRoutesBackupFixtures('temp_restore_continuity_cancellation');
const event = { event_id: '550e8400-e29b-41d4-a716-446655440000', timestamp: '2026-08-14T11:59:00.000Z',
  transition: 'self_owner_demoted', actor_label: 'Keeper', subject_label: 'Keeper' };
beforeEach(f.resetFixtures);
afterAll(f.cleanTestDir);

async function stage(overrides = {}) {
  const source = createKeeperContinuityService({ notesDir: f.path.join(f.testDir, 'source') });
  await source.applyMerge([event]);
  const archive = await buildKeeperContinuityArchiveForEvents({ continuityService: source,
    eventIds: [event.event_id], generatedAt: '2026-08-14T12:00:00.000Z' });
  const service = () => createKeeperContinuityService({ notesDir: f.notesDir });
  const mount = () => f.mountedBackup({ continuityService: service(), nowFn: Date.now, ...overrides });
  const { client, router } = mount();
  const { body: { id, sha256 } } = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'history.zip').expect(201);
  const url = `/api/backup/restore/jobs/${id}`;
  const { body } = await client.post(`${url}/preview`).send({}).expect(200);
  expect(body).toMatchObject({ status: 'previewed', continuity_abort_allowed: true, mode: null });
  const { uploadPath, recordPath } = restoreJobPaths(router.restoreStagingDir, id);
  const lock = restoreLockPath(router.restoreStagingDir);
  const apply = actor => actor.post(`${url}/apply`).send({ mode: 'additive', sha256 });
  const bytes = () => [recordPath, uploadPath, lock].map(path => f.fs.existsSync(path) ? f.fs.readFileSync(path) : null);
  return { id, client, router, url, mount, lock, recordPath, service, apply, bytes };
}

test('a genuine failure before the boundary exposes cancellation after remount without no-write credit', async () => {
  const target = createKeeperContinuityService({ notesDir: f.notesDir });
  target.applyMergeAtBoundary = async () => { throw Object.assign(new Error('before boundary'), { code: 'ENOSPC' }); };
  const t = await stage({ continuityService: target });
  await t.apply(t.client).expect(409);
  const { client } = t.mount();
  const { body } = await client.get(t.url).expect(200);
  expect(body).toMatchObject({ status: 'failed', error: { code: 'ENOSPC' }, mode: null, continuity_abort_allowed: true });
  expect(body.live_writes_performed).toBeUndefined();
  await client.post(`${t.url}/abort`).expect(200);
  await client.post(`${t.url}/abort`).expect(200);
  expect((await client.get(t.url)).body).toMatchObject({ status: 'aborted', continuity_abort_allowed: false });
  await t.apply(client).expect(410);
  expect(t.bytes()).toEqual([null, null, null]);
});

test.each([{ continuityCheckpoint: {} }, { appliedAt: 1000 }, { result: { success: true } },
  { mode: 'additive' }, { mode: undefined }, { recoveryRequired: true }, { filesWritten: ['unexpected'] },
  { status: 'interrupted' }, { status: 'failed', error: { code: 'KEEPER_CONTINUITY_APPLY_INTERRUPTED' } }])(
  'contrary durable evidence overrides a live preview: %j', async change => {
    const t = await stage();
    writeRestoreJobRecord(t.recordPath, { ...readRestoreJobRecord(t.recordPath), ...change });
    const before = t.bytes();
    const { body } = await t.client.get(t.url).expect(200);
    expect(body.continuity_abort_allowed).toBe(false);
    await t.client.post(`${t.url}/abort`).expect(409);
    await t.client.post(`${t.url}/preview`).send({}).expect(409);
    expect(t.bytes()).toEqual(before);
  });

test('Abort checks again after lifecycle work before removing a newly locked archive', async () => {
  let before;
  const t = await stage({ lifecycleRestoreHooks: { abandonRestore: async () => {
    acquireRestoreLock(t.lock, t.id);
    before = t.bytes();
  } } });
  await t.client.post(`${t.url}/abort`).expect(409);
  expect(t.bytes()).toEqual(before);
  const { client } = t.mount();
  const review = await client.post(`${t.url}/preview`).send({}).expect(200);
  expect(review.body).toMatchObject({ status: 'interrupted', recovery_required: true, mode: null, continuity_abort_allowed: false });
  await client.post(`${t.url}/abort`).expect(409);
  expect(t.bytes()).toEqual(before);
  await t.apply(client).expect(200);
  expect((await t.service().snapshot()).events).toEqual([event]);
});

test('a checkpoint rename followed by a persistence error requires roll-forward', async () => {
  const t = await stage();
  const rename = f.fs.renameSync;
  const fault = jest.spyOn(f.fs, 'renameSync').mockImplementation((from, to) => {
    rename.call(f.fs, from, to);
    if (to === t.recordPath && readRestoreJobRecord(to).status === 'applying') {
      throw Object.assign(new Error('after rename'), { code: 'EIO' });
    }
  });
  try { await t.apply(t.client).expect(500); } finally { fault.mockRestore(); }
  expect(readRestoreJobRecord(t.recordPath).continuityCheckpoint.phase).toBe('roll_forward_boundary');
  const before = t.bytes();
  await t.client.post(`${t.url}/abort`).expect(409);
  const { client } = t.mount();
  await client.post(`${t.url}/abort`).expect(409);
  expect(t.bytes()).toEqual(before);
  expect((await t.service().snapshot()).events).toEqual([]);
  await t.apply(client).expect(200);
  expect((await t.service().snapshot()).events).toEqual([event]);
});

test('a fresh router rejects a late Abort and replays the same published result', async () => {
  const t = await stage();
  const { body } = await t.apply(t.client).expect(200);
  const before = t.bytes();
  const { client } = t.mount();
  const review = await client.post(`${t.url}/preview`).send({}).expect(200);
  expect(review.body).toMatchObject({ status: 'applied', checkpoint_phase: 'publication', continuity_abort_allowed: false });
  await client.post(`${t.url}/abort`).expect(409);
  expect((await t.apply(client).expect(200)).body).toEqual({ ...body, idempotent_replay: true });
  expect(t.bytes()).toEqual(before);
  expect((await t.service().snapshot()).events).toEqual([event]);
});

const bytesAt = path => f.fs.existsSync(path) ? f.fs.readFileSync(path) : null;
const same = (a, b) => a === null ? b === null : a.equals(b ?? Buffer.alloc(0));

// Keep a separately reviewed sibling on the same disk. Reopen without sharing the job map.
async function pair({ first = false, resume = false, empty = false, duplicate = false, overrides } = {}) {
  const sibling = await stage(overrides);
  const before = sibling.bytes();
  const zip = empty ? (await buildKeeperContinuityArchiveForEvents({
    continuityService: sibling.service(), eventIds: []
  })).buffer : before[1];
  const { body: { id, sha256 } } = await sibling.client.post('/api/backup/restore/jobs').attach('archive', zip, 'pair.zip').expect(201);
  expect(id).not.toBe(sibling.id);
  const { lock, service, mount } = sibling;
  const { recordPath, uploadPath } = restoreJobPaths(f.path.dirname(sibling.recordPath), id);
  const url = `/api/backup/restore/jobs/${id}`;
  const preview = actor => actor.post(`${url}/preview`).send({});
  const apply = actor => actor.post(`${url}/apply`).send({ mode: 'additive', sha256 });
  const abort = actor => actor.post(`${url}/abort`);
  const status = async actor => (await actor.get(url).expect(200)).body;
  const untouched = () => {
    expect(sibling.bytes().slice(0, 2).every((part, i) => same(before[i], part))).toBe(true);
  };
  const intact = () => {
    untouched();
    expect(same(zip, bytesAt(uploadPath))).toBe(true);
  };
  if (duplicate) await service().applyMerge([event]);
  const review = first ? null : await preview(sibling.client);
  expect(review?.status).toBe(first ? undefined : 200);
  if (resume) acquireRestoreLock(lock, id);
  const client = resume ? mount().client : sibling.client;
  const finish = actor => actor.post(`${url}/apply`).send({ mode: 'additive', sha256, completion_only: true });
  return { id, client, router: sibling.router, url, recordPath, uploadPath, lock, preview, apply, finish, abort, status, service, mount, intact, untouched };
}

// Target only this record's temporary write, its directory sync after rename,
// or the first authority lookup inside Apply. Real writes and renames otherwise.
async function fault(t, action, { writes = [], sync, lookup, duringRead } = {}) {
  const { writeFileSync, fsyncSync, lstatSync } = f.fs;
  const seen = { failures: [], attempted: [] };
  const fail = phase => {
    seen.failures.push(phase);
    seen.lock ??= bytesAt(t.lock);
    throw Object.assign(new Error('synthetic storage interruption'), { code: 'EIO' });
  };
  const write = jest.spyOn(f.fs, 'writeFileSync').mockImplementation((path, data, ...args) => {
    if (require('./helpers/restore-write-target')(path).startsWith(`${t.recordPath}.`)) {
      const { status } = JSON.parse(data);
      seen.attempted.push(status);
      if (writes.includes(status)) fail(status);
    }
    return writeFileSync(path, data, ...args);
  });
  const flush = jest.spyOn(f.fs, 'fsyncSync').mockImplementation(fd => {
    if (sync && !seen.installed && f.fs.fstatSync(fd).isDirectory() &&
        f.fs.fstatSync(fd).ino === f.fs.statSync(f.path.dirname(t.recordPath)).ino &&
        readRestoreJobRecord(t.recordPath)?.status === sync) {
      seen.installed = bytesAt(t.recordPath);
      fail(sync);
    }
    return fsyncSync(fd);
  });
  const read = jest.spyOn(f.fs, 'lstatSync').mockImplementation((path, ...args) => {
    if (lookup && path === f.path.join(f.notesDir, 'keeper-continuity', lookup)) {
      duringRead?.();
      fail(lookup);
    }
    return lstatSync(path, ...args);
  });
  try { seen.reply = await action(t.client); }
  finally { read.mockRestore(); flush.mockRestore(); write.mockRestore(); }
  expect(seen.failures[0]).toBe(lookup ?? sync ?? writes[0]);
  return seen;
}

async function observe(t) {
  const live = await t.status(t.client);
  const record = readRestoreJobRecord(t.recordPath);
  const lock = bytesAt(t.lock);
  t.intact();
  const { client } = t.mount();
  const reopened = await t.status(client);
  t.intact();
  return { live, record, lock, client, reopened };
}

async function reviewPeerLock(t) {
  const lock = bytesAt(t.lock);
  await t.abort(t.client).expect(409);
  const { body } = await t.preview(t.client).expect(200);
  expect(body).toMatchObject({ status: 'interrupted', mode: null, recovery_required: true, continuity_abort_allowed: false });
  expect(body.checkpoint_phase).toBeUndefined();
  expect(same(lock, bytesAt(t.lock))).toBe(true);
}

test.each(['duplicate', 'peer', 'empty', 'resume', 'failed publication', 'failed resume publication', 'installed publication'])(
  'no-op continuity: %s', async phase => {
    const empty = phase === 'empty';
    const resume = phase.includes('resume');
    const t = await pair({ resume, empty, duplicate: !empty && phase !== 'peer' });
    // A peer can publish the event between review and Apply.
    if (phase === 'peer') await t.service().applyMerge([event]);
    const authority = f.path.join(f.notesDir, 'keeper-continuity', 'events.json');
    const original = bytesAt(authority);
    const inode = () => f.fs.existsSync(authority) ? f.fs.statSync(authority).ino : null;
    const initial = inode();
    const failed = phase.startsWith('failed');
    const installed = phase === 'installed publication';
    const attempt = await fault(t, t.apply, failed ? { writes: ['applied'] } : { sync: installed ? 'applied' : undefined });
    const { live, reopened, record, client, lock } = await observe(t);
    expect([same(original, bytesAt(authority)), inode() === initial]).toEqual([true, true]);
    expect(attempt.attempted.includes('applying')).toBe(false);
    expect([live.checkpoint_phase, reopened.checkpoint_phase]).not.toContain('roll_forward_boundary');
    if (failed) {
      expect(attempt.reply.status).toBeGreaterThanOrEqual(400);
      const retained = live.status === 'interrupted';
      expect(retained || (!resume && ['previewed', 'failed'].includes(live.status))).toBe(true);
      expect([same(retained ? attempt.lock : null, lock), same(lock, bytesAt(t.lock))]).toEqual([true, true]);
      expect(live).toMatchObject({ recovery_required: retained, continuity_abort_allowed: !retained });
      expect(reopened).toEqual(live);
      const refusal = retained ? await t.abort(client) : null;
      expect(refusal?.status).toBe(retained ? 409 : undefined);
      expect(live.mode === 'additive' || (live.mode === null && !live.checkpoint_phase)).toBe(true);
      await t.preview(client).expect(200);
    } else {
      expect(installed ? same(attempt.installed, bytesAt(t.recordPath)) : attempt.reply.status === 200).toBe(true);
      expect([live.status, reopened.status, record.status]).toEqual(['applied', 'applied', 'applied']);
      expect(record.result).toMatchObject({ success: true, additions: 0, no_ops: Number(!empty) });
      expect([live.mode, reopened.mode, record.mode]).toEqual(['additive', 'additive', 'additive']);
      expect(bytesAt(t.lock) === null).toBe(true);
      await t.abort(client).expect(409);
    }
    const result = await t.apply(client).expect(200);
    expect(result.body).toMatchObject({ success: true, additions: 0, no_ops: Number(!empty) });
    expect((await t.status(client)).mode).toBe('additive');
    expect([same(original, bytesAt(authority)), inode() === initial, bytesAt(t.lock) === null]).toEqual([true, true, true]);
    t.intact();
  });

test('an installed new-event publication survives directory sync failure', async () => {
  const t = await pair();
  const attempt = await fault(t, t.apply, { sync: 'applied' });
  const { live, reopened, client } = await observe(t);
  expect((await t.service().snapshot()).events).toEqual([event]);
  await t.abort(client).expect(409);
  expect(same(attempt.installed, bytesAt(t.recordPath))).toBe(true);
  expect([live.status, reopened.status]).toEqual(['applied', 'applied']);
  expect((await t.apply(client).expect(200)).body.idempotent_replay).toBe(true);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

test.each([
  ['fresh', false, []], ['resume', true, []], ['resume with lost fallback', true, ['interrupted']]
])('directory sync fails after the checkpoint rename: %s', async (_name, resume, writes) => {
  const t = await pair({ resume });
  const attempt = await fault(t, t.apply, { sync: 'applying', writes });
  const { live, reopened, lock, client } = await observe(t);
  expect(attempt.reply.status).toBeGreaterThanOrEqual(400);
  expect(JSON.parse(attempt.installed).continuityCheckpoint.phase).toBe('roll_forward_boundary');
  expect((await t.service().snapshot()).events).toHaveLength(0);
  await t.abort(t.client).expect(409);
  await t.abort(client).expect(409);
  expect([Boolean(lock), same(attempt.lock, lock), same(lock, bytesAt(t.lock))]).toEqual([true, true, true]);
  expect(same(attempt.installed, bytesAt(t.recordPath))).toBe(true);
  for (const status of [live, reopened]) {
    expect(status).toMatchObject({ status: 'interrupted', mode: 'additive', checkpoint_phase: 'roll_forward_boundary',
      recovery_required: true, continuity_abort_allowed: false });
  }
  await t.apply(client).expect(200);
  expect((await t.apply(client).expect(200)).body.idempotent_replay).toBe(true);
  expect((await t.service().snapshot()).events).toEqual([event]);
  expect(bytesAt(t.lock) === null).toBe(true);
  t.intact();
});

test.each([
  ['fresh authority', false, 'events.json'], ['fresh reservations', false, 'reservations.json'],
  ['inherited authority', true, 'events.json'], ['inherited reservations', true, 'reservations.json'],
  ['fresh checkpoint write', false, null], ['inherited checkpoint write', true, null]
])('before any new boundary: %s', async (_name, resume, lookup) => {
  const t = await pair({ resume });
  const previousLock = bytesAt(t.lock);
  if (resume) await reviewPeerLock(t);
  const attempt = await fault(t, t.apply, lookup ? { lookup } : { writes: ['applying'] });
  expect(attempt.failures).toEqual([lookup ?? 'applying']);
  const { live, reopened, record, client, lock } = await observe(t);
  expect(attempt.reply.status).toBeGreaterThanOrEqual(400);
  expect(Boolean(attempt.lock)).toBe(true);
  expect((await t.service().snapshot()).events).toHaveLength(0);
  expect(record.continuityCheckpoint).toBeUndefined();
  expect(live.live_writes_performed).toBeUndefined();
  expect(reopened).toEqual(live);
  expect([same(previousLock, lock), same(previousLock, bytesAt(t.lock))]).toEqual([true, true]);
  expect(live).toMatchObject({ mode: null, status: resume ? 'interrupted' : 'failed',
    recovery_required: resume, continuity_abort_allowed: !resume });
  await t.abort(client).expect(resume ? 409 : 200);
  if (resume) {
    expect(same(previousLock, bytesAt(t.lock))).toBe(true);
    await t.preview(client).expect(200);
    await t.apply(client).expect(200);
  } else {
    await t.apply(client).expect(410);
    expect(bytesAt(t.uploadPath) === null).toBe(true);
  }
  expect((await t.service().snapshot()).events).toHaveLength(Number(resume));
  expect(bytesAt(t.lock) === null).toBe(true);
  t.untouched();
});

test('a fresh authority read failure with a lost fallback retains the earlier review', async () => {
  const t = await pair();
  const initial = bytesAt(t.recordPath);
  const attempt = await fault(t, t.apply, { lookup: 'events.json', writes: ['failed', 'interrupted'] });
  expect(attempt.reply.status).toBeGreaterThanOrEqual(400);
  const { live, reopened, client, lock } = await observe(t);
  expect(same(initial, bytesAt(t.recordPath))).toBe(true);
  expect([lock === null, bytesAt(t.lock) === null, live.continuity_abort_allowed]).toEqual([true, true, true]);
  expect(reopened).toMatchObject({ status: 'previewed', continuity_abort_allowed: true, mode: null });
  await t.abort(client).expect(200);
  expect((await t.service().snapshot()).events).toHaveLength(0);
  t.untouched();
});

test.each(['missing', 'contradictory'])('a preflight throw cannot replace a %s predecessor', async phase => {
  const t = await pair({ resume: true });
  const previousLock = bytesAt(t.lock);
  let prior;
  const attempt = await fault(t, t.apply, { lookup: 'events.json', duringRead: () => {
    if (phase === 'missing') f.fs.unlinkSync(t.recordPath);
    else writeRestoreJobRecord(t.recordPath, { ...readRestoreJobRecord(t.recordPath), status: 'applying',
      mode: 'additive', continuityCheckpoint: { phase: 'roll_forward_boundary', at: Date.now() } });
    prior = bytesAt(t.recordPath);
  } });
  expect(attempt.reply.status).toBeGreaterThanOrEqual(400);
  await t.abort(t.client).expect(409);
  const { live, reopened } = await observe(t);
  expect(live.continuity_abort_allowed).toBe(false);
  expect(reopened.continuity_abort_allowed).not.toBe(true);
  expect([same(previousLock, bytesAt(t.lock)), same(prior, bytesAt(t.recordPath))]).toEqual([true, true]);
  expect((await t.service().snapshot()).events).toHaveLength(0);
  t.intact();
});

test.each(['review', 'discard', 'missing', 'peer publication'])('first preview loses both writes: %s', async next => {
  const t = await pair({ first: true });
  const initial = bytesAt(t.recordPath);
  const attempt = await fault(t, t.preview, { writes: ['previewed', 'failed'] });
  expect(attempt.reply.status).toBe(500);
  expect(same(initial, bytesAt(t.recordPath))).toBe(true);
  const { live, reopened, client } = await observe(t);
  expect([reopened.status, reopened.mode, bytesAt(t.lock) === null]).toEqual(['uploaded', null, true]);
  expect((await t.service().snapshot()).events).toHaveLength(0);
  if (next === 'peer publication') {
    await t.preview(client).expect(200);
    await t.apply(client).expect(200);
  } else if (next === 'missing') {
    f.fs.unlinkSync(t.recordPath);
    expect(bytesAt(t.recordPath) === null).toBe(true);
  } else expect(same(initial, bytesAt(t.recordPath))).toBe(true);
  const contrary = next === 'missing' || next === 'peer publication';
  const retained = bytesAt(t.recordPath);
  const retry = next === 'discard' ? null : await t.preview(t.client);
  const discard = await t.abort(t.client);
  expect([retry?.status, discard.status]).toEqual([next === 'discard' ? undefined : contrary ? 409 : 200, contrary ? 409 : 200]);
  if (contrary) {
    expect(same(retained, bytesAt(t.recordPath))).toBe(true);
    t.intact();
  } else {
    expect(live.status).toBe('uploaded');
    expect([t.uploadPath, t.recordPath].every(path => !f.fs.existsSync(path))).toBe(true);
    await t.apply(t.client).expect(410);
  }
  expect((await t.service().snapshot()).events).toHaveLength(Number(next === 'peer publication'));
  t.untouched();
});

test('a first review installed before directory sync fails stays reviewable despite a lost fallback', async () => {
  const t = await pair({ first: true });
  const attempt = await fault(t, t.preview, { sync: 'previewed', writes: ['failed'] });
  const { live, reopened } = await observe(t);
  expect(same(attempt.installed, bytesAt(t.recordPath))).toBe(true);
  expect(reopened).toMatchObject({ status: 'previewed', continuity_abort_allowed: true, mode: null });
  expect([live.continuity_abort_allowed, bytesAt(t.lock) === null]).toEqual([true, true]);
  await t.preview(t.client).expect(200);
  await t.abort(t.client).expect(200);
  expect((await t.service().snapshot()).events).toHaveLength(0);
  t.untouched();
});

test.each(['valid', 'wrong job', 'wrong count', 'new events', 'unsettled'])('legacy null publication: %s', async phase => {
  const t = await pair({ duplicate: phase !== 'new events' });
  await t.apply(t.client).expect(200);
  const record = readRestoreJobRecord(t.recordPath);
  record.mode = null;
  if (phase === 'wrong job') record.result.job_id = 'other';
  if (phase === 'wrong count') record.result.no_ops++;
  if (phase === 'unsettled') record.result.completion_pending = true;
  writeRestoreJobRecord(t.recordPath, record);
  const before = bytesAt(t.recordPath);
  const { client } = t.mount();
  const valid = phase === 'valid';
  expect(await t.status(client)).toMatchObject({ status: 'applied', mode: valid ? 'additive' : null,
    checkpoint_phase: 'publication', continuity_abort_allowed: false });
  const replay = await t.apply(client).expect(valid ? 200 : 409);
  expect(replay.body.idempotent_replay).toBe(valid ? true : undefined);
  await t.abort(client).expect(409);
  expect(same(before, bytesAt(t.recordPath))).toBe(true);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

test('a failed publication and failed fallback keep the last installed boundary', async () => {
  const t = await pair();
  const attempt = await fault(t, t.apply, { writes: ['applied', 'interrupted'] });
  expect(attempt.failures).toEqual(['applied', 'interrupted']);
  const { live, record, lock, reopened, client } = await observe(t);
  expect(record).toMatchObject({ status: 'applying', mode: 'additive', continuityCheckpoint: { phase: 'roll_forward_boundary' } });
  expect([live.status, live.checkpoint_phase, same(lock, attempt.lock)]).toEqual(['interrupted', 'roll_forward_boundary', true]);
  expect(reopened).toEqual(live);
  await t.abort(client).expect(409);
  expect((await t.apply(client).expect(200)).body).toMatchObject({ additions: 0, no_ops: 1 });
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

test('a fresh preflight failure cannot release a replaced lock or overwrite its record', async () => {
  const t = await pair();
  const before = bytesAt(t.recordPath);
  const attempt = await fault(t, t.apply, { lookup: 'events.json', duringRead: () => {
    f.fs.unlinkSync(t.lock);
    acquireRestoreLock(t.lock, t.id);
  } });
  expect(attempt.reply.status).toBe(409);
  expect(attempt.attempted).toEqual([]);
  await t.abort(t.client).expect(409);
  expect([Boolean(attempt.lock), same(attempt.lock, bytesAt(t.lock)), same(before, bytesAt(t.recordPath))]).toEqual([true, true, true]);
  expect((await t.service().snapshot()).events).toHaveLength(0);
  t.intact();
});

test.each(['previewed', 'applying', 'applied'])('review resolves unavailable readback after installing %s', async status => {
  const t = await pair({ first: status === 'previewed' });
  const { renameSync, readFileSync } = f.fs;
  let installed;
  let missed = false;
  const rename = jest.spyOn(f.fs, 'renameSync').mockImplementation((from, to) => {
    renameSync(from, to);
    if (to === t.recordPath && readRestoreJobRecord(to).status === status) {
      installed = readFileSync(to);
      throw new Error('rename acknowledgement lost');
    }
  });
  const read = jest.spyOn(f.fs, 'readFileSync').mockImplementation((path, ...args) => {
    if (installed && path === t.recordPath) {
      missed = true;
      throw new Error('readback unavailable');
    }
    return readFileSync(path, ...args);
  });
  let reply;
  try { reply = await (status === 'previewed' ? t.preview : t.apply)(t.client); }
  finally { read.mockRestore(); rename.mockRestore(); }
  expect([missed, reply.status >= 400, same(installed, bytesAt(t.recordPath))]).toEqual([true, true, true]);
  const review = await t.preview(t.client).expect(200);
  expect(review.body.status).toBe(status === 'applying' ? 'interrupted' : status);
  expect(review.body.continuity_abort_allowed).toBe(status === 'previewed');
  await t.apply(t.client).expect(200);
  expect((await t.service().snapshot()).events).toEqual([event]);
  expect(bytesAt(t.lock)).toBeNull();
  t.intact();
});

test('Resume preserves the first merge receipt after a failed publication write', async () => {
  const t = await pair();
  const attempt = await fault(t, t.apply, { writes: ['applied'] });
  expect(attempt.reply.status).toBe(500);
  const { live, record, client, reopened } = await observe(t);
  expect(live).toMatchObject({ status: 'interrupted', checkpoint_phase: 'publication', mode: 'additive' });
  expect(reopened).toEqual(live);
  expect(record.result).toMatchObject({ additions: 1, no_ops: 0 });
  await t.preview(client).expect(200);
  expect((await t.apply(client).expect(200)).body).toEqual(record.result);
  expect((await t.service().snapshot()).events).toEqual([event]);
  expect(bytesAt(t.lock)).toBeNull();
  t.intact();
});

test('an upload remounted before peer review cannot discard the later publication', async () => {
  const t = await pair({ first: true });
  const attempt = await fault(t, t.preview, { writes: ['previewed', 'failed'] });
  expect(attempt.reply.status).toBe(500);
  const { client } = t.mount();
  expect((await t.status(client)).status).toBe('uploaded');
  await t.preview(t.client).expect(200);
  await t.apply(t.client).expect(200);
  const before = bytesAt(t.recordPath);
  await t.abort(client).expect(409);
  expect(same(before, bytesAt(t.recordPath))).toBe(true);
  expect(await t.status(client)).toMatchObject({ status: 'applied', checkpoint_phase: 'publication', mode: 'additive' });
  expect((await t.status(client)).completion_pending).toBeUndefined();
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

// The public guard compares a missing ordinary reference against the whole
// workspace. An applied continuity job is never itself a valid probe target.
async function reloadEligible(router) {
  const stagingDir = router.restoreStagingDir;
  const readRegistryPublicationState = () => null;
  const readRestoreRegistrySnapshot = () => ({ registry: f.loadRegistry(), sha256: 'a'.repeat(64) });
  const registryRestoreRecovery = createRegistryRestoreRecovery({ stagingDir, notesDir: f.notesDir,
    readRegistryPublicationState, readRegistrySnapshot: readRestoreRegistrySnapshot });
  const guard = createRestoreReloadGuard({ fs: f.fs, notesDir: f.notesDir, registryRestoreRecovery,
    readRegistryPublicationState, readRestoreRegistrySnapshot, reportRestoreFence: { epoch: () => 0,
      isBlocked: () => router.restoreBlocked() } }, stagingDir, router.restoreJobs);
  const headers = {};
  const req = { method: 'GET', params: { id: '99999999-0000-4000-8000-000000000000' },
    auth: { user: { id: 'owner', role: 'owner' }, session: { id: 'session' } },
    get: () => encodeURIComponent(JSON.stringify(['b'.repeat(32), 'owner', 'primary', 'c'.repeat(64), 'unknown'])) };
  const responded = jest.fn();
  await guard.inspect(req, { set: (name, value) => { headers[name] = value; } },
    { pending: new Set(), hasPending: () => false }, router.restoreOperationInFlight, new Set(), responded);
  expect(responded).toHaveBeenCalledTimes(1);
  expect(headers['Cache-Control']).toContain('no-store');
  return /^b{32}\.[0-9a-f]{64}$/.test(headers['X-Restore-Reload']);
}

test.each(['before rename', 'after rename', 'replaced'])('publication survives lock release failure: %s', async phase => {
  const t = await pair();
  const { renameSync } = f.fs;
  let interrupted = false;
  const rename = jest.spyOn(f.fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== t.lock) return renameSync(from, to);
    interrupted = true;
    if (phase === 'after rename') renameSync(from, to);
    throw new Error('lock release interrupted');
  });
  try { await t.apply(t.client).expect(500); } finally { rename.mockRestore(); }
  expect(interrupted).toBe(true);
  const before = bytesAt(t.recordPath);
  expect(JSON.parse(before)).toMatchObject({ status: 'applied', mode: 'additive', result: { additions: 1 } });
  await t.abort(t.client).expect(409);
  const replaced = phase === 'replaced';
  if (replaced) {
    f.fs.unlinkSync(t.lock);
    acquireRestoreLock(t.lock, t.id);
  }
  const retained = replaced ? bytesAt(t.lock) : null;
  const tomb = `${t.lock}.releasing-${t.id}-${process.pid}`;
  expect(f.fs.existsSync(tomb)).toBe(phase === 'after rename');
  expect(await t.status(t.client)).toMatchObject({ status: 'applied', completion_pending: true });
  expect(await reloadEligible(t.router)).toBe(false);
  const replay = await t.apply(t.client).expect(replaced ? 409 : 200);
  expect(replay.body.idempotent_replay).toBe(replaced ? undefined : true);
  expect([same(retained, bytesAt(t.lock)), same(before, bytesAt(t.recordPath))]).toEqual([true, true]);
  expect(f.fs.existsSync(tomb)).toBe(false);
  expect(await reloadEligible(t.router)).toBe(!replaced);
  const reopened = t.mount();
  expect(await reloadEligible(reopened.router)).toBe(!replaced);
  expect((await t.status(reopened.client)).completion_pending).toBe(replaced ? true : undefined);
  expect(same(retained, bytesAt(t.lock))).toBe(true);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

async function stopRelease(t, renamed = false) {
  const { renameSync } = f.fs;
  let release;
  const fault = jest.spyOn(f.fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== t.lock) return renameSync(from, to);
    release = to;
    if (renamed) renameSync(from, to);
    throw new Error('stop publication release');
  });
  try { await t.apply(t.client).expect(500); } finally { fault.mockRestore(); }
  expect(release).toBe(`${t.lock}.releasing-${t.id}-${process.pid}`);
  expect(readRestoreJobRecord(t.recordPath)).toMatchObject({ status: 'applied', result: { additions: 1 } });
  return release;
}

test.each(['owned', 'malformed', 'different token', 'copy', 'replacement lock', 'ambiguous'])(
  'Finish after remount checks the renamed release record: %s', async phase => {
    const t = await pair();
    const release = await stopRelease(t, true);
    const original = bytesAt(release);
    const extra = `${release}1`;
    if (phase === 'malformed') f.fs.writeFileSync(release, '{');
    if (phase === 'different token') f.fs.writeFileSync(release, JSON.stringify({ ...JSON.parse(original), token: 'd'.repeat(48) }));
    if (phase === 'copy') {
      f.fs.renameSync(release, f.path.join(f.path.dirname(release), 'saved-lock'));
      f.fs.writeFileSync(release, original, { mode: 0o600 });
    }
    if (phase === 'replacement lock') acquireRestoreLock(t.lock, t.id);
    if (phase === 'ambiguous') f.fs.writeFileSync(extra, 'unknown');
    const snapshot = () => [release, extra, t.lock, t.recordPath].map(bytesAt);
    const [prior, unknown, lock, record] = snapshot();
    const { client, router } = t.mount();
    expect(await t.status(client)).toMatchObject({ status: 'applied', completion_pending: true, continuity_abort_allowed: false });
    expect(await reloadEligible(router)).toBe(false);
    const owned = phase === 'owned';
    await t.finish(client).expect(owned ? 200 : 409);
    expect(snapshot()).toEqual([owned ? null : prior, unknown, lock, record]);
    expect(await reloadEligible(router)).toBe(owned);
    expect(await reloadEligible(t.mount().router)).toBe(owned);
    expect((await t.service().snapshot()).events).toEqual([event]);
    t.intact();
  });

test.each(['Abort', 'upload failure'])('unavailable peer publication stays intact through stale %s', async phase => {
  const t = await pair({ first: true });
  const { client, router } = t.mount();
  expect((await t.status(client)).status).toBe('uploaded');
  await t.preview(t.client).expect(200);
  await stopRelease(t);
  const before = [bytesAt(t.recordPath), bytesAt(t.lock)];
  const { readFileSync } = f.fs;
  let misses = 0;
  const missing = phase === 'upload failure';
  const read = jest.spyOn(f.fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file !== t.recordPath) return readFileSync(file, ...args);
    misses++;
    throw Object.assign(new Error('record unavailable'), { code: 'EIO' });
  });
  try {
    if (missing) f.fs.renameSync(t.uploadPath, `${t.uploadPath}.held`);
    await (missing ? t.preview(client) : t.abort(client)).expect(missing ? 410 : 409);
    expect(misses).toBeGreaterThan(0);
    await client.get(t.url).expect(409);
    await t.abort(client).expect(409);
  } finally {
    read.mockRestore();
    if (missing) f.fs.renameSync(`${t.uploadPath}.held`, t.uploadPath);
  }
  expect([bytesAt(t.recordPath), bytesAt(t.lock)]).toEqual(before);
  expect(await t.status(client)).toMatchObject({ status: 'applied', completion_pending: true });
  expect((await t.finish(client).expect(200)).body).toMatchObject({ additions: 1, idempotent_replay: true });
  expect([bytesAt(t.recordPath), bytesAt(t.lock)]).toEqual([before[0], null]);
  expect(await reloadEligible(router)).toBe(true);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

test('an unclassified upload needs fresh evidence after abandonment and remains cancellable once verified', async () => {
  let unavailable = false, checks = 0;
  const t = await pair({ first: true, overrides: { lifecycleRestoreHooks: {
    abandonRestore: async () => { unavailable = true; }
  } } });
  const { client } = t.mount();
  const before = bytesAt(t.recordPath);
  const { readFileSync } = f.fs;
  const read = jest.spyOn(f.fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file !== t.recordPath || !unavailable) return readFileSync(file, ...args);
    checks++;
    throw new Error('lost current record');
  });
  try { await t.abort(client).expect(409); } finally { read.mockRestore(); }
  expect(checks).toBeGreaterThan(0);
  expect(bytesAt(t.recordPath)).toEqual(before);
  t.intact();
  await t.abort(client).expect(200);
  expect((await t.status(client)).status).toBe('aborted');
  expect([bytesAt(t.recordPath), bytesAt(t.uploadPath), bytesAt(t.lock)]).toEqual([null, null, null]);
  t.untouched();
});

test('Abort cannot remove a peer publication that became unreadable during abandonment', async () => {
  let publication;
  const t = await pair({ first: true, overrides: { lifecycleRestoreHooks: { abandonRestore: async () => {
    await t.preview(t.client).expect(200);
    await stopRelease(t);
    publication = [bytesAt(t.recordPath), bytesAt(t.lock)];
  } } } });
  const { client } = t.mount();
  const { readFileSync } = f.fs;
  let unavailable = false;
  const read = jest.spyOn(f.fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file !== t.recordPath || !publication) return readFileSync(file, ...args);
    unavailable = true;
    throw new Error('peer publication unavailable');
  });
  try { await t.abort(client).expect(409); } finally { read.mockRestore(); }
  expect(unavailable).toBe(true);
  expect([bytesAt(t.recordPath), bytesAt(t.lock)]).toEqual(publication);
  expect((await t.status(client)).completion_pending).toBe(true);
  await t.finish(client).expect(200);
  expect([bytesAt(t.recordPath), bytesAt(t.lock)]).toEqual([publication[0], null]);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

test('a verified ordinary upload remains cancellable without touching another review', async () => {
  const sibling = await stage();
  const before = sibling.bytes();
  const { buffer } = await f.archiveFor({ files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{}') }] });
  const base = '/api/backup/restore/jobs';
  const { body: { id } } = await sibling.client.post(base).attach('archive', buffer, 'ordinary.zip').expect(201);
  const { client, router } = sibling.mount();
  const paths = restoreJobPaths(router.restoreStagingDir, id);
  expect((await client.get(`${base}/${id}`).expect(200)).body.status).toBe('uploaded');
  await client.post(`${base}/${id}/abort`).expect(200);
  expect((await client.get(`${base}/${id}`).expect(200)).body.status).toBe('aborted');
  expect([bytesAt(paths.recordPath), bytesAt(paths.uploadPath), sibling.bytes()]).toEqual([null, null, before]);
  expect(await reloadEligible(router)).toBe(true);
});

test('a stale upload cannot expire a renamed release; Finish preserves unrelated staging evidence', async () => {
  const t = await pair({ first: true });
  const stale = t.mount();
  await t.preview(t.client).expect(200);
  const release = await stopRelease(t, true);
  const before = [bytesAt(t.recordPath), bytesAt(t.uploadPath), bytesAt(release)];
  const other = `${t.lock}.releasing-unrelated-1`;
  f.fs.writeFileSync(other, 'unverified');
  const sibling = [...stale.router.restoreJobs.keys()].find(id => id !== t.id);
  const preserved = new Set([sibling]);
  const publications = preserveContinuityReleases(f.fs, stale.router.restoreStagingDir, preserved);
  expect(preserved).toEqual(new Set([sibling, t.id]));
  expect(publications).toEqual(new Map([[t.id, JSON.parse(before[0].toString('utf8'))]]));
  stale.router.restoreOperationInFlight.add(sibling);
  try { await stale.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
  finally { stale.router.restoreOperationInFlight.delete(sibling); }
  t.intact();
  expect([bytesAt(t.recordPath), bytesAt(t.uploadPath), bytesAt(release)]).toEqual(before);
  expect((await t.status(stale.client)).completion_pending).toBe(true);
  await t.finish(stale.client).expect(200);
  expect([bytesAt(release), bytesAt(other), bytesAt(t.recordPath)]).toEqual([null, Buffer.from('unverified'), before[0]]);
  expect(await reloadEligible(stale.router)).toBe(false);
  f.fs.unlinkSync(other);
  expect(await reloadEligible(stale.router)).toBe(true);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});

test.each(['interrupted', 'previewed'])('a stale %s view can only Finish the verified peer publication', async phase => {
  const t = await pair();
  if (phase === 'interrupted') acquireRestoreLock(t.lock, t.id);
  const { client, router } = t.mount();
  const live = router.restoreJobs.get(t.id);
  expect(live.status).toBe(phase);
  const release = await stopRelease(t, phase === 'previewed');
  const lock = phase === 'interrupted' ? t.lock : release;
  const snapshot = () => [t.recordPath, lock].map(bytesAt);
  const before = snapshot();
  const authority = f.path.join(f.notesDir, 'keeper-continuity', 'events.json');
  const inode = f.fs.statSync(authority).ino;
  const sibling = [...router.restoreJobs.keys()].find(id => id !== t.id);
  router.restoreOperationInFlight.add(sibling);
  try { await router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
  finally { router.restoreOperationInFlight.delete(sibling); }
  await t.abort(client).expect(409);
  f.fs.renameSync(t.uploadPath, `${t.uploadPath}.held`);
  try { await t.preview(client).expect(410); }
  finally { f.fs.renameSync(`${t.uploadPath}.held`, t.uploadPath); }
  expect(snapshot()).toEqual(before);
  const previous = live.status;
  router.restoreOperationInFlight.add(t.id);
  try {
    expect((await t.status(client)).status).toBe(previous);
    await t.finish(client).expect(409);
  } finally { router.restoreOperationInFlight.delete(t.id); }
  expect(await t.status(client)).toMatchObject({ status: 'applied', mode: 'additive', completion_pending: true,
    checkpoint_phase: 'publication', continuity_abort_allowed: false });
  expect([live.status, await reloadEligible(router), snapshot()]).toEqual([previous, false, before]);
  const record = JSON.parse(before[0]);
  f.fs.renameSync(t.recordPath, `${t.recordPath}.held`);
  try {
    expect((await t.status(client)).status).toBe(previous);
    await t.finish(client).expect(409);
  } finally { f.fs.renameSync(`${t.recordPath}.held`, t.recordPath); }
  writeRestoreJobRecord(t.recordPath, { ...record, createdAt: record.createdAt + 1 });
  await client.get(t.url).expect(409);
  await t.finish(client).expect(409);
  expect([live.status, bytesAt(lock)]).toEqual([previous, before[1]]);
  writeRestoreJobRecord(t.recordPath, record);
  expect((await t.finish(client).expect(200)).body).toEqual({ ...record.result, idempotent_replay: true });
  expect(snapshot()).toEqual([before[0], null]);
  expect(await reloadEligible(router)).toBe(true);
  expect(await reloadEligible(t.mount().router)).toBe(true);
  expect(f.fs.statSync(authority).ino).toBe(inode);
  expect((await t.service().snapshot()).events).toEqual([event]);
  t.intact();
});
