'use strict';

const express = require('express');
const { createDiagnosticService, parseReportId } = require('../lib/services/diagnostic');
const { isBrandedWireHandle } = require('../lib/report-artifact-io');

const ROUTE_GROUPS = {
  bundle: ['bundle'],
  context: ['context-dump', 'progress', 'reports']
};

function selectedRoutes(routes) {
  if (!routes) return new Set(['bundle', 'context-dump', 'progress', 'reports']);
  return new Set(routes.flatMap(route => ROUTE_GROUPS[route] || [route]));
}

function sendResult(res, result) {
  const wireHandle = isBrandedWireHandle(result)
    ? result
    : (isBrandedWireHandle(result?.wireHandle)
      ? result.wireHandle
      : (isBrandedWireHandle(result?.body?.wireHandle)
        ? result.body.wireHandle
        : null));

  if (wireHandle) {
    const status = typeof result?.status === 'number' ? result.status : 200;
    return wireHandle.pipeResponse(res, status);
  }
  if (result && typeof result.status === 'number') return res.status(result.status).json(result.body);
  if (result && result.body !== undefined) return res.json(result.body);
  return res.json(result);
}

function sendCompileFailure(res, error, context = false) {
  if (res.headersSent) { res.destroy(); return; }
  const known = {
    DATA_REPORT_RANGE_INVALID: [400, 'Invalid report date range.'],
    REPORT_GENERATION_BUSY: [503, 'Report generation capacity is temporarily unavailable.'],
    REPORT_RESTORE_BLOCKED: [503, 'Report storage is temporarily unavailable.'],
    RESIDENT_CONTEXT_UNAVAILABLE: [503, 'Saved enclosure context is unavailable.'],
    RESIDENT_CONTEXT_AMBIGUOUS: [503, 'Saved enclosure context is ambiguous.']
  };
  const [status, message] = known[error?.code] || [500, context ? 'Failed to compile Data Report.' : 'Failed to compile report.'];
  return res.status(status).json({ error: message, code: known[error?.code] ? error.code : 'REPORT_GENERATION_FAILED' });
}

