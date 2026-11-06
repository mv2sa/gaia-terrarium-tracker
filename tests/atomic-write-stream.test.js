'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const {
  writeFileAtomicFromStream,
  getAtomicStreamCleanup
} = require('../lib/atomic-write-stream');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-stream-'));
  fs.chmodSync(root, 0o700);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const target = name => path.join(root, name);
const optionsFor = (bytes, extra = {}) => ({ expectedSize: bytes.length, expectedSha256: digest(bytes), ...extra });
const expectCode = (promise, code) => expect(promise).rejects.toHaveProperty('code', code);
const tempNames = directory => fs.readdirSync(directory).filter(name => name.startsWith('.atomic-') && name.endsWith('.tmp'));

test('streams known bytes with 64 KiB maximum writes, exact digest, mode and no aggregate allocation', async () => {
  const file = target('result.bin');
  const bytes = Buffer.alloc(1024 * 1024, 0x6d);
  const requests = [];
  const baseWrite = fs.writeSync.bind(fs);
  const fsImpl = { ...fs, writeSync(fd, buffer, offset, length, position) {
    requests.push(length);
    return baseWrite(fd, buffer, offset, Math.min(length, 8192), position);
  } };
  const allocations = jest.spyOn(Buffer, 'alloc');

  try {
    await expect(writeFileAtomicFromStream(fsImpl, file, Readable.from([bytes]), optionsFor(bytes))).resolves.toBeUndefined();
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(requests.length).toBeGreaterThan(1);
    expect(requests.every(length => length > 0 && length <= 65536)).toBe(true);
    expect(allocations.mock.calls.every(([size]) => size < bytes.length)).toBe(true);
    expect(getAtomicStreamCleanup(new Error('unowned'))).toBeUndefined();
  } finally {
    allocations.mockRestore();
  }
});

test('empty payload commits with the empty SHA-256 and a lower private mode', async () => {
  const file = target('empty');
  await writeFileAtomicFromStream(fs, file, Readable.from([]), {
    expectedSize: 0,
    expectedSha256: digest(Buffer.alloc(0)),
    mode: 0o400
  });
  expect(fs.readFileSync(file)).toEqual(Buffer.alloc(0));
  expect(fs.statSync(file).mode & 0o777).toBe(0o400);
});

test('pre-closed and Uint8Array sources are consumed without an entry-sized intermediate buffer', async () => {
  const file = target('pre-closed');
  const ended = Readable.from([]);
  for await (const chunk of ended) expect(chunk).toBeDefined();
  expect(ended.closed).toBe(true);
  await writeFileAtomicFromStream(fs, file, ended, {
    expectedSize: 0,
    expectedSha256: digest(Buffer.alloc(0)),
    signal: null
  });
  expect(fs.statSync(file).size).toBe(0);

  const typed = new Uint8Array([0, 255, 17, 42]);
  const typedFile = target('typed-array');
  await writeFileAtomicFromStream(fs, typedFile, Readable.from([typed]), optionsFor(Buffer.from(typed)));
  expect(fs.readFileSync(typedFile)).toEqual(Buffer.from(typed));
});

test.each([
  ['relative target', () => 'relative/file', { expectedSize: 0, expectedSha256: digest(Buffer.alloc(0)) }, 'RESTORE_DATASET_IO_FAILED'],
  ['traversal target', () => `${root}/sub/../target`, { expectedSize: 0, expectedSha256: digest(Buffer.alloc(0)) }, 'RESTORE_DATASET_IO_FAILED'],
  ['bad size', () => target('bad-size'), { expectedSize: -1, expectedSha256: digest(Buffer.alloc(0)) }, 'RESTORE_ARCHIVE_INVALID'],
  ['unsafe hash', () => target('bad-hash'), { expectedSize: 0, expectedSha256: 'A'.repeat(64) }, 'RESTORE_ARCHIVE_INVALID'],
  ['widened mode', () => target('wide-mode'), { expectedSize: 0, expectedSha256: digest(Buffer.alloc(0)), mode: 0o644 }, 'RESTORE_ARCHIVE_INVALID'],
  ['per-entry ceiling', () => target('too-large'), { expectedSize: 50 * 1024 * 1024 + 1, expectedSha256: 'a'.repeat(64) }, 'RESTORE_ARCHIVE_INVALID']
])('invalid metadata %s settles the provided input before rejecting', async (_label, targetPath, options, code) => {
  const input = Readable.from([Buffer.from('input')]);
  const error = await writeFileAtomicFromStream(fs, targetPath(), input, options).catch(caught => caught);
  expect(error.code).toBe(code);
  expect(error.message).not.toContain('input');
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(input.closed).toBe(true);
});

