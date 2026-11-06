'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createPreparedRestoreDataset } = require('../lib/restore-prepared-dataset');

const hash = buf => crypto.createHash('sha256').update(buf).digest('hex');

describe('restore-prepared-dataset', () => {
  let scratchParent;

  beforeEach(() => {
    scratchParent = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-prep-test-'));
    fs.chmodSync(scratchParent, 0o700);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    try {
      fs.rmSync(scratchParent, { recursive: true, force: true });
    } catch (_) {}
  });

  test.each(['EIO', 'ENOSPC'])('replacement old-file stat is safely projected without changing bytes or quotas: %s', async code => {
    let armed = false, target;
    const raw = Object.assign(new Error('SECRET_STAT_MATERIAL'), { code, cause: new Error('SECRET_CAUSE'), errors: ['SECRET_NESTED'] });
    const customFs = { ...fs, lstatSync(file) { if (armed && file === target) throw raw; return fs.lstatSync(file); } };
    const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs, limits: { maxTotalBytes: 7 } });
    const original = await store.put('original', Buffer.from('keep'));
    target = path.join(scratchParent, fs.readdirSync(scratchParent)[0], '00000001.bin'); armed = true;
    const error = await store.replace('original', Buffer.from('other')).catch(error => error);
    expect(error).not.toBe(raw); expect(error.code).toBe(code === 'ENOSPC' ? 'RESTORE_DISK_FULL' : 'RESTORE_DATASET_IO_FAILED');
    expect(error.message).not.toContain('SECRET'); expect(error.cause).toBeUndefined(); expect(error.errors).toBeUndefined();
    expect(store.get('original')).toBe(original); expect(store.readBuffer('original')).toEqual(Buffer.from('keep'));
    await store.put('remaining-quota', Buffer.alloc(3)); armed = false;
    expect((await store.close()).cleanupComplete).toBe(true);
  });

  test('a substituted root symlink cannot change foreign directory permissions or contents', async () => {
    const foreign = path.join(scratchParent, 'foreign'); fs.mkdirSync(foreign, { mode: 0o755 }); fs.chmodSync(foreign, 0o755);
    let swapped = false, originalRoot;
    const customFs = { ...fs, lstatSync(file) {
      const stat = fs.lstatSync(file);
      if (!swapped && path.basename(file).startsWith('prepared-')) {
        swapped = true; originalRoot = file;
        fs.renameSync(file, `${file}.original`); fs.symlinkSync(foreign, file);
      }
      return stat;
    } };
    const error = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs }).catch(error => error);
    expect(error.code).toBe('RESTORE_DATASET_IO_FAILED'); expect(error.cleanup.cleanupComplete).toBe(false);
    expect(fs.statSync(foreign).mode & 0o777).toBe(0o755); expect(fs.readdirSync(foreign)).toEqual([]);
    expect(fs.lstatSync(originalRoot).isSymbolicLink()).toBe(true);
  });

  test.each(['stat', 'unlink', 'missing', 'root-swap'])('failed allocations retain exact ownership without deleting replacements: %s', async mode => {
    let active = false, allocated, rootPath;
    const customFs = { ...fs,
      openSync(file, ...args) { allocated = file; rootPath = path.dirname(file); active = true; return fs.openSync(file, ...args); },
      fstatSync(fd) { if (mode === 'stat' && active) throw new Error('injected stat failure'); return fs.fstatSync(fd); },
      writeSync() {
        if (mode === 'missing') fs.unlinkSync(allocated);
        if (mode === 'root-swap') { fs.renameSync(rootPath, `${rootPath}.original`); fs.mkdirSync(rootPath, { mode: 0o700 }); }
        throw new Error('injected write failure');
      },
      unlinkSync(file) { if (mode === 'unlink') throw new Error('injected unlink refusal'); return fs.unlinkSync(file); }
    };
    const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
    const error = await store.put('generated', Buffer.from('known data')).catch(error => error);
    expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
    if (mode === 'missing') expect(error.cleanup).toBeUndefined();
    else expect(error.cleanup).toMatchObject({ quiescent: true, cleanupComplete: false, retainedPaths: [allocated] });
    const outcome = await store.close();
    expect(outcome.cleanupComplete).toBe(mode === 'missing');
    if (mode === 'root-swap') expect(fs.statSync(rootPath).isDirectory()).toBe(true);
  });

  test('read failure plus close uncertainty preserves disk-full classification and fences deletion', async () => {
    let armed = false;
    const customFs = { ...fs,
      readSync(...args) { if (armed) throw Object.assign(new Error('private read failure'), { code: 'ENOSPC' }); return fs.readSync(...args); },
      closeSync(fd) { fs.closeSync(fd); if (armed) throw new Error('private close failure'); }
    };
    const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
    await store.put('generated', Buffer.from('known')); armed = true;
    let error; try { store.readBuffer('generated'); } catch (caught) { error = caught; }
    expect(error.code).toBe('RESTORE_DISK_FULL'); expect(error.cleanup.quiescent).toBe(false);
    expect((await store.close()).quiescent).toBe(false);
  });

  test.each(['failure', 'mismatch'])('realpath uncertainty after setup cannot reach file operations: %s', async mode => {
    let armed = false;
    const customFs = { ...fs, realpathSync(file) {
      if (armed) { if (mode === 'failure') throw new Error('injected realpath failure'); return '/different-private-root'; }
      return fs.realpathSync(file);
    } };
    const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs }); armed = true;
    await expect(store.put('generated', Buffer.from('known'))).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
    armed = false; expect((await store.close()).cleanupComplete).toBe(true);
  });

  test('typed-array replacement preserves exact bytes and already-removed directory cleanup succeeds', async () => {
    const customFs = { ...fs, rmdirSync(file) { fs.rmdirSync(file); throw Object.assign(new Error('already removed'), { code: 'ENOENT' }); } };
    const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
    await store.put('generated', Buffer.from('original'));
    const entry = await store.replace('generated', new Uint8Array([0, 255, 17]));
    expect(entry.buffer).toEqual(Buffer.from([0, 255, 17]));
    expect((await store.close()).cleanupComplete).toBe(true);
  });

  describe('MUSTFIX 1: safe error projection and close uncertainty', () => {
    test('raw allowlisted error with secret message/cause/errors is sanitized to fresh safe Error', async () => {
      const customFs = { ...fs };
      customFs.openSync = () => {
        const secretErr = new Error('LEAK_SECRET_KEY');
        secretErr.code = 'RESTORE_DATASET_IO_FAILED';
        secretErr.cause = new Error('LEAK_SECRET_CAUSE');
        secretErr.errors = ['LEAK_SECRET_SUBERROR'];
        secretErr.cleanup = { quiescent: 'forged', cleanupComplete: 'forged' };
        throw secretErr;
      };

      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      const caught = await store.put('secret.bin', Buffer.from('test')).catch(e => e);

      expect(caught.code).toBe('RESTORE_DATASET_IO_FAILED');
      expect(caught.message).not.toContain('LEAK_SECRET_KEY');
      expect(caught.cause).toBeUndefined();
      expect(caught.errors).toBeUndefined();
      expect(caught.cleanup).toBeUndefined();
      await store.close();
    });

    test('readBuffer close failure decrements activeReaders and surfaces close uncertainty', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('file.bin', Buffer.from('data'));

      let unsettledFd;
      customFs.closeSync = fd => {
        unsettledFd = fd;
        const err = new Error('fd close failed');
        err.code = 'EIO';
        throw err;
      };

      let thrown = null;
      try {
        store.readBuffer('file.bin');
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeTruthy();
      expect(thrown.code).toBe('RESTORE_DATASET_UNSETTLED');
      expect(thrown.cleanup).toMatchObject({
        quiescent: false,
        cleanupComplete: false,
        retainedPaths: expect.any(Array)
      });

      // The reader count settles, but an unconfirmed descriptor close still
      // fences deletion until process shutdown. Close the test-owned fd here.
      const outcome = await store.close();
      expect(outcome.quiescent).toBe(false);
      fs.closeSync(unsettledFd);
    });

    test('combined ENOSPC and close failure preserves RESTORE_DISK_FULL with cleanup uncertainty', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });

      customFs.writeSync = () => {
        const err = new Error('disk full');
        err.code = 'ENOSPC';
        throw err;
      };
      customFs.closeSync = fd => {
        fs.closeSync(fd);
        const err = new Error('close error');
        err.code = 'EIO';
        throw err;
      };

      const err = await store.put('fail.bin', Buffer.from('abc')).catch(e => e);
      expect(err.code).toBe('RESTORE_DISK_FULL');
      expect(err.cleanup).toMatchObject({
        quiescent: false,
        cleanupComplete: false
      });
      const cleanup = await store.close();
      expect(cleanup.quiescent).toBe(false);
      expect(fs.existsSync(err.cleanup.retainedPaths[0])).toBe(true);
    });
  });

  describe('MUSTFIX 2: temporary allocation identity capture, foreign replacement on failure, root replacement', () => {
    test('swapped temporary path before write failure retains foreign file/symlink and surfaces owned path', async () => {
      const customFs = { ...fs };
      let openedPath = null;
      const origOpen = customFs.openSync.bind(fs);
      customFs.openSync = (p, flags, mode) => {
        openedPath = p;
        return origOpen(p, flags, mode);
      };

      const decoyOutside = path.join(scratchParent, 'decoy-outside.txt');
      fs.writeFileSync(decoyOutside, 'foreign payload');

      customFs.writeSync = () => {
        // Swap opened file with symlink before write failure
        fs.unlinkSync(openedPath);
        fs.symlinkSync(decoyOutside, openedPath);
        const err = new Error('write failed');
        err.code = 'EIO';
        throw err;
      };

      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      const err = await store.put('swapped.bin', Buffer.from('data')).catch(e => e);

      expect(err.code).toBe('RESTORE_DATASET_IO_FAILED');
      // Foreign symlink must NOT have been unlinked!
      expect(fs.existsSync(openedPath)).toBe(true);
      expect(fs.lstatSync(openedPath).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(decoyOutside)).toBe(true);
      expect(err.cleanup).toMatchObject({
        cleanupComplete: false,
        retainedPaths: [openedPath]
      });

      await store.close();
    });

    test('opening failure parent root cleanup verifies captured root identity and refuses foreign root', async () => {
      const customFs = { ...fs };
      let createdSubroot = null;
      const origMkdir = customFs.mkdirSync.bind(fs);
      customFs.mkdirSync = (p, opts) => {
        createdSubroot = p;
        return origMkdir(p, opts);
      };

      customFs.realpathSync = p => {
        if (p === createdSubroot) {
          // Replace subroot with another directory
          fs.renameSync(createdSubroot, `${createdSubroot}.owned`);
          fs.mkdirSync(createdSubroot, { mode: 0o700 });
          // Cause opening to fail
          throw new Error('root validation simulated failure');
        }
        return fs.realpathSync(p);
      };

      const err = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs }).catch(e => e);
      expect(err.code).toBe('RESTORE_DATASET_IO_FAILED');
      // Replaced directory has different inode: must NOT be deleted by cleanup!
      expect(fs.existsSync(createdSubroot)).toBe(true);
      expect(err.cleanup.cleanupComplete).toBe(false);
      expect(err.cleanup.retainedPaths).toContain(createdSubroot);
    });
  });

  describe('MUSTFIX 4: subroot and old-file revalidation before every operation', () => {
    test('subroot swap/rename/symlink before put, get, read, replace, close is refused', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('entry.bin', Buffer.from('initial'));

      const subroot = fs.readdirSync(scratchParent)[0];
      const subrootPath = path.join(scratchParent, subroot);

      // Rename subroot away and put decoy symlink in its place
      const renamedSubroot = `${subrootPath}-renamed`;
      fs.renameSync(subrootPath, renamedSubroot);
      fs.symlinkSync(renamedSubroot, subrootPath);

      // put is refused
      await expect(store.put('new.bin', Buffer.from('data'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      // get is refused
      expect(() => store.get('entry.bin')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      // readBuffer is refused
      expect(() => store.readBuffer('entry.bin')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      // replace is refused
      await expect(store.replace('entry.bin', Buffer.from('update'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      // close refuses to delete through symlink
      const closeOutcome = await store.close();
      expect(closeOutcome.quiescent).toBe(true);
      expect(closeOutcome.cleanupComplete).toBe(false);
      expect(fs.existsSync(renamedSubroot)).toBe(true);
    });

    test('replace revalidates old file full ownership and rejects if size or mode mutated', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('mutated.bin', Buffer.from('initial-bytes'));

      const subroot = fs.readdirSync(scratchParent)[0];
      const subrootPath = path.join(scratchParent, subroot);
      const ownedFile = path.join(subrootPath, '00000001.bin');

      // Mutate mode to unsafe
      fs.chmodSync(ownedFile, 0o666);
      await expect(store.replace('mutated.bin', Buffer.from('new-bytes'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      // Restore mode, but mutate size
      fs.chmodSync(ownedFile, 0o600);
      fs.appendFileSync(ownedFile, 'tampered');
      await expect(store.replace('mutated.bin', Buffer.from('new-bytes'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      await store.close();
    });
  });

  describe('MUSTFIX 5: short positive I/O loops and zero-progress refusal', () => {
    test('write zero-progress refusal throws RESTORE_DATASET_IO_FAILED', async () => {
      const customFs = { ...fs };
      customFs.writeSync = () => 0; // zero progress

      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await expect(store.put('stall.bin', Buffer.from('abc'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('read zero-progress refusal throws RESTORE_DATASET_IO_FAILED', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('stall-read.bin', Buffer.from('hello'));

      customFs.readSync = () => 0; // zero progress
      expect(() => store.readBuffer('stall-read.bin')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      await store.close();
    });
  });

  describe('MUSTFIX 6: clean test isolation without untracked root directories', () => {
    test('foreign uid simulation uses strictly child test root', async () => {
      const isolatedParent = path.join(scratchParent, 'isolated-child');
      fs.mkdirSync(isolatedParent, { mode: 0o700 });

      const customFs = { ...fs };
      const origLstat = fs.lstatSync.bind(fs);
      let tamperUid = false;
      customFs.lstatSync = p => {
        const st = origLstat(p);
        if (tamperUid && p.endsWith('.bin')) {
          st.uid = (process.getuid?.() ?? 0) + 999;
          return st;
        }
        return st;
      };

      const store = await createPreparedRestoreDataset({ scratchParent: isolatedParent, fsImpl: customFs });
      await store.put('item.txt', Buffer.from('content'));

      tamperUid = true;
      await expect(store.replace('item.txt', Buffer.from('new'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });

      tamperUid = false;
      await store.close();
      expect(fs.existsSync(isolatedParent)).toBe(true);
    });
  });

  describe('cleanup outcomes and close idempotence', () => {
    test('close retains foreign files without deleting them', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('owned.txt', Buffer.from('owned bytes'));

      const subroot = fs.readdirSync(scratchParent)[0];
      const subrootPath = path.join(scratchParent, subroot);

      const foreignPath = path.join(subrootPath, 'foreign.txt');
      fs.writeFileSync(foreignPath, 'foreign unowned data');

      const outcome = await store.close();
      expect(outcome.quiescent).toBe(true);
      expect(outcome.cleanupComplete).toBe(false);
      expect(outcome.retainedPaths).toContain(subrootPath);
      expect(fs.existsSync(foreignPath)).toBe(true);
    });

    test('close retains owned file replaced by symlink without unlinking it', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('owned.txt', Buffer.from('data'));

      const subroot = fs.readdirSync(scratchParent)[0];
      const subrootPath = path.join(scratchParent, subroot);
      const ownedFile = path.join(subrootPath, '00000001.bin');

      const outside = path.join(scratchParent, 'outside.txt');
      fs.writeFileSync(outside, 'precious outside file');
      fs.unlinkSync(ownedFile);
      fs.symlinkSync(outside, ownedFile);

      const outcome = await store.close();
      expect(outcome.cleanupComplete).toBe(false);
      expect(outcome.retainedPaths).toContain(ownedFile);
      expect(fs.existsSync(outside)).toBe(true);
    });

    test('close handles unlinkSync errors gracefully', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('a.txt', Buffer.from('a'));

      customFs.unlinkSync = () => {
        const err = new Error('cannot unlink');
        err.code = 'EPERM';
        throw err;
      };

      const outcome = await store.close();
      expect(outcome.quiescent).toBe(true);
      expect(outcome.cleanupComplete).toBe(false);
      expect(outcome.retainedPaths.length).toBeGreaterThan(0);
    });

    test('close is idempotent', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('a.txt', Buffer.from('hello'));

      const res1 = await store.close();
      expect(res1).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [] });

      const res2 = await store.close();
      expect(res2).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
    });

    test('close during active writer returns quiescent false', async () => {
      const customFs = { ...fs };
      let closeOutcome = null;

      const activeWriterDir = path.join(scratchParent, 'active-writer-dir');
      fs.mkdirSync(activeWriterDir, { mode: 0o700 });
      const store2 = await createPreparedRestoreDataset({ scratchParent: activeWriterDir, fsImpl: customFs });

      const origWriteSync = fs.writeSync.bind(fs);
      let closeCalled = false;
      customFs.writeSync = (fd, buf, offset, length, pos) => {
        if (!closeCalled) {
          closeCalled = true;
          store2.close().then(res => {
            closeOutcome = res;
          });
        }
        return origWriteSync(fd, buf, offset, length, pos);
      };

      await expect(store2.put('slow.bin', Buffer.from('data'))).rejects.toHaveProperty('code', 'RESTORE_DATASET_IO_FAILED');
      expect(closeOutcome).toMatchObject({
        quiescent: false,
        cleanupComplete: false
      });

      const settled = await store2.close();
      expect(settled.quiescent).toBe(true);
    });

    test('operations fail after close', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('a.txt', Buffer.from('content'));
      await store.close();

      await expect(store.put('b.txt', Buffer.from('x'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await expect(store.replace('a.txt', Buffer.from('x'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      expect(() => store.get('a.txt')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      expect(() => store.readBuffer('a.txt')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
    });
  });

  describe('cancellation and safe abort reason leak prevention', () => {
    test('signal aborted before creation throws RESTORE_CANCELLED without leaking reason', async () => {
      const controller = new AbortController();
      controller.abort(new Error('SUPER_SECRET_LEAK_DATA'));

      const err = await createPreparedRestoreDataset({
        scratchParent,
        signal: controller.signal
      }).catch(e => e);

      expect(err.code).toBe('RESTORE_CANCELLED');
      expect(err.message).not.toContain('SUPER_SECRET_LEAK_DATA');
      expect(err.cause).toBeUndefined();
    });

    test('signal aborted during put throws RESTORE_CANCELLED and cleans up file', async () => {
      const controller = new AbortController();
      const store = await createPreparedRestoreDataset({ scratchParent, signal: controller.signal });

      controller.abort();
      await expect(store.put('aborted.bin', Buffer.from('abc'))).rejects.toMatchObject({
        code: 'RESTORE_CANCELLED'
      });

      const subroot = fs.readdirSync(scratchParent)[0];
      const files = fs.readdirSync(path.join(scratchParent, subroot));
      expect(files).toEqual([]);

      await store.close();
    });

    test('signal aborted during replace throws RESTORE_CANCELLED and preserves old entry', async () => {
      const controller = new AbortController();
      const store = await createPreparedRestoreDataset({ scratchParent, signal: controller.signal });
      const entry = await store.put('keep.txt', Buffer.from('original'));

      controller.abort('SECRET_REASON');
      const err = await store.replace('keep.txt', Buffer.from('new')).catch(e => e);

      expect(err.code).toBe('RESTORE_CANCELLED');
      expect(err.message).not.toContain('SECRET_REASON');
      expect(err.cause).toBeUndefined();

      expect(store.get('keep.txt')).toBe(entry);
      expect(() => store.readBuffer('keep.txt')).toThrow(expect.objectContaining({ code: 'RESTORE_CANCELLED' }));
      const subroot = path.join(scratchParent, fs.readdirSync(scratchParent)[0]);
      expect(fs.readFileSync(path.join(subroot, '00000001.bin'), 'utf8')).toBe('original');

      await store.close();
    });

    test('invalid signal object throws RESTORE_DATASET_IO_FAILED', async () => {
      await expect(createPreparedRestoreDataset({ scratchParent, signal: 'not-a-signal' })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });
  });

  describe('edge branch coverage: open/read failures and stat verifications', () => {
    test('realpath mismatch on scratch parent throws RESTORE_DATASET_IO_FAILED', async () => {
      const customFs = { ...fs };
      customFs.realpathSync = () => '/different/resolved/path';
      await expect(createPreparedRestoreDataset({ scratchParent, fsImpl: customFs })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });

    test('subroot stat with unsafe mode throws RESTORE_DATASET_IO_FAILED', async () => {
      const customFs = { ...fs };
      const origLstat = fs.lstatSync.bind(fs);
      customFs.lstatSync = p => {
        const st = origLstat(p);
        if (p.includes('prepared-')) {
          st.mode = 0o777;
          return st;
        }
        return st;
      };
      await expect(createPreparedRestoreDataset({ scratchParent, fsImpl: customFs })).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
    });

    test('put initial open fstat failure', async () => {
      const customFs = { ...fs };
      customFs.fstatSync = () => {
        const st = fs.statSync(scratchParent);
        st.isFile = () => false;
        return st;
      };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await expect(store.put('test.bin', Buffer.from('abc'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('replace initial temp open fstat failure', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('item.bin', Buffer.from('initial'));

      const origFstat = customFs.fstatSync.bind(fs);
      customFs.fstatSync = fd => {
        const st = origFstat(fd);
        st.isFile = () => false;
        return st;
      };

      await expect(store.replace('item.bin', Buffer.from('new'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('close called while put is in-flight causes put publication refusal', async () => {
      const customFs = { ...fs };
      let storeRef = null;
      const origChmod = fs.fchmodSync.bind(fs);
      customFs.fchmodSync = (fd, mode) => {
        if (storeRef) {
          storeRef.close();
        }
        return origChmod(fd, mode);
      };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      storeRef = store;

      await expect(store.put('racing.bin', Buffer.from('abc'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('close called while replace is in-flight causes replace publication refusal', async () => {
      const customFs = { ...fs };
      let storeRef = null;
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('racing2.bin', Buffer.from('initial'));

      storeRef = store;
      const origChmod = fs.fchmodSync.bind(fs);
      customFs.fchmodSync = (fd, mode) => {
        if (storeRef) {
          storeRef.close();
        }
        return origChmod(fd, mode);
      };

      await expect(store.replace('racing2.bin', Buffer.from('updated'))).rejects.toMatchObject({
        code: 'RESTORE_DATASET_IO_FAILED'
      });
      await store.close();
    });

    test('close handles ENOENT during file unlink', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('ghost.bin', Buffer.from('abc'));

      customFs.unlinkSync = p => {
        fs.unlinkSync(p);
        const err = new Error('not found');
        err.code = 'ENOENT';
        throw err;
      };

      const outcome = await store.close();
      expect(outcome.quiescent).toBe(true);
      expect(outcome.cleanupComplete).toBe(true);
    });

    test('close subroot stat mismatch retains subrootPath', async () => {
      const customFs = { ...fs };
      const origLstat = fs.lstatSync.bind(fs);
      let closing = false;
      customFs.lstatSync = p => {
        const st = origLstat(p);
        if (closing && p.includes('prepared-')) {
          st.isDirectory = () => false;
          return st;
        }
        return st;
      };

      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      closing = true;
      const outcome = await store.close();
      expect(outcome.cleanupComplete).toBe(false);
      expect(outcome.retainedPaths.length).toBeGreaterThan(0);
    });

    test('close recognizes positive absence after an external removal when all descriptors settled', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('a.bin', Buffer.from('hello'));

      const subroot = fs.readdirSync(scratchParent)[0];
      const subrootPath = path.join(scratchParent, subroot);
      fs.rmSync(subrootPath, { recursive: true, force: true });

      const outcome = await store.close();
      expect(outcome).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [] });
    });

    test('readBuffer openSync failure evaluates fd null in finally', async () => {
      const store = await createPreparedRestoreDataset({ scratchParent });
      await store.put('target.bin', Buffer.from('hello'));

      const subroot = fs.readdirSync(scratchParent)[0];
      const subrootPath = path.join(scratchParent, subroot);
      const filePath = path.join(subrootPath, '00000001.bin');
      fs.unlinkSync(filePath);

      expect(() => store.readBuffer('target.bin')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      await store.close();
    });

    test('readBuffer hash mismatch throws RESTORE_DATASET_IO_FAILED', async () => {
      const customFs = { ...fs };
      const store = await createPreparedRestoreDataset({ scratchParent, fsImpl: customFs });
      await store.put('corrupt.bin', Buffer.from('original data'));

      customFs.readSync = (fd, buf) => {
        Buffer.from('tampered data').copy(buf);
        return 13;
      };

      expect(() => store.readBuffer('corrupt.bin')).toThrow(
        expect.objectContaining({ code: 'RESTORE_DATASET_IO_FAILED' })
      );
      await store.close();
    });
  });
});
