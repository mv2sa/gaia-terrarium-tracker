import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateReport } from '../../public/app/features/reports/request.js';
import { element, selected, changes, report, snapshot, setupReportsTestContext, teardownReportsTestContext } from './helpers/reports-test-context.js';

let ctx;
let controller;
beforeEach(() => {
  ({ ctx, controller } = setupReportsTestContext());
  ctx.state.reportsView.ports = { ...ctx.state.reportsView.ports, requestReport: async args => {
    const response = await ctx.deps.requestReport(args);
    return { ...response, report_id: args.reportId };
  } };
});
afterEach(() => { teardownReportsTestContext(controller); });

const limitedRow = () => ({ ...changes().climate.comparisons[0], expected_complete_dates: 29,
  comparable_complete_dates: 1, supported_window_count: 2, comparison_basis: 'limited_windows', coverage_limited: true,
  limitations: ['limited_temporal_coverage', 'partial_date_window'],
  from: { date: '2026-07-09', value: 24, n: 10, supported_ms: 43200000, duration_ms: 86400000, coverage_pct: 50,
    start_ms: Date.parse('2026-07-09T00:00:00Z'), end_ms: Date.parse('2026-07-10T00:00:00Z'), partial_date: false },
  to: { date: '2026-07-10', value: 24.04, n: 12, supported_ms: 32400000, duration_ms: 43200000, coverage_pct: 75,
    start_ms: Date.parse('2026-07-10T00:00:00Z'), end_ms: Date.parse('2026-07-10T12:00:00Z'), partial_date: true }
});

async function generateWith(row, overrides = {}) {
  const data = report('orchard', { changes: changes(), ...overrides });
  data.changes.climate.comparisons = [row];
  ctx.deps.requestReport.mockResolvedValue(snapshot(data));
  await generateReport(ctx, selected('orchard'));
  return data;
}

