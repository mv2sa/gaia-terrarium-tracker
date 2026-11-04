'use strict';
const express = require('express');
const request = require('supertest');
const { createOverviewRouter } = require('../routes/overview');
const { createOverviewService } = require('../lib/services/overview');
const { decide } = require('../lib/authorization');

describe('overview route', () => {
  let app, overviewService, resolveScope;
  beforeEach(() => {
    overviewService = { list: jest.fn(async () => ({ status: 200, body: { items: [] } })) };
    resolveScope = jest.fn(() => ({ key: 'trusted', generation: 1, demo: false }));
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope }));
  });
  it('passes trusted scope and query and prevents caching', async () => {
    const response = await request(app).get('/api/overview?limit=24');
    expect(response.status).toBe(200); expect(response.headers['cache-control']).toBe('no-store');
    expect(overviewService.list).toHaveBeenCalledWith({ key: 'trusted', generation: 1, demo: false }, expect.objectContaining({ limit: '24' }));
  });
  it.each(['?terrarium=unknown', '?terrarium=', '?terrarium=a&terrarium=b'])('rejects selector before any adapter %s', async query => {
    expect((await request(app).get(`/api/overview${query}`)).status).toBe(400);
    expect(resolveScope).not.toHaveBeenCalled(); expect(overviewService.list).not.toHaveBeenCalled();
  });
  it.each([400, 409, 503])('forwards typed service status %s', async status => {
    overviewService.list.mockResolvedValue({ status, body: { error: { code: 'OVERVIEW_QUERY_INVALID' } } });
    expect((await request(app).get('/api/overview')).status).toBe(status);
  });
  it.each(['scope', 'service', 'invalid'])('redacts unexpected %s failure', async kind => {
    if (kind === 'scope') resolveScope.mockRejectedValue(new Error('/secret'));
    else if (kind === 'service') overviewService.list.mockRejectedValue(new Error('/secret'));
    else overviewService.list.mockResolvedValue(null);
    const response = await request(app).get('/api/overview'); expect(response.status).toBe(503);
    expect(response.body).toEqual({ error: { code: 'OVERVIEW_UNAVAILABLE' } });
  });
  it('uses the real service with an authorized demo fleet and no real fallback', async () => {
    const scoped = { key: 'demo-session', generation: 'reset-2', demo: true };
    const listTerrariums = jest.fn(() => []);
    const service = createOverviewService({ listTerrariums, readSensors: jest.fn(), readTargets: jest.fn(), readCameras: jest.fn(), resolveMedia: jest.fn(), now: () => 1, timezone: 'UTC' });
    const real = express(); real.use(createOverviewRouter({ express, overviewService: service, resolveScope: () => scoped }));
    const response = await request(real).get('/api/overview'); expect(response.body.items).toEqual([]); expect(listTerrariums).toHaveBeenCalledWith(scoped);
  });
  it('sends Retry-After for service admission pressure', async () => {
    overviewService.list.mockResolvedValue({ status: 503, retryAfter: 1, body: { error: { code: 'OVERVIEW_BUSY' } } });
    const response = await request(app).get('/api/overview'); expect(response.headers['retry-after']).toBe('1');
  });
  it('routes explicit saved-selection summaries through scoped service and disables caching', async () => {
    overviewService.sensorSummary = jest.fn(async () => ({ status: 200, body: { contract_version: 'overview-sensor-summary-v1' } }));
    const resolveSummaryScope = jest.fn(() => ({ key: 'trusted', generation: 1, demo: false, id: 'enclosure', terrariumId: 'enclosure' }));
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope, resolveSummaryScope }));
    const response = await request(app).get(`/api/overview/sensor-summary?terrarium=enclosure&selection=${'a'.repeat(64)}`);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(resolveSummaryScope).toHaveBeenCalledTimes(1);
    expect(overviewService.sensorSummary).toHaveBeenCalledWith(expect.objectContaining({ id: 'enclosure' }),
      expect.objectContaining({ terrarium: 'enclosure', selection: 'a'.repeat(64) }));
  });
  it.each([
    [400, 'OVERVIEW_SUMMARY_QUERY_INVALID', false],
    [404, 'OVERVIEW_TERRARIUM_UNAVAILABLE', false],
    [409, 'OVERVIEW_SELECTION_CHANGED', false],
    [503, 'OVERVIEW_BUSY', true]
  ])('forwards typed summary service status %s', async (status, code, retryAfter) => {
    overviewService.sensorSummary = jest.fn(async () => ({ status, ...(retryAfter ? { retryAfter: 1 } : {}),
      body: { error: { code } } }));
    const resolveSummaryScope = jest.fn(() => ({ key: 'trusted', generation: 1, demo: false, id: 'enclosure' }));
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope, resolveSummaryScope }));
    const response = await request(app).get(`/api/overview/sensor-summary?terrarium=enclosure&selection=${'b'.repeat(64)}`);
    expect(response.status).toBe(status);
    expect(response.body.error.code).toBe(code);
    if (retryAfter) expect(response.headers['retry-after']).toBe('1');
  });
  it.each(['', '?selection=abc', '?terrarium=a&terrarium=b&selection=abc', '?terrarium=a&selection=abc&cohort=evil'])('rejects malformed or incomplete summary scope %s', async query => {
    overviewService.sensorSummary = jest.fn();
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope }));
    const response = await request(app).get(`/api/overview/sensor-summary${query}`);
    expect(response.status).toBe(400);
    expect(overviewService.sensorSummary).not.toHaveBeenCalled();
  });
  it('requires all explicit router dependencies', () => {
    for (const deps of [{}, { express }, { express, overviewService }, { express: { Router: 4 }, overviewService, resolveScope }]) {
      expect(() => createOverviewRouter(deps)).toThrow(/dependencies/);
    }
  });
  it('redacts scope and service failures on the summary route', async () => {
    const valid = `/api/overview/sensor-summary?terrarium=enclosure&selection=${'c'.repeat(64)}`;
    overviewService.sensorSummary = jest.fn(async () => { throw new Error('/secret/history'); });
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope,
      resolveSummaryScope: () => { throw new Error('/secret/scope'); } }));
    const scopeFailure = await request(app).get(valid);
    expect(scopeFailure.status).toBe(503);
    expect(JSON.stringify(scopeFailure.body)).not.toContain('secret');
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope }));
    const serviceFailure = await request(app).get(valid);
    expect(serviceFailure.status).toBe(503);
    expect(JSON.stringify(serviceFailure.body)).not.toContain('secret');
    overviewService.sensorSummary.mockResolvedValue(null);
    const invalidServiceResult = await request(app).get(valid);
    expect(invalidServiceResult.status).toBe(503);
    overviewService = { list: jest.fn(async () => ({ status: 200, body: {} })) };
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope }));
    expect((await request(app).get(valid)).status).toBe(503);
  });
  it('preserves typed 404/409/503 summary failures without exposing transport details', async () => {
    const valid = `/api/overview/sensor-summary?terrarium=enclosure&selection=${'d'.repeat(64)}`;
    overviewService.sensorSummary = jest.fn(async () => ({ status: 200, body: {} }));
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope,
      resolveSummaryScope: () => { throw Object.assign(new Error('/secret/not-found'), { status: 404 }); } }));
    const scopeNotFound = await request(app).get(valid);
    expect(scopeNotFound.status).toBe(404);
    const typed = [
      [Object.assign(new Error('/secret/not-found'), { status: 404, code: 'OVERVIEW_TERRARIUM_UNAVAILABLE' }), 404],
      [Object.assign(new Error('/secret/changed'), { status: 409, code: 'OVERVIEW_SELECTION_CHANGED' }), 409],
      [Object.assign(new Error('/secret/changed-without-code'), { status: 409 }), 409],
      [Object.assign(new Error('/secret/timeout'), { status: 503, code: 'OVERVIEW_TIMEOUT' }), 503],
      [Object.assign(new Error('/secret/timeout-without-code'), { status: 503 }), 503]
    ];
    for (const [failure, status] of typed) {
      overviewService.sensorSummary = jest.fn(async () => { throw failure; });
      app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope,
        resolveSummaryScope: () => ({ key: 'trusted', generation: 1, demo: false, id: 'enclosure' }) }));
      const response = await request(app).get(valid);
      expect(response.status).toBe(status);
      expect(JSON.stringify(response.body)).not.toContain('secret');
    }
    overviewService.sensorSummary = jest.fn(async () => ({ status: 503, retryAfter: 1,
      body: { error: { code: 'OVERVIEW_BUSY' } } }));
    app = express(); app.use(createOverviewRouter({ express, overviewService, resolveScope,
      resolveSummaryScope: () => ({ key: 'trusted', generation: 1, demo: false, id: 'enclosure' }) }));
    expect((await request(app).get(valid)).headers['retry-after']).toBe('1');
  });
  it('classifies summaries for Keeper/Owner and only trusted declared Demo scope', () => {
    const path = '/api/overview/sensor-summary';
    expect(decide({ role: 'keeper', method: 'GET', path }).allowed).toBe(true);
    expect(decide({ role: 'owner', method: 'GET', path }).allowed).toBe(true);
    expect(decide({ role: 'guest', method: 'GET', path }).allowed).toBe(false);
    expect(decide({ role: 'keeper', method: 'GET', path, isDemoScope: true })).toMatchObject({ allowed: true, role: 'demo' });
    expect(decide({ role: 'demo', method: 'GET', path, isDemoScope: false }).allowed).toBe(false);
  });
});
