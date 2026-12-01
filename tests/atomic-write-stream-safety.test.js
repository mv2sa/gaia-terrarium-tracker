'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { writeFileAtomicFromStream, getAtomicStreamCleanup } = require('../lib/atomic-write-stream');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-stream-safety-')); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const payload = Buffer.from('independent verified payload');
const options = () => ({ expectedSize: payload.length, expectedSha256: crypto.createHash('sha256').update(payload).digest('hex') });
const file = () => path.join(root, 'target');

test.each([false, true])('synchronous commit fence rejects revoked lease after async validation, existing target=%s', async existing => {
  if (existing) fs.writeFileSync(file(), 'original target');
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const barrier = new Promise(resolve => { release = resolve; });
  let leaseOwned = true;
  const guard = jest.fn(() => {
    if (!leaseOwned) throw Object.assign(new Error('private lease details'), { code: 'RESTORE_BASELINE_LOCK_LOST' });
  });
  const operation = writeFileAtomicFromStream(fs, file(), Readable.from([payload]), {
    ...options(),
    async validateBeforeCommit() { enter(); await barrier; },
    assertBeforeCommit: guard
  });
  await entered;
  leaseOwned = false;
  release();
  const error = await operation.catch(value => value);
  expect(error.code).toBe('RESTORE_BASELINE_LOCK_LOST');
  expect(error.message).not.toContain('private');
  expect(guard).toHaveBeenCalledTimes(1);
  expect(getAtomicStreamCleanup(error)).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [], published: false });
  if (existing) expect(fs.readFileSync(file(), 'utf8')).toBe('original target');
  else expect(fs.existsSync(file())).toBe(false);
  expect(fs.readdirSync(root)).toEqual(existing ? ['target'] : []);
});

test('void synchronous commit fence runs after async validation immediately before rename', async () => {
  const events = [];
  const fsImpl = { ...fs, renameSync(...args) { events.push('rename'); return fs.renameSync(...args); } };
  await writeFileAtomicFromStream(fsImpl, file(), Readable.from([payload]), {
    ...options(),
    async validateBeforeCommit() { await Promise.resolve(); events.push('validate'); },
    assertBeforeCommit() { events.push('assert'); }
  });
  expect(events).toEqual(['validate', 'assert', 'rename']);
  expect(fs.readFileSync(file())).toEqual(payload);
});

test.each([
  ['wrong type', null],
  ['nonvoid result', () => true],
  ['rejected promise', () => Promise.reject(new Error('private async failure'))],
  ['thenable', () => ({ then(_resolve, reject) { reject(new Error('private thenable failure')); } })]
])('invalid synchronous commit fence %s fails closed', async (_name, assertBeforeCommit) => {
  fs.writeFileSync(file(), 'original target');
  const error = await writeFileAtomicFromStream(fs, file(), Readable.from([payload]), {
    ...options(), assertBeforeCommit
  }).catch(value => value);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(error.message).not.toContain('private');
  expect(getAtomicStreamCleanup(error)).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [], published: false });
  expect(fs.readFileSync(file(), 'utf8')).toBe('original target');
  expect(fs.readdirSync(root)).toEqual(['target']);
});

test.each([null, {}, { destroy() { throw new Error('private input error'); } }])('invalid input cannot grant cleanup authority: %#', async input => {
  const error = await writeFileAtomicFromStream(fs, file(), input, options()).catch(error => error);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED'); expect(error.message).not.toContain('private');
  expect(getAtomicStreamCleanup(error)).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [], published: false });
  expect(getAtomicStreamCleanup(() => {})).toBeUndefined();
});

test('object-mode chunks are refused before any target publication', async () => {
  const error = await writeFileAtomicFromStream(fs, file(), Readable.from([{}]), options()).catch(error => error);
  expect(error.code).toBe('RESTORE_ARCHIVE_INVALID');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ cleanupComplete: true, published: false });
  expect(fs.readdirSync(root)).toEqual([]);
});

test('root realpath disagreement and null metadata fail before opening an output', async () => {
  const fsImpl = { ...fs, realpathSync(value) { return value === '/' ? '/different-root' : fs.realpathSync(value); } };
  const rejected = await writeFileAtomicFromStream(fsImpl, file(), Readable.from([payload]), options()).catch(error => error);
  expect(rejected.code).toBe('RESTORE_DATASET_IO_FAILED');
  const invalid = await writeFileAtomicFromStream(fs, file(), Readable.from([payload]), null).catch(error => error);
  expect(invalid.code).toBe('RESTORE_ARCHIVE_INVALID'); expect(fs.readdirSync(root)).toEqual([]);
});