test('cumulative actual payload size cannot exceed the 50 MiB hard ceiling', async () => {
  const file = target('over-ceiling');
  const chunk = Buffer.alloc(65536, 0x39);
  const hash = crypto.createHash('sha256');
  for (let index = 0; index < 800; index++) hash.update(chunk);
  const input = Readable.from((async function* generate() {
    for (let index = 0; index < 800; index++) yield chunk;
    yield Buffer.from([0x39]);
  })());
  const error = await writeFileAtomicFromStream(fs, file, input, {
    expectedSize: 50 * 1024 * 1024,
    expectedSha256: hash.digest('hex')
  }).catch(caught => caught);
  expect(error.code).toBe('RESTORE_ARCHIVE_INVALID');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toEqual([]);
});

test('abort during a multi-chunk write stops before the next write syscall', async () => {
  const controller = new AbortController();
  const bytes = Buffer.alloc(2 * 65536, 0x4a);
  const baseWrite = fs.writeSync.bind(fs);
  let writeCalls = 0;
  const fsImpl = { ...fs, writeSync(fd, ...args) {
    writeCalls++;
    const written = baseWrite(fd, ...args);
    if (writeCalls === 1) controller.abort('private mid-copy reason');
    return written;
  } };
  const file = target('mid-copy-abort');
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([bytes]), {
    ...optionsFor(bytes), signal: controller.signal
  }).catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain('private mid-copy reason');
  expect(writeCalls).toBe(1);
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(fs.existsSync(file)).toBe(false);
});

