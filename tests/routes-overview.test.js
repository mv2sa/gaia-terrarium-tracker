'use strict';
const express = require('express');
const request = require('supertest');
const { createOverviewRouter } = require('../routes/overview');
const { createOverviewService } = require('../lib/services/overview');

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
  it('requires all explicit router dependencies', () => {
    for (const deps of [{}, { express }, { express, overviewService }, { express: { Router: 4 }, overviewService, resolveScope }]) {
      expect(() => createOverviewRouter(deps)).toThrow(/dependencies/);
    }
  });
});
