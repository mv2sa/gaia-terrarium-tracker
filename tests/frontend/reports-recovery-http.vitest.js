import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReportRequests } from '../../public/app/core/report-requests.js';
import { invalidateReports } from '../../public/app/features/reports/index.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { checkPendingReport } from '../../public/app/features/reports/recovery.js';
import {
  element, deferred, selected, report, snapshot, absent,
  setupReportsTestContext, teardownReportsTestContext
} from './helpers/reports-test-context.js';

let ctx, controller, server, worker, heldLatest;
let requests, latestHeaders, latestOutcome, progressReceipt, latestBodies, latestResponses;

beforeEach(async () => {
  ({ ctx, controller } = setupReportsTestContext());
  // Let the shared helper's initial hydration finish before installing the real HTTP ports.
  await Promise.resolve();
  requests = [];
  progressReceipt = { stage: 'acquisition', pct: 24, action: 'Reading enclosure history…', cursor_date: '2026-06-20' };
  latestHeaders = deferred();
  latestBodies = [];
  latestResponses = [];
  heldLatest = null;
  worker = null;
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const scopeId = url.searchParams.get('terrarium');
    const reportId = url.searchParams.get('reportId');
    requests.push({ method: req.method, path: url.pathname, scopeId, reportId,
      savedReceiptSequence: ctx.state.reportsView.pending?.savedReceiptSequence || 0 });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && url.pathname === '/api/reports') {
      // A complete, immediate response leaves an uncertain attempt; only latest is held.
      res.writeHead(409);
      res.end(JSON.stringify({ error: 'Already generating', code: 'REPORT_GENERATION_IN_PROGRESS' }));
    } else if (req.method === 'GET' && url.pathname === '/api/reports/progress') {
      res.end(JSON.stringify({
        contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' },
        report_id: reportId, status: 'generating', ...progressReceipt
      }));
    } else if (req.method === 'GET' && url.pathname === '/api/reports/latest') {
      const envelope = latestOutcome === 'absent' ? absent(scopeId)
        : latestOutcome === 'http-failure' ? { error: 'Unavailable', code: 'REPORT_LATEST_UNAVAILABLE' }
          : snapshot(report(scopeId), { report_id: latestOutcome === 'saved'
            ? ctx.state.reportsView.pending.reportId : latestOutcome === 'old' ? 'older-request' : 'newer-request' });
      const body = JSON.stringify(envelope);
      res.writeHead(latestOutcome === 'http-failure' ? 503 : 200);
      // Send headers and almost all JSON, but withhold its final byte and EOF.
      // The production response.json()/error-body reader must wait for release.
      res.write(body.slice(0, -1));
      heldLatest = { response: res, envelope, release: () => res.end(body.slice(-1)) };
      latestBodies.push(heldLatest);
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
      if (path.startsWith('/api/reports/latest?')) {
        latestResponses.push(response);
        latestHeaders.resolve(response);
      }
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

function expectProgress(pct = 24, stage = 'Reading enclosure history', date = ': Jun 20, 2026') {
  expect(element('reports-progress').hidden).toBe(false);
  expect(element('reports-progress').dataset.state).toBe('confirmed');
  expect(element('reports-progress-stage').textContent).toBe(stage);
  expect(element('reports-progress-date').textContent).toBe(date);
  expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe(String(pct));
  expect(element('reports-progress-percent').textContent).toBe(`${pct}%`);
  expect(element('reports-progress-fill').style.width).toBe(`${pct}%`);
  expect(element('reports-status').textContent).not.toContain('Report ready and saved');
}

async function holdPreSaveLatest(initial, manual) {
  latestOutcome = initial;
  await generateReport(ctx, { ...selected('orchard'),
    range: { timeframe: 'custom', startDate: '2026-06-11', endDate: '2026-07-10' } });
  const attempt = ctx.state.reportsView.pending;
  worker = checkPendingReport(ctx, { manual });
  await latestHeaders.promise;
  await Promise.resolve();
  expect(latestResponses[0].bodyUsed).toBe(true);
  expectProgress();
  for (const receipt of [
    { stage: 'acquisition', pct: 58, action: 'Reading enclosure history…', cursor_date: '2026-07-01' },
    { stage: 'calculation', pct: 86 },
    { status: 'saved' }
  ]) {
    progressReceipt = receipt;
    await checkPendingReport(ctx, { includeLatest: false, manual: false });
  }
  expectProgress(86, 'Calculating report…', '');
  expect(attempt.savedReceipt).toBe(true);
  expect(latestBodies[0].response.writableFinished).toBe(false);
  expect(latestBodies).toHaveLength(1);
  return attempt;
}

function expectUnconfirmed(attempt, manual) {
  const view = ctx.state.reportsView;
  expect(view.pending).toBe(attempt);
  expect(view.result).toBeNull();
  expect(view.snapshot).toBeFalsy();
  expect(attempt.checkedUnknown).toBe(false);
  expect(element('reports-recovery').hidden).toBe(true);
  expect(element('btn-generate-report').disabled).toBe(true);
  expect(element('btn-reload-report').disabled).toBe(manual);
  expect(element('reports-snapshot-status').textContent).not.toContain('This request was saved, but');
  expectProgress(86, 'Calculating report…', '');
}

describe('Foreground recovery through real HTTP decoding', () => {
  it('accepts a matching held body immediately even when its GET began before the saved receipt', async () => {
    const attempt = await holdPreSaveLatest('saved', false);
    latestBodies[0].release(); await worker;
    expect(ctx.state.reportsView.snapshot.report_id).toBe(attempt.reportId);
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expect(latestBodies).toHaveLength(1);
    expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
  });

  it.each([
    ['old', 'saved', false], ['absent', 'saved', true],
    ['old', 'superseded', true], ['absent', 'superseded', false],
    ['old', 'absent', false], ['absent', 'absent', true]
  ])('requires a post-receipt latest read after held %s before accepting %s (manual: %s)', async (initial, fresh, manual) => {
    const attempt = await holdPreSaveLatest(initial, manual);
    const first = latestBodies[0];
    expect(first.envelope.report_id).not.toBe(attempt.reportId);
    latestOutcome = fresh;
    first.release();
    await vi.waitFor(() => {
      expect(latestBodies).toHaveLength(2);
      expect(latestResponses[1]?.bodyUsed).toBe(true);
    });
    expectUnconfirmed(attempt, manual);
    expect(ctx.state.reportsView.checkPromise).toBe(worker);
    const latestReads = requests.filter(request => request.path === '/api/reports/latest');
    expect(latestReads.map(request => request.savedReceiptSequence)).toEqual([0, 1]);
    expect(first.response.writableFinished).toBe(true);
    // Repeated saved receipts cannot invalidate a genuinely post-save read or
    // cause another latest GET while its body remains held.
    await checkPendingReport(ctx, { includeLatest: false, manual: false });
    expectUnconfirmed(attempt, manual);
    expect(latestBodies).toHaveLength(2);
    if (manual) expect(checkPendingReport(ctx)).toBe(worker);
    latestBodies[1].release();
    await worker;
    const view = ctx.state.reportsView;
    expect(view.pending).toBeNull();
    if (fresh === 'saved') {
      expect(view.snapshot.report_id).toBe(attempt.reportId);
      expect(element('reports-progress-percent').textContent).toBe('100%');
      expect(element('reports-status').textContent).toContain('Report ready and saved');
    } else {
      expect(element('reports-progress-percent').textContent).toBe('86%');
      expect(element('reports-snapshot-status').textContent).toContain('This request was saved, but');
      expect(element('reports-snapshot-status').textContent).toContain(fresh === 'absent'
        ? 'no saved report is available now' : 'the latest saved report is from another request');
      expect(view.snapshot?.report_id).toBe(fresh === 'absent' ? undefined : 'newer-request');
    }
    expect(view.progressFlight).toBeNull();
    expect(view.checkCancel).toBeNull();
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(latestBodies).toHaveLength(2);
    expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
  });

  it.each([false, true])('keeps the save unconfirmed if the fresh post-receipt HTTP body fails (manual: %s)', async manual => {
    const attempt = await holdPreSaveLatest('old', manual);
    latestOutcome = 'http-failure';
    latestBodies[0].release();
    await vi.waitFor(() => expect(latestBodies).toHaveLength(2));
    expectUnconfirmed(attempt, manual);
    latestBodies[1].release(); await worker;
    expectUnconfirmed(attempt, false);
    if (manual) expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(requests.filter(request => request.method === 'POST')).toHaveLength(1);
    expect(latestBodies).toHaveLength(2);
  });

  it.each(['saved', 'http-failure'])('keeps validated progress fresh while the real latest body is held, then handles %s', async outcome => {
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
    // Foreground generating receipts are progress-only. Explicitly request a
    // latest-inclusive passive reconciliation to exercise the held body.
    checkPendingReport(ctx, { manual: false });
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
    expectProgress();
    expect(view.pending).toBe(attempt);
    expect(view.result).toBeNull();
    expect(view.snapshot).toBeFalsy();
    expect(element('btn-reload-report').disabled).toBe(false);

    // The progress slot is free before latest EOF; joining latest must not
    // prevent real cursor and calculation receipts from reaching the DOM.
    progressReceipt = { stage: 'acquisition', pct: 58, action: 'Reading enclosure history…', cursor_date: '2026-07-01' };
    const joining = checkPendingReport(ctx, { includeLatest: false, manual: false });
    expect(joining).not.toBe(worker);
    expect(checkPendingReport(ctx, { includeLatest: false, manual: false })).toBe(joining);
    await joining;
    expect(view.checkPromise).toBe(worker);
    expectProgress(58, 'Reading enclosure history', ': Jul 1, 2026');
    progressReceipt = { stage: 'calculation', pct: 86 };
    // The real observation timer, not another explicit check, acquires 86%.
    await vi.waitFor(() => expectProgress(86, 'Calculating report…', ''), { timeout: 2000 });
    expect(heldLatest.response.writableFinished).toBe(false);
    expect(settled).toBe(false);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'POST /api/reports', 'GET /api/reports/progress', 'GET /api/reports/latest',
      'GET /api/reports/progress', 'GET /api/reports/progress'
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
      expectProgress(86, 'Calculating report…', '');
      expect(view.pending).toBe(attempt);
      expect(view.result).toBeNull();
      expect(view.snapshot).toBeFalsy();
      expect(element('reports-snapshot-status').hidden).toBe(true);
      expect(element('btn-reload-report').disabled).toBe(false);
      expect(element('btn-generate-report').disabled).toBe(true);
    }
    expect(view.progressFlight).toBeNull();
    expect(requests).toHaveLength(5);
  });
});
