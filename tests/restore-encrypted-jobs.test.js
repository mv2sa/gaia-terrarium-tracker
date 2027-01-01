'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createEncryptedFixture, sha256 } = require('./helpers/blue-whale-c06b-fixture');
const { restoreJobPaths, restoreLockPath, acquireRestoreLock, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { createRegistryService } = require('../lib/services/registry');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { EventEmitter } = require('events');
const { loadPinnedNativeZip } = require('../lib/backup-encrypted-zip');
const { createZipBuffer, listZipEntries } = require('../lib/archive-helper');
const { writeFileAtomicFromStream: rawWriteFileAtomicFromStream } = require('../lib/atomic-write');
const { fs, path, testDir, notesDir, resetFixtures, cleanTestDir, mountedBackup, archiveFor, buildRestorePreview: buildPlainPreview } =
  createRoutesBackupFixtures('c06b-encrypted-jobs');
let fixture;
beforeEach(async () => {
  resetFixtures();
  const source = path.join(testDir, 'generated-source'); fs.mkdirSync(source, { mode: 0o700 });
  fixture = await createEncryptedFixture(source, { photoBytes: 64 });
});
afterEach(() => jest.restoreAllMocks());
afterAll(cleanTestDir);

async function upload(client, file = fixture.options.archivePath) {
  const response = await client.post('/api/backup/restore/jobs').attach('archive', file);
  expect(response.status).toBe(201);
  return response.body;
}
const preview = (client, job, passphrase = fixture.passphrase) => client.post(`/api/backup/restore/jobs/${job.id}/preview`)
  .send(passphrase === undefined ? {} : { passphrase });
const apply = (client, job, passphrase = fixture.passphrase) => client.post(`/api/backup/restore/jobs/${job.id}/apply`)
  .send({ sha256: job.sha256, mode: 'additive', ...(passphrase === null ? {} : { passphrase }) });
const attempts = router => fs.readdirSync(router.restoreStagingDir).filter(name => name.startsWith('restore-attempt-'));

test('real upload -> authenticated preview -> confirmed apply; terminal replay needs no material', async () => {
  const { client, router, deps } = mountedBackup();
  const job = await upload(client);
  const missing = await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
  expect(missing.status).toBe(400); expect(missing.body.code).toBe('RESTORE_PASSPHRASE_REQUIRED');
  expect(router.restoreJobs.get(job.id).status).toBe('uploaded');
  const viewed = await preview(client, job);
  expect(viewed.status).toBe(200); expect(viewed.body).toMatchObject({ encrypted: true, requires_passphrase: true });
  expect(attempts(router)).toEqual([]);
  const recordPath = restoreJobPaths(router.restoreStagingDir, job.id).recordPath;
  const record = fs.readFileSync(recordPath, 'utf8');
  expect(record).not.toContain(fixture.passphrase); expect(record).not.toContain('encrypted-restore-dataset');
  const noKeyCache = await client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({});
  expect(noKeyCache.body.code).toBe('RESTORE_PASSPHRASE_REQUIRED');
  expect(fs.readFileSync(recordPath, 'utf8')).toBe(record);
  const noKeyApply = await apply(client, job, null);
  expect(noKeyApply.body.code).toBe('RESTORE_PASSPHRASE_REQUIRED');
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
  const wrongConfirmation = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: 'a'.repeat(64), passphrase: fixture.passphrase });
  expect(wrongConfirmation.status).toBe(409);
  const applied = await apply(client, job);
  expect(applied.status).toBe(200); expect(applied.body.success).toBe(true);
  expect(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json'))).toEqual(fixture.known.get('notes/habitat/config.json'));
  expect(fs.readFileSync(path.join(notesDir, 'habitat', 'photos', 'generated.jpg'))).toEqual(fixture.known.get('notes/habitat/photos/generated.jpg'));
  expect(attempts(router)).toEqual([]); expect(router.restoreApplyInFlight.size).toBe(0);
  const replay = await apply(client, job, null);
  expect(replay.status).toBe(200); expect(replay.body.idempotent_replay).toBe(true);
  const status = await client.get(`/api/backup/restore/jobs/${job.id}`);
  expect(status.body.requires_passphrase).toBe(false);
  expect(JSON.stringify(deps.logger.error.mock.calls)).not.toContain(fixture.passphrase);
  expect(fs.readFileSync(recordPath, 'utf8')).not.toContain(fixture.passphrase);
}, 15000);

test('checkpointed interruption survives restart; missing/wrong material preserves lock and original journal', async () => {
  let written = 0;
  const first = mountedBackup({
    writeFileAtomic(file, bytes) {
      if (++written === 2) throw Object.assign(new Error('generated disk-full fault'), { code: 'ENOSPC' });
      fs.writeFileSync(file, bytes);
    },
    async writeFileAtomicFromStream(file, readable, opts) {
      const fault = ++written === 2;
      const injectedFs = fault ? {
        ...fs,
        writeSync(...args) {
          throw Object.assign(new Error('generated disk-full fault'), { code: 'ENOSPC' });
        }
      } : fs;
      return rawWriteFileAtomicFromStream(injectedFs, file, readable, opts);
    }
  });
  const job = await upload(first.client);
  expect((await preview(first.client, job)).status).toBe(200);
  const failed = await apply(first.client, job);
  expect(failed.status).toBe(500); expect(failed.body.code).toBe('RESTORE_DISK_FULL');
  expect(first.router.restoreJobs.get(job.id).status).toBe('interrupted');
  expect(first.router.restoreJobs.get(job.id).filesWritten.length).toBe(1);
  expect(attempts(first.router)).toEqual([]);
  const { client, router } = mountedBackup();
  const recordPath = restoreJobPaths(router.restoreStagingDir, job.id).recordPath;
  const record = fs.readFileSync(recordPath, 'utf8');
  const lock = fs.readFileSync(restoreLockPath(router.restoreStagingDir), 'utf8');
  for (const material of [null, 'independent wrong material']) {
    const response = await apply(client, job, material);
    expect(response.status).toBe(400);
    expect(router.restoreJobs.get(job.id).status).toBe('interrupted');
    expect(fs.readFileSync(recordPath, 'utf8')).toBe(record);
    expect(fs.readFileSync(restoreLockPath(router.restoreStagingDir), 'utf8')).toBe(lock);
  }
  const resumed = await apply(client, job);
  expect(resumed.status).toBe(200); expect(resumed.body.success).toBe(true);
  expect(router.restoreJobs.get(job.id).status).toBe('applied');
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
  expect(attempts(router)).toEqual([]);
}, 15000);

