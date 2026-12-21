'use strict';

const express = require('express');
const { createDemoService } = require('../lib/services/demo');

const LEGACY_FIXTURE_READ_ROUTES = [
  '/api/demo/terrariums',
  '/api/demo/baseline',
  '/api/demo/observations',
  '/api/demo/sensors/history',
  '/api/demo/setup-checks'
];

function rejectLegacyFixtureRead(req, res) {
  res.status(410).json({
    error: 'This endpoint has been retired. Use the normal scoped endpoint with ?terrarium=<your demo terrarium id> instead.',
    code: 'DEMO_LEGACY_ROUTE_RETIRED',
    available: false
  });
}

function sendDemoScopeError(err, res) {
  if (err?.code === 'DEMO_WORKSPACE_STALE') {
    res.status(409).json({ error: 'The Demo workspace changed. Reload before continuing.', code: err.code, available: false });
    return true;
  }
  if (err?.name === 'DemoScopeError' && typeof err.status === 'number' && err.code) {
    res.status(err.status).json({ error: err.message, code: err.code, available: false });
    return true;
  }
  return false;
}

function createDemoRouter(deps) {
  const service = deps.service || createDemoService(deps);
  const router = (deps.createRouter || express.Router)();

  router.get('/api/demo/status', (req, res) => {
    try {
      res.json(service.getDemoStatus(req));
    } catch (err) {
      if (!sendDemoScopeError(err, res)) throw err;
    }
  });

  router.post('/api/demo/provision', async (req, res, next) => {
    try {
      res.status(201).json(await service.provisionDemo(req));
    } catch (err) {
      if (!sendDemoScopeError(err, res)) next(err);
    }
  });

  router.post('/api/demo/reset', async (req, res, next) => {
    try {
      res.json(await service.resetDemo(req));
    } catch (err) {
      if (!sendDemoScopeError(err, res)) next(err);
    }
  });

  router.delete('/api/demo', async (req, res, next) => {
    try {
      res.json(await service.deleteDemo(req));
    } catch (err) {
      if (!sendDemoScopeError(err, res)) next(err);
    }
  });

  router.get('/api/demo/fixtures', (req, res) => {
    try {
      res.json(service.getDemoFixtures(req));
    } catch (err) {
      if (!sendDemoScopeError(err, res)) throw err;
    }
  });

  for (const legacyPath of LEGACY_FIXTURE_READ_ROUTES) router.get(legacyPath, rejectLegacyFixtureRead);

  return router;
}

module.exports = { createDemoRouter, rejectLegacyFixtureRead, sendDemoScopeError };
