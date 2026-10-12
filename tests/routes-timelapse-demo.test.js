'use strict';

// Focused, dedicated tests for the Arcadia demo branches added to routes/timelapse.js
// (GET /api/timelapse/render-status, POST /api/timelapse/render). The non-demo pipeline
// (real ffmpeg spawn, real output directories) is intentionally untouched by these tests --
// see the existing tests/routes-uploads-images.test.js suite for that coverage. `spawn` here is
// a tripwire: it must never be invoked for a demo-scoped render.
const express = require('express');
const path = require('path');
const request = require('supertest');
const { createTimelapseRouter } = require('../routes/timelapse');
const { demoTimelapsePosterReference, demoTimelapseClipReference } = require('../lib/arcadia/demo-timelapse');

function mounted(router, tPaths) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.tPaths = tPaths;
    next();
  });
  app.use(router);
  return request(app);
}

function makeRenderStateStore() {
  const states = new Map();
  return function getRenderState(terrariumId) {
    if (!states.has(terrariumId)) {
      states.set(terrariumId, {
        status: 'idle',
        error: null,
        lastCompleted: null,
        videoUrl: `/timelapse/${terrariumId}/timelapse.mp4`,
        outputPath: `/real/output/${terrariumId}/timelapse.mp4`,
        posterUrl: null,
        downscaleHd: false,
        darkEnabled: true,
        blurEnabled: true,
        fogEnabled: true
      });
    }
    return states.get(terrariumId);
  };
}

function baseDeps(overrides = {}) {
  const getRenderState = jest.fn(makeRenderStateStore());
  const deps = {
    fs: { existsSync: jest.fn(() => false), statSync: jest.fn() },
    path,
    os: {},
    spawn: jest.fn(() => { throw new Error('spawn (ffmpeg) must never be invoked for a demo-scoped render'); }),
    timelapseImageUrl: jest.fn(ref => `/api/images/timelapse/demo-asset/${encodeURIComponent(ref.replace('demo://assets/', ''))}`),
    selectRenderFrames: jest.fn(async () => ({ photos: [], quality: {} })),
    getRenderState,
    findLatestGeneratedTimelapseVideo: jest.fn(() => { throw new Error('findLatestGeneratedTimelapseVideo must never enumerate real output for demo scope'); }),
    getTerrariumTimelapseVideoPath: jest.fn(),
    getTerrariumTimelapseVideoUrl: jest.fn(),
    isDemoTerrariumId: jest.fn(id => typeof id === 'string' && id.startsWith('demo-')),
    dateFactory: () => new Date('2026-06-18T20:00:00.000Z'),
    logger: { log: jest.fn(), error: jest.fn(), warn: jest.fn() },
    ...overrides
  };
  deps.prepareRenderFrames = (...args) => deps.selectRenderFrames(...args);
  return deps;
}

const demoTPaths = { terrariumId: 'demo-arcadia', timelapseOutputDir: '/demo/timelapse' };
const realTPaths = { terrariumId: 'primary', timelapseOutputDir: '/real/timelapse' };

