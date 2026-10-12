'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { appendCareFileAnchored } = require('../lib/resident-care-anchor');
const { createCareFsAdapter } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-fs-adapter');

describe('care adapter certification and uncertainty regressions', () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function fixture(overrides = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'care-certification-'));
    roots.push(root);
    fs.chmodSync(root, 0o700);
    const careDir = path.join(root, 'care');
    fs.mkdirSync(careDir, { mode: 0o700 });
    const sourcePath = path.join(careDir, 'resident-weights.jsonl');
    const retainedPath = path.join(root, 'retained');
    const prefix = Buffer.from('{"initial":true}\n');
    fs.writeFileSync(sourcePath, prefix, { mode: 0o600 });
    fs.linkSync(sourcePath, retainedPath);
    const identity = fs.statSync(sourcePath, { bigint: true });
    const calls = { prepared: [], file: [], directory: [] };
    const adapter = createCareFsAdapter({
      sourcePath, retainedPath, expectedDev: String(identity.dev), expectedIno: String(identity.ino),
      assertOperation: () => {},
      onBeforeAppend: info => calls.prepared.push(info),
      onFileSynced: info => calls.file.push(info),
      onDirectorySynced: info => calls.directory.push(info),
      ...overrides
    });
    const planned = Buffer.from('{"id":"planned"}\n');
    return { root, careDir, sourcePath, retainedPath, prefix, planned, calls, adapter };
  }

  function openAppend(p) {
    return p.adapter.openSync(p.sourcePath, fs.constants.O_WRONLY | fs.constants.O_APPEND);
  }
  function syncDirectory(p) {
    const fd = p.adapter.openSync(p.careDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { p.adapter.fsyncSync(fd); } finally { p.adapter.closeSync(fd); }
  }
  function nativeAppend(p) {
    return p.adapter.runAnchored(() => appendCareFileAnchored(
      p.adapter, path, p.root, ['care'], 'resident-weights.jsonl', p.prefix, { id: 'native' }, 'WEIGHT'));
  }
  function poisoned(fn) {
    expect(fn).toThrow(expect.objectContaining({ code: 'CARE_ALLOCATION_MISMATCH', reason: 'OPERATION_POISONED' }));
  }
  function noCertification(p) {
    expect(p.calls.file).toHaveLength(0);
    expect(p.calls.directory).toHaveLength(0);
  }

  test('unlink refuses unrelated care data as well as either pair name', () => {
    const p = fixture();
    const sibling = path.join(p.careDir, 'resident-lengths.jsonl');
    fs.writeFileSync(sibling, 'unrelated care bytes\n', { mode: 0o600 });
    const directoryFd = fs.openSync(p.careDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try {
      for (const target of [sibling, `/proc/self/fd/${directoryFd}/resident-lengths.jsonl`, p.sourcePath, p.retainedPath]) {
        expect(() => p.adapter.unlinkSync(target)).toThrow('CARE_ALLOCATION_MISMATCH');
      }
    } finally { fs.closeSync(directoryFd); }
    expect(fs.readFileSync(sibling, 'utf8')).toBe('unrelated care bytes\n');
    expect(fs.readFileSync(p.sourcePath)).toEqual(p.prefix);
    expect(fs.statSync(p.sourcePath).nlink).toBe(2);
  });

  test('a preparation callback cannot change the private bytes subsequently written', () => {
    let p;
    p = fixture({ onBeforeAppend: info => {
      p.calls.prepared.push(info);
      p.planned.fill(0x58);
    } });
    const expected = Buffer.from(p.planned);
    const fd = openAppend(p);
    try {
      p.adapter.writeSync(fd, p.planned, 0, p.planned.length);
      p.adapter.fsyncSync(fd);
    } finally { p.adapter.closeSync(fd); }
    syncDirectory(p);
    expect(p.calls.prepared[0].bytes).toEqual(expected);
    expect(fs.readFileSync(p.sourcePath)).toEqual(Buffer.concat([p.prefix, expected]));
    expect(p.calls.directory).toHaveLength(1);
  });

  test('a completed append has only one parent-directory certification', () => {
    const p = fixture();
    nativeAppend(p);
    syncDirectory(p);
    syncDirectory(p);
    expect(p.calls.file).toHaveLength(1);
    expect(p.calls.directory).toHaveLength(1);
  });

  test('a file-sync callback failure forbids subsequent parent certification', () => {
    const p = fixture({ onFileSynced: () => { throw new Error('FILE_CALLBACK_FAILED'); } });
    expect(() => nativeAppend(p)).toThrow('FILE_CALLBACK_FAILED');
    const residue = fs.readFileSync(p.sourcePath);
    poisoned(() => syncDirectory(p));
    expect(p.calls.directory).toHaveLength(0);
    expect(fs.readFileSync(p.sourcePath)).toEqual(residue);
  });

  test('a parent-sync callback failure is terminal even if a retry could succeed', () => {
    let callbackCount = 0;
    const p = fixture({ onDirectorySynced: () => {
      callbackCount += 1;
      if (callbackCount === 1) throw new Error('DIRECTORY_CALLBACK_FAILED');
    } });
    expect(() => nativeAppend(p)).toThrow('DIRECTORY_CALLBACK_FAILED');
    poisoned(() => syncDirectory(p));
    expect(callbackCount).toBe(1);
  });

  test('a real parent fsync failure is not cleared by a successful retry', () => {
    const host = Object.create(fs);
    let p;
    let fail = true;
    host.fsyncSync = fd => {
      if (p && fs.readlinkSync(`/proc/self/fd/${fd}`) === p.careDir && fail) {
        fail = false;
        throw Object.assign(new Error('DIRECTORY_FSYNC_EIO'), { code: 'EIO' });
      }
      return fs.fsyncSync(fd);
    };
    p = fixture({ fsImpl: host });
    expect(() => nativeAppend(p)).toThrow('DIRECTORY_FSYNC_EIO');
    poisoned(() => syncDirectory(p));
    expect(p.calls.directory).toHaveLength(0);
  });

  test('post-parent-fsync allocation drift permanently forbids certification', () => {
    const host = Object.create(fs);
    let p;
    let third;
    host.fsyncSync = fd => {
      fs.fsyncSync(fd);
      if (p && !third && fs.readlinkSync(`/proc/self/fd/${fd}`) === p.careDir) {
        third = path.join(p.root, 'third');
        fs.linkSync(p.sourcePath, third);
      }
    };
    p = fixture({ fsImpl: host });
    expect(() => nativeAppend(p)).toThrow(expect.objectContaining({ reason: 'PAIR_NLINK_MISMATCH' }));
    fs.unlinkSync(third);
    poisoned(() => syncDirectory(p));
    expect(p.calls.directory).toHaveLength(0);
  });

  test('transient pair drift after a short write cannot be repaired into completion', () => {
    const host = Object.create(fs);
    host.writeSync = (fd, bytes, offset, length) => fs.writeSync(fd, bytes, offset, Math.min(length, 3));
    const p = fixture({ fsImpl: host });
    const fd = openAppend(p);
    try {
      expect(p.adapter.writeSync(fd, p.planned, 0, p.planned.length)).toBe(3);
      const residue = fs.readFileSync(p.sourcePath);
      const third = path.join(p.root, 'third');
      fs.linkSync(p.sourcePath, third);
      expect(() => p.adapter.writeSync(fd, p.planned, 3, p.planned.length - 3))
        .toThrow(expect.objectContaining({ reason: 'PAIR_NLINK_MISMATCH' }));
      fs.unlinkSync(third);
      poisoned(() => p.adapter.writeSync(fd, p.planned, 3, p.planned.length - 3));
      poisoned(() => p.adapter.fsyncSync(fd));
      expect(fs.readFileSync(p.sourcePath)).toEqual(residue);
      noCertification(p);
    } finally { p.adapter.closeSync(fd); }
  });

  test('zero-progress writes permanently poison the operation', () => {
    const host = Object.create(fs);
    let fail = true;
    host.writeSync = (...args) => {
      if (fail) { fail = false; return 0; }
      return fs.writeSync(...args);
    };
    const p = fixture({ fsImpl: host });
    const fd = openAppend(p);
    try {
      expect(() => p.adapter.writeSync(fd, p.planned, 0, p.planned.length)).toThrow('EIO');
      poisoned(() => p.adapter.writeSync(fd, p.planned, 0, p.planned.length));
      expect(fs.readFileSync(p.sourcePath)).toEqual(p.prefix);
      noCertification(p);
    } finally { p.adapter.closeSync(fd); }
  });

  test.each(['statSync', 'lstatSync', 'fstatSync'])('%s refuses normalization after the retained name moves', method => {
    const p = fixture();
    const fd = p.adapter.openSync(p.sourcePath, fs.constants.O_RDONLY);
    try {
      fs.renameSync(p.retainedPath, path.join(p.root, 'renamed-retained'));
      expect(fs.statSync(p.sourcePath).nlink).toBe(2);
      expect(() => p.adapter[method](method === 'fstatSync' ? fd : p.sourcePath))
        .toThrow(expect.objectContaining({ reason: 'PAIR_FILE_MISSING' }));
    } finally { p.adapter.closeSync(fd); }
  });

  test.each(['statSync', 'lstatSync', 'fstatSync'])('%s rejects metadata drift between bigint and number stats', method => {
    const host = Object.create(fs);
    let armed = false;
    let p;
    host[method] = (target, options) => {
      if (armed && !options?.bigint) {
        armed = false;
        fs.linkSync(p.sourcePath, path.join(p.root, 'third'));
      }
      return fs[method](target, options);
    };
    p = fixture({ fsImpl: host });
    const fd = p.adapter.openSync(p.sourcePath, fs.constants.O_RDONLY);
    try {
      armed = true;
      expect(() => p.adapter[method](method === 'fstatSync' ? fd : p.sourcePath)).toThrow('CARE_ALLOCATION_MISMATCH');
      expect(fs.statSync(p.sourcePath).nlink).toBe(3);
    } finally { p.adapter.closeSync(fd); }
  });

  test('unexpected bytes are detected before another planned slice is written', () => {
    const host = Object.create(fs);
    host.writeSync = (fd, bytes, offset, length) => fs.writeSync(fd, bytes, offset, Math.min(length, 3));
    const p = fixture({ fsImpl: host });
    const fd = openAppend(p);
    try {
      p.adapter.writeSync(fd, p.planned, 0, p.planned.length);
      fs.appendFileSync(p.sourcePath, 'foreign');
      const residue = fs.readFileSync(p.sourcePath);
      expect(() => p.adapter.writeSync(fd, p.planned, 3, p.planned.length - 3)).toThrow('CARE_ALLOCATION_MISMATCH');
      expect(fs.readFileSync(p.sourcePath)).toEqual(residue);
      noCertification(p);
    } finally { p.adapter.closeSync(fd); }
  });

  test('cleanup denial cannot hide the original file-fsync failure', () => {
    const host = Object.create(fs);
    host.fsyncSync = () => { throw Object.assign(new Error('ORIGINAL_FSYNC_EIO'), { code: 'EIO' }); };
    const p = fixture({ fsImpl: host, assertOperation: op => {
      if (op === 'close') throw new Error('CLOSE_DENIED');
    } });
    expect(() => nativeAppend(p)).toThrow('ORIGINAL_FSYNC_EIO');
    expect(p.calls.directory).toHaveLength(0);
  });

  test('overlapping asynchronous invocation wrappers are refused', async () => {
    const p = fixture();
    let release;
    const first = p.adapter.runAnchored(() => new Promise(resolve => { release = resolve; }));
    try {
      expect(() => p.adapter.runAnchored(() => undefined)).toThrow('CARE_ALLOCATION_MISMATCH');
    } finally { release('done'); }
    await expect(first).resolves.toBe('done');
    expect(fs.readFileSync(p.sourcePath)).toEqual(p.prefix);
  });
});