describe('Reports climate comparison cards', () => {
  it('renders legacy supported-time comparisons, dates, coverage and units without constructing removed content', async () => {
    const data = report('orchard', { temperature_unit: 'f', changes: changes() });
    const before = JSON.stringify(data);
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    const root = document.querySelector('.reports-changes');
    for (const text of ['What changed', '+<0.1 °F', '75.2 °F', '2026-06-11', '2026-07-09', '50% coverage', '75% coverage', '12 h supported of 24 h', '2 comparable of 29 expected complete dates', 'Limited time coverage']) expect(root.textContent).toContain(text);
    expect(root.querySelectorAll(':scope > .reports-info > summary')).toHaveLength(1);
    expect(root.querySelectorAll('.reports-change-card details')).toHaveLength(1);
    expect(document.querySelectorAll('#reports-details, #reports-markdown, .reports-section-inventory, .reports-saved-change')).toHaveLength(0);
    expect(root.textContent).not.toContain('Saved configuration changes');
    expect(ctx.state.reportsView.result.markdown).toBe(data.markdown);
    expect(JSON.stringify(data)).toBe(before);
  });

  it('keeps endpoints, delta and coverage caution visible above one closed disclosure containing all measurement metadata', async () => {
    const data = await generateWith(limitedRow());
    const before = JSON.stringify(data);
    const card = document.querySelector('.reports-change-card');
    for (const text of ['+<0.1 °C', 'Limited time coverage', 'Requested range: 2026-06-11 – 2026-07-10', 'Partial date', '2026-07-10T12:00:00.000Z', '9 h supported of 12 h', 'Covered hours differ', '2 supported windows']) expect(card.textContent).toContain(text);
    const details = card.querySelector('details');
    expect(card.querySelectorAll('details')).toHaveLength(1);
    expect(details.open).toBe(false);
    expect(details.querySelector('summary').textContent).toBe('Measurement details');
    expect(card.querySelector('.reports-coverage-notice').closest('details')).toBeNull();
    expect(card.querySelector('.reports-coverage-notice').compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const selector of ['.reports-change-delta', '.reports-change-value', '.reports-change-endpoint time']) {
      for (const node of card.querySelectorAll(selector)) expect(node.closest('details')).toBeNull();
    }
    expect(card.querySelectorAll('.reports-change-endpoint time')).toHaveLength(2);
    for (const text of ['From · 2026-07-09', 'To · 2026-07-10', '2026-07-09T00:00:00.000Z', '2026-07-10T00:00:00.000Z', '2026-07-10T12:00:00.000Z',
      '50% coverage', '75% coverage', '12 h supported of 24 h', '9 h supported of 12 h', '10 samples', '12 samples', '1 comparable of 29 expected complete dates', '2 supported windows']) {
      expect(details.textContent).toContain(text);
    }
    for (const node of card.querySelectorAll('.reports-endpoint-window, .reports-comparison-dates')) expect(node.closest('details')).toBe(details);
    details.querySelector('summary').click();
    expect(details.open).toBe(true);
    expect(JSON.stringify(data)).toBe(before);
    expect(ctx.state.reportsView.result.markdown).toBe(data.markdown);
  });

  it('accepts complete-date comparisons with limited measurement/date coverage and keeps their visible warning', async () => {
    const row = limitedRow();
    Object.assign(row, { comparison_basis: 'complete_dates', comparable_complete_dates: 2,
      coverage_limited: true, limitations: ['limited_temporal_coverage'] });
    Object.assign(row.from, { date: '2026-07-08', start_ms: Date.parse('2026-07-08T00:00:00Z'), end_ms: Date.parse('2026-07-09T00:00:00Z') });
    Object.assign(row.to, { date: '2026-07-09', duration_ms: 86400000, supported_ms: 64800000,
      start_ms: Date.parse('2026-07-09T00:00:00Z'), end_ms: Date.parse('2026-07-10T00:00:00Z'), partial_date: false });
    await generateWith(row);
    const card = document.querySelector('.reports-change-card');
    expect(element('reports-error').hidden).toBe(true);
    expect(card.querySelector('.reports-change-delta').textContent).toBe('+<0.1 °C');
    expect(card.querySelector('.reports-coverage-notice').textContent).toContain('Limited time coverage');
    expect(card.querySelector('.reports-coverage-notice').textContent).toContain('Requested range: 2026-06-11 – 2026-07-10');
    expect(card.textContent).toContain('2 comparable of 29 expected complete dates');
    expect(card.textContent).not.toContain('Partial date');
  });

  it.each(['series_changed', 'series_continuity_unavailable'])('retains real endpoints but no delta for %s', async reason => {
    await generateWith({ ...limitedRow(), status: 'unavailable', reason, continuity: reason, delta: null,
      limitations: ['limited_temporal_coverage', 'partial_date_window', reason] });
    const card = document.querySelector('.reports-change-card');
    expect(card.querySelectorAll('.reports-change-endpoint')).toHaveLength(2);
    expect(card.querySelector('.reports-change-delta')).toBeNull();
    expect(card.textContent).toContain('A difference cannot be compared');
    expect(card.textContent).toContain('Limited time coverage');
    expect(card.querySelectorAll('details')).toHaveLength(1);
    expect(card.querySelector('details').open).toBe(false);
    expect(card.querySelector('.reports-section-state').closest('details')).toBeNull();
    expect(card.querySelector('.reports-section-state').nextElementSibling.closest('details')).toBeNull();
    expect(card.querySelector('.reports-coverage-notice').closest('details')).toBeNull();
  });

  it('shows a single supported window without inventing a to endpoint or zero difference', async () => {
    const row = limitedRow();
    await generateWith({ ...row, from: row.to, to: null, supported_window_count: 1, comparable_complete_dates: 0,
      status: 'unavailable', reason: 'insufficient_qualifying_dates', delta: null });
    const card = document.querySelector('.reports-change-card');
    expect(card.querySelectorAll('.reports-change-endpoint')).toHaveLength(1);
    expect(card.querySelector('.reports-change-delta')).toBeNull();
    for (const text of ['Recorded window', '24 °C', 'Partial date', 'No difference is calculated', '1 supported window']) expect(card.textContent).toContain(text);
    expect(card.querySelectorAll('details')).toHaveLength(1);
    const details = card.querySelector('details');
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('75% coverage');
    expect(details.textContent).toContain('12 samples');
    expect(details.textContent).not.toContain('From ·');
    expect(details.textContent).not.toContain('To ·');
    expect(card.querySelector('.reports-change-value').closest('details')).toBeNull();
  });

  it('keeps an unavailable card without endpoints honest and still discloses its date counts', async () => {
    await generateWith({ ...changes().climate.comparisons[0], from: null, to: null, delta: null,
      status: 'unavailable', reason: 'no_metric_series', comparable_complete_dates: 0 });
    const card = document.querySelector('.reports-change-card');
    expect(card.querySelector('.reports-change-endpoint')).toBeNull();
    expect(card.querySelector('.reports-change-delta')).toBeNull();
    expect(card.querySelector('.reports-section-state').closest('details')).toBeNull();
    expect(card.textContent).toContain('No readings are available');
    expect(card.querySelectorAll('details')).toHaveLength(1);
    expect(card.querySelector('details').open).toBe(false);
    expect(card.querySelector('details').textContent).toContain('0 comparable of 29 expected complete dates');
  });

  it('keeps a legacy single window’s incomplete coverage caution outside its closed details', async () => {
    await generateWith({ ...changes().climate.comparisons[0], to: null, delta: null,
      status: 'unavailable', reason: 'insufficient_qualifying_dates', comparable_complete_dates: 1 });
    const card = document.querySelector('.reports-change-card');
    expect(card.querySelector('.reports-coverage-notice').closest('details')).toBeNull();
    expect(card.querySelector('.reports-coverage-notice').textContent).toContain('Covered hours differ or are incomplete');
    expect(card.querySelector('details').open).toBe(false);
    expect(card.querySelector('details').textContent).toContain('50% coverage');
  });

  it('uses the supplied delta, never subtracts rounded means, and keeps RH deltas in percentage points', async () => {
    const row = changes().climate.comparisons[0];
    Object.assign(row, { metric: 'humidity_pct', unit: '%RH', delta_unit: 'percentage_points', delta: -0.001 });
    row.from.value = 79.999;
    row.to.value = 80.001;
    await generateWith(row);
    const text = document.querySelector('.reports-change-card').textContent;
    for (const expected of ['-<0.1 percentage points', '<80% RH', '>80% RH']) expect(text).toContain(expected);
  });

  it('keeps configured room reference secondary and escapes endpoint labels', async () => {
    const data = report('orchard', { changes: changes() });
    data.changes.reference = { status: 'unavailable', reason: 'series_changed', source_id: 'room', source_name: '<img>Room reference',
      comparisons: [{ ...changes().climate.comparisons[0], status: 'unavailable', reason: 'series_changed', continuity: 'series_changed', delta: null }] };
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).toContain('Configured room reference: <img>Room reference');
    expect(document.querySelector('.reports-changes img')).toBeNull();
    expect(element('reports-enclosure-name').textContent).toBe('Example orchard');
    for (const card of document.querySelectorAll('.reports-change-card')) {
      expect(card.querySelectorAll('details')).toHaveLength(1);
      expect(card.querySelector('details').open).toBe(false);
      expect(card.querySelector('details > summary').textContent).toBe('Measurement details');
    }
  });

  it.each([
    ['comparison_basis', 'unknown'], ['coverage_limited', false], ['supported_window_count', 1],
    ['limitations', ['unknown']], ['limitations', 'limited_temporal_coverage'],
    ['from', { ...limitedRow().from, end_ms: 0 }], ['to', { ...limitedRow().to, partial_date: 'true' }],
    ['to', { ...limitedRow().to, supported_ms: 999999999 }], ['from', { ...limitedRow().from, date: '2026-02-30' }],
    ['delta_unit', 'F'], ['continuity', undefined]
  ])('rejects malformed additive comparison metadata %s', async (key, value) => {
    await generateWith({ ...limitedRow(), [key]: value });
    expect(element('reports-result').hidden).toBe(true);
    expect(ctx.state.reportsView.result).toBeNull();
    expect(element('reports-error').textContent).toContain('could not be read');
  });

  it.each(['old_value_state', 'new_value_state', 'old_display', 'new_display'])('still validates hidden complete report metadata %s', async key => {
    const data = report('orchard', { changes: changes() });
    data.changes.configuration.events[0][key] = key.endsWith('state') ? 'unknown' : 72;
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(true);
    expect(element('reports-error').textContent).toContain('could not be read');
  });

  it.each(['retained_count', 'invalid_timestamp_count', 'excluded_count'].flatMap(key => ['100', -1, 0.5, null].map(value => [key, value])))
  ('rejects malformed complete report provenance %s=%s', async (key, value) => {
    const data = report('orchard', { changes: changes() });
    data.changes.configuration.provenance[key] = value;
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(element('reports-result').hidden).toBe(true);
    expect(element('reports-error').textContent).toContain('could not be read');
  });

  it('distinguishes absent enhancement and deselected sensors without adding a configuration inventory', async () => {
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-changes').textContent).toContain('does not mean nothing changed');
    const data = report('orchard', { changes: changes() });
    data.sections[7].state = 'not_included';
    ctx.deps.requestReport.mockResolvedValue(snapshot(data));
    await generateReport(ctx, selected('orchard'));
    expect(document.querySelector('.reports-climate')).toBeNull();
    expect(document.querySelector('.reports-change-card')).toBeNull();
    expect(document.querySelector('.reports-changes').textContent).toContain('Not included');
  });
});
