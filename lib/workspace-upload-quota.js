'use strict';

function quotaError() {
  const err = new Error('Demo workspace exceeds its storage quota.');
  err.code = 'DEMO_WORKSPACE_OVERSIZED';
  return err;
}

function createWorkspaceUploadQuota(deps) {
  const {
    fs,
    maxBytes,
    directorySizeBytes,
    assertWorkspaceGeneration = () => {},
    touchWorkspaceActivity = () => {},
    withWorkspaceLifecycleLock = (_workspaceRoot, fn) => Promise.resolve().then(fn)
  } = deps;
  const queues = new Map();

  function runExclusive(workspaceRoot, task) {
    const previous = queues.get(workspaceRoot) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    queues.set(workspaceRoot, current);
    return current.finally(() => {
      if (queues.get(workspaceRoot) === current) queues.delete(workspaceRoot);
    });
  }

  async function commit({ tPaths, stagedPath, commitUpload, rollbackUpload }) {
    if (tPaths?.demo !== true) return commitUpload();
    const workspaceRoot = tPaths.workspaceRoot;
    if (!workspaceRoot) throw quotaError();
    return runExclusive(workspaceRoot, async () => {
      assertWorkspaceGeneration(tPaths);
      const incomingBytes = fs.statSync(stagedPath).size;
      if (directorySizeBytes(workspaceRoot) + incomingBytes > maxBytes) {
        throw quotaError();
      }
      const result = await commitUpload();
      assertWorkspaceGeneration(tPaths);
      if (directorySizeBytes(workspaceRoot) > maxBytes) {
        if (rollbackUpload) await rollbackUpload(result);
        throw quotaError();
      }
      // Record activity under the workspace lifecycle lock so it is mutually exclusive with the idle
      // sweep (a sweep can never delete a workspace whose fresh activity already committed). Best-effort:
      // the upload itself already succeeded, so a bump that races a delete must not fail the upload.
      await withWorkspaceLifecycleLock(workspaceRoot, () => touchWorkspaceActivity(workspaceRoot))
        .catch(() => {});
      return result;
    });
  }

  return { commit };
}

module.exports = { createWorkspaceUploadQuota };
