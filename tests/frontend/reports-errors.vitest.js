import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateReport } from '../../public/app/features/reports/request.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { renderProgress, waitingCeiling } from '../../public/app/features/reports/progress.js';
import { createReportRequests } from '../../public/app/core/report-requests.js';
import { reportFailure } from '../../public/app/features/reports/errors.js';
import { element, deferred, selected, report, snapshot, absent, change, submit,
  setupReportsTestContext, teardownReportsTestContext } from './helpers/reports-test-context.js';

let ctx, controller;
beforeEach(async () => {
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
      ...await ctx.deps.requestReportProgress(args) }) };
  for (let i = 0; i < 5; i++) await Promise.resolve();
});
afterEach(() => teardownReportsTestContext(controller));

async function downloadedText() {
  element('btn-download-report').click();
  const blob = URL.createObjectURL.mock.calls.at(-1)[0];
  return new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
}

describe('Reports known failures and unknown request outcomes', () => {
  it.each([
    ['REPORT_GENERATION_FAILED', 'could not be completed'],
    ['REPORT_VALIDATION_FAILED', 'format checks'],
    ['REPORT_SAVE_FAILED', 'could not be saved'],
    ['REPORT_SAVE_TOO_LARGE', 'exceeded a storage limit'],
    ['DATA_REPORT_RANGE_INVALID', 'Review the dates'],
    ['REPORT_SCOPE_REQUIRED', 'Select a registered enclosure'],
    ['REPORT_SCOPE_UNAVAILABLE', 'Select a registered enclosure'],
    ['RESIDENT_CONTEXT_UNAVAILABLE', 'Saved enclosure information'],
    ['RESIDENT_CONTEXT_AMBIGUOUS', 'Saved enclosure information']
  ])('gives grounded %s recovery and a static support code without replacing the exact loaded snapshot', async (code, phrase) => {
    await generateReport(ctx, selected('orchard'));
    const prior = ctx.state.reportsView.result;
    const metadata = element('reports-metadata').textContent;
    ctx.deps.requestReport.mockRejectedValue(Object.assign(new Error('/private/secret report content'), { code }));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-error').textContent).toContain(phrase);
    expect(element('reports-error').textContent).not.toMatch(/secret|room-reference/);
    // Supported report ranges and complete evidence are not a workaround for storage failures.
    expect(element('reports-error').textContent).not.toMatch(/shorter date range|fewer sections|shorten|reduce the range/i);
    expect(element('reports-error').querySelector('.evidence-meta').textContent).toBe(`Error code: ${code}.`);
    expect(element('reports-error').getAttribute('role')).toBe('alert');
    expect(element('reports-status').hidden).toBe(true);
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(ctx.state.reportsView.result).toBe(prior);
    expect(element('reports-metadata').textContent).toBe(metadata);
    expect(await downloadedText()).toBe(prior.markdown);
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
  });

  it.each(['90', '365'])('keeps the supported %s-day selection and complete download after an exceptional storage-limit failure', async timeframe => {
    await generateReport(ctx, selected('orchard'));
    const prior = ctx.state.reportsView.result;
    const complete = JSON.stringify(prior);
    change('reports-timeframe', timeframe);
    ctx.deps.requestReport.mockRejectedValue(Object.assign(new Error('private storage detail'), { code: 'REPORT_SAVE_TOO_LARGE' }));
    submit();
    await vi.waitFor(() => expect(element('reports-error').hidden).toBe(false));
    expect(ctx.deps.requestReport.mock.calls.at(-1)[0].range).toEqual({ timeframe });
    expect(element('reports-timeframe').value).toBe(timeframe);
    expect(element('reports-error').textContent).toContain('The complete report exceeded a storage limit');
    expect(element('reports-error').textContent).toContain('Try again');
    expect(element('reports-error').textContent).toContain('include the error code when reporting the problem');
    expect(element('reports-error').textContent).not.toMatch(/shorter|fewer|shorten|reduce|private/i);
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(JSON.stringify(ctx.state.reportsView.result)).toBe(complete);
    expect(await downloadedText()).toBe(prior.markdown);
  });

  it.each(['network', 'decode', 'contract', 'unknown-code', 'save-uncertain'])
  ('requires a latest check for %s, keeps draft edits from clearing it and retains exact download', async kind => {
    await generateReport(ctx, selected('orchard'));
    const prior = ctx.state.reportsView.result;
    const metadata = element('reports-metadata').textContent;
    if (kind === 'contract') ctx.deps.requestReport.mockResolvedValue({ status: 'saved', report: { markdown: 'invalid private data' } });
    else ctx.deps.requestReport.mockRejectedValue(Object.assign(new Error('/private/secret'), {
      code: { decode: 'REPORT_RESPONSE_UNREADABLE', 'unknown-code': '/private/FUTURE_ERROR', 'save-uncertain': 'REPORT_SAVE_UNCERTAIN' }[kind]
    }));
    await generateReport(ctx, selected('orchard'));
    const message = element('reports-error').textContent;
    expect(message).toContain('may have been saved');
    expect(message).not.toMatch(/secret|FUTURE_ERROR|private|not replace|unchanged|generation failed|shorter/);
    const reference = { decode: 'REPORT_RESPONSE_UNREADABLE', contract: 'REPORT_RESPONSE_INVALID',
      'save-uncertain': 'REPORT_SAVE_UNCERTAIN' }[kind] || 'REPORT_RESULT_UNCONFIRMED';
    expect(element('reports-error').querySelector('.evidence-meta').textContent).toBe(`Error code: ${reference}.`);
    expect(element('btn-generate-report').textContent).toBe('Generate report');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').textContent).toBe('Check saved report');
    change('reports-timeframe', '90');
    change('chk-report-plants', false);
    submit();
    await generateReport(ctx, selected('orchard'));
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
    expect(element('reports-error').textContent).toBe(message);
    expect(element('reports-status').hidden).toBe(true);
    expect(element('reports-metadata').textContent).toBe(metadata);
    expect(await downloadedText()).toBe(prior.markdown);
  });

  it.each([
    [undefined, 'REPORT_RESULT_UNCONFIRMED'],
    [new Error('/private/SENTINEL_REPORT_CONTENT'), 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: '/private/SENTINEL_REPORT_CONTENT', message: 'secret SENTINEL_REPORT_CONTENT' }, 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: 'REPORT_TIMEOUT_SENTINEL_REPORT_CONTENT', message: '/private/path' }, 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: 'REPORT_RESPONSE_UNREADABLE_SENTINEL_REPORT_CONTENT' }, 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: { toString: () => 'REPORT_SAVE_FAILED_SENTINEL_REPORT_CONTENT' } }, 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: ['REPORT_SAVE_FAILED'], message: '/private/SENTINEL_REPORT_CONTENT' }, 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: '__proto__', message: '/private/SENTINEL_REPORT_CONTENT' }, 'REPORT_RESULT_UNCONFIRMED'],
    [{ code: 'REPORT_TIMEOUT', message: '/private/SENTINEL_REPORT_CONTENT' }, 'REPORT_TIMEOUT'],
    [{ code: 'REPORT_RESPONSE_UNREADABLE', message: '/private/SENTINEL_REPORT_CONTENT' }, 'REPORT_RESPONSE_UNREADABLE'],
    [{ code: '/private/SENTINEL_REPORT_CONTENT', message: 'REPORT_RESPONSE_INVALID' }, 'REPORT_RESPONSE_INVALID']
  ])('uses only a reviewed local diagnostic reference for unexpected input %j', async (error, reference) => {
    const failure = reportFailure(error);
    expect(failure.supportCode).toBe(reference);
    expect(failure.checkFirst).toBe(true);
    expect(failure.message).toContain('may have been saved');
    expect(failure.message).not.toMatch(/SENTINEL_REPORT_CONTENT|private|secret|not replace|was not saved/);
    ctx.deps.requestReport.mockRejectedValue(error);
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-error').querySelector('.evidence-meta').textContent).toBe(`Error code: ${reference}.`);
    expect(element('reports-error').textContent).not.toMatch(/SENTINEL_REPORT_CONTENT|private|secret/);
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').textContent).toBe('Check saved report');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  });

  it.each(['network', 'invalid', 'timeout'])('a failed %s latest check cannot release an unknown outcome', async kind => {
    ctx.deps.requestReport.mockRejectedValue(new Error('lost response'));
    await generateReport(ctx, selected('orchard'));
    if (kind === 'timeout') {
      vi.useFakeTimers();
      ctx.deps.requestLatestReport.mockReturnValue(new Promise(() => {}));
    } else if (kind === 'invalid') ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { saved_at: 'invalid' }));
    else ctx.deps.requestLatestReport.mockRejectedValue(new Error('/private/path'));
    const pending = loadLatestReport(ctx);
    if (kind === 'timeout') await vi.advanceTimersByTimeAsync(30000);
    await pending;
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').textContent).toBe('Check saved report');
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(element('reports-snapshot-status').textContent).toBe('Could not check the saved report. Try again.');
    expect(element('reports-snapshot-status').textContent).not.toMatch(/no report was generated|private/);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  });

  it.each([
    ['REPORT_SCOPE_REQUIRED', 'Select a registered enclosure'],
    ['REPORT_SCOPE_UNAVAILABLE', 'Select a registered enclosure'],
    ['REPORT_RESTORE_BLOCKED', 'storage is temporarily unavailable'],
    ['REPORT_LATEST_UNAVAILABLE', 'Could not check the saved report. Try again.'],
    ['FUTURE_READ_ERROR', 'Could not check the saved report. Try again.']
  ])('uses read-only wording for latest %s and never loses the retained snapshot or gate', async (code, phrase) => {
    await generateReport(ctx, selected('orchard'));
    const prior = ctx.state.reportsView.result;
    ctx.deps.requestReport.mockRejectedValue(new Error('lost response'));
    await generateReport(ctx, selected('orchard'));
    ctx.deps.requestLatestReport.mockRejectedValue(Object.assign(new Error('/private/secret'), { code }));
    await loadLatestReport(ctx);
    expect(element('reports-snapshot-status').textContent).toContain(phrase);
    expect(element('reports-snapshot-status').textContent).not.toMatch(/private|secret|FUTURE_READ_ERROR/);
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(ctx.state.reportsView.result).toBe(prior);
    expect(await downloadedText()).toBe(prior.markdown);
  });

  it.each(['saved', 'absent'])('valid latest %s and unknown progress require deliberate acknowledgment before a new generation', async state => {
    ctx.deps.requestReport.mockRejectedValue(new Error('lost response'));
    await generateReport(ctx, selected('orchard'));
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'unknown' });
    ctx.deps.requestLatestReport.mockResolvedValue(state === 'saved' ? snapshot() : absent());
    await loadLatestReport(ctx);
    expect(element('reports-snapshot-status').textContent).toContain('still unconfirmed');
    expect(element('reports-snapshot-status').textContent).toContain('confirm below');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    ctx.deps.requestReport.mockRejectedValue(Object.assign(new Error('active'), { code: 'REPORT_GENERATION_IN_PROGRESS' }));
    change('reports-recovery-ack', true);
    await generateReport(ctx, selected('orchard'), { acknowledged: true });
    expect(element('reports-error').textContent).toContain('already being generated');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('reports-error').textContent).not.toContain('not replace');
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
  });

  it.each(['REPORT_RESTORE_BLOCKED', 'REPORT_IN_PROGRESS'])('offers check-first recovery for %s, not automatic Retry', async code => {
    ctx.deps.requestReport.mockRejectedValue(Object.assign(new Error('private'), { code }));
    await generateReport(ctx, selected('orchard'));
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').textContent).toBe('Check saved report');
    expect(element('reports-error').textContent).not.toMatch(/generation failed|not replace|private/);
  });

  it('late A→B→A latest responses cannot release a newer unknown outcome', async () => {
    ctx.deps.requestReport.mockRejectedValue(new Error('lost response'));
    await generateReport(ctx, selected('orchard'));
    const old = deferred(), fresh = deferred();
    ctx.deps.requestLatestReport.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const checking = loadLatestReport(ctx);
    ctx.state.activeTerrarium = 'room';
    enterReports(ctx);
    ctx.state.activeTerrarium = 'orchard';
    enterReports(ctx);
    await generateReport(ctx, selected('orchard'));
    old.resolve(snapshot());
    fresh.resolve(snapshot());
    await checking;
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('reports-error').textContent).toContain('could not be confirmed');
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
  });

  it('treats rejected successful response decoding as unknown even through the real transport', async () => {
    const ports = createReportRequests({ fetch: async () => new Response('{malformed', { status: 200 }), apiPathForTerrarium: url => url });
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, requestReport: ports.requestReport };
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-error').textContent).toContain('response could not be read');
    expect(element('reports-error').textContent).not.toContain('was not saved');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('reports-result').hidden).toBe(true);
  });

  it.each(['REPORT_GENERATION_FAILED', 'REPORT_VALIDATION_FAILED', 'REPORT_SAVE_FAILED', undefined])
  ('classifies %s identically after different observed reference/calculation actions above 50 percent', async code => {
    vi.useFakeTimers();
    const messages = [];
    for (const [stage, action] of [['acquisition', 'Reference acquisition through 2026-07-09'], ['calculation', 'Calculating climate evidence']]) {
      const result = deferred();
      ctx.deps.requestReport.mockReturnValue(result.promise);
      ctx.deps.requestReportProgress.mockResolvedValue({ status: 'generating', stage, action, pct: 64,
        completed_units: 8, total_units: 12, unit: 'work_items' });
      const pending = generateReport(ctx, selected('orchard'), { acknowledged: Boolean(ctx.state.reportsView.pending?.checkedUnknown) });
      await vi.advanceTimersByTimeAsync(1000);
      expect(element('reports-progress-percent').textContent).toBe('64%');
      expect(element('reports-progress-stage').textContent).toBe(action);
      result.reject(Object.assign(new Error('/private/fault'), { code }));
      await pending;
      messages.push(element('reports-error').textContent);
      expect(element('reports-error').textContent).not.toMatch(/Reference acquisition|Calculating climate|private/);
      if (!code) {
        ctx.deps.requestReportProgress.mockResolvedValue({ status: 'unknown' });
        await loadLatestReport(ctx);
      }
    }
    expect(messages[1]).toBe(messages[0]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('Server-accounted cumulative progress with separate stage counts', () => {
  it.each([[3, 60], [7, 50], [14, 45], [30, 40], [90, 30], [180, 20], [1, 60], [5, 55], [10, 48], [45, 38], [135, 25], [365, 20]])
  ('uses a range-based waiting ceiling for %s days without restricting valid ranges to presets', (days, ceiling) => {
    expect(waitingCeiling({ timeframe: String(days) })).toBe(ceiling);
  });

  it('uses inclusive civil dates for custom ranges and stays bounded and monotone across arbitrary lengths', () => {
    expect(waitingCeiling({ timeframe: 'custom', startDate: '2026-03-07', endDate: '2026-03-13' })).toBe(50);
    expect(waitingCeiling({ timeframe: 'custom', startDate: '2026-01-01', endDate: '2026-02-14' })).toBe(38);
    for (const range of [{}, { timeframe: 'unreadable' }, { timeframe: 'custom', startDate: '2026-02-30', endDate: '2026-03-01' }]) {
      expect(waitingCeiling(range)).toBe(40);
    }
    const ceilings = Array.from({ length: 366 }, (_, index) => waitingCeiling({ timeframe: String(index + 1) }));
    expect(ceilings.every((value, index) => value >= 20 && value <= 60 && (!index || value <= ceilings[index - 1]))).toBe(true);
  });

  it.each([[3, 60, 62], [7, 50, 52], [14, 45, 47], [30, 40, 43], [90, 30, 33], [180, 20, 24], [45, 38, 41]])
  ('eases %s-day waiting to %s, anchors the first server receipt there, and reaches100 only after saving', async (days, ceiling, secondWork) => {
    vi.useFakeTimers();
    const body = deferred(), progressRead = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockReturnValue(progressRead.promise);
    const selection = { ...selected('orchard'), range: { timeframe: String(days) } };
    const pending = generateReport(ctx, selection);
    const bar = element('reports-progress-bar');
    const stageWrites = vi.spyOn(element('reports-progress-stage'), 'textContent', 'set');
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    expect(element('reports-progress-help')).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    const first = Number(bar.getAttribute('aria-valuenow'));
    expect(first).toBeGreaterThan(1);
    expect(first).toBeLessThan(ceiling);
    expect(element('reports-progress-units').hidden).toBe(true);
    // Editing controls cannot change this request's captured waiting ceiling.
    change('reports-timeframe', '365');
    await vi.advanceTimersByTimeAsync(60000);
    expect(bar.getAttribute('aria-valuenow')).toBe(String(ceiling));
    expect(stageWrites).not.toHaveBeenCalled();
    expect(bar.getAttribute('aria-live')).toBe('off');
    renderProgress(document, { stage: 'acquisition', pct: 5, completed_units: 5, total_units: 100, unit: 'history_rows' });
    expect(bar.getAttribute('aria-valuenow')).toBe(String(ceiling));
    expect(element('reports-progress-stage').textContent).toBe('Reading retained evidence');
    expect(stageWrites).toHaveBeenCalledTimes(1);
    expect(element('reports-progress-units').textContent).toBe('5 of 100 history rows completed in this stage');
    await vi.advanceTimersByTimeAsync(5000);
    expect(bar.getAttribute('aria-valuenow')).toBe(String(ceiling));
    expect(stageWrites).toHaveBeenCalledTimes(1);
    renderProgress(document, { stage: 'calculation', pct: 10, completed_units: 1, total_units: 3, unit: 'windows' });
    expect(bar.getAttribute('aria-valuenow')).toBe(String(secondWork));
    expect(stageWrites).toHaveBeenCalledTimes(2);
    renderProgress(document, { stage: 'saving', pct: 99 });
    expect(bar.getAttribute('aria-valuenow')).toBe('99');
    renderProgress(document, { stage: 'saving', pct: 100 });
    expect(bar.getAttribute('aria-valuenow')).toBe('99');
    body.resolve(snapshot()); await pending;
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows99 for a first completed-work receipt of100 while saving remains unconfirmed', () => {
    renderProgress(document, {}, { reset: true, range: { timeframe: '3' } });
    renderProgress(document, {}, { activityMs: 65000 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('60');
    renderProgress(document, { stage: 'saving', pct: 100, completed_units: 1, total_units: 1, unit: 'report' });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    expect(element('reports-progress-percent').textContent).toBe('99%');
    expect(element('reports-progress-stage').textContent).toBe('Saving report');
    renderProgress(document, {}, { activityMs: 120000 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
  });

  it('stops waiting motion on exit, preserves its floor for GET re-entry and resets it only for a new manual report', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    ctx.deps.requestReportProgress.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, { ...selected('orchard'), range: { timeframe: '3' } });
    await vi.advanceTimersByTimeAsync(65000);
    const attempt = ctx.state.reportsView.pending;
    const bar = element('reports-progress-bar');
    expect(bar.getAttribute('aria-valuenow')).toBe('60');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'generating', stage: 'calculation', pct: 5 });
    ctx.deps.requestLatestReport.mockResolvedValue(absent());
    enterReports(ctx); await ctx.state.reportsView.checkPromise;
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(bar.getAttribute('aria-valuenow')).toBe('60');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'saved' });
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: attempt.reportId }));
    await loadLatestReport(ctx);
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const next = generateReport(ctx, { ...selected('orchard'), range: { timeframe: '180' } });
    expect(bar.getAttribute('aria-valuenow')).toBe('1');
    expect(bar.dataset.waitingCeiling).toBe('20');
    invalidateReports(ctx, { reason: 'tab-exit' }); await next;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, null, NaN, Infinity, -1, 101, '85'])('holds the last cumulative percentage despite completed saving counts and invalid server pct %s', pct => {
    renderProgress(document, {}, { reset: true });
    renderProgress(document, { stage: 'calculation', pct: 61 });
    const data = { stage: 'saving', completed_units: 1, total_units: 1, unit: 'report' };
    if (pct !== undefined) data.pct = pct;
    renderProgress(document, data);
    expect(element('reports-progress-fill').style.width).toBe('61%');
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('61');
    expect(element('reports-progress-bar').getAttribute('aria-valuetext')).toContain('61%');
    expect(element('reports-progress-stage').textContent).toBe('Saving report');
    expect(element('reports-progress-units').textContent).toBe('1 of 1 reports completed in this stage');
    renderProgress(document, { stage: 'saving', pct: 99 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    renderProgress(document, { stage: 'saving', pct: 100 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    renderProgress(document, {}, { complete: true });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('100');
  });

  it('labels acquisition estimates and keeps actual row/work counts separate', () => {
    renderProgress(document, {}, { reset: true });
    renderProgress(document, { stage: 'acquisition', completed_units: 129600, total_units: null, unit: 'history_rows' });
    expect(element('reports-progress-percent').textContent).toBe('1%');
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('1');
    expect(element('reports-progress-units').textContent).toContain('129600 history rows completed in this stage · total unavailable');
    renderProgress(document, { stage: 'calculation', pct: 54, completed_units: 2, total_units: 9, unit: 'work_items' });
    expect(element('reports-progress-units').textContent).toBe('2 of 9 work items completed in this stage');
    expect(element('reports-progress-percent').textContent).toBe('54%');
    renderProgress(document, { stage: 'calculation', pct: null, completed_units: 3, total_units: null, unit: 'work_items' });
    expect(element('reports-progress-percent').textContent).toBe('54%');
    expect(element('reports-progress-units').textContent).toContain('3 work items completed in this stage · total unavailable');
  });
});