test('late authentication damage uses its own upload hash and causes zero target or registry mutation', async () => {
  const bytes = fs.readFileSync(fixture.options.archivePath), signature = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let next = bytes.indexOf(signature), last = next;
  while (next >= 0) { last = next; next = bytes.indexOf(signature, next + 4); }
  const payload = last + 30 + bytes.readUInt16LE(last + 26) + bytes.readUInt16LE(last + 28); bytes[payload + 18] ^= 1;
  const damaged = path.join(testDir, 'damaged.zip'); fs.writeFileSync(damaged, bytes);
  const { client, router } = mountedBackup(); const before = fs.readFileSync(path.join(notesDir, 'terrariums.json'));
  const job = await upload(client, damaged); expect(job.sha256).toBe(sha256(bytes));
  const response = await preview(client, job);
  expect(response.status).toBe(400); expect(response.body.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(fs.readFileSync(path.join(notesDir, 'terrariums.json'))).toEqual(before);
  expect(fs.existsSync(path.join(notesDir, 'habitat'))).toBe(false);
  expect(attempts(router)).toEqual([]);
}, 15000);

test('a replaced ciphertext is refused before mutation and a key is not needed to abort', async () => {
  const { client, router } = mountedBackup(); const job = await upload(client);
  expect((await preview(client, job)).status).toBe(200);
  fs.appendFileSync(restoreJobPaths(router.restoreStagingDir, job.id).uploadPath, 'replaced');
  const response = await apply(client, job);
  expect(response.status).toBe(409); expect(response.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
  expect(fs.existsSync(path.join(notesDir, 'habitat'))).toBe(false);
  const aborted = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
  expect(aborted.status).toBe(200); expect(attempts(router)).toEqual([]);
}, 15000);

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function directRequest(job) {
  const req = new EventEmitter(); req.params = { id: job.id };
  req.body = { sha256: job.sha256, mode: 'additive', passphrase: fixture.passphrase };
  const res = new EventEmitter(); res.statusCode = 200;
  res.status = code => { res.statusCode = code; return res; };
  res.json = body => { res.body = body; res.writableEnded = true; return res; };
  return { req, res };
}
function applyHandler(router) {
  return router.stack.find(layer => layer.route?.path === '/api/backup/restore/jobs/:id/apply').route.stack.at(-1).handle;
}
async function mutateGeneratedRegistry(mutator) {
  const file = path.join(notesDir, 'terrariums.json'), temporary = `${file}.generated.tmp`;
  const next = await mutator(JSON.parse(fs.readFileSync(file, 'utf8')));
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
  return next;
}

test('abort claims exclusion while awaiting locks; preview/apply cannot open a competing source', async () => {
  const entered = deferred(), release = deferred();
  const { client, router } = mountedBackup({ lifecycleRestoreHooks: {
    withRestoreLocks: async (_options, callback) => { entered.resolve(); await release.promise; return callback({ baselineLocksHeld: new Set() }); }
  } });
  const job = await upload(client); expect((await preview(client, job)).status).toBe(200);
  const aborting = client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({}).then(value => value);
  await entered.promise;
  let result;
  try {
    expect(router.restoreOperationInFlight.has(job.id)).toBe(true);
    expect(router.restoreApplyInFlight.has(job.id)).toBe(false);
    expect((await preview(client, job)).body.code).toBe('RESTORE_JOB_APPLY_IN_PROGRESS');
    expect((await apply(client, job)).body.code).toBe('RESTORE_JOB_APPLY_IN_PROGRESS');
    expect(attempts(router)).toEqual([]);
  } finally { release.resolve(); result = await aborting; }
  expect(result.status).toBe(200);
}, 15000);

test('active decryption fences abort and TTL until the preview has settled', async () => {
  const entered = deferred(), release = deferred(), zip = loadPinnedNativeZip();
  const original = zip.ZipReader.prototype.getEntriesGenerator;
  let first = true;
  jest.spyOn(zip.ZipReader.prototype, 'getEntriesGenerator').mockImplementation(async function* () {
    for await (const entry of original.call(this)) {
      if (first) {
        first = false; const read = entry.getData.bind(entry);
        entry.getData = async (...args) => { entered.resolve(); await release.promise; return read(...args); };
      }
      yield entry;
    }
  });
  const { client, router } = mountedBackup(), job = await upload(client);
  const viewing = preview(client, job).then(value => value); await entered.promise;
  let result;
  try {
    expect(router.restoreOperationInFlight.has(job.id)).toBe(true);
    expect(router.restoreApplyInFlight.has(job.id)).toBe(false);
    expect(router.restoreBlocked()).toBe(false);
    expect((await client.post(`/api/backup/restore/jobs/${job.id}/abort`)).body.code).toBe('RESTORE_JOB_ABORT_CONFLICT');
    await router.cleanupRestoreJobs(1e9);
    expect(fs.existsSync(restoreJobPaths(router.restoreStagingDir, job.id).uploadPath)).toBe(true);
  } finally { release.resolve(); result = await viewing; }
  expect(result.status).toBe(200); expect(attempts(router)).toEqual([]);
}, 15000);

test('a plain read-only preview protects its upload without blocking care and overview availability', async () => {
  const entered = deferred(), release = deferred();
  const { client, router } = mountedBackup({ buildRestorePreview: async options => {
    entered.resolve(); await release.promise; return buildPlainPreview(options);
  } });
  const plain = await archiveFor({ files: [], terrariums: [] }), file = path.join(testDir, 'plain-preview.zip');
  fs.writeFileSync(file, plain.buffer);
  const job = await upload(client, file), viewing = client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({}).then(value => value);
  await entered.promise; let result;
  try {
    expect(router.restoreOperationInFlight.has(job.id)).toBe(true);
    expect(router.restoreApplyInFlight.has(job.id)).toBe(false);
    expect(router.restoreBlocked()).toBe(false);
    await router.cleanupRestoreJobs(1e9);
    expect(fs.existsSync(restoreJobPaths(router.restoreStagingDir, job.id).uploadPath)).toBe(true);
  } finally { release.resolve(); result = await viewing; }
  expect(result.status).toBe(200); expect(router.restoreOperationInFlight.size).toBe(0);
}, 15000);

test.each([
  ['preview', 'swap'], ['apply', 'swap'], ['preview', 'missing'], ['apply', 'missing']
])('post-authentication %s identity failure (%s) preserves the interrupted journal', async (operation, failure) => {
  let writes = 0;
  const { client, router } = mountedBackup({
    writeFileAtomic(file, bytes) {
      if (++writes === 2) throw Object.assign(new Error('generated full disk'), { code: 'ENOSPC' });
      fs.writeFileSync(file, bytes);
    },
    async writeFileAtomicFromStream(file, readable, opts) {
      const fault = ++writes === 2;
      const injectedFs = fault ? {
        ...fs,
        writeSync(...args) {
          throw Object.assign(new Error('generated full disk'), { code: 'ENOSPC' });
        }
      } : fs;
      return rawWriteFileAtomicFromStream(injectedFs, file, readable, opts);
    }
  });
  const job = await upload(client); expect((await preview(client, job)).status).toBe(200);
  expect((await apply(client, job)).status).toBe(500);
  const paths = restoreJobPaths(router.restoreStagingDir, job.id);
  const before = fs.readFileSync(paths.recordPath), lock = fs.readFileSync(restoreLockPath(router.restoreStagingDir));
  const zip = loadPinnedNativeZip(), close = zip.ZipReader.prototype.close; let swap = true;
  jest.spyOn(zip.ZipReader.prototype, 'close').mockImplementation(async function () {
    await close.call(this);
    if (swap) {
      swap = false;
      if (failure === 'missing') fs.unlinkSync(paths.uploadPath);
      else fs.appendFileSync(paths.uploadPath, 'generated source swap');
    }
  });
  const result = await (operation === 'preview' ? preview(client, job) : apply(client, job));
  expect(result.status).toBe(failure === 'missing' ? 410 : 409);
  expect(result.body.code).toBe(failure === 'missing' ? 'RESTORE_JOB_UPLOAD_MISSING' : 'RESTORE_JOB_HASH_MISMATCH');
  expect(router.restoreJobs.get(job.id).status).toBe('interrupted');
  expect(fs.readFileSync(paths.recordPath)).toEqual(before); expect(fs.readFileSync(restoreLockPath(router.restoreStagingDir))).toEqual(lock);
}, 15000);

test('cancel while waiting for mutation locks admits no target or registry write', async () => {
  const entered = deferred(), release = deferred(), writes = jest.fn(), streamWrites = jest.fn();
  const { client, router } = mountedBackup({ writeFileAtomic: writes, writeFileAtomicFromStream: streamWrites, lifecycleRestoreHooks: {
    withRestoreLocks: async (_options, callback) => { entered.resolve(); await release.promise; return callback({ baselineLocksHeld: new Set() }); }
  } });
  const job = await upload(client); expect((await preview(client, job)).status).toBe(200);
  const before = fs.readFileSync(path.join(notesDir, 'terrariums.json'));
  const { req, res } = directRequest(job), running = applyHandler(router)(req, res); await entered.promise;
  try {
    expect(router.restoreApplyInFlight.has(job.id)).toBe(true);
    expect(router.restoreBlocked()).toBe(true);
    expect((await preview(client, job)).body.code).toBe('RESTORE_JOB_APPLY_IN_PROGRESS');
  } finally { req.emit('aborted'); release.resolve(); await running; }
  expect(res.statusCode).toBe(500); expect(writes).not.toHaveBeenCalled(); expect(streamWrites).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(notesDir, 'terrariums.json'))).toEqual(before);
  expect(fs.existsSync(path.join(notesDir, 'habitat'))).toBe(false); expect(attempts(router)).toEqual([]);
}, 15000);