test('invalid mode is rejected while a signal aborts an already-open input without leaking its reason', async () => {
  const modeInput = Readable.from([Buffer.from('mode')]);
  await expectCode(writeFileAtomicFromStream(fs, target('mode'), modeInput, {
    ...optionsFor(Buffer.from('mode')), mode: 0o610
  }), 'RESTORE_ARCHIVE_INVALID');
  expect(modeInput.closed).toBe(true);

  const callbackInput = Readable.from([Buffer.from('callback')]);
  await expectCode(writeFileAtomicFromStream(fs, target('bad-callback'), callbackInput, {
    ...optionsFor(Buffer.from('callback')), validateBeforeCommit: 1
  }), 'RESTORE_DATASET_IO_FAILED');
  expect(callbackInput.closed).toBe(true);

  const controller = new AbortController();
  const privateReason = 'synthetic secret cancellation reason';
  const held = new Readable({ read() {} });
  const operation = writeFileAtomicFromStream(fs, target('aborted'), held, {
    expectedSize: 1,
    expectedSha256: digest(Buffer.from('x')),
    signal: controller.signal
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(privateReason);
  const error = await operation.catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain(privateReason);
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(held.closed).toBe(true);
  expect(fs.existsSync(target('aborted'))).toBe(false);
});

test('omitted options, malformed signal, and symlinked parent errors settle input safely', async () => {
  const noOptions = Readable.from([Buffer.from('x')]);
  await expectCode(writeFileAtomicFromStream(fs, target('no-options'), noOptions), 'RESTORE_ARCHIVE_INVALID');
  expect(noOptions.closed).toBe(true);

  const badSignal = Readable.from([Buffer.from('x')]);
  await expectCode(writeFileAtomicFromStream(fs, target('bad-signal-shape'), badSignal, {
    ...optionsFor(Buffer.from('x')), signal: { aborted: false }
  }), 'RESTORE_DATASET_IO_FAILED');
  expect(badSignal.closed).toBe(true);

  const symlinkParent = path.join(root, 'symlink-parent');
  fs.symlinkSync(root, symlinkParent);
  const linkedInput = Readable.from([Buffer.from('x')]);
  await expectCode(writeFileAtomicFromStream(fs, path.join(symlinkParent, 'linked'), linkedInput,
    optionsFor(Buffer.from('x'))), 'RESTORE_DATASET_IO_FAILED');
  expect(linkedInput.closed).toBe(true);
  expect(fs.existsSync(path.join(root, 'linked'))).toBe(false);
});

test('parent realpath and captured descriptor identity failures refuse to create a temporary', async () => {
  const directory = target('parent-check');
  fs.mkdirSync(directory, { mode: 0o700 });
  const bytes = Buffer.from('payload');
  const mismatchFs = { ...fs, realpathSync(file) {
    if (file === directory) return `${directory}.other`;
    return fs.realpathSync(file);
  } };
  const mismatchInput = Readable.from([bytes]);
  await expectCode(writeFileAtomicFromStream(mismatchFs, path.join(directory, 'mismatch'), mismatchInput, optionsFor(bytes)),
    'RESTORE_DATASET_IO_FAILED');
  expect(mismatchInput.closed).toBe(true);

  const changedFdFs = { ...fs, fstatSync(fd) {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) stat.ino += 1;
    return stat;
  } };
  const changedFdInput = Readable.from([bytes]);
  await expectCode(writeFileAtomicFromStream(changedFdFs, path.join(directory, 'fd-mismatch'), changedFdInput, optionsFor(bytes)),
    'RESTORE_DATASET_IO_FAILED');
  expect(changedFdInput.closed).toBe(true);
  expect(fs.readdirSync(directory)).toEqual([]);
});

test('already-aborted and malformed signals cancel source streams with a fixed message', async () => {
  const controller = new AbortController();
  controller.abort('private pre-abort reason');
  const preAborted = Readable.from([Buffer.from('x')]);
  const stopped = await writeFileAtomicFromStream(fs, target('pre-aborted'), preAborted, {
    ...optionsFor(Buffer.from('x')), signal: controller.signal
  }).catch(caught => caught);
  expect(stopped.code).toBe('RESTORE_CANCELLED');
  expect(stopped.message).not.toContain('private pre-abort reason');
  expect(preAborted.closed).toBe(true);

  const malformedSignalInput = Readable.from([Buffer.from('x')]);
  const malformed = await writeFileAtomicFromStream(fs, target('bad-signal'), malformedSignalInput, {
    ...optionsFor(Buffer.from('x')), signal: { aborted: false }
  }).catch(caught => caught);
  expect(malformed.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(malformedSignalInput.closed).toBe(true);
  expect(getAtomicStreamCleanup(null)).toBeUndefined();
});

test('invalid fs adapters and missing no-follow flags settle the source before refusing work', async () => {
  const bytes = Buffer.from('payload');
  const missingMethodsInput = Readable.from([bytes]);
  const missingMethods = await writeFileAtomicFromStream({}, target('missing-fs'), missingMethodsInput, optionsFor(bytes))
    .catch(caught => caught);
  expect(missingMethods.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(missingMethodsInput.closed).toBe(true);

  const noFollowInput = Readable.from([bytes]);
  const fsImpl = { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0 } };
  const noFollow = await writeFileAtomicFromStream(fsImpl, target('no-follow'), noFollowInput, optionsFor(bytes))
    .catch(caught => caught);
  expect(noFollow.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(noFollowInput.closed).toBe(true);
  expect(tempNames(root)).toEqual([]);
});

test.each([
  ['actual overrun', Buffer.from('long'), 2, digest(Buffer.from('lo'))],
  ['actual underrun', Buffer.from('lo'), 4, digest(Buffer.from('long'))],
  ['hash mismatch', Buffer.from('lo'), 2, '0'.repeat(64)]
])('%s leaves the old target untouched and removes its owned temporary file', async (_label, bytes, expectedSize, expectedSha256) => {
  const file = target('existing');
  fs.writeFileSync(file, 'original target');
  const input = Readable.from([bytes]);
  const error = await writeFileAtomicFromStream(fs, file, input, { expectedSize, expectedSha256 }).catch(caught => caught);
  expect(error.code).toBe('RESTORE_ARCHIVE_INVALID');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, retainedPaths: [], published: false });
  expect(fs.readFileSync(file, 'utf8')).toBe('original target');
  expect(tempNames(root)).toEqual([]);
  expect(input.closed).toBe(true);
});

test('input errors preserve allowlisted primary classification and sanitize SDK metadata', async () => {
  const privateText = 'private source cause text';
  const sourceError = Object.assign(new Error(privateText), {
    code: 'ENOSPC', cause: new Error('nested private cause'), errors: ['private nested error'],
    cleanup: { quiescent: false, cleanupComplete: true, retainedPaths: ['/forged'] }
  });
  const input = new Readable({ read() { this.destroy(sourceError); } });
  const error = await writeFileAtomicFromStream(fs, target('failed-source'), input, {
    expectedSize: 2, expectedSha256: digest(Buffer.from('ok'))
  }).catch(caught => caught);
  expect(error).not.toBe(sourceError);
  expect(error.code).toBe('RESTORE_DISK_FULL');
  expect(error.message).not.toContain(privateText);
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
});

test('EOF close failure refuses publication and projects a fresh safe error', async () => {
  class CloseFailureReadable extends Readable {
    _read() { this.push(Buffer.from('payload')); this.push(null); }
    _destroy(error, callback) {
      const closeError = Object.assign(new Error('private EOF close detail'), {
        code: 'RESTORE_DATASET_UNSETTLED', cause: new Error('private nested cause')
      });
      callback(error || closeError);
    }
  }
  const error = await writeFileAtomicFromStream(fs, target('close-failure'), new CloseFailureReadable(),
    optionsFor(Buffer.from('payload'))).catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_UNSETTLED');
  expect(error.message).not.toContain('private EOF close detail');
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(fs.existsSync(target('close-failure'))).toBe(false);
  expect(tempNames(root)).toEqual([]);
});

test('validateBeforeCommit false and rejected checks prevent rename and preserve existing content', async () => {
  const file = target('cas');
  fs.writeFileSync(file, 'original');
  const rejected = await writeFileAtomicFromStream(fs, file, Readable.from([Buffer.from('replacement')]), {
    ...optionsFor(Buffer.from('replacement')),
    validateBeforeCommit: async () => false
  }).catch(caught => caught);
  expect(rejected.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(rejected)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(fs.readFileSync(file, 'utf8')).toBe('original');

  const validationError = Object.assign(new Error('private CAS denial'), { code: 'RESTORE_DATASET_IO_FAILED', cause: new Error('private cause') });
  const thrown = await writeFileAtomicFromStream(fs, file, Readable.from([Buffer.from('replacement')]), {
    ...optionsFor(Buffer.from('replacement')),
    validateBeforeCommit: async () => { throw validationError; }
  }).catch(caught => caught);
  expect(thrown).not.toBe(validationError);
  expect(thrown.message).not.toContain('private CAS denial');
  expect(thrown.cause).toBeUndefined();
  expect(getAtomicStreamCleanup(thrown)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(fs.readFileSync(file, 'utf8')).toBe('original');

  const positiveFile = target('cas-positive-control');
  const positiveBytes = Buffer.from('validated replacement');
  await writeFileAtomicFromStream(fs, positiveFile, Readable.from([positiveBytes]), {
    ...optionsFor(positiveBytes), validateBeforeCommit: async () => true
  });
  expect(fs.readFileSync(positiveFile)).toEqual(positiveBytes);
});

test('ENOSPC remains primary when the temporary descriptor close is uncertain', async () => {
  const file = target('disk-full');
  const fsImpl = { ...fs,
    writeSync() { throw Object.assign(new Error('private ENOSPC detail'), { code: 'ENOSPC' }); },
    closeSync(fd) {
      const stat = fs.fstatSync(fd);
      fs.closeSync(fd);
      if (stat.isFile()) throw new Error('private close uncertainty');
    }
  };
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([Buffer.from('bytes')]),
    optionsFor(Buffer.from('bytes'))).catch(caught => caught);
  expect(error.code).toBe('RESTORE_DISK_FULL');
  expect(error.message).toBe('Restore dataset storage disk is full.');
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({
    quiescent: false, cleanupComplete: false, published: false, retainedPaths: [expect.any(String)]
  });
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toHaveLength(1);
});

test('short writes are retried; zero and impossible progress are refused without publishing', async () => {
  const bytes = Buffer.from('short writes are complete writes');
  const file = target('short-write');
  const baseWrite = fs.writeSync.bind(fs);
  const partialFs = { ...fs, writeSync(fd, buffer, offset, length, position) {
    return baseWrite(fd, buffer, offset, Math.min(3, length), position);
  } };
  await writeFileAtomicFromStream(partialFs, file, Readable.from([bytes]), optionsFor(bytes));
  expect(fs.readFileSync(file)).toEqual(bytes);

  for (const result of [0, 100]) {
    const failedFs = { ...fs, writeSync(_fd, _buffer, _offset, length) { return result === 0 ? 0 : length + 1; } };
    const badTarget = target(`bad-progress-${result}`);
    const error = await writeFileAtomicFromStream(failedFs, badTarget, Readable.from([bytes]), optionsFor(bytes))
      .catch(caught => caught);
    expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
    expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
    expect(fs.existsSync(badTarget)).toBe(false);
  }
});

test('a temporary descriptor stat failure retains the created file without exposing raw filesystem details', async () => {
  let tempDescriptor;
  const rawStatError = Object.assign(new Error('private descriptor stat error'), { code: 'EIO', cause: new Error('private cause') });
  const fsImpl = { ...fs,
    openSync(file, ...args) {
      const fd = fs.openSync(file, ...args);
      if (String(file).includes('.atomic-')) tempDescriptor = fd;
      return fd;
    },
    fstatSync(fd) {
      if (fd === tempDescriptor) throw rawStatError;
      return fs.fstatSync(fd);
    }
  };
  const file = target('stat-failure');
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([Buffer.from('x')]),
    optionsFor(Buffer.from('x'))).catch(caught => caught);
  expect(error).not.toBe(rawStatError);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(error.message).not.toContain('private descriptor stat error');
  expect(error.cause).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({
    quiescent: true, cleanupComplete: false, published: false, retainedPaths: [expect.any(String)]
  });
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toHaveLength(1);
});

test('a foreign temporary-path replacement is retained and its target is not followed or changed', async () => {
  const foreign = target('foreign');
  fs.writeFileSync(foreign, 'foreign payload');
  const originalMode = fs.statSync(foreign).mode & 0o777;
  let tempPath;
  const baseWrite = fs.writeSync.bind(fs);
  const fsImpl = { ...fs, writeSync(fd, buffer, offset, length, position) {
    const descriptors = fs.readdirSync('/proc/self/fd');
    const candidate = descriptors.map(fd => {
      try { return fs.readlinkSync(`/proc/self/fd/${fd}`); } catch (_) { return ''; }
    }).find(name => name.includes('.atomic-'));
    tempPath = candidate;
    fs.unlinkSync(tempPath);
    fs.symlinkSync(foreign, tempPath);
    return baseWrite(fd, buffer, offset, length, position);
  } };
  const file = target('foreign-replacement');
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([Buffer.from('payload')]),
    optionsFor(Buffer.from('payload'))).catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(error)).toMatchObject({
    quiescent: true, cleanupComplete: false, published: false, retainedPaths: [tempPath]
  });
  expect(fs.lstatSync(tempPath).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(foreign, 'utf8')).toBe('foreign payload');
  expect(fs.statSync(foreign).mode & 0o777).toBe(originalMode);
  expect(fs.existsSync(file)).toBe(false);
});

