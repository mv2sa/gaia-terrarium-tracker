'use strict';

const express = require('express');
const request = require('supertest');
const { calculateScanRatio } = require('../lib/report-work-pipeline');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');

test('a null scan callback is not evidence that acquisition completed', () => {
  expect(calculateScanRatio(null)).toBeNull();
});

test('malformed combined acquisition evidence holds safe progress rather than publishing NaN', () => {
  jest.isolateModules(() => {
    jest.doMock('../lib/report-work-pipeline', () => ({
      ...jest.requireActual('../lib/report-work-pipeline'), combineAcquisitionRatios: () => NaN
    }));
    try {
      const { createTelemetryProgressTracker } = require('../lib/diagnostic-telemetry-presentation');
      const setProgress = jest.fn();
      const track = createTelemetryProgressTracker(setProgress, true);
      track({ hasMore: false, rowCount: 0 });
      expect(setProgress).toHaveBeenCalledWith(1, expect.any(String), 2, 4,
        expect.objectContaining({ stage: 'acquisition', completed_units: 0 }));
    } finally {
      jest.dontMock('../lib/report-work-pipeline');
    }
  });
});

test.each([undefined, 'other-demo'])('Demo progress rejects an absent or contradictory explicit scope: %s', async terrarium => {
  const app = express();
  app.use((req, _res, next) => {
    req.tPaths = { terrarium: { id: 'demo-arcadia' }, demo: true };
    next();
  });
  app.use(createArcadiaScopePolicyMiddleware());
  app.use((_req, res) => res.status(418).json({ unexpected: true }));
  const response = await request(app).get('/api/reports/progress').query({
    ...(terrarium ? { terrarium } : {}), reportId: 'synthetic-request'
  });
  expect(response.status).toBe(400);
  expect(response.body).toEqual({ error: 'An explicit valid report scope is required.', code: 'REPORT_SCOPE_REQUIRED' });
  expect(response.headers['cache-control']).toBe('private, no-store');
});
