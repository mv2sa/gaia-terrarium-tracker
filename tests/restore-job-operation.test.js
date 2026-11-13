'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createRestoreJobOperations, classifyRestoreJobSource } = require('../lib/restore-job-operation');
const { writeRestoreAttemptOwner, removeRestoreAttemptOwner, sweepRestoreAttempts } = require('../lib/restore-job-attempts');
const { readRestoreEntryBuffer, listRestoreEntries } = require('../lib/restore-archive-source');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createEncryptedFixture } = require('./helpers/blue-whale-c06b-fixture');
const { createZipBuffer, sha256Hex, ArchiveValidationError } = require('../lib/archive-helper');
const { loadPinnedNativeZip } = require('../lib/backup-encrypted-zip');
const { canonicalRegistryFromPreparedPlan } = require('../lib/restore-job/registry-plan');

let root, fixture;
beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-operation-')); fs.chmodSync(root, 0o700);
  fixture = await createEncryptedFixture(root);
});
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
function response() {
  const res = new EventEmitter(); res.statusCode = 200;
  res.status = jest.fn(code => { res.statusCode = code; return res; });
  res.json = jest.fn(body => { res.body = body; res.writableEnded = true; return res; });
  return res;
}
function setup({ job: providedJob, ...overrides } = {}) {
  const active = new Set(), logger = { error: jest.fn() }, persistJobSafely = overrides.persistJobSafely || jest.fn();
  const restoreJobs = new Map();
  const job = providedJob || { id: 'generated', status: 'previewed', sha256: fixture.options.expectedSha256, size: fixture.options.expectedSize };
  restoreJobs.set(job.id, job);
  const manager = createRestoreJobOperations({ fs, restoreStagingDir: fixture.scratchParent,
    restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath }),
    hashFileAtPath: async () => fixture.options.expectedSha256, active, logger, persistJobSafely, restoreJobs, ...overrides });
  const req = new EventEmitter(); req.body = { passphrase: fixture.passphrase };
  return { manager, req, job, active, logger, persistJobSafely, restoreJobs, res: response() };
}

test('operation guards asynchronous admission and flushes only after payload removal', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const t = setup({ hashFileAtPath: async () => { await gate; return fixture.options.expectedSha256; } });
  const running = t.manager.run(t.req, t.res, t.job, false, async (source, res) => {
    expect(t.active.has(t.job.id)).toBe(true); expect(t.req.body.passphrase).toBeUndefined();
    expect(t.res.json).not.toHaveBeenCalled();
    expect((await classifyRestoreJobSource(source)).kind).toBe('selective');
    expect(await readRestoreEntryBuffer(source, 'notes/habitat/config.json')).toEqual(fixture.known.get('notes/habitat/config.json'));
    expect(await listRestoreEntries(source)).toHaveLength(source.entries.length);
    res.json({ success: true });
  });
  const second = response(); await t.manager.run(t.req, second, t.job, false, jest.fn());
  expect(second.statusCode).toBe(409); release(); await running;
  expect(t.res.body.success).toBe(true); expect(t.active.size).toBe(0);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
  expect(t.req.listenerCount('aborted')).toBe(0); expect(t.res.listenerCount('close')).toBe(0);
});

test('cleanup refusal is separate from an authoritative callback result, with private paths kept internal', async () => {
  const t = setup({ fs: { ...fs, rmdirSync(file) {
    if (path.basename(file).startsWith('restore-attempt-')) throw new Error(fixture.passphrase);
    return fs.rmdirSync(file);
  } } });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => {
    t.job.status = 'applied'; res.json({ success: true });
  });
  expect(t.job.status).toBe('applied'); expect(t.res.body).toMatchObject({ success: true,
    cleanup_warning: { code: 'RESTORE_DATASET_CLEANUP_FAILED' } });
  expect(t.manager.pending.get(t.job.id).root).toContain('restore-attempt-');
  expect(JSON.stringify(t.res.body)).not.toContain(root); expect(JSON.stringify(t.job)).not.toContain(root);
  expect(t.active.size).toBe(0); expect(t.persistJobSafely).toHaveBeenCalledTimes(1);
});