describe('routes/timelapse.js Arcadia demo branches', () => {
  test.each([demoTPaths, { ...realTPaths, demo: true }])('demo raw exports never enter the selector: %j', async scope => {
    const deps = baseDeps();
    const response = await mounted(createTimelapseRouter(deps), scope)
      .get('/api/timelapse-candidates/ffmpeg-list');
    expect(response.status).toBe(409);
    expect(deps.selectRenderFrames).not.toHaveBeenCalled();
  });
  describe('GET /api/timelapse/render-status', () => {
    test('a demo-scoped request returns the committed-clip render state without touching real output enumeration', async () => {
      const deps = baseDeps();
      const response = await mounted(createTimelapseRouter(deps), demoTPaths).get('/api/timelapse/render-status');

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('idle');
      expect(response.body.error).toBeNull();
      expect(response.body.outputPath).toBe(demoTimelapseClipReference());
      expect(response.body.videoUrl).toBe('/timelapse.mp4?terrarium=demo-arcadia');
      expect(response.body.videoExists).toBe(true);
      expect(response.body.videoStats).toEqual(expect.objectContaining({ size: expect.any(Number) }));
      expect(deps.findLatestGeneratedTimelapseVideo).not.toHaveBeenCalled();
      expect(deps.getRenderState).not.toHaveBeenCalled();

      const expectedPosterUrl = `/api/images/timelapse/demo-asset/${demoTimelapsePosterReference().replace('demo://assets/', '')}`;
      expect(response.body.posterUrl).toBe(expectedPosterUrl);
    });

    test('a demo-scoped request is stateless even when the shared render store contains real rendering state', async () => {
      const getRenderState = jest.fn(() => { throw new Error('shared render state must not be read'); });
      const deps = baseDeps({ getRenderState });
      const response = await mounted(createTimelapseRouter(deps), demoTPaths).get('/api/timelapse/render-status');

      expect(response.status).toBe(200);
      expect(response.body.status).toBe('idle');
      expect(getRenderState).not.toHaveBeenCalled();
    });

    test('a demo-scoped request never issues a media poster reference', async () => {
      const issue = jest.fn(() => { throw new Error('demo must never issue a reference'); });
      const resolveScope = jest.fn();
      const deps = baseDeps({ references: { issue }, resolveScope });
      const response = await mounted(createTimelapseRouter(deps), demoTPaths).get('/api/timelapse/render-status');
      expect(response.status).toBe(200);
      expect(issue).not.toHaveBeenCalled();
      expect(resolveScope).not.toHaveBeenCalled();
      expect(response.body.posterUrl)
        .toBe(`/api/images/timelapse/demo-asset/${demoTimelapsePosterReference().replace('demo://assets/', '')}`);
    });

    test('a real (non-demo) terrarium is unaffected: still enumerates real generated video output', async () => {
      const deps = baseDeps({
        fs: { existsSync: jest.fn(() => false) },
        findLatestGeneratedTimelapseVideo: jest.fn(() => null)
      });
      const response = await mounted(createTimelapseRouter(deps), realTPaths).get('/api/timelapse/render-status');

      expect(response.status).toBe(200);
      expect(response.body.videoExists).toBe(false);
      expect(deps.findLatestGeneratedTimelapseVideo).toHaveBeenCalledWith('primary');
    });
  });

  describe('POST /api/timelapse/render', () => {
    test('a demo-scoped render never spawns ffmpeg and responds instantly with the committed clip/poster', async () => {
      const deps = baseDeps();
      const response = await mounted(createTimelapseRouter(deps), demoTPaths)
        .post('/api/timelapse/render')
        .send({});

      expect(response.status).toBe(200);
      expect(response.body.message).toBe('Timelapse generation started.');
      expect(response.body.videoUrl).toBe('/timelapse.mp4?terrarium=demo-arcadia');
      expect(deps.spawn).not.toHaveBeenCalled();
      expect(deps.getRenderState).not.toHaveBeenCalled();

      const statusResponse = await mounted(createTimelapseRouter(deps), demoTPaths).get('/api/timelapse/render-status');
      expect(statusResponse.body.outputPath).toBe(demoTimelapseClipReference());
    });

    test('uses the real Date-based default dateFactory when none is injected into the route deps', async () => {
      const deps = baseDeps();
      delete deps.dateFactory;
      const response = await mounted(createTimelapseRouter(deps), demoTPaths)
        .post('/api/timelapse/render')
        .send({});
      expect(response.status).toBe(200);
    });

    test('does not let shared real render state block a demo render', async () => {
      const getRenderState = jest.fn(() => ({ status: 'rendering' }));
      const deps = baseDeps({ getRenderState });
      const response = await mounted(createTimelapseRouter(deps), demoTPaths)
        .post('/api/timelapse/render')
        .send({});

      expect(response.status).toBe(200);
      expect(getRenderState).not.toHaveBeenCalled();
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    test('a real (non-demo) render request is unaffected and still reaches the real render pipeline (never the demo shortcut)', async () => {
      const deps = baseDeps({
        parseClockToMinutes: jest.fn(() => null)
      });
      const response = await mounted(createTimelapseRouter(deps), realTPaths)
        .post('/api/timelapse/render')
        .send({});

      expect(response.status).toBe(200);
      expect(deps.getRenderState('primary').status).toBe('error');
      expect(deps.selectRenderFrames).toHaveBeenCalledWith(realTPaths, expect.any(Object));
      expect(deps.spawn).not.toHaveBeenCalled();
    });

    test('records ownership preparation errors for an arbitrary real terrarium', async () => {
      const cameraError = Object.assign(new Error('Set a unique camera_prefix for each camera.'), {
        code: 'CAMERA_PREFIX_REQUIRED',
        cameraStatus: {
          status: 'configuration_error',
          ambiguousOwnerIds: ['arbitrary-one', 'arbitrary-two']
        }
      });
      const deps = baseDeps({
        parseClockToMinutes: jest.fn(() => null),
        selectRenderFrames: jest.fn(async () => { throw cameraError; })
      });
      const response = await mounted(createTimelapseRouter(deps), {
        terrariumId: 'arbitrary-one',
        terrarium: { id: 'arbitrary-one', camera_prefix: 'North' }
      }).post('/api/timelapse/render').send({ mode: 'all' });
      expect(response.status).toBe(200);
      expect(deps.getRenderState('arbitrary-one')).toMatchObject({
        status: 'error', phase: null, error: cameraError.message
      });
    });
  });
});
