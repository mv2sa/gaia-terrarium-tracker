'use strict';

const express = require('express');
const request = require('supertest');
const { createTimelineRouter } = require('../routes/timeline');

const scope = { key: 'opaque-demo-workspace', generation: 8, terrariumId: 'arbitrary-north', tPaths: { photosDir: '/private/demo' } };
function setup(overrides = {}) {
  const deps = { express, timelineService: { list: jest.fn(async () => ({ status: 200, body: { items: [] } })) },
    resolveScope: jest.fn(async () => scope), ...overrides };
  const app = express();
  app.use(createTimelineRouter(deps));
  return { client: request(app), ...deps };
}

test('explicit arbitrary scope resolves once, preserves trusted context and strips only selector', async () => {
  const { client, timelineService, resolveScope } = setup();
  const response = await client.get('/api/timeline?terrarium=arbitrary-north&start=0000-02-29&types=&limit=50');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['retry-after']).toBeUndefined();
  expect(resolveScope).toHaveBeenCalledTimes(1);
  expect(timelineService.list).toHaveBeenCalledWith(scope, { start: '0000-02-29', types: '', limit: '50' });
  expect(timelineService.list.mock.calls[0][0]).toBe(scope);
});

test.each(['', '?terrarium=', '?terrarium=%20', '?terrarium=%20arbitrary-north', '?terrarium=a&terrarium=b', '?terrarium[x]=a'])('invalid/missing selector %s never invokes resolver', async query => {
  const { client, resolveScope, timelineService } = setup();
  const response = await client.get(`/api/timeline${query}`);
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('TERRARIUM_SCOPE_REQUIRED');
  expect(response.headers['cache-control']).toBe('no-store');
  expect(resolveScope).not.toHaveBeenCalled();
  expect(timelineService.list).not.toHaveBeenCalled();
});

test.each([null, { ...scope, terrariumId: 'fallback-default' }])('unresolved or mismatched scope %p never falls back', async resolved => {
  const { client, timelineService } = setup({ resolveScope: async () => resolved });
  const response = await client.get('/api/timeline?terrarium=unknown');
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('TIMELINE_INVALID_SCOPE');
  expect(timelineService.list).not.toHaveBeenCalled();
});

test.each([200, 202, 400, 409, 503])('forwards sanitized service status %s with no-store and preparing Retry-After', async status => {
  const body = { code: status === 202 ? 'TIMELINE_PREPARING' : 'TEST' };
  const { client } = setup({ timelineService: { list: async () => ({ status, body }) } });
  const response = await client.get('/api/timeline?terrarium=arbitrary-north');
  expect(response.status).toBe(status);
  expect(response.body).toEqual(body);
  expect(response.headers['cache-control']).toBe('no-store');
  expect(response.headers['retry-after']).toBe(status === 202 ? '1' : undefined);
});

test.each(['resolver', 'service', 'invalid-status', 'missing-result'])('sanitizes %s errors without private paths', async mode => {
  const overrides = {};
  if (mode === 'resolver') overrides.resolveScope = async () => { throw new Error('/private/workspace'); };
  else overrides.timelineService = { list: async () => {
    if (mode === 'service') throw new Error('/private/source');
    return mode === 'invalid-status' ? { status: 500, body: { path: '/private' } } : undefined;
  } };
  const response = await setup(overrides).client.get('/api/timeline?terrarium=arbitrary-north');
  expect(response.status).toBe(503);
  expect(response.body).toEqual({ state: 'unavailable', code: 'TIMELINE_UNAVAILABLE' });
  expect(response.headers['cache-control']).toBe('no-store');
});

test('requires explicit injected router dependencies', () => {
  for (const deps of [{}, { express: {} }, { express }, { express, timelineService: {} },
    { express, timelineService: { list() {} } }]) expect(() => createTimelineRouter(deps)).toThrow(TypeError);
});
