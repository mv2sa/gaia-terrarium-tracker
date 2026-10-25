'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { createMediaThumbnails } = require('../lib/services/media-thumbnails');
const { resolveMediaPython } = require('../lib/media-python-executable');

const profile = 'camera-upload-jpeg-thumb-v1-pillow1230';
// Minimal SOF-bearing JPEG envelope: decoder behavior is tested with real JPEGs
// in media-thumbnail-worker.test.js; these tests inject the process boundary.
const output = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 40, 0, 80, 1, 255, 217]);
const tick = () => new Promise(resolve => setImmediate(resolve));

function processFactory(behavior = child => child.finish()) {
  const children = [];
  const spawn = jest.fn(() => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.input = [];
    child.stdin.on('data', chunk => child.input.push(chunk));
    child.kill = jest.fn(() => { setImmediate(() => child.emit('close', null)); });
    child.finish = (bytes = output, code = 0, stderr = '') => {
      child.stdout.write(bytes);
      if (stderr) child.stderr.write(stderr);
      child.emit('close', code);
    };
    child.stdin.on('finish', () => setImmediate(() => behavior(child)));
    children.push(child);
    return child;
  });
  return { spawn, children };
}

describe('bounded private media thumbnails', () => {
  let root;
  let cacheRoot;
  let process;
  let service;
  let clock;
  function setup(options = {}) {
    service = createMediaThumbnails({ fs, path, cacheRoot, spawn: process.spawn, now: () => clock, ...options });
    return service;
  }
  function source(bytes = Buffer.from('verified-source'), extra = {}) {
    return { size: bytes.length, identity: { ino: 1 }, stream: Readable.from([bytes]),
      close: jest.fn(), verify: jest.fn(() => true), ...extra };
  }
  function request(extra = {}) {
    return service.getThumbnail({ scopeKey: 'real:arbitrary-enclosure', sourceKind: 'camera',
      variant: 'overview', source: source(), ...extra });
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'thumbnail-test-'));
    cacheRoot = path.join(root, 'cache');
    clock = Date.now() + 1000;
    process = processFactory();
    setup();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('hashes exactly the pipe bytes; creates atomically then hits across variants; scopes stay separate', async () => {
    const original = source();
    const verify = jest.fn(() => true);
    original.verify = verify;
    const first = await request({ source: original });
    expect(first).toMatchObject({ state: 'created', width: 80, height: 40, profile,
      sourceSha256: crypto.createHash('sha256').update('verified-source').digest('hex') });
    expect(first.bytes).toEqual(output);
    expect(Buffer.concat(process.children[0].input)).toEqual(Buffer.from('verified-source'));
    expect(process.spawn).toHaveBeenCalledWith(resolveMediaPython(), ['-I', '-B', path.resolve(__dirname, '../scripts/media-thumbnail.py')],
      { shell: false, stdio: ['pipe', 'pipe', 'pipe'], env: { LANG: 'C', PATH: '/usr/bin:/bin' } });
    expect(verify).toHaveBeenCalledWith(original.identity);
    expect(original.close).toHaveBeenCalledTimes(1);
    expect(fs.statSync(first.path).mode & 0o777).toBe(0o600);
    expect(fs.statSync(cacheRoot).mode & 0o777).toBe(0o700);
    expect(await request({ variant: 'timeline' })).toMatchObject({ state: 'hit', path: first.path });
    expect(process.spawn).toHaveBeenCalledTimes(1);
    const other = await request({ scopeKey: 'demo:session:generation:2' });
    const demo = await request({ sourceKind: 'demo_asset' });
    const upload = await request({ sourceKind: 'upload' });
    expect(new Set([first.path, other.path, demo.path, upload.path]).size).toBe(4);
    expect(fs.readdirSync(cacheRoot).every(name => name.endsWith('.jpg'))).toBe(true);
  });

  test('changed bytes get a new key and failed identity never deletes old derivative', async () => {
    const first = await request();
    const second = await request({ source: source(Buffer.from('changed')) });
    expect(second.path).not.toBe(first.path);
    const verify = jest.fn(() => false);
    expect(await request({ source: source(Buffer.from('third'), { verify }) })).toMatchObject({ state: 'rejected' });
    expect(await request({ source: source(undefined, { verify }) })).toMatchObject({ state: 'rejected' });
    expect(fs.readFileSync(first.path)).toEqual(output);
    expect(fs.readdirSync(cacheRoot)).toHaveLength(2);
    verify.mockImplementation(() => { throw Object.assign(new Error('private'), { code: 'MEDIA_CHANGED' }); });
    expect(await request({ source: source(undefined, { verify }) })).toMatchObject({ state: 'rejected' });
  });

  test('source is consumed once and duplicate submission does not close active owner', async () => {
    process = processFactory(() => {});
    setup();
    const original = source();
    const pending = request({ source: original });
    expect(await request({ source: original })).toMatchObject({ state: 'rejected' });
    expect(original.close).not.toHaveBeenCalled();
    await tick();
    process.children[0].finish();
    expect((await pending).state).toBe('created');
    expect(original.close).toHaveBeenCalledTimes(1);
  });

  test.each([
    { scopeKey: '' }, { scopeKey: null }, { scopeKey: 'x'.repeat(4097) },
    { sourceKind: 'unknown' }, { variant: 'original' },
  ])('rejects invalid request %j', async extra => {
    expect(await request(extra)).toEqual({ state: 'rejected', profile });
    expect(process.spawn).not.toHaveBeenCalled();
  });

  test('missing source, close failure and invalid limits are explicit', async () => {
    expect(await request({ source: null })).toEqual({ state: 'missing', profile });
    expect(await request({ scopeKey: '', source: source(undefined, { close() { throw new Error('private'); } }) }))
      .toEqual({ state: 'failed', profile });
    expect(await request({ source: source(undefined, { close() { throw new Error('private'); } }) }))
      .toEqual({ state: 'failed', profile });
    for (const limits of [{ queue: 9 }, { unknown: 1 }, { timeoutMs: 0 }, { ttlMs: 1.1 }]) {
      expect(() => setup({ limits })).toThrow('Invalid thumbnail limit');
    }
    for (const invalid of ['relative', '/', `${root}/../cache`]) {
      expect(() => setup({ cacheRoot: invalid })).toThrow('trusted absolute');
    }
  });

  test.each([
    { size: 0 }, { size: -1 }, { size: 1.1 }, { size: 50 * 1024 * 1024 + 1 },
    { size: 1 }, { size: 100 }, { identity: null },
  ])('caps/rejects invalid verified source %j before worker', async extra => {
    expect((await request({ source: source(undefined, extra) })).state).toBe('rejected');
    expect(process.spawn).not.toHaveBeenCalled();
  });

  test('upload/demo input caps are 25MiB, camera 50MiB, with streamed overflow and read failures', async () => {
    for (const sourceKind of ['upload', 'demo_asset']) {
      expect((await request({ sourceKind, source: source(undefined, { size: 25 * 1024 * 1024 + 1 }) })).state).toBe('rejected');
    }
    setup({ limits: { cameraBytes: 10 } });
    expect((await request({ source: source(Buffer.alloc(11), { size: 10 }) })).state).toBe('rejected');
    for (const [code, state] of [['ENOENT', 'missing'], ['EACCES', 'failed']]) {
      const stream = Readable.from((async function* () { throw Object.assign(new Error('private'), { code }); })());
      expect((await request({ source: source(Buffer.alloc(1), { stream }) })).state).toBe(state);
    }
  });

  test('one active worker, eight queued requests, busy close and queued cancellation', async () => {
    process = processFactory(() => {});
    setup();
    const first = request();
    await tick();
    const controller = new AbortController();
    const cancelled = request({ signal: controller.signal });
    const queued = Array.from({ length: 7 }, (_, i) => request({ scopeKey: `scope-${i}` }));
    const busy = source();
    expect((await request({ source: busy })).state).toBe('busy');
    expect(busy.close).toHaveBeenCalledTimes(1);
    expect(process.spawn).toHaveBeenCalledTimes(1);
    controller.abort();
    expect((await cancelled).state).toBe('rejected');
    process.children[0].finish();
    await first;
    for (let i = 0; i < queued.length; i++) {
      await tick();
      process.children[i + 1].finish();
      expect((await queued[i]).state).toBe('created');
    }
  });

  test('abort before admission, during read and during decode cleans up', async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await request({ signal: controller.signal })).state).toBe('rejected');
    const reading = new AbortController();
    const stream = new PassThrough();
    const readSource = source(undefined, { stream });
    const read = request({ source: readSource, signal: reading.signal });
    reading.abort();
    expect((await read).state).toBe('rejected');
    expect(stream.destroyed).toBe(true);
    process = processFactory(() => {});
    setup();
    const decoding = new AbortController();
    const decoded = request({ signal: decoding.signal });
    await tick();
    decoding.abort();
    expect((await decoded).state).toBe('rejected');
    expect(process.children[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  test('stalled source and worker hard timeout, no temp artifacts', async () => {
    setup({ limits: { timeoutMs: 20 } });
    expect((await request({ source: source(undefined, { stream: new PassThrough() }) })).state).toBe('timeout');
    process = processFactory(() => {});
    setup({ limits: { timeoutMs: 20 } });
    expect((await request()).state).toBe('timeout');
    expect(process.children[0].kill).toHaveBeenCalledWith('SIGKILL');
    expect(fs.readdirSync(cacheRoot)).toEqual([]);
  });

  test.each([
    ['stdout cap', child => child.finish(Buffer.alloc(2 * 1024 * 1024 + 1)), 'rejected'],
    ['stderr cap', child => child.finish(output, 1, 'x'.repeat(4097)), 'failed'],
    ['rejected', child => child.finish(Buffer.alloc(0), 2, '{"category":"rejected"}\n'), 'rejected'],
    ['failed', child => child.finish(Buffer.alloc(0), 1, 'private'), 'failed'],
    ['signal', child => child.finish(Buffer.alloc(0), null), 'failed'],
    ['spawn error', child => { child.emit('error', new Error('private')); child.emit('close', -1); }, 'failed'],
    ['EPIPE', child => { child.stdin.emit('error', new Error('EPIPE')); child.finish(); }, 'created'],
    ['invalid JPEG', child => child.finish(Buffer.from('invalid')), 'rejected'],
  ])('%s is bounded and categorized', async (_label, behavior, state) => {
    process = processFactory(behavior);
    setup();
    expect((await request()).state).toBe(state);
  });

  test('synchronous spawn failure is fail-soft', async () => {
    setup({ spawn() { throw new Error('private'); } });
    expect(await request()).toEqual({ state: 'failed', profile });
  });

  test('root and parent symlinks and nonprivate roots fail closed', async () => {
    fs.mkdirSync(path.join(root, 'elsewhere'), { mode: 0o700 });
    fs.symlinkSync(path.join(root, 'elsewhere'), cacheRoot);
    expect((await request()).state).toBe('failed');
    setup({ cacheRoot: path.join(cacheRoot, 'nested') });
    expect((await request()).state).toBe('failed');
    fs.unlinkSync(cacheRoot);
    fs.mkdirSync(cacheRoot, { mode: 0o755 });
    setup();
    expect((await request()).state).toBe('failed');
    expect(fs.readdirSync(path.join(root, 'elsewhere'))).toEqual([]);
  });

  test.each(['symlink', 'hardlink', 'directory', 'empty', 'bad-magic', 'oversize', 'permissions'])('cache hit rejects %s without touching original', async kind => {
    const first = await request();
    const original = path.join(root, 'original');
    fs.writeFileSync(original, output, { mode: 0o600 });
    fs.unlinkSync(first.path);
    if (kind === 'symlink') fs.symlinkSync(original, first.path);
    if (kind === 'hardlink') fs.linkSync(original, first.path);
    if (kind === 'directory') fs.mkdirSync(first.path);
    if (kind === 'empty') fs.writeFileSync(first.path, '', { mode: 0o600 });
    if (kind === 'bad-magic') fs.writeFileSync(first.path, 'not-jpeg', { mode: 0o600 });
    if (kind === 'oversize') fs.writeFileSync(first.path, Buffer.alloc(2 * 1024 * 1024 + 1), { mode: 0o600 });
    if (kind === 'permissions') fs.writeFileSync(first.path, output, { mode: 0o644 });
    expect((await request()).state).toBe('failed');
    expect(fs.readFileSync(original)).toEqual(output);
    expect(process.spawn).toHaveBeenCalledTimes(1);
  });

  test('TTL/future invalidation is atomic and failed generation retains expired derivative', async () => {
    const first = await request();
    fs.utimesSync(first.path, 0, 0);
    process = processFactory(child => child.finish(Buffer.alloc(0), 2, '{"category":"rejected"}'));
    setup();
    expect((await request()).state).toBe('rejected');
    expect(fs.readFileSync(first.path)).toEqual(output);
    process = processFactory();
    const rename = jest.fn((from, to) => {
      expect(fs.readFileSync(first.path)).toEqual(output);
      expect(path.dirname(from)).toBe(path.dirname(to));
      expect(fs.statSync(from).mode & 0o777).toBe(0o600);
      fs.renameSync(from, to);
    });
    setup({ fs: { ...fs, renameSync: rename } });
    expect((await request()).state).toBe('created');
    expect(rename).toHaveBeenCalledTimes(1);
    fs.utimesSync(first.path, new Date(clock + 50000), new Date(clock + 50000));
    expect((await request()).state).toBe('created');
  });

  test.each(['valid-first', 'corrupt-first'])('foreign allocations fail closed; corrupt owned bytes count toward quota (%s directory order)', async order => {
    setup({ limits: { cacheEntries: 2, cacheBytes: output.length * 2 } });
    const one = await request({ scopeKey: 'one' });
    fs.utimesSync(one.path, new Date(clock - 5000), new Date(clock - 5000));
    const foreign = path.join(cacheRoot, 'foreign.jpg');
    fs.writeFileSync(foreign, 'retain');
    const malformed = path.join(cacheRoot, `${profile}-${'a'.repeat(64)}-${'b'.repeat(64)}.jpg`);
    fs.writeFileSync(malformed, 'invalid', { mode: 0o600 });
    const linked = path.join(cacheRoot, `${profile}-${'c'.repeat(64)}-${'d'.repeat(64)}.jpg`);
    fs.symlinkSync(foreign, linked);
    const two = await request({ scopeKey: 'two' });
    const three = await request({ scopeKey: 'three' });
    expect(two.state).toBe('failed');
    expect(three.state).toBe('failed');
    expect(fs.existsSync(one.path)).toBe(true);
    expect(fs.readFileSync(foreign, 'utf8')).toBe('retain');
    expect(fs.readFileSync(malformed, 'utf8')).toBe('invalid');
    expect(fs.lstatSync(linked).isSymbolicLink()).toBe(true);
    fs.unlinkSync(linked);
    fs.unlinkSync(foreign);
    // Filesystem iteration order is not an eviction policy. Exercise both orders
    // against real files; metadata-only maintenance cannot identify corrupt JPEG
    // bodies, but their bytes and entries must still consume the reservation.
    const firstName = path.basename(order === 'valid-first' ? one.path : malformed);
    const secondName = path.basename(order === 'valid-first' ? malformed : one.path);
    const reads = jest.fn(fs.readSync);
    const writes = jest.fn((fd, bytes) => {
      const names = fs.readdirSync(cacheRoot);
      const allocated = names.reduce((sum, name) => sum + fs.lstatSync(path.join(cacheRoot, name)).size, 0);
      expect(allocated + bytes.length).toBeLessThanOrEqual(output.length * 2);
      expect(names.filter(name => name.endsWith('.jpg')).length).toBeLessThanOrEqual(1);
      expect(names.filter(name => name.endsWith('.tmp'))).toHaveLength(1);
      fs.writeFileSync(fd, bytes);
    });
    setup({ limits: { cacheEntries: 2, cacheBytes: output.length * 2 }, fs: { ...fs,
      readSync: reads, writeFileSync: writes, opendirSync(directory) {
        const names = fs.readdirSync(directory).sort();
        for (const preferred of [secondName, firstName]) {
          const position = names.indexOf(preferred);
          if (position !== -1) names.unshift(...names.splice(position, 1));
        }
        let offset = 0;
        return { readSync: () => offset < names.length ? { name: names[offset++] } : null, closeSync() {} };
      }
    } });
    const created = await request({ scopeKey: 'two' });
    expect(created.state).toBe('created');
    const survivor = order === 'valid-first' ? malformed : one.path;
    const evicted = order === 'valid-first' ? one.path : malformed;
    expect(fs.existsSync(evicted)).toBe(false);
    expect(fs.readdirSync(cacheRoot).sort()).toEqual([path.basename(survivor), path.basename(created.path)].sort());
    expect(fs.readFileSync(survivor)).toEqual(order === 'valid-first' ? Buffer.from('invalid') : output);
    expect(fs.readFileSync(created.path)).toEqual(output);
    expect(reads).not.toHaveBeenCalled(); // No unrelated JPEG body reads during quota maintenance.
    expect(writes).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(cacheRoot).length).toBeLessThanOrEqual(2);
    expect(fs.readdirSync(cacheRoot).reduce((sum, name) => sum + fs.statSync(path.join(cacheRoot, name)).size, 0))
      .toBeLessThanOrEqual(output.length * 2);
    const fresh = await request({ scopeKey: 'three' });
    expect(fresh.state).toBe('created');
    expect(fs.existsSync(survivor)).toBe(false);
    expect(fs.readdirSync(cacheRoot).sort()).toEqual([path.basename(created.path), path.basename(fresh.path)].sort());
    fs.utimesSync(fresh.path, 0, 0);
    expect((await request({ scopeKey: 'two' })).state).toBe('hit');
    expect(fs.existsSync(fresh.path)).toBe(false);
    setup({ limits: { cacheBytes: output.length - 1 } });
    expect((await request({ scopeKey: 'four' })).state).toBe('failed');
  });

  test('write, fsync and rename failure remove temp only, never an existing derivative', async () => {
    const first = await request();
    fs.utimesSync(first.path, 0, 0);
    for (const method of ['writeFileSync', 'fsyncSync', 'renameSync']) {
      setup({ fs: { ...fs, [method]() { throw new Error('private'); } } });
      expect((await request()).state).toBe('failed');
      expect(fs.readFileSync(first.path)).toEqual(output);
      expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(first.path)]);
    }
  });

  test('default clock and process dependency remain injectable through the public factory', async () => {
    const childProcess = require('child_process');
    const spy = jest.spyOn(childProcess, 'spawn').mockImplementation(process.spawn);
    let create;
    jest.isolateModules(() => { create = require('../lib/services/media-thumbnails').createMediaThumbnails; });
    service = create({ fs, path, cacheRoot });
    try { expect((await request()).state).toBe('created'); }
    finally { spy.mockRestore(); }
  });

  test.each([
    ['wrong marker', bytes => { bytes[2] = 0; }],
    ['short segment', bytes => { bytes.writeUInt16BE(1, 4); }],
    ['oversize segment', bytes => { bytes.writeUInt16BE(100, 4); }],
    ['short SOF', bytes => { bytes.writeUInt16BE(7, 4); }],
    ['zero width', bytes => { bytes.writeUInt16BE(0, 9); }],
    ['zero height', bytes => { bytes.writeUInt16BE(0, 7); }],
    ['wide', bytes => { bytes.writeUInt16BE(513, 9); }],
    ['tall', bytes => { bytes.writeUInt16BE(513, 7); }],
    ['no SOF', bytes => { bytes[3] = 0xe0; }],
    ['no EOI', bytes => { bytes[13] = 0; }],
    ['no SOI', bytes => { bytes[0] = 0; }],
  ])('output parser rejects %s', async (_label, mutate) => {
    const bytes = Buffer.from(output);
    mutate(bytes);
    process = processFactory(child => child.finish(bytes));
    setup();
    expect((await request()).state).toBe('rejected');
  });

  test('parser handles APP segments and progressive SOF', async () => {
    const bytes = Buffer.from(output);
    bytes[3] = 0xc2;
    const progressive = Buffer.concat([bytes.subarray(0, 2), Buffer.from([255, 224, 0, 2]), bytes.subarray(2)]);
    process = processFactory(child => child.finish(progressive));
    setup();
    expect((await request()).state).toBe('created');
  });

  test('abort races at source acquisition, worker spawn and identity verification fail closed', async () => {
    const reading = new AbortController();
    const original = source();
    Object.defineProperty(original, 'stream', { get() { reading.abort(); return Readable.from(['x']); } });
    expect((await request({ source: original, signal: reading.signal })).state).toBe('rejected');
    const spawning = new AbortController();
    setup({ spawn(...args) { const child = process.spawn(...args); spawning.abort(); return child; } });
    expect((await request({ signal: spawning.signal })).state).toBe('rejected');
    const verifying = new AbortController();
    process = processFactory(child => { verifying.abort(); child.finish(); });
    setup();
    expect((await request({ signal: verifying.signal })).state).toBe('rejected');
  });

  test('repeated overflow kills only once', async () => {
    process = processFactory(child => {
      child.stdout.write(Buffer.alloc(2 * 1024 * 1024 + 1));
      child.stderr.write(Buffer.alloc(4097));
    });
    setup();
    expect((await request()).state).toBe('rejected');
    expect(process.children[0].kill).toHaveBeenCalledTimes(1);
  });

  test('cache mkdir, short read and postwrite type failure stay fail-soft', async () => {
    setup({ fs: { ...fs, mkdirSync() { throw Object.assign(new Error('private'), { code: 'EACCES' }); } } });
    expect((await request()).state).toBe('failed');
    setup();
    const first = await request();
    setup({ fs: { ...fs, readSync() { return 0; } } });
    expect((await request()).state).toBe('failed');
    fs.utimesSync(first.path, 0, 0);
    setup({ fs: { ...fs, fstatSync(fd) {
      const stat = fs.fstatSync(fd);
      if (stat.isFile() && stat.mtimeMs > 0) stat.isFile = () => false;
      return stat;
    } } });
    expect((await request()).state).toBe('failed');
    expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(first.path)]);
  });

  test('changed destination and failed lstat during decode do not replace old bytes', async () => {
    const first = await request();
    fs.utimesSync(first.path, 0, 0);
    for (const outcome of ['type', 'error']) {
      setup({ fs: { ...fs, lstatSync(entry) {
        if (entry.endsWith(path.basename(first.path))) {
          if (outcome === 'error') throw new Error('private');
          return { isFile: () => false };
        }
        return fs.lstatSync(entry);
      } } });
      expect((await request()).state).toBe('failed');
      expect(fs.readFileSync(first.path)).toEqual(output);
    }
  });

  test('byte-only eviction never opens unrelated bodies', async () => {
    const first = await request();
    fs.utimesSync(first.path, new Date(clock - 5000), new Date(clock - 5000));
    const filename = path.basename(first.path);
    setup({ limits: { cacheBytes: output.length }, fs: { ...fs, openSync(entry, ...args) {
      if (entry.endsWith(filename)) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return fs.openSync(entry, ...args);
    } } });
    expect((await request({ scopeKey: 'second' })).state).toBe('created');
    expect(fs.existsSync(first.path)).toBe(false);
    setup({ limits: { cacheBytes: output.length } });
    expect((await request({ scopeKey: 'third' })).state).toBe('created');
    expect(fs.existsSync(first.path)).toBe(false);
  });

  test('validator is mandatory and aborts/timeouts during validation cannot publish', async () => {
    expect((await request({ source: source(undefined, { verify: undefined }) })).state).toBe('rejected');
    expect((await request({ source: source(undefined, { verify: () => undefined }) })).state).toBe('rejected');
    const controller = new AbortController();
    expect((await request({ signal: controller.signal, source: source(undefined, { verify() {
      controller.abort();
      return true;
    } }) })).state).toBe('rejected');
    setup({ limits: { timeoutMs: 20 } });
    expect((await request({ source: source(undefined, { verify: () => new Promise(() => {}) }) })).state).toBe('timeout');
    expect(fs.readdirSync(cacheRoot)).toEqual([]);
    const after = new AbortController();
    process = processFactory(child => { child.finish(); after.abort(); });
    setup();
    expect((await request({ signal: after.signal })).state).toBe('rejected');
  });

  test('acquisition and decode share one deadline; queue never opens streams', async () => {
    process = processFactory(() => {});
    setup({ limits: { timeoutMs: 60 } });
    const stream = new PassThrough();
    const pending = request({ source: source(undefined, { stream }) });
    const queued = source();
    const getter = jest.fn(() => Readable.from([Buffer.from('verified-source')]));
    Object.defineProperty(queued, 'stream', { get: getter });
    const controller = new AbortController();
    const waiting = request({ source: queued, signal: controller.signal });
    expect(getter).not.toHaveBeenCalled();
    controller.abort();
    await waiting;
    setTimeout(() => stream.end('verified-source'), 30);
    expect((await pending).state).toBe('timeout');
    expect(process.children[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  test('abandoned staging bytes are removed but foreign, linked and nonprivate files remain', async () => {
    fs.mkdirSync(cacheRoot, { mode: 0o700 });
    const temp = digit => path.join(cacheRoot, `.thumbnail-${digit.repeat(32)}.tmp`);
    fs.writeFileSync(temp('a'), Buffer.alloc(2 * 1024 * 1024 + 1), { mode: 0o600 });
    fs.writeFileSync(temp('b'), '', { mode: 0o600 });
    fs.writeFileSync(temp('c'), 'foreign', { mode: 0o644 });
    fs.symlinkSync(temp('c'), temp('d'));
    fs.writeFileSync(temp('e'), 'linked', { mode: 0o600 });
    fs.linkSync(temp('e'), path.join(root, 'link'));
    expect((await request()).state).toBe('failed');
    for (const digit of ['c', 'd', 'e']) expect(fs.existsSync(temp(digit))).toBe(true);
    for (const digit of ['c', 'd', 'e']) fs.unlinkSync(temp(digit));
    expect((await request()).state).toBe('created');
    expect(fs.existsSync(temp('a'))).toBe(false);
    expect(fs.existsSync(temp('b'))).toBe(false);
  });

  test('current-path replacement and trusted generation revocation reject pinned source bytes', async () => {
    const filename = path.join(root, 'original.jpg');
    fs.writeFileSync(filename, 'verified-source');
    let generation = 1;
    function pinned() {
      const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      const expectedGeneration = generation;
      const stream = fs.createReadStream(null, { fd, autoClose: true });
      return source(undefined, { stream, identity: { ino: stat.ino, dev: stat.dev },
        close: () => stream.destroy(), verify(identity) {
          const current = fs.lstatSync(filename);
          return current.isFile() && current.ino === identity.ino && current.dev === identity.dev &&
            expectedGeneration === generation;
        } });
    }
    process = processFactory(child => {
      const replacement = path.join(root, 'replacement.jpg');
      fs.writeFileSync(replacement, 'verified-source');
      fs.renameSync(replacement, filename);
      child.finish();
    });
    setup();
    expect((await request({ source: pinned() })).state).toBe('rejected');
    expect(fs.readFileSync(filename, 'utf8')).toBe('verified-source');
    process = processFactory();
    setup();
    const created = await request({ source: pinned() });
    expect(created.state).toBe('created');
    const revoked = pinned();
    generation++;
    expect((await request({ source: revoked })).state).toBe('rejected');
    expect(fs.readFileSync(created.path)).toEqual(output);
  });

  function seed(count, bytes = output) {
    fs.mkdirSync(cacheRoot, { mode: 0o700, recursive: true });
    return Array.from({ length: count }, (_, index) => {
      const name = `${profile}-${'a'.repeat(64)}-${index.toString(16).padStart(64, '0')}.jpg`;
      const filename = path.join(cacheRoot, name);
      fs.writeFileSync(filename, bytes, { mode: 0o600 });
      return filename;
    });
  }

  test('full 4096-entry cache hit reads only selected JPEG, then metadata work is at most 32 entries', async () => {
    const first = await request();
    seed(4095);
    const read = jest.fn(fs.readSync);
    const stat = jest.fn(fs.lstatSync);
    const opendir = jest.fn(fs.opendirSync);
    setup({ fs: { ...fs, readSync: read, lstatSync: stat, opendirSync: opendir,
      readdirSync() { throw new Error('No unbounded directory arrays'); } } });
    expect((await request()).state).toBe('hit');
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][1]).toHaveLength(output.length);
    expect(opendir).toHaveBeenCalledTimes(1);
    stat.mockClear();
    expect((await request()).state).toBe('hit');
    expect(read).toHaveBeenCalledTimes(2);
    expect(stat.mock.calls.length).toBeLessThanOrEqual(32);
    expect(opendir).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(first.path)).toEqual(output);
  });

  test('startup audit backlog yields in batches of 32 and cancellation closes directory without writing', async () => {
    seed(100);
    const controller = new AbortController();
    let metadata = 0;
    let yields = 0;
    let previous = 0;
    const close = jest.fn();
    const open = jest.fn(fs.openSync);
    setup({ fs: { ...fs, openSync: open, lstatSync(entry) {
      metadata++;
      return fs.lstatSync(entry);
    }, opendirSync(...args) {
      const directory = fs.opendirSync(...args);
      return { readSync: () => directory.readSync(), closeSync() { close(); directory.closeSync(); } };
    } } });
    const pulse = () => {
      expect(metadata - previous).toBeLessThanOrEqual(32);
      previous = metadata;
      if (++yields === 2) controller.abort();
      else setImmediate(pulse);
    };
    setImmediate(pulse);
    expect((await request({ signal: controller.signal })).state).toBe('rejected');
    expect(metadata).toBeLessThanOrEqual(64);
    expect(close).toHaveBeenCalledTimes(1);
    expect(open.mock.calls.some(([, flags]) => flags & fs.constants.O_CREAT)).toBe(false);
    expect((await request()).state).toBe('created');
  });

  test('too many owned entries fail before allocation with bounded inventory', async () => {
    seed(3);
    const write = jest.fn(fs.writeFileSync);
    setup({ limits: { cacheEntries: 2 }, fs: { ...fs, writeFileSync: write } });
    expect((await request()).state).toBe('failed');
    expect(write).not.toHaveBeenCalled();
    expect(fs.readdirSync(cacheRoot)).toHaveLength(3);
  });

  test.each([Buffer.alloc(0), Buffer.from('corrupt'), Buffer.alloc(2 * 1024 * 1024 + 1)])(
    'owned invalid allocation is reclaimed before any staging write (%#)', async bytes => {
      const [invalid] = seed(1, bytes);
      const write = jest.fn((...args) => {
        expect(fs.existsSync(invalid)).toBe(false);
        fs.writeFileSync(...args);
      });
      setup({ limits: { cacheBytes: output.length }, fs: { ...fs, writeFileSync: write } });
      expect((await request()).state).toBe('created');
      expect(write).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(cacheRoot)).toHaveLength(1);
    });

  test('failed invalid-file or abandoned staging cleanup allocates nothing', async () => {
    const [invalid] = seed(1, Buffer.alloc(0));
    const open = jest.fn(fs.openSync);
    setup({ fs: { ...fs, openSync: open, unlinkSync() { throw new Error('cleanup blocked'); } } });
    expect((await request()).state).toBe('failed');
    expect(fs.existsSync(invalid)).toBe(true);
    expect(open.mock.calls.some(([, flags]) => flags & fs.constants.O_CREAT)).toBe(false);
    fs.unlinkSync(invalid);
    fs.writeFileSync(path.join(cacheRoot, `.thumbnail-${'b'.repeat(32)}.tmp`), 'abandoned', { mode: 0o600 });
    expect((await request()).state).toBe('failed');
    expect(open.mock.calls.some(([, flags]) => flags & fs.constants.O_CREAT)).toBe(false);
  });

  test('replacement reserves old plus staging bytes; inability to fit preserves old derivative', async () => {
    const first = await request();
    fs.utimesSync(first.path, 0, 0);
    const write = jest.fn(fs.writeFileSync);
    setup({ limits: { cacheBytes: output.length }, fs: { ...fs, writeFileSync: write } });
    expect((await request()).state).toBe('failed');
    expect(write).not.toHaveBeenCalled();
    expect(fs.readFileSync(first.path)).toEqual(output);
    setup({ limits: { cacheBytes: output.length * 2 }, fs: { ...fs, writeFileSync(fd, bytes) {
      expect(fs.readFileSync(first.path)).toEqual(output);
      const current = fs.readdirSync(cacheRoot).reduce((sum, name) => sum + fs.lstatSync(path.join(cacheRoot, name)).size, 0);
      expect(current + bytes.length).toBeLessThanOrEqual(output.length * 2);
      fs.writeFileSync(fd, bytes);
    } } });
    expect((await request()).state).toBe('created');
  });

  test('metadata reservation and eviction yield, abort, and recheck ownership after maintenance', async () => {
    const files = seed(100);
    const controller = new AbortController();
    let scanning = false;
    let metadata = 0;
    process = processFactory(child => {
      scanning = true;
      child.finish();
      setImmediate(() => controller.abort());
    });
    setup({ fs: { ...fs, lstatSync(entry) {
      if (scanning) metadata++;
      return fs.lstatSync(entry);
    } } });
    expect((await request({ signal: controller.signal })).state).toBe('rejected');
    expect(metadata).toBeLessThanOrEqual(32);
    expect(fs.readdirSync(cacheRoot)).toHaveLength(100);
    process = processFactory();
    setup({ limits: { cacheBytes: output.length }, fs: { ...fs, unlinkSync: jest.fn(fs.unlinkSync) } });
    expect((await request()).state).toBe('created');
    expect(files.every(file => !fs.existsSync(file))).toBe(true);
  });

  test('in-place allocation growth is included at reservation; blocked eviction cannot add bytes', async () => {
    const first = await request();
    process = processFactory(child => {
      fs.writeFileSync(first.path, Buffer.alloc(1000));
      child.finish();
    });
    const write = jest.fn(fs.writeFileSync);
    setup({ limits: { cacheBytes: 100 }, fs: { ...fs, writeFileSync: write,
      unlinkSync() { throw new Error('no eviction'); } } });
    expect((await request({ scopeKey: 'second' })).state).toBe('failed');
    expect(write).not.toHaveBeenCalled();
    expect(fs.statSync(first.path).size).toBe(1000);
  });

  test('abort after selected cache read still rechecks validator admission', async () => {
    await request();
    const controller = new AbortController();
    setup({ fs: { ...fs, readSync(...args) {
      const result = fs.readSync(...args);
      controller.abort();
      return result;
    } } });
    expect((await request({ signal: controller.signal })).state).toBe('rejected');
  });

  test.each(['foreign', 'device', 'inode'])('eviction rechecks %s identity without deleting replacement', async kind => {
    const [filename] = seed(1, Buffer.alloc(0));
    let calls = 0;
    setup({ fs: { ...fs, lstatSync(entry) {
      const stat = fs.lstatSync(entry);
      if (entry.endsWith(path.basename(filename)) && ++calls === 3) {
        if (kind === 'foreign') stat.nlink = 2;
        if (kind === 'device') stat.dev++;
        if (kind === 'inode') stat.ino++;
      }
      return stat;
    } } });
    expect((await request()).state).toBe('failed');
    expect(fs.existsSync(filename)).toBe(true);
  });

  test('rolling maintenance refuses newly foreign in-place permissions', async () => {
    const first = await request();
    expect((await request()).state).toBe('hit');
    fs.chmodSync(first.path, 0o644);
    expect((await request()).state).toBe('failed');
    expect(fs.statSync(first.path).mode & 0o777).toBe(0o644);
  });

  test('reservation refuses foreign changes after decoder without allocating staging', async () => {
    const first = await request();
    process = processFactory(child => { fs.chmodSync(first.path, 0o644); child.finish(); });
    setup();
    expect((await request({ scopeKey: 'second' })).state).toBe('failed');
    expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(first.path)]);
  });

  test.each(['foreign', 'error'])('destination %s after validator cannot be overwritten', async kind => {
    const first = await request();
    fs.utimesSync(first.path, 0, 0);
    let verified = false;
    setup({ fs: { ...fs, lstatSync(entry) {
      if (verified && entry.endsWith(path.basename(first.path))) {
        if (kind === 'error') throw new Error('denied');
        return { isFile: () => false };
      }
      return fs.lstatSync(entry);
    } } });
    expect((await request({ source: source(undefined, { verify() { verified = true; return true; } }) })).state)
      .toBe('failed');
    expect(fs.readFileSync(first.path)).toEqual(output);
  });

  test('expired maintenance backlog advances at most 32 entries per hit without body reads', async () => {
    await request();
    const files = seed(100);
    for (const file of files) fs.utimesSync(file, 0, 0);
    const remove = jest.fn(fs.unlinkSync);
    const read = jest.fn(fs.readSync);
    setup({ fs: { ...fs, unlinkSync: remove, readSync: read } });
    for (let round = 0; round < 5; round++) {
      remove.mockClear();
      expect((await request()).state).toBe('hit');
      expect(remove.mock.calls.length).toBeLessThanOrEqual(32);
    }
    expect(read).toHaveBeenCalledTimes(5);
    expect(files.every(file => !fs.existsSync(file))).toBe(true);
  });

  test('expired maintenance and reservation cannot evict the destination on write failure', async () => {
    const first = await request();
    fs.utimesSync(first.path, 0, 0);
    const [corrupt] = seed(1, Buffer.from('corrupt'));
    setup({ limits: { cacheBytes: output.length * 2 }, fs: { ...fs,
      writeFileSync() { throw new Error('write failed after reservation'); } } });
    expect((await request()).state).toBe('failed');
    expect(fs.existsSync(corrupt)).toBe(false);
    expect(fs.readFileSync(first.path)).toEqual(output);
    expect(fs.readdirSync(cacheRoot)).toEqual([path.basename(first.path)]);
  });
});