function createDiagnosticRouter(deps) {
  const service = deps.service || createDiagnosticService(deps);
  const router = (deps.createRouter || express.Router)();
  const routes = selectedRoutes(deps.routes);

  if (routes.has('bundle')) {
    router.get('/api/diagnostics/client-telemetry', (req, res) => {
      res.set('Cache-Control', 'no-store');
      return res.json(typeof deps.localAuthEnabled === 'function' && deps.localAuthEnabled() === true &&
        req.auth?.user && typeof deps.getBrowserTelemetryConfig === 'function'
        ? deps.getBrowserTelemetryConfig() : { enabled: false });
    });
    router.post('/api/diagnostics/bundle', async (req, res) => {
      const result = await service.diagnosticsBundle(req.body?.feedbackNote || '');
      if (result.status) return res.status(result.status).json(result.body);
      Object.entries(result.headers).forEach(([key, value]) => res.setHeader(key, value));
      return res.send(result.buffer);
    });
  }

  if (routes.has('context-dump')) {
    router.get('/api/context-dump', async (req, res) => {
      try { await sendResult(res, await service.contextDump(req.tPaths, req.query)); }
      catch (error) { sendCompileFailure(res, error, true); }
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
    function explicitLatestScope(req, res) {
      const explicit = req.query?.terrarium;
      const scoped = req.tPaths?.terrarium;
      if (typeof explicit !== 'string' || !explicit || explicit !== explicit.trim() ||
          !scoped || scoped.id !== explicit || req.tPaths.demo === true) {
        res.status(400).json({ error: 'An explicit valid report scope is required.', code: 'REPORT_SCOPE_REQUIRED' });
        return null;
      }
      return explicit;
    }

    function privateNoStore(res) {
      res.setHeader('Cache-Control', 'private, no-store');
    }

    function latestFailure(res, error) {
      const code = error?.code;
      const known = {
        REPORT_SCOPE_REQUIRED: [400, 'An explicit valid report scope is required.'],
        REPORT_WEEKLY_INVALID: [400, 'Invalid weekly report revision.'],
        REPORT_WEEKLY_ABSENT: [404, 'Weekly report unavailable.'],
        REPORT_SCOPE_UNAVAILABLE: [404, 'The requested report scope is unavailable.'],
        REPORT_GENERATION_IN_PROGRESS: [409, 'A report is already being generated for this scope.'],
        REPORT_GENERATION_BUSY: [503, 'Report generation capacity is temporarily unavailable.'],
        REPORT_GENERATION_FAILED: [500, 'Failed to compile report.'],
        REPORT_VALIDATION_FAILED: [500, 'Failed to validate report.'],
        REPORT_SAVE_FAILED: [503, 'The latest report could not be saved.'],
        REPORT_SAVE_TOO_LARGE: [503, 'The latest report exceeds the storage limit.'],
        REPORT_SAVE_UNCERTAIN: [503, 'The latest report save outcome is uncertain. Read the latest report to reconcile.'],
        REPORT_LATEST_UNAVAILABLE: [503, 'The latest report is unavailable.'],
        REPORT_RESTORE_BLOCKED: [503, 'Report storage is temporarily unavailable.'],
        RESIDENT_CONTEXT_UNAVAILABLE: [503, 'Saved enclosure context is unavailable.'],
        RESIDENT_CONTEXT_AMBIGUOUS: [503, 'Saved enclosure context is ambiguous.']
      };
      const [status, message] = known[code] || [503, 'The latest report is unavailable.'];
      return res.status(status).json({ error: message, code: known[code] ? code : 'REPORT_LATEST_UNAVAILABLE' });
    }

    async function readWeeklyArchive(req, res) {
      privateNoStore(res);
      const id = explicitLatestScope(req, res);
      if (!id) return;
      if (req.query.archive !== 'weekly') return res.status(400).json({ code: 'REPORT_ARCHIVE_INVALID', error: 'Unknown report archive.' });
      try { return await sendResult(res, await service.weeklyReports.get(req.tPaths, id, req.query.revision)); }
      catch (error) { return latestFailure(res, error); }
    }

    router.get('/api/reports/latest', async (req, res) => {
      privateNoStore(res);
      const terrariumId = explicitLatestScope(req, res);
      if (!terrariumId) return;
      try {
        if (typeof service.getLatestReport !== 'function') throw Object.assign(new Error(), { code: 'REPORT_LATEST_UNAVAILABLE' });
        const result = await service.getLatestReport(req.tPaths, terrariumId);
        try {
          if (typeof service.reportProgressV2 === 'function') {
            const activeProgress = await service.reportProgressV2(req.tPaths, terrariumId, null);
            if (activeProgress?.status === 'generating') res.setHeader('X-Gaia-Report-Generating', activeProgress.report_id || '1');
          }
          if (typeof service.weeklyReports?.getRunningForScope === 'function') {
            const revisions = typeof service.weeklyReports.listRevisions === 'function' ? service.weeklyReports.listRevisions(req.tPaths) : [];
            const weeklyState = service.weeklyReports.getRunningForScope(terrariumId, revisions);
            if (weeklyState?.running) res.setHeader('X-Gaia-Weekly-Generating', weeklyState.running_week || '1');
          }
        } catch (_) {}
        return await sendResult(res, result);
      } catch (error) {
        return latestFailure(res, error);
      }
    });

    router.post('/api/reports', async (req, res) => {
      privateNoStore(res);
      const terrariumId = explicitLatestScope(req, res);
      if (!terrariumId) return;
      const parsed = parseReportId(req.query, { allowMissing: true });
      if (!parsed.valid) {
        return res.status(400).json({ error: 'An explicit valid report identifier is required.', code: 'REPORT_GENERATION_FAILED' });
      }
      try {
        if (typeof service.generateLatestReport !== 'function') throw Object.assign(new Error(), { code: 'REPORT_SAVE_FAILED' });
        const result = await service.generateLatestReport(req.tPaths, req.query, terrariumId);
        if (result?.status && result?.body?.code && ['RESIDENT_CONTEXT_UNAVAILABLE', 'RESIDENT_CONTEXT_AMBIGUOUS'].includes(result.body.code)) {
          const message = result.body.code === 'RESIDENT_CONTEXT_AMBIGUOUS'
            ? 'Saved enclosure context is ambiguous.'
            : 'Saved enclosure context is unavailable.';
          return res.status(result.status).json({ error: message, code: result.body.code });
        }
        return await sendResult(res, result);
      } catch (error) {
        return latestFailure(res, error);
      }
    });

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
      if (req.query.archive !== undefined) return readWeeklyArchive(req, res);
      if (!explicitReportScope(req, res)) return;
      try {
        await sendResult(res, await service.buildReport(req.tPaths, req.query));
      } catch (error) {
        return sendCompileFailure(res, error);
      }
    });
    router.get('/api/reports/progress', async (req, res) => {
      privateNoStore(res);
      const terrariumId = explicitReportScope(req, res);
      if (!terrariumId) return;

      if (typeof service.reportProgressV2 === 'function') {
        const parsed = parseReportId(req.query, { allowMissing: true });
        if (!parsed.valid) {
          return res.json({
            contract_version: 'keeper-report-progress-v2',
            scope: { id: terrariumId, kind: 'enclosure' },
            report_id: '',
            status: 'unknown'
          });
        }
        const reportId = parsed.reportId;
        if (!reportId) {
          try {
            const progress = await service.reportProgressV2(req.tPaths, terrariumId, null);
            return res.json(progress && ['idle', 'generating'].includes(progress.status) ? progress : { status: 'idle', report_id: null });
          } catch (_) {
            return res.json({ status: 'idle', report_id: null });
          }
        }
        try {
          const progress = await service.reportProgressV2(req.tPaths, terrariumId, reportId);
          return res.json(progress);
        } catch (_) {
          return res.json({
            contract_version: 'keeper-report-progress-v2',
            scope: { id: terrariumId, kind: 'enclosure' },
            report_id: reportId,
            status: 'unknown'
          });
        }
      }

      const reportId = typeof req.query?.reportId === 'string' ? req.query.reportId : '';
      let progress = { status: 'idle' };
      try {
        if (typeof service.reportProgressExact === 'function') {
          progress = service.reportProgressExact(terrariumId, reportId);
        }
      } catch (_) {
        progress = { status: 'idle' };
      }
      return res.json({ ...progress, report_id: reportId || null });
    });
  }

  return router;
}

module.exports = { createDiagnosticRouter };