test('cancel following a completed file retains its checkpoint and supports a fresh-key resume', async () => {
  let req, writes = 0;
  const onWriteCompleted = () => {
    if (++writes === 1) req.emit('aborted');
  };
  const { client, router } = mountedBackup({ fs: { ...fs, linkSync(from, to) {
    fs.linkSync(from, to);
    // Completing a staged sibling is not a live write. Interrupt only after
    // the first reviewed destination has actually been published.
    if (to.startsWith(notesDir + path.sep)) onWriteCompleted();
  } } });
  const job = await upload(client); expect((await preview(client, job)).status).toBe(200);
  const direct = directRequest(job); req = direct.req;
  await applyHandler(router)(req, direct.res);
  expect(direct.res.statusCode).toBe(500); expect(router.restoreJobs.get(job.id).status).toBe('interrupted');
  expect(router.restoreJobs.get(job.id).filesWritten).toHaveLength(1);
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
  expect((await apply(client, job)).status).toBe(200);
}, 15000);

test('quiescent cleanup failure retains its TTL association, then reconciles without changing applied state', async () => {
  let blocked = false;
  const { client, router } = mountedBackup({ fs: { ...fs, rmdirSync(file) {
    if (blocked && path.basename(file).startsWith('restore-attempt-')) throw new Error('generated permission refusal');
    return fs.rmdirSync(file);
  } } });
  const job = await upload(client); expect((await preview(client, job)).status).toBe(200);
  blocked = true;
  const applied = await apply(client, job); expect(applied.status).toBe(200); expect(applied.body.success).toBe(true);
  expect(applied.body.cleanup_warning.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
  await router.cleanupRestoreJobs(1e9); expect(router.restoreJobs.has(job.id)).toBe(true);
  blocked = false; await router.cleanupRestoreJobs(1000);
  expect(router.restoreJobs.get(job.id).status).toBe('applied'); expect(router.restoreJobs.get(job.id).encryptedCleanupPending).toBeUndefined();
  expect(attempts(router)).toEqual([]);
  await router.cleanupRestoreJobs(1e9); expect(router.restoreJobs.has(job.id)).toBe(false);
}, 15000);

test('typed abort retains its exact lock until real encrypted attempt cleanup reconciles', async () => {
  let blocked = true;
  const stagingDir = path.join(testDir, 'typed-encrypted-staging');
  const registryFile = path.join(notesDir, 'terrariums.json');
  const service = createRegistryService({
    fs, path, notesDir, registryFile, publicDir: path.join(testDir, 'public'),
    writeFileAtomic: (file, bytes) => fs.writeFileSync(file, bytes)
  });
  const recovery = createRegistryRestoreRecovery({
    stagingDir, notesDir, fsImpl: fs,
    readRegistryPublicationState: service.readRegistryPublicationState,
    readRegistrySnapshot: service.readRestoreRegistrySnapshot
  });
  service.setRestoreRegistryMutationFence(() => {
    if (recovery.probe()) throw Object.assign(new Error('Typed restore is active'), { code: 'REGISTRY_PUBLICATION_PENDING' });
  });
  const { client, router } = mountedBackup({
    restoreStagingDir: stagingDir,
    fs: { ...fs, rmdirSync(file) {
      if (blocked && path.basename(file).startsWith('restore-attempt-')) throw new Error('generated permission refusal');
      return fs.rmdirSync(file);
    } },
    registryRestoreRecovery: recovery,
    mutateRestoreRegistryDurably: service.mutateRestoreRegistryDurably,
    resumeRestoreRegistryPublication: service.resumeRestoreRegistryPublication,
    verifyCompletedRestoreRegistryPublication: service.verifyCompletedRestoreRegistryPublication
  });
  const job = await upload(client);
  const viewed = await preview(client, job);
  expect(viewed.status).toBe(200);
  expect(attempts(router)).toHaveLength(1);
  const state = router.restoreJobs.get(job.id);
  expect(state.encryptedCleanupPending).toMatchObject({ code: 'RESTORE_DATASET_CLEANUP_FAILED',
    attempts: [{ name: attempts(router)[0], quiescent: true }] });

  // Model the exact no-effect typed crash state after the genuine encrypted preview hold.
  const lockPath = restoreLockPath(stagingDir);
  const lock = acquireRestoreLock(lockPath, job.id);
  state.status = 'interrupted';
  state.mode = 'additive';
  state.registryRestoreAuth = { version: 1, lockToken: lock.token, mode: 'additive' };
  router.restoreLockState.activeJobId = job.id;
  const { recordPath, uploadPath } = restoreJobPaths(stagingDir, job.id);
  writeRestoreJobRecord(recordPath, state);
  expect(recovery.probe()).toMatchObject({ jobId: job.id, lockToken: lock.token, binding: null, pending: null, receipt: null });
  const recordBefore = fs.readFileSync(recordPath);
  const lockBefore = fs.readFileSync(lockPath);
  const uploadBefore = fs.readFileSync(uploadPath);
  const attemptName = attempts(router)[0];
  const attemptRoot = path.join(stagingDir, attemptName);
  const ownerPath = path.join(attemptRoot, '.restore-attempt-owner.json');
  const ownerBefore = fs.readFileSync(ownerPath);
  const registryBefore = fs.readFileSync(registryFile);

  const refused = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
  expect(refused.status).toBe(409);
  expect(refused.body.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
  expect(state.status).toBe('interrupted');
  expect(state.registryRestoreAbort).toBeUndefined();
  expect(fs.readFileSync(recordPath)).toEqual(recordBefore);
  expect(fs.readFileSync(lockPath)).toEqual(lockBefore);
  expect(fs.readFileSync(uploadPath)).toEqual(uploadBefore);
  expect(fs.readFileSync(ownerPath)).toEqual(ownerBefore);
  expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
  expect(attempts(router)).toEqual([attemptName]);
  expect(recovery.probe()).toMatchObject({ jobId: job.id, lockToken: lock.token, binding: null });

  blocked = false;
  const verifyAbortTerminal = jest.spyOn(recovery, 'verifyAbortTerminal');
  const aborted = await client.post(`/api/backup/restore/jobs/${job.id}/abort`).send({});
  expect(aborted.status).toBe(200);
  expect(aborted.body.status).toBe('aborted');
  expect(verifyAbortTerminal).toHaveReturnedWith(true);
  expect(verifyAbortTerminal.mock.calls.some(([_record, owner]) => owner.jobId === job.id && owner.token === lock.token)).toBe(true);
  expect(attempts(router)).toEqual([]);
  expect(state.encryptedCleanupPending).toBeUndefined();
  expect(state.status).toBe('aborted');
  expect(fs.existsSync(lockPath)).toBe(false);
  expect(router.restoreLockState.activeJobId).toBeNull();
  expect(fs.readFileSync(uploadPath)).toEqual(uploadBefore);
  expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
}, 15000);

test.each(['traversal', 'entry-size'])('plain validation errors retain the legacy typed client refusal: %s', async mode => {
  const plain = await createZipBuffer([{ name: 'safe.txt', buffer: Buffer.from('known') }]);
  const bytes = Buffer.from(plain.buffer);
  if (mode === 'traversal') {
    for (let offset = bytes.indexOf('safe.txt'); offset >= 0; offset = bytes.indexOf('safe.txt', offset + 8)) bytes.write('../x.txt', offset);
  } else {
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); bytes.writeUInt32LE(50 * 1024 * 1024 + 1, central + 24);
  }
  const file = path.join(testDir, 'plain-invalid.zip'); fs.writeFileSync(file, bytes);
  const baseline = await listZipEntries(file, { limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024,
    maxTotalBytes: 512 * 1024 * 1024 } }).catch(error => error);
  expect(baseline.name).toBe('ArchiveValidationError');
  const { client } = mountedBackup(), job = await upload(client, file), result = await preview(client, job);
  expect(result.status).toBe(baseline.status || 400); expect(result.body.code).toBe(baseline.code);
}, 15000);

