import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterReports } from '../../public/app/features/reports/index.js';
import { generateReport } from '../../public/app/features/reports/request.js';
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
    expect(element('reports-snapshot-status').textContent).toContain('may not be the latest');
    const fresh = report('orchard', { markdown: '# Newly committed report' });
    ctx.deps.requestLatestReport.mockResolvedValue(snapshot(fresh));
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
