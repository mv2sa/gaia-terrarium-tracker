'use strict';

// Acceptance proofs for the demo workspace lifecycle lock and generation-fenced raw history.
// The lock remains outside the swappable tree; stale readers must not consume a replacement tree.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  deriveWorkspaceKey,
  provisionSessionWorkspace,
  sweepIdleSessionWorkspaces,
  sessionWorkspaceStatus,
  touchWorkspaceActivity,
  assertWorkspaceGeneration,
  demoWorkspacePaths,
  withWorkspaceLifecycleLock,
  workspaceLifecycleLockDir
} = require('../lib/demo-workspace');
const { buildDemoFixtures } = require('../lib/demo-fixtures');
const { createDemoCameraHistory } = require('../lib/arcadia/demo-camera-history');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

const ANCHOR = '2026-03-15';

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function observeBusyLifecycleLockAttempt(lockDir) {
  const busyAttempt = deferred();
  const realMkdirSync = fs.mkdirSync.bind(fs);
  const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((directory, options) => {
    try {
      return realMkdirSync(directory, options);
    } catch (error) {
      if (path.resolve(String(directory)) === lockDir && error.code === 'EEXIST') {
        busyAttempt.resolve();
      }
      throw error;
    }
  });
  return { busyAttempt: busyAttempt.promise, restore: () => spy.mockRestore() };
}

function waitForLockAttemptOrCompletion(busyAttempt, operation, label) {
  return Promise.race([
    busyAttempt,
    operation.then(() => { throw new Error(`${label} completed before observing the held lifecycle lock.`); })
  ]);
}

function makeRoots() {
  const base = trackTempDir(path.join(os.tmpdir(), 'demo-lifecycle-lock-'));
  const notesDir = path.join(base, 'notes');
  const demoNotesDir = path.join(base, 'demo');
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(demoNotesDir, { recursive: true });
  return { notesDir, demoNotesDir };
}

function tPathsFor(result) {
  return {
    demo: true,
    terrariumId: result.terrariumId,
    workspaceRoot: result.workspaceRoot,
    workspaceGeneration: result.generation,
    observationsDir: demoWorkspacePaths(result.workspaceRoot).observationsDir
  };
}