test('a failed external-hold clear checkpoint retains the atomic hold until a durable retry succeeds', async () => {
  let rejectClear = true;
  const persistJobSafely = jest.fn((_job, operation) => {
    if (operation === 'clearing external atomic hold' && rejectClear) return new Error('generated checkpoint fault');
    return undefined;
  });
  const t = setup({ persistJobSafely });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res, { runAtomicWrite }) => {
    await runAtomicWrite(async () => ({ written: true }));
    t.job.status = 'applied';
    t.job.result = { success: true };
    res.json(t.job.result);
  });
  expect(t.res.body).toMatchObject({ success: true,
    cleanup_warning: { code: 'RESTORE_DATASET_CLEANUP_FAILED' } });
  expect(t.job.externalAtomicHold).toEqual({ attempt: path.basename(t.manager.pending.get(t.job.id).root) });
  expect(t.job.encryptedCleanupPending.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
  expect(fs.existsSync(path.join(fixture.scratchParent, t.job.externalAtomicHold.attempt))).toBe(true);
  rejectClear = false;
  await t.manager.reconcile();
  expect(t.manager.hasPending(t.job.id)).toBe(false);
  expect(t.job.externalAtomicHold).toBeUndefined();
  expect(t.job.encryptedCleanupPending).toBeUndefined();
  expect(t.job.status).toBe('applied');
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('a rehydrated external atomic hold cannot be cleared as an orphaned warning', async () => {
  const attemptName = `restore-attempt-${process.pid}-aBc123`;
  const job = { id: 'generated-rehydrated-hold', status: 'interrupted',
    sha256: fixture.options.expectedSha256, size: fixture.options.expectedSize,
    externalAtomicHold: { attempt: attemptName }, encryptedCleanupPending: {
      code: 'RESTORE_DATASET_UNSETTLED', attempts: [{ name: attemptName, quiescent: false }]
    } };
  const t = setup({ job });
  const inspectAttempt = jest.spyOn(fs, 'lstatSync');
  await t.manager.reconcile();
  expect(job.externalAtomicHold).toEqual({ attempt: attemptName });
  expect(job.encryptedCleanupPending).toMatchObject({ code: 'RESTORE_DATASET_UNSETTLED' });
  expect(inspectAttempt).not.toHaveBeenCalledWith(path.join(fixture.scratchParent, attemptName));
  expect(t.manager.hasPending(job.id)).toBe(true);
});

test('identity failure marks ordinary work failed but never erases interrupted recovery', async () => {
  for (const interrupted of [false, true]) {
    const t = setup({ hashFileAtPath: async () => 'different' });
    if (interrupted) t.job.status = 'interrupted';
    await t.manager.run(t.req, t.res, t.job, false, jest.fn());
    expect(t.res.statusCode).toBe(409); expect(t.job.status).toBe(interrupted ? 'interrupted' : 'failed');
  }
});

test('unexpected callback errors and missing responses cannot report success or leak material', async () => {
  for (const throws of [false, true]) {
    const t = setup();
    await t.manager.run(t.req, t.res, t.job, false, async () => { if (throws) throw new Error(fixture.passphrase); });
    expect(t.res.statusCode).toBe(500); expect(t.res.body.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(JSON.stringify(t.logger.error.mock.calls)).not.toContain(fixture.passphrase);
    expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
  }
});

test('source dispatch preserves injected plain fallback and refuses closed verified handles', async () => {
  const fallback = jest.fn().mockResolvedValue('plain');
  expect(await readRestoreEntryBuffer('plain-path', 'name', {}, fallback)).toBe('plain');
  expect(await listRestoreEntries('plain-path', {}, fallback)).toBe('plain');
  expect(await classifyRestoreJobSource('plain-path', fallback)).toBe('plain');
  const source = await openEncryptedRestoreDataset(fixture.options); await source.close();
  await expect(listRestoreEntries(source)).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
});

function attempt(pid = process.pid) {
  const directory = fs.mkdtempSync(path.join(fixture.scratchParent, `restore-attempt-${pid}-`));
  const owner = writeRestoreAttemptOwner(directory, fs);
  if (pid !== process.pid) fs.writeFileSync(path.join(directory, '.restore-attempt-owner.json'),
    JSON.stringify({ version: 1, pid, name: path.basename(directory) }));
  return { directory, owner };
}

test('startup removes only private marked attempts whose exact process is proven absent', () => {
  const dead = attempt(991001), live = attempt();
  fs.mkdirSync(path.join(dead.directory, 'encrypted-restore-child'), { mode: 0o700 });
  fs.writeFileSync(path.join(dead.directory, 'encrypted-restore-child', '000000'), 'private', { mode: 0o600 });
  jest.spyOn(process, 'kill').mockImplementation(pid => {
    if (pid === 991001) throw Object.assign(new Error('absent'), { code: 'ESRCH' });
    return true;
  });
  const outcome = sweepRestoreAttempts(fixture.scratchParent, fs);
  expect(fs.existsSync(dead.directory)).toBe(false); expect(fs.existsSync(live.directory)).toBe(true);
  expect(outcome).toEqual({ cleanupComplete: false, retainedPaths: [live.directory] });
});

test.each(['missing-owner', 'bad-json', 'wrong-name', 'symlink', 'public', 'hardlink', 'permission', 'remove-failure'])('uncertain startup ownership remains untouched: %s', mode => {
  const { directory } = attempt(991001), ownerFile = path.join(directory, '.restore-attempt-owner.json');
  if (mode === 'missing-owner') fs.unlinkSync(ownerFile);
  if (mode === 'bad-json') fs.writeFileSync(ownerFile, '{bad');
  if (mode === 'wrong-name') fs.writeFileSync(ownerFile, JSON.stringify({ version: 1, pid: 991001, name: 'other' }));
  if (mode === 'symlink') fs.symlinkSync(fixture.options.archivePath, path.join(directory, 'foreign'));
  if (mode === 'public') fs.chmodSync(directory, 0o755);
  if (mode === 'hardlink') fs.linkSync(fixture.options.archivePath, path.join(directory, 'foreign'));
  jest.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('unavailable'), { code: mode === 'permission' ? 'EPERM' : 'ESRCH' }); });
  const fsImpl = mode === 'remove-failure' ? { ...fs, rmSync() { throw new Error('injected removal fault'); } } : fs;
  const outcome = sweepRestoreAttempts(fixture.scratchParent, fsImpl);
  expect(outcome.retainedPaths).toEqual([directory]); expect(fs.existsSync(directory)).toBe(true);
  expect(fs.existsSync(fixture.options.archivePath)).toBe(true);
});

