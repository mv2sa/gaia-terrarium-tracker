'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { createRestoreReloadGuard } = require('../lib/restore-job/reload');
const { ensureRestoreStagingDir, restoreLockPath, resolveRestoreStagingDir, restoreJobTtlMs } = require('../lib/restore-jobs');
const { sha256Hex } = require('../lib/archive-helper');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');
const { acquireFdFlock } = require('../lib/backup-retention-fences');
const { acquireRestoreLock, restoreJobPaths } = require('../lib/restore-jobs');

const { fs, path, request, notesDir, testDir, resetFixtures, cleanTestDir, loadRegistry,
  createBackupRouter, archiveFor, backupDeps } = createRoutesBackupFixtures('temp_restore_reload');
const base = '/api/backup/restore/jobs';
const stagingDir = resolveRestoreStagingDir({ notesDir, env: {} });
const lock = restoreLockPath(stagingDir);
const file = path.join(notesDir, 'primary/config.json');
const sibling = path.join(notesDir, 'camera-off/photos/excluded.jpg');
const missing = { id: crypto.randomUUID(), sha256: 'a'.repeat(64) };
const owner = { id: 'fixture-owner', role: 'owner' };
const session = { id: 'fixture-session' };
const header = 'x-restore-reload';
const nonce = 'b'.repeat(32);

beforeEach(resetFixtures);
afterAll(cleanTestDir);

function server(overrides = {}, actor = owner) {
  let epoch = 0;
  const readRegistryPublicationState = () => null;
  const readRegistrySnapshot = () => ({ registry: loadRegistry(), sha256: sha256Hex(Buffer.from(JSON.stringify(loadRegistry()))) });
  const recovery = createRegistryRestoreRecovery({ stagingDir, notesDir, readRegistryPublicationState, readRegistrySnapshot });
  const router = createBackupRouter(backupDeps({
    nowFn: Date.now,
    registryRestoreRecovery: recovery, readRegistryPublicationState, readRestoreRegistrySnapshot: readRegistrySnapshot,
    reportRestoreFence: { isBlocked: () => router.restoreBlocked(), epoch: () => epoch },
    ...overrides
  }));
  router.onRestoreMutation = () => { epoch++; };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.auth = { user: actor, session }; next(); });
  app.use(createAuthorizationGate());
  app.use(router);
  return { app, router, client: request(app) };
}

function snapshot() {
  return fs.readdirSync(testDir, { recursive: true }).sort().map(name => {
    const filename = path.join(testDir, name);
    const stat = fs.lstatSync(filename, { bigint: true });
    return [name, stat.ino, stat.mtimeNs, stat.isFile() ? sha256Hex(fs.readFileSync(filename)) : null];
  });
}

async function probe({ client }, job = missing, options = {}) {
  const before = snapshot();
  const response = await client.get(`${base}/${job.id}`).set(header, encodeURIComponent(JSON.stringify([
    nonce, options.actor ?? owner.id, options.scope ?? 'primary', job.sha256, 'overwrite'
  ]))).expect(404);
  expect(response.body).toEqual({ code: 'RESTORE_JOB_NOT_FOUND', error: 'Restore job not found.' });
  expect(response.headers['cache-control']).toContain('no-store');
  expect(snapshot()).toEqual(before);
  const stamp = response.headers[header];
  expect(stamp === undefined || /^b{32}\.[0-9a-f]{64}$/.test(stamp)).toBe(true);
  return stamp;
}

async function archive(value) {
  return archiveFor({ terrariums: [loadRegistry().terrariums[0]],
    files: [{ path: 'notes/primary/config.json', buffer: Buffer.from(JSON.stringify({ value })) }] });
}

async function prepare(client, value) {
  const { buffer } = await archive(value);
  const { body: job } = await client.post(base).attach('archive', buffer, 'synthetic.zip').expect(201);
  const { body } = await client.post(`${base}/${job.id}/preview`).send({}).expect(200);
  return { ...job, review_id: body.review_id };
}
function apply(client, { id, sha256, review_id }) {
  return client.post(`${base}/${id}/apply`).send({ mode: 'overwrite', sha256, review_id }).expect(200);
}

function liveFiles() {
  return [file, sibling, path.join(notesDir, 'terrariums.json')].map(name => {
    const stat = fs.statSync(name, { bigint: true });
    return [stat.ino, stat.mtimeNs, sha256Hex(fs.readFileSync(name))];
  });
}

