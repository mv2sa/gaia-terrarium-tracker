'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createExperimentalFeaturesRouter } = require('../routes/experimental-features');
const {
  STATE_MALFORMED,
  STATE_UNREADABLE,
  STATE_WRITE_FAILED,
  INPUT_INVALID,
  createExperimentalFeaturesService
} = require('../lib/services/experimental-features');

describe('routes/experimental-features', () => {
  function createApp(service, logger = { error: jest.fn() }) {
    const app = express();
    app.use(express.json());
    app.use(createExperimentalFeaturesRouter({ service, logger }));
    return { app, logger };
  }

  test('router factory accepts omitted dependencies for composition-time construction', () => {
    expect(() => createExperimentalFeaturesRouter()).not.toThrow();
  });

  test('GET returns the exact state DTO and no-store header', async () => {
    const { app } = createApp({ readExperimentalFeatures: jest.fn(() => ({ enabled: true })) });
    const response = await request(app).get('/api/experimental-features');
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({ enabled: true });
  });

  test('GET maps malformed, unreadable, and unknown failures to static responses', async () => {
    for (const [code, status, message] of [
      [STATE_MALFORMED, 500, 'Experimental feature state is malformed.'],
      [STATE_UNREADABLE, 503, 'Experimental feature state is unavailable.'],
      ['INTERNAL_PATH_ERROR', 503, 'Experimental feature state is unavailable.']
    ]) {
      const logger = { error: jest.fn() };
      const { app } = createApp({
        readExperimentalFeatures: jest.fn(() => { throw Object.assign(new Error('/private/path'), { code }); })
      }, logger);
      const response = await request(app).get('/api/experimental-features');
      expect(response.status).toBe(status);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({ error: message, code: code === 'INTERNAL_PATH_ERROR' ? STATE_UNREADABLE : code });
      expect(response.text).not.toContain('/private/path');
      expect(logger.error).toHaveBeenCalledWith('[experimental-features] Failed to read state.', { code: response.body.code });
    }
  });

  test('PUT writes exact boolean DTOs and sets no-store', async () => {
    const writeExperimentalFeatures = jest.fn(({ enabled }) => ({ enabled }));
    const { app } = createApp({
      readExperimentalFeatures: jest.fn(() => ({ enabled: false })),
      writeExperimentalFeatures
    });

    const enabled = await request(app).put('/api/experimental-features').send({ enabled: true });
    expect(enabled.status).toBe(200);
    expect(enabled.headers['cache-control']).toBe('no-store');
    expect(enabled.body).toEqual({ enabled: true });
    expect(writeExperimentalFeatures).toHaveBeenCalledWith({ enabled: true });

    const disabled = await request(app).put('/api/experimental-features').send({ enabled: false });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ enabled: false });
  });

  test('PUT rejects missing, non-boolean, array, and extra fields', async () => {
    const { app } = createApp({
      readExperimentalFeatures: jest.fn(() => ({ enabled: false })),
      writeExperimentalFeatures: jest.fn()
    });
    const invalidBodies = [undefined, null, [], {}, { enabled: 'true' }, { enabled: 1 },
      { enabled: null }, { enabled: true, extra: 1 }];

    for (const body of invalidBodies) {
      const response = body === undefined
        ? await request(app).put('/api/experimental-features')
        : await request(app).put('/api/experimental-features').send(body);
      expect(response.status).toBe(400);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        error: 'Request body must contain only an enabled boolean.',
        code: INPUT_INVALID
      });
    }
  });

  test('PUT maps validation and write failures without exposing internal errors', async () => {
    const validationLogger = { error: jest.fn() };
    const validation = createApp({
      readExperimentalFeatures: jest.fn(),
      writeExperimentalFeatures: jest.fn(() => { throw Object.assign(new Error('invalid'), { code: INPUT_INVALID }); })
    }, validationLogger);
    const validationResponse = await request(validation.app).put('/api/experimental-features').send({ enabled: true });
    expect(validationResponse.status).toBe(400);
    expect(validationResponse.body).toEqual({
      error: 'Request body must contain only an enabled boolean.',
      code: INPUT_INVALID
    });
    expect(validationLogger.error).not.toHaveBeenCalled();

    const logger = { error: jest.fn() };
    const failure = createApp({
      readExperimentalFeatures: jest.fn(),
      writeExperimentalFeatures: jest.fn(() => { throw new Error('/private/path/write'); })
    }, logger);
    const response = await request(failure.app).put('/api/experimental-features').send({ enabled: true });
    expect(response.status).toBe(500);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      error: 'Experimental feature state could not be saved.',
      code: STATE_WRITE_FAILED
    });
    expect(response.text).not.toContain('/private/path/write');
    expect(logger.error).toHaveBeenCalledWith('[experimental-features] Failed to write state.', { code: STATE_WRITE_FAILED });
  });

  test('router fallback uses the injected filesystem and shared service reader', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-features-route-'));
    try {
      const notesDir = path.join(root, 'notes');
      fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
      const app = express();
      app.use(express.json());
      app.use(createExperimentalFeaturesRouter({ fs, path, notesDir }));

      expect((await request(app).get('/api/experimental-features')).body).toEqual({ enabled: false });
      expect((await request(app).put('/api/experimental-features').send({ enabled: true })).body)
        .toEqual({ enabled: true });
      expect((await request(app).get('/api/experimental-features')).body).toEqual({ enabled: true });
      expect(createExperimentalFeaturesService({ fs, path, notesDir }).readExperimentalFeatures())
        .toEqual({ enabled: true });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
