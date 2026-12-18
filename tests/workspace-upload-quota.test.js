'use strict';

const { createWorkspaceUploadQuota } = require('../lib/workspace-upload-quota');

function demoPaths() {
  return {
    demo: true,
    workspaceRoot: '/demo/session-a'
  };
}

describe('workspace upload quota', () => {
  test.each(['stale', 'oversized', 'published'])('deferred photo cleanup stays inside the queue and lock: %s', async outcome => {
    const events = [];
    let locked = false, stale = false, bytes = 3;
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: () => ({ size: 7 }) }, maxBytes: 10,
      directorySizeBytes() {
        if (bytes === 10 && outcome === 'stale') stale = true;
        return bytes;
      },
      assertWorkspaceGeneration() {
        if (stale) throw Object.assign(new Error('replacement'), { code: 'DEMO_WORKSPACE_STALE' });
      },
      async withWorkspaceLifecycleLock(_root, work) {
        locked = true;
        try { return await work(); } finally { locked = false; }
      },
      touchWorkspaceActivity() { events.push(['touch', locked]); throw new Error('busy'); }
    });
    const result = quota.commit({ tPaths: demoPaths(), stagedPath: '/staging/photo',
      commitUpload() {
        events.push(['prepare', locked]);
        bytes = outcome === 'oversized' ? 11 : 10;
        return { cleanup: () => events.push(['cleanup', locked]) };
      },
      publishUpload() { events.push(['publish', locked]); return 'saved'; }
    });
    if (outcome === 'published') {
      await expect(result).resolves.toBe('saved');
      expect(events).toEqual([['prepare', true], ['publish', true], ['cleanup', true], ['touch', true]]);
    } else {
      await expect(result).rejects.toMatchObject({ code: outcome === 'stale' ? 'DEMO_WORKSPACE_STALE' : 'DEMO_WORKSPACE_OVERSIZED' });
      expect(events).toEqual([['prepare', true], ['cleanup', true]]);
    }
  });

  test('leaves real uploads unchanged', async () => {
    const commitUpload = jest.fn(() => ({ path: '/notes/photo.jpg' }));
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn() },
      maxBytes: 10,
      directorySizeBytes: jest.fn()
    });

    await expect(quota.commit({
      tPaths: { demo: false },
      stagedPath: '/tmp/upload.jpg',
      commitUpload
    })).resolves.toEqual({ path: '/notes/photo.jpg' });
    expect(commitUpload).toHaveBeenCalledTimes(1);
  });

  test('uses a no-op activity touch when a successful Demo commit omits that dependency', async () => {
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 1 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => 1)
    });
    await expect(quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/upload.jpg',
      commitUpload: async () => ({ path: '/demo/session-a/photo.jpg' })
    })).resolves.toEqual({ path: '/demo/session-a/photo.jpg' });
  });

  test('a failing lifecycle-locked activity touch is swallowed and never fails an otherwise-successful Demo commit', async () => {
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 1 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => 1),
      touchWorkspaceActivity: jest.fn(() => { throw new Error('activity write failed'); })
    });
    await expect(quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/upload.jpg',
      commitUpload: async () => ({ path: '/demo/session-a/photo.jpg' })
    })).resolves.toEqual({ path: '/demo/session-a/photo.jpg' });
  });

  test('rejects missing workspace identity and over-quota incoming bytes before commit', async () => {
    const commitUpload = jest.fn();
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 6 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => 5)
    });

    await expect(quota.commit({
      tPaths: { demo: true },
      stagedPath: '/tmp/upload.jpg',
      commitUpload
    })).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_OVERSIZED' });
    await expect(quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/upload.jpg',
      commitUpload
    })).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_OVERSIZED' });
    expect(commitUpload).not.toHaveBeenCalled();
  });

  test('serializes reservations so concurrent Demo uploads cannot overshoot the workspace cap', async () => {
    let workspaceBytes = 0;
    const committed = [];
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 6 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => workspaceBytes),
      touchWorkspaceActivity: jest.fn()
    });
    const commit = name => quota.commit({
      tPaths: demoPaths(),
      stagedPath: `/tmp/${name}.jpg`,
      commitUpload: async () => {
        workspaceBytes += 6;
        committed.push(name);
        return { name };
      }
    });

    const results = await Promise.allSettled([commit('first'), commit('second')]);

    expect(results[0]).toMatchObject({ status: 'fulfilled', value: { name: 'first' } });
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'DEMO_WORKSPACE_OVERSIZED' })
    });
    expect(committed).toEqual(['first']);
  });

  test('rolls back a committed file when the post-commit size recheck exceeds the cap', async () => {
    let workspaceBytes = 4;
    const rollbackUpload = jest.fn(() => { workspaceBytes = 4; });
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 5 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => workspaceBytes)
    });

    await expect(quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/upload.jpg',
      commitUpload: () => {
        workspaceBytes = 11;
        return { path: '/demo/session-a/photo.jpg' };
      },
      rollbackUpload
    })).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_OVERSIZED' });
    expect(rollbackUpload).toHaveBeenCalledWith({ path: '/demo/session-a/photo.jpg' });
  });

  test('continues the workspace queue after a failed commit and supports post-check rejection without rollback', async () => {
    let workspaceBytes = 0;
    const touchWorkspaceActivity = jest.fn();
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 1 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => workspaceBytes),
      touchWorkspaceActivity
    });
    const failed = quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/failed.jpg',
      commitUpload: async () => { throw new Error('commit failed'); }
    });
    const succeeded = quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/succeeded.jpg',
      commitUpload: async () => ({ path: '/demo/session-a/succeeded.jpg' })
    });

    await expect(failed).rejects.toThrow('commit failed');
    await expect(succeeded).resolves.toEqual({ path: '/demo/session-a/succeeded.jpg' });
    expect(touchWorkspaceActivity).toHaveBeenCalledWith('/demo/session-a');

    workspaceBytes = 0;
    await expect(quota.commit({
      tPaths: demoPaths(),
      stagedPath: '/tmp/post-check.jpg',
      commitUpload: async () => {
        workspaceBytes = 11;
        return { path: '/demo/session-a/post-check.jpg' };
      }
    })).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_OVERSIZED' });
  });

  test('rejects a commit whose workspace generation changes before post-commit persistence', async () => {
    const stale = Object.assign(new Error('workspace changed'), {
      code: 'DEMO_WORKSPACE_STALE'
    });
    const assertWorkspaceGeneration = jest.fn()
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => { throw stale; });
    const touchWorkspaceActivity = jest.fn();
    const quota = createWorkspaceUploadQuota({
      fs: { statSync: jest.fn(() => ({ size: 1 })) },
      maxBytes: 10,
      directorySizeBytes: jest.fn(() => 1),
      assertWorkspaceGeneration,
      touchWorkspaceActivity
    });

    await expect(quota.commit({
      tPaths: { ...demoPaths(), workspaceGeneration: 'generation-a' },
      stagedPath: '/tmp/upload.jpg',
      commitUpload: async () => ({ path: '/demo/session-a/photo.jpg' })
    })).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_STALE' });
    expect(assertWorkspaceGeneration).toHaveBeenCalledTimes(2);
    expect(touchWorkspaceActivity).not.toHaveBeenCalled();
  });
});
