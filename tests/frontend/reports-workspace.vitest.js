import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindReports, enterReports, invalidateReports } from '../../public/app/features/reports/index.js';
import { generateReport } from '../../public/app/features/reports/request.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';
import { renderProgress } from '../../public/app/features/reports/progress.js';
import { loadLatestReport } from '../../public/app/features/reports/latest.js';
import { markLatestResponseActivity } from '../../public/app/core/report-requests.js';
import {
  element,
  absent,
  deferred,
  selected,
  metric,
  changes,
  report,
  snapshot,
  setupReportsTestContext,
  teardownReportsTestContext,
  change,
  submit
} from './helpers/reports-test-context.js';

let ctx;
let controller;
beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
  // These presentation fixtures stand in for successful server receipts.
  const ports = ctx.state.reportsView.ports;
  ctx.state.reportsView.ports = { ...ports,
    requestReport: async args => {
      const response = await ctx.deps.requestReport(args);
      return response?.contract_version === 'keeper-report-latest-v1' && !Object.hasOwn(response, 'report_id')
        ? { ...response, report_id: args.reportId } : response;
    },
    requestReportProgress: async args => ({ contract_version: 'keeper-report-progress-v2',
      scope: { id: args.scopeId, kind: 'enclosure' }, report_id: args.reportId,
      stage: 'acquisition', pct: 5, ...await ctx.deps.requestReportProgress(args) }) };
});
afterEach(() => {
  teardownReportsTestContext(controller);
});

function targetMetricFields(phase, label) {
  const card = document.querySelector(`[data-report-target="${phase}"]`);
  const metric = [...card.querySelectorAll('.reports-summary-metric')]
    .find(section => section.querySelector('h5').textContent === label);
  return [...metric.querySelectorAll('dl > div')]
    .map(field => [field.querySelector('dt').textContent, field.querySelector('dd').textContent]);
}