test('authority-aware interrupted resume uses a separate file-backed comparison store and retains epochs', async () => {
  const source = path.join(testDir, 'baseline-source'); fs.mkdirSync(source, { mode: 0o700 });
  fixture = await createEncryptedFixture(source, { baseline: true, photoBytes: 64 });
  let written = 0;
  const first = mountedBackup({
    evergreenCutover: { baseline_migration: true },
    mutateRegistryDurably: mutateGeneratedRegistry,
    writeFileAtomic(file, bytes) {
      if (++written === 2) throw Object.assign(new Error('generated checkpoint failure'), { code: 'ENOSPC' });
      fs.writeFileSync(file, bytes);
    },
    async writeFileAtomicFromStream(file, readable, opts) {
      const fault = ++written === 2;
      const injectedFs = fault ? {
        ...fs,
        writeSync(...args) {
          throw Object.assign(new Error('generated checkpoint failure'), { code: 'ENOSPC' });
        }
      } : fs;
      return rawWriteFileAtomicFromStream(injectedFs, file, readable, opts);
    }
  });
  const job = await upload(first.client); expect((await preview(first.client, job)).status).toBe(200);
  const interrupted = await apply(first.client, job); expect(interrupted.status).toBe(500);
  expect(interrupted.body.code).toBe('RESTORE_DISK_FULL');
  const epochs = { ...first.router.restoreJobs.get(job.id).restoredEpochs };
  expect(typeof epochs.habitat).toBe('string');
  let inspected = false, restarted;
  restarted = mountedBackup({ evergreenCutover: { baseline_migration: true }, mutateRegistryDurably: mutateGeneratedRegistry, lifecycleRestoreHooks: {
    withRestoreLocks: async (_options, callback) => {
      const attempt = path.join(restarted.router.restoreStagingDir, attempts(restarted.router)[0]);
      const roots = fs.readdirSync(attempt).filter(name => name.startsWith('prepared-'));
      expect(roots).toHaveLength(2);
      const counts = roots.map(name => fs.readdirSync(path.join(attempt, name)).length).sort((a, b) => a - b);
      expect({ counts, input: fixture.result.manifest.files.map(file => file.path),
        checkpoints: restarted.router.restoreJobs.get(job.id).filesWritten }).toEqual(expect.objectContaining({ counts: [2, 3] }));
      inspected = true;
      return callback({ baselineLocksHeld: new Set() });
    }
  } });
  const resumed = await apply(restarted.client, job);
  expect({ status: resumed.status, code: resumed.body.code, error: resumed.body.error,
    diagnostics: restarted.deps.logger.error.mock.calls }).toEqual(expect.objectContaining({ status: 200 }));
  expect(inspected).toBe(true);
  expect(restarted.router.restoreJobs.get(job.id).restoredEpochs).toEqual(epochs);
  expect(fs.readFileSync(path.join(notesDir, 'habitat', 'photos', 'generated.jpg'))).toEqual(fixture.known.get('notes/habitat/photos/generated.jpg'));
  expect(attempts(restarted.router)).toEqual([]);
}, 15000);