test('owner removal requires the captured inode and does not erase a replacement', () => {
  const { directory, owner } = attempt();
  expect(() => removeRestoreAttemptOwner(directory, undefined, fs)).toThrow('owner changed');
  removeRestoreAttemptOwner(directory, owner, fs);
  expect(fs.readdirSync(directory)).toEqual([]);
});

test('missing ciphertext retains interrupted state but marks ordinary admission failed', async () => {
  for (const interrupted of [false, true]) {
    const t = setup({ hashFileAtPath: async () => { throw Object.assign(new Error(fixture.passphrase), { code: 'ENOENT' }); } });
    if (interrupted) t.job.status = 'interrupted';
    await t.manager.run(t.req, t.res, t.job, false, jest.fn());
    expect(t.res.statusCode).toBe(410); expect(t.job.status).toBe(interrupted ? 'interrupted' : 'failed');
  }
});

test('request abort and connection close cancel asynchronous source admission', async () => {
  for (const event of ['aborted', 'close', 'ended-close']) {
    let release; const gate = new Promise(resolve => { release = resolve; });
    const t = setup({ hashFileAtPath: async () => { await gate; return fixture.options.expectedSha256; } });
    const running = t.manager.run(t.req, t.res, t.job, false, async (_source, res) => res.json({ success: true }));
    if (event === 'aborted') t.req.emit('aborted');
    else { t.res.writableEnded = event === 'ended-close'; t.res.emit('close'); }
    release(); await running;
    expect(t.res.body.code).toBe(event === 'ended-close' ? undefined : 'RESTORE_CANCELLED');
    expect(t.active.size).toBe(0);
  }
});