it.each(['before rename', 'after rename', 'before unlink', 'final sync', 'lost unlink acknowledgement'])(
  'ordinary Finish settles only the verified original owner after %s', async fault => {
    const actor = server();
    const job = await prepare(actor.client, 96);
    const url = `${base}/${job.id}`;
    const renamed = `${lock}.releasing-${job.id}-${process.pid}`;
    const { renameSync, unlinkSync, fsyncSync } = fs;
    let removed = false, failed = false;
    const fail = () => { failed = true; throw new Error('synthetic release failure'); };
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (from === lock && fault === 'before rename') fail();
      renameSync(from, to);
      if (from === lock && fault === 'after rename') fail();
    });
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(name => {
      if (name === renamed && fault === 'before unlink') fail();
      unlinkSync(name);
      if (name === renamed) {
        removed = true;
        if (fault === 'lost unlink acknowledgement') fail();
      }
    });
    const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (removed && fault === 'final sync' && !failed && fs.fstatSync(fd).ino === fs.statSync(stagingDir).ino) fail();
      fsyncSync(fd);
    });
    let reply;
    try { reply = await apply(actor.client, job); }
    finally { rename.mockRestore(); unlink.mockRestore(); sync.mockRestore(); }
    expect(failed).toBe(true);
    expect(reply.body.persistence_warning.code).toBe('RESTORE_APPLY_PERSIST_FAILED');
    const { recordPath } = restoreJobPaths(stagingDir, job.id);
    const evidence = () => [liveFiles(), fs.readFileSync(recordPath), fs.statSync(recordPath).ino];
    const before = evidence();
    expect((await actor.client.get(url).expect(200)).body).toMatchObject({ status: 'applied', completion_pending: true });
    const peer = server();
    const finish = { sha256: job.sha256, mode: 'overwrite', completion_only: true };
    await peer.client.post(`${url}/apply`).send(finish).expect(409);
    await actor.client.post(`${url}/apply`).send({ ...finish, mode: 'additive' }).expect(409);
    await actor.client.post(`${url}/apply`).send({ ...finish, sha256: missing.sha256 }).expect(409);
    expect([actor.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([true, true]);
    expect(evidence()).toEqual(before);
    const refused = fault === 'lost unlink acknowledgement';
    const replay = await actor.client.post(`${url}/apply`).send({ ...finish, completion_only: fault !== 'before rename' }).expect(refused ? 409 : 200);
    expect(replay.body).toMatchObject(refused ? { code: 'RESTORE_JOB_ABORT_CONFLICT' } : { success: true, idempotent_replay: true });
    expect([actor.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([refused, refused]);
    expect(peer.router.restoreJobs.get(job.id).status).toBe(refused ? 'interrupted' : 'applied');
    expect(Boolean((await actor.client.get(url)).body.completion_pending)).toBe(refused);
    expect([fs.existsSync(lock), fs.existsSync(renamed), evidence()]).toEqual([false, false, before]);
  });

it('recovers a lock taken after review but before persisting the first mode, then accepts explicit Abort', async () => {
  const { client } = server();
  const { id, sha256 } = await prepare(client, 4);
  const url = `${base}/${id}`;
  const { recordPath, uploadPath } = restoreJobPaths(stagingDir, id);
  const before = liveFiles();
  expect(JSON.parse(fs.readFileSync(recordPath, 'utf8'))).toMatchObject({ id, status: 'previewed', mode: null });
  acquireRestoreLock(lock, id);
  const reopened = server();
  const held = snapshot();
  const { body } = await reopened.client.get(url).expect(200);
  expect(body).toMatchObject({ id, sha256, status: 'interrupted', mode: null, files_written_count: 0 });
  expect(body.cancel_required).toBeUndefined();
  expect(body.live_writes_performed).toBeUndefined();
  expect(reopened.router.restoreLockState.activeJobId).toBe(id);
  expect(snapshot()).toEqual(held);
  const result = await reopened.client.post(`${url}/abort`).send({}).expect(200);
  expect(result.body).toEqual({ id, status: 'aborted' });
  const status = await reopened.client.get(url).expect(200);
  expect(status.body).toMatchObject({ id, sha256, status: 'aborted', mode: null, files_written_count: 0 });
  expect(status.body.live_writes_performed).toBeUndefined();
  expect(reopened.router.restoreLockState.activeJobId).toBeNull();
  expect([recordPath, uploadPath, lock].map(p => fs.existsSync(p))).toEqual([false, false, false]);
  expect(liveFiles()).toEqual(before);
});

it('exposes applying, a pristine preflight failure and a fresh review still bound to overwrite', async () => {
  const read = backupDeps().readZipEntryBuffer;
  const observations = [];
  let applyingId;
  const { client, router } = server({
    async readZipEntryBuffer(source, name, options) {
      const bytes = await read(source, name, options);
      if (applyingId && name === 'notes/primary/config.json' && router.restoreJobs.get(applyingId)?.status === 'applying') {
        const { body } = await client.get(`${base}/${applyingId}`);
        observations.push({ body, locked: fs.existsSync(lock), live: liveFiles() });
        throw Object.assign(new Error('Synthetic preflight conflict'), { code: 'RESTORE_CONFLICT', fileConflicts: [name] });
      }
      return bytes;
    }
  });
  const job = await prepare(client, 5);
  const { id, sha256, review_id } = job;
  const url = `${base}/${id}`;
  const before = liveFiles();
  applyingId = id;
  const result = await client.post(`${url}/apply`).send({ sha256, review_id, mode: 'overwrite' });
  expect(observations).toEqual([{ body: expect.objectContaining({ id, sha256, status: 'applying',
    mode: 'overwrite', files_written_count: 0 }), locked: true, live: before }]);
  expect(observations[0].body.live_writes_performed).toBeUndefined();
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', job_id: id, live_writes_performed: false });
  const failed = await client.get(url).expect(200);
  expect(failed.body).toMatchObject({ id, sha256, status: 'failed', mode: 'overwrite', error: { code: 'RESTORE_CONFLICT' },
    files_written_count: 0, live_writes_performed: false });
  expect(fs.existsSync(lock)).toBe(false);
  const reviewed = await client.post(`${url}/preview`).send({}).expect(200);
  expect(reviewed.body).toMatchObject({ id, sha256, status: 'previewed', mode: 'overwrite' });
  const observer = await client.get(url).expect(200);
  expect(observer.body).toMatchObject({ id, sha256, status: 'previewed', mode: 'overwrite', error: null, files_written_count: 0 });
  expect(observer.body.live_writes_performed).toBeUndefined();
  expect(observer.body.preview).toBeUndefined();
  expect(observer.body.review_id).toBeUndefined();
  const changed = await client.post(`${url}/apply`).send({ sha256, review_id: reviewed.body.review_id, mode: 'additive' }).expect(409);
  expect(changed.body.code).toBe('RESTORE_JOB_MODE_MISMATCH');
  await client.post(`${url}/abort`).send({}).expect(200);
  expect(liveFiles()).toEqual(before);
});

it('confirms an actual cancellation by status after the Abort response is dropped', async () => {
  const { app, client } = server();
  const job = await prepare(client, 1);
  const url = `${base}/${job.id}`;
  const transport = express();
  const replies = [];
  transport.post(`${url}/abort`, (_req, res, next) => {
    // Drop the socket only once the real route has settled and tries to reply.
    res.json = body => {
      replies.push(body);
      res.destroy();
    };
    next();
  });
  transport.use(app);
  await expect(request(transport).post(`${url}/abort`).send({})).rejects.toThrow();
  expect(replies).toEqual([{ id: job.id, status: 'aborted' }]);
  const before = snapshot();
  const result = await client.get(url).expect(200);
  expect(result.body).toMatchObject({ id: job.id, sha256: job.sha256, status: 'aborted',
    live_writes_performed: false, files_written_count: 0 });
  expect(snapshot()).toEqual(before);
});

it('verifies only the matching settled cancellation with a newer preview still staged', async () => {
  const { client } = server();
  const job = await prepare(client, 1);
  const url = `${base}/${job.id}`;
  const check = (digest = job.sha256, mode = 'unknown', challenge = nonce) => client.get(url).set(header, encodeURIComponent(
    JSON.stringify([challenge, owner.id, 'primary', digest, mode])
  )).expect(200);
  expect((await check()).headers[header]).toBeUndefined();
  const cancelled = await client.post(`${url}/abort`).send({}).expect(200);
  expect(cancelled.body).toEqual({ id: job.id, status: 'aborted' });
  const replacement = await prepare(client, 2);
  const before = snapshot();
  const first = await check();
  expect(first.body).toMatchObject({ id: job.id, sha256: job.sha256, status: 'aborted', mode: null,
    live_writes_performed: false, files_written_count: 0 });
  expect(first.headers[header]).toMatch(/^b{32}\.[0-9a-f]{64}$/);
  expect((await check()).headers[header]).toBe(first.headers[header]);
  const fresh = 'c'.repeat(32);
  const second = await check(job.sha256, 'unknown', fresh);
  expect(second.body).toEqual(first.body);
  expect(second.headers[header]).toBe(fresh + first.headers[header].slice(32));
  expect((await check(replacement.sha256)).headers[header]).toBeUndefined();
  expect((await check(job.sha256, 'additive')).headers[header]).toBeUndefined();
  expect((await check(job.sha256, 'overwrite')).headers[header]).toBeUndefined();
  expect(snapshot()).toEqual(before);
  await apply(client, replacement);
  expect((await check()).headers[header]).not.toBe(first.headers[header]);
});

it.each([false, true])('retains unknown outcome across expiry, restart and a second restart (applied: %s)', async applied => {
  const instance = server();
  const { client, router } = instance;
  const job = await prepare(client, 1);
  const original = fs.readFileSync(file, 'utf8');
  const other = fs.readFileSync(sibling);
  if (applied) await apply(client, job);
  const current = await client.get(`${base}/${job.id}`).set(header, 'untrusted').expect(200);
  expect(current.headers[header]).toBeUndefined();
  await router.cleanupRestoreJobs(router.restoreJobs.get(job.id).createdAt + restoreJobTtlMs({}));
  const ordinary = await client.get(`${base}/${job.id}`).expect(404);
  expect(ordinary.headers[header]).toBeUndefined();
  let previous;
  for (const start of [() => instance, server, server]) {
    const mount = start();
    const proof = await probe(mount, job);
    expect(proof).toBeDefined();
    expect(proof).not.toBe(previous);
    expect(await probe(mount, job)).toBe(proof);
    previous = proof;
    expect(fs.readFileSync(file, 'utf8')).toBe(applied ? '{"value":1}' : original);
    expect(fs.readFileSync(sibling)).toEqual(other);
  }
});

it('withholds reload proof until the last writer settles even if another fails before mutation', async () => {
  ensureRestoreStagingDir(stagingDir);
  const guard = createRestoreReloadGuard({
    fs, notesDir, reportRestoreFence: { isBlocked: () => false, epoch: () => 0 },
    registryRestoreRecovery: { probe: () => null }, readRegistryPublicationState: () => null,
    readRestoreRegistrySnapshot: () => ({ registry: loadRegistry(), sha256: sha256Hex(Buffer.from(JSON.stringify(loadRegistry()))) })
  }, stagingDir, new Map());
  const req = { method: 'GET', params: { id: missing.id }, auth: { user: owner, session },
    get: () => encodeURIComponent(JSON.stringify([nonce, owner.id, 'primary', missing.sha256, 'overwrite'])) };
  async function inspect() {
    const headers = new Map();
    const respond = jest.fn();
    await guard.inspect(req, headers, { pending: new Set() }, new Set(), new Set(), respond);
    expect(respond).toHaveBeenCalledTimes(1);
    return headers.get('X-Restore-Reload');
  }
  const before = await inspect();
  expect(before).toBeDefined();
  const pending = Promise.withResolvers();
  const writer = guard.track(() => pending.promise)();
  try {
    await expect(guard.track(async () => { throw new Error('refused'); })()).rejects.toThrow('refused');
    expect(await inspect()).toBeUndefined();
  } finally {
    pending.resolve();
    await writer;
  }
  const after = await inspect();
  expect(after).toBeDefined();
  expect(after).not.toBe(before);
  expect(await inspect()).toBe(after);
});

it('invalidates an earlier check across complete staged, legacy and abort operations', async () => {
  const instance = server();
  const { client } = instance;
  const job = await prepare(client, 1);
  const before = await probe(instance);
  expect(before).toBeDefined();
  await apply(client, job);
  const staged = await probe(instance);
  expect(staged).toBeDefined();
  expect(staged).not.toBe(before);
  expect(JSON.parse(fs.readFileSync(file))).toEqual({ value: 1 });
  await client.post('/api/backup/restore/apply').send({
    archiveBase64: (await archive(2)).buffer.toString('base64'), mode: 'overwrite'
  }).expect(200);
  const legacy = await probe(instance);
  expect(legacy).toBeDefined();
  expect(legacy).not.toBe(staged);
  expect(JSON.parse(fs.readFileSync(file))).toEqual({ value: 2 });
  const other = await prepare(client, 3);
  await client.post(`${base}/${other.id}/abort`).expect(200);
  const cancelled = await probe(instance);
  expect(cancelled).toBeDefined();
  expect(cancelled).not.toBe(legacy);
  expect(JSON.parse(fs.readFileSync(file))).toEqual({ value: 2 });
});

it.each(['active', 'corrupt', 'cleanup', 'interrupted', 'validation', 'attempt', 'missing record owner',
  'pending completion', 'orphan repair', 'malformed repair', 'registry publication', 'missing verifier', 'probe error'])(
  'withholds proof despite an identical miss and ordinary fresh reads: %s', async reason => {
    const instance = server({
      ...(reason === 'registry publication' && { readRegistryPublicationState: () => ({ kind: 'generic' }) }),
      ...(reason === 'missing verifier' && { registryRestoreRecovery: undefined }),
      ...(reason === 'probe error' && { readRegistryPublicationState: () => { throw new Error('private'); } })
    });
    const { router } = instance;
    const id = crypto.randomUUID();
    if (reason === 'active') router.restoreLockState.activeJobId = id;
    if (reason === 'corrupt') fs.writeFileSync(lock, 'unreadable');
    if (reason === 'cleanup') router.restoreJobs.set(id, { id, status: 'applied', encryptedCleanupPending: {} });
    if (reason === 'pending completion') router.restoreJobs.set(id, { id, status: 'applied', completionPersistPending: true });
    if (reason === 'interrupted') router.restoreJobs.set(id, { id, status: 'interrupted' });
    if (reason === 'validation') router.restoreApplyInFlight.add(id);
    if (reason === 'attempt') fs.mkdirSync(path.join(stagingDir, 'restore-attempt-1-abcdef'));
    if (reason === 'missing record owner') fs.writeFileSync(path.join(stagingDir, `restore-job-${missing.id}.json`), '{}');
    if (reason.endsWith('repair')) {
      const dir = path.join(notesDir, 'unregistered-719', 'enclosure_baseline.json.restore-repair-journals');
      fs.mkdirSync(path.dirname(dir));
      if (reason === 'malformed repair') fs.writeFileSync(dir, 'bad');
      else { fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'unregistered-719.json'), '{}'); }
    }
    expect(loadRegistry().terrariums[0].id).toBe('primary');
    expect(JSON.parse(fs.readFileSync(file))).toEqual({ ok: true });
    expect(await probe(instance)).toBeUndefined();
    expect(await probe(instance)).toBeUndefined();
  });

