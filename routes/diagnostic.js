'use strict';

const express = require('express');
const { createDiagnosticService } = require('../lib/services/diagnostic');

const ROUTE_GROUPS = {
  bundle: ['bundle'],
  context: ['context-dump', 'progress']
};

function selectedRoutes(routes) {
  if (!routes) return new Set(['bundle', 'context-dump', 'progress']);
  return new Set(routes.flatMap(route => ROUTE_GROUPS[route] || [route]));
}

function sendResult(res, result) {
  if (result.status) return res.status(result.status).json(result.body);
  return res.json(result.body);
}

function createDiagnosticRouter(deps) {
  const service = deps.service || createDiagnosticService(deps);
  const router = (deps.createRouter || express.Router)();
  const routes = selectedRoutes(deps.routes);

  if (routes.has('bundle')) {
    router.post('/api/diagnostics/bundle', async (req, res) => {
      const result = await service.diagnosticsBundle(req.body?.feedbackNote || '');
      if (result.status) return res.status(result.status).json(result.body);
      Object.entries(result.headers).forEach(([key, value]) => res.setHeader(key, value));
      return res.send(result.buffer);
    });
  }

  if (routes.has('context-dump')) {
    router.get('/api/context-dump', async (req, res) => {
      sendResult(res, await service.contextDump(req.tPaths, req.query));
    });
  }

  if (routes.has('context-dump') || routes.has('progress')) {
    router.get('/api/data-report/progress', (req, res) => {
      const terrariumId = req.tPaths?.terrarium?.id || req.query.terrarium || req.query.terrariumId;
      const reportId = req.query.reportId || req.query.report_id;
      const progress = typeof service.reportProgress === 'function'
        ? service.reportProgress(terrariumId, reportId)
        : { status: 'idle' };
      return res.json(progress);
    });
  }

  return router;
}

module.exports = { createDiagnosticRouter };
