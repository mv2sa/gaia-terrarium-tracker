'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const {
  MAX_PAYLOAD_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES,
  MAX_PRIVATE_SNAPSHOT_BYTES,
  MAX_OWNED_TEMP_BYTES,
  DEFAULT_TIMEOUT_MS,
  resourcesError,
  normalizeRecoveryLimits,
  isPathOverlap,
  assertSafeContainedPath,
  deriveForbiddenPaths,
  assertDisjointPaths,
  createOperationContext,
  readBoundedFile,
  hashBoundedFile,
  copyBoundedFile
} = require('../lib/backup-recovery/resources');

describe('Backup Recovery Resources & Operation Context', () => {
  let tempDirs = [];

  function makeTempDir(prefix = 'res-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return fs.realpathSync(dir);
  }

  afterEach(() => {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
    tempDirs = [];
  });

  describe('normalizeRecoveryLimits', () => {
    test('returns default limits when given empty or no input', () => {
      const limits = normalizeRecoveryLimits();
      expect(limits.maxEntries).toBe(MAX_PAYLOAD_ENTRIES);
      expect(limits.maxFileBytes).toBe(MAX_FILE_BYTES);
      expect(limits.maxTotalBytes).toBe(MAX_TOTAL_BYTES);
      expect(limits.maxPrivateSnapshotBytes).toBe(MAX_PRIVATE_SNAPSHOT_BYTES);
      expect(limits.maxScratchBytes).toBe(MAX_OWNED_TEMP_BYTES);
      expect(limits.maxDurationMs).toBe(DEFAULT_TIMEOUT_MS);
      expect(Object.isFrozen(limits)).toBe(true);
    });

    test('clamps lower values and refuses to raise hard limits', () => {
      const lower = normalizeRecoveryLimits({
        maxEntries: 10,
        maxFileBytes: 1000,
        maxTotalBytes: 5000,
        maxPrivateSnapshotBytes: 2000,
        maxScratchBytes: 10000,
        maxDurationMs: 5000
      });
      expect(lower.maxEntries).toBe(10);
      expect(lower.maxFileBytes).toBe(1000);
      expect(lower.maxTotalBytes).toBe(5000);
      expect(lower.maxPrivateSnapshotBytes).toBe(2000);
      expect(lower.maxScratchBytes).toBe(10000);
      expect(lower.maxDurationMs).toBe(5000);

      const raised = normalizeRecoveryLimits({
        maxEntries: 100000,
        maxFileBytes: 1000 * 1024 * 1024,
        maxTotalBytes: 10000 * 1024 * 1024,
        maxPrivateSnapshotBytes: 10000 * 1024 * 1024,
        maxScratchBytes: 50000 * 1024 * 1024,
        maxDurationMs: 9999999
      });
      expect(raised.maxEntries).toBe(MAX_PAYLOAD_ENTRIES);
      expect(raised.maxFileBytes).toBe(MAX_FILE_BYTES);
      expect(raised.maxTotalBytes).toBe(MAX_TOTAL_BYTES);
      expect(raised.maxPrivateSnapshotBytes).toBe(MAX_PRIVATE_SNAPSHOT_BYTES);
      expect(raised.maxScratchBytes).toBe(MAX_OWNED_TEMP_BYTES);
      expect(raised.maxDurationMs).toBe(DEFAULT_TIMEOUT_MS);
    });

    test('rejects below-minimum values rather than raising the requested budget', () => {
      expect(() => normalizeRecoveryLimits({ maxEntries: -5 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
      expect(normalizeRecoveryLimits({ maxDurationMs: 10 }).maxDurationMs).toBe(10);
    });

    test('rejects non-object or unsafe integer inputs', () => {
      expect(() => normalizeRecoveryLimits(null)).toThrow('Recovery limits must be an object');
      expect(() => normalizeRecoveryLimits('invalid')).toThrow('Recovery limits must be an object');
      expect(() => normalizeRecoveryLimits({ maxEntries: '50' })).toThrow('Limit value must be a safe integer');
      expect(() => normalizeRecoveryLimits({ maxEntries: NaN })).toThrow('Limit value must be a safe integer');
    });
  });

  describe('isPathOverlap and assertDisjointPaths', () => {
    test('detects identical and nested directory overlaps', () => {
      expect(isPathOverlap('/a/b', '/a/b')).toBe(true);
      expect(isPathOverlap('/a/b', '/a/b/c')).toBe(true);
      expect(isPathOverlap('/a/b/c', '/a/b')).toBe(true);
      expect(isPathOverlap('/a/b', '/a/bc')).toBe(false);
      expect(isPathOverlap(123, '/a/b')).toBe(false);
    });

    test('assertDisjointPaths validates non-overlapping paths and rejects overlaps', () => {
      expect(() => assertDisjointPaths()).not.toThrow();
      expect(() => assertDisjointPaths([
        { path: '/a/b', label: 'A' },
        { path: '/a/c', label: 'B' }
      ])).not.toThrow();

      expect(() => assertDisjointPaths([
        { path: '/a/b', label: 'A' },
        { path: '/a/b/c', label: 'B' }
      ])).toThrow(/overlaps with/);
    });
  });

  describe('assertSafeContainedPath', () => {
    test('allows normalized contained relative paths', () => {
      const root = '/tmp/test-root';
      const target = assertSafeContainedPath(root, 'sub/file.txt');
      expect(target).toBe(path.resolve(root, 'sub/file.txt'));
    });

    test('rejects escaping, absolute, or malformed paths', () => {
      const root = '/tmp/test-root';
      expect(() => assertSafeContainedPath(root, '')).toThrow('Relative path must be a non-empty string');
      expect(() => assertSafeContainedPath(root, '/absolute')).toThrow('Absolute or null-containing path forbidden');
      expect(() => assertSafeContainedPath(root, 'sub/\0file')).toThrow('Absolute or null-containing path forbidden');
      expect(() => assertSafeContainedPath(root, 'sub\\file')).toThrow('Backslash characters forbidden');
      expect(() => assertSafeContainedPath(root, '../outside')).toThrow('Path escapes root: ../outside');
      expect(() => assertSafeContainedPath(root, '.')).toThrow('Path escapes root: .');
    });
  });

  describe('deriveForbiddenPaths', () => {
    test('derives canonical paths from all supplied sources', () => {
      const forbidden = deriveForbiddenPaths({
        sourceRoots: { N: '/root/N', R: '/root/R', T: '/root/T', A: '/root/A' },
        repos: {
          appRepoDir: '/repos/app',
          mediaRepoDir: '/repos/media',
          passwordFile: '/keys/pass',
          scratchDir: '/scratch'
        },
        scratchDir: '/extra/scratch',
        passwordFile: '/extra/pass',
        additionalRoots: ['/dest/target']
      });

      expect(forbidden).toContain(path.resolve('/root/N'));
      expect(forbidden).toContain(path.resolve('/repos/app'));
      expect(forbidden).toContain(path.resolve('/dest/target'));
      expect(forbidden).toContain(path.resolve('/extra/scratch'));
    });

    test('handles empty input gracefully', () => {
      expect(deriveForbiddenPaths()).toEqual([]);
    });
  });

  describe('createOperationContext', () => {
    test('creates operation context with exclusive subdirs and clean removal', () => {
      const parent = makeTempDir('op-parent-');
      const op = createOperationContext({ scratchParent: parent, prefix: 'test-op' });

      expect(fs.existsSync(op.dir)).toBe(true);
      expect(fs.existsSync(path.join(op.dir, 'home'))).toBe(true);
      expect(fs.existsSync(path.join(op.dir, 'tmp'))).toBe(true);
      expect(fs.existsSync(path.join(op.dir, 'cache'))).toBe(true);

      // check() works
      expect(() => op.check()).not.toThrow();

      // cleanup removes op.dir
      op.cleanup();
      expect(fs.existsSync(op.dir)).toBe(false);

      // cleanup is idempotent
      expect(() => op.cleanup()).not.toThrow();
    });

    test('check() rejects aborted signals and timeouts', () => {
      const parent = makeTempDir('op-parent-');
      const controller = new AbortController();
      const op = createOperationContext({
        scratchParent: parent,
        signal: controller.signal,
        limits: { maxDurationMs: 1000 },
        clock: { now: () => 1000 }
      });

      // Abort
      controller.abort();
      expect(() => op.check()).toThrow('Operation was aborted');

      // Timeout
      let time = 0;
      const timeoutOp = createOperationContext({
        scratchParent: parent,
        limits: { maxDurationMs: 1000 },
        clock: { now: () => time }
      });
      time = 500;
      expect(() => timeoutOp.check()).not.toThrow();
      time = 2000;
      expect(() => timeoutOp.check()).toThrow('Operation exceeded timeout');

      op.cleanup();
      timeoutOp.cleanup();
    });

    test('validates scratchParent security', () => {
      expect(() => createOperationContext({ scratchParent: '' })).toThrow('Configured private scratch directory is required');

      const nonExistent = path.join(os.tmpdir(), 'non-existent-' + crypto.randomUUID());
      expect(() => createOperationContext({ scratchParent: nonExistent })).toThrow('Scratch parent directory does not exist');

      const parent = makeTempDir('op-insecure-');
      fs.chmodSync(parent, 0o755);
      expect(() => createOperationContext({ scratchParent: parent })).toThrow('Scratch parent permissions must be 0700');

      const symlinkParent = path.join(os.tmpdir(), 'symlink-parent-' + crypto.randomUUID());
      fs.symlinkSync(parent, symlinkParent);
      tempDirs.push(symlinkParent);
      expect(() => createOperationContext({ scratchParent: symlinkParent })).toThrow('Scratch parent must be a directory and not a symlink');
    });

    test('covers default parameters and defensive branches', () => {
      // resourcesError default code
      const err = resourcesError('test message');
      expect(err.code).toBe('RESOURCE_ERROR');

      // isPathOverlap non-string args
      expect(isPathOverlap(null, '/a')).toBe(false);
      expect(isPathOverlap('/a', null)).toBe(false);

      // deriveForbiddenPaths with various null/empty options
      expect(deriveForbiddenPaths({})).toEqual([]);
      expect(deriveForbiddenPaths({ repos: null, sourceRoots: null })).toEqual([]);
      expect(deriveForbiddenPaths({
        repos: { appRepoDir: '   ', mediaRepoDir: null, passwordFile: '', scratchDir: '' },
        sourceRoots: { N: '', R: null, T: '   ', A: null }
      })).toEqual([]);

      // assertDisjointPaths non-array or empty
      expect(() => assertDisjointPaths(null)).not.toThrow();
      expect(() => assertDisjointPaths([])).not.toThrow();
      expect(() => assertDisjointPaths([{ path: null }, { path: null }])).not.toThrow();

      // createOperationContext defaults (no signal, default prefix, default clock)
      const parent = makeTempDir('default-op-');
      const op = createOperationContext({ scratchParent: parent });
      expect(op.limits.maxDurationMs).toBe(120000);
      expect(() => op.check()).not.toThrow();
      op.cleanup();

      // createOperationContext invalid prefix
      expect(() => createOperationContext({ scratchParent: parent, prefix: 'bad/prefix' })).toThrow('Invalid operation prefix');
      expect(() => createOperationContext({ scratchParent: parent, prefix: 123 })).toThrow('Invalid operation prefix');

      // normalizeRecoveryLimits with explicit null value in property
      expect(() => normalizeRecoveryLimits({ maxEntries: null, maxDurationMs: null })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));

      // deriveForbiddenPaths with empty string or non-string extras
      const derived = deriveForbiddenPaths({
        scratchDir: '   ',
        passwordFile: '   ',
        additionalRoots: ['   ', 123, null]
      });
      expect(derived).toEqual([]);

      // isPathOverlap with root / (norm endsWith sep)
      expect(isPathOverlap('/', '/sub')).toBe(true);
      expect(isPathOverlap('/sub', '/')).toBe(true);

      // deriveForbiddenPaths with additionalRoots not array
      expect(deriveForbiddenPaths({ additionalRoots: null })).toEqual([]);

      // assertDisjointPaths without labels
      expect(() => assertDisjointPaths([{ path: '/a' }, { path: '/a/b' }])).toThrow('Path (/a) overlaps with Path (/a/b)');

      // createOperationContext without args
      expect(() => createOperationContext()).toThrow('Configured private scratch directory is required');

      // createOperationContext with clock without now method and unaborted signal
      const clockWithoutNow = {};
      expect(() => createOperationContext({
        scratchParent: parent,
        clock: clockWithoutNow,
        signal: { aborted: false }
      })).toThrow(expect.objectContaining({ code: 'CLOCK_INVALID' }));

      // copyBoundedFile when readSync returns 0 before EOF (read === 0 break)
      const srcFile = path.join(parent, 'src-close.txt');
      fs.writeFileSync(srcFile, Buffer.from('data'));

      const fakeFsReadZero = {
        ...fs,
        mkdirSync: (...args) => fs.mkdirSync(...args),
        openSync: (...args) => fs.openSync(...args),
        fstatSync: (...args) => fs.fstatSync(...args),
        readSync: () => 0, // returns 0
        writeSync: (...args) => fs.writeSync(...args),
        fsyncSync: (...args) => fs.fsyncSync(...args),
        closeSync: (...args) => fs.closeSync(...args)
      };
      expect(() => copyBoundedFile({
        sourceRoot: parent,
        sourcePath: 'src-close.txt',
        destinationRoot: parent,
        destinationPath: 'dst-readzero.txt',
        maxBytes: 100,
        fs: fakeFsReadZero
      })).toThrow(expect.objectContaining({ code: 'FILE_READ_FAILED' }));

      // copyBoundedFile when dest closeSync throws in finally
      fs.writeFileSync(srcFile, Buffer.from('data'));
      let closeCount = 0;
      const fakeFsCloseErr = {
        ...fs,
        mkdirSync: (...args) => fs.mkdirSync(...args),
        openSync: (...args) => fs.openSync(...args),
        fstatSync: (...args) => fs.fstatSync(...args),
        readSync: (...args) => fs.readSync(...args),
        writeSync: (...args) => fs.writeSync(...args),
        fsyncSync: (...args) => fs.fsyncSync(...args),
        closeSync: (fd) => {
          closeCount++;
          if (closeCount === 2) {
            fs.closeSync(fd);
            throw new Error('close error');
          }
          return fs.closeSync(fd);
        }
      };
      expect(() => copyBoundedFile({
        sourceRoot: parent,
        sourcePath: 'src-close.txt',
        destinationRoot: parent,
        destinationPath: 'dst-close.txt',
        maxBytes: 100,
        fs: fakeFsCloseErr
      })).toThrow('close error');

      // Test process.getuid undefined branch
      const origGetuid = process.getuid;
      try {
        delete process.getuid;
        const opNoUid = createOperationContext({ scratchParent: parent, prefix: 'nouid' });
        expect(() => opNoUid.cleanup()).not.toThrow();
      } finally {
        process.getuid = origGetuid;
      }
    });

    test('cleanup validates directory identity and owner', () => {
      const parent = makeTempDir('op-identity-');

      let alterStat = false;
      const customFs = {
        ...fs,
        lstatSync: (p) => {
          const s = fs.lstatSync(p);
          if (alterStat) {
            return Object.assign(Object.create(Object.getPrototypeOf(s)), s, {
              ino: BigInt(s.ino) + 999n
            });
          }
          return s;
        }
      };
      const op = createOperationContext({ scratchParent: parent, prefix: 'op', fs: customFs });
      alterStat = true;
      expect(() => op.cleanup()).toThrow('Directory identity mismatch during cleanup');
      alterStat = false;
      op.cleanup();

      // Test owner mismatch
      if (typeof process.getuid === 'function') {
        let fakeUid = false;
        const customFsUid = {
          ...fs,
          lstatSync: (p) => {
            const s = fs.lstatSync(p);
            if (fakeUid) {
              return Object.assign(Object.create(Object.getPrototypeOf(s)), s, {
                uid: process.getuid() + 9999
              });
            }
            return s;
          }
        };
        const opUid = createOperationContext({ scratchParent: parent, prefix: 'op', fs: customFsUid });
        fakeUid = true;
        expect(() => opUid.cleanup()).toThrow('Directory owner mismatch during cleanup');
        fakeUid = false;
        opUid.cleanup();
      }
    });
  });

  describe('Bounded file operations and edge cases', () => {
    test('readBoundedFile happy path and maxBytes overflow', () => {
      const root = makeTempDir('bounded-read-');
      const filePath = path.join(root, 'data.txt');
      fs.writeFileSync(filePath, Buffer.from('hello bounded world'), { mode: 0o600 });

      const buf = readBoundedFile({ root, relativePath: 'data.txt', maxBytes: 100 });
      expect(buf.toString('utf8')).toBe('hello bounded world');

      expect(() => readBoundedFile({ root, relativePath: 'data.txt', maxBytes: 5 })).toThrow(/exceeds maximum/);
    });

    test('hashBoundedFile happy path with check callback', () => {
      const root = makeTempDir('bounded-hash-');
      const content = Buffer.alloc(128 * 1024, 0x42);
      fs.writeFileSync(path.join(root, 'large.bin'), content, { mode: 0o600 });

      let checks = 0;
      const res = hashBoundedFile({
        root,
        relativePath: 'large.bin',
        maxBytes: 1024 * 1024,
        check: () => { checks++; }
      });

      expect(res.size).toBe(content.length);
      expect(res.sha256).toBe(crypto.createHash('sha256').update(content).digest('hex'));
      expect(checks).toBeGreaterThan(0);
    });

    test('copyBoundedFile happy path and checksum mismatch', () => {
      const srcRoot = makeTempDir('src-copy-');
      const dstRoot = makeTempDir('dst-copy-');

      const content = Buffer.from('copy content test');
      fs.writeFileSync(path.join(srcRoot, 'file.txt'), content, { mode: 0o600 });

      const hash = crypto.createHash('sha256').update(content).digest('hex');
      const result = copyBoundedFile({
        sourceRoot: srcRoot,
        sourcePath: 'file.txt',
        destinationRoot: dstRoot,
        destinationPath: 'nested/target.txt',
        expected: { size: content.length, sha256: hash },
        maxBytes: 1024
      });

      expect(result.size).toBe(content.length);
      expect(result.sha256).toBe(hash);

      const targetPath = path.join(dstRoot, 'nested/target.txt');
      expect(fs.readFileSync(targetPath).toString('utf8')).toBe('copy content test');
      expect((fs.statSync(targetPath).mode & 0o777)).toBe(0o600);

      // Checksum mismatch triggers error
      expect(() => copyBoundedFile({
        sourceRoot: srcRoot,
        sourcePath: 'file.txt',
        destinationRoot: dstRoot,
        destinationPath: 'nested/target2.txt',
        expected: { size: content.length, sha256: '0'.repeat(64) },
        maxBytes: 1024
      })).toThrow(expect.objectContaining({ code: 'CHECKSUM_MISMATCH' }));
    });

    test('readBoundedFile edge cases: non-file and short read', () => {
      const root = makeTempDir('bounded-err-');
      const subDir = path.join(root, 'sub');
      fs.mkdirSync(subDir, { mode: 0o700 });
      expect(() => readBoundedFile({ root, relativePath: 'sub', maxBytes: 1000 })).toThrow('Target is not a regular file');

      // Short read / EOF
      const filePath = path.join(root, 'short.txt');
      fs.writeFileSync(filePath, Buffer.from('data'));
      const fakeFs = {
        ...fs,
        openSync: (...args) => fs.openSync(...args),
        fstatSync: (...args) => fs.fstatSync(...args),
        readSync: () => 0, // returns 0 immediately causing short read
        closeSync: (...args) => fs.closeSync(...args)
      };
      expect(() => readBoundedFile({ root, relativePath: 'short.txt', maxBytes: 1000, fs: fakeFs })).toThrow('Unexpected EOF reading');
    });

    test('hashBoundedFile edge cases: non-file, over-limit, and short read', () => {
      const root = makeTempDir('hash-err-');
      const subDir = path.join(root, 'sub');
      fs.mkdirSync(subDir, { mode: 0o700 });
      expect(() => hashBoundedFile({ root, relativePath: 'sub', maxBytes: 1000 })).toThrow('Target is not a regular file');

      const file = path.join(root, 'file.txt');
      fs.writeFileSync(file, Buffer.from('abcdef'));
      expect(() => hashBoundedFile({ root, relativePath: 'file.txt', maxBytes: 3 })).toThrow('exceeds maximum 3');

      const fakeFs = {
        ...fs,
        openSync: (...args) => fs.openSync(...args),
        fstatSync: (...args) => fs.fstatSync(...args),
        readSync: () => 0,
        closeSync: (...args) => fs.closeSync(...args)
      };
      expect(() => hashBoundedFile({ root, relativePath: 'file.txt', maxBytes: 100, fs: fakeFs })).toThrow('Unexpected EOF hashing');
    });

    test('copyBoundedFile edge cases: non-file, over-limit, size mismatch, short write', () => {
      const src = makeTempDir('copy-err-src-');
      const dst = makeTempDir('copy-err-dst-');

      const subDir = path.join(src, 'sub');
      fs.mkdirSync(subDir, { mode: 0o700 });
      expect(() => copyBoundedFile({
        sourceRoot: src,
        sourcePath: 'sub',
        destinationRoot: dst,
        destinationPath: 'sub',
        maxBytes: 1000
      })).toThrow(expect.objectContaining({ code: 'FILE_INVALID' }));

      const file = path.join(src, 'data.txt');
      fs.writeFileSync(file, Buffer.from('hello'));
      expect(() => copyBoundedFile({
        sourceRoot: src,
        sourcePath: 'data.txt',
        destinationRoot: dst,
        destinationPath: 'out.txt',
        maxBytes: 2
      })).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));

      expect(() => copyBoundedFile({
        sourceRoot: src,
        sourcePath: 'data.txt',
        destinationRoot: dst,
        destinationPath: 'out.txt',
        expected: { size: 999 },
        maxBytes: 100
      })).toThrow(expect.objectContaining({ code: 'SIZE_MISMATCH' }));

      const fakeFs = {
        ...fs,
        mkdirSync: (...args) => fs.mkdirSync(...args),
        openSync: (...args) => fs.openSync(...args),
        fstatSync: (...args) => fs.fstatSync(...args),
        readSync: (...args) => fs.readSync(...args),
        writeSync: () => 0,
        fsyncSync: () => {},
        closeSync: (...args) => fs.closeSync(...args)
      };
      expect(() => copyBoundedFile({
        sourceRoot: src,
        sourcePath: 'data.txt',
        destinationRoot: dst,
        destinationPath: 'out2.txt',
        maxBytes: 100,
        fs: fakeFs
      })).toThrow(expect.objectContaining({ code: 'FILE_WRITE_FAILED' }));
    });

    test('validateScratchParent and cleanup edge cases', () => {
      const parent = makeTempDir('parent-edge-');

      // Realpath failure
      const fakeFsRealpath = {
        ...fs,
        lstatSync: (...args) => fs.lstatSync(...args),
        realpathSync: () => { throw new Error('realpath failure'); }
      };
      expect(() => createOperationContext({ scratchParent: parent, fs: fakeFsRealpath })).toThrow('Scratch parent realpath failed');

      // Non-canonical realpath
      const fakeFsNonCanon = {
        ...fs,
        lstatSync: (...args) => fs.lstatSync(...args),
        realpathSync: () => '/different/path'
      };
      expect(() => createOperationContext({ scratchParent: parent, fs: fakeFsNonCanon })).toThrow('Scratch parent path must be canonical');

      // Owner mismatch in validateScratchParent
      if (typeof process.getuid === 'function') {
        const fakeFsOwner = {
          ...fs,
          lstatSync: (...args) => {
            const s = fs.lstatSync(...args);
            return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { uid: process.getuid() + 1 });
          },
          realpathSync: (...args) => fs.realpathSync(...args)
        };
        expect(() => createOperationContext({ scratchParent: parent, fs: fakeFsOwner })).toThrow('Scratch parent owner UID');
      }

      // Cleanup ENOENT handling
      const op = createOperationContext({ scratchParent: parent, prefix: 'op' });
      fs.rmSync(op.dir, { recursive: true, force: true });
      expect(() => op.cleanup()).not.toThrow();

      // Cleanup rethrows non-ENOENT error
      let throwOnLstat = false;
      const customFsErr = {
        ...fs,
        lstatSync: (p) => {
          if (throwOnLstat) {
            const err = new Error('Access denied');
            err.code = 'EACCES';
            throw err;
          }
          return fs.lstatSync(p);
        }
      };
      const opWithFs = createOperationContext({ scratchParent: parent, prefix: 'op', fs: customFsErr });
      throwOnLstat = true;
      expect(() => opWithFs.cleanup()).toThrow('Access denied');
      throwOnLstat = false;
      opWithFs.cleanup();

      // Cleanup when replaced with file
      const opFile = createOperationContext({ scratchParent: parent, prefix: 'op' });
      fs.rmSync(opFile.dir, { recursive: true, force: true });
      fs.writeFileSync(opFile.dir, 'not a dir');
      expect(() => opFile.cleanup()).toThrow('not a directory');
      fs.rmSync(opFile.dir);

      // Path escape check in assertSafeContainedPath
      expect(() => assertSafeContainedPath('/tmp/root', '../outside')).toThrow('Path escapes root: ../outside');
    });
  });
});