it('requires current authorization, a fresh challenge and a registered explicit scope', async () => {
  const instance = server();
  const proof = await probe(instance);
  expect(proof).toBeDefined();
  expect(await probe(instance, missing, { actor: 'another-owner' })).toBeUndefined();
  expect(await probe(instance, missing, { scope: 'unknown' })).toBeUndefined();
  expect(await probe(instance, missing, { scope: 'camera-off' })).not.toBe(proof);
  expect(await probe(instance, { ...missing, sha256: 'd'.repeat(64) })).not.toBe(proof);
  const malformed = await instance.client.get(`${base}/${missing.id}`).set(header, 'bad').expect(404);
  expect(malformed.headers[header]).toBeUndefined();
  const denied = server({}, { ...owner, role: 'keeper' });
  await denied.client.get(`${base}/${missing.id}`).set(header, 'bad').expect(403);
});

it('requires the staging fence and detects a completed registry change across reads', async () => {
  const instance = server();
  const original = await probe(instance);
  expect(original).toBeDefined();
  const fd = fs.openSync(stagingDir, 'r');
  try {
    acquireFdFlock({ fd });
    expect(await probe(instance)).toBeUndefined();
  } finally { fs.closeSync(fd); }
  expect(await probe(instance)).toBe(original);
  const registry = loadRegistry();
  registry.terrariums[1].name = 'Edited elsewhere';
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  const changed = await probe(instance);
  expect(changed).toBeDefined();
  expect(changed).not.toBe(original);
});

