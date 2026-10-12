'use strict';

const express = require('express');
const { createDiagnosticService } = require('../lib/services/diagnostic');

const ROUTE_GROUPS = {
  bundle: ['bundle'],
  context: ['context-dump', 'progress', 'reports']
};

function selectedRoutes(routes) {
  if (!routes) return new Set(['bundle', 'context-dump', 'progress', 'reports']);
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

  if (routes.has('reports')) {
    function explicitReportScope(req, res) {
      const explicit = typeof req.query?.terrarium === 'string' ? req.query.terrarium.trim() : '';
      const scoped = req.tPaths?.terrarium;
      if (!explicit || !scoped || scoped.id !== explicit) {
        res.status(400).json({ error: 'An explicit valid report scope is required.', code: 'REPORT_SCOPE_REQUIRED' });
        return null;
      }
      if (req.tPaths.demo === true) {
        res.status(503).json({ error: 'Synthetic report adapter unavailable.', code: 'REPORT_DEMO_UNAVAILABLE' });
        return null;
      }
      return explicit;
    }
    router.get('/api/reports', async (req, res) => {
      if (!explicitReportScope(req, res)) return;
      try {
        sendResult(res, await service.buildReport(req.tPaths, req.query));
      } catch (_) {
        return res.status(500).json({ error: 'Failed to compile report.', code: 'REPORT_GENERATION_FAILED' });
      }
    });
    router.get('/api/reports/progress', (req, res) => {
      const terrariumId = explicitReportScope(req, res);
      if (!terrariumId) return;
      const reportId = typeof req.query?.reportId === 'string' ? req.query.reportId : '';
      let progress = { status: 'idle' };
      try {
        if (typeof service.reportProgressExact === 'function') progress = service.reportProgressExact(terrariumId, reportId);
      } catch (_) {
        progress = { status: 'idle' };
      }
      return res.json({ ...progress, report_id: reportId || null });
    });
  }

  return router;
}

module.exports = { createDiagnosticRouter };
