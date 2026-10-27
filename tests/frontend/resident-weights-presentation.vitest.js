import { afterEach, expect, it, vi } from 'vitest';
import { renderWeightChart, renderWeightValues, renderWeightAmendments, weightDialogMarkup } from '../../public/app/features/weights/view.js';
import { formatWeightDate, plotWeight } from '../../public/app/features/weights/values.js';
import { renderResidentRoster } from '../../public/app/features/residents/roster.js';
import { row } from './weight-fixture.js';

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });
function setup(items) {
  document.body.innerHTML = weightDialogMarkup();
  const constructed = [];
  class Chart { constructor(canvas, config) { this.config = config; this.destroy = vi.fn(); constructed.push(this); } }
  const ctx = { deps: { document, window: { Chart, getComputedStyle: () => ({ getPropertyValue: key => `token-${key}` }) } } };
  const view = { items, records: items, unit: 'oz', timezone: 'America/New_York', chart: null };
  return { ctx, view, constructed };
}
it('chart, date selector and accessible values share the effective projection without interpolation or a zero baseline', () => {
  const items = [{ ...row('first', '2025-01-01'), source_value: '1.00', source_unit: 'oz', grams: '28.349523125' },
    { ...row('second', '2025-02-19'), source_value: '0.000001', source_unit: 'oz', grams: '0.000028349523125' }];
  const { ctx, view, constructed } = setup(items), before = JSON.stringify(items);
  renderWeightValues(document, view); renderWeightChart(ctx, view);
  const config = constructed[0].config;
  expect(config.type).toBe('scatter');
  expect(config.data.datasets[0]).toMatchObject({ showLine: true, borderWidth: 2, tension: 0, spanGaps: false, fill: false, pointRadius: 4, pointHoverRadius: 6, pointBorderWidth: 1 });
  expect(config.options.scales.y.beginAtZero).toBe(false);
  expect(config.data.datasets[0].backgroundColor).toBe('token---chart-temperature');
  expect(config.data.datasets[0].data).toEqual(items.map(item => ({ x: Date.parse(`${item.measured_date}T00:00:00Z`), y: plotWeight(item.grams, 'oz') })));
  expect(document.querySelector('#weight-accessible-values').textContent).toContain('0.000001 oz');
  expect(document.querySelector('#weight-recorded-date').options[1].textContent).toContain('1 oz');
  const tooltip = config.options.plugins.tooltip.callbacks;
  expect(tooltip.label({ dataIndex: 1 })).toBe('0.000001 oz');
  expect(tooltip.title([{ dataIndex: 1 }])).toBe(formatWeightDate('2025-02-19'));
  expect(config.options.scales.x.ticks.callback(Date.parse('2025-01-01T00:00:00Z'))).toBe(formatWeightDate('2025-01-01'));
  expect(JSON.stringify(items)).toBe(before);
});
it('connects only dated effective items in chronological chart order and keeps every tooltip tied to its source', () => {
  const first = Object.freeze({ ...row('first', '2026-01-03'), source_value: '1.00', source_unit: 'oz', grams: '28.349523125' });
  const middle = Object.freeze({ ...row('leaf', '2026-02-14'), source_value: '00042.500001', grams: '42.500001' });
  const last = Object.freeze({ ...row('last', '2026-04-02'), source_value: '0.050000', source_unit: 'kg', grams: '50' });
  const items = Object.freeze([last, first, middle]);
  const { ctx, view, constructed } = setup(items);
  view.records = [Object.freeze({ ...middle, record_id: 'earlier', effective: false, source_value: '99', grams: '99' }), ...items];
  renderWeightValues(document, view); renderWeightChart(ctx, view);
  const config = constructed[0].config, sorted = [first, middle, last], tooltip = config.options.plugins.tooltip.callbacks;
  expect(config.data.datasets).toHaveLength(1);
  expect(config.data.datasets[0].data).toEqual(sorted.map(item => ({ x: Date.parse(`${item.measured_date}T00:00:00Z`), y: plotWeight(item.grams, 'oz') })));
  for (const [index, value] of ['1 oz', '1.5 oz', '1.76 oz'].entries()) {
    expect(tooltip.label({ dataIndex: index })).toBe(value);
    expect(tooltip.title([{ dataIndex: index }])).toBe(formatWeightDate(sorted[index].measured_date));
  }
  expect(config.options.scales.x.type).toBe('linear'); expect(config.options.animation).toBe(false);
  expect(view.items).toBe(items); expect(items).toEqual([last, first, middle]);
  expect(items[2]).toBe(middle); expect(view.records[0].grams).toBe('99');
  expect([...document.getElementById('weight-recorded-date').options].slice(1).map(option => option.value)).toEqual(items.map(item => item.measured_date));
});
it('rounds converted tooltips, axis ticks, accessible values and date options without moving tiny points', () => {
  const items = [{ ...row(), source_value: '000880.00', grams: '880' },
    { ...row('tiny', '2026-01-02'), source_value: '0.000001', grams: '0.000001' }];
  const { ctx, view, constructed } = setup(items), before = JSON.stringify(items);
  renderWeightValues(document, view); renderWeightChart(ctx, view);
  const config = constructed[0].config, tooltip = config.options.plugins.tooltip.callbacks;
  expect(tooltip.label({ dataIndex: 0 })).toBe('31.04 oz');
  expect(tooltip.label({ dataIndex: 1 })).toBe('<0.01 oz');
  expect(config.options.scales.y.ticks.callback(31.045)).toBe('31.05');
  expect(document.getElementById('weight-accessible-values').textContent).toContain('31.04 oz');
  expect(document.getElementById('weight-accessible-values').textContent).toContain('<0.01 oz');
  expect(document.getElementById('weight-recorded-date').options[1].textContent).toContain('31.04 oz');
  expect(document.getElementById('weight-recorded-date').options[2].textContent).toContain('<0.01 oz');
  expect(config.data.datasets[0].data[0].y).toBeCloseTo(31.041086515631, 12);
  expect(config.data.datasets[0].data[1].y).toBeGreaterThan(0);
  expect(config.data.datasets[0].data.every(point => Number.isFinite(point.y))).toBe(true);
  expect(JSON.stringify(items)).toBe(before);
});
it('single-point dates and chart fallback remain readable through Correct, not a recreated measurement table', () => {
  const { ctx, view, constructed } = setup([row()]); renderWeightValues(document, view); renderWeightChart(ctx, view);
  expect(constructed[0].config.data.datasets[0].data).toEqual([{ x: Date.parse('2026-01-01T00:00:00Z'), y: plotWeight('42.5', 'oz') }]);
  expect(constructed[0].config.options.scales.x.max - constructed[0].config.options.scales.x.min).toBe(86400000);
  ctx.deps.window.Chart = undefined; renderWeightChart(ctx, view);
  expect(constructed[0].destroy).toHaveBeenCalledOnce();
  expect(document.getElementById('weight-chart-state').textContent).toContain('Use Edit weight to read');
  expect(document.querySelector('table, caption')).toBeNull();
  expect(document.getElementById('weight-recorded-date').options).toHaveLength(2);
});
it('empty history keeps its existing state without creating a chart or points', () => {
  const { ctx, view, constructed } = setup([]); renderWeightValues(document, view); renderWeightChart(ctx, view);
  expect(constructed).toEqual([]); expect(view.chart).toBeNull();
  expect(document.getElementById('weight-chart-state').textContent).toBe('No weights recorded yet.');
  expect(document.getElementById('weight-chart-state').dataset.chartState).toBe('empty');
  expect(document.querySelectorAll('#weight-accessible-values li')).toHaveLength(0);
});
it('selected date details preserve exact source decimals, plain notes and role-level provenance', () => {
  setup([]);
  renderWeightAmendments(document, [{ ...row(), effective: false }, row('leaf')], 'UTC', () => '12:00 PM');
  expect(document.getElementById('weight-amendments').hidden).toBe(false);
  expect(document.querySelectorAll('.weight-amendment')).toHaveLength(2);
  expect(document.querySelector('.weight-amendment').textContent).toContain('00042.50 g · Earlier version');
  expect(document.getElementById('weight-amendments').textContent).toContain('Entered 12:00 PM · Keeper');
  expect(document.querySelector('script')).toBeNull();
});
it('both roster templates put Weight history after their fields or archive reason', () => {
  document.body.innerHTML = `
    <div id="resident-roster"></div>
    <div id="resident-roster-archived-section"><div id="resident-roster-archived"></div></div>
    <button id="btn-add-resident"></button>
  `;
  renderResidentRoster({
    residents: [
      { id: 'r1', name: 'Active Resident', active: true, species: 'Gecko' },
      { id: 'r2', name: 'Archived Resident', active: false, species: 'Frog', archive_reason: 'rehomed' }
    ],
    context_epoch: '0'.repeat(64)
  });
  // Active card: button[data-resident-weights] is inside .resident-card-actions, following .form-grid
  const activeCard = document.querySelector('.resident-card:not(.resident-card-archived)');
  expect(activeCard).not.toBeNull();
  const formGrid = activeCard.querySelector('.form-grid');
  const activeActions = activeCard.querySelector('.resident-card-actions');
  const activeWeightBtn = activeActions.querySelector('button[data-resident-weights]');
  expect(activeWeightBtn).not.toBeNull();
  expect(formGrid.compareDocumentPosition(activeActions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // Archived card: button[data-resident-weights] follows .section-desc (which contains "Reason:")
  const archivedCard = document.querySelector('.resident-card-archived');
  expect(archivedCard).not.toBeNull();
  const desc = archivedCard.querySelector('.section-desc');
  expect(desc.textContent).toContain('Reason:');
  const archivedWeightBtn = archivedCard.querySelector('button[data-resident-weights]');
  expect(archivedWeightBtn).not.toBeNull();
  expect(desc.compareDocumentPosition(archivedWeightBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('chart presentation defines straight observed connections without adding line-related app copy', () => {
  const items = [
    { ...row('first', '2025-01-01'), source_value: '1.00', source_unit: 'oz', grams: '28.349523125' },
    { ...row('second', '2025-02-19'), source_value: '2.00', source_unit: 'oz', grams: '56.69904625' }
  ];
  const { ctx, view, constructed } = setup(items);
  renderWeightValues(document, view);
  renderWeightChart(ctx, view);

  const dataset = constructed[0].config.data.datasets[0];
  // Straight observed connections contract: tension is 0 (no spline/curved interpolation), line is shown without artificial spanGaps
  expect(dataset.tension).toBe(0);
  expect(dataset.showLine).toBe(true);
  expect(dataset.spanGaps).toBe(false);

  // No line-related or speculative trend copy added to DOM
  expect(document.body.textContent).not.toMatch(/visual trend|estimated|interpolat|straight segments|connecting line|disclaimer/i);
});
