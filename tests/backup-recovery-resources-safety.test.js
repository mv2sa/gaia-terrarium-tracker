'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  normalizeRecoveryLimits, createOperationContext, createTemporaryBudget,
  readBoundedFile, hashBoundedFile, copyBoundedFile, assertSafeContainedPath,
  canonicalProtectionPath
} = require('../lib/backup-recovery/resources');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-resource-safety-')); fs.chmodSync(root, 0o700); });
afterEach(() => { fs.rmSync(root, { recursive: true }); });

function source(content = 'original bytes') {
  fs.writeFileSync(path.join(root, 'source'), content, { mode: 0o600 });
  return { sourceRoot: root, sourcePath: 'source', destinationRoot: root, destinationPath: 'output', maxBytes: 1024 * 1024 };
}

test('invalid and misspelled limits cannot silently raise a requested budget', () => {
  for (const value of [0, -1, null, NaN, Infinity, '2', 1.5]) {
    expect(() => normalizeRecoveryLimits({ maxTotalBytes: value })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
  }
  expect(() => normalizeRecoveryLimits({ maxOwnedTempBytes: 10 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
  expect(() => normalizeRecoveryLimits({ [Symbol('hidden')]: 1 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
});

test('temporary reservations fail before allocation and released reservations are idempotent', () => {
  const budget = createTemporaryBudget(10);
  const release = budget.reserve(8);
  expect(() => budget.reserve(3)).toThrow(expect.objectContaining({ code: 'SCRATCH_LIMIT_EXCEEDED' }));
  expect(() => budget.reserve(-1)).toThrow(expect.objectContaining({ code: 'SCRATCH_LIMIT_EXCEEDED' }));
  release(); release();
  expect(budget.measurements()).toEqual({ temporaryBytes: 0, peakTemporaryBytes: 8 });
  const oldRelease = budget.reserve(5);
  budget.reset(); oldRelease();
  expect(budget.measurements().temporaryBytes).toBe(0);
  expect(() => createTemporaryBudget(0)).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
});

test('operation clocks fail closed on invalid readings and backwards time', () => {
  expect(() => createOperationContext({ scratchParent: root, clock: {} })).toThrow(expect.objectContaining({ code: 'CLOCK_INVALID' }));
  expect(() => createOperationContext({ scratchParent: root, clock: { now: () => NaN } })).toThrow(expect.objectContaining({ code: 'CLOCK_INVALID' }));
  let time = 10;
  const operation = createOperationContext({ scratchParent: root, clock: { now: () => time }, limits: { maxScratchBytes: 10 } });
  const release = operation.reserveTempBytes(8);
  expect(() => operation.reserveTempBytes(3)).toThrow(expect.objectContaining({ code: 'SCRATCH_LIMIT_EXCEEDED' }));
  release();
  time = 9;
  expect(() => operation.check()).toThrow(expect.objectContaining({ code: 'CLOCK_INVALID' }));
  time = Infinity;
  expect(() => operation.check()).toThrow(expect.objectContaining({ code: 'CLOCK_INVALID' }));
  operation.cleanup();
  expect(operation.measurements().temporaryBytes).toBe(0);
  expect(() => operation.check()).toThrow(expect.objectContaining({ code: 'OPERATION_CLOSED' }));
});

test('partial operation allocation cleans only the directory actually allocated', () => {
  const injected = Object.create(fs);
  injected.mkdirSync = (candidate, options) => {
    if (path.basename(candidate) === 'cache') throw new Error('allocation failed');
    return fs.mkdirSync(candidate, options);
  };
  expect(() => createOperationContext({ scratchParent: root, fs: injected })).toThrow('allocation failed');
  expect(fs.readdirSync(root)).toEqual([]);
  injected.rmSync = () => { throw false; };
  let failure;
  try { createOperationContext({ scratchParent: root, fs: injected }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors[1]).toBe(false);
});

test('lossless directory identities distinguish adjacent 64-bit inode values', () => {
  const injected = Object.create(fs);
  let changed = false;
  injected.lstatSync = (candidate, options) => {
    const stat = fs.lstatSync(candidate, options);
    if (path.dirname(candidate) !== root) return stat;
    expect(options).toEqual({ bigint: true });
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: changed ? 9007199254740993n : 9007199254740992n });
  };
  const operation = createOperationContext({ scratchParent: root, fs: injected });
  changed = true;
  expect(() => operation.cleanup()).toThrow(expect.objectContaining({ code: 'CLEANUP_IDENTITY_MISMATCH' }));
});

test('read/hash/copy reject leaf and intermediate symlinks before reading outside data', () => {
  const parameters = source();
  fs.mkdirSync(path.join(root, 'outside'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'outside', 'private'), 'DO NOT READ', { mode: 0o600 });
  fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'alias'));
  fs.symlinkSync(path.join(root, 'source'), path.join(root, 'linked'));
  for (const relativePath of ['linked', 'alias/private']) {
    for (const reader of [readBoundedFile, hashBoundedFile]) {
      expect(() => reader({ root, relativePath, maxBytes: 100 })).toThrow(expect.objectContaining({ code: 'SYMLINK_FORBIDDEN' }));
    }
    expect(() => copyBoundedFile({ ...parameters, sourcePath: relativePath })).toThrow(expect.objectContaining({ code: 'SYMLINK_FORBIDDEN' }));
  }
  expect(() => copyBoundedFile({ ...parameters, destinationPath: 'alias/private' })).toThrow(expect.objectContaining({ code: 'SYMLINK_FORBIDDEN' }));
  expect(fs.readFileSync(path.join(root, 'outside', 'private'), 'utf8')).toBe('DO NOT READ');
});

test('hardlinks and foreign targets are refused without truncation or deletion', () => {
  const parameters = source();
  fs.writeFileSync(path.join(root, 'output'), 'KEEP', { mode: 0o600 });
  expect(() => copyBoundedFile(parameters)).toThrow(expect.objectContaining({ code: 'EEXIST' }));
  expect(fs.readFileSync(path.join(root, 'output'), 'utf8')).toBe('KEEP');
  fs.linkSync(path.join(root, 'source'), path.join(root, 'hardlink'));
  expect(() => hashBoundedFile({ root, relativePath: 'source', maxBytes: 100 })).toThrow(expect.objectContaining({ code: 'HARDLINK_FORBIDDEN' }));
});

test('source replacement during open is detected by the actual fd identity', () => {
  source();
  const injected = Object.create(fs);
  injected.openSync = (candidate, ...args) => {
    if (candidate === path.join(root, 'source')) {
      fs.renameSync(candidate, path.join(root, 'old-source'));
      fs.writeFileSync(candidate, 'replacement', { mode: 0o600 });
    }
    return fs.openSync(candidate, ...args);
  };
  expect(() => readBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: injected }))
    .toThrow(expect.objectContaining({ code: 'FILE_CHANGED' }));
});

test('source growth and chunk interruption never leave a successful clipped output', () => {
  const parameters = source('abc');
  let checks = 0;
  expect(() => copyBoundedFile({ ...parameters, check: () => {
    if (++checks === 2) fs.appendFileSync(path.join(root, 'source'), 'MORE');
  } })).toThrow(expect.objectContaining({ code: 'FILE_CHANGED' }));
  expect(fs.existsSync(path.join(root, 'output'))).toBe(false);
  checks = 0;
  let caught = false;
  try { copyBoundedFile({ ...parameters, check: () => { if (++checks === 3) throw 0; } }); }
  catch (error) { caught = true; expect(error).toBe(0); }
  expect(caught).toBe(true);
  expect(fs.existsSync(path.join(root, 'output'))).toBe(false);
});

test('mtime is preserved and genuine short writes are completed rather than losing bytes', () => {
  const parameters = source('several bytes');
  const instant = new Date('2020-01-02T03:04:05.000Z');
  fs.utimesSync(path.join(root, 'source'), instant, instant);
  const injected = Object.create(fs);
  injected.writeSync = (fd, buffer, offset, length) => fs.writeSync(fd, buffer, offset, Math.min(length, 2));
  const copied = copyBoundedFile({ ...parameters, fs: injected });
  expect(copied.size).toBe(13);
  expect(fs.readFileSync(path.join(root, 'output'), 'utf8')).toBe('several bytes');
  expect(fs.statSync(path.join(root, 'output')).mtimeMs).toBe(instant.getTime());
});

test('read failure plus close failure preserves both errors including a falsey cause', () => {
  source();
  const injected = Object.create(fs);
  injected.readSync = () => { throw undefined; };
  injected.closeSync = fd => { fs.closeSync(fd); throw new Error('close failed'); };
  let failure;
  try { readBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: injected }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors[0]).toBeUndefined();
  expect(failure.errors[1].message).toBe('close failed');
  expect(Object.hasOwn(failure, 'cause')).toBe(true);
  expect(failure.cause).toBeUndefined();
  expect(failure.code).toBeUndefined();
});

test.each([
  ['ENOSPC', 'EACCES'],
  ['EIO', 'ENOSPC'],
  ['ABORT_ERR', 'ENOSPC']
])('copy cleanup preserves primary classification %s over secondary %s', (primaryCode, cleanupCode) => {
  const parameters = source('original source bytes');
  const primary = Object.assign(new Error('generated copy failure'), { code: primaryCode });
  const cleanup = Object.assign(new Error('generated unlink failure'), { code: cleanupCode });
  const injected = Object.create(fs);
  injected.writeSync = () => { throw primary; };
  injected.unlinkSync = () => { throw cleanup; };
  let failure;
  try { copyBoundedFile({ ...parameters, fs: injected }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.code).toBe(primaryCode);
  expect(failure.cause).toBe(primary);
  expect(failure.errors).toEqual([primary, cleanup]);
  expect(fs.readFileSync(path.join(root, 'source'), 'utf8')).toBe('original source bytes');
  expect(fs.existsSync(path.join(root, 'output'))).toBe(true);
});

test('nested source-close and copy-cleanup failures preserve primary classification and every cause', () => {
  const parameters = source('unchanged source');
  const primary = Object.assign(new Error('generated disk full'), { code: 'ENOSPC' });
  const sourceClose = Object.assign(new Error('generated source-close failure'), { code: 'EIO' });
  const cleanup = Object.assign(new Error('generated unlink failure'), { code: 'EACCES' });
  const injected = Object.create(fs);
  let sourceFd;
  injected.openSync = (candidate, ...args) => {
    const fd = fs.openSync(candidate, ...args);
    if (candidate === path.join(root, 'source')) sourceFd = fd;
    return fd;
  };
  injected.writeSync = () => { throw primary; };
  injected.closeSync = fd => {
    fs.closeSync(fd);
    if (fd === sourceFd) { sourceFd = undefined; throw sourceClose; }
  };
  injected.unlinkSync = () => { throw cleanup; };
  let failure;
  try { copyBoundedFile({ ...parameters, fs: injected }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.code).toBe('ENOSPC');
  expect(failure.errors).toEqual([failure.cause, cleanup]);
  expect(failure.cause).toBeInstanceOf(AggregateError);
  expect(failure.cause.code).toBe('ENOSPC');
  expect(failure.cause.cause).toBe(primary);
  expect(failure.cause.errors).toEqual([primary, sourceClose]);
  expect(fs.readFileSync(path.join(root, 'source'), 'utf8')).toBe('unchanged source');
});

test('unknown paths, byte limits and missing no-follow support fail closed', () => {
  source();
  expect(() => assertSafeContainedPath('relative', 'file')).toThrow(expect.objectContaining({ code: 'PATH_ESCAPE_FORBIDDEN' }));
  for (const relativePath of ['a/../source', 'a//source', './source', 'source/']) {
    expect(() => assertSafeContainedPath(root, relativePath)).toThrow(expect.objectContaining({ code: 'PATH_ESCAPE_FORBIDDEN' }));
  }
  expect(() => readBoundedFile({ root, relativePath: 'source', maxBytes: 0 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
  const injected = Object.create(fs);
  Object.defineProperty(injected, 'constants', { value: { ...fs.constants, O_NOFOLLOW: undefined } });
  expect(() => readBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: injected })).toThrow(expect.objectContaining({ code: 'PLATFORM_UNSUPPORTED' }));
});

test('root-owned sticky writable ancestor allows bounded reads and hashing without changing source bytes', () => {
  const content = 'synthetic sticky-root source bytes';
  source(content);
  const rootModeBefore = fs.statSync(root).mode & 0o7777;
  expect(rootModeBefore).toBe(0o700);
  const injected = Object.create(fs);
  let rootStatCalls = 0;
  let rootStatOptions;
  injected.lstatSync = (candidate, options) => {
    const stat = fs.lstatSync(candidate, options);
    if (candidate !== root) return stat;
    rootStatCalls++;
    rootStatOptions = options;
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      mode: (BigInt(stat.mode) & ~0o7777n) | 0o1777n,
      uid: 0n
    });
  };

  const bytes = readBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: injected });
  const hash = hashBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: injected });

  expect(rootStatCalls).toBeGreaterThan(0);
  expect(rootStatOptions).toEqual({ bigint: true });
  expect(bytes.toString('utf8')).toBe(content);
  expect(hash.size).toBe(Buffer.byteLength(content));
  expect(hash.sha256).toBe(crypto.createHash('sha256').update(content).digest('hex'));
  expect(fs.readFileSync(path.join(root, 'source'), 'utf8')).toBe(content);
  expect(fs.statSync(root).mode & 0o7777).toBe(rootModeBefore);
});

