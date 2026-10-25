import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createReportRequests } from '../../public/app/core/report-requests.js';
import { invalidateReports } from '../../public/app/features/reports/index.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { checkPendingReport } from '../../public/app/features/reports/recovery.js';
import {
  element, deferred, selected, report, snapshot,
  setupReportsTestContext, teardownReportsTestContext
} from './helpers/reports-test-context.js';

let ctx, controller, server, worker, heldLatest;
let requests, latestHeaders, latestOutcome;

beforeEach(async () => {
  ({ ctx, controller } = setupReportsTestContext());
  // Let the shared helper's initial hydration finish before installing the real HTTP ports.
  await Promise.resolve();
  requests = [];
  latestHeaders = deferred();
  heldLatest = null;
  worker = null;
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const scopeId = url.searchParams.get('terrarium');
    const reportId = url.searchParams.get('reportId');
    requests.push({ method: req.method, path: url.pathname, scopeId, reportId });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && url.pathname === '/api/reports') {
      // A complete, immediate response leaves an uncertain attempt; only latest is held.
      res.writeHead(409);
      res.end(JSON.stringify({ error: 'Already generating', code: 'REPORT_GENERATION_IN_PROGRESS' }));
    } else if (req.method === 'GET' && url.pathname === '/api/reports/progress') {
      res.end(JSON.stringify({
        contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' },
        report_id: reportId, status: 'generating', stage: 'acquisition', pct: 24,
        action: 'Reading enclosure history…', cursor_date: '2026-06-20'
      }));
    } else if (req.method === 'GET' && url.pathname === '/api/reports/latest') {
      const body = JSON.stringify(latestOutcome === 'saved'
        ? snapshot(report(), { report_id: ctx.state.reportsView.pending.reportId })
        : { error: 'Unavailable', code: 'REPORT_LATEST_UNAVAILABLE' });
      res.writeHead(latestOutcome === 'saved' ? 200 : 503);
      // Send headers and almost all JSON, but withhold its final byte and EOF.
      // The production response.json()/error-body reader must wait for release.
      res.write(body.slice(0, -1));
      heldLatest = { response: res, release: () => res.end(body.slice(-1)) };
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const ports = createReportRequests({
    apiPathForTerrarium: path => path,
    fetch: async (path, options) => {
      const response = await globalThis.fetch(new URL(path, origin), options);
      if (path.startsWith('/api/reports/latest?')) latestHeaders.resolve(response);
      return response; // Native Response: no ready-object or decoder substitution.
    }
  });
  ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, ...ports };
});

afterEach(async () => {
  teardownReportsTestContext(controller);
  await worker;
  if (server) {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
});

function expectAcquisition() {
  expect(element('reports-progress').hidden).toBe(false);
  expect(element('reports-progress').dataset.state).toBe('confirmed');
  expect(element('reports-progress-stage').textContent).toBe('Reading enclosure history');
  expect(element('reports-progress-date').textContent).toBe(': Jun 20, 2026');
  expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('24');
  expect(element('reports-progress-percent').textContent).toBe('24%');
  expect(element('reports-progress-fill').style.width).toBe('24%');
  expect(element('reports-status').textContent).not.toContain('Report ready and saved');
}

describe('Foreground recovery through real HTTP decoding', () => {
  it.each(['saved', 'http-failure'])('paints validated acquisition before the held latest body settles, then handles %s', async outcome => {
    latestOutcome = outcome;
    await generateReport(ctx, { ...selected('orchard'),
      range: { timeframe: 'custom', startDate: '2026-06-11', endDate: '2026-07-10' } });
    const view = ctx.state.reportsView;
    const attempt = view.pending;
    expect(attempt).toBeTruthy();
    ctx.deps.getActiveTabId.mockReturnValue('tab-overview');
    invalidateReports(ctx, { reason: 'tab-exit' });
    expect(element('reports-progress').hidden).toBe(true);

    ctx.deps.getActiveTabId.mockReturnValue('tab-reports');
    window.dispatchEvent(new Event('focus'));
    worker = view.checkPromise;
    expect(worker).toBeTruthy();
    let settled = false;
    worker.then(() => { settled = true; });
    const response = await latestHeaders.promise;
    await Promise.resolve();
    // The production reader has started consuming the real, incomplete HTTP body.
    expect(response.bodyUsed).toBe(true);
    expect(heldLatest.response.writableFinished).toBe(false);
    expect(settled).toBe(false);
    expectAcquisition();
    expect(view.pending).toBe(attempt);
    expect(view.result).toBeNull();
    expect(view.snapshot).toBeFalsy();
    expect(element('btn-reload-report').disabled).toBe(false);

    // First paint is fixed, not continuing freshness: a later progress-only check
    // joins this held worker rather than issuing another progress GET.
    const joining = checkPendingReport(ctx, { includeLatest: false, manual: false });
    expect(joining).toBe(worker);
    expect(view.checkPromise).toBe(worker);
    expectAcquisition();
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/reports', 'GET /api/reports/progress', 'GET /api/reports/latest'
    ]);
    expect(requests.every(request => request.scopeId === attempt.scopeId)).toBe(true);
    expect(requests[0].reportId).toBe(attempt.reportId);
    expect(requests[1].reportId).toBe(attempt.reportId);

    heldLatest.release();
    await worker;
    expect(view.checkPromise).toBeNull();
    expect(view.checkCancel).toBeNull();
    expect(view.check).toBeNull();
    if (outcome === 'saved') {
      expect(view.pending).toBeNull();
      expect(view.snapshot.report_id).toBe(attempt.reportId);
      expect(view.result.markdown).toBe(report().markdown);
      expect(element('reports-result').hidden).toBe(false);
      expect(element('reports-metadata').textContent).toContain('Saved snapshot');
      expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('100');
      expect(element('reports-progress-percent').textContent).toBe('100%');
      expect(element('reports-status').textContent).toContain('Report ready and saved');
    } else {
      expectAcquisition();
      expect(view.pending).toBe(attempt);
      expect(view.result).toBeNull();
      expect(view.snapshot).toBeFalsy();
      expect(element('reports-snapshot-status').hidden).toBe(true);
      expect(element('btn-reload-report').disabled).toBe(false);
      expect(element('btn-generate-report').disabled).toBe(true);
    }
    expect(requests).toHaveLength(3);
  });
});
