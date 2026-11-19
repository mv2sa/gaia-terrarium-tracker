'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const express = require('express');
const request = require('supertest');
const Database = require('better-sqlite3');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { createTimelineIndex } = require('../lib/timeline-index');
const { createTimelineService } = require('../lib/services/timeline');
const { createTimelapseQualityRunner } = require('../lib/timelapse-quality-runner');
const { createThumbnailWorker } = require('../lib/media-thumbnail-worker');
const { createMediaThumbnails } = require('../lib/services/media-thumbnails');
const { createUploadsService } = require('../lib/services/uploads');
const { createUploadsRouter } = require('../routes/uploads');
const { createTimelapseRouter } = require('../routes/timelapse');
const { createTimelapseService } = require('../lib/services/timelapse');
const { closeEncodeSuccess } = require('./helpers/timelapse-encoding-fixtures');
const { isWithinPath } = require('../lib/path-safety');

const tick = () => new Promise(resolve => setImmediate(resolve));
const gate = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const scope = { key: 'installation', generation: 1, terrariumId: 'arbitrary-camera' };
const query = { start: '2026-03-01', end: '2026-03-01', types: ['camera'], undated: true, limit: 2 };
const jpeg = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 40, 0, 80, 1, 255, 217]);
function lifecycle() {
  const timers = new Map();
  const runtime = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 20,
    setTimeoutFn: (fn, ms) => { timers.set(ms, fn); return ms; }, clearTimeoutFn: ms => timers.delete(ms) });
  return { runtime, cancel: () => timers.get(80)(), expire: () => timers.get(100)() };
}
function childProcess() {
  const child = new EventEmitter();
  for (const name of ['stdin', 'stdout', 'stderr']) child[name] = new PassThrough();
  child.kill = jest.fn(() => true); // Sending a signal deliberately does NOT simulate close.
  return child;
}
function observed(promise) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