it('completion-only replay after another tab finished preserves a newer edit through two restarts', async () => {
  const instance = server();
  const { client } = instance;
  const job = await prepare(client, 1);
  await apply(client, job);
  const newer = '{"value":"updated after the reply was lost"}';
  fs.writeFileSync(file, newer);
  const other = fs.readFileSync(sibling);
  for (const start of [() => instance, server, server]) {
    const mount = start();
    const status = await mount.client.get(`${base}/${job.id}`).expect(200);
    expect(status.body).toMatchObject({ id: job.id, sha256: job.sha256, mode: 'overwrite', status: 'applied' });
    expect(status.body.completion_pending).toBeUndefined();
    const result = await mount.client.post(`${base}/${job.id}/apply`)
      .send({ mode: 'overwrite', sha256: job.sha256, completion_only: true }).expect(200);
    expect(result.body).toMatchObject({ success: true, job_id: job.id, mode: 'overwrite', idempotent_replay: true });
    expect(result.body.persistence_warning).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe(newer);
    expect(fs.readFileSync(sibling)).toEqual(other);
  }
});

it.each(['abort', 'expiry'])('stale ordinary preview preserves the peer publication during %s', async action => {
  const origin = server();
  const job = await prepare(origin.client, 81);
  const neighbor = await prepare(origin.client, 82);
  const url = `${base}/${job.id}`;
  const { recordPath, uploadPath } = restoreJobPaths(stagingDir, job.id);
  const staged = target => Object.values(restoreJobPaths(stagingDir, target.id)).map(name =>
    [fs.statSync(name).ino, sha256Hex(fs.readFileSync(name))]);
  const untouched = staged(neighbor);
  const peer = server();
  const status = await peer.client.get(url).expect(200);
  expect(status.body).toMatchObject({ status: 'previewed', sha256: job.sha256 });
  const reply = await apply(peer.client, job);
  const durable = JSON.parse(fs.readFileSync(recordPath));
  expect(durable).toMatchObject({ status: 'applied', id: job.id, mode: 'overwrite', result: { success: true } });
  expect(reply.body.success).toBe(true);
  const published = snapshot();
  const stale = origin.router.restoreJobs.get(job.id);
  const denied = await origin.client.get(url).expect(409);
  expect(denied.body.live_writes_performed).toBeUndefined();
  await origin.client.post(`${url}/preview`).send({}).expect(409);
  await origin.client.post(`${url}/apply`).send({ sha256: job.sha256, review_id: job.review_id, mode: 'overwrite' }).expect(409);
  if (action === 'abort') {
    const abort = await origin.client.post(`${url}/abort`);
    expect(abort.status).toBe(409);
  } else {
    origin.router.restoreOperationInFlight.add(neighbor.id);
    try { await origin.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
    finally { origin.router.restoreOperationInFlight.delete(neighbor.id); }
    expect(origin.router.restoreJobs.get(job.id)).toBe(stale);
  }
  expect(snapshot()).toEqual(published);
  expect(stale.status).toBe('previewed');
  expect([sha256Hex(fs.readFileSync(uploadPath)), staged(neighbor)]).toEqual([job.sha256, untouched]);
  const current = server();
  const terminal = await current.client.get(url).expect(200);
  expect(terminal.body).toMatchObject({ status: 'applied', sha256: job.sha256 });
  expect(terminal.body.live_writes_performed).toBeUndefined();
  expect(JSON.parse(fs.readFileSync(recordPath))).toEqual(durable);
  expect(JSON.parse(fs.readFileSync(file))).toEqual({ value: 81 });
  await origin.client.post(`${base}/${neighbor.id}/abort`).expect(200);
  const cancelled = await origin.client.get(`${base}/${neighbor.id}`).expect(200);
  expect(cancelled.body.live_writes_performed).toBe(false);
  expect(JSON.parse(fs.readFileSync(recordPath))).toEqual(durable);
});

it.each(['before', 'after'])('failed ordinary diagnostic with a lost acknowledgment %s installation', async phase => {
  const instance = server();
  const job = await prepare(instance.client, 42);
  const url = `${base}/${job.id}`;
  const { recordPath, uploadPath } = restoreJobPaths(stagingDir, job.id);
  const previous = JSON.parse(fs.readFileSync(recordPath));
  const before = liveFiles();
  fs.unlinkSync(uploadPath);
  const { renameSync } = fs;
  let attempted = false;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to !== recordPath) return renameSync(from, to);
    attempted = true;
    if (phase === 'after') renameSync(from, to);
    throw new Error('synthetic diagnostic failure');
  });
  try { await instance.client.post(`${url}/preview`).expect(410); }
  finally { rename.mockRestore(); }
  const durable = JSON.parse(fs.readFileSync(recordPath));
  const held = snapshot();
  const response = await instance.client.get(url).expect(200);
  expect([attempted, response.body.status, response.body.live_writes_performed])
    .toEqual([true, 'failed', phase === 'after' ? false : undefined]);
  expect(durable).toEqual(phase === 'after' ? { ...previous, status: 'failed', error: response.body.error } : previous);
  expect(snapshot()).toEqual(held);
  await instance.client.post(`${url}/abort`).expect(200);
  expect([fs.existsSync(recordPath), liveFiles()]).toEqual([false, before]);
});