test('non-root-owned sticky writable ancestor remains unsafe without changing source bytes', () => {
  const content = 'synthetic non-root sticky source bytes';
  source(content);
  const rootModeBefore = fs.statSync(root).mode & 0o7777;
  expect(rootModeBefore).toBe(0o700);
  const injected = Object.create(fs);
  let rootStatCalls = 0;
  let rootStatOptions;
  injected.lstatSync = (candidate, options) => {
    const stat = fs.lstatSync(candidate, options);
    if (candidate !== root) return stat;
    rootStatCalls++;
    rootStatOptions = options;
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      mode: (BigInt(stat.mode) & ~0o7777n) | 0o1777n,
      uid: 1n
    });
  };

  expect(() => readBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: injected }))
    .toThrow(expect.objectContaining({ code: 'PATH_UNSAFE' }));
  expect(rootStatCalls).toBeGreaterThan(0);
  expect(rootStatOptions).toEqual({ bigint: true });
  expect(fs.readFileSync(path.join(root, 'source'), 'utf8')).toBe(content);
  expect(fs.statSync(root).mode & 0o7777).toBe(rootModeBefore);
});

test('protection resolves existing symlink ancestors without requiring missing source directories', () => {
  fs.mkdirSync(path.join(root, 'actual'), { mode: 0o700 });
  fs.symlinkSync(path.join(root, 'actual'), path.join(root, 'alias'));
  expect(canonicalProtectionPath(path.join(root, 'alias', 'missing', 'source'))).toBe(path.join(root, 'actual', 'missing', 'source'));
});

