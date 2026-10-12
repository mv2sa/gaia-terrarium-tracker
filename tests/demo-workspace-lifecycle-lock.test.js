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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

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

    let released = false;
    let resetFinishedBeforeRelease = false;
    const hold = withWorkspaceLifecycleLock(first.workspaceRoot, async () => { await sleep(120); released = true; });
    // The reset must not be able to complete until the held mutation releases the lifecycle lock.
    const resetPromise = provisionSessionWorkspace({ demoNotesDir, notesDir, workspaceKey, scenario: buildDemoFixtures({ anchorDate: ANCHOR }) })
      .then(result => { if (!released) resetFinishedBeforeRelease = true; return result; });

    await hold;
    const reset = await resetPromise;
    expect(released).toBe(true);
    expect(resetFinishedBeforeRelease).toBe(false);
    expect(reset.workspaceRoot).toBe(first.workspaceRoot);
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
    // Make it look expired relative to the sweep clock below.
    touchWorkspaceActivity(prov.workspaceRoot, new Date('2026-03-13T00:00:00Z'));

    // Hold the lifecycle lock and, while the sweep is forced to wait for it, reactivate the workspace.
    const hold = withWorkspaceLifecycleLock(prov.workspaceRoot, async () => {
      touchWorkspaceActivity(prov.workspaceRoot, new Date('2026-03-15T00:29:30Z'));
      await sleep(80);
    });
    const sweepPromise = sweepIdleSessionWorkspaces({
      demoNotesDir,
      notesDir,
      idleTtlMs: 60 * 60 * 1000,
      now: new Date('2026-03-15T00:30:00Z')
    });

    await hold;
    const result = await sweepPromise;
    // Re-read under the lock saw the fresh activity, so the workspace is NOT deleted.
    expect(result.removed).toEqual([]);
    expect(fs.existsSync(prov.workspaceRoot)).toBe(true);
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
