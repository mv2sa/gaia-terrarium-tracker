'use strict';

const express = require('express');
const request = require('supertest');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');
const { decide } = require('../lib/authorization');
const { validReport } = require('./report-latest-fixture');

function appFor(service, id = 'fixture-enclosure', options = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tPaths = { terrarium: { id, name: 'Fixture habitat' }, demo: options.demo === true };
    next();
  });
  if (options.arcadia) app.use(createArcadiaScopePolicyMiddleware());
  app.use(createDiagnosticRouter({ routes: ['reports'], service }));
  return app;
}

test('GET latest reads without regeneration and emits the private no-store envelope', async () => {
  const envelope = { contract_version: 'keeper-report-latest-v1', scope: { id: 'fixture-enclosure', kind: 'enclosure' },
    status: 'absent', saved_at: null, report: null };
  const service = { getLatestReport: jest.fn(async () => envelope), generateLatestReport: jest.fn() };
  const app = appFor(service);
  const response = await request(app).get('/api/reports/latest?terrarium=fixture-enclosure&timeframe=3');
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body).toEqual(envelope);
  expect(service.getLatestReport).toHaveBeenCalledWith(expect.objectContaining({ terrarium: expect.any(Object) }), 'fixture-enclosure');
  expect(service.generateLatestReport).not.toHaveBeenCalled();
});

test('POST generates from query instructions only and ignores client report/storage payloads', async () => {
  const envelope = { contract_version: 'keeper-report-latest-v1', scope: { id: 'fixture-enclosure', kind: 'enclosure' },
    status: 'saved', saved_at: '2026-10-15T12:00:00.000Z', report: validReport() };
  const service = { generateLatestReport: jest.fn(async (_paths, query) => ({ body: envelope })) };
  const app = appFor(service);
  const response = await request(app).post('/api/reports?terrarium=fixture-enclosure&timeframe=7')
    .send({ report: { markdown: 'attacker content' }, saved_at: 'attacker timestamp', status: 'saved' });
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body).toEqual(envelope);
  expect(service.generateLatestReport).toHaveBeenCalledWith(expect.any(Object), { terrarium: 'fixture-enclosure', timeframe: '7' }, 'fixture-enclosure');
  expect(service.generateLatestReport.mock.calls[0][1]).not.toHaveProperty('report');
});

test.each([
  ['/api/reports/latest', 'get'], ['/api/reports', 'post']
])('%s requires one exact explicit matching canonical scope and keeps errors private', async (route, method) => {
  const service = { getLatestReport: jest.fn(), generateLatestReport: jest.fn() };
  const app = appFor(service);
  const missing = await request(app)[method](route);
  expect(missing.status).toBe(400);
  expect(missing.headers['cache-control']).toBe('private, no-store');
  expect(missing.body.code).toBe('REPORT_SCOPE_REQUIRED');
  const repeated = await request(app)[method](`${route}?terrarium=fixture-enclosure&terrarium=another`);
  expect(repeated.status).toBe(400);
  const unknown = await request(app)[method](`${route}?terrarium=alias-zone`);
  expect(unknown.status).toBe(400);
  expect(service.getLatestReport).not.toHaveBeenCalled();
  expect(service.generateLatestReport).not.toHaveBeenCalled();
});

test('latest route maps safe bounded storage/concurrency failures', async () => {
  const service = {
    getLatestReport: jest.fn(async () => { throw Object.assign(new Error('/private/path'), { code: 'REPORT_LATEST_UNAVAILABLE' }); }),
    generateLatestReport: jest.fn(async () => { throw Object.assign(new Error('/private/path'), { code: 'REPORT_GENERATION_IN_PROGRESS' }); })
  };
  const app = appFor(service);
  const read = await request(app).get('/api/reports/latest?terrarium=fixture-enclosure');
  expect(read).toMatchObject({ status: 503, body: { code: 'REPORT_LATEST_UNAVAILABLE' } });
  expect(read.text).not.toContain('/private/path');
  expect(read.headers['cache-control']).toBe('private, no-store');
  const save = await request(app).post('/api/reports?terrarium=fixture-enclosure');
  expect(save).toMatchObject({ status: 409, body: { code: 'REPORT_GENERATION_IN_PROGRESS' } });
  expect(save.headers['cache-control']).toBe('private, no-store');
});

test('latest routes are Owner/Keeper authorized while unsupported roles are denied', () => {
  for (const method of ['GET', 'POST']) {
    const path = method === 'GET' ? '/api/reports/latest' : '/api/reports';
    expect(decide({ role: 'owner', method, path, localAuthEnabled: true }).allowed).toBe(true);
    expect(decide({ role: 'keeper', method, path, localAuthEnabled: true }).allowed).toBe(true);
    expect(decide({ role: 'corrupt-role', method, path, localAuthEnabled: true }).allowed).toBe(false);
  }
});

test('trusted Demo latest is synthetic absent and POST is synthetic-only after exact workspace scope validation', async () => {
  const service = { getLatestReport: jest.fn(), generateLatestReport: jest.fn() };
  const app = appFor(service, 'demo-arcadia', { demo: true, arcadia: true });
  const latest = await request(app).get('/api/reports/latest?terrarium=demo-arcadia');
  expect(latest.status).toBe(200);
  expect(latest.headers['cache-control']).toBe('private, no-store');
  expect(latest.body).toMatchObject({
    contract_version: 'keeper-report-latest-v1', scope: { id: 'demo-arcadia', kind: 'enclosure' },
    status: 'absent', saved_at: null, report: null
  });
  const generated = await request(app).post('/api/reports?terrarium=demo-arcadia&timeframe=3');
  expect(generated.status).toBe(200);
  expect(generated.headers['cache-control']).toBe('private, no-store');
  expect(generated.body).toMatchObject({
    contract_version: 'keeper-report-latest-v1', scope: { id: 'demo-arcadia', kind: 'enclosure' },
    status: 'synthetic', saved_at: null, report: { contract_version: 'keeper-report-v1' }
  });
  expect(generated.body.report.scope.id).toBe('demo-arcadia');
  expect(service.getLatestReport).not.toHaveBeenCalled();
  expect(service.generateLatestReport).not.toHaveBeenCalled();
  const mismatched = await request(app).post('/api/reports?terrarium=demo-unknown');
  expect(mismatched.status).toBe(400);
  expect(service.generateLatestReport).not.toHaveBeenCalled();
});