it('one peer Apply admission revokes fresh-upload evidence even when it stops before writing', async () => {
  const origin = server();
  const job = await prepare(origin.client, 72);
  const peer = server({ acquireRestoreFenceFn: async () => { throw new Error('synthetic staging unavailable'); } });
  const before = snapshot();
  const url = `${base}/${job.id}`;
  await peer.client.post(`${url}/apply`).send({ mode: 'overwrite', sha256: job.sha256, review_id: job.review_id }).expect(503);
  expect(snapshot()).toEqual(before);
  const current = await origin.client.get(url).expect(200);
  expect(current.body.status).toBe('previewed');
  await origin.client.post(`${url}/abort`).expect(200);
  const status = await origin.client.get(url).expect(200);
  expect(status.body.status).toBe('aborted');
  expect(status.body.live_writes_performed).toBeUndefined();
});

it('a direct config restore on a peer invalidates the read-only bracket across its full lifetime', async () => {
  const observer = server();
  const arrived = Promise.withResolvers();
  const pause = Promise.withResolvers();
  const { acquireRestoreStagingSharedFenceAsync } = require('../lib/backup-retention-fences');
  const writer = server({ crypto, async acquireRestoreFenceFn(options) {
    arrived.resolve();
    await pause.promise;
    return acquireRestoreStagingSharedFenceAsync(options);
  } });
  const before = await probe(observer);
  expect(before).toBeDefined();
  const initial = liveFiles();
  const buffer = (await archive(97)).buffer;
  const request = writer.client.post('/api/backup/restore/apply').send({
    archiveBase64: buffer.toString('base64'), mode: 'overwrite'
  }).expect(200).then(response => response.body);
  try {
    await Promise.race([arrived.promise, request]);
    expect(await probe(observer)).toBeUndefined();
    expect(await probe(server())).toBeUndefined();
    expect(await probe(writer)).toBeUndefined();
    await observer.client.post('/api/backup/restore/apply').send({ mode: 'invalid' }).expect(400);
    expect([await probe(observer), liveFiles()]).toEqual([undefined, initial]);
  } finally { pause.resolve(); }
  await request;
  const after = await probe(observer);
  expect(after).toBeDefined();
  expect(after).not.toBe(before);
  expect(await probe(observer)).toBe(after);
  const remounted = server();
  const fresh = await probe(remounted);
  expect(fresh).toBeDefined();
  expect(fresh).not.toBe(after);
  expect(await probe(remounted)).toBe(fresh);
  expect(JSON.parse(fs.readFileSync(file))).toEqual({ value: 97 });
  expect(liveFiles()[1]).toEqual(initial[1]);
  expect(loadRegistry().terrariums.map(item => item.id)).toContain('camera-off');
});