test('plain source fallback is unchanged and cannot satisfy an existing encrypted binding', async () => {
  const plain = await createZipBuffer([{ name: 'backup-manifest.json', content: '{}' }]);
  const file = path.join(root, 'plain.zip'); fs.writeFileSync(file, plain.buffer);
  const digest = sha256Hex(plain.buffer);
  for (const encryptedBinding of [false, true]) {
    const t = setup({ restoreJobPaths: () => ({ uploadPath: file }), hashFileAtPath: async () => digest });
    t.job.sha256 = digest;
    if (encryptedBinding) t.job.encryption = { mode: 'aes-256-zip' };
    delete t.req.body;
    await t.manager.run(t.req, t.res, t.job, false, async (source, res) => { expect(source).toBe(file); res.json({ success: true }); });
    expect(t.res.statusCode).toBe(encryptedBinding ? 400 : 200);
  }
});

test('binding and ciphertext-size inconsistencies are refused before callback mutation', async () => {
  for (const mode of ['binding', 'size']) {
    const t = setup();
    if (mode === 'binding') t.job.encryption = { mode: 'aes-256-zip', manifest_sha256: 'wrong', inventory_sha256: 'wrong' };
    else t.job.size = 512 * 1024 * 1024 + 1;
    const callback = jest.fn(); await t.manager.run(t.req, t.res, t.job, false, callback);
    expect(callback).not.toHaveBeenCalled(); expect(t.res.statusCode).toBe(mode === 'size' ? 413 : 400);
    expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
  }
});

test('unknown SDK settlement retains the attempt and guard without overwriting interrupted status', async () => {
  const zip = loadPinnedNativeZip(), close = zip.ZipReader.prototype.close;
  jest.spyOn(zip.ZipReader.prototype, 'close').mockImplementation(async function () { await close.call(this); throw new Error(fixture.passphrase); });
  const t = setup(); t.job.status = 'interrupted'; t.req.body.passphrase = 'wrong independent material';
  await t.manager.run(t.req, t.res, t.job, false, jest.fn());
  expect(t.res.body).toMatchObject({ code: 'RESTORE_AUTHENTICATION_FAILED', cleanup_warning: { code: 'RESTORE_DATASET_UNSETTLED' } });
  expect(t.active.has(t.job.id)).toBe(true); expect(t.job.status).toBe('interrupted');
  expect(t.manager.pending.get(t.job.id).quiescent).toBe(false);
});

test('real encrypted consumer failure forwards its classification while an unsettled dataset close adds a warning', async () => {
  const realOpen = fs.openSync.bind(fs), realClose = fs.closeSync.bind(fs);
  let captureOpen = false, failTargetClose = false, targetFd, targetFile;
  jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
    const fd = realOpen(file, ...args);
    if (captureOpen && targetFd === undefined) { targetFd = fd; targetFile = String(file); }
    return fd;
  });
  jest.spyOn(fs, 'closeSync').mockImplementation(fd => {
    if (failTargetClose && fd === targetFd) {
      failTargetClose = false;
      throw Object.assign(new Error('generated held descriptor close failure'), { code: 'EIO' });
    }
    return realClose(fd);
  });

  const originalError = Object.assign(new Error('generated original operation failure'), {
    code: 'RESTORE_AUTHENTICATION_FAILED'
  });
  const warningPersistError = Object.assign(new Error('generated warning checkpoint failure'), { code: 'EIO' });
  const persistJobSafely = jest.fn((_job, operation) => operation === 'recording managed key accounting uncertainty'
    ? warningPersistError : undefined);
  let initialSettlement, forwardedError, observedSettlement, notifications = 0;
  const backupKeys = {
    async withRestoreMaterial(_req, _binding, use, settlement) {
      initialSettlement = settlement.readSettlement();
      const material = Buffer.from(fixture.passphrase);
      try { await use(material); }
      catch (error) { forwardedError = error; }
      finally { material.fill(0); }
      observedSettlement = settlement.readSettlement();
      if (observedSettlement?.quiescent !== true || observedSettlement?.cleanupComplete !== true) {
        notifications++;
        settlement.onAccountingUncertain({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });
      }
      throw forwardedError;
    }
  };
  const t = setup({ backupKeys, persistJobSafely });
  t.job.status = 'previewed';
  t.req.body = { recoveryFile: 'generated-recovery-source', keyConfirmation: { request: {}, grant: 'generated' } };
  try {
    await t.manager.run(t.req, t.res, t.job, false, async source => {
      const entry = source.entries.find(item => !item.isDirectory);
      captureOpen = true;
      try { await source.openEntryReadStream(entry.name); }
      finally { captureOpen = false; }
      if (!Number.isInteger(targetFd)) throw Object.assign(new Error('held entry descriptor was not captured'), { code: 'C07_OWNER_TEST_FD_MISSING' });
      failTargetClose = true;
      throw originalError;
  });
  expect(initialSettlement).toBeUndefined();
  expect(forwardedError).toBe(originalError);
    expect(observedSettlement).toEqual({ quiescent: false, cleanupComplete: false });
    expect(notifications).toBe(1);
    expect(t.res.statusCode).toBe(400);
    expect(t.res.body.code).toBe('RESTORE_AUTHENTICATION_FAILED');
  expect(t.res.body).toMatchObject({
    cleanup_warning: { code: 'RESTORE_DATASET_UNSETTLED' },
    key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' },
    persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' }
  });
    expect(t.job.status).toBe('previewed');
  expect(t.job.encryptedCleanupPending.code).toBe('RESTORE_DATASET_UNSETTLED');
  expect(t.job.keyAccountingWarning.code).toBe('BACKUP_KEY_ACCOUNTING_UNCERTAIN');
  expect(t.job.keyAccountingWarningPersistPending).toBe(true);
    expect(t.req.body).toEqual({});
    expect(t.active.has(t.job.id)).toBe(true);
    expect(t.manager.pending.get(t.job.id).quiescent).toBe(false);
  } finally {
    if (Number.isInteger(targetFd)) {
      try {
        const current = fs.realpathSync(`/proc/self/fd/${targetFd}`);
        if (targetFile && current === fs.realpathSync(targetFile)) realClose(targetFd);
      } catch (_) { /* the instrumented reader may already have released it */ }
    }
  }
});