test.each(['registry', 'epoch'])('a transient prepared %s getter failure stops publication rather than falling back', async phase => {
  const source = path.join(testDir, 'projection-source'); fs.mkdirSync(source, { mode: 0o700 });
  fixture = await createEncryptedFixture(source, { baseline: true, photoBytes: 64 });
  const prepared = require('../lib/restore-prepared-dataset'), create = prepared.createPreparedRestoreDataset;
  let enabled = true, failures = 0;
  jest.spyOn(prepared, 'createPreparedRestoreDataset').mockImplementation(async options => {
    const store = await create(options), replace = store.replace;
    store.replace = async (...args) => {
      const entry = await replace(...args), get = Object.getOwnPropertyDescriptor(entry, 'buffer').get;
      let reads = 0;
      Object.defineProperty(entry, 'buffer', { enumerable: false, configurable: true, get() {
        if (enabled && entry.name.endsWith('enclosure_baseline.json') && ++reads === (phase === 'registry' ? 1 : 2)) {
          failures += 1; throw Object.assign(new Error('Prepared data read failed.'), { code: 'RESTORE_DATASET_IO_FAILED' });
        }
        return get.call(entry);
      } });
      return entry;
    };
    return store;
  });
  const mutation = jest.fn(mutateGeneratedRegistry);
  const { client, router } = mountedBackup({ evergreenCutover: { baseline_migration: true }, mutateRegistryDurably: mutation });
  const job = await upload(client); expect((await preview(client, job)).status).toBe(200);
  const before = fs.readFileSync(path.join(notesDir, 'terrariums.json'));
  const response = await apply(client, job);
  expect(response.status).toBe(500); expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED'); expect(failures).toBe(1);
  expect(mutation).not.toHaveBeenCalled(); expect(fs.readFileSync(path.join(notesDir, 'terrariums.json'))).toEqual(before);
  expect(fs.existsSync(path.join(notesDir, 'habitat'))).toBe(false);
  const state = router.restoreJobs.get(job.id);
  expect(state.status).toBe('interrupted'); expect(state.filesWritten).toEqual([]);
  if (phase === 'registry') expect(state.registryPlan).toBeUndefined();
  else expect(JSON.parse(fs.readFileSync(restoreLockPath(router.restoreStagingDir))).jobId).toBe(job.id);
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
  enabled = false; expect((await apply(client, job)).status).toBe(200);
}, 15000);

test('authenticated selective rejection masks validation details and leaves ordinary Cancel, TTL and retry usable', async () => {
  const { client, router } = mountedBackup({ nowFn: Date.now, evergreenCutover: { baseline_migration: true } });
  const dir = router.restoreStagingDir;
  const jobs = [];
  const error = { code: 'BASELINE_MISSING', message: 'Failed to preview restore archive.' };
  for (const action of ['cancel', 'expire', 'retry']) {
    const job = await upload(client);
    const url = `/api/backup/restore/jobs/${job.id}`;
    const { recordPath, uploadPath } = restoreJobPaths(dir, job.id);
    const before = JSON.parse(fs.readFileSync(recordPath));
    const rejected = await preview(client, job).expect(400);
    expect(rejected.body).toEqual({ code: error.code, error: error.message });
    const saved = { ...before, status: 'failed', error };
    expect(JSON.parse(fs.readFileSync(recordPath))).toEqual(saved);
    expect(router.restoreJobs.get(job.id)).toEqual(saved);
    const status = (await client.get(url).expect(200)).body;
    expect(status).toMatchObject({ status: 'failed', error, files_written_count: 0, live_writes_performed: false });
    expect([status.encrypted, status.requires_passphrase, attempts(router)]).toEqual([undefined, undefined, []]);
    expect(sha256(fs.readFileSync(uploadPath))).toBe(job.sha256);
    jobs.push({ job, action, url, recordPath, uploadPath, status });
  }
  const [cancel, expire, retry] = jobs;
  await client.post(`${cancel.url}/abort`).send({}).expect(200);
  const next = mountedBackup({ nowFn: Date.now });
  expect((await next.client.get(expire.url).expect(200)).body).toEqual(expire.status);
  next.router.restoreOperationInFlight.add(retry.job.id);
  try { await next.router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
  finally { next.router.restoreOperationInFlight.delete(retry.job.id); }
  await next.client.get(expire.url).expect(404);
  for (const item of [cancel, expire]) expect([item.recordPath, item.uploadPath].some(file => fs.existsSync(file))).toBe(false);
  expect(fs.existsSync(restoreLockPath(dir))).toBe(false);
  const reviewed = await preview(next.client, retry.job).expect(200);
  expect(reviewed.body.encrypted).toBe(true);
  expect(JSON.parse(fs.readFileSync(retry.recordPath)).encryption.mode).toBe('aes-256-zip');
  expect((await apply(next.client, retry.job).expect(200)).body.success).toBe(true);
  expect(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json'))).toEqual(fixture.known.get('notes/habitat/config.json'));
}, 15000);

async function selectiveArchive(encrypted) {
  if (encrypted) return fixture.options.archivePath;
  const archive = await require('../lib/backup-export').createBackupArchive({
    notesDir: fixture.notesDir, registry: fixture.registry, selection: { terrariums: ['habitat'], categories: ['core'] }
  });
  const file = path.join(testDir, 'synthetic-selective.zip');
  fs.writeFileSync(file, archive.buffer);
  return file;
}

async function lostReview(recordPath, phase, action) {
  const { renameSync, fsyncSync, readFileSync } = fs;
  const dir = fs.statSync(path.dirname(recordPath));
  let installed, missed = false, failed = false;
  const fault = () => Object.assign(new Error('synthetic persistence failure'), { code: 'EIO' });
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === recordPath && phase === 'before' && !failed) { failed = true; throw fault(); }
    renameSync(from, to);
    if (to === recordPath) installed = readFileSync(to);
  });
  const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const stat = fs.fstatSync(fd);
    if (installed && !failed && stat.dev === dir.dev && stat.ino === dir.ino) { failed = true; throw fault(); }
    return fsyncSync(fd);
  });
  const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file === recordPath && failed && phase === 'readback') { missed = true; throw fault(); }
    return readFileSync(file, ...args);
  });
  let reply;
  try { reply = await action(); } finally { read.mockRestore(); sync.mockRestore(); rename.mockRestore(); }
  expect([failed, missed, reply.status, reply.body.code]).toEqual([true, phase === 'readback', 500, 'RESTORE_PREVIEW_FAILED']);
  expect(fs.readFileSync(recordPath)).toEqual(installed);
  return installed;
}

