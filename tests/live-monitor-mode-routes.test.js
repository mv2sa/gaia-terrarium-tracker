'use strict';

const express = require('express');
const request = require('supertest');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { createLiveMonitorModeRouter } = require('../routes/live-monitor-mode');
const createTempDirCleanup = require('./temp-dir-cleanup');

const { trackTempDir, cleanupTempDirs } = createTempDirCleanup(fs, { restoreWritable: true });

afterAll(cleanupTempDirs);

describe('routes/live-monitor-mode', () => {
  function createApp(depsOverrides = {}) {
    const app = express();
    app.use(express.json());
    const logger = {
      error: jest.fn(),
      info: jest.fn(),
      warn: jest.fn()
    };

    let state = { enabled: false };

    const router = createLiveMonitorModeRouter({
      readLiveMonitorMode: jest.fn(async () => ({ ...state })),
      writeLiveMonitorMode: jest.fn(async ({ enabled }) => {
        state.enabled = enabled;
        return { enabled };
      }),
      logger,
      ...depsOverrides
    });

    app.use(router);
    return { app, logger, state };
  }

  describe('GET /api/live-monitor-mode (KEEPER)', () => {
    test('returns enabled: false by default with Cache-Control: no-store', async () => {
      const { app } = createApp();
      const res = await request(app).get('/api/live-monitor-mode');

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ enabled: false });
    });

    test('returns enabled: true when live monitor mode is enabled', async () => {
      const { app } = createApp({
        readLiveMonitorMode: async () => ({ enabled: true })
      });
      const res = await request(app).get('/api/live-monitor-mode');

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ enabled: true });
    });

    test('handles read failure with 500 LIVE_MONITOR_MODE_LOAD_FAILED', async () => {
      const { app, logger } = createApp({
        readLiveMonitorMode: async () => {
          throw new Error('Disk read failure');
        }
      });
      const res = await request(app).get('/api/live-monitor-mode');

      expect(res.status).toBe(500);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        error: 'Live monitor mode could not be loaded.',
        code: 'LIVE_MONITOR_MODE_LOAD_FAILED'
      });
      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('PUT /api/live-monitor-mode (OWNER)', () => {
    test('enables live monitor mode and returns enabled: true with Cache-Control: no-store', async () => {
      const { app, state } = createApp();
      const res = await request(app)
        .put('/api/live-monitor-mode')
        .send({ enabled: true });

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ enabled: true });
      expect(state.enabled).toBe(true);
    });

    test('disables live monitor mode and returns enabled: false', async () => {
      const { app, state } = createApp();
      state.enabled = true;

      const res = await request(app)
        .put('/api/live-monitor-mode')
        .send({ enabled: false });

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ enabled: false });
      expect(state.enabled).toBe(false);
    });

    test('rejects non-boolean enabled with 400 LIVE_MONITOR_MODE_INVALID', async () => {
      const { app } = createApp();

      const res1 = await request(app).put('/api/live-monitor-mode').send({ enabled: 'true' });
      expect(res1.status).toBe(400);
      expect(res1.body.code).toBe('LIVE_MONITOR_MODE_INVALID');

      const res2 = await request(app).put('/api/live-monitor-mode').send({ enabled: 1 });
      expect(res2.status).toBe(400);
      expect(res2.body.code).toBe('LIVE_MONITOR_MODE_INVALID');

      const res3 = await request(app).put('/api/live-monitor-mode').send({ enabled: null });
      expect(res3.status).toBe(400);
      expect(res3.body.code).toBe('LIVE_MONITOR_MODE_INVALID');

      const res4 = await request(app).put('/api/live-monitor-mode').send({});
      expect(res4.status).toBe(400);
      expect(res4.body.code).toBe('LIVE_MONITOR_MODE_INVALID');
    });

    test('rejects non-object body with 400 LIVE_MONITOR_MODE_INVALID', async () => {
      const app = express();
      // No express.json() so req.body is undefined
      app.use(createLiveMonitorModeRouter());

      const resNoBody = await request(app).put('/api/live-monitor-mode');
      expect(resNoBody.status).toBe(400);
      expect(resNoBody.body.code).toBe('LIVE_MONITOR_MODE_INVALID');

      const { app: jsonApp } = createApp();
      const resArray = await request(jsonApp).put('/api/live-monitor-mode').send([true]);
      expect(resArray.status).toBe(400);
      expect(resArray.body.code).toBe('LIVE_MONITOR_MODE_INVALID');
    });

    test('rejects extra fields with 400 LIVE_MONITOR_MODE_INVALID', async () => {
      const { app } = createApp();

      const res1 = await request(app).put('/api/live-monitor-mode').send({ enabled: true, extra: 1 });
      expect(res1.status).toBe(400);
      expect(res1.body.code).toBe('LIVE_MONITOR_MODE_INVALID');

      const res2 = await request(app).put('/api/live-monitor-mode').send({ enabled: true, terrarium: 'gaia' });
      expect(res2.status).toBe(400);
      expect(res2.body.code).toBe('LIVE_MONITOR_MODE_INVALID');
    });

    test('handles write errors with appropriate status codes', async () => {
      // 1. Generic write failure -> 500 LIVE_MONITOR_MODE_SAVE_FAILED
      const { app: appGeneric, logger: loggerGeneric } = createApp({
        writeLiveMonitorMode: async () => {
          throw new Error('Disk write error');
        }
      });
      const resGeneric = await request(appGeneric).put('/api/live-monitor-mode').send({ enabled: true });
      expect(resGeneric.status).toBe(500);
      expect(resGeneric.body.code).toBe('LIVE_MONITOR_MODE_SAVE_FAILED');
      expect(loggerGeneric.error).toHaveBeenCalled();

      // 2. Specific validation error from write function -> 400
      const { app: appValidation } = createApp({
        writeLiveMonitorMode: async () => {
          const err = new Error('Invalid value');
          err.code = 'LIVE_MONITOR_MODE_INVALID';
          throw err;
        }
      });
      const resValidation = await request(appValidation).put('/api/live-monitor-mode').send({ enabled: true });
      expect(resValidation.status).toBe(400);
      expect(resValidation.body.code).toBe('LIVE_MONITOR_MODE_INVALID');
    });
  });

  describe('Fallback wiring and router defaults', () => {
    test('works with notesDir fallback store reading and writing', async () => {
      const root = trackTempDir(path.join(os.tmpdir(), 'live-monitor-wiring-test-'));
      const notesDir = path.join(root, 'notes');
      fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });

      const app = express();
      app.use(express.json());
      app.use(createLiveMonitorModeRouter({ notesDir, fs }));

      const getRes1 = await request(app).get('/api/live-monitor-mode');
      expect(getRes1.status).toBe(200);
      expect(getRes1.body).toEqual({ enabled: false });

      const putRes = await request(app).put('/api/live-monitor-mode').send({ enabled: true });
      expect(putRes.status).toBe(200);
      expect(putRes.body).toEqual({ enabled: true });

      const getRes2 = await request(app).get('/api/live-monitor-mode');
      expect(getRes2.status).toBe(200);
      expect(getRes2.body).toEqual({ enabled: true });
    });

    test('when store is unconfigured, GET returns default enabled: false and PUT fails loudly with 503', async () => {
      const app = express();
      app.use(express.json());
      app.use(createLiveMonitorModeRouter({ logger: { error: jest.fn() } }));

      const getRes = await request(app).get('/api/live-monitor-mode');
      expect(getRes.status).toBe(200);
      expect(getRes.body).toEqual({ enabled: false });

      const putRes = await request(app).put('/api/live-monitor-mode').send({ enabled: true });
      expect(putRes.status).toBe(503);
      expect(putRes.body).toEqual({
        error: 'Live monitor mode could not be saved.',
        code: 'LIVE_MONITOR_MODE_UNAVAILABLE'
      });
    });
  });
});