describe('runtime media ownership through actual completion', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-media-test-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test.each([false, true])('index reserves before dispatch and drains actual readers (cancel=%s)', async cancel => {
    const h = lifecycle(), reader = gate(), cleanup = gate();
    let signal;
    const index = createTimelineIndex({ fs, path, Database, cacheRoot: root, runtimeLifecycle: h.runtime,
      sourceReaders: { camera: async function* (_, options) {
        signal = options.signal;
        try { await reader.promise; } finally { await cleanup.promise; }
      } } });
    const resource = jest.fn(() => index.close());
    h.runtime.registerResource('index', resource);
    expect(index.ensureSnapshot(scope, query).status).toBe(202);
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    expect(resource).not.toHaveBeenCalled();
    await tick();
    expect(signal.aborted).toBe(false);
    if (cancel) { h.cancel(); expect(signal.aborted).toBe(true); }
    expect(done.settled).toBe(false);
    reader.resolve(); await tick();
    expect(resource).not.toHaveBeenCalled();
    cleanup.resolve();
    expect((await shutdown).status).toBe('drained');
    expect(resource).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('index close reports pending readers; deadline never closes resources under them', async () => {
    const h = lifecycle(), reader = gate();
    const index = createTimelineIndex({ fs, path, Database, cacheRoot: root, runtimeLifecycle: h.runtime,
      sourceReaders: { camera: async function* () { await reader.promise; } } });
    index.ensureSnapshot(scope, query); await tick();
    expect(index.close().status).toBe(503);
    const resource = jest.fn(); h.runtime.registerResource('cache', resource);
    const shutdown = h.runtime.shutdown('test'); h.cancel(); await tick(); h.expire();
    expect(await shutdown).toMatchObject({ status: 'timed_out', pending: ['timeline-build'] });
    expect(resource).not.toHaveBeenCalled();
    reader.resolve(); await tick();
    expect(index.close().status).toBe(200);
  });

  test('index rejects a new deferred build after the admission fence without leaking slots', async () => {
    const h = lifecycle();
    const index = createTimelineIndex({ fs, path, Database, cacheRoot: root, runtimeLifecycle: h.runtime, sourceReaders: {} });
    await h.runtime.shutdown('test');
    expect(index.ensureSnapshot(scope, query).status).toBe(503);
    expect(index.close().status).toBe(200);
  });

  test('index reports rejected dispatch without retaining a phantom concurrency slot', async () => {
    const h = lifecycle();
    const runtimeLifecycle = { ...h.runtime, defer: () => Promise.reject(new Error('dispatch unavailable')) };
    const index = createTimelineIndex({ fs, path, Database, cacheRoot: root, runtimeLifecycle, sourceReaders: {} });
    expect(index.ensureSnapshot(scope, query).status).toBe(202);
    await tick(); expect(index.ensureSnapshot(scope, query).status).toBe(503);
    expect(index.close().status).toBe(200); await h.runtime.shutdown('test');
  });

  test('timeline service owns pending validation and rejects new readers after shutdown', async () => {
    const h = lifecycle(), validation = gate();
    const service = createTimelineService({ runtimeLifecycle: h.runtime, now: Date.now, timezone: 'UTC',
      validateScope: () => validation.promise,
      index: { ensureSnapshot: () => ({ status: 202 }), readPage: jest.fn(), invalidateScope: () => ({ status: 200 }) } });
    const read = service.list(scope, { start: '2026-03-01' });
    const invalidation = service.invalidate(scope);
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    await tick(); expect(done.settled).toBe(false);
    validation.resolve(true);
    expect((await read).status).toBe(202); expect((await invalidation).status).toBe(200);
    expect((await shutdown).status).toBe('drained');
    expect((await service.list(scope)).status).toBe(503);
  });

  test.each(['cancel', 'timeout', 'stderr', 'error'])('quality worker retains ownership until close: %s', async mode => {
    const h = lifecycle(), child = childProcess(); let timeout;
    const runner = createTimelapseQualityRunner({ spawn: () => child, rootDir: root, runtimeLifecycle: h.runtime,
      setTimeout: fn => { timeout = fn; }, clearTimeout: jest.fn() });
    const job = runner.scanFrameQuality({ frames: ['/synthetic-frame'], onResult: jest.fn() });
    const failure = expect(job).rejects.toThrow();
    await tick();
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    if (mode === 'cancel') h.cancel();
    if (mode === 'timeout') timeout();
    if (mode === 'stderr') child.stderr.write('x'.repeat(8193));
    if (mode === 'error') child.emit('error', new Error('synthetic failure'));
    await tick(); expect(done.settled).toBe(false); expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null);
    await failure; expect((await shutdown).status).toBe('drained');
  });

  test.each(['consumer', 'iterator'])('quality cancellation drains pending %s after child close', async pending => {
    const h = lifecycle(), child = childProcess(), block = gate();
    let calls = 0;
    const iterator = { [Symbol.asyncIterator]() { return this; },
      next: () => ++calls === 1 ? Promise.resolve({ value: '/frame', done: false }) : block.promise,
      return: jest.fn(async () => ({ done: true })) };
    const external = new AbortController();
    const runner = createTimelapseQualityRunner({ spawn: () => child, rootDir: root, runtimeLifecycle: h.runtime });
    const job = runner.scanFrameQuality({ frames: iterator, signal: external.signal,
      onResult: () => pending === 'consumer' ? block.promise : undefined });
    const failure = expect(job).rejects.toThrow('aborted');
    await tick();
    child.stdout.write(JSON.stringify({ id: '1', status: 'measured', reason: null, out_of_focus: false,
      metrics: { brightness_mean: 100, condensation_pct: 0, detail_score: 10, focus_score: 20, saturation_mean: 0, underexposed_pixel_pct: 10 } }) + '\n');
    await tick();
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    external.abort(); child.emit('close', null); await tick();
    expect(done.settled).toBe(false);
    block.resolve({ done: true }); await failure;
    expect(iterator.return).toHaveBeenCalled(); expect((await shutdown).status).toBe('drained');
  });

  test('quality handles an already-aborted caller without spawning', async () => {
    const h = lifecycle(), spawn = jest.fn(), controller = new AbortController(); controller.abort();
    const runner = createTimelapseQualityRunner({ spawn, rootDir: root, runtimeLifecycle: h.runtime });
    await expect(runner.scanFrameQuality({ frames: ['/frame'], signal: controller.signal })).rejects.toThrow('aborted');
    expect(spawn).not.toHaveBeenCalled(); expect((await h.runtime.shutdown('test')).status).toBe('drained');
  });

  test.each(['cancel', 'stderr', 'error'])('thumbnail subprocess waits for close: %s', async mode => {
    const h = lifecycle(), child = childProcess();
    const run = createThumbnailWorker({ spawn: () => child, python: '/usr/bin/python3', workerPath: '/synthetic.py',
      limits: { outputBytes: 8192, stderrBytes: 10 }, runtimeLifecycle: h.runtime });
    const job = run(Buffer.from('source'));
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    if (mode === 'cancel') h.cancel();
    if (mode === 'stderr') child.stderr.write('x'.repeat(11));
    if (mode === 'error') child.emit('error', new Error('synthetic'));
    await tick(); expect(done.settled).toBe(false);
    child.emit('close', null);
    expect((await job).state).toBe(mode === 'cancel' ? 'rejected' : 'failed');
    expect((await shutdown).status).toBe('drained');
  });

  test.each(['active', 'verification', 'queued', 'already-aborted'])('thumbnail service owns %s through source cleanup', async mode => {
    const h = lifecycle(), child = childProcess(), cleanup = gate(), verification = gate();
    const service = createMediaThumbnails({ fs, path, spawn: () => child, cacheRoot: path.join(root, 'cache'), runtimeLifecycle: h.runtime });
    const source = { size: 3, identity: { ino: 1 }, stream: Readable.from([Buffer.from('jpg')]),
      verify: () => verification.promise, close: jest.fn(() => cleanup.promise) };
    const controller = new AbortController(); if (mode === 'already-aborted') controller.abort();
    const args = { scopeKey: 'real', sourceKind: 'camera', variant: 'timeline', source, signal: controller.signal };
    const job = service.getThumbnail(args);
    await tick();
    let queued;
    if (mode === 'queued') queued = service.getThumbnail({ ...args, source: { ...source, stream: Readable.from(['jpg']), close: jest.fn() } });
    if (mode === 'verification') { child.stdout.write(jpeg); child.emit('close', 0); await tick(); }
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown); h.cancel();
    if (mode !== 'verification' && mode !== 'already-aborted') child.emit('close', null);
    await tick(); expect(done.settled).toBe(false);
    verification.resolve(true); cleanup.resolve();
    expect((await job).state).toBe('rejected');
    if (queued) expect((await queued).state).toBe('rejected');
    expect((await shutdown).status).toBe('drained');
    const rejectedSource = { close: jest.fn() };
    expect((await service.getThumbnail({ source: rejectedSource })).state).toBe('rejected');
    expect(rejectedSource.close).toHaveBeenCalled();
  });

  test('thumbnail ownership propagates unexpected lifecycle failures', async () => {
    const h = lifecycle();
    const service = createMediaThumbnails({ fs, path, cacheRoot: path.join(root, 'cache'),
      runtimeLifecycle: { ...h.runtime, run: () => { throw new Error('ownership failed'); } } });
    await expect(service.getThumbnail({})).rejects.toThrow('ownership failed');
    await h.runtime.shutdown('test');
  });

  test.each(['none', 'active', 'already-aborted'])('timelapse service selection/staging lifecycle signal: %s', async mode => {
    const h = lifecycle(), controller = new AbortController(), scan = gate();
    const framesRoot = path.join(root, 'frames'), observations = path.join(root, 'observations');
    const day = path.join(framesRoot, '2026/03/01'); fs.mkdirSync(day, { recursive: true });
    fs.mkdirSync(observations);
    const photo = path.join(day, 'cam_20260301120000.jpg'); fs.writeFileSync(photo, 'synthetic');
    const tPaths = { terrariumId: 'arbitrary-camera', observationsDir: observations, terrarium: { camera_prefix: 'cam' } };
    const cleanup = jest.fn(); let signal;
    const service = createTimelapseService({ fs, path, timelapseDir: framesRoot, isWithinPath, runtimeLifecycle: h.runtime,
      getTerrariumPaths: () => tPaths,
      loadRegistry: () => ({ terrariums: [{ id: 'arbitrary-camera', camera_prefix: 'cam' }] }),
      skippedTimelapseImageCache: new Map(), observationJsonlPath: (dir, date) => path.join(dir, `${date}-observations.jsonl`),
      scanFrameQuality: async options => {
        signal = options.signal; await scan.promise;
        for (const frame of options.frames) await options.onResult({ status: 'measured', out_of_focus: false, metrics: { underexposed_pixel_pct: 0 } }, frame);
      }, stageFrames: async frames => ({ photos: frames.map(frame => frame.path), cleanup }) });
    if (mode === 'already-aborted') controller.abort();
    const job = mode === 'none' ? service.prepareRenderFrames(tPaths) : service.selectRenderFrames(tPaths, { signal: controller.signal });
    const failure = mode === 'none' ? null : expect(job).rejects.toThrow('aborted');
    await tick();
    const shutdown = h.runtime.shutdown('test');
    if (mode === 'active') { h.cancel(); expect(signal.aborted).toBe(true); controller.abort(); }
    scan.resolve();
    if (failure) await failure;
    else { const result = await job; expect(result.encodingPhotos).toEqual([photo]); result.cleanup(); }
    expect((await shutdown).status).toBe('drained');
  });

  test.each(['cancel', 'timeout', 'stderr', 'stdout', 'error', 'stdout-error', 'stderr-error', 'success', 'spawn'])('upload EXIF handles %s without releasing a live child', async mode => {
    const h = lifecycle(), child = childProcess(); let timeout;
    const service = createUploadsService({ fs, path, runtimeLifecycle: h.runtime,
      spawn: () => { if (mode === 'spawn') throw new Error('synthetic'); return child; },
      setTimeout: fn => { timeout = fn; }, clearTimeout: jest.fn() });
    const job = service.getExifTakenDate('/synthetic.jpg');
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    if (mode === 'cancel') h.cancel();
    if (mode === 'timeout') timeout();
    if (mode === 'stderr') child.stderr.write('x'.repeat(8193));
    if (mode === 'stdout') { child.stdout.write('x'.repeat(8193)); child.stdout.write('ignored'); }
    if (mode === 'error') { child.emit('error', new Error('synthetic')); child.emit('error', new Error('again')); }
    if (mode === 'stdout-error') child.stdout.emit('error', new Error('synthetic'));
    if (mode === 'stderr-error') child.stderr.emit('error', new Error('synthetic'));
    if (mode === 'success') { child.stderr.write('small'); child.stdout.write('2026:03:01 12:00:00|+00:00'); }
    if (mode !== 'spawn') {
      await tick(); expect(done.settled).toBe(false);
      child.emit('close', 0);
    }
    expect(await job).toEqual(mode === 'success' ? new Date('2026-03-01T12:00:00Z') : null);
    expect((await shutdown).status).toBe('drained');
  });

  test.each(['cancel', 'error', 'success', 'stubborn', 'cleanup-failure', 'cleanup-retry', 'spawn-cancel'])('accepted HTTP render survives response close and owns FFmpeg/cleanup: %s', async mode => {
    const h = lifecycle(), child = childProcess(), prepared = gate(), cleanup = gate();
    const original = path.join(root, 'original.jpg'), output = path.join(root, 'timelapse.mp4');
    fs.writeFileSync(original, 'original frame'); fs.writeFileSync(output, 'previous video');
    const state = { status: 'idle' }, spawn = jest.fn(() => child);
    if (mode === 'spawn-cancel') spawn.mockImplementation(() => { h.cancel(); return child; });
    const helpers = createTimelapseService({ fs, path });
    const app = express(); app.use(express.json());
    app.use((req, res, next) => { req.tPaths = { terrariumId: scope.terrariumId }; next(); });
    const io = Object.create(fs);
    let scratchAttempts = 0;
    io.rmSync = (...args) => {
      if (mode === 'cleanup-failure' || (mode === 'cleanup-retry' && ++scratchAttempts === 1)) throw new Error('scratch busy');
      return fs.rmSync(...args);
    };
    app.use(createTimelapseRouter({ fs: io, path, spawn, runtimeLifecycle: h.runtime,
      createScratchDirectory: () => fs.mkdtempSync(path.join(root, 'scratch-')),
      prepareRenderFrames: () => prepared.promise, getRenderState: () => state,
      parseClockToMinutes: helpers.parseClockToMinutes, buildFfmpegConcatList: helpers.buildFfmpegConcatList,
      allPhotosFrameDurationSeconds: 0.1, timelapseOutputFps: 30, timelapseImageUrl: () => '/poster',
      getTerrariumTimelapseVideoPath: () => output, getTerrariumTimelapseVideoUrl: () => '/video',
      logger: { log: jest.fn(), error: jest.fn() } }));
    expect((await request(app).post('/api/timelapse/render').send({})).status).toBe(200);
    expect(state.phase).toBe('preparing');
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    expect((await request(app).post('/api/timelapse/render').send({})).status).toBe(503);
    prepared.resolve({ photos: [original], encodingPhotos: ['/synthetic-staged.jpg'], quality: {}, cleanup: async () => {
      await cleanup.promise; if (mode === 'cleanup-failure') throw new Error('staging busy');
    } });
    await tick(); expect(state.phase).toBe('encoding');
    const temporary = spawn.mock.calls[0][1].at(-1); fs.writeFileSync(temporary, 'new video');
    if (mode === 'cancel' || mode === 'stubborn') { h.cancel(); expect(child.kill).toHaveBeenCalledWith('SIGKILL'); }
    if (mode === 'error') child.emit('error', new Error('synthetic'));
    await tick(); expect(done.settled).toBe(false); expect(fs.existsSync(temporary)).toBe(true);
    if (mode === 'stubborn') { h.expire(); expect((await shutdown).status).toBe('timed_out'); }
    closeEncodeSuccess(child, spawn); await tick();
    expect(fs.readFileSync(output, 'utf8')).toBe(['success', 'cleanup-failure', 'cleanup-retry'].includes(mode) ? 'new video' : 'previous video');
    if (mode !== 'stubborn') expect(done.settled).toBe(false);
    cleanup.resolve(); await tick();
    if (mode !== 'stubborn') expect((await shutdown).status).toBe(mode === 'cleanup-failure' ? 'failed' : 'drained');
    expect(fs.readFileSync(original, 'utf8')).toBe('original frame');
    if (mode !== 'cleanup-failure') expect(fs.readdirSync(root).sort()).toEqual(['original.jpg', 'timelapse.mp4']);
  });

  test.each(['retry', 'refused'])('render lifecycle cleanup retry and reservation failure: %s', async mode => {
    const h = lifecycle(), state = { status: 'idle' };
    const cleanup = jest.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    const runtimeLifecycle = mode === 'refused' ? { ...h.runtime, run: () => Promise.reject(new Error('reservation failed')) } : h.runtime;
    const router = createTimelapseRouter({ fs, path, runtimeLifecycle, getRenderState: () => state,
      parseClockToMinutes: () => null, getTerrariumTimelapseVideoPath: () => path.join(root, 'video.mp4'),
      getTerrariumTimelapseVideoUrl: () => '/video', logger: { log: jest.fn(), error: jest.fn() },
      prepareRenderFrames: async () => ({ photos: [], quality: {}, cleanup }) });
    const handler = router.stack.find(layer => layer.route?.path === '/api/timelapse/render').route.stack[0].handle;
    handler({ tPaths: { terrariumId: 'arbitrary' }, body: {} }, { json: jest.fn() }); await tick();
    expect(state.status).toBe('error');
    expect((await h.runtime.shutdown('test')).status).toBe('drained');
    if (mode === 'retry') expect(cleanup).toHaveBeenCalledTimes(2);
  });

  test('download reservation survives response disconnect until preparation actually finishes', async () => {
    const h = lifecycle(), preparation = gate(); let signal;
    const router = createTimelapseRouter({ fs, path, runtimeLifecycle: h.runtime, parseClockToMinutes: () => null,
      selectRenderFrames: (_, options) => { signal = options.signal; return preparation.promise; },
      buildFfmpegConcatList: () => '', logger: { error: jest.fn() } });
    const route = router.stack.find(layer => layer.route?.path === '/api/timelapse-candidates/ffmpeg-list' &&
      layer.route.methods.get);
    expect(route).toBeDefined();
    const handler = route.route.stack[0].handle;
    const res = new EventEmitter(); res.setHeader = jest.fn(); res.send = jest.fn();
    const download = handler({ tPaths: {}, query: {} }, res);
    res.emit('close'); expect(signal.aborted).toBe(true);
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    h.cancel(); await tick(); expect(done.settled).toBe(false);
    preparation.resolve({ photos: [] }); await download;
    expect((await shutdown).status).toBe('drained');
  });

  test('upload route owns EXIF and commit after disconnect, not response lifetime', async () => {
    const h = lifecycle(), upload = gate(), commit = gate();
    const router = createUploadsRouter({ fs, path, runtimeLifecycle: h.runtime, routes: ['upload'], service: {},
      uploadSinglePhoto: (req, res, next) => next(),
      explicitTerrariumId: () => 'arbitrary',
      rejectUnresolvedTerrariumUpload: () => false, isLikelyJpeg: () => true,
      resolveUploadTakenDate: async () => { await upload.promise; return new Date('2026-03-01T12:00:00Z'); },
      commitWorkspaceUpload: () => commit.promise, logger: { error: jest.fn() } });
    const handler = router.stack[0].route.stack[1].handle;
    const req = { tPaths: { terrariumId: 'arbitrary', photosDir: root }, file: { path: '/staged' }, body: {} };
    const res = new EventEmitter(); res.json = jest.fn();
    req.cleanupTempUpload = jest.fn();
    res.on('close', req.cleanupTempUpload); res.on('finish', req.cleanupTempUpload);
    const next = jest.fn(); handler(req, res, next);
    res.emit('close');
    expect(req.cleanupTempUpload).not.toHaveBeenCalled();
    const shutdown = h.runtime.shutdown('test'), done = observed(shutdown);
    upload.resolve(); await tick(); expect(done.settled).toBe(false);
    const target = path.join(root, 'uploaded.jpg'); fs.writeFileSync(target, 'original');
    commit.resolve({ path: target, filename: 'uploaded.jpg' });
    expect((await shutdown).status).toBe('drained'); expect(next).not.toHaveBeenCalled();
    expect(req.cleanupTempUpload).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    handler(req, res, next); expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'RUNTIME_SHUTTING_DOWN' }));
  });

  test('upload storage errors release ownership and propagate to Express', async () => {
    const h = lifecycle(), next = jest.fn(), error = new Error('multipart failure');
    const router = createUploadsRouter({ fs, path, service: {}, routes: ['upload'], runtimeLifecycle: h.runtime,
      uploadSinglePhoto: (req, res, callback) => callback(), explicitTerrariumId: () => { throw error; } });
    router.stack[0].route.stack[1].handle({}, {}, next);
    await tick(); expect(next).toHaveBeenCalledWith(error);
    expect((await h.runtime.shutdown('test')).status).toBe('drained');
  });
});
