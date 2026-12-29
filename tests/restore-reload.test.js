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
  return { router, client: request(app) };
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

it('verifies only the matching settled cancellation with a newer preview still staged', async () => {
  const { client } = server();
  const job = await prepare(client, 1);
  const url = `${base}/${job.id}`;
  const check = (digest = job.sha256, mode = 'unknown') => client.get(url).set(header, encodeURIComponent(
    JSON.stringify([nonce, owner.id, 'primary', digest, mode])
  )).expect(200);
  expect((await check()).headers[header]).toBeUndefined();
  const cancelled = await client.post(`${url}/abort`).send({}).expect(200);
  expect(cancelled.body).toEqual({ id: job.id, status: 'aborted' });
  const replacement = await prepare(client, 2);
  const before = snapshot();
  const first = await check();
  expect(first.body).toMatchObject({ id: job.id, sha256: job.sha256, status: 'aborted',
    live_writes_performed: false, files_written_count: 0 });
  expect(first.headers[header]).toMatch(/^b{32}\.[0-9a-f]{64}$/);
  expect((await check()).headers[header]).toBe(first.headers[header]);
  expect((await check(replacement.sha256)).headers[header]).toBeUndefined();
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
