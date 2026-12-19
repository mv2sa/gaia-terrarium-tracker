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
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
  enabled = false; expect((await apply(client, job)).status).toBe(200);
}, 15000);
