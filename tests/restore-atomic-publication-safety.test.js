'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { createPreparedRestoreDataset } = require('../lib/restore-prepared-dataset');
const { createEncryptedFixture } = require('./helpers/blue-whale-c06b-fixture');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { createRestoreJobOperations } = require('../lib/restore-job-operation');
const { writeFileAtomicFromStream, getAtomicStreamCleanup } = require('../lib/atomic-write');
const { comparePreparedEntryToTarget, getRestoreStreamComparisonCleanup } = require('../lib/restore-stream-comparison');

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() { fs.rmSync(dir, { recursive: true, force: true }); }
  };
}

function responseCapture() {
  return {
    statusCode: 200,
    body: undefined,
    writableEnded: false,
    once() {},
    removeListener() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.writableEnded = true; return body; }
  };
}

async function makeEncryptedOperation({ root, jobId, persistJobSafely = () => null }) {
  const fixtureRoot = path.join(root, `fixture-${jobId}`);
  fs.mkdirSync(fixtureRoot, { recursive: true });
  const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 4096 });
  const job = {
    id: jobId,
    sha256: fixture.options.expectedSha256,
    size: fixture.options.expectedSize,
    status: 'applying',
    filesWritten: []
  };
  const active = new Set();
  const restoreJobs = new Map([[job.id, job]]);
  const ops = createRestoreJobOperations({
    fs,
    restoreStagingDir: root,
    restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath, recordPath: path.join(root, `${jobId}.json`) }),
    hashFileAtPath: async () => fixture.options.expectedSha256,
    active,
    logger: { error() {} },
    persistJobSafely,
    restoreJobs
  });
  return { fixture, job, active, restoreJobs, ops };
}