test('an externally removed owned temporary is not mistaken for a foreign replacement', async () => {
  let removed = false;
  const fsImpl = { ...fs, writeSync(fd, buffer, offset, length, position) {
    const written = fs.writeSync(fd, buffer, offset, length, position);
    if (!removed) {
      removed = true;
      const tempPath = fs.readlinkSync(`/proc/self/fd/${fd}`);
      fs.unlinkSync(tempPath);
      throw Object.assign(new Error('private post-unlink write result'), { code: 'EIO' });
    }
    return written;
  } };
  const error = await writeFileAtomicFromStream(fsImpl, target('removed-temp'),
    Readable.from([Buffer.from('payload')]), optionsFor(Buffer.from('payload'))).catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(error)).toMatchObject({
    quiescent: true, cleanupComplete: true, retainedPaths: [], published: false
  });
  expect(tempNames(root)).toEqual([]);
});

test('parent and owned-temporary descriptor stat faults never publish or delete an unproven file', async () => {
  const parent = target('stat-parent');
  fs.mkdirSync(parent, { mode: 0o700 });
  const bytes = Buffer.from('payload');
  const parentStatFs = { ...fs, fstatSync(fd) {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) throw Object.assign(new Error('private parent stat'), { code: 'EIO' });
    return stat;
  } };
  const parentInput = Readable.from([bytes]);
  const parentError = await writeFileAtomicFromStream(parentStatFs, path.join(parent, 'parent-stat'), parentInput,
    optionsFor(bytes)).catch(caught => caught);
  expect(parentError.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(parentError)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(parentInput.closed).toBe(true);

  let tempDescriptor;
  const tempStatFs = { ...fs,
    openSync(file, ...args) {
      const fd = fs.openSync(file, ...args);
      if (String(file).includes('.atomic-')) tempDescriptor = fd;
      return fd;
    },
    fstatSync(fd) {
      if (fd === tempDescriptor) throw Object.assign(new Error('private temporary stat'), { code: 'EIO' });
      return fs.fstatSync(fd);
    }
  };
  const tempError = await writeFileAtomicFromStream(tempStatFs, path.join(parent, 'temp-stat'), Readable.from([bytes]),
    optionsFor(bytes)).catch(caught => caught);
  expect(tempError.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(tempError.message).not.toContain('private temporary stat');
  expect(getAtomicStreamCleanup(tempError)).toMatchObject({
    quiescent: true, cleanupComplete: false, published: false, retainedPaths: [expect.any(String)]
  });
  expect(fs.existsSync(path.join(parent, 'temp-stat'))).toBe(false);
});

test('parent symlink substitution is detected without chmod or deletion in the foreign directory', async () => {
  const directory = target('parent');
  const foreign = target('foreign-parent');
  fs.mkdirSync(directory, { mode: 0o755 });
  fs.mkdirSync(foreign, { mode: 0o755 });
  fs.writeFileSync(path.join(foreign, 'keep'), 'foreign bytes');
  const foreignMode = fs.statSync(foreign).mode & 0o777;
  let swapped = false;
  const baseWrite = fs.writeSync.bind(fs);
  const fsImpl = { ...fs, writeSync(fd, buffer, offset, length, position) {
    if (!swapped) {
      swapped = true;
      fs.renameSync(directory, `${directory}.owned`);
      fs.symlinkSync(foreign, directory);
    }
    return baseWrite(fd, buffer, offset, length, position);
  } };
  const file = path.join(directory, 'result.bin');
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([Buffer.from('payload')]),
    optionsFor(Buffer.from('payload'))).catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: false, published: false });
  expect(fs.lstatSync(directory).isSymbolicLink()).toBe(true);
  expect(fs.statSync(foreign).mode & 0o777).toBe(foreignMode);
  expect(fs.readFileSync(path.join(foreign, 'keep'), 'utf8')).toBe('foreign bytes');
  expect(fs.existsSync(file)).toBe(false);
});