test('non-directory, writable and missing source parents cannot bypass file guards', () => {
  source();
  expect(() => readBoundedFile({ root, relativePath: 'source/child', maxBytes: 100 }))
    .toThrow(expect.objectContaining({ code: 'FILE_INVALID' }));
  expect(() => readBoundedFile({ root, relativePath: 'absent', maxBytes: 100 }))
    .toThrow(expect.objectContaining({ code: 'ENOENT' }));
  fs.mkdirSync(path.join(root, 'writable'), { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'writable', 'data'), 'x');
  fs.chmodSync(path.join(root, 'writable'), 0o770);
  expect(() => hashBoundedFile({ root, relativePath: 'writable/data', maxBytes: 100 }))
    .toThrow(expect.objectContaining({ code: 'PATH_UNSAFE' }));
  expect(() => assertSafeContainedPath('/', 'file')).toThrow(expect.objectContaining({ code: 'PATH_ESCAPE_FORBIDDEN' }));
});

test('invalid numeric identities and foreign file owners are rejected', () => {
  const injected = Object.create(fs);
  injected.lstatSync = (candidate, options) => {
    const stat = fs.lstatSync(candidate, options);
    if (candidate === root) return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: Number.MAX_SAFE_INTEGER + 1 });
    return stat;
  };
  expect(() => createOperationContext({ scratchParent: root, fs: injected }))
    .toThrow(expect.objectContaining({ code: 'IDENTITY_INVALID' }));
  source();
  const foreign = Object.create(fs);
  foreign.fstatSync = (fd, options) => {
    const stat = fs.fstatSync(fd, options);
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: BigInt(process.getuid()) + 1n });
  };
  expect(() => readBoundedFile({ root, relativePath: 'source', maxBytes: 100, fs: foreign }))
    .toThrow(expect.objectContaining({ code: 'FILE_OWNER_INVALID' }));
});