describe('Reports controls and scope', () => {
  it('stops weekly badge polling when leaving Reports', () => {
    const stopRunningPoll = vi.fn();
    ctx.state.reportsView.weeklyBadges = { stopRunningPoll };
    invalidateReports(ctx, { reason: 'tab-exit' });
    expect(stopRunningPoll).toHaveBeenCalledOnce();
  });
  it('preserves the anonymous idle reload guard when controls change', () => {
    const view = ctx.state.reportsView;
    view.idleReloadGen = view.generation;
    invalidateReports(ctx, { reason: 'controls' });
    expect(view.idleReloadGen).toBe(view.generation);
  });
  it('reloads once when anonymous generation finishes before the first progress response', async () => {
    vi.useFakeTimers();
    ctx.deps.requestLatestReport.mockResolvedValue(markLatestResponseActivity(absent(), { reportGenerating: true, reportId: null }));
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'idle', report_id: null });
    const before = ctx.deps.requestLatestReport.mock.calls.length;
    enterReports(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.deps.requestLatestReport.mock.calls.length).toBe(before + 2);
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
  it('observes an already running report and reloads the saved snapshot', async () => {
    vi.useFakeTimers();
    ctx.deps.requestLatestReport.mockResolvedValueOnce(markLatestResponseActivity(absent(), { reportGenerating: true, reportId: null }));
    ctx.deps.requestReportProgress.mockImplementation(async ({ scopeId, reportId }) => ({
      contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' },
      report_id: reportId || 'external-report', status: reportId ? 'saved' : 'generating', stage: 'acquisition', action: 'Reading enclosure history…', pct: 12
    }));
    const latestCalls = ctx.deps.requestLatestReport.mock.calls.length;
    renderProgress(document, {}, { complete: true });
    enterReports(ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('12%');
    expect(element('reports-progress-stage').textContent).toBe('Reading enclosure history');
    await vi.advanceTimersByTimeAsync(1500);
    expect(element('reports-progress').hidden).toBe(true);
    expect(ctx.deps.requestLatestReport.mock.calls.length).toBe(latestCalls + 2);
    vi.useRealTimers();
  });
  it('defaults to the header enclosure and exposes all presets/native sections without generation', () => {
    expect(ctx.state.reportsView.scopeId).toBe('orchard');
    expect(element('reports-scope')).toBeNull();
    expect([...element('reports-timeframe').options].map(option => option.value)).toEqual(['3', '7', '14', '30', '90', '365', 'custom']);
    expect(element('reports-timeframe').value).toBe('30');
    expect(element('reports-sections').querySelectorAll('input:checked')).toHaveLength(11);
    expect(element('reports-sections-disclosure').open).toBe(false);
    expect(element('reports-sections-count').textContent).toBe('11/11 selected');
    expect(element('reports-sections').closest('details')).toBe(element('reports-sections-disclosure'));
    for (const id of ['btn-generate-report', 'btn-reload-report']) expect(element(id).closest('details')).toBeNull();
    expect(element('reports-custom-range').hidden).toBe(true);
    expect(element('reports-form').textContent).toContain('Reports use retained records.');
    expect(element('reports-generation-help')).toBeNull();
    expect(element('btn-generate-report').hasAttribute('aria-describedby')).toBe(false);
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it('opens and closes as display only, without form edits, stored preferences or requests', async () => {
    await Promise.resolve();
    const disclosure = element('reports-sections-disclosure');
    const store = vi.spyOn(Storage.prototype, 'setItem');
    const latest = ctx.deps.requestLatestReport.mock.calls.length;
    const formChange = vi.fn();
    element('reports-form').addEventListener('change', formChange);
    const before = { generation: ctx.state.reportsView.generation, snapshot: ctx.state.reportsView.snapshot,
      range: element('reports-timeframe').value, choices: [...element('reports-sections').querySelectorAll('input')].map(input => input.checked) };
    for (const open of [true, false, true, false]) {
      disclosure.open = open;
      disclosure.dispatchEvent(new Event('toggle'));
    }
    expect(store).not.toHaveBeenCalled();
    expect(formChange).not.toHaveBeenCalled();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    expect(ctx.deps.requestLatestReport).toHaveBeenCalledTimes(latest);
    expect(ctx.state.reportsView.generation).toBe(before.generation);
    expect(ctx.state.reportsView.snapshot).toBe(before.snapshot);
    expect(element('reports-timeframe').value).toBe(before.range);
    expect([...element('reports-sections').querySelectorAll('input')].map(input => input.checked)).toEqual(before.choices);
  });

  it('retains edits when open, sends checked preferences when closed, and accepts all sections off', async () => {
    const disclosure = element('reports-sections-disclosure');
    disclosure.open = true;
    change('chk-report-notes', false);
    expect(disclosure.open).toBe(true);
    expect(element('reports-sections-count').textContent).toBe('10/11 selected');
    disclosure.open = false;
    submit();
    await vi.waitFor(() => expect(ctx.state.reportsView.busy).toBe(false));
    expect(ctx.deps.requestReport.mock.calls.at(-1)[0].sections.notes).toBe(false);
    for (const input of element('reports-sections').querySelectorAll('input')) change(input.id, false);
    expect(disclosure.open).toBe(false);
    expect(element('reports-sections-count').textContent).toBe('0/11 selected');
    expect(element('btn-generate-report').disabled).toBe(false);
    submit();
    await vi.waitFor(() => expect(ctx.state.reportsView.busy).toBe(false));
    expect(Object.values(ctx.deps.requestReport.mock.calls.at(-1)[0].sections)).toEqual(Array(11).fill(false));
    enterReports(ctx);
    expect(element('reports-sections-count').textContent).toBe('0/11 selected');
    expect(disclosure.open).toBe(false);
  });

  it('keeps eleven independently labeled native switches with CSS-synced state and a square recovery acknowledgment', async () => {
    const controls = [...element('reports-sections').querySelectorAll('input')];
    expect(controls.map(control => control.id)).toEqual(Object.keys(selected('orchard').sections)
      .map(key => `chk-report-${key.replace('_', '-')}`));
    for (const control of controls) {
      expect(control.type).toBe('checkbox');
      expect(control.getAttribute('role')).toBe('switch');
      expect(control.classList.contains('switch-input')).toBe(true);
      expect(control.labels[0].textContent.trim()).not.toBe('');
      expect(control.labels[0].lastElementChild.matches('.switch-state[aria-hidden="true"]')).toBe(true);
      control.labels[0].click();
      expect(controls.filter(input => !input.checked)).toEqual([control]);
      const saved = JSON.parse(localStorage.getItem('gaia:data-report-sections:orchard'));
      expect(Object.values(saved).filter(value => !value)).toHaveLength(1);
      submit();
      await vi.waitFor(() => expect(ctx.state.reportsView.busy).toBe(false));
      expect(ctx.deps.requestReport.mock.calls.at(-1)[0].sections).toEqual(saved);
      control.checked = true;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const acknowledgment = element('reports-recovery-ack');
    expect(acknowledgment.type).toBe('checkbox');
    expect(acknowledgment.hasAttribute('role')).toBe(false);
    expect(acknowledgment.classList.contains('switch-input')).toBe(false);
  });

  it('puts Timeframe first in reading order with custom dates grouped before secondary enclosure context', () => {
    const range = element('reports-timeframe').closest('.reports-range-controls');
    expect(range.parentElement.querySelector('h3').textContent).toBe('Choose your report');
    expect(range.contains(element('reports-custom-range'))).toBe(true);
    change('reports-timeframe', 'custom');
    expect(element('reports-custom-range').hidden).toBe(false);
    for (const id of ['reports-start-date', 'reports-end-date']) {
      expect(element(id).labels[0].htmlFor).toBe(id);
      expect(element(id).getAttribute('aria-describedby')).toBe('reports-custom-help');
    }
  });

  it('follows arbitrary header enclosures and restores their section preferences without generation', () => {
    ctx.state.terrariumsRegistry.push({ id: 'custom-enclosure', name: 'Another enclosure' });
    localStorage.setItem('gaia:data-report-sections:custom-enclosure', JSON.stringify({ residents: false, notes: false }));
    ctx.state.activeTerrarium = 'custom-enclosure';
    enterReports(ctx);
    expect(ctx.state.reportsView.scopeId).toBe('custom-enclosure');
    expect(ctx.deps.syncReportsScopeToUrl).not.toHaveBeenCalled();
    expect(element('chk-report-residents').checked).toBe(false);
    expect(element('reports-sections-count').textContent).toBe('9/11 selected');
    expect(element('chk-report-lengths').checked).toBe(true);
    change('chk-report-weights', false);
    ctx.state.activeTerrarium = 'orchard';
    enterReports(ctx);
    expect(element('chk-report-notes').checked).toBe(true);
    expect(element('reports-sections-count').textContent).toBe('11/11 selected');
    ctx.state.activeTerrarium = 'custom-enclosure';
    enterReports(ctx);
    expect(element('chk-report-weights').checked).toBe(false);
    expect(element('reports-sections-count').textContent).toBe('8/11 selected');
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it.each(['missing-enclosure', 'room', ''])('blocks a conflicting legacy scope %s until explicitly resolved without generation', legacy => {
    enterReports(ctx, { scopeId: legacy });
    expect(ctx.state.reportsView.scopeId).toBe('orchard');
    expect(element('reports-scope-blocked').hidden).toBe(false);
    expect(element('reports-scope-message').textContent).toContain('different or unavailable report scope');
    expect(element('btn-generate-report').disabled).toBe(true);
    submit();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    change('reports-timeframe', '7');
    expect(element('btn-generate-report').disabled).toBe(true);
    element('btn-resolve-report-scope').click();
    expect(element('reports-scope-blocked').hidden).toBe(true);
    expect(ctx.deps.syncReportsScopeToUrl).toHaveBeenCalledWith('orchard');
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    expect(element('btn-generate-report').disabled).toBe(false);
    expect(document.activeElement).toBe(element('btn-generate-report'));
  });

  it.each(['unknown-explicit', 'room'])('fails closed for unavailable/reference header context %s even when legacy scope is known', header => {
    ctx.state.activeTerrarium = header;
    enterReports(ctx, { scopeId: 'orchard' });
    expect(element('reports-scope-message').textContent).toContain('header enclosure is unavailable');
    expect(element('btn-resolve-report-scope').hidden).toBe(true);
    submit();
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
  });

  it('validates all missing dates, focuses only first invalid, and rejects more than366 inclusive dates', () => {
    change('reports-timeframe', 'custom');
    expect(element('reports-custom-range').hidden).toBe(false);
    submit();
    expect(document.activeElement).toBe(element('reports-start-date'));
    expect(element('reports-start-date').getAttribute('aria-invalid')).toBe('true');
    expect(element('reports-end-date').getAttribute('aria-invalid')).toBe('true');
    change('reports-start-date', '2024-01-01');
    change('reports-end-date', '2025-01-01');
    submit();
    expect(element('reports-end-date-error').textContent).toContain('366');
    expect(ctx.deps.requestReport).not.toHaveBeenCalled();
    change('reports-end-date', '2024-12-31');
    expect(element('reports-end-date').hasAttribute('aria-invalid')).toBe(false);
    submit();
    expect(ctx.deps.requestReport).toHaveBeenCalledWith(expect.objectContaining({ range: { timeframe: 'custom', startDate: '2024-01-01', endDate: '2024-12-31' } }));
  });

  it('does not send hidden custom dates with a preset', () => {
    change('reports-timeframe', 'custom');
    change('reports-start-date', '2026-01-01');
    change('reports-end-date', '2026-01-10');
    change('reports-timeframe', '7');
    submit();
    expect(ctx.deps.requestReport).toHaveBeenCalledWith(expect.objectContaining({ range: { timeframe: '7' } }));
  });

  it('uses a known installation timezone for future-date checks and clears corrected errors live', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-10T12:00:00Z'));
    await generateReport(ctx, selected('orchard'));
    change('reports-timeframe', 'custom');
    change('reports-start-date', '2026-07-10');
    change('reports-end-date', '2026-07-11');
    submit();
    expect(element('reports-end-date-error').textContent).toContain('cannot be in the future');
    expect(document.activeElement).toBe(element('reports-end-date'));
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    change('reports-end-date', '2026-07-10');
    expect(element('reports-end-date').hasAttribute('aria-invalid')).toBe(false);
  });

  it('requires frozen ports and supports abort/rebind without duplicate handlers', () => {
    expect(() => bindReports(ctx, {})).toThrow('missing required port');
    controller.abort();
    controller = new AbortController();
    bindReports(ctx, ctx.deps, { signal: controller.signal });
    bindReports(ctx, ctx.deps, { signal: controller.signal });
    submit();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
  });
});

describe('Reports evidence rendering', () => {
  it('applies the legacy-only humidity band to both Day and Night target cards', async () => {
    const data = report('orchard', { temperature_unit: 'f' });
    data.sections[0].records = [{ humidity: { min_pct: 50, max_pct: 75 } }];
    const before = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    const expected = [['Minimum', '50% RH'], ['Maximum', '75% RH']];
    expect(targetMetricFields('night', 'Relative humidity')).toEqual(expected);
    expect(targetMetricFields('day', 'Relative humidity')).toEqual(expected);
    expect(JSON.stringify(data)).toBe(before);
  });

  it('keeps Night temperature unconfigured when only legacy humidity is saved', async () => {
    const data = report();
    data.sections[0].records = [{ humidity: { min_pct: 50, max_pct: 75 } }];
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(targetMetricFields('night', 'Air temperature'))
      .toEqual([['Minimum', 'Not configured'], ['Maximum', 'Not configured']]);
  });

  it.each([
    [{ min_pct: 60, max_pct: 70 }, ['60% RH', '70% RH']],
    [{ min_pct: 60, max_pct: null }, ['60% RH', 'Not configured']],
    [{ min_pct: null, max_pct: 70 }, ['Not configured', '70% RH']],
    [{ min_pct: null, max_pct: null }, ['Not configured', 'Not configured']],
    [{}, ['Not configured', 'Not configured']]
  ])('keeps explicit modern Night humidity %j authoritative over the legacy band', async (night, values) => {
    const data = report('orchard', { temperature_unit: 'f' });
    data.sections[0].records = [{ humidity: { min_pct: 50, max_pct: 75 }, humidity_night: night }];
    const before = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(targetMetricFields('night', 'Relative humidity'))
      .toEqual([['Minimum', values[0]], ['Maximum', values[1]]]);
    expect(targetMetricFields('day', 'Relative humidity'))
      .toEqual([['Minimum', '50% RH'], ['Maximum', '75% RH']]);
    expect(JSON.stringify(data)).toBe(before);
  });

  it('keeps modern Night humidity unconfigured without a saved Night or legacy band', async () => {
    const data = report();
    data.sections[0].records = [{ humidity_day: { min_pct: 60, max_pct: 80 } }];
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(targetMetricFields('night', 'Relative humidity'))
      .toEqual([['Minimum', 'Not configured'], ['Maximum', 'Not configured']]);
    expect(targetMetricFields('day', 'Relative humidity'))
      .toEqual([['Minimum', '60% RH'], ['Maximum', '80% RH']]);
  });

  it('inherits legacy humidity for a missing period and keeps an explicitly cleared period empty', async () => {
    const data = report();
    data.sections[0].records = [{ humidity: { min_pct: 55, max_pct: 78 }, humidity_day: null }];
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(targetMetricFields('day', 'Relative humidity')).toEqual([['Minimum', 'Not configured'], ['Maximum', 'Not configured']]);
    expect(targetMetricFields('night', 'Relative humidity')).toEqual([['Minimum', '55% RH'], ['Maximum', '78% RH']]);
  });

  it('renders only configured basking temperature and explicit missing day/night target bounds without tables', async () => {
    const data = report();
    data.sections[0].records = [{ temperature_day: { min_c: 20.123, max_c: 28 }, humidity: { min_pct: 50, max_pct: 79.999 }, temperature_basking: { min_c: 30, max_c: null } }];
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    const root = document.querySelector('.reports-targets');
    expect(root.querySelectorAll('[data-report-target]')).toHaveLength(3);
    expect(root.textContent).toContain('20.1 °C');
    expect(root.textContent).toContain('80% RH');
    expect(root.textContent).not.toContain('<80% RH');
    expect(targetMetricFields('night', 'Air temperature'))
      .toEqual([['Minimum', 'Not configured'], ['Maximum', 'Not configured']]);
    expect(root.querySelector('[data-report-target="basking"]').textContent).not.toContain('Relative humidity');
    expect(root.querySelector('table')).toBeNull();
    data.sections[0].state = 'unavailable';
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-targets').textContent).toContain('Unavailable');
    expect(document.querySelector('[data-report-target]')).toBeNull();
  });

  it('uses ordinary rounding for the target cards and comparison means while preserving exact source evidence', async () => {
    const data = report('orchard', { temperature_unit: 'f', changes: changes() });
    data.sections[0].records = [{ temperature_day: { min_c: 22.22, max_c: 25 }, humidity_day: { min_pct: 50, max_pct: 79.96 } }];
    const before = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    const targets = document.querySelector('.reports-targets');
    expect(targets.textContent).toContain('72 °F');
    expect(targets.textContent).not.toContain('<72 °F');
    expect(targets.textContent).toContain('80% RH');
    expect(targets.textContent).not.toContain('<80% RH');
    data.temperature_unit = 'c';
    const celsiusSource = JSON.stringify(data);
    await generateReport(ctx, selected('orchard'));
    const means = [...document.querySelectorAll('.reports-change-value')].map(node => node.textContent);
    expect(means).toEqual(['24 °C', '24 °C']);
    expect(document.querySelector('.reports-change-delta').textContent).toBe('+<0.1 °C');
    expect(JSON.stringify(data)).toBe(celsiusSource);
    expect(JSON.stringify({ ...data, temperature_unit: 'f' })).toBe(before);
    expect(ctx.state.reportsView.result.markdown).toBe(data.markdown);
  });

  it('renders calculated extremes, coverage/durations and exact metadata without moving focus', async () => {
    element('reports-timeframe').focus();
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(false);
    expect(element('reports-summary').textContent).toContain('21.1 °C');
    expect(element('reports-summary').textContent).toContain('28.2 °C');
    expect(element('reports-summary').textContent).toContain('85%');
    expect(element('reports-summary').textContent).toContain('20 h 24 min');
    expect(element('reports-metadata').textContent).toContain('2026-06-11 – 2026-07-10');
    expect(element('reports-metadata').textContent).toContain('Partial through the report instant');
    expect(document.activeElement).toBe(element('reports-timeframe'));
    expect(element('reports-details')).toBeNull();
    expect(element('reports-status').getAttribute('aria-live')).toBe('polite');
  });

  it('discloses a shorter recorded window without changing requested dates or computing coverage', async () => {
    const data = report();
    Object.assign(data.telemetry.summary.windows[0].window, { is_clamped: true, effective_start_date: '2026-07-01' });
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-summary').textContent).toContain('Recording began on 2026-07-01');
    expect(element('reports-summary').textContent).toContain('Calculations cover this shorter recorded window');
    expect(element('reports-metadata').textContent).toContain('2026-06-11 – 2026-07-10');
    expect(element('reports-summary').textContent).toContain('85%');
  });

  it('retains all records/windows/probes/events in the completed report without constructing the removed detail tree', async () => {
    const data = report();
    data.sections[4].records = Array.from({ length: 45 }, (_, index) => ({ date: `record-${index}`, note: index === 44 ? '<img src=x onerror=alert(1)> Last keeper record' : `Note ${index}`, resident: null }));
    data.sections[0].records = [{ temperature_day: { min_c: 20, max_c: 28 }, evaluation: { in_target_pct: 75, in_target_duration_ms: 5400000, n: 17 } }];
    data.telemetry.details.evidence.windows = Array.from({ length: 3 }, (_, index) => ({ window: { id: `window-${index}` }, series: [{ series_id: `series-${index}`, name: `probe-${index}`, recorded_label: `probe-${index}`, purpose: null, metrics: { temp_c: { sample_stats: { min: 20, count: 1 } } } }] }));
    data.telemetry.details.event_response = { events: [{ signature: 'event-first', metric: 'temp_c', median: 21, n: 4, timing_uncertainty_ms: 60000 }, { signature: 'event-last', states: ['report_truncated', 'confounded'], n: 12 }], source_exclusions: { new_reason_code: 6 }, coverage_gap_provenance: [{ count: 2, reason: 'source_declared' }] };
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(ctx.state.reportsView.result).toBe(data);
    expect(ctx.state.reportsView.result.sections[4].records).toHaveLength(45);
    expect(ctx.state.reportsView.result.telemetry.details.evidence.windows).toHaveLength(3);
    expect(ctx.state.reportsView.result.telemetry.details.event_response.source_exclusions.new_reason_code).toBe(6);
    expect(element('reports-details')).toBeNull();
    expect(document.querySelector('[data-report-section="notes"], .reports-section-inventory, #reports-markdown-text')).toBeNull();
    expect(element('reports-result').querySelector('img')).toBeNull();
  });

  it('displays canonical 24°C exactly once as75.2°F in the real summary/details shape and preserves matching Markdown', async () => {
    const data = report('orchard', { temperature_unit: 'f', markdown: '# Data Report\n\nUpper ledge · minimum air temperature: 75.2 °F\n' });
    const temperature = metric(24, 26, 25);
    const window = { id: 'rolling_24h', label: 'Rolling 24h', available: true, start_at: '2026-07-09T12:00:00Z', end_at: '2026-07-10T12:00:00Z' };
    data.telemetry.summary.temperature_unit = 'f';
    data.telemetry.summary.windows = [{ window, schedule: { available: false, reason: 'no_saved_schedules' }, probes: [{ series_id: 'upper', name: 'Upper ledge', purpose: 'Keeper-saved context', recorded_label: 'upper', metrics: { temp_c: temperature, humidity_pct: metric(70, 80, 75) } }] }];
    data.telemetry.details = {
      history: { source: 'authority_database', status: 'ok', diagnostics: [] }, latest: { status: 'ok', readings: [{ series_id: 'upper', name: 'Upper ledge', temp_c: 24, humidity_pct: 70 }] },
      descriptors: [{ series_id: 'upper', name: 'Upper ledge', recorded_label: 'upper', purpose: 'Keeper-saved context' }],
      evidence: { windows: [{ window, schedule: { available: false, reason: 'no_saved_schedules' }, series: [{ series_id: 'upper', name: 'Upper ledge', metrics: { temp_c: { metric: 'temp_c', sample_stats: temperature.sample_stats, duration: temperature.duration, cadence: temperature.cadence, first_sample: temperature.first, last_sample: temperature.latest } } }] }] },
      event_response: { scheduleStatus: 'no_saved_schedules', evidence: null }, source_exclusion_provenance: [{ code: 'unknown_source_code', count: 2 }]
    };
    data.sections[7].records = data.telemetry.details.descriptors;
    data.sections[7].markdown = 'Minimum air temperature: 75.2 °F\n';
    const sourceBefore = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    const probe = document.querySelector('[data-report-probe="upper"]');
    expect(probe.textContent).toContain('75.2 °F');
    expect(probe.textContent).not.toContain('167.36');
    expect(ctx.state.reportsView.result.markdown).toBe(data.markdown);
    expect(JSON.stringify(data)).toBe(sourceBefore);
  });

  it('renders full observation and aggregate event evidence with metric-aware units and neutral field labels', async () => {
    const data = report('orchard', { temperature_unit: 'f' });
    data.telemetry.details.event_response = {
      observations: [{ signature: 'fan-sequence', metrics: {
        temp_c: {
          baseline: { mean: 24 },
          fan: { cycle_change: -1.2, rebound: 0.5 },
          lighting: { response_rate_per_hour: 2 },
          temp_gradient_c: 2.4
        },
        humidity_pct: {
          offsets: { '60m': { value: 75 } },
          offset_changes: { '60m': -5 },
          fan: { cycle_change: -5, rebound: 0 },
          lighting: { response_rate_per_hour: 2 },
          sample_count: 7, n: 5, duration_ms: 300000, cadence_ms: 60000,
          timestamp_ms: 1783684800000, coverage_pct: 85, target_share_pct: 75
        },
        dew_point_c: { sample_stats: { median: 18 }, change_from_baseline: -1.2 }
      } }],
      evidence: { windows: [{ window: { id: 'rolling_24h' }, signatures: [
        { signature: 'fan-sequence', metric: 'temp_c', statistics: {
          baseline_mean: { median: 24, n: 1 },
          offsets: { '60m': { median: 24.5, n: 1 } },
          offset_changes: { '60m': { median: 0.5, n: 1 } },
          extrema: { minimum_value: { median: 23, n: 1 }, minimum_change: { median: -1.2, n: 1 } },
          fan: { cycle_change: { median: -1.2, n: 1 }, rebound: { median: 0.5, n: 1 } },
          event_cycles: { fog: { cycle_change: { median: -1.2, n: 1 } } },
          lighting: { response_rate_per_hour: { median: 2, n: 1 } }
        } },
        { signature: 'humidity-sequence', metric: 'humidity_pct', statistics: {
          offsets: { '60m': { median: 75, n: 1 } },
          offset_changes: { '60m': { median: -5, n: 1 } },
          fan: { cycle_change: { median: -5, n: 1 }, rebound: { median: 0, n: 1 } },
          lighting: { response_rate_per_hour: { median: 2, n: 1 } }
        } },
        { signature: 'dewpoint-sequence', metric: 'dew_point_c', statistics: {
          baseline_mean: { median: 20, n: 1 },
          offset_changes: { '60m': { median: -1.2, n: 1 } }
        } }
      ] }] }
    };
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));

    await generateReport(ctx, selected('orchard'));

    const summaryText = element('reports-summary').textContent;
    expect(ctx.state.reportsView.result.telemetry.details.event_response).toBe(data.telemetry.details.event_response);
    expect(element('reports-details-content')).toBeNull();
    expect(summaryText).not.toContain('167.36');
    expect(summaryText).not.toContain('24 °C');
  });

  it('keeps every missing-state distinction for a residentless enclosure', async () => {
    const data = report('orchard', { telemetry: null });
    const states = ['not_included', 'not_applicable', 'not_measured', 'empty', 'unavailable', 'partial'];
    data.sections.forEach((section, index) => { section.state = states[index % states.length]; });
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(ctx.state.reportsView.result.sections.map(section => section.state)).toEqual(data.sections.map(section => section.state));
    expect(document.querySelector('.reports-section-inventory')).toBeNull();
    expect(element('reports-metadata').textContent).toContain('Enclosure evidence');
    expect(ctx.state.activeTerrarium).toBe('orchard');
  });

  it('shows plain unavailable/empty source context when no climate windows are returned', async () => {
    const data = report();
    data.sections[7].state = 'unavailable';
    data.sections[7].reason = 'SENSOR_HISTORY_UNAVAILABLE';
    data.telemetry = { summary: { history_status: 'unavailable', latest_status: 'no_probes', probe_count: 0, windows: [] },
      details: { history: { status: 'unavailable', error_code: 'SENSOR_HISTORY_UNAVAILABLE' }, latest: { status: 'no_probes', readings: [] }, descriptors: [], evidence: null, event_response: null } };
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-summary').textContent).toContain('Historical readings');
    expect(element('reports-summary').textContent).toContain('Unavailable');
    expect(element('reports-summary').textContent).toContain('No probe records returned');
    expect(element('reports-summary').textContent).toContain('No climate measurements were returned');
    expect(element('reports-summary').querySelector('[data-report-probe]')).toBeNull();
    expect(element('reports-result').hidden).toBe(false);
    expect(ctx.state.reportsView.result.telemetry.details.history.error_code).toBe('SENSOR_HISTORY_UNAVAILABLE');
  });

  it('shows target cards and keeps schedule counts and uncertainty in optional full details', async () => {
    const data = report();
    data.sections[0].records = [{ temperature_day: { min_c: 20, max_c: 28 }, in_target_pct: 75, in_target_duration_ms: 5400000 }];
    data.telemetry.details.event_response = { scheduleStatus: 'partial_saved_schedules', evidence: { windows: [{ window: { id: 'selected_30d' }, signatures: [{ signature: 'mist-sequence', probe_name: 'Upper ledge', metric: 'temp_c', scheduled_count: 12, qualifying_count: 4, confounded: true, compound: true, status_counts: { report_truncated: 2 }, coverage: { first60_pct: { median: 90, n: 7 }, full120_pct: { median: 85, n: 5 } }, statistics: { baseline_mean: { median: 21, n: 4 }, timing_uncertainty_ms: 60000 } }] }] } };
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-summary').textContent).toContain('Saved target ranges');
    expect(element('reports-summary').querySelectorAll('[data-report-target]')).toHaveLength(2);
    expect(element('reports-summary').textContent).not.toContain('Scheduled count');
    expect(ctx.state.reportsView.result.telemetry.details.event_response).toBe(data.telemetry.details.event_response);
    expect(element('reports-details-content')).toBeNull();
  });

  it('downloads the exact returned Markdown once without requesting another generation', async () => {
    const data = report();
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    element('btn-download-report').click();
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    const blob = URL.createObjectURL.mock.calls[0][0];
    const text = await new Promise(resolve => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsText(blob); });
    expect(text).toBe(data.markdown);
    expect(element('reports-markdown-text')).toBeNull();
    expect(HTMLAnchorElement.prototype.click.mock.instances.at(-1).download).toBe('example-orchard-data-report-2026-06-11-to-2026-07-10.md');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:report');
    expect(document.querySelector('a')).toBeNull();
    change('chk-report-sensors', false);
    expect(element('reports-result').hidden).toBe(false);
    expect(element('btn-download-report').disabled).toBe(false);
    expect(ctx.state.reportsView.result).toBe(data);
    expect(element('reports-status').textContent).toContain('snapshot shown has not changed');
  });
});

describe('Reports request identity and cleanup', () => {
  it('shows the selected query, then only a real date cursor, without technical stage numbers or counts', () => {
    renderProgress(document, {}, { reset: true, range: { timeframe: '30' } });
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    renderProgress(document, { stage: 'acquisition', action: 'Fetching latest readings', step: 1, total_steps: 4, pct: 2 });
    expect(element('reports-progress-stage').textContent).toBe('Querying 30 days of sensor history…');
    expect(element('reports-progress-date').textContent).toBe('');
    renderProgress(document, { stage: 'acquisition', action: 'Reading enclosure history through 2026-07-09',
      cursor_date: '2026-07-09', step: 1, total_steps: 3, pct: 15, completed_units: 250, total_units: 1000, unit: 'history_rows' });
    expect(element('reports-progress-stage').textContent).toBe('Reading enclosure history');
    expect(element('reports-progress-date').textContent).toBe(': Jul 9, 2026');
    expect(element('reports-progress-percent').textContent).toBe('15%');
    expect(element('reports-progress-units').textContent).toBe('');
    expect(element('reports-progress').textContent).not.toMatch(/Stage|history rows/);
    expect(document.querySelectorAll('#reports-progress [role="status"]')).toHaveLength(1);
  });

  it.each([null, '', 'x'.repeat(241), '/private/key-secret', 'Error: private provider details', 'password=private', 'Reading\nprivate error'])
  ('uses the stage fallback for unavailable or unsafe activity text %s', action => {
    renderProgress(document, { stage: 'acquisition', action, pct: 2 });
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
  });

  it('never resets cumulative percent at stage boundaries and reserves 100 for durable success', async () => {
    renderProgress(document, {}, { reset: true });
    for (const [stage, pct, expected] of [['acquisition', 30, '30'], ['calculation', 60, '60'], ['records', 55, '60'], ['formatting', null, '60'], ['saving', 99, '99']]) {
      renderProgress(document, { stage, pct, completed_units: 1, total_units: 10, unit: 'sections' });
      expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe(expected);
    }
    renderProgress(document, { stage: 'saving', pct: 100 });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('99');
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('100');
    expect(document.querySelector('#reports-progress progress')).toBeNull();
  });

  it('holds confirmed progress without a server percentage instead of guessing stage checkpoints or ratios', () => {
    renderProgress(document, {}, { reset: true });
    renderProgress(document, { pct: 37 });
    renderProgress(document, { stage: 'calculation', completed_units: 1, total_units: 100, unit: 'windows' });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('37');
    renderProgress(document, { stage: 'acquisition', completed_units: 100, total_units: 100, unit: 'history_rows' });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('37');
    renderProgress(document, { action: 'Waiting for evidence', completed_units: 5, total_units: null, unit: 'history_rows' });
    expect(element('reports-progress-bar').getAttribute('aria-valuenow')).toBe('37');
    expect(element('reports-progress-units').hidden).toBe(true);
  });
  it('ignores unit-only updates and announces each actual stage transition once', async () => {
    const data = { status: 'generating', stage: 'acquisition', completed_units: 250, total_units: 1000, unit: 'history_rows' };
    renderProgress(document, data);
    const stage = element('reports-progress-stage');
    const firstLabel = stage.firstChild;
    const updates = [];
    const observer = new MutationObserver(() => updates.push(stage.textContent));
    observer.observe(stage, { childList: true, characterData: true, subtree: true });
    try {
      renderProgress(document, { ...data, completed_units: 251 });
      await Promise.resolve();
      expect(stage.firstChild).toBe(firstLabel);
      expect(stage.textContent).toBe('Preparing report…');
      expect(updates).toEqual([]);
      expect(element('reports-progress-units').textContent).toBe('');
      expect(element('reports-progress-units').closest('[aria-live="polite"]')).toBeNull();
      const bar = element('reports-progress-bar');
      expect(bar.hasAttribute('aria-valuenow')).toBe(false);
      expect(bar.getAttribute('aria-live')).toBe('off');
      const calculation = { ...data, stage: 'calculation', completed_units: 2, total_units: null, unit: 'windows' };
      renderProgress(document, calculation);
      await Promise.resolve();
      expect(updates).toEqual(['Calculating report…']);
      renderProgress(document, { ...calculation, completed_units: 3 });
      await Promise.resolve();
      expect(updates).toEqual(['Calculating report…']);
      expect(element('reports-progress-units').textContent).toBe('');
    } finally { observer.disconnect(); }
  });

  it('uses cumulative server percent without stage counts and holds unknown progress', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    ctx.deps.requestReport.mockReturnValue(gate.promise);
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'generating', stage: 'acquisition', pct: 12, completed_units: 250, total_units: 1000, unit: 'history_rows' });
    const pending = generateReport(ctx, selected('orchard'));
    const bar = element('reports-progress-bar');
    expect(element('reports-status').hidden).toBe(true);
    expect(element('reports-status').textContent).toBe('');
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.getAttribute('aria-valuenow')).toBe('12');
    expect(element('reports-progress-fill').style.width).toBe('12%');
    expect(element('reports-progress-units').textContent).toBe('');
    const liveStage = element('reports-progress-stage');
    expect(liveStage.getAttribute('role')).toBe('status');
    expect(liveStage.getAttribute('aria-live')).toBe('polite');
    expect(liveStage.getAttribute('aria-atomic')).toBe('true');
    expect(liveStage.textContent).not.toContain('250 of 1000 history rows');
    expect(liveStage.contains(element('reports-progress-elapsed'))).toBe(false);
    expect(document.querySelectorAll('#reports-progress [role="status"]')).toHaveLength(1);
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'generating', stage: 'calculation', pct: 40, completed_units: 2, total_units: null, unit: 'windows' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.getAttribute('aria-valuenow')).toBe('40');
    expect(element('reports-progress-units').textContent).toBe('');
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'generating', stage: 'formatting', pct: null, completed_units: 2, total_units: 1, unit: 'sections' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.getAttribute('aria-valuenow')).toBe('40');
    expect(element('reports-progress-percent').textContent).toBe('40%');
    expect(element('reports-progress').textContent).not.toMatch(/ETA/);
    gate.resolve(snapshot());
    await pending;
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(element('reports-progress').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(400);
    expect(element('reports-progress').hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['foreground-return', 'background-completion'])('survives delayed generation, blur/focus and hidden/visible transitions (%s)', async mode => {
    vi.useFakeTimers();
    const gate = deferred();
    ctx.deps.requestReport.mockReturnValue(gate.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const signal = ctx.deps.requestReport.mock.calls[0][0].signal;
    window.dispatchEvent(new Event('blur'));
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(signal.aborted).toBe(false);
    expect(element('reports-error').hidden).toBe(true);
    if (mode === 'background-completion') { gate.resolve(snapshot()); await pending; }
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    if (mode === 'foreground-return') { gate.resolve(snapshot()); await pending; }
    expect(element('reports-result').hidden).toBe(false);
    expect(element('reports-error').hidden).toBe(true);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('starts with a still indeterminate meter, reports server activity, and silently survives progress failures', async () => {
    vi.useFakeTimers();
    const gate = deferred();
    ctx.deps.requestReport.mockReturnValue(gate.promise);
    const pending = generateReport(ctx, selected('orchard'));
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-progress-bar').hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress').dataset.state).toBe('waiting');
    expect(blockingReasons()).toContain('data-report');
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-stage').textContent).toBe('Querying 30 days of sensor history…');
    expect(element('reports-progress-stage').textContent).not.toContain('%');
    ctx.deps.requestReportProgress.mockRejectedValue(new Error('/private/key-secret'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(element('reports-progress-notice')).toBeNull();
    await vi.advanceTimersByTimeAsync(14000);
    expect(element('reports-progress-notice')).toBeNull();
    expect(element('reports-progress').textContent).not.toMatch(/unavailable|About|left|ETA|Still working/);
    gate.resolve(snapshot());
    await pending;
    expect(blockingReasons()).not.toContain('data-report');
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds waiting still when callbacks are starved and shows server work directly without rescaling', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
    ctx.deps.requestReportProgress.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    const bar = element('reports-progress-bar');
    await vi.advanceTimersByTimeAsync(5000);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress-stage').textContent).toBe('Preparing report…');
    expect(element('reports-progress-units').hidden).toBe(true);
    expect(element('reports-progress-help')).toBeNull();
    await vi.advanceTimersByTimeAsync(60000);
    expect(bar.hasAttribute('aria-valuenow')).toBe(false);
    expect(element('reports-progress-fill').style.width).toBe('1%');
    expect(element('reports-progress-percent').textContent).toBe('—');
    expect(element('reports-progress-elapsed').textContent).toBe('1m 5s elapsed');
    expect(element('reports-progress').textContent).not.toMatch(/ETA|work completed|100%|Estimated workflow|waiting indicator/);
    renderProgress(document, { stage: 'acquisition', pct: 3 });
    expect(bar.getAttribute('aria-valuenow')).toBe('3');
    expect(element('reports-progress-percent').textContent).toBe('3%');
    renderProgress(document, { stage: 'calculation', pct: 40, completed_units: 2, total_units: null, unit: 'windows' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(bar.getAttribute('aria-valuenow')).toBe('40');
    expect(element('reports-progress-percent').textContent).toBe('40%');
    expect(element('reports-progress-stage').textContent).toBe('Calculating report…');
    expect(element('reports-progress-units').textContent).toBe('');
    invalidateReports(ctx, { reason: 'tab-exit' }); await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps durable completion visible for the full fill transition without restoring a generation estimate', async () => {
    vi.useFakeTimers();
    const body = deferred();
    ctx.deps.requestReport.mockReturnValue(body.promise);
    const pending = generateReport(ctx, selected('orchard'));
    renderProgress(document, { stage: 'assembly', pct: 95 });
    const visibility = vi.spyOn(element('reports-progress'), 'hidden', 'set');
    body.resolve(snapshot()); await pending;
    expect(element('reports-progress').dataset.state).toBe('complete');
    expect(element('reports-progress-fill').style.width).toBe('100%');
    expect(element('reports-progress-percent').textContent).toBe('100%');
    expect(element('reports-progress-stage').textContent).toBe('Report ready');
    expect(visibility.mock.calls.every(([hidden]) => !hidden)).toBe(true);
    expect(element('reports-progress').hidden).toBe(false);
    expect(element('reports-generation-help')).toBeNull();
    expect(blockingReasons()).not.toContain('data-report');
    await vi.advanceTimersByTimeAsync(399);
    expect(element('reports-progress').hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(element('reports-progress').hidden).toBe(true);
    expect(element('reports-generation-help')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['new-attempt', 'scope', 'tab', 'unmount', 'auth'])('cleans the completion timer on %s without hiding a newer attempt', async reason => {
    vi.useFakeTimers();
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-progress').hidden).toBe(false);
    if (reason === 'new-attempt') {
      ctx.deps.requestReport.mockReturnValue(new Promise(() => {}));
      const next = generateReport(ctx, selected('orchard'));
      await vi.advanceTimersByTimeAsync(400);
      expect(element('reports-progress').hidden).toBe(false);
      expect(element('reports-progress').dataset.state).toBe('waiting');
      expect(element('reports-progress-percent').textContent).toBe('—');
      invalidateReports(ctx, { reason: 'tab-exit' }); await next;
    } else if (reason === 'scope') {
      ctx.state.activeTerrarium = 'other'; enterReports(ctx);
    } else if (reason === 'unmount') controller.abort();
    else if (reason === 'auth') {
      ctx.state.auth = { userId: 'another-keeper', role: 'keeper', authenticated: true };
      invalidateReports(ctx, { reason: 'auth' });
    } else invalidateReports(ctx, { reason: 'tab-exit' });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(element('reports-progress').hidden).toBe(true);
  });

  it.each(['scope', 'tab', 'unmount'])('detaches %s without cancelling POST and prevents late success/error/progress from repainting', async reason => {
    vi.useFakeTimers();
    const gate = deferred();
    const progress = deferred();
    ctx.deps.requestReport.mockReturnValue(gate.promise);
    ctx.deps.requestReportProgress.mockReturnValue(progress.promise);
    const pending = generateReport(ctx, selected('orchard'));
    const signal = ctx.deps.requestReport.mock.calls[0][0].signal;
    await vi.advanceTimersByTimeAsync(1000);
    if (reason === 'scope') { ctx.state.activeTerrarium = 'other'; enterReports(ctx); }
    else if (reason === 'unmount') controller.abort();
    else invalidateReports(ctx, { reason: 'tab-exit' });
    await pending;
    expect(signal.aborted).toBe(false);
    expect(ctx.deps.requestReportProgress.mock.calls[0][0].signal.aborted).toBe(true);
    progress.resolve({ status: 'generating', action: 'Stale action' });
    gate.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-result').hidden).toBe(true);
    expect(element('reports-error').hidden).toBe(true);
    expect(element('reports-status').textContent).not.toContain('Stale');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects stale A→B→A success and old cleanup cannot release a newer request', async () => {
    const first = deferred();
    const second = deferred();
    ctx.deps.requestReport.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const old = generateReport(ctx, selected('orchard'));
    ctx.state.activeTerrarium = 'other';
    enterReports(ctx);
    ctx.state.activeTerrarium = 'orchard';
    enterReports(ctx);
    const fresh = generateReport(ctx, selected('orchard'));
    await old;
    expect(ctx.state.reportsView.busy).toBe(true);
    expect(ctx.state.dataReportGenerating).toBe(true);
    first.reject(new Error('Old private error'));
    await Promise.resolve();
    expect(element('reports-error').hidden).toBe(true);
    second.resolve(snapshot());
    await fresh;
    expect(ctx.state.reportsView.busy).toBe(false);
    expect(element('reports-result').hidden).toBe(false);
  });

  it('bounds the whole request including decoding and requires a saved-report check before a new manual generation', async () => {
    vi.useFakeTimers();
    ctx.deps.requestReport.mockImplementation(() => new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    await pending;
    expect(element('reports-error').textContent).toContain('No report result was received within 20 minutes');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(element('btn-reload-report').textContent).toBe('Check saved report');
    expect(blockingReasons()).not.toContain('data-report');
    expect(vi.getTimerCount()).toBe(0);
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    ctx.deps.requestReport.mockResolvedValue(snapshot());
    await generateReport(ctx, selected('orchard'));
    expect(ctx.deps.requestReport).toHaveBeenCalledOnce();
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'unknown' });
    await loadLatestReport(ctx);
    change('reports-recovery-ack', true);
    await generateReport(ctx, selected('orchard'), { acknowledged: true });
    expect(element('reports-error').hidden).toBe(true);
    expect(element('reports-result').hidden).toBe(false);
  });

  it('bounds a body decoder that never settles after headers are received', async () => {
    vi.useFakeTimers();
    const body = { json: vi.fn(() => new Promise(() => {})) };
    ctx.deps.requestReport.mockImplementation(async () => {
      const headers = await Promise.resolve(body);
      return headers.json();
    });
    const pending = generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(0);
    expect(body.json).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    await pending;
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    expect(element('reports-error').textContent).toContain('No report result was received within 20 minutes');
    expect(element('btn-generate-report').disabled).toBe(true);
    expect(ctx.state.dataReportGenerating).toBe(false);
    expect(blockingReasons()).not.toContain('data-report');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds unavailable progress polling even when the transport ignores abort', async () => {
    vi.useFakeTimers();
    const result = deferred();
    const progress = deferred();
    ctx.deps.requestReport.mockReturnValue(result.promise);
    ctx.deps.requestReportProgress.mockReturnValue(progress.promise);
    const pending = generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(15000);
    expect(element('reports-progress-notice')).toBeNull();
    expect(ctx.deps.requestReportProgress).toHaveBeenCalledTimes(5);
    expect(ctx.deps.requestReportProgress.mock.calls.every(([args]) => args.signal.aborted)).toBe(true);
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    result.resolve(snapshot());
    await pending;
    progress.resolve({ status: 'generating', action: 'Late progress' });
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-status').textContent).toContain('Report ready');
    expect(element('reports-status').textContent).not.toContain('Late progress');
    await vi.advanceTimersByTimeAsync(400);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('sanitizes transport failures and rejects malformed contracts instead of publishing a summary', async () => {
    ctx.deps.requestReport.mockRejectedValueOnce(new Error('/private/token secret')).mockResolvedValueOnce({ markdown: '# Incomplete' });
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-error').textContent).not.toContain('secret');
    expect(element('btn-generate-report').disabled).toBe(true);
    ctx.deps.requestReportProgress.mockResolvedValue({ status: 'unknown' });
    await loadLatestReport(ctx);
    change('reports-recovery-ack', true);
    await generateReport(ctx, selected('orchard'), { acknowledged: true });
    expect(element('reports-error').textContent).toContain('could not be read');
    expect(element('reports-result').hidden).toBe(true);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it.each(['epoch', 'demo', 'header', 'hidden-tab'])('does not publish after a %s context change even before a parent invalidation hook', async changeType => {
    vi.useFakeTimers();
    const gate = deferred();
    ctx.deps.requestReport.mockReturnValue(gate.promise);
    ctx.deps.requestReportProgress.mockReturnValue(new Promise(() => {}));
    const pending = generateReport(ctx, selected('orchard'));
    await vi.advanceTimersByTimeAsync(1000);
    if (changeType === 'epoch') ctx.state.evidenceEpoch++;
    if (changeType === 'demo') ctx.state.demoModeActive = true;
    if (changeType === 'header') ctx.state.activeTerrarium = 'room';
    if (changeType === 'hidden-tab') ctx.deps.getActiveTabId.mockReturnValue('tab-overview');
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(ctx.deps.requestReportProgress.mock.calls[0][0].signal.aborted).toBe(true);
    expect(ctx.deps.requestReport.mock.calls[0][0].signal.aborted).toBe(false);
    gate.resolve(snapshot());
    await vi.advanceTimersByTimeAsync(0);
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.state.reportsView.busy).toBe(false);
    expect(blockingReasons()).not.toContain('data-report');
  });
});
