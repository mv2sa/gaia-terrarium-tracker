'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');

function computeExpectedDigest(records) {
  const hash = crypto.createHash('sha256');
  for (const record of records) {
    hash.update(JSON.stringify(record) + '\n');
  }
  return hash.digest('hex');
}

describe('keeper-ci-fingerprint-equivalence and boundary coverage', () => {
  let root, a, b;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fingerprint-equiv-'));
    a = path.join(root, 'a');
    b = path.join(root, 'b');
    fs.mkdirSync(a);
    fs.mkdirSync(b);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const makeInput = (id, filePath, kind = 'file', exclusions) => ({
    id,
    path: filePath,
    kind,
    ...(exclusions ? { exclusions } : {})
  });

  test('validates allowedRoots parameter types, emptiness, and roots ending in separator', () => {
    const file = path.join(a, 'f.txt');
    fs.writeFileSync(file, 'hello');
    const inputs = [makeInput('f', file)];

    expect(() => fingerprintInputs({ inputs, allowedRoots: null })).toThrow('ROOTS_INVALID');
    expect(() => fingerprintInputs({ inputs, allowedRoots: 'not-an-array' })).toThrow('ROOTS_INVALID');
    expect(() => fingerprintInputs({ inputs, allowedRoots: [] })).toThrow('ROOTS_INVALID');
    expect(() => fingerprintInputs({ inputs, allowedRoots: ['relative/path'] })).toThrow('ROOTS_INVALID');
    expect(() => fingerprintInputs({ inputs, allowedRoots: [12345] })).toThrow('ROOTS_INVALID');

    // Root ending in path.sep (e.g. '/' on POSIX)
    const rootPath = path.parse(a).root;
    const resultWithRootSep = fingerprintInputs({
      inputs,
      allowedRoots: [rootPath]
    });
    expect(resultWithRootSep.files).toBe(1);
    expect(resultWithRootSep.bytes).toBe(5);

    // Root not directory or not realpath
    const symlinkDir = path.join(root, 'symlink-a');
    fs.symlinkSync(a, symlinkDir);
    expect(() => fingerprintInputs({ inputs, allowedRoots: [file] })).toThrow('ROOTS_INVALID');
    expect(() => fingerprintInputs({ inputs, allowedRoots: [symlinkDir] })).toThrow('ROOTS_INVALID');
  });

  test('validates inputs parameter types and emptiness', () => {
    expect(() => fingerprintInputs({ inputs: null, allowedRoots: [a] })).toThrow('MANIFEST_INVALID');
    expect(() => fingerprintInputs({ inputs: 'not-an-array', allowedRoots: [a] })).toThrow('MANIFEST_INVALID');
    expect(() => fingerprintInputs({ inputs: [], allowedRoots: [a] })).toThrow('MANIFEST_INVALID');
  });

  test('rejects path when intermediate component is not a directory', () => {
    const file = path.join(a, 'regular-file.txt');
    fs.writeFileSync(file, 'content');
    const invalidTarget = path.join(file, 'child.txt');
    expect(() => fingerprintInputs({
      inputs: [makeInput('bad-path', invalidTarget)],
      allowedRoots: [a]
    })).toThrow('PATH_COMPONENT_INVALID');
  });

  test('rejects when realpathSync does not match file path in regular file handling', () => {
    const file = path.join(a, 'test.txt');
    fs.writeFileSync(file, 'content');
    const customFs = {
      ...fs,
      realpathSync(p) {
        if (p === file) return path.join(a, 'different.txt');
        return fs.realpathSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: customFs
    })).toThrow('UNSTABLE');
  });

  test('handles duplicate file references under the same group without double counting bytes', () => {
    const file1 = path.join(a, 'shared.txt');
    fs.writeFileSync(file1, 'shared-data');

    const inputs = [makeInput('i1', a, 'tree'), makeInput('i2', file1)];
    const result = fingerprintInputs({
      inputs,
      allowedRoots: [a],
      groups: {
        all: ['i1', 'i2']
      }
    });
    expect(result.groups.all.files).toBe(2);
    expect(result.groups.all.bytes).toBe(11);
    expect(result.groups.all.toString()).toBe(result.groups.all.digest);
    expect(result.groups.all.valueOf()).toBe(result.groups.all.digest);
  });

  test('rejects when cached file identity changes on subsequent alias visit', () => {
    const file = path.join(a, 'multi.txt');
    fs.writeFileSync(file, 'data');
    const link = path.join(b, 'multi-link.txt');
    fs.symlinkSync(file, link);

    let visitCount = 0;
    const customFs = {
      ...fs,
      statSync: fs.statSync,
      lstatSync(p) {
        const stat = fs.lstatSync(p);
        if (p === file) {
          visitCount++;
          if (visitCount === 3) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeMs: stat.mtimeMs + 5000 });
          }
        }
        return stat;
      }
    };

    expect(() => fingerprintInputs({
      inputs: [makeInput('i1', file), makeInput('i2', link)],
      allowedRoots: [a, b],
      fsImpl: customFs
    })).toThrow('UNSTABLE');
  });

  test('rejects when symlink identity changes during traversal', () => {
    const target = path.join(b, 'target.txt');
    fs.writeFileSync(target, 'data');
    const link = path.join(a, 'link.txt');
    fs.symlinkSync(target, link);

    let linkLstatCount = 0;
    const customFs = {
      ...fs,
      lstatSync(p) {
        const stat = fs.lstatSync(p);
        if (p === link) {
          linkLstatCount++;
          if (linkLstatCount === 2) {
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { mtimeMs: stat.mtimeMs + 5000 });
          }
        }
        return stat;
      }
    };

    expect(() => fingerprintInputs({
      inputs: [makeInput('i1', link)],
      allowedRoots: [a, b],
      fsImpl: customFs
    })).toThrow('UNSTABLE');
  });

  test('rejects when fstatSync on opened file is not a file or identity mismatches', () => {
    const file = path.join(a, 'mismatch.txt');
    fs.writeFileSync(file, 'content');

    const notAFileFs = {
      ...fs,
      fstatSync(fd) {
        const stat = fs.fstatSync(fd);
        return { ...stat, isFile: () => false };
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: notAFileFs
    })).toThrow('UNSTABLE');

    const identityMismatchFs = {
      ...fs,
      fstatSync(fd) {
        const stat = fs.fstatSync(fd);
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: stat.size + 100 });
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: identityMismatchFs
    })).toThrow('UNSTABLE');
  });

  test('rejects when readSync returns negative or out of bounds size', () => {
    const file = path.join(a, 'read-err.txt');
    fs.writeFileSync(file, 'data');

    const negativeReadFs = {
      ...fs,
      readSync() { return -1; }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: negativeReadFs
    })).toThrow('READ_INVALID');

    const overflowReadFs = {
      ...fs,
      readSync(fd, buf) { return buf.length + 10; }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: overflowReadFs
    })).toThrow('READ_INVALID');
  });

  test('rejects when chunk read exceeds remaining byte limit', () => {
    const file = path.join(a, 'chunk-limit.txt');
    fs.writeFileSync(file, '0123456789');

    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      limits: { bytes: 5 }
    })).toThrow('BYTE_LIMIT');

    // Streaming chunk read exceeding remaining byte limit
    const streamFile = path.join(a, 'stream-limit.txt');
    fs.writeFileSync(streamFile, '12345');
    const customFs = {
      ...fs,
      readSync(fd, buf, offset, len, pos) {
        if (pos === 0) return 10;
        return 0;
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', streamFile)],
      allowedRoots: [a],
      limits: { bytes: 6 },
      fsImpl: customFs
    })).toThrow('BYTE_LIMIT');
  });

  test('handles openSync failure with clean finally block when fd is undefined', () => {
    const file = path.join(a, 'open-fail.txt');
    fs.writeFileSync(file, 'data');

    const openFailFs = {
      ...fs,
      openSync() {
        const err = new Error('simulated open failure');
        err.code = 'EACCES';
        throw err;
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: openFailFs
    })).toThrow('EACCES');
  });

  test('handles optional-file error conditions when non-ENOENT or appearance in final checks', () => {
    const missing = path.join(a, 'optional-missing.txt');

    // lstatSync throwing non-ENOENT during walk
    const accessErrorFs = {
      ...fs,
      lstatSync(p) {
        if (p === missing) {
          const err = new Error('permission denied');
          err.code = 'EPERM';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('opt', missing, 'optional-file')],
      allowedRoots: [a],
      fsImpl: accessErrorFs
    })).toThrow('EPERM');

    // File appears during checks() verification
    let callCount = 0;
    const appearingFs = {
      ...fs,
      lstatSync(p) {
        if (p === missing) {
          callCount++;
          if (callCount <= 2) {
            const err = new Error('file missing');
            err.code = 'ENOENT';
            throw err;
          }
          return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: 0o100644, size: 0, mtimeMs: 1, ctimeMs: 1, dev: 1, ino: 1 };
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('opt', missing, 'optional-file')],
      allowedRoots: [a],
      fsImpl: appearingFs
    })).toThrow('UNSTABLE');

    // Non-ENOENT error thrown in checks()
    let checkCallCount = 0;
    const checksErrorFs = {
      ...fs,
      lstatSync(p) {
        if (p === missing) {
          checkCallCount++;
          if (checkCallCount <= 2) {
            const err = new Error('file missing');
            err.code = 'ENOENT';
            throw err;
          }
          const err = new Error('hardware error');
          err.code = 'EIO';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('opt', missing, 'optional-file')],
      allowedRoots: [a],
      fsImpl: checksErrorFs
    })).toThrow('IO');

    // Non-ENOENT error thrown on secondary lstatSync in visit
    let ownErrorCallCount = 0;
    const ownErrorFs = {
      ...fs,
      lstatSync(p) {
        if (p === missing) {
          ownErrorCallCount++;
          if (ownErrorCallCount === 1) {
            const err = new Error('file missing');
            err.code = 'ENOENT';
            throw err;
          }
          const err = new Error('permission denied');
          err.code = 'EPERM';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('opt', missing, 'optional-file')],
      allowedRoots: [a],
      fsImpl: ownErrorFs
    })).toThrow('EPERM');
  });

  test('validates required kind expectations for files and trees', () => {
    const dir = path.join(a, 'sub-dir');
    fs.mkdirSync(dir);
    const file = path.join(a, 'file.txt');
    fs.writeFileSync(file, 'text');

    expect(() => fingerprintInputs({
      inputs: [makeInput('d', dir, 'file')],
      allowedRoots: [a]
    })).toThrow('TYPE_INVALID');

    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file, 'tree')],
      allowedRoots: [a]
    })).toThrow('TYPE_INVALID');
  });

  test('rejects invalid directory entry names returned by readdirSync', () => {
    const dir = path.join(a, 'scan-dir');
    fs.mkdirSync(dir);

    const badReaddirFs = {
      ...fs,
      readdirSync(p) {
        if (p === dir) return ['invalid/slash'];
        return fs.readdirSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('t', dir, 'tree')],
      allowedRoots: [a],
      fsImpl: badReaddirFs
    })).toThrow('DIRECTORY_ENTRY_INVALID');
  });

  test('rejects directory modifications detected after child traversal', () => {
    const dir = path.join(a, 'mutate-dir');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '1.txt'), 'one');

    let readdirCalls = 0;
    const mutateDirFs = {
      ...fs,
      readdirSync(p) {
        if (p === dir) {
          readdirCalls++;
          if (readdirCalls > 1) return ['1.txt', '2.txt'];
        }
        return fs.readdirSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('t', dir, 'tree')],
      allowedRoots: [a],
      fsImpl: mutateDirFs
    })).toThrow('UNSTABLE');
  });

  test('manifest input sort comparator satisfies reflexive contract returning 0 for identical items', () => {
    expect.assertions(3);
    const file = path.join(a, 'reflexive.txt');
    fs.writeFileSync(file, 'reflexive');
    const inputs = [makeInput('alpha', file), makeInput('beta', file)];

    const origSort = Array.prototype.sort;
    let reflexiveResult = null;
    const sortSpy = jest.spyOn(Array.prototype, 'sort').mockImplementation(function (compareFn) {
      if (typeof compareFn === 'function' && Array.isArray(this) && this.length && this[0] && typeof this[0].id === 'string' && typeof this[0].kind === 'string') {
        reflexiveResult = compareFn(this[0], this[0]);
      }
      return origSort.call(this, compareFn);
    });

    try {
      const result = fingerprintInputs({
        inputs,
        allowedRoots: [a]
      });
      expect(result.files).toBe(2);
      expect(reflexiveResult).toBe(0);
      expect(sortSpy).toHaveBeenCalled();
    } finally {
      sortSpy.mockRestore();
    }
  });

  test('maps unknown error codes to IO category', () => {
    const file = path.join(a, 'unknown-err.txt');
    fs.writeFileSync(file, 'data');

    const customErrFs = {
      ...fs,
      lstatSync(p) {
        if (p === file) {
          const err = new Error('custom error');
          err.code = 'CUSTOM_NETWORK_FS_ERR';
          throw err;
        }
        return fs.lstatSync(p);
      }
    };
    expect(() => fingerprintInputs({
      inputs: [makeInput('f', file)],
      allowedRoots: [a],
      fsImpl: customErrFs
    })).toThrow('IO');
  });

  test('independent protocol record digest verification, lazy buffer reuse, short-read tail isolation, and root permutations', () => {
    // 1. Fixtures: long >= 65536 + 31 unique bytes, short 17 bytes, empty 0 bytes
    const longLen = 65536 + 31;
    const longBuf = Buffer.alloc(longLen);
    for (let i = 0; i < longLen; i++) longBuf[i] = (i * 37 + 13) & 0xff;
    const shortBuf = Buffer.from('0123456789abcdef!');
    const emptyBuf = Buffer.alloc(0);

    const longFile = path.join(a, 'long.bin');
    const shortFile = path.join(a, 'short.bin');
    const emptyFile = path.join(a, 'empty.bin');
    const hardlinkFile = path.join(b, 'short-alias.bin');

    fs.writeFileSync(longFile, longBuf);
    fs.writeFileSync(shortFile, shortBuf);
    fs.writeFileSync(emptyFile, emptyBuf);
    fs.linkSync(shortFile, hardlinkFile);

    fs.chmodSync(longFile, 0o644);
    fs.chmodSync(shortFile, 0o600);
    fs.chmodSync(emptyFile, 0o644);

    const longMode = fs.statSync(longFile).mode & 0o7777;
    const shortMode = fs.statSync(shortFile).mode & 0o7777;
    const emptyMode = fs.statSync(emptyFile).mode & 0o7777;

    const longDigest = crypto.createHash('sha256').update(longBuf).digest('hex');
    const shortDigest = crypto.createHash('sha256').update(shortBuf).digest('hex');
    const emptyDigest = crypto.createHash('sha256').update(emptyBuf).digest('hex');

    // 2. Independent expected emit records for known inputs & groups
    // Manifest inputs sorted by ID: 'in-alias', 'in-empty', 'in-long', 'in-short'
    const expectedAggregateRecords = [
      ['input', 'in-alias', 'file', []],
      ['file', 'in-alias', shortMode],
      ['content', 'in-alias', shortDigest],
      ['input', 'in-empty', 'file', []],
      ['file', 'in-empty', emptyMode],
      ['content', 'in-empty', emptyDigest],
      ['input', 'in-long', 'file', []],
      ['file', 'in-long', longMode],
      ['content', 'in-long', longDigest],
      ['input', 'in-short', 'file', []],
      ['file', 'in-short', shortMode],
      ['content', 'in-short', shortDigest]
    ];
    const expectedAggregateDigest = computeExpectedDigest(expectedAggregateRecords);

    const expectedGLongRecords = [
      ['input', 'in-long', 'file', []],
      ['file', 'in-long', longMode],
      ['content', 'in-long', longDigest]
    ];
    const expectedGLongDigest = computeExpectedDigest(expectedGLongRecords);

    const expectedGShortRecords = [
      ['input', 'in-alias', 'file', []],
      ['file', 'in-alias', shortMode],
      ['content', 'in-alias', shortDigest],
      ['input', 'in-short', 'file', []],
      ['file', 'in-short', shortMode],
      ['content', 'in-short', shortDigest]
    ];
    const expectedGShortDigest = computeExpectedDigest(expectedGShortRecords);

    // 3. Observe set of readBuffer references passed to real fs.readSync
    const observedBuffers1 = new Set();
    const observedCalls1 = [];
    const trackingFs1 = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        observedBuffers1.add(buffer);
        observedCalls1.push({ offset, length, position, byteLength: buffer.length });
        return fs.readSync(fd, buffer, offset, length, position);
      }
    };

    const res1 = fingerprintInputs({
      inputs: [
        makeInput('in-empty', emptyFile),
        makeInput('in-long', longFile),
        makeInput('in-short', shortFile),
        makeInput('in-alias', hardlinkFile)
      ],
      allowedRoots: [a, b],
      groups: {
        gLong: ['in-long'],
        gShort: ['in-short', 'in-alias']
      },
      fsImpl: trackingFs1
    });

    // Independent digest and accounting parity
    expect(res1.digest).toBe(expectedAggregateDigest);
    expect(res1.groups.gLong.digest).toBe(expectedGLongDigest);
    expect(res1.groups.gShort.digest).toBe(expectedGShortDigest);
    expect(res1.files).toBe(4); // 4 logical files including alias (path accounting, not inode deduplication)
    expect(res1.bytes).toBe(longBuf.length + shortBuf.length * 2); // 65567 + 17 + 17 = 65601 (original path not inode accounting)

    // Exactly 1 buffer allocated and reused across all regular files in invocation 1
    expect(observedBuffers1.size).toBe(1);
    expect(observedCalls1.every(c => c.offset === 0 && c.length === 65536 && c.byteLength === 65536)).toBe(true);
    expect(observedCalls1.some(c => c.position === 0)).toBe(true);
    expect(observedCalls1.some(c => c.position === 65536)).toBe(true);

    // 4. Second invocation proves distinct buffer instance (invocation-local, not global)
    const observedBuffers2 = new Set();
    const trackingFs2 = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        observedBuffers2.add(buffer);
        return fs.readSync(fd, buffer, offset, length, position);
      }
    };
    const res2 = fingerprintInputs({
      inputs: [makeInput('in-short', shortFile)],
      allowedRoots: [a],
      fsImpl: trackingFs2
    });
    expect(observedBuffers2.size).toBe(1);
    const [buf1] = observedBuffers1;
    const [buf2] = observedBuffers2;
    expect(buf1).not.toBe(buf2);

    // 5. Simulate valid short reads on short file while keeping 64KiB requested size / positions / EOF
    // Intentionally poison buffer tail beyond read size to prove tail is never hashed
    const shortReadFs = {
      ...fs,
      readSync(fd, buffer, offset, length, position) {
        expect(length).toBe(65536);
        expect(offset).toBe(0);
        if (position === 0) {
          fs.readSync(fd, buffer, 0, 10, 0);
          buffer.fill(0xff, 10, 65536);
          return 10;
        }
        if (position === 10) {
          fs.readSync(fd, buffer, 0, 7, 10);
          buffer.fill(0xfe, 7, 65536);
          return 7;
        }
        return 0; // EOF read
      }
    };
    const shortReadRes = fingerprintInputs({
      inputs: [makeInput('in-short', shortFile)],
      allowedRoots: [a],
      fsImpl: shortReadFs
    });
    const expectedSingleShortRecords = [
      ['input', 'in-short', 'file', []],
      ['file', 'in-short', shortMode],
      ['content', 'in-short', shortDigest]
    ];
    expect(shortReadRes.digest).toBe(computeExpectedDigest(expectedSingleShortRecords));

    // 6. Content change with restored mtime proves fresh content hashing (not metadata authority)
    const origStat = fs.statSync(shortFile);
    fs.writeFileSync(shortFile, Buffer.from('different17bytes!'));
    fs.utimesSync(shortFile, origStat.atime, origStat.mtime);
    const changedRes = fingerprintInputs({
      inputs: [makeInput('in-short', shortFile)],
      allowedRoots: [a]
    });
    expect(changedRes.digest).not.toBe(shortReadRes.digest);

    // Restore original content for subsequent root permutation checks
    fs.writeFileSync(shortFile, shortBuf);
    fs.chmodSync(shortFile, 0o600);

    // 7. Root order permutations produce identical digest matching independent records
    const permutedRes = fingerprintInputs({
      inputs: [
        makeInput('in-empty', emptyFile),
        makeInput('in-long', longFile),
        makeInput('in-short', shortFile),
        makeInput('in-alias', hardlinkFile)
      ],
      allowedRoots: [b, a]
    });
    expect(permutedRes.digest).toBe(expectedAggregateDigest);

    // 8. Prefix siblings (e.g. /a vs /a-sibling) and nested roots
    const aSibling = path.join(root, 'a-sibling');
    fs.mkdirSync(aSibling);
    const siblingFile = path.join(aSibling, 'sib.txt');
    fs.writeFileSync(siblingFile, 'sibling-data');
    fs.chmodSync(siblingFile, 0o644);
    const sibMode = fs.statSync(siblingFile).mode & 0o7777;
    const sibDigest = crypto.createHash('sha256').update(Buffer.from('sibling-data')).digest('hex');

    const siblingRes = fingerprintInputs({
      inputs: [makeInput('sib', siblingFile)],
      allowedRoots: [a, aSibling]
    });
    const expectedSibRecords = [
      ['input', 'sib', 'file', []],
      ['file', 'sib', sibMode],
      ['content', 'sib', sibDigest]
    ];
    expect(siblingRes.digest).toBe(computeExpectedDigest(expectedSibRecords));
  });
});