test.each([true, false].flatMap(encrypted => ['before', 'installed', 'readback'].map(phase => [encrypted, phase])))(
  'selective encrypted=%s review failure %s: status, refusal, Abort, expiry and renewed Apply', async (encrypted, phase) => {
    const file = await selectiveArchive(encrypted);
    const { client, router } = mountedBackup({ nowFn: Date.now });
    const dir = router.restoreStagingDir;
    const material = encrypted ? { passphrase: fixture.passphrase } : {};
    const items = [];
    for (const action of ['abort', 'expire', 'retry']) {
      const job = await upload(client, file);
      const url = `/api/backup/restore/jobs/${job.id}`;
      const { recordPath, uploadPath } = restoreJobPaths(dir, job.id);
      const review = () => client.post(`${url}/preview`).send(material);
      const bytes = await lostReview(recordPath, phase, review);
      const record = JSON.parse(bytes);
      const installed = phase !== 'before';
      expect([record.status, Boolean(record.selectivePlan), Boolean(record.encryption), attempts(router)])
        .toEqual([installed ? 'previewed' : 'failed', installed, installed && encrypted, []]);
      expect(bytes.toString()).not.toContain(fixture.passphrase);
      const live = router.restoreJobs.get(job.id);
      const previous = JSON.stringify(live);
      if (phase === 'readback') {
        writeRestoreJobRecord(recordPath, { ...record, createdAt: record.createdAt + 1 });
        const contrary = fs.readFileSync(recordPath);
        await client.get(url).expect(409);
        await client.post(`${url}/abort`).send({}).expect(409);
        await review().expect(409);
        expect(fs.readFileSync(recordPath)).toEqual(contrary);
        writeRestoreJobRecord(recordPath, record);
      } else expect(live.status).toBe(record.status);
      const status = (await client.get(url).expect(200)).body;
      expect([status.status, status.encrypted, JSON.stringify(live), sha256(fs.readFileSync(uploadPath))])
        .toEqual([record.status, installed && encrypted ? true : undefined, previous, job.sha256]);
      expect(fs.readFileSync(recordPath)).toEqual(bytes);
      items.push({ action, url, job, review, recordPath, uploadPath });
    }
    const [abort, expire, retry] = items;
    await client.post(`${abort.url}/abort`).send({}).expect(200);
    router.restoreOperationInFlight.add(retry.job.id);
    try { await router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
    finally { router.restoreOperationInFlight.delete(retry.job.id); }
    await client.get(expire.url).expect(404);
    for (const row of [abort, expire]) expect([row.uploadPath, row.recordPath].some(p => fs.existsSync(p))).toBe(false);
    const reviewed = await retry.review().expect(200);
    const body = { mode: 'additive', sha256: retry.job.sha256, review_id: reviewed.body.review_id };
    if (encrypted) await client.post(`${retry.url}/apply`).send(body).expect(400);
    else await client.post(`${retry.url}/apply`).send({ ...body, sha256: '0'.repeat(64) }).expect(409);
    const applied = await client.post(`${retry.url}/apply`).send({ ...body, ...material }).expect(200);
    expect(applied.body.success).toBe(true);
    expect(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json'))).toEqual(fixture.known.get('notes/habitat/config.json'));
    expect([attempts(router), fs.existsSync(restoreLockPath(dir)), fs.readdirSync(dir).filter(n => n.endsWith('.tmp'))])
      .toEqual([[], false, []]);
  }, 30000);

function originalAuthorization(job) {
  const keys = ['careFileSnapshots', 'baselineJsonSnapshots', 'observationBaselines'];
  const originals = keys.map(key => job[key]);
  const saved = JSON.stringify(originals);
  const review = job.reviewId;
  return () => {
    expect(review).toBeTruthy();
    expect(job.reviewId).toBe(review);
    keys.forEach((key, index) => {
      expect(originals[index]).toBeDefined();
      expect(job[key]).toBe(originals[index]);
    });
    expect(JSON.stringify(originals)).toBe(saved);
  };
}

async function checkInterruptedPredecessor({ recordPath, lock, review, client, url, body }) {
  const previous = JSON.parse(fs.readFileSync(recordPath));
  const otherStatus = previous.status === 'applying' ? 'previewed' : 'applying';
  writeRestoreJobRecord(recordPath, { ...previous, status: otherStatus });
  const changed = fs.readFileSync(recordPath);
  await review().expect(500);
  await client.get(url).expect(409);
  await client.post(`${url}/apply`).send(body).expect(409);
  expect(fs.readFileSync(recordPath)).toEqual(changed);
  writeRestoreJobRecord(recordPath, previous);
  const saved = fs.readFileSync(recordPath);
  const original = `${lock}.original`;
  fs.renameSync(lock, original);
  fs.copyFileSync(original, lock);
  try {
    await client.get(url).expect(409);
    await review().expect(409);
    expect(fs.readFileSync(recordPath)).toEqual(saved);
  } finally { fs.renameSync(original, lock); }
  const { renameSync } = fs;
  let failed = false;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === recordPath) { failed = true; throw new Error('synthetic pre-install fault'); }
    return renameSync(from, to);
  });
  try { await review().expect(500); } finally { rename.mockRestore(); }
  expect(failed).toBe(true);
  expect(fs.readFileSync(recordPath)).toEqual(saved);
  expect((await client.get(url).expect(200)).body.status).toBe('interrupted');
}

async function checkInterruptedReadback({ recordPath, durable, client, url, body }) {
  writeRestoreJobRecord(recordPath, { ...durable, observationBaselines: { changed: true } });
  const contrary = fs.readFileSync(recordPath);
  await client.get(url).expect(409);
  await client.post(`${url}/apply`).send(body).expect(409);
  expect(fs.readFileSync(recordPath)).toEqual(contrary);
  writeRestoreJobRecord(recordPath, durable);
}

