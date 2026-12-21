/* v8 ignore start -- Chart option adapters extracted from public/app.js; covered by smoke/visual and app integration tests. */
import * as chartOptions from '../../domain/chart-options.js';
import { hideActiveChartTooltips } from './chart-controls.js';

function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function cssChartColor(ctx, name, fallback) {
  return dep(ctx, 'readThemeColor', (_name, fb) => fb)(name, fallback);
}

function chartPalette(ctx) {
  const hexToRgba = dep(ctx, 'hexToRgba', (color) => color);
  const themeAccent = cssChartColor(ctx, '--accent-cyan', '#00f3ff');
  return {
    text: cssChartColor(ctx, '--chart-axis-text', 'rgba(255,255,255,0.72)'),
    grid: cssChartColor(ctx, '--chart-grid', 'rgba(255,255,255,0.06)'),
    tooltipBg: cssChartColor(ctx, '--chart-tooltip-bg', 'rgba(20,30,20,0.9)'),
    tooltipBorder: cssChartColor(ctx, '--chart-tooltip-border', 'rgba(255,255,255,0.12)'),
    plantHealthy: cssChartColor(ctx, '--chart-plant-healthy', '#4caf50'),
    plantHealthyFill: cssChartColor(ctx, '--chart-plant-healthy-fill', 'rgba(76,175,80,0.12)'),
    plantWarning: cssChartColor(ctx, '--chart-plant-warning', '#ffc107'),
    plantWarningFill: cssChartColor(ctx, '--chart-plant-warning-fill', 'rgba(255,193,7,0.08)'),
    plantNecrosis: cssChartColor(ctx, '--chart-plant-necrosis', '#ff7043'),
    plantNecrosisFill: cssChartColor(ctx, '--chart-plant-necrosis-fill', 'rgba(255,112,67,0.08)'),
    fog: cssChartColor(ctx, '--chart-fog', themeAccent),
    fogFill: cssChartColor(ctx, '--chart-fog-fill', hexToRgba(themeAccent, 0.1)),
    condensation: cssChartColor(ctx, '--chart-condensation', '#7986cb'),
    condensationFill: cssChartColor(ctx, '--chart-condensation-fill', 'rgba(121,134,203,0.12)'),
    soil: cssChartColor(ctx, '--chart-soil', '#a1887f'),
    soilFill: cssChartColor(ctx, '--chart-soil-fill', 'rgba(161,136,127,0.24)'),
    foliageWetness: cssChartColor(ctx, '--chart-foliage-wetness', '#9ccc65'),
    foliageWetnessFill: cssChartColor(ctx, '--chart-foliage-wetness-fill', 'rgba(156,204,101,0.22)'),
    activity: cssChartColor(ctx, '--chart-resident-activity', themeAccent),
    activityFill: hexToRgba(themeAccent, 0.25),
    cleanup: cssChartColor(ctx, '--chart-cleanup-crew', '#8bc34a'),
    cleanupFill: cssChartColor(ctx, '--chart-cleanup-crew-fill', 'rgba(139,195,74,0.16)'),
    feeders: cssChartColor(ctx, '--chart-feeders', '#fdd835'),
    feedersFill: cssChartColor(ctx, '--chart-feeders-fill', 'rgba(253,216,53,0.16)'),
    concern: cssChartColor(ctx, '--chart-concern', '#ff7043'),
    concernFill: cssChartColor(ctx, '--chart-concern-fill', 'rgba(255,112,67,0.32)'),
    manualWelfare: cssChartColor(ctx, '--chart-manual-welfare', '#ffb300'),
    manualWelfareFill: cssChartColor(ctx, '--chart-manual-welfare-fill', 'rgba(255,179,0,0.24)'),
    confirmed: cssChartColor(ctx, '--chart-confirmed', '#64b5f6'),
    falsePositive: cssChartColor(ctx, '--chart-false-positive', '#90a4ae'),
    falsePositiveFill: cssChartColor(ctx, '--chart-false-positive-fill', 'rgba(144,164,174,0.18)'),
    temperature: cssChartColor(ctx, '--chart-temperature', '#ffb74d'),
    temperatureFill: cssChartColor(ctx, '--chart-temperature-fill', 'rgba(255,183,77,0.14)'),
    humidity: cssChartColor(ctx, '--chart-humidity', '#4fc3f7'),
    humidityFill: cssChartColor(ctx, '--chart-humidity-fill', 'rgba(79,195,247,0.14)'),
    gradient: cssChartColor(ctx, '--chart-gradient', '#ba68c8'),
    gradientFill: cssChartColor(ctx, '--chart-gradient-fill', 'rgba(186,104,200,0.14)'),
    ambientDelta: cssChartColor(ctx, '--chart-ambient-delta', '#aed581'),
    ambientDeltaFill: cssChartColor(ctx, '--chart-ambient-delta-fill', 'rgba(174,213,129,0.14)'),
    probeColors: [1, 2, 3, 4, 5, 6, 7, 8].map(i => cssChartColor(ctx, `--chart-probe-${i}`, '#ef5350')),
    // Shared color for every comparison-overlay dataset (observation, sensor, and resident
    // activity charts) so a previous-period line is never mistaken for current data by color.
    comparison: cssChartColor(ctx, '--chart-comparison', '#a3b8a3')
  };
}

function trendFontOptions() {
  return chartOptions.trendFontOptions();
}

function trendTooltipOptions(colors, fontOptions, opts = {}) {
  return chartOptions.trendTooltipOptions(colors, fontOptions, opts);
}

function targetBandValues(targetBands, axisId = 'y') {
  return chartOptions.targetBandValues(targetBands, axisId);
}

function applyAxisBounds(options, datasets, axisId, boundsOptions, extraValues = []) {
  return chartOptions.applyAxisBounds(options, datasets, axisId, boundsOptions, extraValues);
}

function bindChartTap(ctx, chart, signal) {
  // Touchstart can show a tooltip before the synthetic click. Remember what
  // was visible before that gesture, and let the first tap finish rendering.
  let previous;
  let touch;
  chart.canvas.addEventListener('pointerdown', event => {
    touch = event.pointerType === 'touch';
    previous = touch && chart.tooltip?.opacity
      ? chart.tooltip.dataPoints?.[0] : null;
  }, { signal });
  chart.options.onClick = (_event, points) => {
    const samePoint = previous && points.some(point =>
      point.index === previous.dataIndex && point.datasetIndex === previous.datasetIndex);
    if (touch && !samePoint) return;
    // The tooltip plugin handles the click after the chart callback.
    queueMicrotask(() => {
      if (!signal.aborted && chart.canvas) hideActiveChartTooltips(ctx);
    });
  };
}

function sensorChartOptions(ctx, colors, yTitle, allowNegative = false, overlayOptions = {}) {
  return chartOptions.sensorChartOptions(colors, yTitle, allowNegative, overlayOptions, { onClick: () => hideActiveChartTooltips(ctx) });
}

function dualAxisSensorChartOptions(ctx, colors, leftTitle, rightTitle, allowNegative = false, overlayOptions = {}) {
  return chartOptions.dualAxisSensorChartOptions(colors, leftTitle, rightTitle, allowNegative, overlayOptions, { onClick: () => hideActiveChartTooltips(ctx) });
}

function probeLineStyle(index) {
  return chartOptions.probeLineStyle(index);
}

export {
  bindChartTap,
  cssChartColor,
  chartPalette,
  trendFontOptions,
  trendTooltipOptions,
  targetBandValues,
  applyAxisBounds,
  sensorChartOptions,
  dualAxisSensorChartOptions,
  probeLineStyle
};