test('root identity change at cleanup is retained, never removed through the replacement', async () => {
  let calls = 0;
  const t = setup({ fs: { ...fs, lstatSync(file) {
    const stat = fs.lstatSync(file);
    if (path.basename(file).startsWith('restore-attempt-') && ++calls > 1) return { ...stat, ino: stat.ino + 1 };
    return stat;
  } } });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => res.json({ success: true }));
  expect(t.res.body.cleanup_warning.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
});

test.each(['owner-permissions', 'owner-inode', 'special-child'])('startup refuses unproven filesystem ownership: %s', mode => {
  const { directory } = attempt(991001), owner = path.join(directory, '.restore-attempt-owner.json');
  if (mode === 'owner-permissions') fs.chmodSync(owner, 0o644);
  if (mode === 'special-child') fs.writeFileSync(path.join(directory, 'special'), 'generated', { mode: 0o600 });
  jest.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('absent'), { code: 'ESRCH' }); });
  const fsImpl = { ...fs, fstatSync(fd) { const stat = fs.fstatSync(fd); return mode === 'owner-inode' ? { ...stat, ino: stat.ino + 1 } : stat; },
    lstatSync(file) { const stat = fs.lstatSync(file); return mode === 'special-child' && path.basename(file) === 'special'
      ? { ...stat, isSymbolicLink: () => false, isFile: () => false, isDirectory: () => false } : stat; }
  };
  expect(sweepRestoreAttempts(fixture.scratchParent, fsImpl).retainedPaths).toEqual([directory]);
});

test('an unsettled prepared factory holds the guard and durable attempt association', async () => {
  const prepared = require('../lib/restore-prepared-dataset');
  jest.spyOn(prepared, 'createPreparedRestoreDataset').mockRejectedValue(Object.assign(new Error('private factory failure'), {
    code: 'RESTORE_DATASET_IO_FAILED', cleanup: { quiescent: false, cleanupComplete: false, retainedPaths: [] }
  }));
  const t = setup(), callback = jest.fn();
  await t.manager.run(t.req, t.res, t.job, true, callback);
  expect(callback).not.toHaveBeenCalled(); expect(t.active.has(t.job.id)).toBe(true);
  expect(t.res.body.cleanup_warning.code).toBe('RESTORE_DATASET_UNSETTLED');
  expect(t.job.encryptedCleanupPending.attempts).toEqual([{ name: path.basename(t.manager.pending.get(t.job.id).root), quiescent: false }]);
  expect(JSON.stringify(t.job)).not.toContain(root);
  await t.manager.reconcile(); expect(t.manager.hasPending(t.job.id)).toBe(true);
});