it('a completed writer between read-only probes changes only its own staging generation', async () => {
  const observer = server();
  const peer = server();
  const before = await probe(observer);
  expect(before).toBeDefined();
  const independent = path.join(testDir, 'another-private-staging');
  ensureRestoreStagingDir(independent);
  const guard = createRestoreReloadGuard({ fs }, independent, new Map());
  await guard.track(async () => {})();
  expect(await probe(observer)).toBe(before);
  const initial = snapshot();
  await peer.client.post('/api/backup/restore/apply').send({ mode: 'invalid' }).expect(400);
  expect(snapshot()).toEqual(initial);
  const next = await probe(observer);
  expect(next).toBeDefined();
  expect(next).not.toBe(before);
  expect(await probe(observer)).toBe(next);
  await peer.router.cleanupRestoreJobs();
  const cleaned = await probe(observer);
  expect(cleaned).toBeDefined();
  expect(cleaned).not.toBe(next);
  expect(await probe(observer)).toBe(cleaned);
});

it.each(['settled', 'removal failure', 'changed owner'])('ordinary swept cancellation requires matching evidence: %s', async phase => {
  const origin = server();
  const job = await prepare(origin.client, 81);
  const neighbor = await prepare(origin.client, 82);
  const url = `${base}/${job.id}`;
  const paths = restoreJobPaths(stagingDir, job.id);
  const staged = id => Object.values(restoreJobPaths(stagingDir, id)).map(name =>
    fs.existsSync(name) ? [fs.statSync(name).ino, sha256Hex(fs.readFileSync(name))] : null);
  const before = [liveFiles(), staged(neighbor.id)];
  acquireRestoreLock(lock, job.id);
  const actor = server();
  const peer = server();
  const changed = server();
  const independent = server();
  changed.router.restoreJobs.get(job.id).createdAt++;
  independent.router.restoreLockState.activeJobId = neighbor.id;
  const observer = peer.router.restoreJobs.get(job.id);
  expect([observer.status, peer.router.restoreLockState.activeJobId]).toEqual(['interrupted', job.id]);
  if (phase === 'changed owner') {
    fs.renameSync(lock, `${lock}.original`);
    fs.copyFileSync(`${lock}.original`, lock);
  }
  const held = snapshot();
  const prior = staged(job.id);
  const { unlinkSync } = fs;
  let attempts = 0;
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(name => {
    if (name === paths.recordPath) {
      attempts++;
      if (phase === 'removal failure') throw new Error('synthetic record removal failure');
    }
    return unlinkSync(name);
  });
  const settled = phase === 'settled';
  try { await actor.client.post(`${url}/abort`).expect(settled ? 200 : 409); }
  finally { unlink.mockRestore(); }
  expect([attempts, fs.existsSync(lock), snapshot().length === held.length])
    .toEqual(phase === 'changed owner' ? [0, true, true] : [1, false, false]);
  expect(staged(job.id)).toEqual(settled ? [null, null] : prior.map((v, i) =>
    phase === 'removal failure' && Object.values(paths)[i] === paths.uploadPath ? null : v));
  expect([observer.status, peer.router.restoreLockState.activeJobId, peer.router.restoreBlocked()])
    .toEqual(settled ? ['aborted', null, false] : ['interrupted', job.id, true]);
  expect([changed.router.restoreJobs.get(job.id).status, changed.router.restoreLockState.activeJobId,
    independent.router.restoreLockState.activeJobId]).toEqual(['interrupted', job.id, neighbor.id]);
  const status = await peer.client.get(url).expect(200);
  expect(status.body.status).toBe(observer.status);
  expect(status.body.live_writes_performed).toBeUndefined();
  expect([liveFiles(), staged(neighbor.id)]).toEqual(before);
  peer.router.restoreOperationInFlight.add(neighbor.id);
  try { await peer.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
  finally { peer.router.restoreOperationInFlight.delete(neighbor.id); }
  expect(peer.router.restoreJobs.has(job.id)).toBe(!settled);
  expect([liveFiles(), staged(neighbor.id)]).toEqual(before);
});

it.each(['lock', 'record'])('an acknowledged cancellation retries only removal after restoring the original %s', async kind => {
  const origin = server();
  const job = await prepare(origin.client, 91);
  const { recordPath, uploadPath } = restoreJobPaths(stagingDir, job.id);
  const url = `${base}/${job.id}/abort`;
  const before = liveFiles();
  acquireRestoreLock(lock, job.id);
  const actor = server();
  const peer = server();
  const { unlinkSync, renameSync } = fs;
  let releases = 0;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from === lock) releases++;
    return renameSync(from, to);
  });
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(name => {
    if (name === recordPath) throw new Error('synthetic removal outage');
    return unlinkSync(name);
  });
  try {
    try { await actor.client.post(url).expect(409); } finally { unlink.mockRestore(); }
    expect([fs.existsSync(lock), fs.existsSync(uploadPath), fs.existsSync(recordPath), peer.router.restoreBlocked()])
      .toEqual([false, false, true, true]);
    const parked = `${recordPath}.parked`;
    if (kind === 'record') { renameSync(recordPath, parked); fs.copyFileSync(parked, recordPath); }
    else acquireRestoreLock(lock, job.id);
    const held = snapshot();
    await actor.client.post(url).expect(409);
    expect(snapshot()).toEqual(held);
    if (kind === 'record') renameSync(parked, recordPath);
    else unlinkSync(lock);
    const reopened = server();
    await actor.client.post(url).expect(200);
    expect([reopened.router.restoreBlocked(), peer.router.restoreBlocked(), actor.router.restoreBlocked()]).toEqual([false, false, false]);
    expect([releases, fs.existsSync(recordPath), liveFiles()]).toEqual([1, false, before]);
    expect(peer.router.restoreJobs.get(job.id).status).toBe('aborted');
  } finally { rename.mockRestore(); }
});