test.each([true, false].flatMap(encrypted => ['success', 'installed', 'readback'].map(phase => [encrypted, phase])))(
  'locked selective rebuild encrypted=%s acknowledgement=%s retains authorization through explicit Resume', async (encrypted, phase) => {
    const file = await selectiveArchive(encrypted);
    const first = mountedBackup({ nowFn: Date.now });
    const dir = first.router.restoreStagingDir;
    const job = await upload(first.client, file);
    const sibling = await upload(first.client, file);
    const siblingPaths = restoreJobPaths(dir, sibling.id);
    const siblingBytes = () => [siblingPaths.recordPath, siblingPaths.uploadPath].map(p => sha256(fs.readFileSync(p)));
    const untouched = siblingBytes();
    const { recordPath, uploadPath } = restoreJobPaths(dir, job.id);
    const url = `/api/backup/restore/jobs/${job.id}`;
    const material = encrypted ? { passphrase: fixture.passphrase } : {};
    const initial = () => first.client.post(`${url}/preview`).send(material);
    await initial().expect(200);
    const sameReview = originalAuthorization(first.router.restoreJobs.get(job.id));
    await initial().expect(200);
    sameReview();

    // Model an older incomplete review, then exercise the actual startup
    // projection with a real private lock and no file checkpoints.
    const previous = JSON.parse(fs.readFileSync(recordPath));
    delete previous.selectivePlan;
    delete previous.selectivePublicPreview;
    if (phase === 'success') Object.assign(previous, { status: 'applying', mode: 'additive' });
    writeRestoreJobRecord(recordPath, previous);
    const lock = restoreLockPath(dir);
    acquireRestoreLock(lock, job.id);
    const held = fs.readFileSync(lock);
    const { client, router } = mountedBackup({ nowFn: Date.now });
    const live = router.restoreJobs.get(job.id);
    expect(live).toEqual({ ...previous, status: 'interrupted' });
    const verify = originalAuthorization(live);
    const review = () => client.post(`${url}/preview`).send(material);
    const body = { ...material, mode: 'additive', sha256: job.sha256, review_id: live.reviewId };
    if (phase === 'success') await checkInterruptedPredecessor({ recordPath, lock, review, client, url, body });
    if (encrypted) await client.post(`${url}/preview`).send({}).expect(400);
    else await client.post(`${url}/apply`).send({ ...body, sha256: '0'.repeat(64) }).expect(409);
    verify();
    if (phase === 'success') expect((await review().expect(200)).body.review_id).toBe(previous.reviewId);
    else expect(JSON.parse(await lostReview(recordPath, phase, review)).reviewId).toBe(previous.reviewId);
    verify();
    const installed = fs.readFileSync(recordPath);
    const durable = JSON.parse(installed);
    expect(durable).toMatchObject({ status: 'interrupted', reviewId: previous.reviewId, filesWritten: [] });
    expect([Boolean(durable.selectivePlan), Boolean(durable.selectivePublicPreview)]).toEqual([true, true]);
    expect(installed.toString()).not.toContain(fixture.passphrase);
    expect(Boolean(live.selectivePlan)).toBe(phase !== 'readback');
    const beforeGet = JSON.stringify(live);
    if (phase === 'readback') await checkInterruptedReadback({ recordPath, durable, client, url, body });
    const status = (await client.get(url).expect(200)).body;
    expect(status).toMatchObject({ status: 'interrupted', restore_scope: 'selective', recovery_required: true });
    expect(status.cancel_required).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain(fixture.passphrase);
    expect(JSON.stringify(live)).toBe(beforeGet);
    expect(fs.readFileSync(recordPath)).toEqual(installed);
    const stale = await client.post(`${url}/apply`).send({ ...body, review_id: 'stale' }).expect(409);
    expect(stale.body.code).toBe('RESTORE_REVIEW_CHANGED');
    expect(live.selectivePlan).toEqual(durable.selectivePlan);
    verify();
    expect(fs.readFileSync(lock)).toEqual(held);
    expect(sha256(fs.readFileSync(uploadPath))).toBe(job.sha256);
    expect(siblingBytes()).toEqual(untouched);
    const resumed = await client.post(`${url}/apply`).send(body).expect(200);
    expect(resumed.body).toMatchObject({ success: true, archive_scope: 'selective', job_id: job.id });
    expect(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json'))).toEqual(fixture.known.get('notes/habitat/config.json'));
    expect([live.status, attempts(router), fs.existsSync(lock)]).toEqual(['applied', [], false]);
    expect(siblingBytes()).toEqual(untouched);
    verify();
  }, 30000);

test.each(['accounting', 'cleanup'])('early encrypted %s warnings require the original uploaded record', async phase => {
  let retain = true;
  const backupKeys = { async withRestoreMaterial(_req, _binding, _use, settlement) {
    settlement.onAccountingUncertain();
    throw Object.assign(new Error('synthetic accounting unavailable'), { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
  } };
  const { client, router } = mountedBackup({ nowFn: Date.now, backupKeys, fs: { ...fs, rmdirSync(file) {
    if (retain && path.basename(file).startsWith('restore-attempt-')) throw new Error('synthetic pending cleanup');
    fs.rmdirSync(file);
  } } });
  const dir = router.restoreStagingDir;
  const first = await upload(client);
  const second = await upload(client);
  const request = job => phase === 'accounting'
    ? client.post(`/api/backup/restore/jobs/${job.id}/preview`).send({})
    : preview(client, job, 'synthetic incorrect material');
  const warning = phase === 'accounting' ? 'keyAccountingWarning' : 'encryptedCleanupPending';
  const reply = await request(first);
  expect(reply.status).toBe(phase === 'accounting' ? 503 : 400);
  const firstPath = restoreJobPaths(dir, first.id).recordPath;
  expect(JSON.parse(fs.readFileSync(firstPath))[warning]).toBeDefined();
  const peer = mountedBackup({ nowFn: Date.now });
  await preview(peer.client, second).expect(200);
  const { recordPath, uploadPath } = restoreJobPaths(dir, second.id);
  const evidence = () => [fs.statSync(recordPath).ino, fs.readFileSync(recordPath), sha256(fs.readFileSync(uploadPath))];
  const saved = evidence();
  expect((await request(second)).status).toBe(reply.status);
  expect(router.restoreJobs.get(second.id)[warning]).toBeDefined();
  expect(evidence()).toEqual(saved);
  retain = false;
  await router.cleanupRestoreJobs();
  expect([attempts(router), evidence()]).toEqual([[], saved]);
  await client.post(`/api/backup/restore/jobs/${second.id}/abort`).expect(409);
  expect(evidence()).toEqual(saved);
  expect((await apply(peer.client, second).expect(200)).body.success).toBe(true);
  expect(fs.readFileSync(path.join(notesDir, 'habitat', 'config.json'))).toEqual(fixture.known.get('notes/habitat/config.json'));
  expect(fs.existsSync(restoreLockPath(dir))).toBe(false);
}, 30000);

test.each(['complete', 'rename', 'unlink', 'sync'])('encrypted settlement retires only its exact projection after %s', async phase => {
  const mount = () => mountedBackup({ nowFn: Date.now });
  const origin = mount();
  const job = await upload(origin.client);
  const sibling = await upload(origin.client);
  await preview(origin.client, job).expect(200);
  const dir = origin.router.restoreStagingDir;
  const url = `/api/backup/restore/jobs/${job.id}`;
  const { recordPath } = restoreJobPaths(dir, job.id);
  const lock = restoreLockPath(dir);
  const renamed = `${lock}.releasing-${job.id}-${process.pid}`;
  const siblingPath = restoreJobPaths(dir, sibling.id).recordPath;
  const untouched = fs.readFileSync(siblingPath);
  const { renameSync, unlinkSync, fsyncSync } = fs;
  let mirror, changed, installed, removed = false;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    renameSync(from, to);
    if (to === renamed && phase === 'rename') throw new Error('synthetic rename acknowledgement');
    if (to !== recordPath || installed) return;
    const record = JSON.parse(fs.readFileSync(to));
    if (record.status !== 'applied') return;
    installed = record;
    mirror = mount();
    changed = mount();
    changed.router.restoreJobs.get(job.id).targetSnapshots = { ...record.targetSnapshots };
    mirror.router.restoreOperationInFlight.add(sibling.id);
  });
  const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (file === renamed && phase === 'unlink') throw new Error('synthetic removal');
    unlinkSync(file);
    if (file === renamed) removed = true;
  });
  let failed = false;
  const flush = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (phase === 'sync' && removed && !failed && fs.fstatSync(fd).isDirectory()) {
      failed = true;
      throw new Error('synthetic final flush');
    }
    fsyncSync(fd);
  });
  let reply;
  try { reply = await apply(origin.client, job).expect(200); }
  finally { flush.mockRestore(); unlink.mockRestore(); rename.mockRestore(); }
  expect(installed.externalAtomicHold.attempt).toMatch(/^restore-attempt-/);
  const expected = { ...installed };
  delete expected.externalAtomicHold;
  const durable = fs.readFileSync(recordPath);
  expect(JSON.parse(durable)).toEqual(expected);
  expect(attempts(origin.router)).toEqual([]);
  const pending = phase !== 'complete';
  expect([Boolean(reply.body.persistence_warning), mirror.router.restoreOperationInFlight.has(job.id), failed])
    .toEqual([pending, pending, phase === 'sync']);
  const target = path.join(notesDir, 'habitat', 'config.json');
  const snapshot = () => [fs.statSync(target).ino, fs.readFileSync(target), fs.readFileSync(recordPath)];
  const before = snapshot();
  if (pending) {
    const peer = mount();
    const finish = { sha256: job.sha256, mode: 'additive', completion_only: true };
    await mirror.client.post(`${url}/apply`).send(finish).expect(409);
    await peer.client.post(`${url}/apply`).send({ ...finish, mode: 'overwrite' }).expect(409);
    const result = await peer.client.post(`${url}/apply`).send(finish).expect(200);
    expect(result.body).toEqual({ ...installed.result, idempotent_replay: true });
  } else {
    expect(reply.body).toEqual(installed.result);
    expect(origin.router.restoreBlocked()).toBe(false);
  }
  expect([...mirror.router.restoreOperationInFlight]).toEqual([sibling.id]);
  expect(changed.router.restoreOperationInFlight.has(job.id)).toBe(true);
  expect(changed.router.restoreJobs.get(job.id).encryptedCleanupPending.code).toBe('RESTORE_DATASET_UNSETTLED');
  expect(mirror.router.restoreJobs.get(job.id)).toEqual(expected);
  expect([snapshot(), fs.existsSync(lock), fs.existsSync(renamed), fs.readFileSync(siblingPath)])
    .toEqual([before, false, false, untouched]);
  expect((await mirror.client.get(url).expect(200)).body.cleanup_warning).toBeUndefined();
}, 30000);