test.each(['directory fsync', 'directory close', 'rename-after-commit'])('%s fault after publication reports published state without unlinking target', async fault => {
  const file = target(`published-${fault.replaceAll(' ', '-')}`);
  const bytes = Buffer.from(`published bytes after ${fault}`);
  let directorySyncs = 0;
  let publishedRename = false;
  const fsImpl = { ...fs,
    fsyncSync(fd) {
      const stat = fs.fstatSync(fd);
      if (stat.isDirectory() && fault === 'directory fsync') {
        directorySyncs++;
        throw Object.assign(new Error('private directory fsync detail'), { code: 'EIO' });
      }
      return fs.fsyncSync(fd);
    },
    closeSync(fd) {
      const stat = fs.fstatSync(fd);
      fs.closeSync(fd);
      if (stat.isDirectory() && fault === 'directory close') {
        throw new Error('private directory close detail');
      }
    },
    renameSync(from, to) {
      fs.renameSync(from, to);
      if (fault === 'rename-after-commit' && !publishedRename) {
        publishedRename = true;
        throw Object.assign(new Error('private rename result detail'), { code: 'EIO' });
      }
    }
  };
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([bytes]), optionsFor(bytes))
    .catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(error.message).not.toContain('private');
  expect(error.cause).toBeUndefined();
  expect(error.errors).toBeUndefined();
  expect(getAtomicStreamCleanup(error)).toMatchObject({ published: true, cleanupComplete: false });
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(tempNames(root)).toEqual([]);
  if (fault === 'directory fsync') expect(directorySyncs).toBe(1);
  if (fault === 'rename-after-commit') expect(publishedRename).toBe(true);
});