it.each(['Abort', 'Resume'])('ordinary %s requires the original swept owner across mounts', async action => {
  const origin = server();
  const job = await prepare(origin.client, 92);
  const url = `${base}/${job.id}`;
  const act = client => action === 'Abort' ? client.post(`${url}/abort`) : client.post(`${url}/apply`)
    .send({ sha256: job.sha256, review_id: job.review_id, mode: 'overwrite' });
  acquireRestoreLock(lock, job.id);
  const actor = server();
  const peer = server();
  const original = snapshot();
  await act(origin.client).expect(409);
  expect(snapshot()).toEqual(original);
  fs.renameSync(lock, `${lock}.parked`);
  fs.copyFileSync(`${lock}.parked`, lock);
  const changed = server();
  const held = snapshot();
  await act(actor.client).expect(409);
  await act(changed.client).expect(409);
  await act(origin.client).expect(409);
  expect(snapshot()).toEqual(held);
  fs.renameSync(`${lock}.parked`, lock);
  await act(actor.client).expect(200);
  expect([fs.existsSync(lock), actor.router.restoreBlocked(), peer.router.restoreBlocked(), changed.router.restoreBlocked()])
    .toEqual([false, false, false, true]);
  expect(peer.router.restoreJobs.get(job.id).status).toBe(action === 'Abort' ? 'aborted' : 'applied');
});

