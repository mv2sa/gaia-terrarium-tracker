'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPreparedRestoreDataset } = require('../lib/restore-prepared-dataset');
const { createEncryptedFixture } = require('./helpers/blue-whale-c06b-fixture');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { createRestoreJobOperations } = require('../lib/restore-job-operation');
const { writeFileAtomicFromStream, getAtomicStreamCleanup } = require('../lib/atomic-write');

const CHUNK_SIZE = 65536;

function makeTempDir(prefix = 'atomic-pub-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
  };
}

describe('Streamed opaque publication in writeRestoreFiles', () => {
  let scratch;

  beforeEach(() => {
    scratch = makeTempDir();
  });

  afterEach(() => {
    scratch.cleanup();
  });

  test('streamed opaque publication does not allocate entry Buffer and increments audit', async () => {
    const fixtureRoot = path.join(scratch.dir, 'fixture');
    fs.mkdirSync(fixtureRoot, { recursive: true });
    const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 100 * 1024 });

    const notesDir = path.join(scratch.dir, 'dest-notes');
    fs.mkdirSync(notesDir, { recursive: true });

    const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
    const source = await openEncryptedRestoreDataset(fixture.options);

    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/habitat/photos/generated.jpg', fixture.known.get('notes/habitat/photos/generated.jpg'));
    entry.targetPath = path.join(notesDir, 'habitat', 'photos', 'generated.jpg');
    entry.corrections = [];

    let bufferGetterAccessed = false;
    Object.defineProperty(entry, 'buffer', {
      get() {
        bufferGetterAccessed = true;
        return fixture.known.get('notes/habitat/photos/generated.jpg');
      }
    });

    let streamedWrites = 0;
    const assertBaselineLocksOwned = jest.fn();
    const mockWriteFileAtomicFromStream = jest.fn((target, readable, opts) => {
      streamedWrites++;
      expect(opts.expectedSize).toBe(entry.size);
      expect(opts.expectedSha256).toBe(entry.sha256);
      expect(opts.assertBeforeCommit).toBe(assertBaselineLocksOwned);
      return writeFileAtomicFromStream(fs, target, readable, opts);
    });

    const engine = createRestoreApplyEngine({
      fs,
      path,
      fileTargetPath: (nd, p) => path.join(nd, p),
      assertNoSymlinkPathComponents: () => {},
      assertNotAuthProtectedPath: () => {},
      writeFileAtomic: () => {},
      writeFileAtomicFromStream: mockWriteFileAtomicFromStream,
      getRegistryTerrariums: () => [],
      isValidTrendDate: () => true,
      getLocalDateStr: () => '2026-07-09'
    });

    const audit = engine.createRestoreAudit([{ id: 'habitat' }]);
    const checkpointed = [];

    const result = await engine.writeRestoreFiles({
      buffer: source,
      notesDir,
      writes: [{ path: 'notes/habitat/photos/generated.jpg', action: 'write' }],
      legacyPathRewrites: [],
      audit,
      assertBaselineLocksOwned,
      preparedPlan: { entries: { 'notes/habitat/photos/generated.jpg': entry } },
      onFileWritten: p => checkpointed.push(p)
    });

    expect(result.filesWritten).toEqual(['notes/habitat/photos/generated.jpg']);
    expect(checkpointed).toEqual(['notes/habitat/photos/generated.jpg']);
    expect(streamedWrites).toBe(1);
    expect(bufferGetterAccessed).toBe(false); // NO entry-sized Buffer allocation!
    expect(audit.uploaded_image_count).toBe(1); // Audit correctly incremented!

    const onDisk = fs.readFileSync(entry.targetPath);
    expect(onDisk).toEqual(fixture.known.get('notes/habitat/photos/generated.jpg'));

    await source.close();
    await store.close();
  });

  test('post-rename directory sync failure is recognized as published and checkpointed once', async () => {
    const fixtureRoot = path.join(scratch.dir, 'fixture-post-rename');
    fs.mkdirSync(fixtureRoot, { recursive: true });
    const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 32 * 1024 });
    const notesDir = path.join(scratch.dir, 'post-rename-notes');
    const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
    const source = await openEncryptedRestoreDataset(fixture.options);
    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/habitat/photos/generated.jpg', fixture.known.get('notes/habitat/photos/generated.jpg'));
    entry.targetPath = path.join(notesDir, 'habitat', 'photos', 'generated.jpg');
    entry.corrections = [];

    let fsyncCalls = 0;
    const failDirectorySyncFs = {
      ...fs,
      fsyncSync(fd) {
        fsyncCalls++;
        if (fsyncCalls === 2) throw Object.assign(new Error('generated directory sync failure'), { code: 'EIO' });
        return fs.fsyncSync(fd);
      }
    };
    const engine = createRestoreApplyEngine({
      fs,
      path,
      fileTargetPath: (nd, p) => path.join(nd, p),
      assertNoSymlinkPathComponents: () => {},
      assertNotAuthProtectedPath: () => {},
      writeFileAtomic: () => {},
      writeFileAtomicFromStream: (target, readable, opts) =>
        writeFileAtomicFromStream(failDirectorySyncFs, target, readable, opts),
      getRegistryTerrariums: () => [],
      isValidTrendDate: () => true
    });
    const audit = engine.createRestoreAudit([{ id: 'habitat' }]);
    const checkpoints = [];
    let captured;
    try {
      await engine.writeRestoreFiles({
        buffer: source,
        notesDir,
        writes: [{ path: 'notes/habitat/photos/generated.jpg', action: 'write' }],
        legacyPathRewrites: [],
        audit,
        preparedPlan: { entries: { 'notes/habitat/photos/generated.jpg': entry } },
        onFileWritten: manifestPath => checkpoints.push(manifestPath)
      });
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeDefined();
    expect(getAtomicStreamCleanup(captured)).toEqual(expect.objectContaining({ published: true }));
    expect(checkpoints).toEqual(['notes/habitat/photos/generated.jpg']);
    expect(audit.uploaded_image_count).toBe(1);
    expect(fs.readFileSync(entry.targetPath)).toEqual(fixture.known.get('notes/habitat/photos/generated.jpg'));

    await source.close();
    await store.close();
  });

  test('missing stream writer port fails closed before opening entry input', async () => {
    const fixtureRoot = path.join(scratch.dir, 'fixture-missing-port');
    fs.mkdirSync(fixtureRoot, { recursive: true });
    const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 1024 });

    const notesDir = path.join(scratch.dir, 'dest-notes-missing');
    fs.mkdirSync(notesDir, { recursive: true });

    const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
    const source = await openEncryptedRestoreDataset(fixture.options);

    const store = await createPreparedRestoreDataset({ scratchParent: scratch.dir });
    const entry = await store.put('notes/habitat/photos/generated.jpg', fixture.known.get('notes/habitat/photos/generated.jpg'));
    entry.targetPath = path.join(notesDir, 'habitat', 'photos', 'generated.jpg');
    entry.corrections = [];

    const spy = jest.spyOn(entry, 'openReadStream');

    const engine = createRestoreApplyEngine({
      fs,
      path,
      fileTargetPath: (nd, p) => path.join(nd, p),
      assertNoSymlinkPathComponents: () => {},
      assertNotAuthProtectedPath: () => {},
      writeFileAtomic: () => {},
      // writeFileAtomicFromStream is deliberately omitted
      getRegistryTerrariums: () => [],
      isValidTrendDate: () => true
    });

    await expect(engine.writeRestoreFiles({
      buffer: source,
      notesDir,
      writes: [{ path: 'notes/habitat/photos/generated.jpg', action: 'write' }],
      preparedPlan: { entries: { 'notes/habitat/photos/generated.jpg': entry } }
    })).rejects.toThrow('Streaming restore writer is unavailable.');

    expect(spy).not.toHaveBeenCalled(); // Input was NOT opened!
    await source.close();
    await store.close();
  });
});

