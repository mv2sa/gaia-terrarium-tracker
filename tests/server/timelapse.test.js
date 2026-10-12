'use strict';

// Exercise the HTTP API with injected services/processes, independent of the
// composition root being retired by the EX01 integration lane.
const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createTimelapseRouter } = require('../../routes/timelapse');
const { createTimelapseService } = require('../../lib/services/timelapse');
const { createMediaOriginals } = require('../../lib/media-originals');
const { createTimelapseFrameStaging, frameStatIdentity } = require('../../lib/timelapse-frame-staging');
const { createTimelapseQualityRunner } = require('../../lib/timelapse-quality-runner');
const { spaciousStatfs } = require('../helpers/timelapse-test-space');

const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitForReadiness(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timelapse fixture did not reach readiness.')), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

describe('retained timelapse HTTP contract', () => {
  let root, outputPath, state, deps, client, child, app;
  const tPaths = { terrariumId: 'arbitrary-camera', terrarium: { camera_prefix: 'North' } };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-http-'));
    outputPath = path.join(root, 'timelapse.mp4');
    fs.writeFileSync(outputPath, 'prior video');
    state = { status: 'idle', outputPath, videoUrl: '/prior.mp4', posterUrl: '/prior.jpg' };
    const helpers = createTimelapseService({ fs, path });
    child = new EventEmitter();
    child.kill = jest.fn();
    child.stderr = new PassThrough();
    child.stdout = new PassThrough();
    deps = { fs, path, createScratchDirectory: () => fs.mkdtempSync(path.join(root, 'terrarium-timelapse-')),
      spawn: jest.fn(() => child),
      selectRenderFrames: jest.fn(async () => ({ photos: ['/frames/one.jpg', '/frames/two.jpg'],
        quality: { enabled: true, considered: 2, included: 2, unavailable: 0 } })),
      allPhotosFrameDurationSeconds: 0.1, timelapseOutputFps: 30,
      timelapseHdScaleFilter: 'scale=1920:-2',
      parseClockToMinutes: helpers.parseClockToMinutes,
      buildFfmpegConcatList: helpers.buildFfmpegConcatList,
      getRenderState: () => state,
      getTerrariumTimelapseVideoPath: jest.fn((_, filename = 'timelapse.mp4') => path.join(root, filename)),
      getTerrariumTimelapseVideoUrl: (_, filename = 'timelapse.mp4') => `/videos/${filename}`,
      timelapseImageUrl: (photo, id) => `/image?terrarium=${id}&frame=${encodeURIComponent(photo)}`,
      findLatestGeneratedTimelapseVideo: jest.fn(() => null),
      dateFactory: () => new Date('2026-06-18T12:00:00Z'),
      logger: { log: jest.fn(), error: jest.fn() } };
    deps.prepareRenderFrames = jest.fn(async (scope, options) => {
      const selected = await deps.selectRenderFrames(scope, options);
      if (typeof options?.onProgress === 'function') {
        options.onProgress({ pct: 50, action: 'working', phase: 'preparing' });
      }
      return { ...selected, encodingPhotos: selected.photos.map((_, i) => `/private-stage/${i}.jpg`), cleanup: jest.fn() };
    });
    app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.tPaths = tPaths; next(); });
    app.use(createTimelapseRouter(deps));
    client = request(app);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('candidate endpoint is gone and daily-best render requests ignore filter thresholds', async () => {
    expect((await client.get('/api/timelapse-candidates')).status).toBe(404);
    expect((await client.post('/api/timelapse/render').send({
      mode: 'daily-best',
      blurThreshold: 50,
      darkThreshold: 20,
      fogThreshold: 5,
      darkEnabled: false
    })).status).toBe(200);
    expect(deps.selectRenderFrames).toHaveBeenCalledWith(tPaths, expect.objectContaining({
      mode: 'daily-best',
      crossfade: true,
      range: { startDate: null, endDate: null, startMinute: null, endMinute: null }
    }));
    const callArgs = deps.selectRenderFrames.mock.calls[0][1];
    expect(callArgs.blurThreshold).toBeUndefined();
    expect(callArgs.darkFloor).toBeUndefined();
    expect(callArgs.fogThreshold).toBeUndefined();
    expect(callArgs.darkEnabled).toBeUndefined();
  });

  test('daily-best POST yields render state with darkEnabled, blurEnabled, fogEnabled all true', async () => {
    state.status = 'idle';
    state.darkEnabled = false;
    state.blurEnabled = false;
    state.fogEnabled = false;
    const res = await client.post('/api/timelapse/render').send({ mode: 'daily-best' });
    expect(res.status).toBe(200);
    expect(state.darkEnabled).toBe(true);
    expect(state.blurEnabled).toBe(true);
    expect(state.fogEnabled).toBe(true);
  });

  test('render rejects with 503 during runtime shutdown', async () => {
    let accepting = false;
    const shutdownApp = express();
    shutdownApp.use((req, res, next) => { req.tPaths = tPaths; next(); });
    shutdownApp.use(createTimelapseRouter({
      ...deps,
      runtimeLifecycle: {
        isAccepting: () => accepting,
        registerCancellation: jest.fn(),
        registerResource: jest.fn()
      }
    }));
    expect((await request(shutdownApp).post('/api/timelapse/render')).status).toBe(503);
  });

  test('busy before preparation awaits; duplicate 409 and prior video remains usable on failure', async () => {
    let reject;
    deps.selectRenderFrames.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
    expect((await client.post('/api/timelapse/render').send({})).status).toBe(200);
    expect(state).toMatchObject({ status: 'rendering', phase: 'preparing', outputPath, videoUrl: '/prior.mp4' });
    expect((await client.post('/api/timelapse/render').send({})).status).toBe(409);
    expect(deps.selectRenderFrames).toHaveBeenCalledTimes(1);
    const preparing = await client.get('/api/timelapse/render-status');
    expect(preparing.body).toMatchObject({ status: 'rendering', phase: 'preparing', videoExists: true, darkEnabled: true, blurEnabled: true, fogEnabled: true });
    const quality = { unavailable: 2, included: 0 };
    reject(Object.assign(new Error('All timelapse frames are unavailable.'), {
      quality, code: 'TIMELAPSE_FRAMES_UNAVAILABLE'
    }));
    await tick();
    expect(state).toMatchObject({ status: 'error', phase: null, quality, videoUrl: '/prior.mp4' });
    expect(state.error).toBe('The camera photos for this period could not be read or are missing. The previous timelapse video was kept.');
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual(['timelapse.mp4']);
  });

  test('list and render use the same selector/range and legacy skipBlurry=false disables all filters', async () => {
    const query = '?mode=all&skipBlurry=false&startDate=2026-06-01&endDate=2026-06-18&startTime=08:30&endTime=17:00';
    const list = await client.get('/api/timelapse-candidates/ffmpeg-list' + query);
    expect(list.status).toBe(200);
    expect(list.headers['content-disposition']).toContain('ffmpeg_timelapse_list.txt');
    await client.post('/api/timelapse/render').send({ mode: 'all', skipBlurry: false,
      condensationThreshold: 25,
      startDate: '2026-06-01', endDate: '2026-06-18', startTime: '08:30', endTime: '17:00' });
    expect(deps.selectRenderFrames.mock.calls[0][0]).toBe(tPaths);
    expect(deps.selectRenderFrames.mock.calls[0][1]).toMatchObject({
      mode: 'all', darkEnabled: false, blurEnabled: false, fogEnabled: false, fogThreshold: 8,
      range: { startDate: '2026-06-01', endDate: '2026-06-18', startMinute: 510, endMinute: 1020 }
    });
    expect(deps.selectRenderFrames.mock.calls[1][1]).toMatchObject({
      mode: 'all', darkEnabled: false, blurEnabled: false, fogEnabled: false, fogThreshold: 8,
      range: { startDate: '2026-06-01', endDate: '2026-06-18', startMinute: 510, endMinute: 1020 }
    });
    const args = deps.spawn.mock.calls[0][1];
    const encodingList = fs.readFileSync(args[args.indexOf('-i') + 1], 'utf8');
    expect(encodingList).toContain('/private-stage/0.jpg');
    expect(encodingList).not.toContain('/frames/one.jpg');
    expect(list.text).not.toContain('/private-stage');
    expect(args[args.indexOf('-vf') + 1]).toBe('deflicker=s=2:m=am, format=yuv420p');
    expect(args).toContain('-maxrate');
    expect(state.phase).toBe('encoding');
    fs.writeFileSync(args[args.length - 1], 'new video');
    child.stdout.write('frame= 5\n');
    await tick();
    expect(state.action).toContain('Encoding video with FFmpeg');
    child.emit('close', 0);
    await tick();
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('new video');
    expect(state).toMatchObject({ status: 'idle', phase: null, lastCompleted: '2026-06-18T12:00:00.000Z' });
    expect(fs.readdirSync(root)).toEqual(['timelapse.mp4']);
  });

  test('dated output, HD downscale and one-frame filter publish independently', async () => {
    deps.selectRenderFrames.mockResolvedValue({ photos: ['/frame.jpg'], quality: { included: 1 } });
    const response = await client.post('/api/timelapse/render').send({ output: 'dated', downscaleHd: true });
    expect(response.body.videoUrl).toBe('/videos/timelapse_2026-06-18.mp4');
    const args = deps.spawn.mock.calls[0][1];
    expect(args[args.indexOf('-vf') + 1]).toBe('scale=1920:-2, format=yuv420p');
    expect(args).not.toContain('-maxrate');
    fs.writeFileSync(args[args.length - 1], 'dated video');
    child.emit('close', 0);
    await tick();
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
    expect(fs.readFileSync(path.join(root, 'timelapse_2026-06-18.mp4'), 'utf8')).toBe('dated video');
  });

  test('maps slider sensitivity values to high and low ceilings and defaults crossfade', async () => {
    deps.selectRenderFrames.mockResolvedValue({ photos: ['/frame.jpg'], quality: { included: 1 } });

    // Boundary at 100
    await client.post('/api/timelapse/render').send({
      mode: 'all',
      blurThreshold: 100,
      darkThreshold: 100,
      condensationThreshold: 100,
      crossfade: true
    });
    expect(deps.selectRenderFrames).toHaveBeenCalledWith(tPaths, expect.objectContaining({
      mode: 'all',
      darkEnabled: true,
      blurEnabled: true,
      fogEnabled: true,
      blurThreshold: 400,
      darkFloor: 90,
      fogThreshold: 10.5,
      crossfade: true
    }));

    // Boundary at 0
    child.emit('close', 0);
    await tick();
    state.status = 'idle';
    await client.post('/api/timelapse/render').send({
      mode: 'all',
      blurThreshold: 0,
      darkThreshold: 0,
      condensationThreshold: 0,
      crossfade: false
    });
    expect(deps.selectRenderFrames).toHaveBeenCalledWith(tPaths, expect.objectContaining({
      mode: 'all',
      darkEnabled: true,
      blurEnabled: true,
      fogEnabled: true,
      blurThreshold: 0,
      darkFloor: 0,
      fogThreshold: 5.0,
      crossfade: false
    }));

    // Boundary at 25 and 35 with string / boolean switches
    child.emit('close', 0);
    await tick();
    state.status = 'idle';
    await client.post('/api/timelapse/render').send({
      mode: 'all',
      darkEnabled: false,
      blurEnabled: 'false',
      fogEnabled: 'true',
      blurThreshold: 35,
      darkThreshold: 35,
      condensationThreshold: 25,
      crossfade: false
    });
    expect(deps.selectRenderFrames).toHaveBeenCalledWith(tPaths, expect.objectContaining({
      mode: 'all',
      darkEnabled: false,
      blurEnabled: false,
      fogEnabled: true,
      blurThreshold: 120,
      darkFloor: 30,
      fogThreshold: 8.0,
      crossfade: false
    }));

    // Invalid / out-of-range fallback
    child.emit('close', 0);
    await tick();
    state.status = 'idle';
    await client.post('/api/timelapse/render').send({
      mode: 'all',
      blurThreshold: -5,
      darkThreshold: 150,
      condensationThreshold: -1,
      crossfade: true
    });
    expect(deps.selectRenderFrames).toHaveBeenCalledWith(tPaths, expect.objectContaining({
      mode: 'all',
      blurThreshold: 120,
      darkFloor: 30,
      fogThreshold: 8,
      crossfade: true
    }));
    child.emit('close', 0);
    await tick();
  });

  test.each(['empty', 'worker', 'spawn', 'ffmpeg', 'error-event', 'publish'])('%s failure does not overwrite the prior video', async failure => {
    if (failure === 'empty') deps.selectRenderFrames.mockResolvedValue({ photos: [], quality: { included: 0 } });
    if (failure === 'worker') deps.selectRenderFrames.mockRejectedValue(new Error('private/frame'));
    if (failure === 'spawn') deps.spawn.mockImplementation(() => { throw new Error('cannot spawn'); });
    await client.post('/api/timelapse/render').send({});
    if (['ffmpeg', 'error-event', 'publish'].includes(failure)) {
      const args = deps.spawn.mock.calls[0][1];
      if (failure !== 'publish') fs.writeFileSync(args[args.length - 1], 'incomplete');
      if (failure === 'error-event') {
        child.emit('error', new Error('process error'));
        expect(state.status).toBe('rendering');
        child.emit('close', -1);
      }
      else child.emit('close', failure === 'ffmpeg' ? 1 : 0);
      await tick();
    }
    expect(state.status).toBe('error');
    if (failure === 'empty') {
      expect(state.error).toBe('No camera photos were found matching the selected dates, times, and quality settings. (Note: continuous camera uploads on this server started on June 1, 2026).');
    } else expect(state.error).toBe('Timelapse preparation or encoding failed.');
    expect(state.error).not.toContain('private/frame');
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
    expect(fs.readdirSync(root)).toEqual(['timelapse.mp4']);
  });

  test('list failures fail closed with structured ownership errors or generic diagnostics', async () => {
    deps.selectRenderFrames.mockRejectedValue(new Error('/private/frame'));
    const unavailable = await client.get('/api/timelapse-candidates/ffmpeg-list');
    expect(unavailable.status).toBe(500);
    expect(unavailable.text).not.toContain('/private/frame');
    const error = Object.assign(new Error('Camera prefix required.'), {
      code: 'CAMERA_PREFIX_REQUIRED', cameraStatus: { status: 'configuration_error' }
    });
    deps.selectRenderFrames.mockRejectedValue(error);
    const ownership = await client.get('/api/timelapse-candidates/ffmpeg-list');
    expect(ownership.status).toBe(409);
    expect(ownership.body.code).toBe('CAMERA_PREFIX_REQUIRED');
  });

  test('shared scan busy is retryable for list downloads and preserves prior render video', async () => {
    deps.selectRenderFrames.mockRejectedValue(Object.assign(new Error('/private'), { code: 'TIMELAPSE_QUALITY_BUSY' }));
    const list = await client.get('/api/timelapse-candidates/ffmpeg-list');
    expect(list.status).toBe(503);
    expect(list.headers['retry-after']).toBe('1');
    expect(list.body).toMatchObject({ code: 'TIMELAPSE_QUALITY_BUSY', retryable: true });
    await client.post('/api/timelapse/render').send({});
    expect(state).toMatchObject({ status: 'error', error: 'Another timelapse is currently being prepared. Please wait a moment and try again.' });
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  test.each(['after-copy', 'before-copy', 'disk-full'])('real staging %s never feeds a replacement source to FFmpeg', async when => {
    const sourceDir = path.join(root, 'source'); fs.mkdirSync(sourceDir);
    const source = path.join(sourceDir, 'frame.jpg'); fs.writeFileSync(source, 'verified bytes');
    const parents = {};
    let current = sourceDir;
    while (!parents[current]) {
      const stat = fs.statSync(current); parents[current] = `${stat.dev}:${stat.ino}`;
      current = path.dirname(current);
    }
    const frame = { path: source, identity: frameStatIdentity(fs.statSync(source)), parents };
    const writeFailure = jest.fn(() => { throw new Error('ENOSPC'); });
    const impl = { ...fs, statfsSync: spaciousStatfs, ...(when === 'disk-full' ? { writeSync: writeFailure } : {}) };
    const { stageFrames } = createTimelapseFrameStaging({ fs: impl, path, stagingRoot: root });
    let clean;
    let ready;
    const readiness = new Promise(resolve => { ready = resolve; });
    deps.spawn.mockImplementation((_command, args) => { ready({ args }); return child; });
    deps.prepareRenderFrames.mockImplementation(async () => {
      try {
      if (when === 'before-copy') { fs.unlinkSync(source); fs.symlinkSync('/etc/passwd', source); }
      const staged = await stageFrames([frame]); clean = staged.cleanup;
      fs.renameSync(sourceDir, path.join(root, 'old-source'));
      fs.mkdirSync(sourceDir); fs.writeFileSync(source, 'FORBIDDEN');
      return { photos: [source], encodingPhotos: staged.photos, quality: { included: 1 }, cleanup: clean };
      } catch (error) {
        ready({ error });
        throw error;
      }
    });
    await client.post('/api/timelapse/render').send({});
    const prepared = await waitForReadiness(readiness);
    if (when === 'after-copy') {
      expect(prepared.error).toBeUndefined();
      expect(deps.spawn).toHaveBeenCalledTimes(1);
      const { args } = prepared;
      const list = fs.readFileSync(args[args.indexOf('-i') + 1], 'utf8');
      expect(list).not.toContain(source);
      const stagedPath = list.split('\n')[0].slice(6, -1);
      expect(fs.readFileSync(stagedPath, 'utf8')).toBe('verified bytes');
      child.emit('close', 1); await tick();
      expect(fs.existsSync(stagedPath)).toBe(false);
    } else {
      if (when === 'disk-full') {
        expect(prepared.error.message).toBe('ENOSPC');
        expect(writeFailure).toHaveBeenCalled();
      } else expect(prepared.error.code).toBe('ELOOP');
      expect(deps.spawn).not.toHaveBeenCalled();
      await tick();
    }
    expect(state.status).toBe('error');
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
    expect(fs.readdirSync(root).filter(name => name.startsWith('timelapse-frames-'))).toEqual([]);
  });

  test('staging cleanup error is contained rather than an unhandled background rejection', async () => {
    deps.prepareRenderFrames.mockResolvedValue({ photos: [], quality: {}, encodingPhotos: [],
      cleanup: () => { throw new Error('/private'); } });
    await client.post('/api/timelapse/render').send({});
    expect(deps.logger.error).toHaveBeenCalledWith('Timelapse staging cleanup failed.');
    expect(state.status).toBe('error');
    expect((await client.post('/api/timelapse/render').send({})).status).toBe(503);
  });

  test.each(['TIMELAPSE_STAGING_LIMIT', 'TIMELAPSE_STAGING_SPACE', 'TIMELAPSE_STAGING_ISOLATION'])('controlled %s preserves originals and previous video', async code => {
    deps.prepareRenderFrames.mockRejectedValue(Object.assign(new Error('/private/source'), { code }));
    await client.post('/api/timelapse/render').send({});
    expect(state.error).toBe(code === 'TIMELAPSE_STAGING_ISOLATION'
      ? 'Timelapse scratch storage is unsafe or unavailable. Check the runtime scratch configuration.'
      : code === 'TIMELAPSE_STAGING_LIMIT'
        ? 'The selected date range contains too many photos to compile at once. Try narrowing the date range or selecting fewer hours per day.'
        : 'Server storage is running low and cannot safely prepare this video. Please choose a narrower date range or free up space on the server.');
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
  });

  test('failed preparation cleanup is retried before accepting the next render', async () => {
    const cleanup = jest.fn().mockImplementationOnce(() => { throw new Error('remove'); }).mockImplementation(() => {});
    deps.prepareRenderFrames.mockRejectedValueOnce(Object.assign(new Error('space'), { code: 'TIMELAPSE_STAGING_SPACE', cleanup }));
    await client.post('/api/timelapse/render').send({});
    expect(cleanup).toHaveBeenCalledTimes(1);
    deps.prepareRenderFrames.mockResolvedValueOnce({ photos: [], encodingPhotos: [], quality: {} });
    expect((await client.post('/api/timelapse/render').send({})).status).toBe(200);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
  });

  test('list requests across enclosures and renders contend for the same actual runner without queueing', async () => {
    const scopedApp = express();
    scopedApp.use(express.json());
    scopedApp.use((req, _res, next) => { req.tPaths = { ...tPaths, terrariumId: req.query.terrarium }; next(); });
    scopedApp.use(createTimelapseRouter(deps));
    const scopedClient = request(scopedApp);
    const worker = new EventEmitter();
    worker.stdin = new PassThrough(); worker.stdout = new PassThrough(); worker.stderr = new PassThrough();
    worker.kill = jest.fn();
    let ready;
    const readiness = new Promise(resolve => { ready = resolve; });
    const spawn = jest.fn(() => { ready(); return worker; });
    const { scanFrameQuality } = createTimelapseQualityRunner({ spawn, rootDir: root });
    deps.selectRenderFrames.mockImplementation(async () => {
      await scanFrameQuality({ frames: ['/synthetic/frame'], onResult: jest.fn() });
      return { photos: [], quality: {} };
    });
    const first = scopedClient.get('/api/timelapse-candidates/ffmpeg-list?terrarium=one').then(value => value);
    await waitForReadiness(readiness);
    for (const scope of ['one', 'two']) {
      const busy = await scopedClient.get(`/api/timelapse-candidates/ffmpeg-list?terrarium=${scope}`);
      expect(busy.status).toBe(503); expect(busy.headers['retry-after']).toBe('1');
    }
    await scopedClient.post('/api/timelapse/render?terrarium=three').send({});
    expect(deps.selectRenderFrames.mock.calls.map(([scope]) => scope.terrariumId)).toEqual(['one', 'one', 'two', 'three']);
    expect(state.error).toBe('Another timelapse is currently being prepared. Please wait a moment and try again.');
    expect(spawn).toHaveBeenCalledTimes(1);
    worker.emit('close', 2);
    expect((await first).status).toBe(500);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video');
  });

  test('bodyless render and a newly created output directory retain the default all-frame mode', async () => {
    const destination = path.join(root, 'new-output', 'timelapse.mp4');
    deps.getTerrariumTimelapseVideoPath.mockReturnValue(destination);
    const response = await client.post('/api/timelapse/render');
    expect(response.status).toBe(200);
    expect(fs.statSync(path.dirname(destination)).isDirectory()).toBe(true);
    const args = deps.spawn.mock.calls[0][1];
    fs.writeFileSync(args[args.length - 1], 'new video');
    child.emit('close', 0);
    await tick();
    expect(state.status).toBe('idle');
  });

  test('status falls back to the configured output path, then discovers latest published output', async () => {
    delete state.outputPath;
    const fallback = await client.get('/api/timelapse/render-status');
    expect(fallback.body.videoExists).toBe(true);
    expect(deps.getTerrariumTimelapseVideoPath).toHaveBeenCalledWith(tPaths.terrariumId);
    deps.findLatestGeneratedTimelapseVideo.mockReturnValue({ outputPath, videoUrl: '/latest.mp4' });
    const latest = await client.get('/api/timelapse/render-status');
    expect(latest.body).toMatchObject({ outputPath, videoUrl: '/latest.mp4', videoExists: true });
  });

  test('router accepts an absent body when mounted without a JSON body parser', async () => {
    const unparsed = express();
    unparsed.use((req, res, next) => { req.tPaths = tPaths; next(); });
    unparsed.use(createTimelapseRouter(deps));
    deps.selectRenderFrames.mockResolvedValue({ photos: [], quality: { included: 0 } });
    expect((await request(unparsed).post('/api/timelapse/render')).status).toBe(200);
    expect(deps.selectRenderFrames).toHaveBeenCalledWith(tPaths, expect.objectContaining({
      darkEnabled: true, blurEnabled: true, fogEnabled: true, range: { startDate: null, endDate: null, startMinute: null, endMinute: null }
    }));
  });

  test('disconnecting a list download aborts the outstanding quality scan', async () => {
    let entered;
    let aborted;
    const entering = new Promise(resolve => { entered = resolve; });
    const aborting = new Promise(resolve => { aborted = resolve; });
    deps.selectRenderFrames.mockImplementation((_, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted(); reject(new Error('aborted'));
      }, { once: true });
      entered();
    }));
    const server = app.listen(0);
    await new Promise(resolve => server.once('listening', resolve));
    const download = http.get({ port: server.address().port, path: '/api/timelapse-candidates/ffmpeg-list' });
    download.on('error', () => {});
    try {
      await entering;
      download.destroy();
      await aborting;
      await tick();
      expect(deps.spawn).not.toHaveBeenCalled();
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });

  test('runtimeLifecycle cancellation and resource cleanup handlers execute', async () => {
    let cancelHandler;
    let resourceHandler;
    const runtimeLifecycle = {
      isAccepting: () => true,
      registerCancellation: (name, fn) => { if (name === 'timelapse-renders') cancelHandler = fn; },
      registerResource: (name, fn) => { if (name === 'timelapse-cleanup') resourceHandler = fn; },
      run: jest.fn(async (_name, fn) => fn())
    };
    const lcApp = express();
    lcApp.use(express.json());
    lcApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    lcApp.use(createTimelapseRouter({ ...deps, runtimeLifecycle }));
    const lcClient = request(lcApp);

    await lcClient.post('/api/timelapse/render').send({});
    expect(typeof cancelHandler).toBe('function');
    expect(typeof resourceHandler).toBe('function');
    cancelHandler();
    await resourceHandler();

    // Reset state for failApp test
    state.status = 'idle';
    const failRuntimeLifecycle = {
      isAccepting: () => true,
      registerCancellation: jest.fn(),
      registerResource: jest.fn(),
      run: jest.fn(async () => { throw new Error('lifecycle failure'); })
    };
    const failApp = express();
    failApp.use(express.json());
    failApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    failApp.use(createTimelapseRouter({ ...deps, runtimeLifecycle: failRuntimeLifecycle }));
    const failRes = await request(failApp).post('/api/timelapse/render').send({});
    expect(failRes.status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(state.status).toBe('error');
  });

  test('scratch cleanup error adds to pending cleanup set', async () => {
    state.status = 'idle';
    const rmFail = jest.fn(() => { throw new Error('rm error'); });
    const brokenFs = { ...fs, rmSync: rmFail };
    const failApp = express();
    failApp.use(express.json());
    failApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    failApp.use(createTimelapseRouter({ ...deps, fs: brokenFs }));
    const res = await request(failApp).post('/api/timelapse/render').send({});
    expect(res.status).toBe(200);
    await tick();
    child.emit('close', 0);
    await tick();
    expect(rmFail).toHaveBeenCalled();
  });

  test('POST /api/timelapse/cancel cancels active render and cleans up', async () => {
    state.status = 'idle';
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    app.use(createTimelapseRouter(deps));

    // Cancel when idle
    const idleCancel = await request(app).post('/api/timelapse/cancel').send({});
    expect(idleCancel.status).toBe(200);
    expect(idleCancel.body.message).toBe('No timelapse generation in progress.');

    // Start render
    const startRes = await request(app).post('/api/timelapse/render').send({});
    expect(startRes.status).toBe(200);
    expect(state.status).toBe('rendering');

    // Cancel while rendering
    const cancelRes = await request(app).post('/api/timelapse/cancel').send({});
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.message).toBe('Timelapse generation cancelled.');
    expect(state.status).toBe('idle');
    expect(state.action).toBe('Generation cancelled.');
  });

  test('POST /api/timelapse/cancel in demo mode returns success', async () => {
    const demoDeps = { ...deps, isDemoTerrariumId: () => true };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    app.use(createTimelapseRouter(demoDeps));
    const res = await request(app).post('/api/timelapse/cancel').send({});
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Timelapse generation cancelled.');
  });

  function posterApp({ issue, references = { issue }, resolveScope = () => ({ key: 'real', generation: 1, id: 'arbitrary-camera' }), frame: frameOption }) {
    const framesDir = path.join(root, 'poster-frames');
    fs.mkdirSync(framesDir, { recursive: true });
    const frame = frameOption || path.join(framesDir, 'one.jpg');
    if (!frameOption) fs.writeFileSync(frame, Buffer.from([255, 216, 255, 217]));
    const originals = createMediaOriginals({ fs, path });
    // normalizeTimelapseImagePath is deliberately not injected here so the router's own default
    // (`value => path.resolve(value)`) stays exercised as the production fallback.
    const posterDeps = { ...deps, timelapseDir: framesDir, originals, references, resolveScope };
    posterDeps.selectRenderFrames.mockResolvedValue({ photos: [frame], quality: { included: 1 } });
    posterDeps.prepareRenderFrames = jest.fn(async (scope, options) => {
      const selected = await posterDeps.selectRenderFrames(scope, options);
      return { ...selected, encodingPhotos: selected.photos.map((_, i) => `/private-stage/${i}.jpg`), cleanup: jest.fn() };
    });
    const poster = express();
    poster.use(express.json());
    poster.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    poster.use(createTimelapseRouter(posterDeps));
    return { poster, frame };
  }

  test('live render exposes a scoped poster thumbnail issued exactly once', async () => {
    const issue = jest.fn(() => ({ thumbnail_url: '/api/media/poster/thumbnail?terrarium=arbitrary-camera' }));
    const { poster, frame } = posterApp({ issue });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const status = await local.get('/api/timelapse/render-status');
    expect(status.body.posterUrl).toBe('/api/media/poster/thumbnail?terrarium=arbitrary-camera');
    // The internal frame identity and cached descriptor must never reach the client.
    expect(status.body.posterFrame).toBeUndefined();
    expect(status.body.posterThumbnail).toBeUndefined();
    expect(JSON.stringify(status.body)).not.toMatch(/"(?:ino|dev|ctimeMs|mtimeMs|posterFrame|posterThumbnail)"/);
    const second = await local.get('/api/timelapse/render-status');
    expect(second.body.posterUrl).toBe(status.body.posterUrl);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith({ key: 'real', generation: 1, id: 'arbitrary-camera' },
      expect.objectContaining({ kind: 'camera', relativePath: 'one.jpg' }));
    expect(frame).toBeTruthy();
  });

  test('poster thumbnail issuance failure keeps the full-resolution fallback', async () => {
    const issue = jest.fn(() => { throw new Error('issuance refused'); });
    const { poster, frame } = posterApp({ issue });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const status = await local.get('/api/timelapse/render-status');
    expect(status.body.posterUrl).toBe(`/image?terrarium=arbitrary-camera&frame=${encodeURIComponent(frame)}`);
    expect(issue).toHaveBeenCalled();
  });

  test('poster identity derivation failure keeps the full-resolution fallback', async () => {
    const issue = jest.fn();
    const outside = path.join(root, 'outside-poster.jpg');
    fs.writeFileSync(outside, Buffer.from([255, 216, 255, 217]));
    const { poster } = posterApp({ issue, frame: outside });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const status = await local.get('/api/timelapse/render-status');
    // The frame is outside the timelapse root, so no trusted identity can be derived: the poster
    // stays on the full-resolution URL and no reference is issued.
    expect(status.body.posterUrl).toBe(`/image?terrarium=arbitrary-camera&frame=${encodeURIComponent(outside)}`);
    expect(status.body.posterFrame).toBeUndefined();
    expect(issue).not.toHaveBeenCalled();
  });

  test('poster thumbnail is skipped and falls back when the scope cannot be resolved', async () => {
    const issue = jest.fn();
    const { poster, frame } = posterApp({ issue, resolveScope: () => { throw new Error('scope unavailable'); } });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const status = await local.get('/api/timelapse/render-status');
    expect(status.body.posterUrl).toBe(`/image?terrarium=arbitrary-camera&frame=${encodeURIComponent(frame)}`);
    expect(issue).not.toHaveBeenCalled();
  });

  test('poster thumbnail is skipped when no reference registry is wired', async () => {
    const issue = jest.fn();
    const { poster, frame } = posterApp({ issue, references: null });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const status = await local.get('/api/timelapse/render-status');
    expect(status.body.posterUrl).toBe(`/image?terrarium=arbitrary-camera&frame=${encodeURIComponent(frame)}`);
    expect(issue).not.toHaveBeenCalled();
  });

  test('poster thumbnail is skipped when no scope resolver is wired', async () => {
    const issue = jest.fn();
    const { poster, frame } = posterApp({ issue, resolveScope: null });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const status = await local.get('/api/timelapse/render-status');
    expect(status.body.posterUrl).toBe(`/image?terrarium=arbitrary-camera&frame=${encodeURIComponent(frame)}`);
    expect(issue).not.toHaveBeenCalled();
  });

  test('reissues a poster thumbnail once its reference lease is near expiry', async () => {
    let now = 1_000_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let count = 0;
      const issue = jest.fn(() => ({ thumbnail_url: `/api/media/poster/${++count}?terrarium=arbitrary-camera` }));
      const { poster } = posterApp({ issue });
      const local = request(poster);
      await local.post('/api/timelapse/render').send({});
      await tick();
      const first = await local.get('/api/timelapse/render-status');
      expect(first.body.posterUrl).toBe('/api/media/poster/1?terrarium=arbitrary-camera');
      // Advance past the 25-minute freshness bound: the cached reference is dropped and reissued
      // rather than pinned to an expired /api/media URL.
      now += 26 * 60 * 1000;
      const second = await local.get('/api/timelapse/render-status');
      expect(second.body.posterUrl).toBe('/api/media/poster/2?terrarium=arbitrary-camera');
      expect(issue).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('drops and reissues a poster thumbnail when the scope generation changes', async () => {
    let generation = 1;
    let count = 0;
    const issue = jest.fn(() => ({ thumbnail_url: `/api/media/poster/${++count}?terrarium=arbitrary-camera` }));
    const { poster } = posterApp({ issue, resolveScope: () => ({ key: 'real', generation, id: 'arbitrary-camera' }) });
    const local = request(poster);
    await local.post('/api/timelapse/render').send({});
    await tick();
    const first = await local.get('/api/timelapse/render-status');
    expect(first.body.posterUrl).toBe('/api/media/poster/1?terrarium=arbitrary-camera');
    // A revocation/publication bump changes the scope generation: the cached reference is no longer
    // valid, so it must be dropped and reissued rather than served from the old generation.
    generation = 2;
    const second = await local.get('/api/timelapse/render-status');
    expect(second.body.posterUrl).toBe('/api/media/poster/2?terrarium=arbitrary-camera');
    expect(issue).toHaveBeenCalledTimes(2);
  });
});
