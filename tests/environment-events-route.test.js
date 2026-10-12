'use strict';
const express = require('express');
const request = require('supertest');
const { createEnvironmentEventsRouter } = require('../routes/environment-events');
function client(deps) {
  const app = express();
  app.use((req, _res, next) => { req.tPaths = { terrariumId: 'arbitrary', baselineJsonFile: '/scoped/baseline.json' }; next(); });
  app.use(createEnvironmentEventsRouter(deps));
  return request(app);
}
test('standalone route constructs its own matching service and returns canonical empty events', async () => {
  const response = await client({ fs: { readFileSync: () => '{}' }, getLocalDateStr: () => '2026-06-18' })
    .get('/api/environment-events');
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ events: [], source: 'baseline_schedules', date: '2026-06-18' });
});
test('injected service receives only current request query and scope', async () => {
  const service = { environmentEvents: jest.fn(() => ({ events: [] })) };
  expect((await client({ service }).get('/api/environment-events?format=v2')).body).toEqual({ events: [] });
  expect(service.environmentEvents).toHaveBeenCalledWith({ query: { format: 'v2' },
    tPaths: { terrariumId: 'arbitrary', baselineJsonFile: '/scoped/baseline.json' } });
});
test.each([400, 503])('controlled service error %s keeps safe contract', async status => {
  const service = { environmentEvents: () => { throw Object.assign(new Error('Safe message'), { status, code: 'SAFE_CODE' }); } };
  expect(await client({ service }).get('/api/environment-events')).toMatchObject({ status, body: { error: 'Safe message', code: 'SAFE_CODE' } });
});
test('unexpected failures never expose filesystem paths', async () => {
  const service = { environmentEvents: () => { throw new Error('/private/baseline.json'); } };
  const response = await client({ service }).get('/api/environment-events');
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ error: 'Failed to compile environment events.' });
});
