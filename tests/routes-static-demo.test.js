'use strict';

// Focused, dedicated tests for the Arcadia demo branch added to routes/static.js
// (GET /timelapse.mp4). This deliberately uses the REAL lib/arcadia/asset-resolver.js against
// the real committed demo media (a shipped repo asset, safe to read in a unit test) rather than
// mocking it, since the whole point of the change is that the served bytes are hash-verified
// against lib/arcadia/asset-manifest.js.
const express = require('express');
const request = require('supertest');
const { createStaticRouter } = require('../routes/static');
const { resolveDemoAsset } = require('../lib/arcadia/asset-resolver');
const { demoTimelapseClipReference } = require('../lib/arcadia/demo-timelapse');

function mounted(router, tPaths) {
  const app = express();
  app.use((req, res, next) => {
    req.tPaths = tPaths;
    next();
  });
  app.use(router);
  return request(app);
}

function baseDeps(overrides = {}) {
  return {
    publicDir: __dirname,
    setAppShellNoCacheHeaders: jest.fn(),
    isDemoTerrariumId: jest.fn(id => typeof id === 'string' && id.startsWith('demo-')),
    service: {
      timelapseVideoPath: jest.fn(() => { throw new Error('service.timelapseVideoPath must never be called for a demo-scoped request'); })
    },
    ...overrides
  };
}

describe('routes/static.js Arcadia demo branch', () => {
  test.each([
    ['malformed', '/timelapse/%XX', 400], ['encoded', '/%74imelapse/garden/clip.mp4', 404],
    ['normalized', '/folder%2F..%2Ftimelapse/garden/clip.mp4', 404],
    ['handled', '/timelapse/garden/clip.mp4', 503], ['unknown', '/timelapse/garden/clip.mp4', 404]
  ])('generated playback never falls through to static delivery: %s', async (mode, url, status) => {
    const deliver = jest.fn((_req, res) => res.sendStatus(200));
    const deps = baseDeps({ createStatic: () => deliver,
      resolveActiveDemoScope: mode === 'unknown' ? undefined : (_req, res) => {
        if (mode !== 'handled') return { active: true };
        res.sendStatus(503);
        return { handled: true };
      } });
    await mounted(createStaticRouter(deps), { terrariumId: 'garden' }).get(url).expect(status);
    expect(deliver).not.toHaveBeenCalled();
    expect(deps.service.timelapseVideoPath).not.toHaveBeenCalled();
  });

  test('a demo-scoped request serves the real, hash-verified committed clip asset directly', async () => {
    const deps = baseDeps();
    const response = await mounted(createStaticRouter(deps), { terrariumId: 'demo-arcadia' }).get('/timelapse.mp4');

    const expectedAsset = resolveDemoAsset(demoTimelapseClipReference());
    expect(expectedAsset.ok).toBe(true);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('video/mp4');
    expect(Buffer.compare(response.body, expectedAsset.buffer)).toBe(0);
    expect(deps.service.timelapseVideoPath).not.toHaveBeenCalled();
  });

  test('a real (non-demo) terrarium request is unaffected: still calls service.timelapseVideoPath', async () => {
    const deps = baseDeps({ service: { timelapseVideoPath: jest.fn(() => null) } });
    const response = await mounted(createStaticRouter(deps), { terrariumId: 'primary' }).get('/timelapse.mp4');

    expect(response.status).toBe(404);
    expect(deps.service.timelapseVideoPath).toHaveBeenCalledWith('primary');
  });

  test('falls back gracefully (no isDemoTerrariumId injected) instead of throwing', async () => {
    const deps = baseDeps({ isDemoTerrariumId: undefined, service: { timelapseVideoPath: jest.fn(() => null) } });
    const response = await mounted(createStaticRouter(deps), { terrariumId: 'primary' }).get('/timelapse.mp4');
    expect(response.status).toBe(404);
  });
});

describe('routes/static.js Arcadia demo branch - committed asset missing/unresolvable', () => {
  // The committed demo clip asset is expected to always resolve successfully in a healthy
  // checkout; this covers the defensive 404 path for the (should-never-happen-in-production, but
  // must-not-crash) case where resolveDemoAsset() reports the asset as not ok -- e.g. a manifest
  // hash mismatch. Mocking asset-resolver.js (not dependency-injected into routes/static.js) is
  // the only way to force that branch without corrupting a real committed asset on disk.
  jest.mock('../lib/arcadia/asset-resolver', () => ({
    ...jest.requireActual('../lib/arcadia/asset-resolver'),
    resolveDemoAsset: jest.fn(() => ({ ok: false, reason: 'hash_mismatch' }))
  }));

  test('a demo-scoped request 404s instead of throwing when the committed clip fails to resolve', async () => {
    jest.resetModules();
    const express2 = require('express');
    const request2 = require('supertest');
    const { createStaticRouter: createStaticRouterMocked } = require('../routes/static');
    const app = express2();
    app.use((req, res, next) => {
      req.tPaths = { terrariumId: 'demo-arcadia' };
      next();
    });
    app.use(createStaticRouterMocked({
      publicDir: __dirname,
      setAppShellNoCacheHeaders: jest.fn(),
      isDemoTerrariumId: () => true,
      service: { timelapseVideoPath: jest.fn(() => { throw new Error('must not be called'); }) }
    }));

    const response = await request2(app).get('/timelapse.mp4');
    expect(response.status).toBe(404);
    expect(response.text).toBe('Timelapse video not generated yet.');
  });
});
