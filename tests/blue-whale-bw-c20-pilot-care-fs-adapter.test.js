'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendCareFileAnchored, readCareFileAnchored } = require('../lib/resident-care-anchor');
const { createCareFsAdapter } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fs-adapter');

describe('pilot-care-fs-adapter (bounded native-I/O compatibility)', () => {
  const roots = [];

  afterEach(() => {
    jest.restoreAllMocks();
    for (const r of roots.splice(0)) {
      try { fs.rmSync(r, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function makeTmp() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'care-fs-adapter-'));
    fs.chmodSync(dir, 0o700);
    roots.push(dir);
    return dir;
  }

  // Real authenticated source/retained hardlink pair: one private 0600 regular inode,
  // two canonical names, exactly two links.
  function setupPair({ prebytes = Buffer.from('{"v":1}\n') } = {}) {
    const root = makeTmp();
    const careDir = path.join(root, 'care');
    fs.mkdirSync(careDir, { mode: 0o700 });
    const sourcePath = path.join(careDir, 'resident-weights.jsonl');
    const retainedPath = path.join(root, 'resident-weights.retained.jsonl');
    fs.writeFileSync(sourcePath, prebytes, { mode: 0o600 });
    fs.linkSync(sourcePath, retainedPath);
    fs.chmodSync(sourcePath, 0o600);
    const stat = fs.lstatSync(sourcePath, { bigint: true });
    return { root, careDir, sourcePath, retainedPath, prebytes, dev: String(stat.dev), ino: String(stat.ino) };
  }

  function baseOptions(p) {
    return {
      sourcePath: p.sourcePath,
      retainedPath: p.retainedPath,
      expectedDev: p.dev,
      expectedIno: p.ino,
      assertOperation: () => {},
      onBeforeAppend: () => {},
      onFileSynced: () => {},
      onDirectorySynced: () => {}
    };
  }

  function makeAdapter(p, overrides = {}) {
    const record = { assert: 0, ops: [], before: [], fileSynced: [], dirSynced: [] };
    const adapter = createCareFsAdapter({
      ...baseOptions(p),
      assertOperation: op => { record.assert += 1; record.ops.push(op); },
      onBeforeAppend: meta => record.before.push(meta),
      onFileSynced: info => record.fileSynced.push(info),
      onDirectorySynced: info => record.dirSynced.push(info),
      ...overrides
    });
    return { adapter, record };
  }

  // Native anchored invocation through the adapter's integration wrapper so a retained
  // authoritative failure survives the anchor's generic PATH_UNSAFE masking.
  function nativeAppend(p, adapter, bytes, event) {
    return adapter.runAnchored(() => appendCareFileAnchored(
      adapter, path, p.root, ['care'], 'resident-weights.jsonl', bytes, event, 'WEIGHT'));
  }

  function nativeRead(p, adapter, limit = 1024) {
    return adapter.runAnchored(() => readCareFileAnchored(
      adapter, path, p.root, ['care'], 'resident-weights.jsonl', limit, 'WEIGHT'));
  }

  function caught(fn) {
    try { fn(); return null; } catch (err) { return err; }
  }

  test('native append through the adapter preserves the raw prefix and appends one event line', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}') });
    const { adapter, record } = makeAdapter(p);
    const event = { type: 'resident_weight', record_id: 'w-1' };
    nativeAppend(p, adapter, p.prebytes, event);

    const suffix = `\n${JSON.stringify(event)}\n`;
    const after = fs.readFileSync(p.sourcePath, 'utf8');
    expect(after).toBe(`{"v":1}${suffix}`);
    expect(after.startsWith('{"v":1}\n')).toBe(true);

    expect(record.assert).toBeGreaterThan(0);
    expect(record.before).toHaveLength(1);
    expect(record.before[0].path).toBe(p.sourcePath);
    expect(record.before[0].size).toBe(p.prebytes.length);
    expect(record.before[0].bytesWritten).toBe(0);
    expect(record.before[0].plannedLength).toBe(Buffer.byteLength(suffix));
    expect(record.before[0].bytes.toString('utf8')).toBe(suffix);
    expect(record.fileSynced).toHaveLength(1);
    expect(record.fileSynced[0].bytesWritten).toBe(Buffer.byteLength(suffix));
    expect(record.dirSynced).toHaveLength(1);
    expect(record.dirSynced[0].path).toBe(p.careDir);
    expect(fs.lstatSync(p.sourcePath).nlink).toBe(2);
  });

  test('native append onto an empty pair writes the first event line', () => {
    const p = setupPair({ prebytes: Buffer.from('') });
    const { adapter, record } = makeAdapter(p);
    const event = { id: 'first' };
    nativeAppend(p, adapter, p.prebytes, event);

    expect(fs.readFileSync(p.sourcePath, 'utf8')).toBe(`${JSON.stringify(event)}\n`);
    expect(record.before).toHaveLength(1);
    expect(record.fileSynced).toHaveLength(1);
    expect(record.dirSynced).toHaveLength(1);
    expect(fs.lstatSync(p.sourcePath).nlink).toBe(2);
  });

  test('native read returns the exact bytes for empty and non-empty pairs', () => {
    const empty = setupPair({ prebytes: Buffer.from('') });
    const { adapter: emptyAdapter } = makeAdapter(empty);
    expect(nativeRead(empty, emptyAdapter)).toEqual(Buffer.alloc(0));

    const filled = setupPair({ prebytes: Buffer.from('{"a":1}\n') });
    const { adapter: filledAdapter } = makeAdapter(filled);
    expect(nativeRead(filled, filledAdapter).toString('utf8')).toBe('{"a":1}\n');
  });

  test('short writes through an injected fsImpl delegate still complete the append', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const host = Object.create(fs);
    const writeLengths = [];
    host.writeSync = (fd, buf, offset, len) => {
      writeLengths.push(len);
      return fs.writeSync(fd, buf, offset, Math.min(3, len));
    };
    const { adapter } = makeAdapter(p, { fsImpl: host });
    const event = { id: 'short' };
    nativeAppend(p, adapter, p.prebytes, event);

    expect(writeLengths.length).toBeGreaterThan(1);
    expect(fs.readFileSync(p.sourcePath, 'utf8')).toBe(`{"v":1}\n${JSON.stringify(event)}\n`);
  });

  test('prepare fires before the first real write; file/dir sync callbacks follow their delegates', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const seq = [];
    const host = Object.create(fs);
    host.writeSync = (fd, buf, offset, len) => { seq.push('host:write'); return fs.writeSync(fd, buf, offset, len); };
    host.fsyncSync = fd => { seq.push('host:fsync'); return fs.fsyncSync(fd); };
    host.closeSync = fd => { seq.push('host:close'); return fs.closeSync(fd); };
    const { adapter } = makeAdapter(p, {
      fsImpl: host,
      onBeforeAppend: () => seq.push('cb:prepare'),
      onFileSynced: () => seq.push('cb:fileSync'),
      onDirectorySynced: () => seq.push('cb:dirSync')
    });
    nativeAppend(p, adapter, p.prebytes, { id: 'order' });

    const iPrepare = seq.indexOf('cb:prepare');
    const iFirstWrite = seq.indexOf('host:write');
    const iFileFsync = seq.indexOf('host:fsync');
    const iFileSync = seq.indexOf('cb:fileSync');
    const iClose = seq.indexOf('host:close');
    const iDirFsync = seq.indexOf('host:fsync', iClose);
    const iDirSync = seq.indexOf('cb:dirSync');
    expect(iPrepare).toBeLessThan(iFirstWrite);
    expect(iFileFsync).toBeGreaterThan(iFirstWrite);
    expect(iFileSync).toBeGreaterThan(iFileFsync);
    expect(iClose).toBeGreaterThan(iFileSync);
    expect(iDirFsync).toBeGreaterThan(iClose);
    expect(iDirSync).toBeGreaterThan(iDirFsync);
  });

  test('normalizes only the verified source and never mutates real or unrelated stats', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const other = path.join(p.root, 'unrelated.jsonl');
    fs.writeFileSync(other, 'other', { mode: 0o600 });
    const { adapter } = makeAdapter(p);

    const realOther = fs.statSync(other);
    const facadeOther = adapter.statSync(other);
    expect(facadeOther.ino).toBe(realOther.ino);
    expect(facadeOther.nlink).toBe(realOther.nlink);

    const dirNlink = fs.lstatSync(p.careDir).nlink;
    expect(adapter.lstatSync(p.careDir).nlink).toBe(dirNlink);
    expect(adapter.statSync(p.sourcePath).nlink).toBe(1);
    expect(fs.statSync(p.sourcePath).nlink).toBe(2);
    expect(fs.statSync(other).nlink).toBe(realOther.nlink);
  });

  test('resolves /proc/self/fd/<dir>/<leaf> to the source and normalizes only that leaf', () => {
    const p = setupPair();
    const { adapter } = makeAdapter(p);
    const dirFd = fs.openSync(p.careDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      const procLeaf = `/proc/self/fd/${dirFd}/resident-weights.jsonl`;
      expect(adapter.lstatSync(procLeaf).nlink).toBe(1);
      expect(adapter.statSync(procLeaf).nlink).toBe(1);
      expect(() => adapter.lstatSync(`/proc/self/fd/${dirFd}/other.jsonl`))
        .toThrow(expect.objectContaining({ code: 'ENOENT' }));
    } finally {
      fs.closeSync(dirFd);
    }
  });

  describe('pair faults are refused with CARE_ALLOCATION_MISMATCH before any write', () => {
    test('cloned source with the same bytes but a new inode', () => {
      const p = setupPair();
      fs.rmSync(p.sourcePath);
      fs.writeFileSync(p.sourcePath, p.prebytes, { mode: 0o600 });
      expect(() => createCareFsAdapter(baseOptions(p))).toThrow('CARE_ALLOCATION_MISMATCH');
    });

    test('a third hardlink (nlink 3) is unknown and refused', () => {
      const p = setupPair();
      fs.linkSync(p.sourcePath, path.join(p.root, 'third.link'));
      expect(() => createCareFsAdapter(baseOptions(p))).toThrow('CARE_ALLOCATION_MISMATCH');
    });

    test('a replaced retained file (different inode) is refused', () => {
      const p = setupPair();
      fs.rmSync(p.retainedPath);
      fs.writeFileSync(p.retainedPath, p.prebytes, { mode: 0o600 });
      expect(() => createCareFsAdapter(baseOptions(p))).toThrow('CARE_ALLOCATION_MISMATCH');
    });

    test('a non-private mode or owner is refused', () => {
      const p = setupPair();
      fs.chmodSync(p.sourcePath, 0o644);
      expect(() => createCareFsAdapter(baseOptions(p))).toThrow('CARE_ALLOCATION_MISMATCH');
    });

    test('a non-canonical path or non-string expected identity is refused', () => {
      const p = setupPair();
      expect(() => createCareFsAdapter({ ...baseOptions(p), sourcePath: 'relative/resident-weights.jsonl' }))
        .toThrow('CARE_ALLOCATION_MISMATCH');
      expect(() => createCareFsAdapter({ ...baseOptions(p), expectedDev: Number(p.dev) }))
        .toThrow('CARE_ALLOCATION_MISMATCH');
      expect(() => createCareFsAdapter({ ...baseOptions(p), expectedIno: true }))
        .toThrow('CARE_ALLOCATION_MISMATCH');
    });
  });

  test('requires all four callbacks at construction', () => {
    const p = setupPair();
    for (const key of ['assertOperation', 'onBeforeAppend', 'onFileSynced', 'onDirectorySynced']) {
      const opts = baseOptions(p);
      opts[key] = undefined;
      expect(() => createCareFsAdapter(opts)).toThrow(TypeError);
    }
  });

  test('every intercepted native operation asserts the private boundary', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter, record } = makeAdapter(p);
    nativeRead(p, adapter);
    nativeAppend(p, adapter, p.prebytes, { id: 'ops' });
    for (const op of ['open', 'stat', 'read', 'readlink', 'realpath', 'write', 'fsync', 'close']) {
      expect(record.ops).toContain(op);
    }
  });

  test('an assertOperation denial before write blocks the append with zero effects', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const before = fs.readFileSync(p.sourcePath, 'utf8');
    const { adapter } = makeAdapter(p, {
      assertOperation: op => { if (op === 'write') throw new Error('OP_DENIED'); }
    });
    expect(() => nativeAppend(p, adapter, p.prebytes, { id: 'denied' })).toThrow('OP_DENIED');
    expect(fs.readFileSync(p.sourcePath, 'utf8')).toBe(before);
    expect(fs.lstatSync(p.sourcePath).nlink).toBe(2);
  });

  test('a zero-progress write after partial bytes leaves the exact partial source and no commit callbacks', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const host = Object.create(fs);
    let n = 0;
    host.writeSync = (fd, buf, offset, len) => {
      n += 1;
      if (n === 1) return fs.writeSync(fd, buf, offset, 5);
      return 0;
    };
    const fileSynced = [];
    const dirSynced = [];
    const { adapter } = makeAdapter(p, {
      fsImpl: host,
      onFileSynced: x => fileSynced.push(x),
      onDirectorySynced: x => dirSynced.push(x)
    });
    expect(() => nativeAppend(p, adapter, p.prebytes, { id: 'partial' })).toThrow('EIO');

    const after = fs.readFileSync(p.sourcePath);
    expect(after.length).toBe(p.prebytes.length + 5);
    expect(after.subarray(0, p.prebytes.length).toString('utf8')).toBe('{"v":1}\n');
    expect(fileSynced).toHaveLength(0);
    expect(dirSynced).toHaveLength(0);
  });

  test('a file fsync fault propagates and suppresses the file-synced callback', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const host = Object.create(fs);
    host.fsyncSync = () => { throw new Error('FSYNC_FAULT'); };
    const fileSynced = [];
    const { adapter } = makeAdapter(p, { fsImpl: host, onFileSynced: x => fileSynced.push(x) });
    expect(() => nativeAppend(p, adapter, p.prebytes, { id: 'fsync-fault' })).toThrow('FSYNC_FAULT');
    expect(fileSynced).toHaveLength(0);
  });

  test('pair drift during native append surfaces CARE_ALLOCATION_MISMATCH, not a masked PATH_UNSAFE', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    fs.linkSync(p.sourcePath, path.join(p.root, 'drift.link'));
    const err = caught(() => nativeAppend(p, adapter, p.prebytes, { id: 'drift' }));
    expect(err).toBeDefined();
    expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(err.reason).toBe('PAIR_NLINK_MISMATCH');
    expect(err.message).not.toContain('WEIGHT_PATH_UNSAFE');
    expect(fs.readFileSync(p.sourcePath, 'utf8')).toBe('{"v":1}\n');
  });

  test('a truncating open is refused before any effect, including O_RDONLY|O_TRUNC', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    const before = fs.readFileSync(p.sourcePath);
    for (const flags of [
      fs.constants.O_WRONLY | fs.constants.O_TRUNC,
      fs.constants.O_RDONLY | fs.constants.O_TRUNC
    ]) {
      const err = caught(() => adapter.openSync(p.sourcePath, flags));
      expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
      expect(err.reason).toBe('SOURCE_TRUNC_OPEN');
      expect(fs.readFileSync(p.sourcePath).equals(before)).toBe(true);
    }
  });

  test('a non-append writable open is refused before any effect', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    const before = fs.readFileSync(p.sourcePath);
    const err = caught(() => adapter.openSync(p.sourcePath, fs.constants.O_WRONLY));
    expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(err.reason).toBe('SOURCE_NON_APPEND_WRITE_OPEN');
    expect(fs.readFileSync(p.sourcePath).equals(before)).toBe(true);
  });

  test('unsafe creation flags are refused before any effect', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    const before = fs.readFileSync(p.sourcePath);

    const nonExclusive = caught(() => adapter.openSync(
      p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND));
    expect(nonExclusive.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(nonExclusive.reason).toBe('SOURCE_CREATE_OPEN');

    // O_CREAT|O_EXCL on the verified-existing source is truthfully EEXIST and creates nothing.
    const exclusive = caught(() => adapter.openSync(
      p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND));
    expect(exclusive.code).toBe('EEXIST');

    // A create request for the retained alias is refused as a non-source writable open.
    const alias = caught(() => adapter.openSync(
      p.retainedPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_APPEND));
    expect(alias.code).toBe('CARE_ALLOCATION_MISMATCH');

    expect(fs.readFileSync(p.sourcePath).equals(before)).toBe(true);
  });

  test('a deleted enrolled source is refused by native append and never recreated', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    fs.rmSync(p.sourcePath);
    const err = caught(() => nativeAppend(p, adapter, p.prebytes, { id: 'missing' }));
    expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(err.reason).toBe('PAIR_FILE_MISSING');
    expect(fs.existsSync(p.sourcePath)).toBe(false);
  });

  test('writes through the retained alias or a raw host descriptor to the pair inode are refused', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    const before = fs.readFileSync(p.sourcePath);

    const aliasErr = caught(() => adapter.openSync(p.retainedPath, fs.constants.O_WRONLY | fs.constants.O_APPEND));
    expect(aliasErr.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(aliasErr.reason).toBe('WRITABLE_NON_SOURCE_OPEN');

    for (const rawTarget of [p.sourcePath, p.retainedPath]) {
      const rawFd = fs.openSync(rawTarget, fs.constants.O_WRONLY | fs.constants.O_APPEND);
      try {
        const err = caught(() => adapter.writeSync(rawFd, Buffer.from('x'), 0, 1));
        expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
        expect(err.reason).toBe('UNTRACKED_PAIR_WRITE');
      } finally {
        fs.closeSync(rawFd);
      }
    }
    expect(fs.readFileSync(p.sourcePath).equals(before)).toBe(true);
  });

  test('a failed preparation poisons the operation; retry and reopen are refused', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const before = fs.readFileSync(p.sourcePath);
    let prepareCalls = 0;
    const { adapter } = makeAdapter(p, {
      onBeforeAppend: () => { prepareCalls += 1; throw new Error('PREPARE_DENIED'); }
    });

    expect(() => nativeAppend(p, adapter, before, { id: 'x' })).toThrow('PREPARE_DENIED');
    expect(prepareCalls).toBe(1);
    expect(fs.readFileSync(p.sourcePath).equals(before)).toBe(true);

    const retry = caught(() => nativeAppend(p, adapter, before, { id: 'y' }));
    expect(retry.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(retry.reason).toBe('OPERATION_POISONED');
    expect(fs.readFileSync(p.sourcePath).equals(before)).toBe(true);

    // A fresh adapter (new native invocation) still works on the same pair.
    const { adapter: fresh } = makeAdapter(p);
    nativeAppend(p, fresh, before, { id: 'z' });
    expect(fs.readFileSync(p.sourcePath, 'utf8')).toBe(`${before.toString('utf8')}${JSON.stringify({ id: 'z' })}\n`);
  });

  test('a completed single-use operation refuses reuse on the same adapter', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    nativeAppend(p, adapter, p.prebytes, { id: 'one' });
    const after = fs.readFileSync(p.sourcePath);

    const err = caught(() => nativeAppend(p, adapter, after, { id: 'two' }));
    expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(err.reason).toBe('OPERATION_SPENT');
    expect(fs.readFileSync(p.sourcePath).equals(after)).toBe(true);
  });

  test('a changed suffix after a short write is refused, retaining the partial bytes with no callbacks', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const host = Object.create(fs);
    host.writeSync = (fd, buf, offset, len) => fs.writeSync(fd, buf, offset, Math.min(3, len));
    const fileSynced = [];
    const dirSynced = [];
    const { adapter } = makeAdapter(p, {
      fsImpl: host,
      onFileSynced: x => fileSynced.push(x),
      onDirectorySynced: x => dirSynced.push(x)
    });
    const planned = Buffer.from('\n{"id":"partial"}\n');
    const fd = adapter.openSync(p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try {
      expect(adapter.writeSync(fd, planned, 0, planned.length)).toBe(3);

      const changed = Buffer.from(planned);
      changed[3] = 0x21;
      const changedErr = caught(() => adapter.writeSync(fd, changed, 3, planned.length - 3));
      expect(changedErr.code).toBe('CARE_ALLOCATION_MISMATCH');
      expect(changedErr.reason).toBe('WRITE_CONTENT_CHANGED');
    } finally {
      adapter.closeSync(fd);
    }

    const after = fs.readFileSync(p.sourcePath);
    expect(after.length).toBe(p.prebytes.length + 3);
    expect(after.subarray(p.prebytes.length).toString('utf8')).toBe(planned.subarray(0, 3).toString('utf8'));
    expect(fileSynced).toHaveLength(0);
    expect(dirSynced).toHaveLength(0);
  });

  test('an incomplete suffix after a short write cannot be certified', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const host = Object.create(fs);
    host.writeSync = (fd, buf, offset, len) => fs.writeSync(fd, buf, offset, Math.min(3, len));
    const fileSynced = [];
    const dirSynced = [];
    const { adapter } = makeAdapter(p, {
      fsImpl: host,
      onFileSynced: x => fileSynced.push(x),
      onDirectorySynced: x => dirSynced.push(x)
    });
    const planned = Buffer.from('\n{"id":"partial"}\n');
    const fd = adapter.openSync(p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try {
      expect(adapter.writeSync(fd, planned, 0, planned.length)).toBe(3);

      const certErr = caught(() => adapter.fsyncSync(fd));
      expect(certErr.code).toBe('CARE_ALLOCATION_MISMATCH');
      expect(certErr.reason).toBe('FSYNC_INCOMPLETE_PROGRESS');
    } finally {
      adapter.closeSync(fd);
    }

    const after = fs.readFileSync(p.sourcePath);
    expect(after.length).toBe(p.prebytes.length + 3);
    expect(after.subarray(p.prebytes.length).toString('utf8')).toBe(planned.subarray(0, 3).toString('utf8'));
    expect(fileSynced).toHaveLength(0);
    expect(dirSynced).toHaveLength(0);
  });

  test('a replaced care parent directory is detected', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    const original = `${p.careDir}.orig`;
    fs.renameSync(p.careDir, original);
    fs.mkdirSync(p.careDir, { mode: 0o700 });
    fs.renameSync(path.join(original, 'resident-weights.jsonl'), p.sourcePath);
    fs.rmdirSync(original);

    expect(fs.lstatSync(p.sourcePath).nlink).toBe(2);
    const err = caught(() => adapter.assertCareAllocation());
    expect(err.code).toBe('CARE_ALLOCATION_MISMATCH');
    expect(err.reason).toBe('SOURCE_DIR_IDENTITY_MISMATCH');
  });

  test('an unrelated open between the file and parent syncs neither resets progress nor falsely certifies', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const fileSynced = [];
    const dirSynced = [];
    const { adapter } = makeAdapter(p, {
      onFileSynced: x => fileSynced.push(x),
      onDirectorySynced: x => dirSynced.push(x)
    });
    const planned = Buffer.from('\n{"id":"interleave"}\n');
    const appendFd = adapter.openSync(p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    adapter.writeSync(appendFd, planned, 0, planned.length);
    adapter.fsyncSync(appendFd);
    expect(fileSynced).toHaveLength(1);
    expect(dirSynced).toHaveLength(0);

    const readFd = adapter.openSync(p.sourcePath, fs.constants.O_RDONLY);
    adapter.fstatSync(readFd);
    adapter.closeSync(readFd);
    expect(dirSynced).toHaveLength(0);

    adapter.closeSync(appendFd);
    const dirFd = adapter.openSync(p.careDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    adapter.fsyncSync(dirFd);
    adapter.closeSync(dirFd);

    expect(dirSynced).toHaveLength(1);
    expect(dirSynced[0].bytesWritten).toBe(planned.length);
    expect(dirSynced[0].plannedLength).toBe(planned.length);
  });

  test('rejects string and positional writes on the tracked append descriptor', () => {
    const p = setupPair({ prebytes: Buffer.from('{"v":1}\n') });
    const { adapter } = makeAdapter(p);
    const appendFd = adapter.openSync(p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try {
      expect(() => adapter.writeSync(appendFd, 'string', 0, 6)).toThrow('CARE_ALLOCATION_MISMATCH');
      expect(() => adapter.writeSync(appendFd, Buffer.from('x'), 0, 1, 0)).toThrow('CARE_ALLOCATION_MISMATCH');
    } finally {
      adapter.closeSync(appendFd);
    }
  });

  test('a descriptor opened outside the adapter is passed through unnormalized', () => {
    const p = setupPair();
    const { adapter } = makeAdapter(p);
    const rawFd = fs.openSync(p.sourcePath, 'r');
    try {
      expect(adapter.fstatSync(rawFd).nlink).toBe(2);
    } finally {
      fs.closeSync(rawFd);
    }
  });

  test('preserves the bigint stat option, emitting 1n versus 1', () => {
    const p = setupPair();
    const { adapter } = makeAdapter(p);
    expect(adapter.statSync(p.sourcePath).nlink).toBe(1);
    expect(adapter.statSync(p.sourcePath, { bigint: true }).nlink).toBe(1n);
    expect(adapter.lstatSync(p.sourcePath, { bigint: true }).nlink).toBe(1n);
    const fd = adapter.openSync(p.sourcePath, fs.constants.O_RDONLY);
    try {
      expect(adapter.fstatSync(fd).nlink).toBe(1);
      expect(adapter.fstatSync(fd, { bigint: true }).nlink).toBe(1n);
    } finally {
      adapter.closeSync(fd);
    }
  });

  test('repeated native appends with a fresh adapter per invocation keep the pair intact', () => {
    const p = setupPair({ prebytes: Buffer.from('') });
    for (const id of ['a', 'b', 'c']) {
      const current = fs.readFileSync(p.sourcePath);
      const { adapter } = makeAdapter(p);
      nativeAppend(p, adapter, current, { id });
    }
    const lines = fs.readFileSync(p.sourcePath, 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(3);
    expect(fs.lstatSync(p.sourcePath).nlink).toBe(2);
    const { adapter } = makeAdapter(p);
    expect(adapter.assertCareAllocation()).toMatchObject({ dev: p.dev, ino: p.ino });
  });

  test('unlink of the pair inode (source or retained name) is refused', () => {
    const p = setupPair();
    const { adapter } = makeAdapter(p);
    expect(caught(() => adapter.unlinkSync(p.sourcePath)).reason).toBe('UNLINK_REFUSED');
    expect(caught(() => adapter.unlinkSync(p.retainedPath)).reason).toBe('UNLINK_REFUSED');
    expect(fs.existsSync(p.sourcePath)).toBe(true);
    expect(fs.existsSync(p.retainedPath)).toBe(true);
  });
});