test('pre-commit rename failure preserves the prior target and removes only the owned temporary', async () => {
  const file = target('rename-failure');
  fs.writeFileSync(file, 'original');
  const bytes = Buffer.from('new content');
  const fsImpl = { ...fs, renameSync() { throw Object.assign(new Error('private rename failure'), { code: 'EIO' }); } };
  const error = await writeFileAtomicFromStream(fsImpl, file, Readable.from([bytes]), optionsFor(bytes))
    .catch(caught => caught);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false, retainedPaths: [] });
  expect(fs.readFileSync(file, 'utf8')).toBe('original');
  expect(tempNames(root)).toEqual([]);
});

test('a late abort during validateBeforeCommit rejects promptly and cannot commit after validation resolves', async () => {
  const file = target('late-abort');
  const bytes = Buffer.from('checked bytes');
  const controller = new AbortController();
  let releaseValidation;
  let entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const validation = new Promise(resolve => { releaseValidation = resolve; });
  const operation = writeFileAtomicFromStream(fs, file, Readable.from([bytes]), {
    ...optionsFor(bytes),
    signal: controller.signal,
    validateBeforeCommit() { entered(); return validation; }
  });
  await reached;
  controller.abort('private late abort');
  const error = await operation.catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain('private late abort');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  releaseValidation(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toEqual([]);
});

test('uncooperative input remains fenced after bounded cancellation and cannot write after rejection', async () => {
  const file = target('uncooperative');
  const controller = new AbortController();
  const privateReason = 'private stream cancellation reason';
  let releaseDestroy;
  class HeldDestroyReadable extends Readable {
    _read() {}
    _destroy(error, callback) { releaseDestroy = () => callback(error); }
  }
  const input = new HeldDestroyReadable();
  let writes = 0;
  const fsImpl = { ...fs, writeSync(...args) { writes++; return fs.writeSync(...args); } };
  const operation = writeFileAtomicFromStream(fsImpl, file, input, {
    expectedSize: 1,
    expectedSha256: digest(Buffer.from('x')),
    signal: controller.signal
  });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(privateReason);
  const error = await operation.catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain(privateReason);
  expect(getAtomicStreamCleanup(error)).toMatchObject({
    quiescent: false, cleanupComplete: false, published: false, retainedPaths: [expect.any(String)]
  });
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toHaveLength(1);
  const writesAtReject = writes;

  releaseDestroy();
  await new Promise(resolve => setImmediate(resolve));
  expect(writes).toBe(writesAtReject);
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toHaveLength(1);
});

test('allowlisted error cleanup is module-owned and is not inferred from a forged cleanup property', async () => {
  const source = Object.assign(new Error('private source failure'), {
    code: 'RESTORE_DATASET_CLEANUP_FAILED',
    cleanup: { quiescent: true, cleanupComplete: true, retainedPaths: [] }
  });
  const input = new Readable({ read() { this.destroy(source); } });
  const error = await writeFileAtomicFromStream(fs, target('forged-cleanup'), input, {
    expectedSize: 1, expectedSha256: digest(Buffer.from('x'))
  }).catch(caught => caught);
  expect(error).not.toBe(source);
  expect(error.code).toBe('RESTORE_DATASET_CLEANUP_FAILED');
  expect(error.message).not.toContain('private source failure');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  expect(getAtomicStreamCleanup({ cleanup: source.cleanup })).toBeUndefined();
});

test('signal racing an awaited validation fences late validation completion and commit', async () => {
  const file = target('validate-race');
  const controller = new AbortController();
  let releaseValidation;
  let enteredValidation;
  const entered = new Promise(resolve => { enteredValidation = resolve; });
  const validation = new Promise(resolve => { releaseValidation = resolve; });
  const operation = writeFileAtomicFromStream(fs, file, Readable.from([Buffer.from('payload')]), {
    ...optionsFor(Buffer.from('payload')),
    signal: controller.signal,
    validateBeforeCommit: () => { enteredValidation(); return validation; }
  });
  await entered;
  controller.abort('private late validation reason');
  const error = await operation.catch(caught => caught);
  expect(error.code).toBe('RESTORE_CANCELLED');
  expect(error.message).not.toContain('private late validation reason');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: true, published: false });
  releaseValidation(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(fs.existsSync(file)).toBe(false);
  expect(tempNames(root)).toEqual([]);
});