describe('demo workspace lifecycle lock (issue #238 acceptance)', () => {
  test('lives OUTSIDE the workspace tree, is stable across replacement, and is distinct per workspace', () => {
    const rootA = path.resolve('/demo-root/aaaa');
    const rootB = path.resolve('/demo-root/bbbb');
    const lockA = workspaceLifecycleLockDir(rootA);
    // Not inside the swappable tree, and a sibling within the shared demo notes root.
    expect(lockA.startsWith(`${rootA}${path.sep}`)).toBe(false);
    expect(path.dirname(lockA)).toBe(path.dirname(rootA));
    // Stable for the same workspace, distinct for a different one.
    expect(workspaceLifecycleLockDir(rootA)).toBe(lockA);
    expect(workspaceLifecycleLockDir(rootB)).not.toBe(lockA);
  });

  test('writer wins first: a reset waits for an in-flight lifecycle-locked mutation to release', async () => {
    const { notesDir, demoNotesDir } = makeRoots();
    const workspaceKey = deriveWorkspaceKey('writer-wins');
    const first = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) });

    const entered = deferred();
    const release = deferred();
    const lockAttempt = observeBusyLifecycleLockAttempt(workspaceLifecycleLockDir(first.workspaceRoot));
    const outstanding = [];
    let hold;
    let resetPromise;
    let resetFinished = false;
    try {
      hold = withWorkspaceLifecycleLock(first.workspaceRoot, async () => {
        entered.resolve();
        await release.promise;
      });
      outstanding.push(hold);
      hold.catch(() => {});
      await Promise.race([
        entered.promise,
        hold.then(() => { throw new Error('The lock holder completed before entering its guarded mutation.'); })
      ]);

      // Start the competing reset only after the holder's guarded mutation confirms acquisition.
      resetPromise = provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) })
        .then(result => { resetFinished = true; return result; });
      outstanding.push(resetPromise);
      resetPromise.catch(() => {});
      await waitForLockAttemptOrCompletion(lockAttempt.busyAttempt, resetPromise, 'Reset');

      expect(resetFinished).toBe(false);
      expect(sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey }).generation).toBe(first.generation);

      release.resolve();
      const [, reset] = await Promise.all([hold, resetPromise]);
      expect(resetFinished).toBe(true);
      expect(reset.workspaceRoot).toBe(first.workspaceRoot);
    } finally {
      release.resolve();
      await Promise.allSettled(outstanding);
      lockAttempt.restore();
    }
  }, 15000);

  test('reset wins first: stale camera history fails closed without reading the replacement tree', async () => {
    const { notesDir, demoNotesDir } = makeRoots();
    const workspaceKey = deriveWorkspaceKey('reset-wins');
    const first = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) });
    const stalePaths = tPathsFor(first); // captured before the reset (generation G1)

    const reset = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) });
    expect(reset.generation).not.toBe(first.generation);

    const readFileSync = jest.fn(fs.readFileSync);
    const history = createDemoCameraHistory({ fs: { ...fs, readFileSync }, path, assertWorkspaceGeneration });
    expect(() => history.demoCameraFramesForDate(stalePaths, ANCHOR))
      .toThrow(expect.objectContaining({ code: 'DEMO_WORKSPACE_STALE' }));
    expect(readFileSync).not.toHaveBeenCalled();
    const currentPaths = tPathsFor(reset);
    const historyFile = path.join(currentPaths.observationsDir, `${ANCHOR}-observations.jsonl`);
    const before = fs.readFileSync(historyFile);
    const frames = history.demoCameraFramesForDate(currentPaths, ANCHOR);
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every(frame => frame.mtime instanceof Date)).toBe(true);
    expect(fs.readFileSync(historyFile)).toEqual(before);

    // The freshly reset tree carries the current generation and was not mutated by the stale writer.
    expect(sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey }).generation).toBe(reset.generation);
  }, 15000);

  test('sweep rechecks expiry under the lock and skips a workspace reactivated while it waited', async () => {
    const { notesDir, demoNotesDir } = makeRoots();
    const workspaceKey = deriveWorkspaceKey('sweep-reactivated');
    const prov = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) });
    const sweepNow = new Date('2026-03-15T00:30:00Z');
    const idleTtlMs = 60 * 60 * 1000;
    // At sweep start the workspace is already expired; activity is refreshed only after contention
    // is observed, so the under-lock expiry recheck must be responsible for retaining it.
    touchWorkspaceActivity(prov.workspaceRoot, new Date(sweepNow.getTime() - idleTtlMs - 1));

    const entered = deferred();
    const release = deferred();
    const lockAttempt = observeBusyLifecycleLockAttempt(workspaceLifecycleLockDir(prov.workspaceRoot));
    const outstanding = [];
    let hold;
    let sweepPromise;
    let sweepFinished = false;
    try {
      hold = withWorkspaceLifecycleLock(prov.workspaceRoot, async () => {
        entered.resolve();
        await release.promise;
      });
      outstanding.push(hold);
      hold.catch(() => {});
      await Promise.race([
        entered.promise,
        hold.then(() => { throw new Error('The lock holder completed before entering its guarded mutation.'); })
      ]);

      sweepPromise = sweepIdleSessionWorkspaces({ demoNotesDir, notesDir, idleTtlMs, now: sweepNow })
        .then(result => { sweepFinished = true; return result; });
      outstanding.push(sweepPromise);
      sweepPromise.catch(() => {});
      await waitForLockAttemptOrCompletion(lockAttempt.busyAttempt, sweepPromise, 'Sweep');

      expect(sweepFinished).toBe(false);
      expect(sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey, idleTtlMs, now: sweepNow }).expired).toBe(true);
      expect(fs.existsSync(prov.workspaceRoot)).toBe(true);

      touchWorkspaceActivity(prov.workspaceRoot, new Date(sweepNow.getTime() - 30 * 1000));
      expect(sessionWorkspaceStatus({ demoNotesDir, notesDir, workspaceKey, idleTtlMs, now: sweepNow }).expired).toBe(false);

      release.resolve();
      const [, result] = await Promise.all([hold, sweepPromise]);
      expect(sweepFinished).toBe(true);
      // Only a fresh expiry read after acquiring the lock can skip deletion: the workspace was
      // expired when the sweep began and was reactivated while the sweep was demonstrably waiting.
      expect(result.removed).toEqual([]);
      expect(fs.existsSync(prov.workspaceRoot)).toBe(true);
    } finally {
      release.resolve();
      await Promise.allSettled(outstanding);
      lockAttempt.restore();
    }
  }, 15000);

  test('releases the lifecycle lock even when the guarded mutation throws', async () => {
    const { notesDir, demoNotesDir } = makeRoots();
    const workspaceKey = deriveWorkspaceKey('release-on-error');
    const prov = await provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) });

    await expect(withWorkspaceLifecycleLock(prov.workspaceRoot, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    // A subsequent acquisition succeeds immediately, proving the lock was released on the error path.
    await expect(withWorkspaceLifecycleLock(prov.workspaceRoot, async () => 'reacquired')).resolves.toBe('reacquired');
  }, 15000);
});
