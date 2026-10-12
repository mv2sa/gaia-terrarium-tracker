'use strict';

// Focused, dedicated tests for the Arcadia demo-asset passthrough route added to
// routes/images.js (GET /api/images/timelapse/demo-asset/:assetId). Uses the REAL
// lib/arcadia/asset-resolver.js against real committed demo media -- the whole point of this
// route is that it serves hash-verified bytes straight from the manifest, so mocking the
// resolver would defeat the purpose of the test.
const express = require('express');
const request = require('supertest');
const { createImagesRouter } = require('../routes/images');
const { resolveDemoAsset } = require('../lib/arcadia/asset-resolver');
const { ARCADIA_ASSET_MANIFEST } = require('../lib/arcadia/asset-manifest');

function mounted(router, tPaths = { demo: true }) {
  const app = express();
  app.use((req, res, next) => {
    req.tPaths = tPaths;
    next();
  });
  app.use(router);
  return request(app);
}

function baseDeps(overrides = {}) {
  const forbidden = jest.fn(() => { throw new Error('Demo asset route must not read real media storage'); });
  return {
    fs: { constants: require('fs').constants, existsSync: jest.fn(() => false),
      lstatSync: forbidden, openSync: forbidden, fstatSync: forbidden, closeSync: forbidden, createReadStream: forbidden },
    path: require('path'),
    timelapseDir: '/real/timelapse',
    safeUploadedFilename: jest.fn(() => null),
    pathInsideDir: jest.fn(() => true),
    safeResidentId: jest.fn(() => null),
    normalizeResidentPhotoSlot: jest.fn(v => v),
    safeResidentReferencePhotoPath: jest.fn(() => null),
    ...overrides
  };
}

describe('routes/images.js GET /api/images/timelapse/demo-asset/:assetId', () => {
  test('serves a real, hash-verified committed asset for a known asset id', async () => {
    const knownAssetId = ARCADIA_ASSET_MANIFEST.map(a => a.id)[0];
    const expectedAsset = resolveDemoAsset(`demo://assets/${knownAssetId}`);
    expect(expectedAsset.ok).toBe(true);

    const response = await mounted(createImagesRouter(baseDeps())).get(`/api/images/timelapse/demo-asset/${knownAssetId}`);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain(expectedAsset.mimeType);
    expect(Buffer.compare(response.body, expectedAsset.buffer)).toBe(0);
  });

  test('returns every manifest asset id successfully (no id-specific special-casing)', async () => {
    for (const assetId of ARCADIA_ASSET_MANIFEST.map(a => a.id)) {
      const response = await mounted(createImagesRouter(baseDeps())).get(`/api/images/timelapse/demo-asset/${assetId}`);
      expect(response.status).toBe(200);
    }
  });

  test('returns 404 for an unknown asset id instead of a real file lookup', async () => {
    const response = await mounted(createImagesRouter(baseDeps())).get('/api/images/timelapse/demo-asset/not-a-real-asset');
    expect(response.status).toBe(404);
  });

  test('returns 404 for a path-traversal-shaped id instead of throwing or leaking a real file', async () => {
    const response = await mounted(createImagesRouter(baseDeps())).get('/api/images/timelapse/demo-asset/..%2F..%2Fetc%2Fpasswd');
    expect(response.status).toBe(404);
  });

  test('is registered before the express.static(timelapseDir) mount: a demo-asset id is never shadowed by a real file lookup', async () => {
    const knownAssetId = ARCADIA_ASSET_MANIFEST.map(a => a.id)[0];
    const fs = { ...baseDeps().fs, existsSync: jest.fn(() => true) }; // pretend a same-named real file also exists
    const response = await mounted(createImagesRouter(baseDeps({ fs }))).get(`/api/images/timelapse/demo-asset/${knownAssetId}`);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).not.toBe('text/html; charset=utf-8');
    expect(fs.openSync).not.toHaveBeenCalled();
  });

  test('rejects every non-manifest timelapse path while Demo scope is active', async () => {
    const response = await mounted(createImagesRouter(baseDeps()))
      .get('/api/images/timelapse/2026/07/10/real-camera-frame.jpg');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: 'Demo camera media must use a committed manifest asset.',
      code: 'ARCADIA_MEDIA_NOT_FOUND',
      available: false
    });
  });
});
