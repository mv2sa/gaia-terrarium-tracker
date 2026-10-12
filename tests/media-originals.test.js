'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { once } = require('events');
const { execFileSync } = require('child_process');
const { createMediaOriginals } = require('../lib/media-originals');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-originals-'));
const filename = path.join(root, 'nested', 'original.jpg');
const bytes = Buffer.from([255, 216, 255, 0, 128, 13, 10, 255, 217]);
const args = () => ({ root, relativePath: 'nested/original.jpg' });
const opener = overrides => createMediaOriginals({ fs: { ...fs, ...overrides }, path });
async function consume(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}
function tracked(overrides = {}) {
  const descriptors = [];
  const io = {
    openSync: (...params) => {
      const fd = fs.openSync(...params);
      descriptors.push(fd);
      return fd;
    },
    ...overrides
  };
  return {
    media: opener(io),
    assertClosed() {
      expect(descriptors.length).toBeGreaterThan(0);
      for (const fd of descriptors) expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    }
  };
}

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, bytes);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('exports the frozen API and streams unchanged bytes from the verified fd and initial range', async () => {
  const createReadStream = jest.fn((...params) => fs.createReadStream(...params));
  const { media, assertClosed } = tracked({ createReadStream });
  expect(Object.keys(media)).toEqual(['open']);
  const original = media.open(args());
  const stat = fs.statSync(filename);
  expect(original.identity).toEqual({ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
  expect(Object.isFrozen(original.identity)).toBe(true);
  expect(createReadStream).toHaveBeenCalledWith(null, { fd: original.fd, autoClose: true, start: 0, end: bytes.length - 1 });
  expect(await consume(original.stream)).toEqual(bytes);
  expect(fs.readFileSync(filename)).toEqual(bytes);
  original.close(); original.close();
  assertClosed();
});

test.each([undefined, null, 2, '', '/etc/passwd', '../original.jpg', 'nested/../original.jpg', '.', './original.jpg',
  'nested//original.jpg', 'nested/', 'nested\\original.jpg', 'nested/ori\0ginal.jpg'])('rejects unsafe relative path %p before I/O', relativePath => {
  const openSync = jest.fn();
  expect(() => opener({ openSync }).open({ root, relativePath })).toThrow(expect.objectContaining({ code: 'MEDIA_INVALID_PATH' }));
  expect(openSync).not.toHaveBeenCalled();
});

test.each(['root', 'ancestor', 'parent', 'file'])('rejects a symlink at %s', position => {
  let target;
  if (position === 'root') target = root;
  if (position === 'ancestor') target = root;
  if (position === 'parent') target = path.dirname(filename);
  if (position === 'file') target = filename;
  const moved = `${target}-original`;
  fs.renameSync(target, moved);
  fs.symlinkSync(moved, target);
  try {
    const options = position === 'ancestor' ? { root: path.dirname(filename), relativePath: 'original.jpg' } : args();
    expect(() => opener().open(options)).toThrow();
  } finally {
    fs.unlinkSync(target);
    fs.renameSync(moved, target);
  }
});

test('NOFOLLOW rejects directory substitution between lstat and open', () => {
  const { media, assertClosed } = tracked({
    lstatSync(entry) {
      const stat = fs.lstatSync(entry);
      if (path.basename(entry) === 'nested') {
        fs.renameSync(path.dirname(filename), path.join(root, 'old'));
        fs.symlinkSync(path.join(root, 'old'), path.dirname(filename));
      }
      return stat;
    }
  });
  expect(() => media.open(args())).toThrow();
  assertClosed();
});

test.each(['parent', 'file'])('substituting the %s after descriptor verification cannot redirect bytes', async position => {
  const { media, assertClosed } = tracked({
    fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      const target = position === 'parent' ? path.dirname(filename) : filename;
      fs.renameSync(target, `${target}-old`);
      fs.writeFileSync(path.join(root, 'foreign.jpg'), 'foreign');
      fs.symlinkSync(position === 'parent' ? root : path.join(root, 'foreign.jpg'), target);
      return stat;
    }
  });
  const original = media.open(args());
  expect(await consume(original.stream)).toEqual(bytes);
  assertClosed();
});

test('parent substitution before the file open still uses the pinned directory', async () => {
  const media = opener({ openSync(entry, flags) {
    const fd = fs.openSync(entry, flags);
    if (path.basename(entry) === 'nested') {
      fs.renameSync(path.dirname(filename), path.join(root, 'old'));
      fs.writeFileSync(path.join(root, 'original.jpg'), 'foreign');
      fs.symlinkSync(root, path.dirname(filename));
    }
    return fd;
  } });
  expect(await consume(media.open(args()).stream)).toEqual(bytes);
});

test('filesystem root is a valid trusted root without source directory components', async () => {
  const original = opener().open({ root: '/', relativePath: filename.slice(1) });
  expect(await consume(original.stream)).toEqual(bytes);
});

test.each(['directory', 'fifo'])('rejects nonregular %s without blocking and closes descriptors', kind => {
  fs.unlinkSync(filename);
  if (kind === 'directory') fs.mkdirSync(filename);
  else execFileSync('mkfifo', [filename]);
  const { media, assertClosed } = tracked();
  expect(() => media.open(args())).toThrow(expect.objectContaining({ code: 'MEDIA_INVALID_PATH' }));
  assertClosed();
});

test.each(['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'null'])('expected identity mismatch for %s is typed and closes descriptors', async key => {
  const first = opener().open(args());
  const identity = first.identity;
  await consume(first.stream);
  const { media, assertClosed } = tracked();
  const expectedIdentity = key === 'null' ? null : { ...identity, [key]: identity[key] + 1 };
  expect(() => media.open({ ...args(), expectedIdentity })).toThrow(expect.objectContaining({ code: 'MEDIA_CHANGED' }));
  assertClosed();
});

test('matching identity succeeds while appended bytes stay outside the initial range', async () => {
  const stat = fs.statSync(filename);
  const original = opener().open({ ...args(), expectedIdentity: stat });
  fs.appendFileSync(filename, 'later');
  expect(await consume(original.stream)).toEqual(bytes);
});

test('empty original closes immediately and never reads subsequently appended bytes', async () => {
  fs.truncateSync(filename, 0);
  const createReadStream = jest.fn();
  const { media, assertClosed } = tracked({ createReadStream });
  const original = media.open(args());
  assertClosed();
  fs.appendFileSync(filename, bytes);
  expect(original.size).toBe(0);
  expect(await consume(original.stream)).toEqual(Buffer.alloc(0));
  expect(createReadStream).not.toHaveBeenCalled();
  original.close(); original.close();
});

test.each(['stat', 'stream', 'directory-close'])('cleans up all descriptors on %s setup failure', kind => {
  const failure = new Error('injected failure');
  const overrides = {};
  if (kind === 'stat') overrides.fstatSync = () => { throw failure; };
  if (kind === 'stream') overrides.createReadStream = () => { throw failure; };
  if (kind === 'directory-close') {
    let failed = false;
    overrides.closeSync = fd => {
      fs.closeSync(fd);
      if (!failed) { failed = true; throw failure; }
    };
  }
  const { media, assertClosed } = tracked(overrides);
  expect(() => media.open(args())).toThrow(failure);
  assertClosed();
});

test('missing file errors preserve errno and close parent descriptors', () => {
  fs.unlinkSync(filename);
  const { media, assertClosed } = tracked();
  expect(() => media.open(args())).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  assertClosed();
});

test('midstream truncation rejects short reads instead of successful partial originals', async () => {
  fs.writeFileSync(filename, Buffer.alloc(256 * 1024, 7));
  const { media, assertClosed } = tracked();
  const original = media.open(args());
  const iterator = original.stream[Symbol.asyncIterator]();
  expect((await iterator.next()).value.length).toBeGreaterThan(0);
  fs.truncateSync(filename, 0);
  await expect((async () => { while (!(await iterator.next()).done) { /* drain */ } })())
    .rejects.toMatchObject({ code: 'MEDIA_SHORT_READ' });
  assertClosed();
});

test.each(['before-read', 'midstream', 'stream-destroy'])('cancellation %s closes even without consumption', async mode => {
  let source;
  const { media, assertClosed } = tracked({ createReadStream: (...params) => {
    source = fs.createReadStream(...params);
    return source;
  } });
  const original = media.open(args());
  const closed = once(source, 'close');
  if (mode === 'midstream') await original.stream[Symbol.asyncIterator]().next();
  if (mode === 'stream-destroy') original.stream.destroy();
  else { original.close(); original.close(); }
  await closed;
  assertClosed();
});

test('source read error propagates and closes the verified descriptor', async () => {
  const failure = new Error('read failed');
  const { media, assertClosed } = tracked({ createReadStream: (file, options) => fs.createReadStream(file, {
    ...options, fs: { ...fs, read: (...params) => params.pop()(failure) }
  }) });
  const original = media.open(args());
  await expect(consume(original.stream)).rejects.toBe(failure);
  assertClosed();
});

test('lazy metadata-only close does not create a read stream and is idempotent', () => {
  const createReadStream = jest.fn();
  const { media, assertClosed } = tracked({ createReadStream });
  const original = media.open({ ...args(), lazy: true });
  expect(original.size).toBe(bytes.length);
  original.close(); original.close();
  expect(createReadStream).not.toHaveBeenCalled();
  expect(() => original.stream).toThrow(expect.objectContaining({ code: 'MEDIA_CLOSED' }));
  assertClosed();
});

test('lazy range reads the selected original fd bytes even after pathname substitution', async () => {
  const { media, assertClosed } = tracked();
  const original = media.open({ ...args(), lazy: true });
  fs.renameSync(filename, `${filename}-old`);
  fs.symlinkSync('/dev/zero', filename);
  const stream = original.streamRange({ start: 2, end: 5 });
  expect(original.stream).toBe(stream);
  expect(() => original.streamRange()).toThrow(expect.objectContaining({ code: 'MEDIA_STREAM_STARTED' }));
  expect(await consume(stream)).toEqual(bytes.subarray(2, 6));
  assertClosed();
});

test('lazy range defaults remain bounded by the initial size', async () => {
  const original = opener().open({ ...args(), lazy: true });
  fs.appendFileSync(filename, 'later');
  expect(await consume(original.streamRange({ start: 2 }))).toEqual(bytes.subarray(2));
});

test.each([{ start: NaN }, { end: 1.5 }, { start: -1 }, { end: bytes.length },
  { start: 3, end: 2 }, { start: 0, end: -1 }])('invalid lazy range %p closes descriptor', range => {
  const { media, assertClosed } = tracked();
  const original = media.open({ ...args(), lazy: true });
  expect(() => original.streamRange(range)).toThrow(expect.objectContaining({ code: 'MEDIA_INVALID_RANGE' }));
  assertClosed();
});

test.each([{ start: 1, end: 0 }, { start: 0, end: -2 }])('invalid empty-file range %p rejects', range => {
  fs.truncateSync(filename, 0);
  const original = opener().open({ ...args(), lazy: true });
  expect(() => original.streamRange(range)).toThrow(expect.objectContaining({ code: 'MEDIA_INVALID_RANGE' }));
});
