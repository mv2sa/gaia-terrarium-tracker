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

  async function commit({ tPaths, stagedPath, commitUpload, rollbackUpload, publishUpload }) {
    if (tPaths?.demo !== true) return commitUpload();
    const workspaceRoot = tPaths.workspaceRoot;
    if (!workspaceRoot) throw quotaError();
    async function approve() {
      assertWorkspaceGeneration(tPaths);
      const incomingBytes = fs.statSync(stagedPath).size;
      if (directorySizeBytes(workspaceRoot) + incomingBytes > maxBytes) {
        throw quotaError();
      }
      const result = await commitUpload();
      try {
        assertWorkspaceGeneration(tPaths);
        if (directorySizeBytes(workspaceRoot) > maxBytes) {
          if (rollbackUpload && !publishUpload) await rollbackUpload(result);
          throw quotaError();
        }
        if (!publishUpload) return result;
        // A raw photo is still a private copy here. Publish synchronously under
        // the same generation fence, without charging its bytes a second time.
        assertWorkspaceGeneration(tPaths);
        return publishUpload(result, () => assertWorkspaceGeneration(tPaths));
      } finally {
        if (publishUpload) result.cleanup?.();
      }
    }
    return runExclusive(workspaceRoot, async () => {
      if (publishUpload) {
        return withWorkspaceLifecycleLock(workspaceRoot, async () => {
          const result = await approve();
          try { await touchWorkspaceActivity(workspaceRoot); } catch { /* already published */ }
          return result;
        });
      }
      const result = await approve();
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