it.each(['applied', 'failed'])('ordinary %s settlement follows only an unchanged swept checkpoint', async outcome => {
  const read = backupDeps().readZipEntryBuffer;
  let job, observers;
  const actor = server({ async readZipEntryBuffer(source, name, options) {
    const bytes = await read(source, name, options);
    if (job && !observers && name === 'notes/primary/config.json' && actor.router.restoreJobs.get(job.id).status === 'applying') {
      observers = [server(), server(), server()].map(m => m.router);
      observers[1].restoreJobs.get(job.id).createdAt++;
      observers[2].restoreLockState.activeJobId = missing.id;
      if (outcome === 'failed') throw Object.assign(new Error('synthetic conflict'), { code: 'RESTORE_CONFLICT', fileConflicts: [name] });
    }
    return bytes;
  } });
  job = await prepare(actor.client, 93);
  const url = `${base}/${job.id}`;
  const before = liveFiles();
  await actor.client.post(`${url}/apply`).send({ sha256: job.sha256, review_id: job.review_id, mode: 'overwrite' })
    .expect(outcome === 'applied' ? 200 : 409);
  const saved = JSON.parse(fs.readFileSync(restoreJobPaths(stagingDir, job.id).recordPath));
  expect([saved.status, fs.existsSync(lock), observers[0].restoreJobs.get(job.id)]).toEqual([outcome, false, saved]);
  expect(observers.map(router => router.restoreLockState.activeJobId)).toEqual([null, job.id, missing.id]);
  expect(observers.map(router => router.restoreBlocked())).toEqual([false, true, true]);
  expect(observers[1].restoreJobs.get(job.id).status).toBe('interrupted');
  const current = liveFiles()[0];
  expect([typeof current[0], typeof current[1]]).toEqual(['bigint', 'bigint']);
  expect(current).toEqual(outcome === 'failed' ? before[0] :
    [expect.anything(), expect.anything(), sha256Hex(Buffer.from('{"value":93}'))]);
});

it('ordinary interrupted checkpoints retain the exclusive creator across lock replacement', async () => {
  let writes = 0;
  const actor = server({ writeFileAtomic(target, content) {
    if (++writes === 2) throw Object.assign(new Error('synthetic full disk'), { code: 'ENOSPC' });
    fs.writeFileSync(target, content);
  } });
  const { buffer } = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: ['config', 'second'].map(name =>
    ({ path: `notes/primary/${name}.json`, buffer: Buffer.from('{"value":94}') })) });
  const { body: job } = await actor.client.post(base).attach('archive', buffer, 'synthetic.zip').expect(201);
  const url = `${base}/${job.id}`;
  const review = await actor.client.post(`${url}/preview`).expect(200);
  const resume = api => api.post(`${url}/apply`).send({ sha256: job.sha256, mode: 'overwrite', review_id: review.body.review_id });
  await resume(actor.client).expect(500);
  expect(actor.router.restoreJobs.get(job.id).filesWritten).toEqual(['notes/primary/config.json']);
  const first = liveFiles();
  const second = path.join(notesDir, 'primary', 'second.json');
  expect(fs.existsSync(second)).toBe(false);
  fs.renameSync(lock, `${lock}.parked`);
  fs.copyFileSync(`${lock}.parked`, lock);
  const changed = server();
  const held = snapshot();
  await resume(actor.client).expect(409);
  await changed.client.post(`${url}/abort`).expect(409);
  expect(snapshot()).toEqual(held);
  fs.renameSync(`${lock}.parked`, lock);
  await resume(actor.client).expect(200);
  expect(liveFiles().slice(0, 2)).toEqual(first.slice(0, 2));
  expect(sha256Hex(fs.readFileSync(second))).toBe(sha256Hex(Buffer.from('{"value":94}')));
  expect([writes, fs.existsSync(lock)]).toEqual([3, false]);
});

it('an untracked ordinary preview cannot mutate or expire an enrolled record', async () => {
  const actor = server();
  const job = await prepare(actor.client, 95);
  const stale = server();
  const stub = { ...stale.router.restoreJobs.get(job.id) };
  stale.router.restoreJobs.set(job.id, stub);
  const url = `${base}/${job.id}`;
  const held = snapshot();
  await stale.client.post(`${url}/apply`).send({ sha256: job.sha256, review_id: job.review_id, mode: 'overwrite' }).expect(409);
  await stale.client.post(`${url}/preview`).expect(409);
  await stale.client.post(`${url}/abort`).expect(409);
  await stale.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
  expect([snapshot(), stale.router.restoreJobs.get(job.id)]).toEqual([held, stub]);
  await apply(actor.client, job);
  const published = snapshot();
  await stale.client.post(`${url}/abort`).expect(409);
  await stale.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
  expect([snapshot(), stub.status, fs.existsSync(lock)]).toEqual([published, 'previewed', false]);
});
