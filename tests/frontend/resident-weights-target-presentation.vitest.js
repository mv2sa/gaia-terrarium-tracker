import { afterEach, expect, it, vi } from 'vitest';
import { weightDialogMarkup, renderWeightChart, renderWeightValues } from '../../public/app/features/weights/view.js';
import { telemetryOverlayPlugin } from '../../public/app/features/trends/telemetry-overlays.js';
import { row } from './weight-fixture.js';

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren(); });
function setup(target, unit = 'g') {
  document.body.innerHTML = weightDialogMarkup();
  const constructed = [];
  class Chart { constructor(canvas, config) { this.config = config; this.destroy = vi.fn(); constructed.push(this); } }
  const ctx = { deps: { document, window: { Chart, getComputedStyle: () => ({ getPropertyValue: key => `token-${key}` }) } } };
  const view = { items: [row()], target, unit, chart: null };
  renderWeightValues(document, view); renderWeightChart(ctx, view);
  return { ctx, view, constructed, config: constructed[0].config };
}

it('passes one labeled converted band behind untouched connected measurements, padding the y-axis around both data and bounds', () => {
  const target = { lower: '0.080000', upper: '0.090000', unit: 'kg' };
  const before = JSON.stringify(target); const { config, view } = setup(target);
  expect(config.plugins).toContain(telemetryOverlayPlugin);
  expect(config.options.plugins.telemetryOverlays.targetBands).toEqual([{ axisId: 'y', min: 80, max: 90,
    fill: 'token---chart-target-safe', borderColor: 'token---chart-target-basking-line', borderDash: [5, 3],
    labelColor: 'token---chart-target-basking-line', label: 'Current keeper-set target', referenceLine: false }]);
  expect(config.options.scales.y.min).toBeLessThan(42.5); expect(config.options.scales.y.max).toBeGreaterThan(90);
  expect(config.options.scales.y.beginAtZero).toBe(false);
  expect(config.data.datasets).toHaveLength(1); expect(config.data.datasets[0].backgroundColor).toBe('token---chart-temperature');
  expect(config.data.datasets[0]).toMatchObject({ showLine: true, borderWidth: 2, tension: 0, spanGaps: false, fill: false }); expect(config.data.datasets[0].data[0].y).toBe(42.5);
  expect(JSON.stringify(target)).toBe(before); expect(view.items[0].source_value).toBe('00042.50');
  expect(document.getElementById('weight-target-summary').textContent).toBe('Current keeper-set target: 80–90 g');
  expect(document.getElementById('weight-accessible-values').querySelector('li').textContent).toBe('Current keeper-set target: 80–90 g');
});

it('converts readable bounds alongside measurements when the saved display unit changes, preserving source strings', () => {
  const target = { lower: '16.000000', upper: '32.00', unit: 'oz' };
  const { ctx, view, constructed } = setup(target, 'lb');
  expect(document.getElementById('weight-target-summary').textContent).toBe('Current keeper-set target: 1–2 lb');
  view.unit = 'kg'; renderWeightValues(document, view); renderWeightChart(ctx, view);
  expect(document.getElementById('weight-target-summary').textContent).toBe('Current keeper-set target: 0.454–0.907 kg');
  expect(constructed[1].config.options.plugins.telemetryOverlays.targetBands[0].min).toBe(0.45359237);
  expect(target).toEqual({ lower: '16.000000', upper: '32.00', unit: 'oz' });
});

it.each([['oz', '31.04–34.57'], ['lb', '1.94–2.161']])('rounds the keeper target text in %s while keeping exact graph bounds', (unit, expected) => {
  const target = { lower: '000880.00', upper: '980.000000', unit: 'g' };
  const { config } = setup(target, unit);
  const text = `Current keeper-set target: ${expected} ${unit}`;
  expect(document.getElementById('weight-target-summary').textContent).toBe(text);
  expect(document.getElementById('weight-accessible-values').querySelector('li').textContent).toBe(text);
  expect(config.options.plugins.telemetryOverlays.targetBands[0].min).not.toBe(Number(expected.split('–')[0]));
  expect(target).toEqual({ lower: '000880.00', upper: '980.000000', unit: 'g' });
});

it('equal exact bounds select a visible labeled reference line and padded scale', () => {
  const { config } = setup({ lower: '00042.50', upper: '42.500000', unit: 'g' });
  const band = config.options.plugins.telemetryOverlays.targetBands[0];
  expect(band.min).toBe(42.5); expect(band.max).toBe(42.5); expect(band.referenceLine).toBe(true);
  expect(config.options.scales.y.min).toBeLessThan(42.5); expect(config.options.scales.y.max).toBeGreaterThan(42.5);
  const context = Object.fromEntries(['save', 'restore', 'fillRect', 'setLineDash', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'fillText'].map(name => [name, vi.fn()]));
  telemetryOverlayPlugin.beforeDatasetsDraw({ ctx: context, chartArea: { left: 0, right: 280, top: 0, bottom: 240 }, scales: { y: { min: 40, max: 45, getPixelForValue: () => 120 } } }, {}, { targetBands: [band] });
  expect(context.fillRect).not.toHaveBeenCalled(); expect(context.stroke).toHaveBeenCalledOnce(); expect(context.lineWidth).toBe(2);
  expect(context.fillText).toHaveBeenCalledWith('Current keeper-set target', 6, 123);
});

it('absence of a target has no band, target line or target status, keeping the existing scale', () => {
  const { config } = setup(null);
  expect(config.options.plugins.telemetryOverlays.targetBands).toEqual([]);
  expect(config.options.scales.y.min).toBeUndefined(); expect(config.options.scales.y.max).toBeUndefined();
  expect(document.getElementById('weight-target-summary').hidden).toBe(true);
  expect(document.getElementById('weight-target-summary').textContent).toBe('');
  expect(document.getElementById('weight-accessible-values').textContent).not.toContain('target');
});

it('a target remains readable outside an unavailable or empty canvas', () => {
  const { ctx, view, constructed } = setup({ lower: '0.000001', upper: '0.000002', unit: 'g' }, 'kg');
  view.items = []; renderWeightValues(document, view); renderWeightChart(ctx, view);
  expect(constructed[1].config.data.datasets[0].data).toEqual([]);
  expect(constructed[1].config.options.plugins.telemetryOverlays.targetBands).toHaveLength(1);
  expect(document.getElementById('weight-chart-state').hidden).toBe(true);
  expect(document.getElementById('weight-accessible-values').textContent).toContain('No weights recorded yet.');
  ctx.deps.window.Chart = undefined; renderWeightChart(ctx, view);
  expect(document.getElementById('weight-chart-state').textContent).toBe('No weights recorded yet.');
  expect(document.getElementById('weight-target-summary').textContent).toBe('Current keeper-set target: <0.001–<0.001 kg');
  expect(document.getElementById('weight-accessible-values').textContent).toContain('<0.001–<0.001 kg');
  const band = constructed[1].config.options.plugins.telemetryOverlays.targetBands[0];
  expect(band.min).toBe(0.000000001); expect(band.max).toBe(0.000000002); expect(band.referenceLine).toBe(false);
  expect(constructed[1].config.options.scales.y.max).toBeGreaterThan(0);
});
