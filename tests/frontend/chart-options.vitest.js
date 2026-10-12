import { describe, expect, it, vi } from 'vitest';
import { BasicPlatform, Chart } from 'chart.js/auto';
import {
  trendFontOptions,
  trendTooltipOptions,
  trendAxisOptions,
  visibleDatasetValues,
  targetBandValues,
  paddedAxisBounds,
  applyAxisBounds,
  baseTrendChartOptions,
  sensorChartOptions,
  dualAxisSensorChartOptions,
  probeLineStyle
} from '../../public/app/domain/chart-options.js';

const colors = {
  text: 'rgba(255,255,255,0.72)',
  grid: 'rgba(255,255,255,0.06)',
  tooltipBg: 'rgba(20,30,20,0.9)',
  tooltipBorder: 'rgba(255,255,255,0.12)'
};

function chartCanvas(width = 320, height = 240) {
  const noop = () => {};
  const canvas = { width, height, style: {}, getAttribute: () => null, setAttribute: noop };
  const context = {
    canvas,
    save: noop,
    restore: noop,
    resetTransform: noop,
    clearRect: noop,
    translate: noop,
    rotate: noop,
    beginPath: noop,
    moveTo: noop,
    lineTo: noop,
    stroke: noop,
    fill: noop,
    rect: noop,
    clip: noop,
    setLineDash: noop,
    strokeRect: noop,
    fillRect: noop,
    arc: noop,
    closePath: noop,
    bezierCurveTo: noop,
    fillText: noop,
    strokeText: noop,
    setTransform: noop,
    measureText: value => ({
      width: String(value).length * 7,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: String(value).length * 7,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2
    })
  };
  canvas.getContext = () => context;
  return canvas;
}

function autoSkippedLabels(options) {
  const labels = Array.from({ length: 24 }, (_value, hour) => `${String(hour).padStart(2, '0')}:00`);
  const values = labels.map((_label, hour) => hour === 23 ? 23.06 : hour);
  const chart = new Chart(chartCanvas(), {
    platform: BasicPlatform,
    type: 'line',
    data: { labels, datasets: [{ data: values }] },
    options: { ...options, responsive: false, animation: false, plugins: { ...options.plugins, legend: { display: false } } }
  });
  const rendered = chart.scales.x.ticks.map(tick => tick.label);
  chart.destroy();
  return { labels, rendered };
}