test('protection-path metadata errors do not fall back to an unrelated real root', () => {
  const injected = Object.create(fs);
  injected.realpathSync = () => { throw Object.assign(new Error('denied'), { code: 'EIO' }); };
  expect(() => canonicalProtectionPath(root, injected)).toThrow(expect.objectContaining({ code: 'EIO' }));
  injected.realpathSync = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  expect(() => canonicalProtectionPath(root, injected)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

test('allocation refuses to remove a directory replaced during initialization', () => {
  const injected = Object.create(fs);
  let replacement;
  injected.mkdirSync = (candidate, options) => {
    if (path.basename(candidate) === 'cache') {
      replacement = path.dirname(candidate);
      fs.renameSync(replacement, path.join(root, 'original'));
      fs.mkdirSync(replacement, { mode: 0o700 });
      fs.writeFileSync(path.join(replacement, 'foreign'), 'KEEP');
      throw new Error('initialization stopped');
    }
    return fs.mkdirSync(candidate, options);
  };
  expect(() => createOperationContext({ scratchParent: root, fs: injected })).toThrow(AggregateError);
  expect(fs.readFileSync(path.join(replacement, 'foreign'), 'utf8')).toBe('KEEP');
});

test('cleanup reports leaf inspection errors and remains retryable', () => {
  const injected = Object.create(fs);
  let denied = false, allocated;
  injected.lstatSync = (candidate, options) => {
    if (denied && candidate === allocated) throw Object.assign(new Error('leaf denied'), { code: 'EACCES' });
    return fs.lstatSync(candidate, options);
  };
  const operation = createOperationContext({ scratchParent: root, fs: injected });
  allocated = operation.dir;
  denied = true;
  expect(() => operation.cleanup()).toThrow(expect.objectContaining({ code: 'EACCES' }));
  denied = false;
  operation.cleanup();
});

test('copy rejects malformed checksums and preserves replacement files on failure', () => {
  const parameters = source();
  expect(() => copyBoundedFile({ ...parameters, expected: { sha256: '' } }))
    .toThrow(expect.objectContaining({ code: 'CHECKSUM_MISMATCH' }));
  let checks = 0;
  expect(() => copyBoundedFile({ ...parameters, check: () => {
    if (++checks === 3) {
      fs.unlinkSync(path.join(root, 'output'));
      fs.writeFileSync(path.join(root, 'output'), 'KEEP');
      throw new Error('copy stopped');
    }
  } })).toThrow(AggregateError);
  expect(fs.readFileSync(path.join(root, 'output'), 'utf8')).toBe('KEEP');
});

test.each(['EACCES', 'ENOENT'])('owned-copy unlink failures are handled explicitly: %s', code => {
  const parameters = source();
  const injected = Object.create(fs);
  injected.unlinkSync = candidate => {
    if (code === 'ENOENT') fs.unlinkSync(candidate);
    throw Object.assign(new Error('cleanup failed'), { code });
  };
  let failure;
  try { copyBoundedFile({ ...parameters, expected: { sha256: '0'.repeat(64) }, fs: injected }); }
  catch (error) { failure = error; }
  if (code === 'EACCES') {
    expect(failure).toBeInstanceOf(AggregateError);
    expect(failure.errors[1].code).toBe('EACCES');
  } else expect(failure.code).toBe('CHECKSUM_MISMATCH');
});

test('destination-close uncertainty preserves both the original and retry errors', () => {
  const parameters = source();
  const injected = Object.create(fs);
  let destination;
  injected.openSync = (candidate, ...args) => {
    const fd = fs.openSync(candidate, ...args);
    if (candidate === path.join(root, 'output')) destination = fd;
    return fd;
  };
  injected.closeSync = fd => {
    fs.closeSync(fd);
    if (fd === destination) throw new Error('destination close uncertain');
  };
  let failure;
  try { copyBoundedFile({ ...parameters, fs: injected }); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(AggregateError);
  expect(failure.errors[0].message).toBe('destination close uncertain');
  expect(failure.errors[1].code).toBe('EBADF');
  expect(fs.existsSync(path.join(root, 'output'))).toBe(false);
});
