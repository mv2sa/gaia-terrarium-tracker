import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { checkPendingReport } from '../../public/app/features/reports/recovery.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';
import {
  element,
  deferred,
  selected,
  report,
  snapshot,
  absent,
  setupReportsTestContext,
  teardownReportsTestContext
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
afterEach(() => {
  teardownReportsTestContext(controller);
});

describe('Manual and background recovery interactions', () => {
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

  it.each(['entry', 'focus', 'pageshow', 'visibilitychange'])('keeps real passive %s events progress-only during generation, including a held poll', async trigger => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockReturnValue(reading.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const fire = () => {
      if (trigger === 'entry') enterReports(ctx);
      else if (trigger === 'visibilitychange') document.dispatchEvent(new Event(trigger));
      else window.dispatchEvent(new Event(trigger));
    };
    await vi.advanceTimersByTimeAsync(1000);
    const worker = ctx.state.reportsView.checkPromise;
    const check = element('btn-reload-report');
    check.focus();
    fire();
    expect(ctx.state.reportsView.checkPromise).toBe(worker);
    expect(ctx.state.reportsView.check.includeLatest).toBe(false);
    expect(ctx.state.reportsView.check.manual).toBe(false);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(check.disabled).toBe(false);
    expect(document.activeElement).toBe(check);
    reading.resolve(progress('generating', { stage: 'acquisition', pct: 24 }));
    await worker;
    await vi.advanceTimersByTimeAsync(500);
    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'calculation', pct: 86 }));
    fire();
    await ctx.state.reportsView.checkPromise;
    expect(element('reports-progress-percent').textContent).toBe('86%');
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(check.disabled).toBe(false);
    body.resolve(snapshot(report(), { report_id: attempt.reportId })); await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['scope', 'workspace', 'auth', 'evidence', 'tab-exit', 'unbind'])('cancels both held GET flights on %s and ignores their late callbacks without cancelling POST', async reason => {
    vi.useFakeTimers();
    const body = deferred(), latest = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const view = ctx.state.reportsView;
    const attempt = view.pending;
    const postSignal = ctx.deps.requestReport.mock.calls[0][0].signal;
    ctx.deps.requestReportProgress.mockResolvedValueOnce(progress('generating', { stage: 'acquisition', pct: 24 }))
      .mockReturnValue(reading.promise);
    ctx.deps.requestLatestReport.mockReturnValue(latest.promise);
    const manual = checkPendingReport(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    const poll = view.progressFlight.promise;
    const progressSignal = ctx.deps.requestReportProgress.mock.calls.at(-1)[0].signal;
    const latestSignal = ctx.deps.requestLatestReport.mock.calls.at(-1)[0].signal;
    expect(view.checkPromise).toBe(manual);
    expect(progressSignal.aborted).toBe(false);
    expect(latestSignal.aborted).toBe(false);
    if (reason === 'scope') ctx.state.activeTerrarium = 'room';
    if (reason === 'workspace') ctx.state.demoModeActive = true;
    if (reason === 'auth') ctx.state.auth = { userId: 'another-keeper', authenticated: true, role: 'keeper' };
    if (reason === 'evidence') ctx.state.evidenceEpoch++;
    if (reason === 'tab-exit') ctx.deps.getActiveTabId.mockReturnValue('tab-overview');
    if (reason === 'unbind') controller.abort();
    else invalidateReports(ctx, { reason });
    await Promise.all([pending, manual, poll]);
    expect(progressSignal.aborted).toBe(true);
    expect(latestSignal.aborted).toBe(true);
    expect(postSignal.aborted).toBe(false);
    expect(view.progressFlight).toBeNull();
    expect(view.checkPromise).toBeNull();
    expect(view.checkCancel).toBeNull();
    reading.resolve({ contract_version: 'keeper-report-progress-v2', scope: { id: attempt.scopeId, kind: 'enclosure' },
      report_id: attempt.reportId, status: 'generating', stage: 'calculation', pct: 86 });
    latest.resolve(snapshot(report(), { report_id: attempt.reportId }));
    body.resolve(snapshot(report(), { report_id: attempt.reportId }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(element('reports-progress').hidden).toBe(true);
    expect(element('reports-progress-percent').textContent).toBe('24%');
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps newer generating progress ahead of an earlier unknown receipt after a held latest read', async () => {
    vi.useFakeTimers();
    await uncertain();
    const latest = deferred();
    ctx.deps.requestReportProgress.mockResolvedValueOnce(progress('unknown'))
      .mockImplementation(async () => progress('generating', { stage: 'calculation', pct: 86 }));
    ctx.deps.requestLatestReport.mockReturnValue(latest.promise);
    const checking = checkPendingReport(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-percent').textContent).toBe('86%');
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(2); // Hydration plus one held latest.
    latest.resolve(absent()); await checking;
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('86%');
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('reports-snapshot-status').textContent).toBe('Preparing report…');
    invalidateReports(ctx, { reason: 'tab-exit' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the 10s manual deadline fixed while passive progress and foreground events continue', async () => {
    vi.useFakeTimers();
    const body = deferred(), latest = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockImplementation(async () => progress('generating', { stage: 'calculation', pct: 86 }));
    ctx.deps.requestLatestReport.mockReturnValue(latest.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const manual = checkPendingReport(ctx);
    await vi.advanceTimersByTimeAsync(9000);
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkPendingReport(ctx)).toBe(manual);
    await vi.advanceTimersByTimeAsync(999);
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    expect(ctx.deps.requestReportProgress.mock.calls.length).toBeGreaterThan(8);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); await manual;
    expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('reports-progress-percent').textContent).toBe('86%');
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.deps.requestLatestReport.mock.calls.at(-1)[0].signal.aborted).toBe(true);
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    latest.resolve(snapshot(report(), { report_id: attempt.reportId }));
    body.resolve(snapshot(report(), { report_id: attempt.reportId }));
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can reconcile a saved receipt on foreground return after the observation window without restarting automatic polling', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    vi.setSystemTime(attempt.observeUntil + 1);
    body.reject(new Error('lost transport after deadline')); await pending;
    expect(vi.getTimerCount()).toBe(0);
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: attempt.reportId }));
    window.dispatchEvent(new Event('focus'));
    const checking = ctx.state.reportsView.checkPromise;
    expect(checking).toBeTruthy();
    expect(element('btn-reload-report').disabled).toBe(false);
    await checking;
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('finishes only a matching validated latest save and cancels the concurrently held progress flight', async () => {
    vi.useFakeTimers();
    const body = deferred(), latest = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestLatestReport.mockReturnValue(latest.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const view = ctx.state.reportsView;
    const attempt = view.pending;
    ctx.deps.requestReportProgress.mockResolvedValueOnce(progress('generating', { stage: 'acquisition', pct: 24 }))
      .mockReturnValue(reading.promise);
    const manual = checkPendingReport(ctx);
    await vi.advanceTimersByTimeAsync(1000);
    const poll = view.progressFlight.promise;
    const progressSignal = ctx.deps.requestReportProgress.mock.calls.at(-1)[0].signal;
    const latestSignal = ctx.deps.requestLatestReport.mock.calls.at(-1)[0].signal;
    latest.resolve(snapshot(report(), { report_id: attempt.reportId }));
    await Promise.all([manual, pending, poll]);
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expect(view.pending).toBeNull();
    expect(view.progressFlight).toBeNull();
    expect(view.checkPromise).toBeNull();
    expect(progressSignal.aborted).toBe(true);
    expect(latestSignal.aborted).toBe(true);
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    reading.resolve({ contract_version: 'keeper-report-progress-v2', scope: { id: attempt.scopeId, kind: 'enclosure' },
      report_id: attempt.reportId, status: 'failed', code: 'REPORT_SAVE_FAILED' });
    body.resolve(snapshot(report(), { report_id: attempt.reportId }));
    await vi.advanceTimersByTimeAsync(10400);
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expect(element('reports-error').hidden).toBe(true);
    expect(element('reports-progress').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('bounds the fresh post-save latest read by the original 10s budget and keeps recovery usable (manual: %s)', async manual => {
    vi.useFakeTimers();
    const body = deferred(), old = deferred(), fresh = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    ctx.deps.requestReportProgress.mockImplementation(async () => progress('generating', { stage: 'calculation', pct: 86 }));
    ctx.deps.requestLatestReport.mockReturnValueOnce(old.promise).mockReturnValue(fresh.promise);
    const checking = checkPendingReport(ctx, { manual });
    await vi.advanceTimersByTimeAsync(9000);
    ctx.deps.requestReportProgress.mockImplementation(async () => progress('saved'));
    await checkPendingReport(ctx, { includeLatest: false, manual: false });
    old.resolve(absent());
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(3);
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(attempt.checkedUnknown).toBe(false);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('reports-progress-percent').textContent).toBe('86%');
    await vi.advanceTimersByTimeAsync(999);
    expect(ctx.state.reportsView.checkPromise).toBe(checking);
    await vi.advanceTimersByTimeAsync(1); await checking;
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('btn-generate-report').disabled).toBe(true);
    if (manual) expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('reports-snapshot-status').textContent).not.toContain('This request was saved, but');
    expect(ctx.deps.requestLatestReport.mock.calls.at(-1)[0].signal.aborted).toBe(true);
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    fresh.resolve(snapshot(report(), { report_id: attempt.reportId }));
    body.resolve(snapshot(report(), { report_id: attempt.reportId }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(element('reports-progress-percent').textContent).toBe('86%');
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['scope-roundtrip', 'unbind'])('cancels fresh post-save latest and progress flights through %s without accepting late callbacks', async reason => {
    vi.useFakeTimers();
    const body = deferred(), old = deferred(), fresh = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const view = ctx.state.reportsView;
    const attempt = view.pending;
    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'calculation', pct: 86 }));
    ctx.deps.requestLatestReport.mockReturnValueOnce(old.promise).mockReturnValue(fresh.promise);
    const checking = checkPendingReport(ctx);
    await vi.advanceTimersByTimeAsync(0);
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    await checkPendingReport(ctx, { includeLatest: false, manual: false });
    old.resolve(absent()); await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(3);
    ctx.deps.requestReportProgress.mockReturnValue(reading.promise);
    const poll = checkPendingReport(ctx, { includeLatest: false, manual: false });
    const progressSignal = ctx.deps.requestReportProgress.mock.calls.at(-1)[0].signal;
    const latestSignal = ctx.deps.requestLatestReport.mock.calls.at(-1)[0].signal;
    expect(progressSignal.aborted).toBe(false);
    expect(latestSignal.aborted).toBe(false);
    if (reason === 'unbind') controller.abort();
    else { ctx.state.activeTerrarium = 'room'; enterReports(ctx); }
    await Promise.all([pending, checking, poll]);
    expect(progressSignal.aborted).toBe(true);
    expect(latestSignal.aborted).toBe(true);
    expect(view.checkPromise).toBeNull();
    expect(view.progressFlight).toBeNull();
    if (reason === 'scope-roundtrip') {
      ctx.deps.requestLatestReport.mockResolvedValue(absent());
      ctx.state.activeTerrarium = 'orchard'; enterReports(ctx);
      await vi.advanceTimersByTimeAsync(0);
    }
    reading.resolve({ contract_version: 'keeper-report-progress-v2', scope: { id: attempt.scopeId, kind: 'enclosure' },
      report_id: attempt.reportId, status: 'failed', code: 'REPORT_SAVE_FAILED' });
    fresh.resolve(snapshot(report(), { report_id: attempt.reportId }));
    body.resolve(snapshot(report(), { report_id: attempt.reportId }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(view.pending).toBeNull();
    expect(element('reports-result').hidden).toBe(true);
    expect(element('reports-progress-percent').textContent).toBe('86%');
    expect(element('reports-error').hidden).toBe(true);
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])('retains freshly painted generating progress after a latest failure (manual: %s)', async manual => {
    vi.useFakeTimers();
    await uncertain();
    invalidateReports(ctx, { reason: 'tab-exit' });
    const latest = deferred();
    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'calculation', pct: 45 }));
    ctx.deps.requestLatestReport.mockReturnValue(latest.promise);
    const checking = checkPendingReport(ctx, { manual });
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-stage').textContent).toBe('Calculating report…');
    expect(element('reports-progress-percent').textContent).toBe('45%');
    latest.reject(new Error('RAW_PRIVATE_SENTINEL'));
    await checking;
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('45%');
    expect(element('reports-snapshot-status').hidden).toBe(!manual);
    if (manual) expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    invalidateReports(ctx, { reason: 'tab-exit' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['progress', 'latest'])('joins or upgrades a held background %s read when a focused keeper checks, without duplicate workers', async held => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    expect(hydrationReads).toBe(1);
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const check = element('btn-reload-report');
    check.focus();
    if (held === 'progress') ctx.deps.requestReportProgress.mockReturnValue(reading.promise);
    else {
      body.reject(new Error('lost transport')); await pending;
      ctx.deps.requestReportProgress.mockResolvedValue(progress('unknown'));
      ctx.deps.requestLatestReport.mockReturnValue(reading.promise);
    }
    await vi.advanceTimersByTimeAsync(1000); // The timer fires between focus and activation.
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(check.disabled).toBe(false);
    expect(document.activeElement).toBe(check);
    const worker = ctx.state.reportsView.checkPromise;
    check.click();
    const joining = loadLatestReport(ctx);
    expect(ctx.state.reportsView.checkPromise).toBe(worker);
    expect(ctx.state.reportsView.check.manual).toBe(true);
    expect(check.disabled).toBe(true);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + (held === 'latest' ? 1 : 0));
    if (held === 'progress') {
      ctx.deps.requestLatestReport.mockResolvedValue(absent());
      reading.resolve(progress('generating', { stage: 'acquisition', pct: 2 }));
    } else reading.resolve(absent());
    await joining;
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 1);
    expect(check.disabled).toBe(false);
    expect(element('reports-snapshot-status').textContent).not.toBe('Checking saved report…');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    if (held === 'progress') {
      expect(element('reports-snapshot-status').textContent).toBe('Preparing report…');
      body.resolve(snapshot(report(), { report_id: attempt.reportId })); await pending;
    } else expect(element('reports-recovery').hidden).toBe(false);
    invalidateReports(ctx, { reason: 'tab-exit' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps foreground observation actionable and bounds a manually joined background decoder without stale repaint', async () => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    expect(hydrationReads).toBe(1);
    await uncertain();
    const reading = deferred();
    ctx.deps.requestReportProgress.mockReturnValue(reading.promise);
    const observing = checkPendingReport(ctx, { manual: false });
    expect(element('btn-reload-report').disabled).toBe(false);
    const checking = loadLatestReport(ctx);
    await vi.advanceTimersByTimeAsync(10000);
    await Promise.all([checking, observing]);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('reports-recovery').hidden).toBe(true);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads);
    invalidateReports(ctx, { reason: 'tab-exit' });
    reading.resolve(progress('saved'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['entry', 'foreground'])('uses the real %s binding to observe without disabling a focused check or spawning a timer worker', async trigger => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    ctx.deps.requestReportProgress.mockReturnValue(reading.promise);
    ctx.deps.requestLatestReport.mockResolvedValue(absent());
    const check = element('btn-reload-report');
    check.focus();
    if (trigger === 'entry') enterReports(ctx);
    else window.dispatchEvent(new Event('focus'));
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.state.reportsView.check.manual).toBe(false);
    expect(check.disabled).toBe(false);
    expect(document.activeElement).toBe(check);
    await vi.advanceTimersByTimeAsync(1000); // A scheduled timer cannot steal focus or create another worker.
    check.click();
    expect(ctx.state.reportsView.check.manual).toBe(true);
    expect(check.disabled).toBe(true);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    reading.resolve(progress('generating', { stage: 'calculation', pct: 35 }));
    await ctx.state.reportsView.checkPromise;
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 1);
    expect(element('reports-snapshot-status').textContent).toBe('Preparing report…');
    expect(check.disabled).toBe(false);
    body.resolve(snapshot(report(), { report_id: id })); await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['failed-progress', 'malformed-progress', 'failed-latest', 'malformed-latest'])('explains a passive %s failure after tab exit and re-entry while leaving the real check action usable', async fault => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    await vi.advanceTimersByTimeAsync(300);
    ctx.deps.getActiveTabId.mockReturnValue('tab-overview');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    expect(element('reports-progress').hidden).toBe(true);
    expect(element('reports-snapshot-status').hidden).toBe(true);
    expect(element('reports-error').hidden).toBe(true);
    const latestFault = fault.endsWith('latest');
    ctx.deps.requestReportProgress.mockReturnValue(latestFault ? Promise.resolve(progress('saved')) : reading.promise);
    if (latestFault) ctx.deps.requestLatestReport.mockReturnValue(reading.promise);
    ctx.deps.getActiveTabId.mockReturnValue('tab-reports');
    enterReports(ctx);
    const checking = ctx.state.reportsView.checkPromise;
    const check = element('btn-reload-report');
    check.focus();
    expect(ctx.state.reportsView.check.manual).toBe(false);
    expect(check.disabled).toBe(false);
    expect(document.activeElement).toBe(check);
    if (fault.startsWith('failed')) reading.reject(new Error('RAW_PRIVATE_SENTINEL'));
    else reading.resolve({ private: 'RAW_PRIVATE_SENTINEL' });
    await checking;
    const status = element('reports-snapshot-status');
    expect(status.closest('[hidden]')).toBeNull();
    expect(status.textContent).toBe('This request is still unconfirmed. Check saved report before generating another report.');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).not.toMatch(/Checking saved report|Could not check|generation failed|RAW_PRIVATE_SENTINEL/);
    expect(element('reports-progress').hidden).toBe(true);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(check.disabled).toBe(false);
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + Number(latestFault));
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(blockingReasons()).not.toContain('data-report');
    ctx.deps.requestReportProgress.mockResolvedValue(progress('saved'));
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: attempt.reportId }));
    check.click();
    expect(status.textContent).toBe('Checking saved report…');
    await ctx.state.reportsView.checkPromise;
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(status.hidden).toBe(true);
    expect(status.dataset.passiveFailure).toBeUndefined();
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears passive re-entry failure feedback when bounded background observation resumes generating', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    ctx.deps.requestReportProgress.mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => progress('generating', { stage: 'calculation', pct: 45 }));
    ctx.deps.requestLatestReport.mockResolvedValue(absent());
    enterReports(ctx); await ctx.state.reportsView.checkPromise;
    expect(element('reports-snapshot-status').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-notice')).toBeNull();
    expect(element('reports-snapshot-status').hidden).toBe(true);
    expect(element('reports-snapshot-status').dataset.passiveFailure).toBeUndefined();
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(2);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    invalidateReports(ctx, { reason: 'tab-exit' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['progress-down', 'latest-down'])('keeps one actionable unconfirmed explanation across three re-entry observation cycles: %s', async fault => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    ctx.deps.getActiveTabId.mockReturnValue('tab-overview');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    const status = element('reports-snapshot-status');
    const textWrites = vi.spyOn(status, 'textContent', 'set');
    const hiddenWrites = vi.spyOn(status, 'hidden', 'set');
    if (fault === 'progress-down') ctx.deps.requestReportProgress.mockRejectedValue(new Error('RAW_PRIVATE_SENTINEL'));
    else {
      ctx.deps.requestReportProgress.mockImplementation(async () => progress('unknown'));
      ctx.deps.requestLatestReport.mockImplementation(() => new Promise((_, reject) => {
        setTimeout(() => reject(new Error('RAW_PRIVATE_SENTINEL')), 300);
      }));
    }
    ctx.deps.getActiveTabId.mockReturnValue('tab-reports');
    enterReports(ctx);
    await vi.advanceTimersByTimeAsync(300);
    const outage = status.textContent;
    expect(outage).toBe('This request is still unconfirmed. Check saved report before generating another report.');
    for (let cycle = 2; cycle <= 3; cycle++) {
      await vi.advanceTimersByTimeAsync(1000);
      // A valid progress receipt must not hide the notice during the held latest read.
      expect(status.hidden).toBe(false);
      expect(status.textContent).toBe(outage);
      expect(textWrites).toHaveBeenCalledTimes(1);
      expect(hiddenWrites.mock.calls).toEqual([[false]]);
      await vi.advanceTimersByTimeAsync(300);
      expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(cycle);
      expect(textWrites).toHaveBeenCalledTimes(1);
      expect(hiddenWrites.mock.calls).toEqual([[false]]);
      expect(element('btn-reload-report').disabled).toBe(false);
    }
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + (fault === 'latest-down' ? 3 : 0));
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('reports-recovery').hidden).toBe(true);
    ctx.deps.requestReportProgress.mockImplementation(async () => progress('generating', { stage: 'calculation', pct: 45 }));
    ctx.deps.requestLatestReport.mockResolvedValue(absent());
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress').hidden).toBe(false);
    expect(status.hidden).toBe(true);
    expect(status.dataset.passiveFailure).toBeUndefined();
    expect(textWrites).toHaveBeenCalledTimes(1);
    expect(hiddenWrites.mock.calls).toEqual([[false], [true]]);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(4);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    invalidateReports(ctx, { reason: 'tab-exit' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves manual takeover of a held latest read after three passive failure cycles without a background rewrite', async () => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    const status = element('reports-snapshot-status');
    const textWrites = vi.spyOn(status, 'textContent', 'set');
    const hiddenWrites = vi.spyOn(status, 'hidden', 'set');
    ctx.deps.requestReportProgress.mockImplementation(async () => progress('unknown'));
    ctx.deps.requestLatestReport.mockImplementation(() => new Promise((_, reject) => {
      setTimeout(() => reject(new Error('offline')), 300);
    }));
    enterReports(ctx);
    await vi.advanceTimersByTimeAsync(2900);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(3);
    expect(textWrites).toHaveBeenCalledTimes(1);
    expect(hiddenWrites.mock.calls).toEqual([[false]]);
    await vi.advanceTimersByTimeAsync(1000); // Fourth latest read is held until 4.2s.
    const worker = ctx.state.reportsView.checkPromise;
    const check = element('btn-reload-report');
    check.focus(); check.click();
    const manual = 'Checking saved report…';
    expect(status.textContent).toBe(manual);
    expect(status.dataset.passiveFailure).toBeUndefined();
    expect(ctx.state.reportsView.checkPromise).toBe(worker);
    expect(ctx.state.reportsView.check.manual).toBe(true);
    expect(textWrites.mock.calls.map(([text]) => text)).toEqual(['This request is still unconfirmed. Check saved report before generating another report.', manual]);
    expect(hiddenWrites.mock.calls).toEqual([[false]]);
    await vi.advanceTimersByTimeAsync(299);
    expect(status.textContent).toBe(manual);
    expect(textWrites).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1); await worker;
    expect(status.textContent).toBe('Could not check the saved report. Try again.');
    expect(textWrites).toHaveBeenCalledTimes(3);
    expect(hiddenWrites.mock.calls).toEqual([[false]]);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(4);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 4);
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    invalidateReports(ctx, { reason: 'tab-exit' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds an upgrade just before the background deadline, explains retry and ignores the late decoder after a successful manual check', async () => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    const reading = deferred();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    const id = ctx.state.reportsView.pending.reportId;
    ctx.deps.requestReportProgress.mockReturnValueOnce(reading.promise).mockImplementation(async () => progress('saved'));
    const check = element('btn-reload-report');
    check.focus();
    await vi.advanceTimersByTimeAsync(2950); // Background read started at 1s; its 2s poll deadline is almost due.
    expect(check.disabled).toBe(false);
    expect(document.activeElement).toBe(check);
    check.click();
    const joined = ctx.state.reportsView.checkPromise;
    await vi.advanceTimersByTimeAsync(50); // 3000ms: the original 2s background budget passes without aborting the upgraded check.
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    await vi.advanceTimersByTimeAsync(9949); // 9999ms into the 10s CHECK_MS extension.
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    await vi.advanceTimersByTimeAsync(1); await joined; // 10000ms: the upgraded CHECK_MS budget times out.
    expect(check.disabled).toBe(false);
    expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('reports-snapshot-status').getAttribute('aria-live')).toBe('polite');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.deps.requestReportProgress.mock.calls[0][0].signal.aborted).toBe(true);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads);
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: id }));
    check.click(); await ctx.state.reportsView.checkPromise; await pending;
    reading.resolve({ contract_version: 'keeper-report-progress-v2', scope: { id: 'orchard', kind: 'enclosure' },
      report_id: id, status: 'failed', code: 'REPORT_SAVE_FAILED' });
    await vi.advanceTimersByTimeAsync(400);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(2);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 1);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    expect(element('reports-error').hidden).toBe(true);
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('extends a background progress check upgraded during pending GET to CHECK_MS so requestLatestReport survives past the 2s budget', async () => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    const body = deferred(), progressReading = deferred(), latestReading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const id = attempt.reportId;

    ctx.deps.requestReportProgress.mockReturnValue(progressReading.promise);
    ctx.deps.requestLatestReport.mockReturnValue(latestReading.promise);

    // Background progress-only check starts at 1000ms with a 2s budget.
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.state.reportsView.check.manual).toBe(false);
    expect(ctx.state.reportsView.check.includeLatest).toBe(false);

    // Upgrades same check manually while progress GET is still pending.
    await vi.advanceTimersByTimeAsync(500); // 1500ms
    const check = element('btn-reload-report');
    check.focus(); check.click();
    const worker = ctx.state.reportsView.checkPromise;
    expect(ctx.state.reportsView.check.manual).toBe(true);
    expect(ctx.state.reportsView.check.includeLatest).toBe(true);
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    expect(check.disabled).toBe(true);

    // Progress GET resolves, initiating requestLatestReport on the upgraded single-flight worker.
    progressReading.resolve(progress('generating', { stage: 'calculation', pct: 45 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 1);

    // Let requestLatestReport remain pending past the original 2s deadline (which was at t=3000ms).
    // From t=1500ms, advance 2000ms to t=3500ms (500ms past the original 2s deadline).
    await vi.advanceTimersByTimeAsync(2000);
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    expect(element('reports-snapshot-status').textContent).not.toContain('Could not check');
    // Only the obsolete head-of-line blocking assertion changes: fresh small
    // reads continue, while manual joining and the one latest read stay intact.
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(3);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 1);
    expect(check.disabled).toBe(true);
    expect(ctx.state.reportsView.checkPromise).toBe(worker);

    // Resolves and verifies normal status and cleanup.
    latestReading.resolve(snapshot(report(), { report_id: id }));
    await worker;
    expect(check.disabled).toBe(false);
    expect(element('reports-snapshot-status').hidden).toBe(true);
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    body.resolve(snapshot(report(), { report_id: id }));
    await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allocates the full CHECK_MS budget to direct manual includeLatest checks during pending POST so requests past 2s succeed', async () => {
    vi.useFakeTimers();
    const hydrationReads = ctx.deps.requestLatestReport.mock.calls.length;
    const body = deferred(), reading = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const id = attempt.reportId;

    ctx.deps.requestReportProgress.mockResolvedValue(progress('generating', { stage: 'acquisition', pct: 10 }));
    ctx.deps.requestLatestReport.mockReturnValue(reading.promise);

    const check = element('btn-reload-report');
    check.focus(); check.click();
    const worker = ctx.state.reportsView.checkPromise;
    expect(ctx.state.reportsView.check.manual).toBe(true);
    expect(ctx.state.reportsView.check.includeLatest).toBe(true);
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');

    // Advance 3000ms (> 2s) while requestLatestReport is pending.
    await vi.advanceTimersByTimeAsync(3000);
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    expect(element('reports-snapshot-status').textContent).not.toContain('Could not check');
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(4);
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(hydrationReads + 1);

    reading.resolve(snapshot(report(), { report_id: id }));
    await worker;
    expect(check.disabled).toBe(false);
    expect(element('reports-snapshot-status').hidden).toBe(true);
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    body.resolve(snapshot(report(), { report_id: id }));
    await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });
});