describe('domain/chart-options', () => {
  it('keeps complete timestamp and timezone tooltip context across missing and repeated buckets', () => {
    const buckets = [
      { local_date: '2026-09-06', local_time: '01:30', utc_offset: '-04:00' },
      { local_date: '2026-09-06', local_hour: 2 },
      { local_date: '2026-09-06' },
      { full_label: 'Full label' }, { label: 'Bucket label' }, { date: '2026-09-01' }, {}
    ];
    const title = trendTooltipOptions(colors, {}, { buckets, timezone: 'Example/Zone' }).callbacks.title;
    expect(title([])).toBe('');
    expect(title(null)).toBe('');
    expect(title([{ dataIndex: 0 }])).toBe('2026-09-06 01:30 (-04:00) · Example/Zone');
    expect(title([{ dataIndex: 1 }])).toBe('2026-09-06 02:00 · Example/Zone');
    expect(title([{ dataIndex: 2 }])).toBe('2026-09-06 · Example/Zone');
    expect(title([{ dataIndex: 3 }])).toBe('Full label');
    expect(title([{ dataIndex: 4 }])).toBe('Bucket label');
    expect(title([{ dataIndex: 5 }])).toBe('2026-09-01');
    expect(title([{ dataIndex: 6, label: 'Fallback' }])).toBe('Fallback');
    expect(title([{ dataIndex: 99, label: 'Outside' }])).toBe('Outside');
    expect(title([{ dataIndex: 99 }])).toBe('');
    const noZone = trendTooltipOptions(colors, {}, { buckets }).callbacks.title;
    expect(noZone([{ dataIndex: 1 }])).toBe('2026-09-06 02:00');
    expect(noZone([{ dataIndex: 2 }])).toBe('2026-09-06');
    const custom = vi.fn(() => 'Custom');
    expect(trendTooltipOptions(colors, {}, { titleCallback: custom }).callbacks.title()).toBe('Custom');
  });
  it('clears obsolete bounds when no data is available and tolerates missing tick arrays', () => {
    const options = { scales: { y: { min: 10, max: 20 } } };
    applyAxisBounds(options, [], 'y', { allowNegative: true });
    expect(options.scales.y).toEqual({});
    const axis = sensorChartOptions(colors, 'Temperature').scales.x;
    expect(() => axis.afterBuildTicks({})).not.toThrow();
    expect(() => axis.afterBuildTicks({ ticks: [] })).not.toThrow();
    expect(visibleDatasetValues([{ data: null }])).toEqual([]);
    expect(paddedAxisBounds([5], { minLimit: 10, maxLimit: 2 })).toEqual({ min: 10, max: 2 });
  });
  it('returns the shared trend font options', () => {
    expect(trendFontOptions()).toEqual({ family: 'Outfit, Inter, sans-serif', size: 12 });
  });

  it('builds tooltip options from theme colors', () => {
    const fontOptions = trendFontOptions();
    const tooltip = trendTooltipOptions(colors, fontOptions);
    expect(tooltip.backgroundColor).toBe(colors.tooltipBg);
    expect(tooltip.borderColor).toBe(colors.tooltipBorder);
    expect(tooltip.titleFont).toEqual({ ...fontOptions, weight: 'bold' });
    expect(tooltip.displayColors).toBe(true);
  });

  it('builds an axis option object with an optional max and title', () => {
    const fontOptions = trendFontOptions();
    const withTitle = trendAxisOptions(colors, fontOptions, 'Percentage %', 100);
    expect(withTitle.title).toEqual({ display: true, text: 'Percentage %', color: colors.text, font: fontOptions });
    expect(withTitle.min).toBe(0);
    expect(withTitle.max).toBe(100);

    const withoutTitle = trendAxisOptions(colors, fontOptions, '', null);
    expect(withoutTitle.title.display).toBe(false);
    expect(withoutTitle.max).toBeNull();
  });

  it('extracts only finite values from datasets scoped to an axis', () => {
    const datasets = [
      { yAxisID: 'y', data: [1, 2, 'bad', null] },
      { yAxisID: 'y1', data: [50] },
      { data: [3] } // defaults to 'y'
    ];
    expect(visibleDatasetValues(datasets, 'y')).toEqual([1, 2, 3]);
    expect(visibleDatasetValues(datasets, 'y1')).toEqual([50]);
    expect(visibleDatasetValues(undefined, 'y')).toEqual([]);
  });

  it('extracts target band min/max values, honoring axisId and excludeFromAxis', () => {
    const bands = [
      { axisId: 'y', min: 20, max: 30 },
      { axisId: 'y1', min: 1, max: 2 },
      { axisId: 'y', min: 999, max: 999, excludeFromAxis: true },
      { axisId: 'y', segments: [{ min: 10, max: 15 }, { min: 12, max: 18 }] }
    ];
    expect(targetBandValues(bands, 'y')).toEqual([20, 30, 10, 15, 12, 18]);
    expect(targetBandValues(bands, 'y1')).toEqual([1, 2]);
    expect(targetBandValues(undefined)).toEqual([]);
  });

  it('excludes gaps and coercible placeholders while preserving numeric readings and strings', () => {
    const values = [70, , null, undefined, '', ' \t ', false, true, [], {}, 'bad', NaN, Infinity, -Infinity, 90, 0, '0', ' 80 ', Symbol('gap'), 1n];
    expect(visibleDatasetValues([{ data: values }])).toEqual([70, 90, 0, 0, 80]);
    expect(paddedAxisBounds(values)).toEqual(paddedAxisBounds([70, 90, 0, 0, 80]));
    expect(targetBandValues([
      { min: null, max: '90' },
      { segments: [{ min: '', max: 0 }, { min: false, max: undefined }] }
    ])).toEqual([90, 0]);
  });

  it('keeps existing padding and empty-axis behavior without counting gaps as zero', () => {
    expect(paddedAxisBounds([70, null, 90])).toEqual({ min: 65, max: 95 });
    expect(paddedAxisBounds([0, null, 90])).toEqual({ min: 0, max: 113 });
    expect(paddedAxisBounds([0, 200])).toEqual({ min: 0, max: 250 });
    expect(paddedAxisBounds([null, undefined, ''])).toEqual({ min: 0 });
    expect(paddedAxisBounds([null, undefined, ''], { allowNegative: true })).toEqual({});
    const options = { scales: { y: {} } };
    applyAxisBounds(options, [{ data: [70, null, 90] }], 'y', {}, [null, '', undefined]);
    expect(options.scales.y).toEqual({ min: 65, max: 95 });
  });

  it('pads axis bounds around the data without clipping it away (welfare: no distortion)', () => {
    // Empty/no-data: defaults to a 0 floor unless allowNegative is set.
    expect(paddedAxisBounds([])).toEqual({ min: 0 });
    expect(paddedAxisBounds([], { allowNegative: true })).toEqual({});

    const bounds = paddedAxisBounds([10, 20], { minPad: 2, padRatio: 0.25 });
    // spread=10, pad=max(2, 2.5)=2.5 -> min 7.5->7, max 22.5->23
    expect(bounds.min).toBeLessThanOrEqual(10);
    expect(bounds.max).toBeGreaterThanOrEqual(20);

    const clamped = paddedAxisBounds([5, 200], { minLimit: 0, maxLimit: 100 });
    expect(clamped.min).toBeGreaterThanOrEqual(0);
    expect(clamped.max).toBeLessThanOrEqual(100);

    const negative = paddedAxisBounds([-5, -1], { allowNegative: true, minPad: 1 });
    expect(negative.min).toBeLessThanOrEqual(-5);
  });

  it('applies axis bounds onto a plain chart options object, including target band values', () => {
    const options = { scales: { y: {} } };
    const datasets = [{ yAxisID: 'y', data: [10, 20] }];
    applyAxisBounds(options, datasets, 'y', { minPad: 1 }, [5, 25]);
    expect(options.scales.y.min).toBeLessThanOrEqual(5);
    expect(options.scales.y.max).toBeGreaterThanOrEqual(25);

    // Missing axis is a no-op, returns options unchanged.
    const noAxis = { scales: {} };
    expect(applyAxisBounds(noAxis, datasets, 'y1', {})).toBe(noAxis);
  });

  it('builds base trend chart options with an injectable onClick handler', () => {
    const onClick = vi.fn();
    const options = baseTrendChartOptions(colors, 'Daily Concerns Count', null, { onClick });
    expect(options.responsive).toBe(true);
    expect(options.scales.y.title.text).toBe('Daily Concerns Count');
    options.onClick();
    expect(onClick).toHaveBeenCalledTimes(1);

    // Defaults to a no-op when no onClick is provided.
    expect(() => baseTrendChartOptions(colors, 'x').onClick()).not.toThrow();
  });

  it('builds single-axis sensor chart options, including telemetry overlay data and lane padding', () => {
    const overlayOptions = { scheduleEvents: [{ lane: 0 }, { lane: 1 }, { lane: 1 }] };
    const options = sensorChartOptions(colors, 'Temperature °C', false, overlayOptions);
    expect(options.plugins.telemetryOverlays).toBe(overlayOptions);
    expect(options.scales.y.min).toBe(0);
    expect(options.layout.padding.bottom).toBeGreaterThan(0);

    const negativeAllowed = sensorChartOptions(colors, 'Delta', true);
    expect(negativeAllowed.scales.y.min).toBeUndefined();
  });

  it.each([
    ['single-axis', () => sensorChartOptions(colors, 'Temperature °C')],
    ['dual-axis', () => dualAxisSensorChartOptions(colors, 'Temperature °C', 'Humidity % RH')]
  ])('keeps the first and final 24-hour labels while auto-skipping intermediate ticks on %s sensor charts', (_name, buildOptions) => {
    const options = buildOptions();
    const { labels, rendered } = autoSkippedLabels(options);

    expect(options.scales.x.ticks.autoSkip).toBe(true);
    expect(rendered.length).toBeLessThan(labels.length);
    expect(rendered[0]).toBe('00:00');
    expect(rendered.at(-1)).toBe('23:00');
    expect(rendered).not.toContain('01:00');
  });

  it('builds dual-axis sensor chart options with a right-side secondary axis', () => {
    const options = dualAxisSensorChartOptions(colors, 'Left', 'Right', false, {});
    expect(options.scales.y1.position).toBe('right');
    expect(options.scales.y1.grid).toEqual({ drawOnChartArea: false });

    const negativeAllowed = dualAxisSensorChartOptions(colors, 'Left', 'Right', true);
    expect(negativeAllowed.scales.y.min).toBeUndefined();
    expect(negativeAllowed.scales.y1.min).toBeUndefined();
  });

  it('cycles dash patterns and point styles per probe index', () => {
    const first = probeLineStyle(0);
    const second = probeLineStyle(1);
    expect(first.pointStyle).toBe('circle');
    expect(second.pointStyle).toBe('triangle');
    expect(first.borderDash).toEqual([]);
    // Wraps around after exhausting the palette.
    expect(probeLineStyle(8)).toEqual(probeLineStyle(0));
  });
});
