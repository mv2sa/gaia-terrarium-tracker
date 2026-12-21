'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createTimelapseRouter } = require('../routes/timelapse');
const { closeEncodeSuccess } = require('./helpers/timelapse-encoding-fixtures');
const { createTimelapseService } = require('../lib/services/timelapse');

const tick = () => new Promise(resolve => setImmediate(resolve));

describe('routes/timelapse.js stabilization contract', () => {
  let root;
  let outputPath;
  let state;
  let deps;
  let client;
  let child;
  let app;
  const arbitraryTerrariumId = 'enclosure-gamma-99';
  const tPaths = {
    terrariumId: arbitraryTerrariumId,
    timelapseOutputDir: '',
    terrarium: { camera_prefix: 'CamX' }
  };

  function createTestChild() {
    const proc = new EventEmitter();
    proc.kill = jest.fn(() => {
      setImmediate(() => proc.emit('close', -1));
    });
    proc.stderr = new PassThrough();
    proc.stdout = new PassThrough();
    return proc;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-stabilize-routes-'));
    outputPath = path.join(root, 'timelapse.mp4');
    fs.writeFileSync(outputPath, 'prior video bytes');
    tPaths.timelapseOutputDir = root;

    state = {
      status: 'idle',
      phase: null,
      outputPath,
      videoUrl: '/videos/timelapse.mp4',
      posterUrl: '/poster.jpg',
      stabilize: true,
      stabilization: null,
      renderPublished: false
    };

    const helpers = createTimelapseService({ fs, path });
    child = createTestChild();

    deps = {
      fs,
      path,
      createScratchDirectory: () => fs.mkdtempSync(path.join(root, 'scratch-')),
      spawn: jest.fn(() => child),
      selectRenderFrames: jest.fn(async () => ({
        photos: ['/photos/1.jpg', '/photos/2.jpg'],
        quality: { enabled: true, considered: 2, included: 2, unavailable: 0 }
      })),
      allPhotosFrameDurationSeconds: 0.1,
      timelapseOutputFps: 30,
      timelapseHdScaleFilter: 'scale=1920:-2',
      parseClockToMinutes: helpers.parseClockToMinutes,
      buildFfmpegConcatList: helpers.buildFfmpegConcatList,
      getRenderState: () => state,
      getTerrariumTimelapseVideoPath: jest.fn((_, fn = 'timelapse.mp4') => path.join(root, fn)),
      getTerrariumTimelapseVideoUrl: (_, fn = 'timelapse.mp4') => `/videos/${fn}`,
      timelapseImageUrl: (photo, id) => `/images?terrarium=${id}&frame=${encodeURIComponent(photo)}`,
      findLatestGeneratedTimelapseVideo: jest.fn(() => null),
      listGeneratedTimelapseVideos: () => fs.readdirSync(root).filter(name => name.endsWith('.mp4')).map(filename => ({
        filename, ...fs.statSync(path.join(root, filename))
      })),
      deleteGeneratedTimelapseVideo: jest.fn((_id, _fn) => ({ deleted: true })),
      dateFactory: () => new Date('2026-10-10T12:00:00Z'),
      logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn() }
    };

    deps.prepareRenderFrames = jest.fn(async (_scope, options = {}) => {
      const selected = await deps.selectRenderFrames(tPaths, options);
      if (typeof options.onProgress === 'function') {
        options.onProgress({ pct: 20, action: 'Stabilizing camera frames…', phase: 'stabilizing' });
      }
      if (options.stabilize === false) {
        return {
          ...selected,
          encodingPhotos: selected.photos.map((_, i) => `/staged/${i}.jpg`),
          cleanup: jest.fn(),
          stabilization: { status: 'off', alignedFrames: 0, retainedArea: 1 }
        };
      }
      return {
        ...selected,
        encodingPhotos: selected.photos.map((_, i) => `/aligned/${i}.jpg`),
        cleanup: jest.fn(),
        stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 0.94 },
        verifyEncodingPhotos: jest.fn(async () => {})
      };
    });

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.tPaths = tPaths;
      next();
    });
    app.use(createTimelapseRouter(deps));
    client = request(app);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('Option parsing and validation', () => {
    test.each([
      ['omitted', undefined, true],
      ['boolean true', true, true],
      ['string "true"', 'true', true],
      ['boolean false', false, false],
      ['string "false"', 'false', false]
    ])('parses stabilize %s to %s', async (_, val, expected) => {
      const body = val !== undefined ? { stabilize: val } : {};
      const res = await client.post('/api/timelapse/render').send(body);
      expect(res.status).toBe(200);
      expect(state.stabilize).toBe(expected);
      expect(deps.prepareRenderFrames).toHaveBeenCalledWith(
        tPaths,
        expect.objectContaining({ stabilize: expected })
      );
    });

    test.each([
      ['string "invalid"', 'invalid'],
      ['null', null],
      ['number 1', 1],
      ['number 0', 0],
      ['object {}', {}],
      ['array []', []]
    ])('rejects %s with 400 TIMELAPSE_STABILIZATION_INVALID', async (_desc, val) => {
      const res = await client.post('/api/timelapse/render').send({ stabilize: val });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        message: 'Stabilization must be true or false.',
        error: 'Stabilization must be true or false.',
        code: 'TIMELAPSE_STABILIZATION_INVALID'
      });
      expect(deps.prepareRenderFrames).not.toHaveBeenCalled();
    });

    test('rejects invalid stabilize with 400 before checking demo scope or busy state', async () => {
      const demoApp = express();
      demoApp.use(express.json());
      demoApp.use((req, _res, next) => { req.tPaths = { terrariumId: 'demo-preview', demo: true }; next(); });
      demoApp.use(createTimelapseRouter({ ...deps, isDemoTerrariumId: () => true }));
      expect((await request(demoApp).post('/api/timelapse/render').send({ stabilize: 'invalid' })).status).toBe(400);

      state.status = 'rendering';
      const resBusy = await client.post('/api/timelapse/render').send({ stabilize: 'invalid' });
      expect(resBusy.status).toBe(400);
      expect(resBusy.body.code).toBe('TIMELAPSE_STABILIZATION_INVALID');
    });
  });

  describe('Download endpoint and Off path execution', () => {
    test('candidates list demuxer does not accept or apply stabilize', async () => {
      const res = await client.get('/api/timelapse-candidates/ffmpeg-list?stabilize=false');
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain('ffmpeg_timelapse_list.txt');
      expect(deps.selectRenderFrames).toHaveBeenCalledWith(
        tPaths,
        expect.not.objectContaining({ stabilize: expect.anything() })
      );
    });

    test('renders with exact source frames when stabilize: false and records status off', async () => {
      const res = await client.post('/api/timelapse/render').send({ stabilize: false });
      expect(res.status).toBe(200);
      expect(state.status).toBe('rendering');
      expect(state.stabilize).toBe(false);

      const duringPoll = await client.get('/api/timelapse/render-status');
      expect(duringPoll.body.status).toBe('rendering');
      expect(duringPoll.body.stabilize).toBe(false);
      expect(duringPoll.body.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });

      await tick();
      expect(deps.spawn).toHaveBeenCalledTimes(1);

      const spawnArgs = deps.spawn.mock.calls[0][1];
      const listFile = spawnArgs[spawnArgs.indexOf('-i') + 1];
      expect(fs.readFileSync(listFile, 'utf8')).toContain('/staged/0.jpg');

      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'newly encoded off video');
      closeEncodeSuccess(child, deps.spawn);
      await tick();

      expect(state.status).toBe('idle');
      expect(state.stabilize).toBe(false);
      expect(state.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });

      const statusRes = await client.get('/api/timelapse/render-status');
      expect(statusRes.body.stabilize).toBe(false);
      expect(statusRes.body.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
      expect(statusRes.body.renderPublished).toBeUndefined();
    });
  });

  describe('Aligned path, verify calls, and defensive finalize', () => {
    test('awaits verifyEncodingPhotos before FFmpeg and before final rename on success', async () => {
      const verifyFn = jest.fn(async () => {});
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg', '/photos/2.jpg'],
        quality: { included: 2 },
        encodingPhotos: ['/aligned/0.jpg', '/aligned/1.jpg'],
        cleanup: jest.fn(),
        stabilization: { status: 'aligned', alignedFrames: 2, retainedArea: 0.92 },
        verifyEncodingPhotos: verifyFn
      });

      await client.post('/api/timelapse/render').send({ stabilize: true });
      await tick();

      expect(verifyFn).toHaveBeenCalledTimes(1);
      expect(deps.spawn).toHaveBeenCalledTimes(1);

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'newly aligned video');

      closeEncodeSuccess(child, deps.spawn);
      await tick();

      expect(verifyFn).toHaveBeenCalledTimes(2);
      expect(state.status).toBe('idle');
      expect(state.stabilization).toEqual({ status: 'aligned', alignedFrames: 2, retainedArea: 0.92 });
    });

    test('failure in verifyEncodingPhotos halts render and preserves prior video', async () => {
      const verifyFn = jest.fn().mockRejectedValueOnce(new Error('tampered frames before ffmpeg'));
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg'],
        quality: { included: 1 },
        encodingPhotos: ['/aligned/0.jpg'],
        cleanup: jest.fn(),
        stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 0.92 },
        verifyEncodingPhotos: verifyFn
      });

      await client.post('/api/timelapse/render').send({ stabilize: true });
      await tick();

      expect(verifyFn).toHaveBeenCalledTimes(1);
      expect(deps.spawn).not.toHaveBeenCalled();
      expect(state.status).toBe('error');
      expect(state.stabilization).toBeNull();
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('prior video bytes');
    });

    test('defensive finalize does not claim render failure if post-rename statSync throws', async () => {
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg'],
        quality: { included: 1 },
        encodingPhotos: ['/aligned/1.jpg'],
        cleanup: jest.fn(),
        stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 0.95 },
        verifyEncodingPhotos: async () => {}
      });

      const origStatSync = fs.statSync;
      const statSpy = jest.spyOn(fs, 'statSync').mockImplementation(p => {
        if (p === outputPath) throw new Error('EACCES on statSync after rename');
        return origStatSync.call(fs, p);
      });

      try {
        await client.post('/api/timelapse/render').send({});
        await tick();

        const spawnArgs = deps.spawn.mock.calls[0][1];
        fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'committed video content');
        closeEncodeSuccess(child, deps.spawn);
        await tick();

        expect(state.status).toBe('idle');
        expect(state.pct).toBe(100);
        expect(state.action).toBe('Timelapse generation complete.');
        expect(state.lastCompleted).toBeDefined();
        expect(state.stabilization).toBeNull();
        expect(state.stabilizationVideoIdentity).toBeNull();
      } finally {
        statSpy.mockRestore();
      }
    });
  });

  describe('Concurrency, Cleanup, and Route Regressions', () => {
    test('two POSTs with pending cleanup: one 200 and one 409 with exactly one cleanup retry call and one job', async () => {
      let resolveCleanup;
      const cleanupPromise = new Promise(resolve => { resolveCleanup = resolve; });
      let enteredRetry;
      const enteringRetry = new Promise(resolve => { enteredRetry = resolve; });
      let callCount = 0;
      const retryCleanup = jest.fn(async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error('prior cleanup failure');
        }
        enteredRetry();
        await cleanupPromise;
      });

      // Prior failed render sets pending cleanup
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: [], quality: {}, encodingPhotos: [], cleanup: retryCleanup
      });
      await client.post('/api/timelapse/render').send({});
      await tick();
      expect(state.status).toBe('error');

      // Next render will trigger pending cleanup retry
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg'],
        quality: { included: 1 },
        encodingPhotos: ['/staged/0.jpg'],
        cleanup: jest.fn()
      });

      const post1 = client.post('/api/timelapse/render').send({}).then(r => r, err => err);
      await enteringRetry;

      // POST #2 arrives while POST #1 is awaiting pending cleanup
      const post2 = await client.post('/api/timelapse/render').send({});
      expect(post2.status).toBe(409);
      expect(post2.body.message).toBe('Timelapse generation is already in progress.');

      // EXACTLY one cleanup retry call occurred
      expect(retryCleanup).toHaveBeenCalledTimes(2);

      resolveCleanup();
      const res1 = await post1;
      expect(res1.status).toBe(200);

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'output video');
      closeEncodeSuccess(child, deps.spawn);
      await tick();
    });

    test('early Cancel while pending cleanup prevents starting and does not hang Express next', async () => {
      let resolveCleanup;
      const cleanupPromise = new Promise(resolve => { resolveCleanup = resolve; });
      let enteredRetry;
      const enteringRetry = new Promise(resolve => { enteredRetry = resolve; });
      let callCount = 0;
      const retryCleanup = jest.fn(async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error('prior cleanup failure');
        }
        enteredRetry();
        await cleanupPromise;
      });

      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: [], quality: {}, encodingPhotos: [], cleanup: retryCleanup
      });
      await client.post('/api/timelapse/render').send({});
      await tick();
      expect(state.status).toBe('error');

      const postPromise = client.post('/api/timelapse/render').send({}).then(r => r, err => err);
      await enteringRetry;

      try {
        const cancelRes = await client.post('/api/timelapse/cancel').send({ renderId: state.renderId });
        expect(cancelRes.status).toBe(200);
        expect(cancelRes.body.message).toBe('Cancelling generation…');
        expect(state.renderActive).toBe(true);
      } finally { resolveCleanup(); }
      const postRes = await postPromise;
      expect(postRes.status).toBe(409);
      expect(state.renderActive).toBe(false);

      const nextRes = await client.post('/api/timelapse/render').send({});
      expect(nextRes.status).toBe(200);

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'output video');
      closeEncodeSuccess(child, deps.spawn);
      await tick();
    });

    test('published video with hanging cleanup: cancel returns already complete, leaves provenance identical, new post gets 409 until cleanup resolves', async () => {
      let resolveCleanup;
      const cleanupPromise = new Promise(resolve => { resolveCleanup = resolve; });
      const slowCleanup = jest.fn(async () => { await cleanupPromise; });

      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg'],
        quality: { included: 1 },
        encodingPhotos: ['/aligned/1.jpg'],
        cleanup: slowCleanup,
        stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 0.95 },
        verifyEncodingPhotos: async () => {}
      });

      await client.post('/api/timelapse/render').send({});
      await tick();

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'new video bytes');
      closeEncodeSuccess(child, deps.spawn);
      await tick();

      expect(state.status).toBe('idle');
      expect(state.action).toBe('Timelapse generation complete.');
      const initialCompleted = state.lastCompleted;
      expect(state.stabilization).toEqual({ status: 'aligned', alignedFrames: 1, retainedArea: 0.95 });

      // Cancel while cleanup is hanging
      const cancelRes = await client.post('/api/timelapse/cancel').send({ renderId: state.renderId });
      expect(cancelRes.status).toBe(200);
      expect(cancelRes.body.message).toBe('Timelapse generation is already complete.');

      expect(state.status).toBe('idle');
      expect(state.action).toBe('Timelapse generation complete.');
      expect(state.lastCompleted).toBe(initialCompleted);
      expect(state.stabilization).toEqual({ status: 'aligned', alignedFrames: 1, retainedArea: 0.95 });
      expect(fs.readFileSync(outputPath, 'utf8')).toBe('new video bytes');

      // New post blocked with 409 while cleanup hanging
      const blockedRes = await client.post('/api/timelapse/render').send({});
      expect(blockedRes.status).toBe(409);

      resolveCleanup();
      await tick();
      await tick();

      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg'],
        quality: { included: 1 },
        encodingPhotos: ['/photos/1.jpg'],
        cleanup: jest.fn()
      });
      const admittedRes = await client.post('/api/timelapse/render').send({});
      expect(admittedRes.status).toBe(200);
    });

    test('fresh new job resets renderPublished before pending cleanup await', async () => {
      state.renderPublished = true;
      let resolveCleanup;
      const cleanupPromise = new Promise(resolve => { resolveCleanup = resolve; });
      let enteredRetry;
      const enteringRetry = new Promise(resolve => { enteredRetry = resolve; });
      let callCount = 0;
      const slowCleanup = jest.fn(async () => {
        callCount++;
        if (callCount === 1) throw new Error('initial failure');
        enteredRetry();
        await cleanupPromise;
      });

      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: [], quality: {}, encodingPhotos: [], cleanup: slowCleanup
      });
      await client.post('/api/timelapse/render').send({});
      await tick();

      const postPromise = client.post('/api/timelapse/render').send({}).then(r => r, err => err);
      await enteringRetry;

      try {
        expect(state.renderPublished).toBe(false);
        const cancelRes = await client.post('/api/timelapse/cancel').send({ renderId: state.renderId });
        expect(cancelRes.body.message).toBe('Cancelling generation…');
        expect(state.renderActive).toBe(true);
      } finally { resolveCleanup(); }
      expect((await postPromise).status).toBe(409);
      expect(state.renderActive).toBe(false);
    });

    test('synchronous throw after await in render route passes error to Express next without unhandled hang', async () => {
      deps.getTerrariumTimelapseVideoPath.mockImplementationOnce(() => {
        throw new Error('Resolver path failure');
      });

      const res = await client.post('/api/timelapse/render').send({});
      expect(res.status).toBe(500);

      const res2 = await client.post('/api/timelapse/render').send({});
      expect(res2.status).toBe(200);
    });

    test('readonly public status does not expose internal renderPublished or stabilizationVideoIdentity', async () => {
      state.renderPublished = true;
      state.stabilizationVideoIdentity = `${outputPath}:1:2:3:4:5`;
      state.posterThumbnail = { url: '/thumb.jpg' };
      state.posterFrame = { relativePath: '1.jpg' };

      const res = await client.get('/api/timelapse/render-status');
      expect(res.status).toBe(200);
      expect(res.body.renderPublished).toBeUndefined();
      expect(res.body.stabilizationVideoIdentity).toBeUndefined();
      expect(res.body.posterFrame).toBeUndefined();
      expect(res.body.posterThumbnail).toBeUndefined();
    });

    test('onEncodeProgress does not update progress if controller was aborted or mismatched', async () => {
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg', '/photos/2.jpg'],
        quality: { included: 2 },
        encodingPhotos: ['/photos/1.jpg', '/photos/2.jpg'],
        cleanup: jest.fn()
      });

      await client.post('/api/timelapse/render').send({});
      await tick();

      expect(state.phase).toBe('encoding');
      expect(state.pct).toBe(40);

      // Abort controller
      await client.post('/api/timelapse/cancel').send({ renderId: state.renderId }).expect(200);
      expect(state.pct).toBe(0);

      // stdout chunk arrives after cancel
      child.stdout.write('frame= 10\n');
      await tick();
      expect(state.pct).toBe(0);

      child.emit('close', -1);
      await tick();
    });

    test('ignores progress callbacks if controller is aborted or does not match active job', async () => {
      let capturedOnProgress;
      deps.prepareRenderFrames.mockImplementationOnce(async (_scope, options) => {
        capturedOnProgress = options.onProgress;
        return {
          photos: ['/photos/1.jpg'],
          quality: { included: 1 },
          encodingPhotos: ['/photos/1.jpg'],
          cleanup: jest.fn()
        };
      });

      await client.post('/api/timelapse/render').send({});
      await tick();

      await client.post('/api/timelapse/cancel').send({ renderId: state.renderId }).expect(200);
      expect(state.action).toBe('Generation cancelled.');

      capturedOnProgress({ pct: 50, action: 'Stale action', phase: 'staging' });
      expect(state.action).toBe('Generation cancelled.');
      expect(state.pct).toBe(0);
    });

    test('onProgress accepts empty update and falls back to existing renderState values', async () => {
      deps.prepareRenderFrames.mockImplementationOnce(async (_scope, options) => {
        expect(state.pct).toBe(5);
        expect(state.action).toContain('photos');

        options.onProgress({});
        expect(state.pct).toBe(5);
        expect(state.action).toContain('photos');
        expect(state.phase).toBe('preparing');

        return {
          photos: ['/photos/1.jpg'],
          quality: { included: 1 },
          encodingPhotos: ['/photos/1.jpg'],
          cleanup: jest.fn()
        };
      });

      await client.post('/api/timelapse/render').send({});
      await tick();
    });

    test('onProgress ignores updates when terrarium controller was replaced or deleted', async () => {
      let capturedOnProgress;
      deps.prepareRenderFrames.mockImplementationOnce(async (_scope, options) => {
        capturedOnProgress = options.onProgress;
        return {
          photos: ['/photos/1.jpg'],
          quality: { included: 1 },
          encodingPhotos: ['/photos/1.jpg'],
          cleanup: jest.fn()
        };
      });

      await client.post('/api/timelapse/render').send({});
      await tick();

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'render output');
      closeEncodeSuccess(child, deps.spawn);
      await tick();

      expect(state.status).toBe('idle');
      expect(state.pct).toBe(100);

      capturedOnProgress({ pct: 20, action: 'Stale action', phase: 'staging' });
      expect(state.pct).toBe(100);
      expect(state.action).toBe('Timelapse generation complete.');
    });
  });

  describe('Video identity binding and deletion', () => {
    test('returns stabilization: null when output video identity changes or is deleted', async () => {
      deps.prepareRenderFrames.mockResolvedValueOnce({
        photos: ['/photos/1.jpg'],
        quality: { included: 1 },
        encodingPhotos: ['/aligned/1.jpg'],
        cleanup: jest.fn(),
        stabilization: { status: 'aligned', alignedFrames: 1, retainedArea: 0.95 },
        verifyEncodingPhotos: async () => {}
      });

      await client.post('/api/timelapse/render').send({});
      await tick();

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'fresh aligned video');
      closeEncodeSuccess(child, deps.spawn);
      await tick();

      const firstStatus = await client.get('/api/timelapse/render-status');
      expect(firstStatus.body.stabilization).toEqual({ status: 'aligned', alignedFrames: 1, retainedArea: 0.95 });

      fs.writeFileSync(outputPath, 'external modification to video file');
      const secondStatus = await client.get('/api/timelapse/render-status');
      expect(secondStatus.body.stabilization).toBeNull();

      fs.unlinkSync(outputPath);
      const thirdStatus = await client.get('/api/timelapse/render-status');
      expect(thirdStatus.body.videoExists).toBe(false);
      expect(thirdStatus.body.stabilization).toBeNull();
    });

    async function deleteListed(requester, filename) {
      const videos = (await requester.get('/api/timelapse/videos')).body.videos;
      const { version } = videos.find(video => video.filename === filename);
      expect(version).toMatch(/^[a-f0-9]{64}$/);
      return requester.delete(`/api/timelapse/videos/${filename}`).send({ version });
    }

    test('DELETE /api/timelapse/videos clears stabilization and video identity', async () => {
      deps.deleteGeneratedTimelapseVideo = jest.fn(() => ({ deleted: true }));
      state.outputPath = outputPath;
      state.stabilization = { status: 'aligned', alignedFrames: 2, retainedArea: 0.9 };
      state.stabilizationVideoIdentity = `${outputPath}:1:2:3:4:5`;

      const res = await deleteListed(client, path.basename(outputPath));
      expect(res.status).toBe(200);
      expect(state.outputPath).toBeNull();
      expect(state.videoUrl).toBeNull();
      expect(state.stabilization).toBeNull();
      expect(state.stabilizationVideoIdentity).toBeNull();
    });

    test('DELETE /api/timelapse/videos does not clear active renderState if deleted video is a different filename', async () => {
      deps.deleteGeneratedTimelapseVideo = jest.fn(() => ({ deleted: true }));
      state.outputPath = outputPath;
      state.videoUrl = '/videos/timelapse.mp4';
      state.stabilization = { status: 'aligned', alignedFrames: 2, retainedArea: 0.9 };
      state.stabilizationVideoIdentity = `${outputPath}:1:2:3:4:5`;

      fs.writeFileSync(path.join(root, 'timelapse_other.mp4'), 'second clip');
      const res = await deleteListed(client, 'timelapse_other.mp4');
      expect(res.status).toBe(200);
      expect(state.outputPath).toBe(outputPath);
      expect(state.videoUrl).toBe('/videos/timelapse.mp4');
      expect(state.stabilization).toEqual({ status: 'aligned', alignedFrames: 2, retainedArea: 0.9 });
      expect(state.stabilizationVideoIdentity).toBe(`${outputPath}:1:2:3:4:5`);
    });

    test('DELETE /api/timelapse/videos error handling branches', async () => {
      const mountDeleteApp = deleteFn => {
        const delApp = express();
        delApp.use(express.json());
        delApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
        delApp.use(createTimelapseRouter({ ...deps, deleteGeneratedTimelapseVideo: deleteFn }));
        return request(delApp);
      };

      expect((await mountDeleteApp(null).delete('/api/timelapse/videos/clip.mp4')).status).toBe(500);
      for (const [code, status] of [['TIMELAPSE_NOT_FOUND', 404], ['INVALID_TIMELAPSE_FILENAME', 400], ['UNSAFE_TIMELAPSE_PATH', 400], ['EIO', 500]]) {
        const failing = mountDeleteApp(() => { throw Object.assign(new Error('deletion failed'), { code }); });
        expect((await deleteListed(failing, 'timelapse.mp4')).status).toBe(status);
      }
    });
  });

  describe('Demo scope behavior', () => {
    function demoClient() {
      const demoApp = express();
      demoApp.use(express.json());
      demoApp.use((req, _res, next) => { req.tPaths = { terrariumId: 'demo-arcadia', demo: true }; next(); });
      demoApp.use(createTimelapseRouter({ ...deps, isDemoTerrariumId: id => id === 'demo-arcadia' }));
      return request(demoApp);
    }

    test('demo render-status reports bypassed unsupported_frames when default on', async () => {
      const res = await demoClient().get('/api/timelapse/render-status');
      expect(res.status).toBe(200);
      expect(res.body.stabilize).toBe(true);
      expect(res.body.stabilization).toEqual({
        status: 'bypassed', reason: 'unsupported_frames', alignedFrames: 0, retainedArea: 1
      });
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    test('demo render-status reports status: off when explicit stabilize: false is posted', async () => {
      const c = demoClient();
      expect((await c.post('/api/timelapse/render').send({ stabilize: false })).status).toBe(200);
      const res = await c.get('/api/timelapse/render-status');
      expect(res.status).toBe(200);
      expect(res.body.stabilize).toBe(false);
      expect(res.body.stabilization).toEqual({ status: 'off', alignedFrames: 0, retainedArea: 1 });
    });
  });

  describe('Lifecycle and Cancel edge cases', () => {
    test.each([
      ['idle', () => client, 'No timelapse generation in progress.'],
      ['demo', () => {
        const demoApp = express();
        demoApp.use((req, _res, next) => { req.tPaths = { terrariumId: 'demo-arcadia', demo: true }; next(); });
        demoApp.use(createTimelapseRouter({ ...deps, isDemoTerrariumId: id => id === 'demo-arcadia' }));
        return request(demoApp);
      }, 'Timelapse generation cancelled.']
    ])('POST /api/timelapse/cancel in %s mode returns expected message', async (_, getClient, msg) => {
      expect((await getClient().post('/api/timelapse/cancel').send({})).body.message).toBe(msg);
    });

    test('POST /api/timelapse/render returns 503 when runtimeLifecycle is not accepting', async () => {
      const shutdownApp = express();
      shutdownApp.use(express.json());
      shutdownApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      shutdownApp.use(createTimelapseRouter({
        ...deps,
        runtimeLifecycle: { isAccepting: () => false, registerCancellation: jest.fn(), registerResource: jest.fn() }
      }));

      const res = await request(shutdownApp).post('/api/timelapse/render').send({});
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('RUNTIME_SHUTTING_DOWN');
    });

    test('runtimeLifecycle.run failure clears controller and marks renderState error', async () => {
      const failApp = express();
      failApp.use(express.json());
      failApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      failApp.use(createTimelapseRouter({
        ...deps,
        runtimeLifecycle: {
          isAccepting: () => true,
          registerCancellation: jest.fn(),
          registerResource: jest.fn(),
          run: jest.fn(async () => { throw new Error('lifecycle failure'); })
        }
      }));

      const res = await request(failApp).post('/api/timelapse/render').send({});
      expect(res.status).toBe(200);
      await tick();
      await tick();

      expect(state.status).toBe('error');
      expect(state.stabilization).toBeNull();
      expect(state.stabilizationVideoIdentity).toBeNull();
    });

    test('runtimeLifecycle.run failure does not delete a newer controller if one was already registered', async () => {
      const failApp = express();
      failApp.use(express.json());
      failApp.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      failApp.use(createTimelapseRouter({
        ...deps,
        runtimeLifecycle: {
          isAccepting: () => true,
          registerCancellation: jest.fn(),
          registerResource: jest.fn(),
          run: jest.fn(async (name, fn) => {
            await fn();
            throw new Error('late lifecycle failure');
          })
        }
      }));

      const res = await request(failApp).post('/api/timelapse/render').send({});
      expect(res.status).toBe(200);
      await tick();

      const spawnArgs = deps.spawn.mock.calls[0][1];
      fs.writeFileSync(spawnArgs[spawnArgs.length - 1], 'render output');
      closeEncodeSuccess(child, deps.spawn);
      await tick();
      await tick();

      expect(state.status).toBe('error');
    });
  });
});