describe('restore stream publication and recovery safety regressions', () => {
  let scratch;

  beforeEach(() => { scratch = makeTempDir('restore-publication-safety-'); });
  afterEach(() => scratch.cleanup());

  test('prepared reader close failure blocks the real atomic rename and fences store cleanup', async () => {
    let failReaderClose = false;
    const failingFs = {
      ...fs,
      closeSync(fd) {
        fs.closeSync(fd);
        if (failReaderClose) throw new Error('injected close uncertainty');
      }
    };
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir, fsImpl: failingFs });
    const content = Buffer.alloc(96 * 1024, 0x68);
    const entry = await store.put('notes/tank/photos/opaque.bin', content);
    const target = path.join(scratch.dir, 'published.bin');
    const sentinel = Buffer.from('keep original target');
    fs.writeFileSync(target, sentinel);

    const source = await entry.openReadStream();
    failReaderClose = true;
    let caught;
    try {
      await writeFileAtomicFromStream(fs, target, source, {
        expectedSize: entry.size,
        expectedSha256: entry.sha256
      });
    } catch (error) { caught = error; }

    expect(caught?.code).toBe('RESTORE_DATASET_UNSETTLED');
    expect(getAtomicStreamCleanup(caught)).toEqual(expect.objectContaining({ published: false }));
    expect(fs.readFileSync(target)).toEqual(sentinel);
    failReaderClose = false;
    const outcome = await store.close();
    expect(outcome.quiescent).toBe(false);
    expect(outcome.cleanupComplete).toBe(false);
  });

  test('comparison rejects a target replaced while the verified prepared stream is consumed', async () => {
    const notesDir = path.join(scratch.dir, 'notes');
    fs.mkdirSync(path.join(notesDir, 'tank', 'photos'), { recursive: true });
    const target = path.join(notesDir, 'tank', 'photos', 'large.jpg');
    const expected = crypto.randomBytes(96 * 1024);
    const replacement = crypto.randomBytes(expected.length);
    fs.writeFileSync(target, expected);

    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/tank/photos/large.jpg', expected);
    entry.targetPath = target;
    const originalOpen = entry.openReadStream;
    entry.openReadStream = async options => {
      const source = await originalOpen(options);
      async function* replaceDuringRead() {
        let changed = false;
        for await (const chunk of source) {
          if (!changed) {
            const replacementPath = `${target}.replacement`;
            fs.writeFileSync(replacementPath, replacement);
            fs.renameSync(replacementPath, target);
            changed = true;
          }
          yield chunk;
        }
      }
      return Readable.from(replaceDuringRead());
    };

    const engine = createRestoreApplyEngine({
      fs,
      path,
      fileTargetPath: (_notesDir, relative) => path.join(scratch.dir, relative),
      assertNoSymlinkPathComponents() {},
      assertNotAuthProtectedPath() {},
      writeFileAtomic() {},
      getRegistryTerrariums: () => [],
      isValidTrendDate: () => true
    });
    const matched = await engine.restoredFileMatches({
      buffer: scratch.dir,
      notesDir,
      manifestPath: 'notes/tank/photos/large.jpg',
      preparedEntry: entry
    });
    expect(matched).toBe(false);
    expect(fs.readFileSync(target)).toEqual(replacement);
    await store.close();
  });

  test('comparison projects source and target I/O errors with branded settled outcomes', async () => {
    const target = path.join(scratch.dir, 'comparison-errors.bin');
    const bytes = Buffer.alloc(4096, 0x61);
    fs.writeFileSync(target, bytes);
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/tank/photos/error-case.bin', bytes);
    const originalOpen = entry.openReadStream;

    entry.openReadStream = async () => {
      throw Object.assign(new Error('private cancellation detail'), { code: 'RESTORE_CANCELLED' });
    };
    let cancellation;
    try { await comparePreparedEntryToTarget({ fs, targetPath: target, preparedEntry: entry }); }
    catch (error) { cancellation = error; }
    expect(cancellation.code).toBe('RESTORE_CANCELLED');
    expect(cancellation.message).not.toContain('private cancellation detail');
    expect(getRestoreStreamComparisonCleanup(cancellation)).toEqual(expect.objectContaining({
      quiescent: true,
      cleanupComplete: true,
      published: false
    }));

    entry.openReadStream = originalOpen;
    const shortReadFs = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        return fs.readSync(fd, buffer, offset, 0, position);
      }
    };
    let readFailure;
    try { await comparePreparedEntryToTarget({ fs: shortReadFs, targetPath: target, preparedEntry: entry }); }
    catch (error) { readFailure = error; }
    expect(readFailure.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(getRestoreStreamComparisonCleanup(readFailure)).toEqual(expect.objectContaining({
      quiescent: true,
      cleanupComplete: true,
      published: false
    }));
    expect(getRestoreStreamComparisonCleanup(null)).toBeUndefined();

    const noFollowFs = { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0 } };
    let noFollowFailure;
    try { await comparePreparedEntryToTarget({ fs: noFollowFs, targetPath: target, preparedEntry: entry }); }
    catch (error) { noFollowFailure = error; }
    expect(noFollowFailure.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(getRestoreStreamComparisonCleanup(noFollowFailure).cleanupComplete).toBe(true);
    expect(getRestoreStreamComparisonCleanup(() => {})).toBeUndefined();

    const wrongSizeTarget = path.join(scratch.dir, 'wrong-size.bin');
    fs.writeFileSync(wrongSizeTarget, Buffer.from('small'));
    expect(await comparePreparedEntryToTarget({ fs, targetPath: wrongSizeTarget, preparedEntry: entry })).toBe(false);

    entry.openReadStream = async () => Readable.from([{ not: 'bytes' }], { objectMode: true });
    let invalidChunkFailure;
    try { await comparePreparedEntryToTarget({ fs, targetPath: target, preparedEntry: entry }); }
    catch (error) { invalidChunkFailure = error; }
    expect(invalidChunkFailure.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(getRestoreStreamComparisonCleanup(invalidChunkFailure).cleanupComplete).toBe(true);
    entry.openReadStream = originalOpen;

    const missingDuringReadTarget = path.join(scratch.dir, 'missing-during-read.bin');
    fs.writeFileSync(missingDuringReadTarget, bytes);
    entry.openReadStream = async options => {
      const source = await originalOpen(options);
      fs.unlinkSync(missingDuringReadTarget);
      return source;
    };
    expect(await comparePreparedEntryToTarget({ fs, targetPath: missingDuringReadTarget, preparedEntry: entry })).toBe(false);
    entry.openReadStream = originalOpen;

    const inaccessibleFs = {
      ...fs,
      openSync() { throw Object.assign(new Error('private open detail'), { code: 'EACCES' }); }
    };
    let openFailure;
    try { await comparePreparedEntryToTarget({ fs: inaccessibleFs, targetPath: target, preparedEntry: entry }); }
    catch (error) { openFailure = error; }
    expect(openFailure.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(openFailure.message).not.toContain('private open detail');
    expect(getRestoreStreamComparisonCleanup(openFailure).cleanupComplete).toBe(true);

    entry.openReadStream = async () => Readable.from([Buffer.from('same sized?')]);
    let preparedDigestFailure;
    try { await comparePreparedEntryToTarget({ fs, targetPath: target, preparedEntry: entry }); }
    catch (error) { preparedDigestFailure = error; }
    expect(preparedDigestFailure.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(getRestoreStreamComparisonCleanup(preparedDigestFailure).cleanupComplete).toBe(true);

    entry.openReadStream = originalOpen;
    const failingLstatFs = {
      ...fs,
      lstatSync() { throw Object.assign(new Error('private path check detail'), { code: 'EACCES' }); }
    };
    let pathFailure;
    try { await comparePreparedEntryToTarget({ fs: failingLstatFs, targetPath: target, preparedEntry: entry }); }
    catch (error) { pathFailure = error; }
    expect(pathFailure.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(pathFailure.message).not.toContain('private path check detail');
    expect(getRestoreStreamComparisonCleanup(pathFailure).cleanupComplete).toBe(true);
    await store.close();
  });

  test('target comparison FD close uncertainty is branded, projected, and retains its operation hold across restart', async () => {
    const fixtureOps = await makeEncryptedOperation({ root: scratch.dir, jobId: 'target-close' });
    const target = path.join(scratch.dir, 'comparison-target.jpg');
    const expected = crypto.randomBytes(64 * 1024);
    fs.writeFileSync(target, expected);
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/tank/photos/large.jpg', expected);
    let targetFd;
    const closeFaultFs = {
      ...fs,
      openSync(file, ...args) {
        const fd = fs.openSync(file, ...args);
        if (file === target) targetFd = fd;
        return fd;
      },
      closeSync(fd) {
        fs.closeSync(fd);
        if (fd === targetFd) throw new Error('target close uncertainty');
      }
    };
    const res = responseCapture();
    await fixtureOps.ops.run({ body: { passphrase: fixtureOps.fixture.passphrase } }, res, fixtureOps.job, true,
      async (_source, _response, operation) => operation.runAtomicWrite(() =>
        comparePreparedEntryToTarget({ fs: closeFaultFs, targetPath: target, preparedEntry: entry })));

    expect(res.statusCode).toBe(500);
    expect(res.body.code).toBe('RESTORE_DATASET_UNSETTLED');
    expect(res.body.cleanup_warning.code).toBe('RESTORE_DATASET_UNSETTLED');
    expect(fixtureOps.job.externalAtomicHold).toBeDefined();
    expect(fixtureOps.job.encryptedCleanupPending).toBeDefined();
    expect(fixtureOps.active.has(fixtureOps.job.id)).toBe(true);
    const heldAttempt = path.join(scratch.dir, fixtureOps.job.externalAtomicHold.attempt);
    expect(fs.existsSync(heldAttempt)).toBe(false);
    expect(getRestoreStreamComparisonCleanup(Object.assign(new Error('forged'), {
      cleanup: { quiescent: true, cleanupComplete: true }
    }))).toBeUndefined();

    const restartedActive = new Set();
    const restarted = createRestoreJobOperations({
      fs,
      restoreStagingDir: scratch.dir,
      restoreJobPaths: () => ({ uploadPath: fixtureOps.fixture.options.archivePath, recordPath: path.join(scratch.dir, 'restart.json') }),
      hashFileAtPath: async () => fixtureOps.fixture.options.expectedSha256,
      active: restartedActive,
      logger: { error() {} },
      persistJobSafely: () => null,
      restoreJobs: new Map([[fixtureOps.job.id, fixtureOps.job]])
    });
    await restarted.reconcile();
    expect(restarted.hasPending(fixtureOps.job.id)).toBe(true);
    expect(restartedActive.has(fixtureOps.job.id)).toBe(true);
    const blocked = responseCapture();
    await restarted.run({ body: {} }, blocked, fixtureOps.job, true, async () => {
      throw new Error('must remain blocked');
    });
    expect(blocked.statusCode).toBe(409);
    await store.close();
  });

  test('quiescent retained sibling temp survives repeated reconciliation after attempt-root removal', async () => {
    const fixtureOps = await makeEncryptedOperation({ root: scratch.dir, jobId: 'temp-cleanup' });
    const target = path.join(scratch.dir, 'external-output.bin');
    fs.writeFileSync(target, 'old target');
    let atomicOutcome;
    const retainedFs = {
      ...fs,
      unlinkSync(file) {
        throw Object.assign(new Error('retain sibling temp'), { code: 'EACCES' });
      }
    };
    const res = responseCapture();
    await fixtureOps.ops.run({ body: { passphrase: fixtureOps.fixture.passphrase } }, res, fixtureOps.job, true,
      async (_source, _response, operation) => {
        try {
          await operation.runAtomicWrite(() => {
            const readable = Readable.from((async function* brokenSource() {
              yield Buffer.alloc(512, 0x33);
              throw Object.assign(new Error('injected source failure'), { code: 'RESTORE_DATASET_IO_FAILED' });
            })());
            return writeFileAtomicFromStream(retainedFs, target, readable, {
              expectedSize: 1024,
              expectedSha256: crypto.createHash('sha256').update(Buffer.alloc(1024, 0x33)).digest('hex')
            });
          });
        } catch (error) {
          atomicOutcome = getAtomicStreamCleanup(error);
          throw error;
        }
      });

    expect(res.statusCode).toBe(500);
    expect(res.body.cleanup_warning).toBeDefined();
    expect(fixtureOps.job.externalAtomicHold).toBeDefined();
    expect(atomicOutcome).toEqual(expect.objectContaining({ quiescent: true, cleanupComplete: false, published: false }));
    expect(atomicOutcome.retainedPaths.length).toBeGreaterThan(0);
    const temp = atomicOutcome.retainedPaths.find(file => fs.existsSync(file));
    expect(temp).toBeDefined();
    const attemptRoot = path.join(scratch.dir, fixtureOps.job.externalAtomicHold.attempt);
    expect(fs.existsSync(attemptRoot)).toBe(false);

    await fixtureOps.ops.reconcile();
    await fixtureOps.ops.reconcile();
    expect(fs.existsSync(temp)).toBe(true);
    expect(fixtureOps.job.externalAtomicHold).toBeDefined();
    expect(fixtureOps.job.encryptedCleanupPending).toBeDefined();
    expect(fixtureOps.ops.hasPending(fixtureOps.job.id)).toBe(true);
  });

  test('failed durable hold-clear leaves marker and retries only persistence, preserving applied result', async () => {
    const clearAttempts = [];
    let failFirstClear = true;
    let durableJob;
    const persistJobSafely = (job, reason) => {
      if (reason === 'clearing external atomic hold') {
        clearAttempts.push({ hold: Boolean(job.externalAtomicHold), warning: Boolean(job.encryptedCleanupPending) });
        if (failFirstClear) {
          failFirstClear = false;
          return new Error('injected durable checkpoint failure');
        }
      }
      durableJob = JSON.parse(JSON.stringify(job));
      return null;
    };
    const fixtureOps = await makeEncryptedOperation({
      root: scratch.dir,
      jobId: 'hold-clear',
      persistJobSafely
    });
    const appliedResult = { success: true, job_id: fixtureOps.job.id };
    fixtureOps.job.status = 'applied';
    fixtureOps.job.mode = 'additive';
    fixtureOps.job.result = appliedResult;
    let applyCallbackCount = 0;
    const res = responseCapture();
    await fixtureOps.ops.run({ body: { passphrase: fixtureOps.fixture.passphrase } }, res, fixtureOps.job, true,
      async (_source, _response, operation) => {
        applyCallbackCount++;
        return operation.runAtomicWrite(async () => 'published');
      });

    expect(fixtureOps.job.status).toBe('applied');
    expect(fixtureOps.job.result).toBe(appliedResult);
    expect(fixtureOps.job.externalAtomicHold).toBeDefined();
    expect(fixtureOps.job.encryptedCleanupPending.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
    const attemptRoot = path.join(scratch.dir, fixtureOps.job.externalAtomicHold.attempt);
    expect(fs.existsSync(attemptRoot)).toBe(true);
    expect(fs.readdirSync(attemptRoot).length).toBeGreaterThan(0);
    expect(durableJob.externalAtomicHold).toBeDefined();

    await fixtureOps.ops.reconcile();
    expect(clearAttempts).toHaveLength(2);
    expect(fixtureOps.job.status).toBe('applied');
    expect(fixtureOps.job.result).toBe(appliedResult);
    expect(fixtureOps.job.externalAtomicHold).toBeUndefined();
    expect(fixtureOps.job.encryptedCleanupPending).toBeUndefined();
    expect(durableJob.externalAtomicHold).toBeUndefined();
    expect(durableJob.encryptedCleanupPending).toBeUndefined();
    expect(fs.existsSync(attemptRoot)).toBe(false);
    expect(applyCallbackCount).toBe(1);

    const routeFixtures = createRoutesBackupFixtures('atomic-hold-keyless-replay');
    routeFixtures.resetFixtures();
    try {
      const { client, router } = routeFixtures.mountedBackup();
      router.restoreJobs.set(fixtureOps.job.id, durableJob);
      const replay = await client.post(`/api/backup/restore/jobs/${fixtureOps.job.id}/apply`)
        .send({ sha256: fixtureOps.job.sha256, mode: 'additive' });
      expect(replay.status).toBe(200);
      expect(replay.body.idempotent_replay).toBe(true);
      expect(replay.body.success).toBe(true);
    } finally { routeFixtures.cleanTestDir(); }
  });
});