test('quiescent cleanup can be retried without changing an applied outcome', async () => {
  let blocked = true;
  const t = setup({ fs: { ...fs, rmdirSync(file) {
    if (blocked && path.basename(file).startsWith('restore-attempt-')) throw new Error('injected permission failure');
    return fs.rmdirSync(file);
  } } });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => {
    t.job.status = 'applied'; t.job.result = { success: true }; res.json(t.job.result);
  });
  expect(t.manager.hasPending(t.job.id)).toBe(true); expect(t.job.encryptedCleanupPending).toBeDefined();
  blocked = false;
  const firstRetry = t.manager.reconcile(), concurrentRetry = t.manager.reconcile();
  expect(concurrentRetry).toBe(firstRetry);
  await firstRetry;
  expect(t.manager.hasPending(t.job.id)).toBe(false); expect(t.job.encryptedCleanupPending).toBeUndefined();
  expect(t.job.status).toBe('applied'); expect(t.job.result).toEqual({ success: true });
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test.each(['missing-before-retry', 'removed-then-ENOENT'])('positive root absence after quiescence clears cleanup ownership: %s', async mode => {
  let blocked = mode === 'missing-before-retry';
  const t = setup({ fs: { ...fs, rmdirSync(file) {
    if (!path.basename(file).startsWith('restore-attempt-')) return fs.rmdirSync(file);
    if (blocked) throw new Error('generated cleanup refusal');
    fs.rmdirSync(file);
    if (mode === 'removed-then-ENOENT') throw Object.assign(new Error('already removed'), { code: 'ENOENT' });
  } } });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => {
    t.job.status = 'applied'; t.job.result = { success: true }; res.json(t.job.result);
  });
  if (blocked) {
    const retained = t.manager.pending.get(t.job.id).root;
    fs.unlinkSync(path.join(retained, '.restore-attempt-owner.json')); fs.rmdirSync(retained);
    blocked = false; await t.manager.reconcile();
  }
  expect(t.manager.hasPending(t.job.id)).toBe(false); expect(t.job.encryptedCleanupPending).toBeUndefined();
  expect(t.job.status).toBe('applied'); expect(t.job.result.success).toBe(true);
});

