'use strict';

const fs = require('fs');
const path = require('path');
const { withAnchoredDirsAsync } = require('../lib/report-artifact-io');
const { createTempDir, cleanupTempDir } = require('./helpers/report-io-fixture');

describe('report-async-anchor withAnchoredDirsAsync', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createTempDir();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  test('fails closed if required async filesystem collaborators are missing', async () => {
    await expect(withAnchoredDirsAsync({}, path, tempDir, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
    await expect(withAnchoredDirsAsync({ promises: {} }, path, tempDir, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('holds directory FDs open across await settlements and rechecks', async () => {
    const sub = path.join(tempDir, 'sub');
    fs.mkdirSync(sub, { mode: 0o700 });

    let capturedFd = null;
    const result = await withAnchoredDirsAsync(fs, path, tempDir, ['sub'], false, async (ctx) => {
      expect(ctx).toBeTruthy();
      expect(typeof ctx.dirFd).toBe('number');
      capturedFd = ctx.dirFd;

      const stat1 = fs.fstatSync(ctx.dirFd);
      expect(stat1.isDirectory()).toBe(true);

      await new Promise((resolve) => setImmediate(resolve));
      ctx.recheck();

      const stat2 = fs.fstatSync(ctx.dirFd);
      expect(stat2.ino).toBe(stat1.ino);
      return 'settled';
    });

    expect(result).toBe('settled');
    expect(() => fs.fstatSync(capturedFd)).toThrow();
  });

  test('creates missing segments when create=true and syncs parent', async () => {
    const result = await withAnchoredDirsAsync(fs, path, tempDir, ['created-dir'], true, async (ctx) => {
      expect(ctx.dirFd).toBeGreaterThan(0);
      await ctx.syncDir();
      ctx.markCommitted();
      return true;
    });

    expect(result).toBe(true);
    expect(fs.existsSync(path.join(tempDir, 'created-dir'))).toBe(true);
  });

  test('returns null when create=false and segment is absent (ENOENT only)', async () => {
    const result = await withAnchoredDirsAsync(fs, path, tempDir, ['absent'], false, async (ctx) => {
      expect(ctx).toBeNull();
      return 'not-found';
    });
    expect(result).toBe('not-found');
  });

  test('missing required async filesystem collaborators throws REPORT_PATH_UNSAFE', async () => {
    const fakeFs = {
      constants: fs.constants,
      promises: null
    };
    await expect(withAnchoredDirsAsync(fakeFs, path, tempDir, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('permission error during segment lookup throws REPORT_PATH_UNSAFE', async () => {
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        open: jest.fn(async (target, flags, mode) => {
          if (String(target).includes('/seg')) {
            throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
          }
          return fs.promises.open(target, flags, mode);
        })
      }
    };

    await expect(
      withAnchoredDirsAsync(fakeFs, path, tempDir, ['seg'], false, async () => 'ok')
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('root validation failures throw REPORT_PATH_UNSAFE', async () => {
    await expect(withAnchoredDirsAsync(fs, path, '', [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
    await expect(withAnchoredDirsAsync(fs, path, '   ', [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
    await expect(withAnchoredDirsAsync(fs, path, tempDir + '/.', [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
    await expect(withAnchoredDirsAsync(fs, path, tempDir, ['invalid/seg'], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });

    // Non-canonical root (symlink)
    const targetDir = path.join(tempDir, 'canonical');
    fs.mkdirSync(targetDir, { mode: 0o700 });
    const symlinkRoot = path.join(tempDir, 'symlink-root');
    fs.symlinkSync(targetDir, symlinkRoot);
    await expect(withAnchoredDirsAsync(fs, path, symlinkRoot, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });

    // Root realpathSync throwing EACCES
    const deniedFs = {
      ...fs,
      realpathSync: () => {
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
      }
    };
    await expect(withAnchoredDirsAsync(deniedFs, path, tempDir, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('missing root rethrows ENOENT directly', async () => {
    const missing = path.join(tempDir, 'nonexistent-root');
    await expect(withAnchoredDirsAsync(fs, path, missing, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('root not a directory throws REPORT_PATH_UNSAFE', async () => {
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        open: async (target, flags) => {
          const h = await fs.promises.open(target, flags);
          const origStat = h.stat.bind(h);
          h.stat = async () => {
            const s = await origStat();
            return Object.create(s, { isDirectory: { value: () => false } });
          };
          return h;
        }
      }
    };
    await expect(withAnchoredDirsAsync(fakeFs, path, tempDir, [], false, async () => {}))
      .rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('closes all FDs when async fn throws', async () => {
    let capturedFd = null;
    await expect(
      withAnchoredDirsAsync(fs, path, tempDir, [], false, async (ctx) => {
        capturedFd = ctx.dirFd;
        await new Promise((r) => setImmediate(r));
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(() => fs.fstatSync(capturedFd)).toThrow();
  });

  test('segment mkdir failure other than EEXIST throws REPORT_PATH_UNSAFE', async () => {
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        mkdir: jest.fn(async () => {
          throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        })
      }
    };

    await expect(
      withAnchoredDirsAsync(fakeFs, path, tempDir, ['new-seg'], true, async () => {})
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('reopening created segment directory failure throws REPORT_PATH_UNSAFE', async () => {
    let openCalls = 0;
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        open: jest.fn(async (target, flags, mode) => {
          if (String(target).includes('/new-seg')) {
            openCalls++;
            if (openCalls === 1) {
              throw Object.assign(new Error('not found'), { code: 'ENOENT' });
            }
            throw Object.assign(new Error('reopen failed'), { code: 'EIO' });
          }
          return fs.promises.open(target, flags, mode);
        })
      }
    };

    await expect(
      withAnchoredDirsAsync(fakeFs, path, tempDir, ['new-seg'], true, async () => {})
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('segment device mismatch throws REPORT_PATH_UNSAFE', async () => {
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          if (String(target).includes('/seg-dev')) {
            const origStat = h.stat.bind(h);
            h.stat = async () => {
              const s = await origStat();
              return Object.create(s, { dev: { value: 999999 } });
            };
          }
          return h;
        }
      }
    };
    const sub = path.join(tempDir, 'seg-dev');
    fs.mkdirSync(sub, { mode: 0o700 });

    await expect(
      withAnchoredDirsAsync(fakeFs, path, tempDir, ['seg-dev'], false, async () => {})
    ).rejects.toMatchObject({ code: 'REPORT_PATH_UNSAFE' });
  });

  test('first close error when not committed and no op error throws close error', async () => {
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          const origClose = h.close.bind(h);
          h.close = async () => {
            await origClose();
            throw new Error('close error');
          };
          return h;
        }
      }
    };

    await expect(
      withAnchoredDirsAsync(fakeFs, path, tempDir, [], false, async () => 'ok')
    ).rejects.toThrow('close error');
  });

  test('multiple close errors during cleanup record the first close error', async () => {
    const sub = path.join(tempDir, 'sub-multi');
    fs.mkdirSync(sub, { mode: 0o700 });
    let closeCount = 0;
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        open: async (target, flags, mode) => {
          const h = await fs.promises.open(target, flags, mode);
          const origClose = h.close.bind(h);
          h.close = async () => {
            closeCount++;
            await origClose();
            throw new Error(`close error ${closeCount}`);
          };
          return h;
        }
      }
    };

    await expect(
      withAnchoredDirsAsync(fakeFs, path, tempDir, ['sub-multi'], false, async () => 'ok')
    ).rejects.toThrow('close error 1');
  });

  test('segment mkdir throwing EEXIST is tolerated and continues', async () => {
    let mkdirCalled = false;
    const fakeFs = {
      ...fs,
      constants: fs.constants,
      promises: {
        ...fs.promises,
        mkdir: async (procPath, mode) => {
          mkdirCalled = true;
          fs.mkdirSync(procPath, mode);
          throw Object.assign(new Error('File exists'), { code: 'EEXIST' });
        }
      }
    };

    const result = await withAnchoredDirsAsync(fakeFs, path, tempDir, ['eexist-dir'], true, async (ctx) => {
      expect(ctx.dirFd).toBeGreaterThan(0);
      ctx.markCommitted();
      return 'eexist-handled';
    });

    expect(mkdirCalled).toBe(true);
    expect(result).toBe('eexist-handled');
  });
});