test.each(['encrypted', 'plain'])('remount adopts only the submitted interrupted review after lost readback: %s', async kind => {
  const file = await selectiveArchive(kind === 'encrypted');
  const material = kind === 'encrypted' ? { passphrase: fixture.passphrase } : {};
  const mount = () => mountedBackup({ nowFn: Date.now });
  const first = mount();
  const job = await upload(first.client, file);
  const sibling = await upload(first.client, file);
  const dir = first.router.restoreStagingDir;
  const url = `/api/backup/restore/jobs/${job.id}`;
  const { recordPath, uploadPath } = restoreJobPaths(dir, job.id);
  const lock = restoreLockPath(dir);
  const siblingPath = restoreJobPaths(dir, sibling.id).recordPath;
  const unchanged = fs.readFileSync(siblingPath);
  await first.client.post(`${url}/preview`).send(material).expect(200);
  const original = JSON.parse(fs.readFileSync(recordPath));
  delete original.selectivePlan;
  delete original.selectivePublicPreview;
  writeRestoreJobRecord(recordPath, original);
  acquireRestoreLock(lock, job.id);
  const held = fs.readFileSync(lock);
  const writer = mount();
  const live = writer.router.restoreJobs.get(job.id);
  const verify = originalAuthorization(live);
  const installed = await lostReview(recordPath, 'readback', () => writer.client.post(`${url}/preview`).send(material));
  const peer = mount();
  const before = JSON.stringify(live);
  const body = { ...material, sha256: job.sha256, mode: 'additive', review_id: original.reviewId };
  const status = (await peer.client.get(url).expect(200)).body;
  expect(status).toMatchObject({ status: 'interrupted', recovery_required: true, restore_scope: 'selective' });
  await peer.client.post(`${url}/apply`).send({ ...body, review_id: 'stale' }).expect(409);
  expect([JSON.stringify(live), fs.readFileSync(recordPath), fs.readFileSync(lock)]).toEqual([before, installed, held]);
  await peer.client.post(`${url}/apply`).send(body).expect(200);
  verify();
  expect([live.status, writer.router.restoreBlocked(), peer.router.restoreBlocked(), fs.existsSync(lock)]).toEqual(['applied', false, false, false]);
  expect([sha256(fs.readFileSync(uploadPath)), fs.readFileSync(siblingPath)]).toEqual([job.sha256, unchanged]);
}, 30000);

test('encrypted cleanup retires only the matching deferred startup guard', async () => {
  const mount = () => mountedBackup({ nowFn: Date.now });
  const origin = mount();
  const job = await upload(origin.client);
  const sibling = await upload(origin.client);
  await preview(origin.client, job).expect(200);
  const dir = origin.router.restoreStagingDir;
  const lock = restoreLockPath(dir);
  const { recordPath } = restoreJobPaths(dir, job.id);
  const { renameSync, openSync } = fs;
  let observers, held;
  let denied = 0;
  const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    renameSync(from, to);
    if (to !== recordPath || observers) return;
    const record = JSON.parse(fs.readFileSync(to));
    if (record.status !== 'applying' || !record.externalAtomicHold) return;
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      if (file === lock && (flags & fs.constants.O_NONBLOCK)) { denied++; throw new Error('synthetic inspection outage'); }
      return openSync(file, flags, ...args);
    });
    try { observers = [mount(), mount(), mount()].map(m => m.router); } finally { open.mockRestore(); }
    observers[0].restoreOperationInFlight.add(sibling.id);
    const changed = observers[1].restoreJobs.get(job.id);
    changed.targetSnapshots = { ...changed.targetSnapshots };
    observers[2].restoreJobs.get(job.id).encryptedCleanupPending.code = 'independent';
    held = observers.map(router => router.restoreOperationInFlight.has(job.id));
  });
  try { await apply(origin.client, job).expect(200); } finally { rename.mockRestore(); }
  expect([denied, held, attempts(origin.router), fs.existsSync(lock)]).toEqual([3, [true, true, true], [], false]);
  const saved = JSON.parse(fs.readFileSync(recordPath));
  expect([saved.status, saved.externalAtomicHold, saved.encryptedCleanupPending]).toEqual(['applied', undefined, undefined]);
  expect(observers[0].restoreJobs.get(job.id)).toEqual(saved);
  expect([...observers[0].restoreOperationInFlight]).toEqual([sibling.id]);
  expect(observers.map(router => router.restoreOperationInFlight.has(job.id))).toEqual([false, true, true]);
  expect(observers.map(router => router.restoreLockState.activeJobId)).toEqual([null, job.id, job.id]);
});