test.each([true, false])('registry projection never swallows a lazy dataset failure: existing=%s', existing => {
  let readable = false;
  const entry = {}; Object.defineProperty(entry, 'buffer', { get() {
    if (!readable) throw Object.assign(new Error('Safe prepared read failed.'), { code: 'RESTORE_DATASET_IO_FAILED' });
    return Buffer.from(JSON.stringify({ primary_resident_id: 'generated', residents: [{ id: 'generated', name: 'Known resident', species: 'Known fixture' }] }));
  } });
  const item = { id: 'habitat', resident: 'Old metadata' }, registry = { terrariums: existing ? [item] : [] };
  const prepare = () => canonicalRegistryFromPreparedPlan(registry, [item], { entries: { 'notes/habitat/enclosure_baseline.json': entry } }, value => value.terrariums);
  expect(prepare).toThrow(expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' }));
  expect(registry.terrariums).toEqual(existing ? [item] : []);
  readable = true; expect(prepare().terrariums[0]).toMatchObject({ resident: 'Known resident', species: 'Known fixture' });
});

test.each(['missing', 'permission', 'invalid-name', 'invalid-list', 'quiet'])('durable attempt ownership rehydrates conservatively: %s', async mode => {
  const name = `restore-attempt-${process.pid}-aBc123`, attemptRoot = path.join(fixture.scratchParent, name);
  let blocked = mode === 'permission';
  const job = { id: 'rehydrated', status: 'interrupted', sha256: fixture.options.expectedSha256, size: fixture.options.expectedSize,
    encryptedCleanupPending: { code: mode === 'quiet' ? 'RESTORE_DATASET_CLEANUP_FAILED' : 'RESTORE_DATASET_UNSETTLED',
      attempts: mode === 'invalid-list' ? null : [{ name: mode === 'invalid-name' ? '../foreign' : name, quiescent: mode === 'quiet' }] } };
  if (mode === 'quiet') fs.mkdirSync(attemptRoot, { mode: 0o700 });
  const t = setup({ job, fs: { ...fs, lstatSync(file) {
    if (blocked && file === attemptRoot) throw Object.assign(new Error('generated access denial'), { code: 'EACCES' });
    return fs.lstatSync(file);
  } } });
  if (mode === 'missing') {
    expect(t.manager.hasPending(job.id)).toBe(false); expect(job.encryptedCleanupPending).toBeUndefined();
  } else {
    expect(t.manager.hasPending(job.id)).toBe(true);
    const callback = jest.fn(); await t.manager.run(t.req, t.res, job, false, callback);
    expect(t.res.statusCode).toBe(409); expect(callback).not.toHaveBeenCalled();
    const permissionCase = mode === 'permission';
    blocked = false;
    if (permissionCase) await t.manager.reconcile();
    const permissionResult = permissionCase ? {
      active: t.active.has(job.id),
      warningCleared: job.encryptedCleanupPending === undefined
    } : null;
    expect(permissionResult).toEqual(permissionCase ? { active: false, warningCleared: true } : null);
  }
  expect(job.status).toBe('interrupted');
});

test.each(['headers-sent', 'repeated', 'before-publication'])('response transport failure cannot rewrite durable outcomes or leak raw errors: %s', async mode => {
  const t = setup();
  t.res.json = jest.fn(() => {
    if (mode === 'headers-sent') t.res.headersSent = true;
    throw new Error(fixture.passphrase);
  });
  const run = t.manager.run(t.req, t.res, t.job, false, async (_source, res) => {
    if (mode !== 'before-publication') t.job.status = 'applied';
    res.json({ success: true });
  });
  if (mode === 'headers-sent') { await run; expect(t.res.json).toHaveBeenCalledTimes(1); }
  else {
    const error = await run.catch(error => error); expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(error.message).not.toContain(fixture.passphrase); expect(t.res.json).toHaveBeenCalledTimes(2);
  }
  expect(t.job.status).toBe(mode === 'before-publication' ? 'previewed' : 'applied');
  expect(t.active.size).toBe(0); expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('a known prepared close fault is fenced, and an unsettled comparison constructor also closes known resources', async () => {
  const prepared = require('../lib/restore-prepared-dataset');
  for (const comparison of [false, true]) {
    const close = jest.fn(async () => { throw new Error(fixture.passphrase); });
    const create = jest.spyOn(prepared, 'createPreparedRestoreDataset').mockResolvedValueOnce({ close });
    if (comparison) create.mockRejectedValueOnce(Object.assign(new Error(fixture.passphrase), {
      code: 'RESTORE_DATASET_IO_FAILED', cleanup: { quiescent: false, cleanupComplete: false, retainedPaths: [] }
    }));
    const t = setup(); if (comparison) t.job.status = 'interrupted';
    await t.manager.run(t.req, t.res, t.job, true, async (_source, res) => res.json({ success: true }));
    expect(close).toHaveBeenCalledTimes(1); expect(t.active.has(t.job.id)).toBe(true);
    expect(t.res.body.cleanup_warning.code).toBe('RESTORE_DATASET_UNSETTLED');
    expect(JSON.stringify(t.res.body)).not.toContain(fixture.passphrase);
    create.mockRestore();
  }
});

test('owned quarantine unlink refusal is retried using its original file identities', async () => {
  const unlink = fs.unlinkSync.bind(fs); let refused = false;
  jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
    if (!refused && /encrypted-restore-[^/]+\/\d+$/.test(file)) { refused = true; throw new Error('generated unlink refusal'); }
    return unlink(file);
  });
  const t = setup(); await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => res.json({ success: true }));
  expect(t.manager.hasPending(t.job.id)).toBe(true);
  await t.manager.reconcile(); expect(t.manager.hasPending(t.job.id)).toBe(false);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('a later job-map removal cannot prevent owned quiescent cleanup', async () => {
  let blocked = true;
  const t = setup({ fs: { ...fs, rmdirSync(file) {
    if (blocked && path.basename(file).startsWith('restore-attempt-')) throw new Error('generated cleanup refusal');
    return fs.rmdirSync(file);
  } } });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => res.json({ success: true }));
  t.restoreJobs.delete(t.job.id); blocked = false;
  await t.manager.reconcile(); expect(t.manager.pending.has(t.job.id)).toBe(false);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('the isolated factory can complete a clean operation without a durable index port', async () => {
  const t = setup();
  const manager = createRestoreJobOperations({ fs, restoreStagingDir: fixture.scratchParent,
    restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath }),
    hashFileAtPath: async () => fixture.options.expectedSha256, active: t.active,
    logger: t.logger, persistJobSafely: t.persistJobSafely });
  await manager.run(t.req, t.res, t.job, false, async (_source, res) => res.json({ success: true }));
  expect(t.res.body.success).toBe(true); expect(manager.hasPending(t.job.id)).toBe(false);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});

test('a root substitution during failed removal cannot receive a restored ownership marker', async () => {
  let substituted;
  const t = setup({ fs: { ...fs, rmdirSync(file) {
    if (path.basename(file).startsWith('restore-attempt-')) {
      fs.renameSync(file, `${file}.original`); fs.mkdirSync(file, { mode: 0o700 }); substituted = file;
      throw new Error('generated root replacement during cleanup');
    }
    return fs.rmdirSync(file);
  } } });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => res.json({ success: true }));
  expect(t.res.body.cleanup_warning.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
  expect(fs.readdirSync(substituted)).toEqual([]);
  await t.manager.reconcile(); expect(fs.readdirSync(substituted)).toEqual([]);
  expect(t.manager.hasPending(t.job.id)).toBe(true);
});

test('applied transport recovery preserves both authoritative success and a separate cleanup warning', async () => {
  const t = setup({ fs: { ...fs, rmdirSync(file) {
    if (path.basename(file).startsWith('restore-attempt-')) throw new Error('generated cleanup refusal');
    return fs.rmdirSync(file);
  } } });
  const json = t.res.json; let calls = 0;
  t.res.json = jest.fn(value => { if (++calls === 1) throw new Error(fixture.passphrase); return json(value); });
  await t.manager.run(t.req, t.res, t.job, false, async (_source, res) => {
    t.job.status = 'applied'; t.job.result = { success: true }; res.json(t.job.result);
  });
  expect(t.res.body).toMatchObject({ success: true, persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' },
    cleanup_warning: { code: 'RESTORE_DATASET_CLEANUP_FAILED' } });
  expect(t.job.status).toBe('applied'); expect(t.manager.hasPending(t.job.id)).toBe(true);
});

test('typed archive refusals preserve a caller-supplied client status without rewriting interrupted recovery', async () => {
  const t = setup(); t.job.status = 'interrupted';
  await t.manager.run(t.req, t.res, t.job, false, async () => {
    throw Object.assign(new ArchiveValidationError('Known invalid archive.', 'ENTRY_SIZE_LIMIT'), { status: 413 });
  });
  expect(t.res.statusCode).toBe(413); expect(t.res.body.code).toBe('ENTRY_SIZE_LIMIT');
  expect(t.job.status).toBe('interrupted'); expect(t.persistJobSafely).not.toHaveBeenCalled();
});

test('a prepared factory failing before allocation still closes the authenticated source without inventing ownership', async () => {
  const prepared = require('../lib/restore-prepared-dataset');
  jest.spyOn(prepared, 'createPreparedRestoreDataset').mockRejectedValue(new Error('Factory unavailable before allocation.'));
  const t = setup(), callback = jest.fn();
  await t.manager.run(t.req, t.res, t.job, true, callback);
  expect(callback).not.toHaveBeenCalled(); expect(t.res.statusCode).toBe(500);
  expect(t.res.body.code).toBe('RESTORE_DATASET_IO_FAILED'); expect(t.res.body.cleanup_warning).toBeUndefined();
  expect(t.active.size).toBe(0); expect(t.manager.hasPending(t.job.id)).toBe(false);
  expect(fs.readdirSync(fixture.scratchParent)).toEqual([]);
});
