import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateReport } from '../../public/app/features/reports/request.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { renderProgress } from '../../public/app/features/reports/progress.js';
import { createReportRequests } from '../../public/app/core/report-requests.js';
import { reportFailure } from '../../public/app/features/reports/errors.js';
import { validateProgress } from '../../public/app/features/reports/view-model.js';
import { friendlyDate, installationDate, progressRange, selectedDays } from '../../public/app/features/reports/estimates.js';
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

function expectNoGenerationEstimate() {
  expect(element('reports-generation-help')).toBeNull();
  expect(element('reports-form').textContent).not.toMatch(/About \d|remaining|Still working|ETA/);
  for (const field of element('reports-form').querySelectorAll('[aria-describedby]')) {
    for (const id of field.getAttribute('aria-describedby').split(/\s+/)) expect(element(id)).not.toBeNull();
  }
  expect(element('btn-generate-report').getAttribute('aria-describedby')).toBeNull();
}

describe('Reports without generation estimates, factual elapsed time and quiet progress polling', () => {
  it.each(['3', '7', '14', '30', '90', '365'])
  ('has no idle estimate for the %s-day preset and retains factual elapsed time', timeframe => {
    change('reports-timeframe', timeframe);
    expectNoGenerationEstimate();
    renderProgress(document, {}, { reset: true, range: { timeframe } });
    expect(element('reports-progress-elapsed').textContent).toBe('0s elapsed');
    renderProgress(document, {}, { activityMs: 5000 });
    expect(element('reports-progress-elapsed').textContent).toBe('5s elapsed');
    renderProgress(document, {}, { activityMs: 240000 });
    expect(element('reports-progress-elapsed').textContent).toBe('4m 0s elapsed');
    expect(element('reports-progress').textContent).not.toMatch(/About|left|remaining|Still working|ETA/);
  });

  it.each([['2026-03-01', '2026-03-14', 14], ['2024-02-28', '2024-03-12', 14], ['2026-07-10', '2026-07-10', 1]])
  ('counts inclusive custom civil days across DST/leap boundaries: %s to %s', (startDate, endDate, days) => {
    const range = { timeframe: 'custom', startDate, endDate };
    expect(selectedDays(range)).toBe(days);
    expect(progressRange(range).days).toBe(days);
    change('reports-timeframe', 'custom');
    change('reports-start-date', startDate);
    change('reports-end-date', endDate);
    expectNoGenerationEstimate();
  });

  it('does not recreate estimates or dangling ARIA during generation, failure, explicit retry or saved completion', async () => {
    vi.useFakeTimers();
    expectNoGenerationEstimate();
    change('reports-timeframe', 'custom');
    submit();
    expect(element('reports-start-date').getAttribute('aria-invalid')).toBe('true');
    expectNoGenerationEstimate();
    change('reports-start-date', '2026-03-01');
    change('reports-end-date', '2026-03-14');
    const failed = deferred();
    ctx.deps.requestReport.mockReturnValueOnce(failed.promise);
    const pending = generateReport(ctx, { ...selected('orchard'), range: { timeframe: 'custom', startDate: '2026-03-01', endDate: '2026-03-14' } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(element('reports-progress-elapsed').textContent).toBe('2s elapsed');
    expectNoGenerationEstimate();
    failed.reject({ code: 'REPORT_GENERATION_FAILED' });
    await pending;
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expectNoGenerationEstimate();
    const saved = deferred();
    ctx.deps.requestReport.mockReturnValueOnce(saved.promise);
    submit();
    expect(element('reports-progress').hidden).toBe(false);
    expectNoGenerationEstimate();
    saved.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expectNoGenerationEstimate();
    await vi.advanceTimersByTimeAsync(400);
    expect(element('reports-progress').hidden).toBe(true);
    expect(element('reports-result').hidden).toBe(false);
    expectNoGenerationEstimate();
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
  });

  it.each([{}, { timeframe: 'nope' }, { timeframe: '367' }, { timeframe: 'custom', startDate: '2026-02-30', endDate: '2026-03-01' },
    { timeframe: 'custom', startDate: '2026-07-10', endDate: '2026-07-01' }])('does not invent civil-day context for invalid range %j', range => {
    expect(selectedDays(range)).toBeNull();
    renderProgress(document, {}, { reset: true, range });
    expect(element('reports-progress-elapsed').textContent).toBe('0s elapsed');
  });

  it('formats actual cursor dates without shifting a civil date into the browser timezone', () => {
    expect(friendlyDate('2026-03-08')).toBe('Mar 8, 2026');
    expect(friendlyDate('2026-02-30')).toBe('');
    expect(installationDate(Date.parse('2026-03-08T02:00:00Z'), 'America/Los_Angeles')).toBe('2026-03-07');
    expect(installationDate(Date.parse('2026-03-08T02:00:00Z'), 'Asia/Tokyo')).toBe('2026-03-08');
    expect(progressRange({ timeframe: '14' }, null)).toBeNull(); // Never guess the installation day.
    const today = installationDate(Date.parse('2026-03-08T02:00:00Z'), 'Not/AZone');
    expect(today).toBeNull();
    renderProgress(document, {}, { reset: true, range: { timeframe: '14' }, today });
    renderProgress(document, { stage: 'acquisition', pct: 40, cursor_date: '2026-03-07' }, { elapsedMs: 20000 });
    expect(element('reports-progress-elapsed').textContent).toBe('20s elapsed');
    renderProgress(document, {}, { activityMs: 45000 });
    expect(element('reports-progress-elapsed').textContent).toBe('45s elapsed');
  });

  it('keeps elapsed time independent of cursor position, repeated receipts and missing date bounds', () => {
    const range = { timeframe: 'custom', startDate: '2026-03-01', endDate: '2026-03-14' };
    renderProgress(document, {}, { reset: true, range });
    expect(element('reports-progress-elapsed').textContent).toBe('0s elapsed');
    renderProgress(document, {}, { activityMs: 10000 });
    expect(element('reports-progress-date').textContent).toBe('');
    expect(element('reports-progress-elapsed').textContent).toBe('10s elapsed');
    renderProgress(document, { stage: 'acquisition', pct: 40, cursor_date: '2026-03-07' }, { elapsedMs: 20000 });
    expect(element('reports-progress-elapsed').textContent).toBe('20s elapsed');
    const stage = element('reports-progress-stage').firstChild;
    renderProgress(document, { stage: 'acquisition', pct: 46, cursor_date: '2026-03-08' }, { elapsedMs: 22000 });
    expect(element('reports-progress-stage').firstChild).toBe(stage);
    expect(element('reports-progress-date').getAttribute('aria-live')).toBe('off');
    expect(element('reports-progress-elapsed').textContent).toBe('22s elapsed');
    renderProgress(document, { stage: 'acquisition', pct: 80, cursor_date: '2026-03-14' }, { elapsedMs: 30000 });
    expect(element('reports-progress-elapsed').textContent).toBe('30s elapsed');
    renderProgress(document, {}, { activityMs: 192000 });
    expect(element('reports-progress-elapsed').textContent).toBe('3m 12s elapsed');
    renderProgress(document, { stage: 'acquisition', pct: 70, cursor_date: '2026-03-06' }, { elapsedMs: 200000 });
    expect(element('reports-progress-date').textContent).toBe(': Mar 14, 2026');
    expect(element('reports-progress-elapsed').textContent).toBe('3m 20s elapsed');
    expect(element('reports-progress').textContent).not.toMatch(/About|left|remaining|Still working|ETA/);
  });

  it('silently holds the last good phase and percentage through errors/unknown beyond 15s', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    let mode = 'valid';
    ctx.deps.requestReportProgress.mockImplementation(async () => {
      if (mode === 'error') throw new Error('private outage');
      return mode === 'unknown' ? { status: 'unknown' } : { status: 'generating', stage: 'calculation', pct: 84 };
    });
    const pending = generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(1000);
    const check = element('btn-reload-report');
    check.focus();
    expect(element('reports-progress-stage').textContent).toBe('Calculating report…');
    mode = 'error';
    await vi.advanceTimersByTimeAsync(7000);
    mode = 'unknown';
    await vi.advanceTimersByTimeAsync(7999);
    expect(element('reports-progress-notice')).toBeNull();
    expect(element('reports-progress-percent').textContent).toBe('84%');
    expect(element('reports-progress-stage').textContent).toBe('Calculating report…');
    await vi.advanceTimersByTimeAsync(1);
    expect(element('reports-progress-notice')).toBeNull();
    expect(element('reports-progress-elapsed').textContent).toBe('16s elapsed');
    expect(element('reports-progress').textContent).not.toMatch(/unavailable|Still working|About|left|remaining|ETA/);
    expectNoGenerationEstimate();
    expect(check.disabled).toBe(false);
    expect(document.activeElement).toBe(check);
    mode = 'valid';
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-notice')).toBeNull();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    body.resolve(snapshot()); await pending;
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps waiting indeterminate and still rather than inventing percent motion', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'unknown' });
    const pending = generateReport(ctx, { ...selected('orchard'), range: { timeframe: '3' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-percent').textContent).toBe('—');
    for (let tick = 0; tick < 28; tick++) {
      await vi.advanceTimersByTimeAsync(500);
      expect(element('reports-progress-bar').hasAttribute('aria-valuenow')).toBe(false);
      expect(element('reports-progress-fill').style.width).toBe('1%');
      expect(element('reports-progress-date').textContent).toBe('');
    }
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serializes bounded GETs with their own signal and never cancels or repeats the generation POST', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    let active = 0, maximum = 0;
    ctx.deps.requestReportProgress.mockImplementation(({ signal }) => new Promise((resolve, reject) => {
      active++; maximum = Math.max(active, maximum);
      signal.addEventListener('abort', () => { active--; reject(new Error('GET cancelled')); }, { once: true });
    }));
    const pending = generateReport(ctx, selected('orchard'));
    const postSignal = ctx.deps.requestReport.mock.calls[0][0].signal;
    await vi.advanceTimersByTimeAsync(2999);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledOnce();
    expect(active).toBe(1);
    expect(element('btn-reload-report').disabled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(active).toBe(0);
    expect(postSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(2);
    expect(maximum).toBe(1);
    element('btn-reload-report').focus();
    element('btn-reload-report').click();
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(2);
    expect(element('reports-snapshot-status').textContent).toBe('Checking saved report…');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(active).toBe(0);
    expect(postSignal.aborted).toBe(false);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps query dates captured while drafts change and maps three actual phases without a false 100', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    let phase = { status: 'generating', stage: 'acquisition', step: 1, total_steps: 3, pct: 40, cursor_date: '2026-03-07' };
    ctx.deps.requestReportProgress.mockImplementation(async () => phase);
    const selection = { ...selected('orchard'), range: { timeframe: 'custom', startDate: '2026-03-01', endDate: '2026-03-14' } };
    const pending = generateReport(ctx, selection);
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    expect(element('reports-progress-elapsed').textContent).toBe('0s elapsed');
    expectNoGenerationEstimate();
    change('reports-timeframe', '90');
    expectNoGenerationEstimate();
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-date').textContent).toBe(': Mar 7, 2026');
    phase = { status: 'generating', stage: 'calculation', step: 2, total_steps: 3, pct: 84 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-stage').textContent).toBe('Calculating report…');
    expect(element('reports-progress-date').textContent).toBe('');
    phase = { status: 'generating', stage: 'assembly', step: 3, total_steps: 3, pct: 100 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-stage').textContent).toBe('Preparing and saving report…');
    expect(element('reports-progress-percent').textContent).toBe('99%');
    expect(element('reports-progress').textContent).not.toMatch(/Stage|rows|work items|coverage/);
    body.resolve(snapshot()); await pending;
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    expectNoGenerationEstimate();
    await vi.advanceTimersByTimeAsync(400);
    expect(element('reports-progress').hidden).toBe(true);
    expectNoGenerationEstimate();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  });
});

async function downloadedText() {
  element('btn-download-report').click();
  const blob = URL.createObjectURL.mock.calls.at(-1)[0];
  return new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
}

describe('Reports known failures and unknown request outcomes', () => {
  it('treats a bounded busy503 as not admitted, retains the exact snapshot and retries only on explicit submit', async () => {
    vi.useFakeTimers();
    await generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(400);
    const prior = ctx.state.reportsView.result;
    const metadata = element('reports-metadata').textContent;
    const fetch = vi.fn(async url => fetch.mock.calls.length === 1
      ? new Response(JSON.stringify({ error: '/private/capacity', code: 'REPORT_GENERATION_BUSY' }), { status: 503 })
      : new Response(JSON.stringify(snapshot(report(), { report_id: new URL(url, 'http://localhost').searchParams.get('reportId') })), { status: 200 }));
    const ports = createReportRequests({ fetch, apiPathForTerrarium: url => url });
    ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, requestReport: ports.requestReport };
    await generateReport(ctx, selected('orchard'));
    const failure = reportFailure({ code: 'REPORT_GENERATION_BUSY' });
    expect(failure.checkFirst).toBe(false);
    expect(failure.supportCode).toBe('REPORT_GENERATION_BUSY');
    expect(element('reports-error').textContent).toContain('could not be started');
    expect(element('reports-error').textContent).toContain('This attempt did not replace the saved report.');
    expect(element('reports-error').textContent).not.toMatch(/private|capacity|may have been saved|could not be confirmed/);
    expect(element('reports-error').getAttribute('role')).toBe('alert');
    expect(ctx.state.reportsView.pending).toBeNull();
    expect(ctx.state.reportsView.saveUncertain).toBe(false);
    expect(element('reports-recovery').hidden).toBe(true);
    expect(element('btn-generate-report').textContent).toBe('Retry report');
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(element('btn-reload-report').textContent).toBe('Reload saved report');
    expect(element('btn-reload-report').disabled).toBe(false);
    expect(ctx.state.reportsView.result).toBe(prior);
    expect(element('reports-metadata').textContent).toBe(metadata);
    const download = downloadedText();
    await vi.runAllTimersAsync();
    expect(await download).toBe(prior.markdown);
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(fetch).toHaveBeenCalledOnce();
    expect(ctx.deps.requestReportProgress).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, options]) => options.method === 'POST')).toBe(true);
    expect(element('reports-status').textContent).toContain('Report ready and saved');
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['REPORT_GENERATION_BUSY', 'REPORT_RESTORE_BLOCKED'])('accepts exact scoped failed %s progress and retains its reviewed recovery meaning', async code => {
    vi.useFakeTimers();
    await generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(400);
    const prior = ctx.state.reportsView.result;
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'failed', code });
    const pending = generateReport(ctx, selected('orchard'));
    const attempt = ctx.state.reportsView.pending;
    const receipt = { contract_version: 'keeper-report-progress-v2', scope: { id: 'orchard', kind: 'enclosure' },
      report_id: attempt.reportId, status: 'failed', code };
    expect(validateProgress(receipt, 'orchard', attempt.reportId)).toBe(receipt);
    for (const invalid of [
      { ...receipt, scope: { id: 'another-enclosure', kind: 'enclosure' } },
      { ...receipt, scope: { id: 'orchard', kind: 'reference' } },
      { ...receipt, report_id: 'another-request' },
      { ...receipt, status: 'rejected' },
      { ...receipt, code: `${code}_PRIVATE` },
      { ...receipt, code: 'REPORT_WORKER_EXITED' },
      { ...receipt, code: 'REPORT_TIMEOUT' }
    ]) expect(() => validateProgress(invalid, 'orchard', attempt.reportId)).toThrow('REPORT_RESPONSE_INVALID');
    await vi.advanceTimersByTimeAsync(1000); await pending;
    expect(element('reports-error').textContent).toContain(code);
    expect(element('reports-error').textContent).not.toMatch(/PRIVATE|REPORT_WORKER_EXITED/);
    expect(ctx.state.reportsView.result).toBe(prior);
    expect(ctx.deps.requestReport).toHaveBeenCalledTimes(2);
    if (code === 'REPORT_GENERATION_BUSY') {
      expect(ctx.state.reportsView.pending).toBeNull();
      expect(element('btn-generate-report').textContent).toBe('Retry report');
      expect(element('btn-generate-report').disabled).toBe(false);
      expect(element('reports-error').textContent).toContain('did not replace the saved report');
      expect(vi.getTimerCount()).toBe(0);
    } else {
      expect(ctx.state.reportsView.pending).toBe(attempt);
      expect(element('btn-generate-report').disabled).toBe(true);
      expect(element('btn-reload-report').textContent).toBe('Check saved report');
      expect(element('btn-reload-report').disabled).toBe(false);
      expect(element('reports-error').textContent).toContain('temporarily unavailable');
      expect(element('reports-error').textContent).not.toContain('did not replace');
      invalidateReports(ctx, { reason: 'tab-exit' });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['REPORT_GENERATION_BUSY', 'could not be started'],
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
    expectNoGenerationEstimate();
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
      expect(element('reports-progress-stage').textContent).toBe(stage === 'acquisition' ? 'Reading enclosure history' : 'Calculating report…');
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
  it.each([3, 14, 30, 90, 180, 365])
  ('holds %s-day waiting still, then displays the late 80→88 server receipts on their original scale', async days => {
    vi.useFakeTimers();
    const body = deferred(), progressRead = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    ctx.deps.requestReportProgress.mockReturnValue(progressRead.promise);
    const selection = { ...selected('orchard'), range: { timeframe: String(days) } };
    const pending = generateReport(ctx, selection);
    const bar = element('reports-progress-bar');
    const stageWrites = vi.spyOn(element('reports-progress-stage'), 'textContent', 'set');
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    expect(element('reports-progress-help')).toBeNull();
    await vi.advanceTimersByTimeAsync(5000);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-units').hidden).toBe(true);
    // Reproduce the delayed 90-day receipt without any live history.
    // Editing controls cannot change this request's captured selection/scale.
    change('reports-timeframe', '365');
    await vi.advanceTimersByTimeAsync(60000);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress-fill').style.width).toBe('1%');
    expect(stageWrites).not.toHaveBeenCalled();
    expect(bar.getAttribute('aria-live')).toBe('off');
    renderProgress(document, { stage: 'acquisition', pct: 80, completed_units: 5, total_units: 100, unit: 'history_rows' });
    expect(bar.getAttribute('aria-valuenow')).toBe('80');
    expect(element('reports-progress-percent').textContent).toBe('80%');
    expect(element('reports-progress-stage').textContent).toBe(`Querying ${days} days of sensor history…`);
    expect(stageWrites).toHaveBeenCalledTimes(1);
    expect(element('reports-progress-units').textContent).toBe('');
    await vi.advanceTimersByTimeAsync(5000);
    expect(bar.getAttribute('aria-valuenow')).toBe('80');
    expect(stageWrites).toHaveBeenCalledTimes(1);
    renderProgress(document, { stage: 'calculation', pct: 88, completed_units: 1, total_units: 3, unit: 'windows' });
    expect(bar.getAttribute('aria-valuenow')).toBe('88');
    expect(element('reports-progress-percent').textContent).toBe('88%');
    expect(stageWrites).toHaveBeenCalledTimes(2);
    renderProgress(document, { stage: 'acquisition', pct: 60, cursor_date: '2026-03-02' });
    expect(bar.getAttribute('aria-valuenow')).toBe('88');
    expect(element('reports-progress-stage').textContent).toBe('Calculating report…');
    renderProgress(document, { stage: 'saving', pct: 99 });
    expect(bar.getAttribute('aria-valuenow')).toBe('99');
    renderProgress(document, { stage: 'saving', pct: 100 });
    expect(bar.getAttribute('aria-valuenow')).toBe('99');
    body.resolve(snapshot()); await pending;
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    expect(element('reports-progress').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(element('reports-progress').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows99 for a first completed-work receipt of100 while saving remains unconfirmed', () => {
    renderProgress(document, {}, { reset: true, range: { timeframe: '3' } });
    renderProgress(document, {}, { activityMs: 65000 });
    expect(element('reports-progress-bar').hasAttribute('aria-valuenow')).toBe(false);
    renderProgress(document, { stage: 'saving', pct: 100, completed_units: 1, total_units: 1, unit: 'report' });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    expect(element('reports-progress-percent').textContent).toBe('99%');
    expect(element('reports-progress-stage').textContent).toBe('Saving report…');
    renderProgress(document, {}, { activityMs: 120000 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
  });

  it('preserves confirmed percent through GET re-entry and resets only for a new manual report', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    ctx.deps.requestReportProgress.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, { ...selected('orchard'), range: { timeframe: '3' } });
    await vi.advanceTimersByTimeAsync(65000);
    const attempt = ctx.state.reportsView.pending;
    const bar = element('reports-progress-bar');
    renderProgress(document, { stage: 'calculation', pct: 88 });
    expect(bar.getAttribute('aria-valuenow')).toBe('88');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'generating', stage: 'calculation', pct: 5 });
    ctx.deps.requestLatestReport.mockResolvedValue(absent());
    enterReports(ctx); await ctx.state.reportsView.checkPromise;
    expect(ctx.state.reportsView.pending).toBe(attempt);
    expect(bar.getAttribute('aria-valuenow')).toBe('88');
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'saved' });
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(report(), { report_id: attempt.reportId }));
    await loadLatestReport(ctx);
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const next = generateReport(ctx, { ...selected('orchard'), range: { timeframe: '180' } });
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('—');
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
    expect(element('reports-progress-stage').textContent).toBe('Saving report…');
    expect(element('reports-progress-units').textContent).toBe('');
    renderProgress(document, { stage: 'saving', pct: 99 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    renderProgress(document, { stage: 'saving', pct: 100 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    renderProgress(document, {}, { complete: true });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('100');
  });

  it('never exposes row/work counts or computes percentages from them', () => {
    renderProgress(document, {}, { reset: true });
    renderProgress(document, { stage: 'acquisition', completed_units: 129600, total_units: null, unit: 'history_rows' });
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress-bar').hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-units').textContent).toBe('');
    renderProgress(document, { stage: 'calculation', pct: 54, completed_units: 2, total_units: 9, unit: 'work_items' });
    expect(element('reports-progress-units').textContent).toBe('');
    expect(element('reports-progress-percent').textContent).toBe('54%');
    renderProgress(document, { stage: 'calculation', pct: null, completed_units: 3, total_units: null, unit: 'work_items' });
    expect(element('reports-progress-percent').textContent).toBe('54%');
    expect(element('reports-progress-units').textContent).toBe('');
  });
});
