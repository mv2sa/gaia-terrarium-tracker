'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createTimelapseRouter, cleanupRenderExecution } = require('../routes/timelapse');
const { createTimelapseService } = require('../lib/services/timelapse');

const tick = () => new Promise(resolve => setImmediate(resolve));

// Controller-ownership guards share the shape `terrariumControllers.get(id) === controller`.
// These tests drive the FALSE arm of that comparison: the map already owns a *different*
// (replacement) controller, so the guard must preserve the replacement and never delete it,
// while still releasing the superseded controller from the controllers set.
describe('routes/timelapse.js controller ownership guards', () => {
  const arbitraryTerrariumId = 'enclosure-gamma-99';

  describe('cleanupRenderExecution (render-job finalizer)', () => {
    test('retains a replacement controller and releases only the superseded one', async () => {
      const superseded = new AbortController();
      const replacement = new AbortController();
      const terrariumControllers = new Map([[arbitraryTerrariumId, replacement]]);
      const controllers = new Set([superseded]);
      const renderState = { status: 'rendering' };
      const logger = { error: jest.fn() };
      const fsStub = {
        rmSync: jest.fn(),
        existsSync: jest.fn(() => false),
        unlinkSync: jest.fn()
      };

      await cleanupRenderExecution({
        tempDir: null,
        tempOutputPath: null,
        cleanupFrames: undefined,
        terrariumId: arbitraryTerrariumId,
        controller: superseded,
        renderState,
        pendingScratchCleanup: new Set(),
        pendingStagingCleanup: new Map(),
        terrariumControllers,
        controllers,
        logger,
        fs: fsStub
      });

      // The replacement job still owns the terrarium; the finalizer must not evict it.
      expect(terrariumControllers.has(arbitraryTerrariumId)).toBe(true);
      expect(terrariumControllers.get(arbitraryTerrariumId)).toBe(replacement);
      // The superseded controller is still released from the lifecycle set.
      expect(controllers.has(superseded)).toBe(false);
      expect(renderState.status).toBe('rendering');
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/timelapse/render finalizer', () => {
    let root;
    let state;
    let deps;
    let client;
    let tPaths;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-controller-ownership-'));
      tPaths = {
        terrariumId: arbitraryTerrariumId,
        timelapseOutputDir: root,
        terrarium: { camera_prefix: 'CamX' }
      };
      state = {
        status: 'idle',
        phase: null,
        outputPath: path.join(root, 'timelapse.mp4'),
        videoUrl: '/videos/timelapse.mp4',
        posterUrl: '/poster.jpg',
        stabilize: true,
        stabilization: null,
        renderPublished: false
      };

      const helpers = createTimelapseService({ fs, path });
      deps = {
        fs,
        path,
        createScratchDirectory: () => fs.mkdtempSync(path.join(root, 'scratch-')),
        spawn: jest.fn(),
        selectRenderFrames: jest.fn(async () => ({ photos: [], quality: {} })),
        prepareRenderFrames: jest.fn(async () => ({ photos: [], quality: {} })),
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
        deleteGeneratedTimelapseVideo: jest.fn(() => ({ deleted: true })),
        dateFactory: () => new Date('2026-10-10T12:00:00Z'),
        logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn() }
      };

      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
      app.use(createTimelapseRouter(deps));
      client = request(app);
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    test('keeps a replacement controller when an unstarted job aborts on pending cleanup', async () => {
      // A prior render leaves a staging cleanup that fails on retry, so the next render
      // returns 503 from the pending-cleanup branch *before* the job starts.
      const failingCleanup = jest.fn(async () => { throw new Error('staging cleanup failed'); });
      deps.prepareRenderFrames.mockResolvedValue({
        photos: [],
        quality: {},
        encodingPhotos: [],
        cleanup: failingCleanup
      });

      const first = await client.post('/api/timelapse/render').send({});
      expect(first.status).toBe(200);
      await tick();
      expect(state.status).toBe('error');
      expect(failingCleanup).toHaveBeenCalledTimes(1);

      // Simulate a replacement controller already owning this terrarium when the new,
      // never-started request finalizes. The replacement is written through the real
      // terrariumControllers map so retention is asserted against genuine map state.
      const replacement = new AbortController();
      let terrariumControllers;
      let substituted = false;
      const deletedKeys = [];
      const originalSet = Map.prototype.set;
      const originalDelete = Map.prototype.delete;
      Map.prototype.set = function (key, value) {
        if (!substituted && key === arbitraryTerrariumId && value instanceof AbortController) {
          substituted = true;
          terrariumControllers = this;
          return originalSet.call(this, key, replacement);
        }
        return originalSet.call(this, key, value);
      };
      Map.prototype.delete = function (key) {
        if (this === terrariumControllers) deletedKeys.push(key);
        return originalDelete.call(this, key);
      };

      try {
        const res = await client.post('/api/timelapse/render').send({});
        expect(res.status).toBe(503);
        expect(res.body.message).toBe('Timelapse staging cleanup is pending. Free space and retry.');
        expect(substituted).toBe(true);
      } finally {
        Map.prototype.set = originalSet;
        Map.prototype.delete = originalDelete;
      }

      // The unstarted request's finally guard saw the replacement and must not evict it.
      expect(deletedKeys).not.toContain(arbitraryTerrariumId);
      expect(terrariumControllers.has(arbitraryTerrariumId)).toBe(true);
      expect(terrariumControllers.get(arbitraryTerrariumId)).toBe(replacement);
    });
  });
});