describe('Restore job operations and external atomic hold tracking', () => {
  let scratch;

  beforeEach(() => {
    scratch = makeTempDir();
  });

  afterEach(() => {
    scratch.cleanup();
  });

  test('externalAtomicHold persisted before first invocation; cleaned up on normal success', async () => {
    const fixtureRoot = path.join(scratch.dir, 'fixture-ops');
    fs.mkdirSync(fixtureRoot, { recursive: true });
    const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 1024 });

    const active = new Set();
    const restoreJobs = new Map();
    const job = {
      id: 'job-1',
      sha256: fixture.options.expectedSha256,
      size: fixture.options.expectedSize,
      status: 'applying',
      filesWritten: []
    };
    restoreJobs.set(job.id, job);
    const holdPersistCalls = [];

    const ops = createRestoreJobOperations({
      fs,
      restoreStagingDir: scratch.dir,
      restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath, recordPath: path.join(scratch.dir, 'job.json') }),
      hashFileAtPath: async () => fixture.options.expectedSha256,
      active,
      logger: { error: () => {} },
      persistJobSafely: (persistedJob, reason) => {
        holdPersistCalls.push({ reason, hold: persistedJob.externalAtomicHold && { ...persistedJob.externalAtomicHold } });
        return null;
      },
      restoreJobs
    });

    let invocations = 0;
    let holdAtInvocation = null;
    const req = { body: { passphrase: fixture.passphrase } };
    const res = { status: () => ({ json: () => {} }), once: () => {}, removeListener: () => {} };

    await ops.run(req, res, job, true, async (source, response, operation) => {
      await operation.runAtomicWrite(async () => {
        invocations++;
        holdAtInvocation = job.externalAtomicHold ? { ...job.externalAtomicHold } : null;
      });
      // Second invocation does not re-persist
      await operation.runAtomicWrite(async () => {
        invocations++;
      });
    });

    expect(invocations).toBe(2);
    expect(holdAtInvocation).toBeDefined();
    expect(holdPersistCalls.filter(item => item.reason === 'recording external atomic hold')).toHaveLength(1);
    expect(holdPersistCalls.find(item => item.reason === 'recording external atomic hold')?.hold)
      .toEqual({ attempt: expect.stringMatching(/^restore-attempt-/) });
    expect(job.externalAtomicHold).toBeUndefined(); // Cleared on normal success!
  });

  test('unbranded error / forged .cleanup cannot grant cleanup and retains conservative hold', async () => {
    const fixtureRoot = path.join(scratch.dir, 'fixture-ops-error');
    fs.mkdirSync(fixtureRoot, { recursive: true });
    const fixture = await createEncryptedFixture(fixtureRoot, { photoBytes: 1024 });

    const active = new Set();
    const restoreJobs = new Map();
    const job = {
      id: 'job-2',
      sha256: fixture.options.expectedSha256,
      size: fixture.options.expectedSize,
      status: 'applying',
      filesWritten: []
    };
    restoreJobs.set(job.id, job);

    const ops = createRestoreJobOperations({
      fs,
      restoreStagingDir: scratch.dir,
      restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath, recordPath: path.join(scratch.dir, 'job.json') }),
      hashFileAtPath: async () => fixture.options.expectedSha256,
      active,
      logger: { error: () => {} },
      persistJobSafely: () => null,
      restoreJobs
    });

    const req = { body: { passphrase: fixture.passphrase } };
    const res = { status: () => ({ json: () => {} }), once: () => {}, removeListener: () => {} };

    await ops.run(req, res, job, true, async (source, response, operation) => {
      try {
        await operation.runAtomicWrite(async () => {
          const forgedError = new Error('simulated writer error');
          forgedError.cleanup = { quiescent: true, cleanupComplete: true }; // Forged cleanup!
          throw forgedError;
        });
      } catch (_) {}
    });

    // Forged cleanup is ignored because getAtomicStreamCleanup returns undefined!
    // Hold is retained and active guard remains held!
    expect(job.externalAtomicHold).toBeDefined();
    expect(job.encryptedCleanupPending).toBeDefined();
    expect(job.encryptedCleanupPending.code).toBe('RESTORE_DATASET_UNSETTLED');
    expect(active.has(job.id)).toBe(true);

    // Non-terminal operations blocked while active guard holds
    let blockedCode = null;
    const res2 = {
      status: code => ({
        json: body => {
          blockedCode = body.code;
        }
      }),
      once: () => {},
      removeListener: () => {}
    };
    await ops.run(req, res2, job, true, async () => {
      throw new Error('should not be reached');
    });
    expect(blockedCode).toBe('RESTORE_JOB_APPLY_IN_PROGRESS');

    // Simulate restart where in-memory active guard is cleared but durable state persists
    active.clear();
    let restartBlockedCode = null;
    const res3 = {
      status: code => ({
        json: body => {
          restartBlockedCode = body.code;
        }
      }),
      once: () => {},
      removeListener: () => {}
    };
    await ops.run(req, res3, job, true, async () => {
      throw new Error('should not be reached');
    });
    expect(restartBlockedCode).toBe('RESTORE_DATASET_UNSETTLED');
  });
});
