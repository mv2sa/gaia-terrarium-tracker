'use strict';

const express = require('express');
const request = require('supertest');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createExperimentalFeaturesRouter } = require('../routes/experimental-features');
const { STATE_MALFORMED, STATE_UNREADABLE, STATE_WRITE_FAILED, INPUT_INVALID,
  createExperimentalFeaturesService } = require('../lib/services/experimental-features');

describe('routes/experimental-features', () => {
  function appFor(service, logger = { error: jest.fn() }, gates = {}) {
    const app = express();
    app.use(express.json());
    app.use(createExperimentalFeaturesRouter({ service, logger, ...gates }));
    return app;
  }

  test('changing Smart Plug Sync requires active Owner authority and serialized grant admission', async () => {
    const service = { writeExperimentalFeatures: jest.fn(() => ({ features: { smart_plug_sync: true } })) };
    const send = (app, enabled) => request(app).put('/api/experimental-features').send({ feature: 'smart_plug_sync', enabled });
    const blocked = await send(appFor(service), true);
    expect(blocked.status).toBe(403);
    expect(blocked.headers['cache-control']).toBe('no-store');
    const guard = jest.fn(async (enabled, commit) => {
      if (enabled === false) throw Object.assign(new Error('private data'), { code: 'SMART_PLUG_SYNC_ACTIVE' });
      return commit();
    });
    const admitted = appFor(service, undefined, { authorizeSmartPlugOwner: () => true, withSmartPlugFlagMutation: guard });
    expect((await send(admitted, false)).body).toEqual({
      code: 'SMART_PLUG_SYNC_ACTIVE', error: 'Stop Smart Plug Sync and verify the plug before hiding the feature.'
    });
    expect((await send(admitted, 'true')).body.code).toBe(INPUT_INVALID);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(service.writeExperimentalFeatures).not.toHaveBeenCalled();
    expect((await send(admitted, true)).status).toBe(200);
    expect(guard).toHaveBeenLastCalledWith(true, expect.any(Function));
    expect(service.writeExperimentalFeatures).toHaveBeenCalledTimes(1);
  });

  test('only a real Owner can change monitoring access, and malformed input cannot pause a monitor', async () => {
    const writeExperimentalFeatures = jest.fn(() => ({ features: {} }));
    const service = { writeExperimentalFeatures };
    const requestChange = (app, body) => request(app).put('/api/experimental-features').send({ feature: 'monitoring_incidents', ...body });
    const withBuzzFlagMutation = jest.fn((enabled, save) => save());
    expect((await requestChange(appFor(service), { enabled: true })).status).toBe(403);
    expect((await requestChange(appFor(service, undefined, { authorizeBuzz: () => true }), { enabled: true })).status).toBe(403);
    const app = appFor(service, undefined, { authorizeBuzz: () => true, withBuzzFlagMutation });
    for (const body of [{ enabled: false, other: true }, { enabled: 'false' }]) {
      expect((await requestChange(app, body)).body.code).toBe(INPUT_INVALID);
    }
    expect(withBuzzFlagMutation).not.toHaveBeenCalled();
    expect((await requestChange(app, { enabled: false })).status).toBe(200);
    expect(withBuzzFlagMutation).toHaveBeenCalledWith(false, expect.any(Function));
    expect(writeExperimentalFeatures).toHaveBeenCalledTimes(1);
  });

  test('factory uses the real router and default service wiring', async () => {
    expect(() => createExperimentalFeaturesRouter()).not.toThrow();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-features-default-route-'));
    try {
      const notesDir = path.join(root, 'notes');
      const app = express();
      app.use(express.json());
      app.use(createExperimentalFeaturesRouter({ fs, path, notesDir }));
      const response = await request(app).get('/api/experimental-features');
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ features: { keeper_ai: false, blue_whale: false } });
      const put = await request(app).put('/api/experimental-features')
        .send({ feature: 'keeper_ai', enabled: true });
      expect(put.status).toBe(200);
      expect(fs.statSync(path.join(notesDir, 'auth', 'experimental-features.json')).mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('GET and PUT expose exact DTOs with no-store', async () => {
    const service = {
      readExperimentalFeatures: jest.fn(() => ({ features: { keeper_ai: false, blue_whale: false } })),
      writeExperimentalFeatures: jest.fn(input => ({ features: {
          keeper_ai: input.feature === 'keeper_ai' && input.enabled,
          blue_whale: input.feature === 'blue_whale' && input.enabled
        } }))
    };
    const app = appFor(service);
    const get = await request(app).get('/api/experimental-features');
    expect(get.status).toBe(200);
    expect(get.headers['cache-control']).toBe('no-store');
    expect(get.body).toEqual({ features: { keeper_ai: false, blue_whale: false } });

    const put = await request(app).put('/api/experimental-features').send({ feature: 'keeper_ai', enabled: true });
    expect(put.status).toBe(200);
    expect(put.headers['cache-control']).toBe('no-store');
    expect(put.body).toEqual({ features: { keeper_ai: true, blue_whale: false } });
    expect(service.writeExperimentalFeatures).toHaveBeenCalledWith({ feature: 'keeper_ai', enabled: true });
    expect(service.writeExperimentalFeatures).toHaveBeenCalledTimes(1);

  });

  test('real service rejects invalid route payloads without modifying state', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-features-invalid-route-'));
    try {
      const notesDir = path.join(root, 'notes');
      const file = path.join(notesDir, 'auth', 'experimental-features.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const original = '{"features":{"keeper_ai":true,"blue_whale":false}}\n';
      fs.writeFileSync(file, original, { mode: 0o600 });
      const app = appFor(createExperimentalFeaturesService({ fs, path, notesDir }));
      for (const body of [undefined, null, [], {}, { enabled: true }, { feature: 'unknown', enabled: true },
        { feature: 'blue_whale', enabled: false, extra: 1 },
        { feature: 'keeper_ai', enabled: 'true' }, { feature: 'keeper_ai' }]) {
        const call = request(app).put('/api/experimental-features');
        if (body !== undefined) call.send(body);
        const invalid = await call;
        expect(invalid.status).toBe(400);
        expect(invalid.headers['cache-control']).toBe('no-store');
        expect(invalid.body.code).toBe(INPUT_INVALID);
        expect(fs.readFileSync(file, 'utf8')).toBe(original);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([[STATE_MALFORMED, 500], [STATE_UNREADABLE, 503], ['toString', 503], [undefined, 503], [null, 503]])
  ('GET fails closed for %s', async (code, status) => {
    const logger = { error: jest.fn() };
    const app = appFor({ readExperimentalFeatures: () => {
      const error = new Error('private path and stack');
      if (code === null) throw null;
      if (code !== undefined) error.code = code;
      throw error;
    } }, logger);
    const response = await request(app).get('/api/experimental-features');
    expect(response.status).toBe(status);
    expect(response.headers['cache-control']).toBe('no-store');
    const expectedCode = code === STATE_MALFORMED ? STATE_MALFORMED : STATE_UNREADABLE;
    expect(response.body).toEqual({
      error: expectedCode === STATE_MALFORMED ? 'Experimental feature state is malformed.'
        : 'Experimental feature state is unavailable.',
      code: expectedCode
    });
    expect(response.text).not.toMatch(/private|stack/i);
    expect(logger.error).toHaveBeenCalledWith('[experimental-features] Failed to read state.', { code: expectedCode });
  });

  test('real service persists concurrent distinct HTTP feature updates', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-features-route-'));
    try {
      const notesDir = path.join(root, 'notes');
      const app = appFor(createExperimentalFeaturesService({ fs, path, notesDir }));
      const responses = await Promise.all([
        request(app).put('/api/experimental-features').send({ feature: 'keeper_ai', enabled: true }),
        request(app).put('/api/experimental-features').send({ feature: 'blue_whale', enabled: true })
      ]);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      expect((await request(app).get('/api/experimental-features')).body).toEqual({
        features: { keeper_ai: true, blue_whale: true }
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('retired timelapse_buffer is ignored on GET, rejected on PUT, and optional leaf errors stay isolated', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'experimental-timelapse-route-'));
    try {
      const notesDir = path.join(root, 'notes');
      const directory = path.join(notesDir, 'auth');
      const oldFile = path.join(directory, 'experimental-features.json');
      const retiredLeaf = path.join(directory, 'experimental-timelapse-buffer.json');
      const monitoringLeaf = path.join(directory, 'experimental-monitoring-incidents.json');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(oldFile, '{"enabled":true}\n');
      fs.writeFileSync(retiredLeaf, '{"enabled":true}\n');
      const app = appFor(createExperimentalFeaturesService({ fs, path, notesDir }), undefined, {
        authorizeBuzz: () => true,
        withBuzzFlagMutation: (_enabled, save) => save()
      });
      expect((await request(app).get('/api/experimental-features')).body)
        .toEqual({ features: { keeper_ai: true, blue_whale: true } });
      const retiredWrite = await request(app).put('/api/experimental-features')
        .send({ feature: 'timelapse_buffer', enabled: true });
      expect(retiredWrite.status).toBe(400);
      expect(retiredWrite.body.code).toBe(INPUT_INVALID);
      expect(fs.readFileSync(retiredLeaf, 'utf8')).toBe('{"enabled":true}\n');
      expect(fs.readFileSync(oldFile, 'utf8')).toBe('{"enabled":true}\n');
      fs.writeFileSync(retiredLeaf, '{bad');
      expect((await request(app).get('/api/experimental-features')).body)
        .toEqual({ features: { keeper_ai: true, blue_whale: true } });
      expect(fs.readFileSync(retiredLeaf, 'utf8')).toBe('{bad');
      const on = await request(app).put('/api/experimental-features')
        .send({ feature: 'monitoring_incidents', enabled: true });
      expect(on.status).toBe(200);
      expect(on.body.features.monitoring_incidents).toBe(true);
      expect(fs.readFileSync(oldFile, 'utf8')).toBe('{"enabled":true}\n');
      const off = await request(app).put('/api/experimental-features')
        .send({ feature: 'monitoring_incidents', enabled: false });
      expect(off.body).toEqual({ features: { keeper_ai: true, blue_whale: true } });
      fs.writeFileSync(monitoringLeaf, '{"enabled":1}');
      expect((await request(app).get('/api/experimental-features')).body.features)
        .toEqual({ keeper_ai: true, blue_whale: true, monitoring_incidents: null });
      expect((await request(app).put('/api/experimental-features')
        .send({ feature: 'monitoring_incidents', enabled: true })).status).toBe(500);
      expect(fs.readFileSync(monitoringLeaf, 'utf8')).toBe('{"enabled":1}');
      expect(fs.readFileSync(oldFile, 'utf8')).toBe('{"enabled":true}\n');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('PUT maps malformed, unavailable, and write failures to static errors', async () => {
    const logger = { error: jest.fn() };
    for (const [error, status, code] of [
      [Object.assign(new Error('private'), { code: STATE_MALFORMED }), 500, STATE_MALFORMED],
      [Object.assign(new Error('private'), { code: STATE_UNREADABLE }), 503, STATE_UNREADABLE],
      [Object.assign(new Error('private'), { code: 'toString' }), 500, STATE_WRITE_FAILED],
      [new Error('private'), 500, STATE_WRITE_FAILED]
    ]) {
      const app = appFor({ writeExperimentalFeatures: () => { throw error; } }, logger);
      const response = await request(app).put('/api/experimental-features')
        .send({ feature: 'keeper_ai', enabled: true });
      expect(response.status).toBe(status);
      expect(response.body.code).toBe(code);
      expect(response.text).not.toContain('private');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(logger.error).toHaveBeenLastCalledWith('[experimental-features] Failed to write state.', { code });
    }
    expect(logger.error).toHaveBeenCalledTimes(4);
  });
});
