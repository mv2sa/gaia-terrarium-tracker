import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';
import {
  element,
  deferred,
  selected,
  report,
  snapshot,
  absent,
  setupReportsTestContext,
  teardownReportsTestContext,
  change,
  submit
} from './helpers/reports-test-context.js';

let ctx;
let controller;
beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
  const ports = ctx.state.reportsView.ports;
  ctx.state.reportsView.ports = { ...ports,
    requestReport: async args => {
      const response = await ctx.deps.requestReport(args);
      return response?.contract_version === 'keeper-report-latest-v1' && !Object.hasOwn(response, 'report_id')
        ? { ...response, report_id: args.reportId } : response;
    },
    requestReportProgress: async args => ({ contract_version: 'keeper-report-progress-v2',
      scope: { id: args.scopeId, kind: 'enclosure' }, report_id: args.reportId,
      status: 'unknown', ...await ctx.deps.requestReportProgress(args) }) };
});

describe('Correlated GET-only recovery', () => {
  beforeEach(() => {
    // No compatibility fixture adapter: these cases exercise missing/wrong IDs as received.
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports,
      requestReport: ctx.deps.requestReport, requestReportProgress: ctx.deps.requestReportProgress };
  });
  const progress = (status, overrides = {}) => ({ contract_version: 'keeper-report-progress-v2',
    scope: { id: 'orchard', kind: 'enclosure' }, report_id: ctx.state.reportsView.pending.reportId, status, ...overrides });
  async function uncertain() {
    ctx.deps.requestReport.mockRejectedValue(new Error('lost response'));
    await generateReport(ctx, selected('orchard'));
    return ctx.state.reportsView.pending.reportId;
  }

  it.each([
    ['unknown', 'automatic'], ['uncertain', 'automatic'],
    ['unknown', 'foreground'], ['uncertain', 'foreground'],
    ['unknown', 'manual'], ['uncertain', 'manual']
  ])('keeps a healthy POST pending after %s from the first %s check and accepts its later receipt', async (status, trigger) => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const signal = ctx.deps.requestReport.mock.calls[0][0].signal;
    ctx.deps.requestReportProgress.mockResolvedValue(progress(status));
    ctx.deps.requestLatestReport.mockResolvedValue(absent());
    if (trigger === 'automatic') await vi.advanceTimersByTimeAsync(1100);
    else {
      await vi.advanceTimersByTimeAsync(300);
      if (trigger === 'manual') await loadLatestReport(ctx);
      else {
        const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        visible.mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(0);
      }
    }
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    expect(attempt.postInFlight).toBe(true);
    expect(ctx.state.reportsView.busy).toBe(true);
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('btn-generate-report').disabled).toBe(true);
    const exact = report('orchard', { markdown: '# Matching late receipt\n' });
    body.resolve(snapshot(exact, { report_id: attempt.reportId }));
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state.reportsView.result).toBe(exact);
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400); // Wait for the saved-only completion transition to hide.
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['network', 'invalid', 'timeout'])('resumes bounded automatic GET observation after a transient %s failure', async fault => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    const generating = progress('generating', { stage: 'calculation', pct: 40 });
    ctx.deps.requestReportProgress.mockReset().mockResolvedValueOnce(generating);
    if (fault === 'network') ctx.deps.requestReportProgress.mockRejectedValueOnce(new Error('private transport detail'));
    else ctx.deps.requestReportProgress.mockResolvedValueOnce(fault === 'invalid' ? { status: 'generating' } : new Promise(() => {}));
    ctx.deps.requestReportProgress.mockResolvedValue(generating);
    await vi.advanceTimersByTimeAsync(fault === 'timeout' ? 4000 : 2000);
    expect(element('reports-progress-notice')).toBeNull();
    expect(element('reports-snapshot-status').textContent).not.toContain('Could not check');
    expect(element('reports-snapshot-status').textContent).not.toContain('could not be loaded');
    await vi.advanceTimersByTimeAsync(3000);
    expect(ctx.deps.requestReportProgress.mock.calls.length).toBeGreaterThan(3);
    expect(ctx.deps.requestReportProgress.mock.calls.length).toBeLessThanOrEqual(5);
    expect(element('reports-progress-notice')).toBeNull();
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    invalidateReports(ctx, { reason: 'tab-exit' });
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    const calls = ctx.deps.requestReportProgress.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(calls);
  });

  it('starts GET recovery after transport loss before any generating observation without focus or another POST', async () => {
    vi.useFakeTimers();
    const id = await uncertain();
    const exact = report('orchard', { markdown: '# Saved after transport loss\n' });
    ctx.deps.requestReportProgress.mockResolvedValueOnce(progress('generating', { stage: 'saving', pct: 99 }))
      .mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(exact, { report_id: id }));
    await vi.advanceTimersByTimeAsync(2100);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(2);
    expect(ctx.state.reportsView.result).toBe(exact);
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits through unknown admission checks but releases a hung POST and observer at the original deadline', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    ctx.deps.requestReportProgress.mockResolvedValue(progress('unknown'));
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    await pending;
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    expect(ctx.state.reportsView.pending.postInFlight).toBe(false);
    expect(element('reports-error').textContent).toContain('within 20 minutes');
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(blockingReasons()).not.toContain('data-report');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['different', 'legacy', 'absent'])('settles an exact saved receipt with %s latest without presenting that slot as the original report', async kind => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    const current = report('orchard', { markdown: '# Other saved report\n' });
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(kind === 'absent' ? absent()
      : snapshot(current, kind === 'different' ? { report_id: 'another-client-request' } : {}));
    await loadLatestReport(ctx);
    await pending;
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(element('reports-snapshot-status').textContent).toContain('This request was saved');
    expect(element('reports-snapshot-status').textContent).toContain(kind === 'different' ? 'from another request'
      : kind === 'legacy' ? 'cannot be matched' : 'no saved report is available');
    expect(element('reports-status').textContent).not.toContain('Report ready and saved');
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).not.toBe('100');
    expect(ctx.state.reportsView.result).toBe(kind === 'absent' ? null : current);
    body.resolve(snapshot(report(), { report_id: id }));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state.reportsView.result).toBe(kind === 'absent' ? null : current);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['matching', 'different'])('retains a confirmed saved receipt through latest-read failure and terminal-metadata expiry (%s slot)', async kind => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    ctx.deps.requestReportProgress.mockResolvedValueOnce(progress('saved')).mockResolvedValue(progress('unknown'));
    ctx.deps.requestLatestReport.mockRejectedValueOnce(new Error('temporarily unreadable'));
    await loadLatestReport(ctx);
    expect(ctx.state.reportsView.pending.savedReceipt).toBe(true);
    expect(element('btn-generate-report').disabled).toBe(true);
    const latest = report('orchard', { markdown: '# Available latest slot\n' });
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(latest, { report_id: kind === 'matching' ? id : 'different-request' }));
    await vi.advanceTimersByTimeAsync(1000);
    await pending;
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.state.reportsView.result).toBe(latest);
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(element('reports-error').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['saved', 'synthetic'])('rejects an uncorrelated %s POST receipt while retaining a recovery action', async status => {
    ctx.deps.requestReport.mockResolvedValue(snapshot(report(), status === 'synthetic' ? { status, saved_at: null } : {}));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(true);
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).not.toBe('100');
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.state.reportsView.pending).toBeTruthy();
  });

  it('recovers a saved result after transport loss on foreground return without another POST', async () => {
    vi.useFakeTimers();
    const id = await uncertain();
    const exact = report('orchard', { markdown: '# Exact recovered bytes\n' });
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(exact, { report_id: id }));
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('blur'));
    visible.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state.reportsView.result).toBe(exact);
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('100');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles a hung POST decoder by independent matching GETs and ignores its late failure', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    expect(element('btn-reload-report').disabled).toBe(false);
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: id }));
    await loadLatestReport(ctx);
    await pending;
    body.reject(new Error('late decode failure'));
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-error').hidden).toBe(true);
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(blockingReasons()).not.toContain('data-report');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a matching original receipt win a hung recovery read and clears both waits', async () => {
    vi.useFakeTimers();
    const body = deferred();
    const check = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    ctx.deps.requestReportProgress.mockReturnValue(check.promise);
    const checking = loadLatestReport(ctx);
    body.resolve(snapshot(report(), { report_id: id }));
    await pending;
    await checking;
    check.resolve({ status: 'failed', code: 'REPORT_SAVE_FAILED' });
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    expect(element('reports-error').hidden).toBe(true);
    expect(element('btn-generate-report').disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('continues exact active GET observation when the original transport fails just after foreground reattach', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'calculation', pct: 50 }));
    await loadLatestReport(ctx);
    body.reject(new Error('late transport loss'));
    await pending;
    expect(element('reports-progress').hidden).toBe(false);
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: id }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(element('reports-error').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['REPORT_GENERATION_FAILED', 'REPORT_VALIDATION_FAILED', 'REPORT_SAVE_TOO_LARGE'])
  ('releases a hung POST after exact definite failure %s without another generation', async code => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    ctx.deps.requestReportProgress.mockResolvedValue(progress('failed', { code }));
    await loadLatestReport(ctx);
    await pending;
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(element('reports-error').textContent).toContain(code);
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(blockingReasons()).not.toContain('data-report');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds reattached generating observation without an unload lock or automatic POST', async () => {
    vi.useFakeTimers();
    await uncertain();
    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'calculation', pct: 55 }));
    await loadLatestReport(ctx);
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.state.reportsView.pending).toBeTruthy();
    expect(blockingReasons()).not.toContain('data-report');
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['old', 'legacy', 'absent'])('keeps %s latest distinct from this attempt and requires deliberate acknowledgment', async kind => {
    await uncertain();
    const attempt = ctx.state.reportsView.pending;
    ctx.deps.requestReportProgress.mockResolvedValue(progress('unknown'));
    ctx.deps.requestLatestReport.mockResolvedValue(kind === 'absent' ? absent() : snapshot(report(), kind === 'old' ? { report_id: 'older' } : {}));
    await loadLatestReport(ctx);
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('reports-recovery').hidden).toBe(false);
    expect(element('reports-snapshot-status').textContent).toContain('still unconfirmed');
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).not.toBe('100');
    submit();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    ctx.deps.requestReport.mockImplementation(async ({ reportId }) => snapshot(report(), { report_id: reportId }));
    change('reports-recovery-ack', true);
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(element('btn-generate-report').textContent).toBe('Generate another report…');
    submit();
    await vi.waitFor(() => expect(ctx.state.reportsView.pending).toBeNull());
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
    expect(ctx.deps.requestReport.mock.calls[1][0].reportId).not.toBe(attempt.reportId);
  });

  it.each(['wrong-progress', 'malformed-progress', 'corrupt-latest', 'unavailable-latest'])('does not certify or unlock a %s check', async kind => {
    await uncertain();
    ctx.deps.requestReportProgress.mockResolvedValue(kind === 'malformed-progress' ? { status: 'saved' }
      : progress('saved', kind === 'wrong-progress' ? { report_id: 'wrong' } : {}));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: 'wrong' }));
    if (kind === 'corrupt-latest') ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { saved_at: 'invalid', report_id: 'wrong' }));
    if (kind === 'unavailable-latest') ctx.deps.requestLatestReport.mockRejectedValue(new Error('private'));
    await loadLatestReport(ctx);
    expect(ctx.state.reportsView.pending).toBeTruthy();
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).not.toBe('100');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  });

  it('preserves the attempt through draft edits and pagehide/reentry, then reattaches only GET observation', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    change('reports-timeframe', '90');
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    invalidateReports(ctx, { reason: 'pagehide' });
    await pending;
    await vi.advanceTimersByTimeAsync(0); // Drain jsdom's section-preference storage event.
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(vi.getTimerCount()).toBe(0);
    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'acquisition', pct: 0 }));
    enterReports(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(blockingReasons()).not.toContain('data-report');
  });

  it.each(['account', 'epoch', 'scope', 'unbind'])('guards late recovery and cleans listeners/timers after %s changes', async kind => {
    vi.useFakeTimers();
    await uncertain();
    const response = deferred();
    ctx.deps.requestReportProgress.mockReturnValue(response.promise);
    const checking = loadLatestReport(ctx);
    if (kind === 'account') ctx.state.auth.userId = 'other';
    if (kind === 'epoch') ctx.state.evidenceEpoch++;
    if (kind === 'scope') ctx.state.activeTerrarium = 'other';
    if (kind === 'unbind') controller.abort();
    else invalidateReports(ctx, { reason: 'workspace' });
    response.resolve({ status: 'saved' });
    await checking;
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a hung recovery decoder, leaves Check usable and does not leak an unload guard', async () => {
    vi.useFakeTimers();
    await uncertain();
    ctx.deps.requestReportProgress.mockReturnValue(new Promise(() => {}));
    const checking = loadLatestReport(ctx);
    await vi.advanceTimersByTimeAsync(10000);
    await checking;
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(blockingReasons()).not.toContain('data-report');
    expect(vi.getTimerCount()).toBe(1); // One bounded GET retry, not a stuck check deadline.
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000 - 10000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
afterEach(() => {
  teardownReportsTestContext(controller);
});

describe('Saved report restoration', () => {
  it('restores on entry and manual refresh without POST, preserving saved name, dates, unit and download bytes', async () => {
    const data = report('orchard', { temperature_unit: 'f', markdown: '# Complete saved evidence\n\nAll eleven sections, records and telemetry.\n' });
    data.scope.name = 'Name at generation';
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(data));
    enterReports(ctx);
    await vi.waitFor(() => expect(ctx.state.reportsView.result).toBe(data));
    for (const value of ['Name at generation', '2026-06-11', 'Fahrenheit', 'Saved snapshot', 'Not live data']) expect(element('reports-metadata').textContent).toContain(value);
    change('reports-timeframe', '7');
    expect(element('reports-metadata').textContent).toContain('2026-06-11 – 2026-07-10');
    element('btn-download-report').click();
    const blob = URL.createObjectURL.mock.calls[0][0];
    const text = await new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
    expect(text).toBe(data.markdown);
    expect(HTMLAnchorElement.prototype.click.mock.instances.at(-1).download).toContain('name-at-generation');
    element('btn-reload-report').click();
    await vi.waitFor(() => expect(element('btn-reload-report').disabled).toBe(false));
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(3);
    expect(Object.keys(localStorage)).toEqual(['gaia:data-report-sections:orchard']);
  });

  it('keeps previous same-scope snapshot and download through regeneration and a save failure', async () => {
    await generateReport(ctx, selected('orchard'));
    const prior = ctx.state.reportsView.result;
    const gate = deferred();
    ctx.deps.requestReport.mockReturnValue(gate.promise);
    const pending = generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(false);
    expect(element('btn-download-report').disabled).toBe(false);
    expect(ctx.state.reportsView.result).toBe(prior);
    gate.reject(Object.assign(new Error('/private/secret'), { code: 'REPORT_SAVE_FAILED' }));
    await pending;
    expect(element('reports-error').textContent).toContain('This attempt did not replace the saved report');
    expect(ctx.state.reportsView.result).toBe(prior);
    element('btn-download-report').click();
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
  });

  it('requires validated GET reconciliation after uncertain saving and never retries POST automatically', async () => {
    await generateReport(ctx, selected('orchard'));
    const prior = ctx.state.reportsView.result;
    ctx.deps.requestReport.mockRejectedValue(Object.assign(new Error('private'), { code: 'REPORT_SAVE_UNCERTAIN' }));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-error').textContent).toContain('may have been saved');
    expect(element('reports-error').textContent).not.toContain('not replaced');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').textContent).toBe('Check saved report');
    submit();
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
    ctx.deps.requestLatestReport.mockRejectedValueOnce(new Error('private'));
    element('btn-reload-report').click();
    await vi.waitFor(() => expect(element('btn-reload-report').disabled).toBe(false));
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(ctx.state.reportsView.result).toBe(prior);
    expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    const fresh = report('orchard', { markdown: '# Newly committed report' });
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(fresh, { report_id: ctx.state.reportsView.pending.reportId }));
    element('btn-reload-report').click();
    await vi.waitFor(() => expect(ctx.state.reportsView.result).toBe(fresh));
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(element('reports-error').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
  });

  it.each(['absent', 'corrupt', 'network'])('shows scoped nonfatal %s restoration state without generating or exposing errors', async problem => {
    if (problem === 'network') ctx.deps.requestLatestReport.mockRejectedValue(new Error('/private/secret'));
    else ctx.deps.requestLatestReport.mockResolvedValue(problem === 'absent' ? absent() : snapshot(report(), { saved_at: 'invalid' }));
    enterReports(ctx);
    await vi.waitFor(() => expect(element('btn-reload-report').disabled).toBe(false));
    expect(element('reports-snapshot-status').hidden).toBe(false);
    expect(element('reports-snapshot-status').textContent).toContain(problem === 'absent' ? 'No saved report' : 'could not');
    expect(element('reports-snapshot-status').textContent).not.toContain('secret');
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it('ignores a late latest response after a newer POST completes', async () => {
    const old = deferred();
    ctx.deps.requestLatestReport.mockReturnValue(old.promise);
    enterReports(ctx);
    const fresh = report('orchard', { markdown: '# Fresh' });
    ctx.deps.requestReport.mockResolvedValue(snapshot(fresh));
    await generateReport(ctx, selected('orchard'));
    old.resolve(snapshot(report('orchard', { markdown: '# Stale' })));
    await Promise.resolve();
    expect(ctx.state.reportsView.result).toBe(fresh);
    expect(element('reports-status').textContent).toContain('Report ready');
  });

  it('restores the saved snapshot even if draft controls change during hydration', async () => {
    const gate = deferred();
    ctx.deps.requestLatestReport.mockReturnValue(gate.promise);
    enterReports(ctx);
    change('reports-timeframe', '7');
    const data = report();
    gate.resolve(snapshot(data));
    await vi.waitFor(() => expect(ctx.state.reportsView.result).toBe(data));
    expect(element('reports-timeframe').value).toBe('7');
    expect(element('reports-metadata').textContent).toContain('2026-06-11 – 2026-07-10');
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it('bounds hydration including a decoder which ignores cancellation without automatic retry', async () => {
    vi.useFakeTimers();
    ctx.deps.requestLatestReport.mockImplementation(() => new Promise(() => {}));
    enterReports(ctx);
    const signal = ctx.deps.requestLatestReport.mock.calls.at(-1)[0].signal;
    await vi.advanceTimersByTimeAsync(30000);
    expect(signal.aborted).toBe(true);
    expect(element('reports-snapshot-status').textContent).toContain('could not be loaded');
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears foreign content immediately and rejects A → B → A hydration callbacks', async () => {
    await generateReport(ctx, selected('orchard'));
    const a = deferred();
    const b = deferred();
    const fresh = deferred();
    ctx.state.terrariumsRegistry.push({ id: 'other', name: 'Other' });
    ctx.deps.requestLatestReport.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockReturnValueOnce(fresh.promise);
    enterReports(ctx);
    ctx.state.activeTerrarium = 'other';
    enterReports(ctx);
    expect(element('reports-result').hidden).toBe(true);
    expect(element('btn-download-report').disabled).toBe(true);
    ctx.state.activeTerrarium = 'orchard';
    enterReports(ctx);
    a.resolve(snapshot(report('orchard', { markdown: '# old A' })));
    b.resolve(snapshot(report('other')));
    await Promise.resolve();
    expect(element('reports-result').hidden).toBe(true);
    const data = report('orchard', { markdown: '# current A' });
    fresh.resolve(snapshot(data));
    await vi.waitFor(() => expect(ctx.state.reportsView.result).toBe(data));
  });

  it.each(['epoch', 'demo', 'account', 'tab'])('guards hydration against %s changes even without parent invalidation', async type => {
    const gate = deferred();
    ctx.deps.requestLatestReport.mockReturnValue(gate.promise);
    enterReports(ctx);
    if (type === 'epoch') ctx.state.evidenceEpoch++;
    if (type === 'demo') ctx.state.demoModeActive = true;
    if (type === 'account') ctx.state.auth.userId = 'another';
    if (type === 'tab') ctx.deps.getActiveTabId.mockReturnValue('tab-overview');
    gate.resolve(snapshot());
    await Promise.resolve();
    expect(element('reports-result').hidden).toBe(true);
  });

  it('does not persist synthetic reports or treat demo absence as real evidence', async () => {
    ctx.state.demoModeActive = true;
    enterReports(ctx);
    await vi.waitFor(() => expect(element('btn-reload-report').disabled).toBe(false));
    expect(element('reports-snapshot-status').textContent).toContain('Demo reports are not saved');
    ctx.deps.requestReport.mockResolvedValue(snapshot(report(), { status: 'synthetic', saved_at: null }));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-metadata').textContent).toContain('Demo report · synthetic evidence. Not saved.');
    expect(element('reports-status').textContent).toContain('not saved');
    expect(localStorage.length).toBe(0);
  });
});
