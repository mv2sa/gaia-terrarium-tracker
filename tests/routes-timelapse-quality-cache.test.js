'use strict';

const express = require('express');
const path = require('path');
const request = require('supertest');
const { createTimelapseRouter } = require('../routes/timelapse');
const { createAuthorizationGate } = require('../lib/middleware/authorization-gate');

function fixture(overrides = {}, scope = { terrariumId: 'arbitrary-id' }, role = 'keeper') {
  const app = express();
  const clearFrameQualityCache = overrides.clearFrameQualityCache || jest.fn(() => 3);
  app.use((req, res, next) => {
    req.tPaths = typeof scope === 'function' ? scope(req) : scope;
    req.auth = { user: { role } };
    next();
  });
  app.use(createAuthorizationGate());
  app.use(createTimelapseRouter({
    fs: { existsSync: () => false, statSync: () => ({}) }, path,
    getRenderState: () => ({ status: 'idle' }),
    clearFrameQualityCache,
    isDemoTerrariumId: id => id === 'demo-id',
    ...overrides
  }));
  return { client: request(app), clearFrameQualityCache };
}

describe('DELETE /api/timelapse/quality-cache', () => {
  test.each([
    ['/api/timelapse/quality-cache', 'missing scope'],
    ['/api/timelapse/quality-cache?terrarium=other', 'scope mismatch'],
    ['/api/timelapse/quality-cache?terrarium=arbitrary-id&terrarium=other', 'array scope']
  ])('rejects %s (%s)', async url => {
    const { client, clearFrameQualityCache } = fixture();
    const response = await client.delete(url);
    expect(response.status).toBe(400);
    expect(clearFrameQualityCache).not.toHaveBeenCalled();
    expect(JSON.stringify(response.body)).not.toMatch(/path|sqlite|private/i);
  });

  test('clears requested scope and returns only count', async () => {
    const { client, clearFrameQualityCache } = fixture({ clearFrameQualityCache: jest.fn(() => 0) });
    const response = await client.delete('/api/timelapse/quality-cache?terrarium=arbitrary-id');
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ clearedCount: 0 });
    expect(clearFrameQualityCache).toHaveBeenCalledWith('arbitrary-id');
  });

  test.each([
    [{ isDemoTerrariumId: () => true }, { terrariumId: 'arbitrary-id' }, 409],
    [{ getRenderState: () => ({ status: 'rendering' }) }, { terrariumId: 'arbitrary-id' }, 409],
    [{ clearFrameQualityCache: () => { throw Object.assign(new Error('private'), { code: 'TIMELAPSE_QUALITY_BUSY' }); } }, { terrariumId: 'arbitrary-id' }, 409],
    [{ clearFrameQualityCache: () => { throw new Error('/private/db'); } }, { terrariumId: 'arbitrary-id' }, 503]
  ])('handles conflicts and unavailable storage', async (overrides, scope, status) => {
    const { client } = fixture(overrides, scope);
    const response = await client.delete('/api/timelapse/quality-cache?terrarium=arbitrary-id');
    expect(response.status).toBe(status);
    expect(JSON.stringify(response.body)).not.toMatch(/private|sqlite|\/home/i);
  });

  test('returns shutdown response', async () => {
    const { client } = fixture({ runtimeLifecycle: {
      isAccepting: () => false, registerCancellation: jest.fn(), registerResource: jest.fn()
    } });
    expect((await client.delete('/api/timelapse/quality-cache?terrarium=arbitrary-id')).status).toBe(503);
  });

  test('a Demo account cannot clear a real enclosure through the authorization gate', async () => {
    const { client, clearFrameQualityCache } = fixture({}, undefined, 'demo');
    expect((await client.delete('/api/timelapse/quality-cache?terrarium=arbitrary-id')).status).toBe(403);
    expect(clearFrameQualityCache).not.toHaveBeenCalled();
  });

  test('a quality file-list request owns its scope before entering the worker and through settlement', async () => {
    const { promise: entered, resolve: markEntered } = Promise.withResolvers();
    const { promise: selection, resolve: completeSelection } = Promise.withResolvers();
    const { client, clearFrameQualityCache } = fixture({
      selectRenderFrames: () => { markEntered(); return selection; },
      buildFfmpegConcatList: () => 'ffconcat version 1.0',
      allPhotosFrameDurationSeconds: 0.1, timelapseOutputFps: 30
    }, req => ({ terrariumId: req.query.terrarium === 'other-enclosure' ? 'other-enclosure' : 'arbitrary-id' }));
    const download = client.get('/api/timelapse-candidates/ffmpeg-list?terrarium=arbitrary-id&mode=daily-best').then(result => result);
    try {
      await entered;
      expect((await client.delete('/api/timelapse/quality-cache?terrarium=arbitrary-id')).status).toBe(409);
      expect(clearFrameQualityCache).not.toHaveBeenCalled();
      expect((await client.delete('/api/timelapse/quality-cache?terrarium=other-enclosure')).status).toBe(200);
      expect(clearFrameQualityCache).toHaveBeenCalledWith('other-enclosure');
    } finally { completeSelection({ photos: ['/fixture/photo.jpg'] }); }
    expect((await download).status).toBe(200);
    expect((await client.delete('/api/timelapse/quality-cache?terrarium=arbitrary-id')).status).toBe(200);
  });
});