test.each(['initial-stat', 'final-stat', 'output-close', 'parent-close'])('descriptor fault %s preserves ownership and never publishes', async fault => {
  let temporary, stats = 0;
  const fsImpl = { ...fs,
    openSync(value, ...args) {
      const fd = fs.openSync(value, ...args); if (String(value).includes('.atomic-')) temporary = fd; return fd;
    },
    fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      if (fd === temporary) {
        stats += 1;
        if (fault === 'initial-stat' && stats === 1) stat.nlink = 2;
        if (fault === 'final-stat' && stats === 2) stat.size += 1;
      }
      return stat;
    },
    writeSync(...args) {
      if (fault === 'parent-close') throw Object.assign(new Error('private write failure'), { code: 'ENOSPC' });
      return fs.writeSync(...args);
    },
    closeSync(fd) {
      const stat = fs.fstatSync(fd); fs.closeSync(fd);
      if ((fault === 'output-close' && stat.isFile()) || (fault === 'parent-close' && stat.isDirectory())) {
        throw new Error('private close fault');
      }
    }
  };
  const error = await writeFileAtomicFromStream(fsImpl, file(), Readable.from([payload]), options()).catch(error => error);
  expect(error.code).toBe(fault === 'parent-close' ? 'RESTORE_DISK_FULL' : 'RESTORE_DATASET_IO_FAILED');
  expect(error.message).not.toContain('private'); expect(error.cause).toBeUndefined();
  const uncertain = fault.endsWith('close');
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: !uncertain, cleanupComplete: !uncertain, published: false });
  expect(fs.existsSync(file())).toBe(false);
});

test('rename refusal with no prior target is not mistaken for publication', async () => {
  const fsImpl = { ...fs, renameSync() { throw Object.assign(new Error('private rename failure'), { code: 'EACCES' }); } };
  const error = await writeFileAtomicFromStream(fsImpl, file(), Readable.from([payload]), options()).catch(error => error);
  expect(getAtomicStreamCleanup(error)).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [], published: false });
});

test('an externally introduced hardlink does not certify publication or authorize temporary removal', async () => {
  let renameAttempted = false;
  const fsImpl = { ...fs, renameSync(from, to) {
    renameAttempted = true;
    // Controlled external mutation after the last preflight check, while the
    // primitive's own rename is refused: both names still exist afterward.
    fs.linkSync(from, to);
    throw Object.assign(new Error('private rename refusal'), { code: 'EACCES' });
  } };
  const error = await writeFileAtomicFromStream(fsImpl, file(), Readable.from([payload]), options()).catch(error => error);
  expect(renameAttempted).toBe(true);
  expect(getAtomicStreamCleanup(error)).toMatchObject({ quiescent: true, cleanupComplete: false, published: false });
  expect(fs.readFileSync(file())).toEqual(payload);
  expect(fs.readdirSync(root).filter(name => name.startsWith('.atomic-'))).toHaveLength(1);
});

test.each([3, 5, 6])('polling catches a missed signal notification at the copy/commit boundary %s', async abortAt => {
  let reads = 0;
  const signal = { get aborted() { return ++reads >= abortAt; }, addEventListener() {}, removeEventListener() {} };
  const error = await writeFileAtomicFromStream(fs, file(), Readable.from([payload]), { ...options(), signal }).catch(error => error);
  expect(error.code).toBe('RESTORE_CANCELLED'); expect(fs.existsSync(file())).toBe(false);
  expect(getAtomicStreamCleanup(error)).toMatchObject({ cleanupComplete: true, published: false });
});

test('a failed source-close observer cannot certify quiescence even before output allocation', async () => {
  const readable = new Readable({ read() {} }), once = readable.once.bind(readable);
  let fault = true;
  readable.once = (event, ...args) => {
    if (fault && event === 'close') { fault = false; throw new Error('private observer failure'); }
    return once(event, ...args);
  };
  const error = await writeFileAtomicFromStream(fs, file(), readable, options()).catch(error => error);
  expect(error.code).toBe('RESTORE_DATASET_IO_FAILED'); expect(error.message).not.toContain('private');
  expect(readable.destroyed).toBe(true);
  expect(getAtomicStreamCleanup(error)).toEqual({ quiescent: false, cleanupComplete: false, retainedPaths: [], published: false });
  expect(fs.readdirSync(root)).toEqual([]);
});

test.each([false, true])('same-inode temporary modification across validation refuses publication; restore mtime=%s', async restoreMtime => {
  fs.writeFileSync(file(), 'original target');
  let modified = false;
  const error = await writeFileAtomicFromStream(fs, file(), Readable.from([payload]), { ...options(),
    async validateBeforeCommit() {
      const temporary = path.join(root, fs.readdirSync(root).find(name => name.startsWith('.atomic-')));
      const before = fs.statSync(temporary);
      // The attacker-controlled interval is the awaited validation boundary;
      // retain inode, size and private permissions while changing only content.
      await new Promise(resolve => setImmediate(resolve));
      fs.writeFileSync(temporary, Buffer.alloc(payload.length, 0x78));
      if (restoreMtime) fs.utimesSync(temporary, before.atime, before.mtime);
      expect(fs.statSync(temporary).ino).toBe(before.ino); modified = true;
      return true;
    }
  }).catch(error => error);
  expect(modified).toBe(true); expect(error.code).toBe('RESTORE_DATASET_IO_FAILED');
  expect(getAtomicStreamCleanup(error)).toEqual({ quiescent: true, cleanupComplete: true, retainedPaths: [], published: false });
  expect(fs.readFileSync(file(), 'utf8')).toBe('original target');
  expect(fs.readdirSync(root)).toEqual(['target']);
});
