import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReportRequests, isRestoredReadOnlyResponse } from '../../public/app/core/report-requests.js';
import { enterReports } from '../../public/app/features/reports/index.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { fetchAuthRole } from '../../public/app/features/auth/role.js';
import { appState } from '../../public/app/app-state.js';
import { absent, deferred, element, report, selected, setupReportsTestContext, teardownReportsTestContext } from './helpers/reports-test-context.js';

let controller;
afterEach(() => {
  teardownReportsTestContext(controller);
  vi.unstubAllGlobals();
  delete appState.restoredReadOnly;
});

describe('restored read-only Reports', () => {
  it('reads restored mode from the boot auth response', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false }), { headers: { 'x-gaia-restored-mode': 'read-only' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ enabled: false })));
    vi.stubGlobal('fetch', fetch);
    await fetchAuthRole();
    expect(appState.restoredReadOnly).toBe(true);
    await fetchAuthRole();
    expect(appState.restoredReadOnly).toBe(false);
  });

  it.each(['transport', 'non-ok'])('holds unknown mode on %s auth failure and preserves confirmed restored mode', async failure => {
    const fetch = failure === 'transport' ? vi.fn().mockRejectedValue(new Error('offline'))
      : vi.fn().mockResolvedValue(new Response('', { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await fetchAuthRole();
    expect(appState.restoredReadOnly).toBe('unknown');
    appState.restoredReadOnly = true;
    await fetchAuthRole();
    expect(appState.restoredReadOnly).toBe(true);
  });

  it.each([true, false])('holds unknown mode through failure until latest confirms restored=%s', async restored => {
    const setup = setupReportsTestContext();
    controller = setup.controller;
    const { ctx } = setup;
    ctx.state.restoredReadOnly = 'unknown';
    const pending = deferred();
    const fetch = vi.fn().mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(absent()), {
        headers: restored ? { 'x-gaia-restored-mode': 'read-only' } : {}
      })).mockImplementation(async () => new Response('', { status: 400 }));
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports,
      ...createReportRequests({ fetch, apiPathForTerrarium: url => url }) };
    enterReports(ctx);
    expect(element('btn-generate-report').disabled).toBe(true);
    await generateReport(ctx, selected('orchard'));
    expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(0);
    pending.reject(new Error('offline'));
    await vi.waitFor(() => expect(ctx.state.reportsView.latestCancel).toBeNull());
    expect(element('btn-generate-report').disabled).toBe(true);
    await loadLatestReport(ctx);
    expect(ctx.state.restoredReadOnly).toBe('unknown');
    expect(element('btn-generate-report').disabled).toBe(true);
    await loadLatestReport(ctx);
    expect(ctx.state.restoredReadOnly).toBe(restored);
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(element('btn-generate-report').textContent).toBe(restored ? 'View historical report' : 'Generate report');
    if (!restored) await generateReport(ctx, selected('orchard'));
    expect(fetch.mock.calls.filter(([url, options]) => new URL(url, 'http://localhost').pathname === '/api/reports' && options.method === 'POST')).toHaveLength(restored ? 0 : 1);
  });

  it('hides the cancelled latest status when compiling a historical report', async () => {
    const setup = setupReportsTestContext();
    controller = setup.controller;
    const { ctx } = setup;
    ctx.state.restoredReadOnly = true;
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports,
      requestLatestReport: vi.fn(() => new Promise(() => {})), requestReport: vi.fn().mockResolvedValue(report()) };
    enterReports(ctx);
    expect(element('reports-snapshot-status').hidden).toBe(false);
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-snapshot-status').hidden).toBe(true);
    expect(element('reports-status').hidden).toBe(false);
  });

  it.each(['pending', 'failed'])('uses GET when latest is %s', async mode => {
    const setup = setupReportsTestContext();
    controller = setup.controller;
    const { ctx } = setup;
    ctx.state.restoredReadOnly = true;
    const pending = deferred();
    const fetch = vi.fn((url) => {
      if (url.includes('/latest')) return pending.promise;
      return Promise.resolve(new Response(JSON.stringify(report())));
    });
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports,
      ...createReportRequests({ fetch, apiPathForTerrarium: url => url }) };
    enterReports(ctx);
    expect(element('btn-generate-report').textContent).toBe('View historical report');
    expect(element('btn-reload-report').disabled).toBe(true);
    if (mode === 'failed') {
      pending.reject(new Error('offline'));
      await pending.promise.catch(() => {});
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(element('btn-generate-report').textContent).toBe('View historical report');
    expect(element('btn-reload-report').disabled).toBe(true);
    await generateReport(ctx, selected('orchard'));
    expect(fetch.mock.calls.filter(([url, options]) => new URL(url, 'http://localhost').pathname === '/api/reports' && options.method === 'GET')).toHaveLength(1);
    expect(fetch.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(0);
  });

  it('times out a stalled historical GET and offers retry', async () => {
    const setup = setupReportsTestContext();
    controller = setup.controller;
    const { ctx } = setup;
    ctx.state.restoredReadOnly = true;
    vi.useFakeTimers();
    const requestReport = vi.fn(() => new Promise(() => {}));
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, requestReport };
    const attempt = generateReport(ctx, selected('orchard'));
    const signal = requestReport.mock.calls[0][0].signal;
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    await attempt;
    expect(signal.aborted).toBe(true);
    expect(ctx.state.reportsView.busy).toBe(false);
    expect(ctx.state.reportsView.retry).toBe(true);
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expect(element('reports-error').textContent).toContain('timed out');
    expect(element('reports-error').textContent).not.toContain('may have been saved');
  });

  it('detects hydration and compiles a downloadable historical report without POST', async () => {
    const setup = setupReportsTestContext();
    controller = setup.controller;
    const { ctx } = setup;
    const fetch = vi.fn(async url => new Response(JSON.stringify(url.includes('/latest') ? absent() : report()), {
      headers: { 'x-gaia-restored-mode': 'read-only', 'content-type': 'application/json' }
    }));
    const ports = createReportRequests({ fetch, apiPathForTerrarium: url => url });
    const latest = await ports.requestLatestReport({ scopeId: 'orchard' });
    expect(isRestoredReadOnlyResponse(latest)).toBe(true);
    expect(latest).toEqual(absent());
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, ...ports };
    await loadLatestReport(ctx);
    expect(element('btn-generate-report').textContent).toBe('View historical report');
    expect(element('btn-reload-report').disabled).toBe(true);
    await generateReport(ctx, selected('orchard'));
    expect(element('btn-download-report').disabled).toBe(false);
    expect(element('reports-metadata').textContent).toContain('Read-only historical report');
    expect(fetch.mock.calls.every(([, options]) => options.method === 'GET')).toBe(true);
    expect(fetch.mock.calls.some(([url]) => new URL(url, 'http://localhost').pathname === '/api/reports')).toBe(true);
    element('btn-download-report').click();
    expect(URL.createObjectURL).toHaveBeenCalled();
    ctx.state.demoModeActive = true;
    enterReports(ctx);
    expect(ctx.state.reportsView.restoredReadOnly).toBe(false);
  });

  it('handles a refused POST without suggesting a saved result', async () => {
    const setup = setupReportsTestContext();
    controller = setup.controller;
    const { ctx } = setup;
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports,
      requestReport: vi.fn().mockRejectedValue({ code: 'RESTORED_INSTALLATION_READ_ONLY' }) };
    await generateReport(ctx, selected('orchard'));
    expect(ctx.state.reportsView.restoredReadOnly).toBe(true);
    expect(element('reports-error').textContent).toContain('Reports cannot be saved');
    expect(element('reports-error').textContent).not.toContain('may have been saved');
    expect(element('reports-recovery').hidden).toBe(true);
  });
});
