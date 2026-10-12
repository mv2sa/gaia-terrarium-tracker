'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  assertLinuxAndConstants,
  validateSegment,
  assertProcFdPath,
  withAnchoredDirs,
  readCareFileAnchored,
  appendCareFileAnchored,
  writePreferenceAnchored,
  LEDGER_READ_LIMIT,
  LEDGER_APPEND_LIMIT,
  PREFERENCE_LIMIT
} = require('../lib/resident-care-anchor');

describe('resident-care-anchor', () => {
  const roots = [];
  afterEach(() => {
    jest.restoreAllMocks();
    for (const r of roots.splice(0)) {
      try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeTmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anchor-test-'));
    roots.push(dir);
    return dir;
  }

  describe('assertLinuxAndConstants and validateSegment', () => {
    test('assertLinuxAndConstants rejects non-linux platform or missing constants', () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      try {
        expect(() => assertLinuxAndConstants(fs, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
      expect(() => assertLinuxAndConstants({ constants: {} }, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(() => assertLinuxAndConstants({ constants: { O_DIRECTORY: 0, O_NOFOLLOW: 1, O_NONBLOCK: 1 } }, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(() => assertLinuxAndConstants({ constants: { O_DIRECTORY: 1, O_NOFOLLOW: -1, O_NONBLOCK: 1 } }, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(() => assertLinuxAndConstants({ constants: { O_DIRECTORY: 1, O_NOFOLLOW: 1, O_NONBLOCK: 'bad' } }, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(() => assertLinuxAndConstants(null, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('validateSegment rejects invalid segment names', () => {
      for (const seg of [null, undefined, 123, '', ' ', 'a/b', 'a\\b', 'a\0b', '.', '..']) {
        expect(() => validateSegment(seg, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      }
      expect(() => validateSegment('valid-segment', 'TEST')).not.toThrow();
    });

    test('assertProcFdPath checks readlink match and maps failures to PATH_UNSAFE', () => {
      const root = makeTmp();
      const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        expect(() => assertProcFdPath(fs, fd, root, 'TEST')).not.toThrow();
        expect(() => assertProcFdPath(fs, fd, '/different/path', 'TEST')).toThrow('TEST_PATH_UNSAFE');
        const mockFs = { ...fs, readlinkSync: () => { throw new Error('proc missing'); } };
        expect(() => assertProcFdPath(mockFs, fd, root, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      } finally {
        fs.closeSync(fd);
      }
    });
  });

  describe('withAnchoredDirs', () => {
    test('propagates raw ENOENT if root is absent and rejects non-resolved root or non-directory', () => {
      const nonExistent = path.join(os.tmpdir(), 'definitely-absent-' + Date.now());
      expect(() => withAnchoredDirs(fs, path, nonExistent, ['care'], false, () => {}, 'TEST'))
        .toThrow(expect.objectContaining({ code: 'ENOENT' }));

      expect(() => withAnchoredDirs(fs, path, null, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(() => withAnchoredDirs(fs, path, '', ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(() => withAnchoredDirs(fs, path, './relative', ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');

      const root = makeTmp();
      const fileAsRoot = path.join(root, 'file');
      fs.writeFileSync(fileAsRoot, 'data');
      expect(() => withAnchoredDirs(fs, path, fileAsRoot, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('with create=false returns fn(null) when segment is absent', () => {
      const root = makeTmp();
      let called = false;
      const res = withAnchoredDirs(fs, path, root, ['care'], false, ctx => {
        called = true;
        expect(ctx).toBeNull();
        return 'absent_ok';
      }, 'TEST');
      expect(called).toBe(true);
      expect(res).toBe('absent_ok');
    });

    test('with create=true creates 0700 segment, fsyncs parent, and executes fn(ctx)', () => {
      const root = makeTmp();
      const res = withAnchoredDirs(fs, path, root, ['care'], true, ctx => {
        expect(ctx.dirFd).toBeGreaterThan(0);
        expect(ctx.dirWant).toBe(path.join(root, 'care'));
        expect(() => ctx.recheck()).not.toThrow();
        ctx.markCommitted();
        return 'created_ok';
      }, 'TEST');
      expect(res).toBe('created_ok');
      const careDir = path.join(root, 'care');
      expect(fs.existsSync(careDir)).toBe(true);
      const stat = fs.statSync(careDir);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
    });

    test('rejects segment if not a directory or dev mismatch or open error', () => {
      const root = makeTmp();
      fs.writeFileSync(path.join(root, 'care'), 'file');
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');

      const origFstatSync = fs.fstatSync;
      let fstatCount = 0;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        fstatCount++;
        const st = origFstatSync.call(fs, fd);
        if (fstatCount > 1) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 });
        }
        return st;
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], true, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('reverse closes descriptors and does not mask prior error or committed close error', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));

      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {
        throw new Error('user_failure');
      }, 'TEST')).toThrow('user_failure');

      const origCloseSync = fs.closeSync;
      let closeFail = true;
      jest.spyOn(fs, 'closeSync').mockImplementation(fd => {
        if (closeFail) throw new Error('close_failed');
        return origCloseSync.call(fs, fd);
      });

      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => 'res', 'TEST')).toThrow('close_failed');

      const res = withAnchoredDirs(fs, path, root, ['care'], false, ctx => {
        ctx.markCommitted();
        return 'committed_value';
      }, 'TEST');
      expect(res).toBe('committed_value');
    });

    test('rejects if segment mkdirSync throws error other than EEXIST', () => {
      const root = makeTmp();
      jest.spyOn(fs, 'mkdirSync').mockImplementation(() => {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], true, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('rejects if segment reopen fails after mkdirSync', () => {
      const root = makeTmp();
      let openCalls = 0;
      const origOpenSync = fs.openSync;
      jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
        openCalls++;
        if (openCalls === 2) {
          const err = new Error('ENOENT: no such file or directory');
          err.code = 'ENOENT';
          throw err;
        }
        if (openCalls === 3) throw new Error('EPERM: operation not permitted');
        return origOpenSync.apply(fs, args);
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], true, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('rejects if segStat.isDirectory is not a function', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      let fstatCount = 0;
      const origFstatSync = fs.fstatSync;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        fstatCount++;
        const st = origFstatSync.call(fs, fd);
        if (fstatCount > 1) return { ...st, isDirectory: null };
        return st;
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('ignores EEXIST when mkdirSync races and succeeds reopening segment', () => {
      const root = makeTmp();
      const origMkdirSync = fs.mkdirSync;
      jest.spyOn(fs, 'mkdirSync').mockImplementation((dirPath, mode) => {
        origMkdirSync.call(fs, dirPath, mode);
        const err = new Error('EEXIST: file already exists');
        err.code = 'EEXIST';
        throw err;
      });
      const res = withAnchoredDirs(fs, path, root, ['care'], true, ctx => {
        expect(ctx.dirFd).toBeGreaterThan(0);
        return 'raced_eexist_ok';
      }, 'TEST');
      expect(res).toBe('raced_eexist_ok');
    });

    test('propagates raw ENOENT if root is unlinked immediately after realpathSync', () => {
      const root = makeTmp();
      const origOpenSync = fs.openSync;
      let firstOpen = true;
      jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
        if (firstOpen) {
          firstOpen = false;
          const err = new Error('ENOENT: no such file or directory');
          err.code = 'ENOENT';
          throw err;
        }
        return origOpenSync.apply(fs, args);
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST'))
        .toThrow(expect.objectContaining({ code: 'ENOENT' }));
    });

    test('closes every opened segment descriptor on fstat, dev mismatch, or readlink failure without leaking fds (Item A)', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      const fdBefore = fs.readdirSync('/proc/self/fd').length;

      let fstatCount = 0;
      const origFstatSync = fs.fstatSync;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        fstatCount++;
        if (fstatCount === 2) throw new Error('fstat_failure');
        return origFstatSync.call(fs, fd);
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST')).toThrow('fstat_failure');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdBefore);
      fs.fstatSync.mockRestore();

      fstatCount = 0;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        fstatCount++;
        const st = origFstatSync.call(fs, fd);
        if (fstatCount === 2) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 });
        return st;
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdBefore);
      fs.fstatSync.mockRestore();

      let readlinkCount = 0;
      const origReadlinkSync = fs.readlinkSync;
      jest.spyOn(fs, 'readlinkSync').mockImplementation(p => {
        readlinkCount++;
        if (readlinkCount === 2) return '/proc/drifted/care';
        return origReadlinkSync.call(fs, p);
      });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      expect(fs.readdirSync('/proc/self/fd').length).toBe(fdBefore);
      fs.readlinkSync.mockRestore();
    });

    test('rechecks held directories before returning null when child segment is absent (Item E)', () => {
      const root = makeTmp();
      let readlinkCount = 0;
      const origReadlinkSync = fs.readlinkSync;
      jest.spyOn(fs, 'readlinkSync').mockImplementation(p => {
        readlinkCount++;
        if (readlinkCount === 2) return '/moved/root';
        return origReadlinkSync.call(fs, p);
      });

      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {}, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      fs.readlinkSync.mockRestore();

      let nullReturned = false;
      withAnchoredDirs(fs, path, root, ['care'], false, ctx => { nullReturned = ctx === null; }, 'TEST');
      expect(nullReturned).toBe(true);
    });

    test('never masks primary operation error with close error (Item D)', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));

      const origCloseSync = fs.closeSync;
      jest.spyOn(fs, 'closeSync').mockImplementation(() => { throw new Error('close_failure'); });
      expect(() => withAnchoredDirs(fs, path, root, ['care'], false, () => {
        throw new Error('PRIMARY_OP_ERROR');
      }, 'TEST')).toThrow('PRIMARY_OP_ERROR');
      fs.closeSync.mockRestore();
    });
  });

  describe('readCareFileAnchored', () => {
    test('reads valid file completely within limit', () => {
      const root = makeTmp();
      const care = path.join(root, 'care');
      fs.mkdirSync(care);
      fs.writeFileSync(path.join(care, 'test.jsonl'), 'line 1\nline 2\n');
      const bytes = readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST');
      expect(bytes.toString('utf8')).toBe('line 1\nline 2\n');
    });

    test('returns null when directory or file is absent', () => {
      const root = makeTmp();
      expect(readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toBeNull();
      fs.mkdirSync(path.join(root, 'care'));
      expect(readCareFileAnchored(fs, path, root, ['care'], 'nonexistent.jsonl', 1024, 'TEST')).toBeNull();
    });

    test('rejects multi-link, non-regular file, readlink mismatch, or size > limit', () => {
      const root = makeTmp();
      const care = path.join(root, 'care');
      fs.mkdirSync(care);
      const file = path.join(care, 'test.jsonl');
      fs.writeFileSync(file, 'a'.repeat(200));

      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 100, 'TEST')).toThrow('TEST_READ_LIMIT');

      const link = path.join(care, 'hardlink.jsonl');
      try {
        fs.linkSync(file, link);
        expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('TEST_PATH_UNSAFE');
        fs.unlinkSync(link);
      } catch (e) {
        if (e.code !== 'EPERM') throw e;
      }

      const origReadlink = fs.readlinkSync;
      let count = 0;
      jest.spyOn(fs, 'readlinkSync').mockImplementation(p => {
        count++;
        if (count > 2) return '/fake/mismatched/path';
        return origReadlink.call(fs, p);
      });
      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('TEST_PATH_UNSAFE');
    });

    test('handles non-blocking FIFO without hanging and maps open errors to PATH_UNSAFE', () => {
      const root = makeTmp();
      const care = path.join(root, 'care');
      fs.mkdirSync(care);
      const fifoPath = path.join(care, 'fifo_file');
      try {
        execFileSync('mkfifo', [fifoPath]);
        expect(() => readCareFileAnchored(fs, path, root, ['care'], 'fifo_file', 1024, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    });

    test('detects short read count 0 and probe growth mismatch', () => {
      const root = makeTmp();
      const care = path.join(root, 'care');
      fs.mkdirSync(care);
      const file = path.join(care, 'test.jsonl');
      fs.writeFileSync(file, 'sample data');

      const origReadSync = fs.readSync;
      jest.spyOn(fs, 'readSync').mockImplementation((fd, buf, offset, len, pos) => {
        if (offset === 0) return 0;
        return origReadSync.call(fs, fd, buf, offset, len, pos);
      });
      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('TEST_LEDGER_CHANGED');
      fs.readSync.mockRestore();

      let fstatCalls = 0;
      const origFstatSync = fs.fstatSync;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        fstatCalls++;
        const st = origFstatSync.call(fs, fd);
        if (fstatCalls > 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: st.size + 1 });
        }
        return st;
      });
      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('TEST_LEDGER_CHANGED');
    });

    test('rechecks held directories before returning null on leaf open ENOENT to prevent absence drift (Item E)', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));

      const origReadlinkSync = fs.readlinkSync;
      let count = 0;
      jest.spyOn(fs, 'readlinkSync').mockImplementation(p => {
        count++;
        if (count === 3) return '/drifted/root';
        return origReadlinkSync.call(fs, p);
      });

      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('TEST_PATH_UNSAFE');
      fs.readlinkSync.mockRestore();
      expect(readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toBeNull();
    });

    test('propagates leaf close error during read if reading succeeded without error', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      fs.writeFileSync(path.join(root, 'care/test.jsonl'), 'data');

      let closeCalls = 0;
      const origCloseSync = fs.closeSync;
      jest.spyOn(fs, 'closeSync').mockImplementation(fd => {
        closeCalls++;
        if (closeCalls === 1) throw new Error('LEAF_CLOSE_READ_ERROR');
        return origCloseSync.call(fs, fd);
      });

      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('LEAF_CLOSE_READ_ERROR');
      fs.closeSync.mockRestore();
    });

    test('does not mask reading error with leaf close error', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      fs.writeFileSync(path.join(root, 'care/test.jsonl'), 'data');

      const origReadSync = fs.readSync;
      jest.spyOn(fs, 'readSync').mockImplementation(() => 0);
      const origCloseSync = fs.closeSync;
      jest.spyOn(fs, 'closeSync').mockImplementation(() => { throw new Error('CLOSE_ERROR_SHOULD_BE_IGNORED'); });

      expect(() => readCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', 1024, 'TEST')).toThrow('TEST_LEDGER_CHANGED');
      fs.readSync.mockRestore();
      fs.closeSync.mockRestore();
    });
  });

  describe('appendCareFileAnchored', () => {
    test('enforces LEDGER_APPEND_LIMIT capacity cap before opening or mkdir', () => {
      const root = makeTmp();
      const hugeBytes = Buffer.alloc(LEDGER_APPEND_LIMIT);
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', hugeBytes, { test: 1 }, 'TEST'))
        .toThrow('TEST_LEDGER_CAPACITY');
      expect(fs.existsSync(path.join(root, 'care'))).toBe(false);
    });

    test('creates new leaf with 0600 on first append, appends to existing leaf on subsequent append', () => {
      const root = makeTmp();
      const event1 = { v: 1, msg: 'first' };
      appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), event1, 'TEST');
      const file = path.join(root, 'care/test.jsonl');
      expect(fs.existsSync(file)).toBe(true);
      const stat1 = fs.statSync(file);
      expect(stat1.mode & 0o777).toBe(0o600);
      const read1 = fs.readFileSync(file);
      expect(read1.toString('utf8')).toBe(`${JSON.stringify(event1)}\n`);

      const event2 = { v: 2, msg: 'second' };
      appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', read1, event2, 'TEST');
      const read2 = fs.readFileSync(file);
      expect(read2.toString('utf8')).toBe(`${JSON.stringify(event1)}\n${JSON.stringify(event2)}\n`);
    });

    test('cleans up own empty created leaf on prewrite validation failure', () => {
      const root = makeTmp();
      const origFstatSync = fs.fstatSync;
      let count = 0;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        count++;
        const st = origFstatSync.call(fs, fd);
        if (count === 3) return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { nlink: 2 });
        return st;
      });

      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
      expect(fs.existsSync(path.join(root, 'care/test.jsonl'))).toBe(false);
    });

    test('NEVER unlinks or truncates partial or nonzero bytes after IO error during write', () => {
      const root = makeTmp();
      const file = path.join(root, 'care/test.jsonl');
      fs.mkdirSync(path.join(root, 'care'));
      fs.writeFileSync(file, 'initial\n');

      jest.spyOn(fs, 'writeSync').mockImplementation(() => {
        const err = new Error('EIO: input/output error');
        err.code = 'EIO';
        throw err;
      });

      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.from('initial\n'), { v: 2 }, 'TEST'))
        .toThrow('EIO');
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe('initial\n');
    });

    test('handles short writes in loop', () => {
      const root = makeTmp();
      const origWriteSync = fs.writeSync;
      let writeCalls = 0;
      jest.spyOn(fs, 'writeSync').mockImplementation((fd, buf, offset, len) => {
        writeCalls++;
        return origWriteSync.call(fs, fd, buf, offset, Math.min(1, len));
      });

      const event = { id: 1 };
      appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), event, 'TEST');
      expect(writeCalls).toBeGreaterThan(1);
      const read = fs.readFileSync(path.join(root, 'care/test.jsonl'), 'utf8');
      expect(read).toBe(`${JSON.stringify(event)}\n`);
    });

    test('rejects if leaf reopen fails after EEXIST on zero bytes append', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      let openCalls = 0;
      const origOpenSync = fs.openSync;
      jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
        openCalls++;
        if (openCalls === 3) {
          const err = new Error('EEXIST: file already exists');
          err.code = 'EEXIST';
          throw err;
        }
        if (openCalls === 4) throw new Error('EPERM: operation not permitted');
        return origOpenSync.apply(fs, args);
      });
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
    });

    test('rejects if initial open on zero bytes append throws error other than EEXIST', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      let openCalls = 0;
      const origOpenSync = fs.openSync;
      jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
        openCalls++;
        if (openCalls === 3) {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return origOpenSync.apply(fs, args);
      });
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
    });

    test('rejects with LEDGER_CHANGED if leaf file is missing on non-zero bytes append', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.from('existing\n'), { v: 2 }, 'TEST'))
        .toThrow('TEST_LEDGER_CHANGED');
    });

    test('rejects if open on non-zero bytes append throws error other than ENOENT', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));
      fs.writeFileSync(path.join(root, 'care/test.jsonl'), 'existing\n');
      let openCalls = 0;
      const origOpenSync = fs.openSync;
      jest.spyOn(fs, 'openSync').mockImplementation((...args) => {
        openCalls++;
        if (openCalls === 3) {
          const err = new Error('EACCES: permission denied');
          err.code = 'EACCES';
          throw err;
        }
        return origOpenSync.apply(fs, args);
      });
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.from('existing\n'), { v: 2 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
    });

    test('rejects if leaf initialStat.isFile is not a function', () => {
      const root = makeTmp();
      let count = 0;
      const origFstatSync = fs.fstatSync;
      jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
        count++;
        const st = origFstatSync.call(fs, fd);
        if (count === 3) return { ...st, isFile: null };
        return st;
      });
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
    });

    test('adversarial replacement of newly created empty file is NOT unlinked and original bytes are retained (Item B)', () => {
      const root = makeTmp();
      const careDir = path.join(root, 'care');
      fs.mkdirSync(careDir);

      const origReadlinkSync = fs.readlinkSync;
      let readlinkCalls = 0;
      jest.spyOn(fs, 'readlinkSync').mockImplementation(p => {
        readlinkCalls++;
        if (readlinkCalls === 3) {
          fs.renameSync(path.join(careDir, 'test.jsonl'), path.join(careDir, 'owned_stolen.jsonl'));
          fs.writeFileSync(path.join(careDir, 'test.jsonl'), '');
          return '/fake/drifted';
        }
        return origReadlinkSync.call(fs, p);
      });

      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
      fs.readlinkSync.mockRestore();

      expect(fs.existsSync(path.join(careDir, 'test.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(careDir, 'owned_stolen.jsonl'))).toBe(true);
    });

    test('adversarial non-empty replacement or symlink replacement at procLeaf is NOT unlinked (Item B)', () => {
      const root = makeTmp();
      const careDir = path.join(root, 'care');
      fs.mkdirSync(careDir);
      const extFile = path.join(root, 'ext_victim.txt');
      fs.writeFileSync(extFile, 'precious_external_data\n');

      const origReadlinkSync = fs.readlinkSync;
      let calls = 0;
      jest.spyOn(fs, 'readlinkSync').mockImplementation(p => {
        calls++;
        if (calls === 3) {
          fs.unlinkSync(path.join(careDir, 'test.jsonl'));
          fs.symlinkSync(extFile, path.join(careDir, 'test.jsonl'));
          return '/fake/drifted';
        }
        return origReadlinkSync.call(fs, p);
      });

      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
      fs.readlinkSync.mockRestore();
      expect(fs.readFileSync(extFile, 'utf8')).toBe('precious_external_data\n');
    });

    test('writeSync returning count <= 0 or invalid throws EIO within 5s and retains partial bytes (Item C)', () => {
      const root = makeTmp();
      fs.mkdirSync(path.join(root, 'care'));

      const origWriteSync = fs.writeSync;
      jest.spyOn(fs, 'writeSync').mockImplementation(() => 0);
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('EIO: writeSync returned no progress');
      fs.writeSync.mockRestore();

      let writeCall = 0;
      jest.spyOn(fs, 'writeSync').mockImplementation((fd, buf, offset, len) => {
        writeCall++;
        if (writeCall === 1) return origWriteSync.call(fs, fd, buf, offset, 5);
        return 0;
      });

      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('EIO: writeSync returned no progress');
      fs.writeSync.mockRestore();

      const content = fs.readFileSync(path.join(root, 'care/test.jsonl'));
      expect(content.length).toBe(5);
      fs.unlinkSync(path.join(root, 'care/test.jsonl'));

      jest.spyOn(fs, 'writeSync').mockImplementation(() => -1);
      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { v: 1 }, 'TEST'))
        .toThrow('EIO');
      fs.writeSync.mockRestore();
    });

    test('leaf close failure after commit does not fail operation and directory fsync runs (Item D)', () => {
      const root = makeTmp();
      const origCloseSync = fs.closeSync;
      let closeCalled = false;
      jest.spyOn(fs, 'closeSync').mockImplementation(fd => {
        closeCalled = true;
        throw new Error('leaf_close_error');
      });

      const event = { id: 1, msg: 'committed' };
      appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), event, 'TEST');
      expect(closeCalled).toBe(true);
      const read = fs.readFileSync(path.join(root, 'care/test.jsonl'), 'utf8');
      expect(read).toContain('"msg":"committed"');
      fs.closeSync.mockRestore();
    });

    test('directory fsync failure after commit propagates truthful fsync error (Item D)', () => {
      const root = makeTmp();
      const origFsyncSync = fs.fsyncSync;
      let fsyncCalls = 0;
      jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        fsyncCalls++;
        if (fsyncCalls === 2) throw new Error('DIR_FSYNC_FAILED');
        return origFsyncSync.call(fs, fd);
      });

      expect(() => appendCareFileAnchored(fs, path, root, ['care'], 'test.jsonl', Buffer.alloc(0), { id: 1 }, 'TEST'))
        .toThrow('DIR_FSYNC_FAILED');
      fs.fsyncSync.mockRestore();
    });
  });

  describe('writePreferenceAnchored', () => {
    test('enforces PREFERENCE_LIMIT cap before care mkdir', () => {
      const root = makeTmp();
      const huge = { data: 'x'.repeat(PREFERENCE_LIMIT) };
      expect(() => writePreferenceAnchored(fs, path, root, ['care'], 'pref.json', huge, jest.fn(), 'TEST'))
        .toThrow('TEST_PREFERENCE_CAPACITY');
      expect(fs.existsSync(path.join(root, 'care'))).toBe(false);
    });

    test('writePreference failure with replacementVisible suppresses close errors while propagating main error (Item D)', () => {
      const root = makeTmp();
      const origCloseSync = fs.closeSync;
      jest.spyOn(fs, 'closeSync').mockImplementation(() => {
        throw new Error('close_after_pref_error');
      });

      const mockWriter = jest.fn(() => {
        const err = new Error('FSYNC_DIR_ERROR');
        err.replacementVisible = true;
        throw err;
      });

      expect(() => writePreferenceAnchored(fs, path, root, ['care'], 'pref.json', { unit: 'cm' }, mockWriter, 'TEST'))
        .toThrow('FSYNC_DIR_ERROR');
      fs.closeSync.mockRestore();
    });

    test('writePreference failure without replacementVisible propagates main error', () => {
      const root = makeTmp();
      const mockWriter = jest.fn(() => { throw new Error('GENERIC_PREF_ERROR'); });
      expect(() => writePreferenceAnchored(fs, path, root, ['care'], 'pref.json', { unit: 'cm' }, mockWriter, 'TEST'))
        .toThrow('GENERIC_PREF_ERROR');
    });

    test('checks existing leaf safety and passes anchored proc path to writePreference', () => {
      const root = makeTmp();
      const mockWriter = jest.fn((procPath, content) => {
        expect(procPath).toMatch(/^\/proc\/self\/fd\/\d+\/pref\.json$/);
        expect(content).toContain('"unit":"cm"');
      });

      writePreferenceAnchored(fs, path, root, ['care'], 'pref.json', { unit: 'cm' }, mockWriter, 'TEST');
      expect(mockWriter).toHaveBeenCalled();

      const careDir = path.join(root, 'care');
      const extFile = path.join(root, 'ext.json');
      fs.writeFileSync(extFile, '{}');
      fs.symlinkSync(extFile, path.join(careDir, 'pref.json'));
      expect(() => writePreferenceAnchored(fs, path, root, ['care'], 'pref.json', { unit: 'mm' }, mockWriter, 'TEST'))
        .toThrow('TEST_PATH_UNSAFE');
    });
  });
});
