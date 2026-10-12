import { beforeEach, expect, it, vi } from 'vitest';
import { attachSeriesControls, unwrapBaselineResponse } from '../../public/app/features/trends/index.js';
import { unwrapBaseline } from '../../public/app/features/trends/sensor-charts.js';
import { comparisonEndDate, comparisonLookupKeyForCurrentBucket, comparisonSeriesForBuckets, comparisonWindow } from '../../public/app/features/trend-comparison.js';
import { escapeAttr, escapeHtml } from '../../public/app/domain/html-escape.js';
let ctx;
beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<article class="trend-chart-card"><div data-chart-slot="series-controls"></div><canvas id="chart"></canvas></article>';
  ctx = { state: { activeTerrarium: 'custom' }, deps: { document, window, escapeAttr, escapeHtml } };
});
function chart(datasets = [{ label: 'Temperature', seriesKey: 'temp' }, { label: 'Previous month: Temperature', compactLabel: '-1mo Temperature', seriesKey: 'compare:temp', comparison: true }]) {
  const visible = new Map();
  return { canvas: document.getElementById('chart'), data: { datasets }, options: { plugins: { legend: { labels: { color: 'white' } } } }, isDatasetVisible: index => visible.get(index) !== false, setDatasetVisibility: vi.fn((index, value) => visible.set(index, value)), update: vi.fn() };
}
it('unwraps active and residentless baselines and fails closed for unavailable authority', () => {
  const active = { environment_targets: {} }, empty = { resident: null, residents: [] };
  expect(unwrapBaselineResponse({ outcome: 'active', data: active })).toBe(active);
  expect(unwrapBaselineResponse({ outcome: 'not_applicable', data: empty })).toBe(empty);
  expect(unwrapBaselineResponse(active)).toBe(active);
  expect(unwrapBaseline({ outcome: 'active', data: active })).toBe(active);
  expect(unwrapBaselineResponse({ outcome: 'unavailable', data: null }, active)).toBeNull();
  expect(unwrapBaseline({ outcome: 'ambiguous', data: null }, active)).toBeNull();
});
it('keeps calendar-aligned comparison dates and missing buckets intact', () => {
  expect(comparisonEndDate('2026-03-31', 'previous_month')).toBe('2026-02-28');
  expect(comparisonEndDate('2024-02-29', 'previous_2_years')).toBe('2022-02-28');
  expect(comparisonWindow('2026-03-31', '7d', 'previous_month')).toEqual({ startDate: '2026-02-25', endDate: '2026-03-03' });
  expect(comparisonLookupKeyForCurrentBucket({ label: '2026-07-05 08:00' }, 'previous_day')).toBe('2026-07-04 08:00');
  const result = comparisonSeriesForBuckets([{ date: '2026-03-28' }, { date: '2026-03-29' }], { label: 'Previous month', key: 'previous_month', currentStartDate: '2026-03-25', startDate: '2026-02-25', buckets: [{ date: '2026-02-28', value: 2 }] }, 'Temperature', bucket => bucket.value, '#fff', { parentSeriesKey: 'temp' });
  expect(result[0]).toMatchObject({ data: [2, null], comparison: true, seriesKey: 'compare:temp', comparisonParentSeriesKey: 'temp' });
});
it('lists comparisons separately with independent visibility and correct legend colors', () => {
  const instance = chart(); attachSeriesControls(ctx, 'sensorTemp', instance);
  expect(document.querySelectorAll('.chart-series-option')).toHaveLength(2);
  expect(document.body.textContent).toContain('-1mo Temperature');
  const legend = instance.options.plugins.legend.labels.generateLabels(instance);
  expect(legend.map(item => item.text)).toEqual(['Temperature', '-1mo Temperature']);
  expect(legend.every(item => item.fontColor === 'white')).toBe(true);
  document.querySelectorAll('.chart-series-option input')[0].click();
  expect(instance.setDatasetVisibility).toHaveBeenCalledWith(0, false);
  expect(instance.isDatasetVisible(1)).toBe(true);
  document.querySelectorAll('.chart-series-option input')[1].click();
  expect(instance.setDatasetVisibility).toHaveBeenCalledWith(1, false);
  instance.options.plugins.legend.onClick(null, { datasetIndex: 0 }, { chart: instance });
  expect(instance.setDatasetVisibility).toHaveBeenCalledWith(0, true);
});
it('Hide all and Show all include comparisons and use labelled native switches', () => {
  const instance = chart(); attachSeriesControls(ctx, 'sensorTemp', instance);
  const button = document.querySelector('.chart-series-controls button');
  expect(button.textContent).toBe('Hide all'); button.click();
  expect(instance.isDatasetVisible(0)).toBe(false); expect(instance.isDatasetVisible(1)).toBe(false);
  expect(button.textContent).toBe('Show all'); button.click();
  expect(instance.isDatasetVisible(0)).toBe(true); expect(instance.isDatasetVisible(1)).toBe(true);
  expect(document.querySelector('.chart-series-option input').getAttribute('role')).toBe('switch');
  expect(document.querySelector('.chart-series-option .switch-state')).toBeNull();
});
it('preserves open disclosure and restores focus by stable series key after reordering', () => {
  const original = chart(); attachSeriesControls(ctx, 'sensorTemp', original);
  document.querySelector('details').open = true;
  document.querySelector('[data-series-key="compare:temp"]').focus();
  attachSeriesControls(ctx, 'sensorTemp', chart([...original.data.datasets].reverse()));
  expect(document.querySelector('details').open).toBe(true);
  expect(document.activeElement.dataset.seriesKey).toBe('compare:temp');
});
