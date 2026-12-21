/* v8 ignore start -- Sensor trend Chart.js builders extracted from sensor-charts.js; covered by smoke/visual and app integration tests. */
import * as environmentTargets from '../../domain/environment-targets.js';
import * as temperature from '../../domain/temperature.js';
import { localClock } from '../../domain/display-clock.js';
import { clockFormat } from '../../core/clock-preference.js';
import { trendTooltipTitle } from './view-model.js';
import { trendOverlayPrefs } from './chart-controls.js';
import * as targetBands from '../../domain/target-bands.js';
import * as sensorTrendInsights from '../sensor-trend-insights.js';
import { experimentalFeatureEnabled } from '../../core/experimental-access.js';
import * as trendComparison from '../trend-comparison.js';
import {
  buildScheduleOverlayEventsFromPayload,
  environmentEventSummaryRows
} from '../environmental-event-overlays.js';
import {
  applyAxisBounds,
  chartPalette,
  cssChartColor,
  dualAxisSensorChartOptions,
  probeLineStyle,
  sensorChartOptions,
  targetBandValues,
  trendFontOptions,
  trendTooltipOptions
} from './chart-style.js';

function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function doc(ctx) {
  return dep(ctx, 'document', typeof document !== 'undefined' ? document : null);
}

function temperatureUnit(ctx, token = null) {
  if (token?.unit) return token.unit;
  return dep(ctx, 'temperatureUnit', () => 'c')();
}

function temperatureUnitLabel(ctx, token = null) {
  const u = temperatureUnit(ctx, token);
  return u === 'f' ? '°F' : '°C';
}

function convertTempC(ctx, value, token = null) {
  return Number.isFinite(value) ? temperature.convertTempC(value, temperatureUnit(ctx, token)) : null;
}

function convertDeltaC(ctx, value, token = null) {
  return Number.isFinite(value) ? temperature.convertDeltaC(value, temperatureUnit(ctx, token)) : null;
}

function displayValue(value) {
  if (Math.abs(value) < sensorTrendInsights.TREND_TOLERANCE) return 0;
  return Number(Math.abs(value) < 0.01 ? value.toPrecision(2) : value.toFixed(2));
}

function formatTargetInputValue(ctx, value) {
  return dep(ctx, 'formatTargetInputValue', v => String(v ?? ''))(value);
}

function comparisonSeriesForBuckets(currentBuckets = [], comparison, label, getter, color, options = {}) {
  return trendComparison.comparisonSeriesForBuckets(currentBuckets, comparison, label, getter, color, options);
}

function hardwareCardsActiveForTrends(ctx) {
  return experimentalFeatureEnabled(ctx, 'hardware_cards');
}

function tempRangeForLabel(ctx, bucketOrLabel, targets, baseline = {}, range = ctx.state.activeTrendRange) {
  return targetBands.tempRangeForLabel(bucketOrLabel, targets, baseline, range, {
    hardwareCardsEnabled: hardwareCardsActiveForTrends(ctx)
  });
}

function humidityRangeForLabel(ctx, bucketOrLabel, targets, baseline = {}, range = ctx.state.activeTrendRange) {
  return targetBands.humidityRangeForLabel(bucketOrLabel, targets, baseline, range, {
    hardwareCardsEnabled: hardwareCardsActiveForTrends(ctx)
  });
}

function buildSensorTargetBands(ctx, buckets, labels, targets, baseline, overlayPrefs, tempUnit, token = null) {
  const targetFill = dep(ctx, 'readThemeColor')('--chart-target-safe', 'rgba(76, 175, 80, 0.12)');
  const baskingTargetFill = dep(ctx, 'readThemeColor')('--chart-target-basking', 'rgba(255, 193, 7, 0.07)');
  const baskingTargetLine = dep(ctx, 'readThemeColor')('--chart-target-basking-line', 'rgba(255, 213, 79, 0.62)');
  const tempTargetSegments = ctx.state.activeTrendRange === '1d'
    ? buckets.map((bucket, index) => {
      const range = tempRangeForLabel(ctx, bucket, targets, baseline);
      return range ? { index, key: bucket.key, label: labels[index], min: convertTempC(ctx, range.min, token), max: convertTempC(ctx, range.max, token) } : null;
    }).filter(Boolean)
    : [];
  const singleTempTarget = !tempTargetSegments.length ? tempRangeForLabel(ctx, '', targets, baseline, ctx.state.activeTrendRange) : null;
  const tempTargetBand = overlayPrefs.targets && tempTargetSegments.length
    ? [{ axisId: 'y', fill: targetFill, segments: tempTargetSegments }]
    : (overlayPrefs.targets && singleTempTarget ? [{ axisId: 'y', min: convertTempC(ctx, singleTempTarget.min, token), max: convertTempC(ctx, singleTempTarget.max, token), fill: targetFill }] : []);
  if (overlayPrefs.targets && targets.tempBasking) {
    tempTargetBand.push({
      axisId: 'y',
      min: convertTempC(ctx, targets.tempBasking.min, token),
      max: convertTempC(ctx, targets.tempBasking.max, token),
      fill: baskingTargetFill,
      borderColor: baskingTargetLine,
      borderDash: [5, 3],
      excludeFromAxis: true,
      label: `Basking target ${formatTargetInputValue(ctx, convertTempC(ctx, targets.tempBasking.min, token))}-${formatTargetInputValue(ctx, convertTempC(ctx, targets.tempBasking.max, token))} ${tempUnit}`,
      labelColor: baskingTargetLine
    });
  }
  const humidityTargetSegments = ctx.state.activeTrendRange === '1d'
    ? buckets.map((bucket, index) => {
      const range = humidityRangeForLabel(ctx, bucket, targets, baseline);
      return range ? { index, key: bucket.key, label: labels[index], min: range.min, max: range.max } : null;
    }).filter(Boolean)
    : [];
  const singleHumidityTarget = !humidityTargetSegments.length ? humidityRangeForLabel(ctx, '', targets, baseline) : null;
  const humidityTargetBand = overlayPrefs.targets && humidityTargetSegments.length
    ? [{ axisId: 'y', fill: targetFill, segments: humidityTargetSegments }]
    : (overlayPrefs.targets && singleHumidityTarget ? [{ axisId: 'y', min: singleHumidityTarget.min, max: singleHumidityTarget.max, fill: targetFill }] : []);
  return { tempTargetBand, humidityTargetBand };
}

function buildSensorTempChart(ctx, { runner, Chart, canvas, labels, buckets, probeSeries, sensorComparison, tempTargetBand, colors, tempUnit, tooltipOptions, plugins, token }) {
  const c = canvas || doc(ctx)?.getElementById('chart-sensor-temp');
  if (!c) return null;
  const probeTempDatasets = probeSeries.map((probe, index) => ({ label: `${probe.name} ${tempUnit}`, seriesKey: `temp:${probe.seriesId}`, data: buckets.map(bucket => convertTempC(ctx, bucket.probes?.[probe.seriesId]?.temp_c, token)), borderColor: colors.probeColors[index % colors.probeColors.length], backgroundColor: colors.temperatureFill, tension: 0.2, borderWidth: 1.5, spanGaps: false, ...probeLineStyle(index) }));
  const sensorTempDatasets = [{ label: `Enclosure mean ${tempUnit}`, seriesKey: 'temp:mean', data: buckets.map(bucket => convertTempC(ctx, bucket.temp_c, token)), borderColor: colors.temperature, backgroundColor: colors.temperatureFill, fill: true, tension: 0.2, borderWidth: 3, pointStyle: 'circle', spanGaps: false }, ...probeTempDatasets];
  sensorTempDatasets.push(
    ...comparisonSeriesForBuckets(buckets, sensorComparison, `Enclosure mean ${tempUnit}`, bucket => convertTempC(ctx, bucket.temp_c, token), colors.comparison, { parentSeriesKey: 'temp:mean' }),
    ...probeSeries.flatMap(probe => comparisonSeriesForBuckets(buckets, sensorComparison, `${probe.name} ${tempUnit}`, bucket => convertTempC(ctx, bucket.probes?.[probe.seriesId]?.temp_c, token), colors.comparison, { parentSeriesKey: `temp:${probe.seriesId}` }))
  );
  const tempOverlayOpts = { targetBands: tempTargetBand };
  const tempOptions = applyAxisBounds(sensorChartOptions(ctx, colors, `Temperature ${tempUnit}`, true, tempOverlayOpts), sensorTempDatasets, 'y', { allowNegative: true, minPad: temperatureUnit(ctx, token) === 'f' ? 5 : 2, padRatio: 0.35 }, targetBandValues(tempTargetBand, 'y'));
  tempOptions.plugins.tooltip = tooltipOptions;
  const config = { type: 'line', data: { labels, datasets: sensorTempDatasets }, options: tempOptions, plugins };
  if (runner) return runner.construct(c, config);
  const renderCtx = c.getContext?.('2d');
  return renderCtx ? new Chart(renderCtx, config) : null;
}

function buildSensorHumidityChart(ctx, { runner, Chart, canvas, labels, buckets, probeSeries, sensorComparison, humidityTargetBand, colors, tooltipOptions, plugins }) {
  const c = canvas || doc(ctx)?.getElementById('chart-sensor-humidity');
  if (!c) return null;
  const probeHumidityDatasets = probeSeries.map((probe, index) => ({ label: probe.name, seriesKey: `humidity:${probe.seriesId}`, data: buckets.map(bucket => bucket.probes?.[probe.seriesId]?.humidity_pct ?? null), borderColor: colors.probeColors[index % colors.probeColors.length], backgroundColor: colors.humidityFill, tension: 0.2, borderWidth: 1.5, spanGaps: false, ...probeLineStyle(index) }));
  const sensorHumidityDatasets = [{ label: 'Enclosure mean RH %', seriesKey: 'humidity:mean', data: buckets.map(bucket => bucket.humidity_pct), borderColor: colors.humidity, backgroundColor: colors.humidityFill, fill: true, tension: 0.2, borderWidth: 3, pointStyle: 'circle', spanGaps: false }, ...probeHumidityDatasets];
  sensorHumidityDatasets.push(
    ...comparisonSeriesForBuckets(buckets, sensorComparison, 'Enclosure mean RH %', bucket => bucket.humidity_pct, colors.comparison, { parentSeriesKey: 'humidity:mean' }),
    ...probeSeries.flatMap(probe => comparisonSeriesForBuckets(buckets, sensorComparison, `${probe.name} RH %`, bucket => bucket.probes?.[probe.seriesId]?.humidity_pct ?? null, colors.comparison, { parentSeriesKey: `humidity:${probe.seriesId}` }))
  );
  const humidityOverlayOpts = { targetBands: humidityTargetBand };
  const humidityOptions = applyAxisBounds(sensorChartOptions(ctx, colors, 'Humidity % RH', false, humidityOverlayOpts), sensorHumidityDatasets, 'y', { minLimit: 0, maxLimit: 100, minPad: 20, padRatio: 0.75 }, targetBandValues(humidityTargetBand, 'y'));
  humidityOptions.plugins.tooltip = tooltipOptions;
  const config = { type: 'line', data: { labels, datasets: sensorHumidityDatasets }, options: humidityOptions, plugins };
  if (runner) return runner.construct(c, config);
  const renderCtx = c.getContext?.('2d');
  return renderCtx ? new Chart(renderCtx, config) : null;
}

function buildSensorGradientChart(ctx, { runner, Chart, canvas, labels, buckets, sensorComparison, colors, tempUnit, tooltipOptions, plugins, token }) {
  const c = canvas || doc(ctx)?.getElementById('chart-sensor-gradient');
  if (!c) return null;
  const sensorGradientDatasets = [
    { label: `Temp gradient ${tempUnit}`, seriesKey: 'temp:gradient', data: buckets.map(bucket => convertDeltaC(ctx, bucket.temp_gradient_c, token)), borderColor: colors.gradient, backgroundColor: colors.gradientFill, fill: true, tension: 0.2, borderWidth: 2, yAxisID: 'y', spanGaps: false },
    { label: 'Humidity spread %RH', seriesKey: 'humidity:spread', data: buckets.map(bucket => bucket.humidity_spread_pct), borderColor: colors.humidity, backgroundColor: colors.humidityFill, tension: 0.2, borderWidth: 2, yAxisID: 'y1', spanGaps: false }
  ];
  sensorGradientDatasets.push(
    ...comparisonSeriesForBuckets(buckets, sensorComparison, `Temp gradient ${tempUnit}`, bucket => convertDeltaC(ctx, bucket.temp_gradient_c, token), colors.comparison, { yAxisID: 'y', parentSeriesKey: 'temp:gradient' }),
    ...comparisonSeriesForBuckets(buckets, sensorComparison, 'Humidity spread %RH', bucket => bucket.humidity_spread_pct, colors.comparison, { yAxisID: 'y1', parentSeriesKey: 'humidity:spread' })
  );
  const gradientOptions = dualAxisSensorChartOptions(ctx, colors, `Temperature Gradient ${tempUnit}`, 'Humidity Spread %RH');
  gradientOptions.plugins.tooltip = tooltipOptions;
  applyAxisBounds(gradientOptions, sensorGradientDatasets, 'y', { minPad: temperatureUnit(ctx, token) === 'f' ? 3 : 1, padRatio: 0.45 });
  applyAxisBounds(gradientOptions, sensorGradientDatasets, 'y1', { minLimit: 0, maxLimit: 100, minPad: 5, padRatio: 0.45 });
  const config = { type: 'line', data: { labels, datasets: sensorGradientDatasets }, options: gradientOptions, plugins };
  if (runner) return runner.construct(c, config);
  const renderCtx = c.getContext?.('2d');
  return renderCtx ? new Chart(renderCtx, config) : null;
}

function buildSensorDeltaChart(ctx, { runner, Chart, canvas, labels, buckets, sensorComparison, colors, tempUnit, tooltipOptions, plugins, token }) {
  const c = canvas || doc(ctx)?.getElementById('chart-sensor-delta');
  if (!c) return null;
  const sensorDeltaDatasets = [
    { label: `Temp delta vs room ${tempUnit}`, seriesKey: 'ambient:temp_delta', data: buckets.map(bucket => convertDeltaC(ctx, bucket.ambient_temp_delta_c, token)), borderColor: colors.ambientDelta, backgroundColor: colors.ambientDeltaFill, fill: true, tension: 0.2, borderWidth: 2, yAxisID: 'y', spanGaps: false },
    { label: 'Humidity delta vs room %RH', seriesKey: 'ambient:humidity_delta', data: buckets.map(bucket => bucket.ambient_humidity_delta_pct), borderColor: colors.humidity, backgroundColor: colors.humidityFill, tension: 0.2, borderWidth: 2, yAxisID: 'y1', spanGaps: false }
  ];
  if (sensorComparison?.metadata?.ambient_available !== false) sensorDeltaDatasets.push(
    ...comparisonSeriesForBuckets(buckets, sensorComparison, `Temp delta vs room ${tempUnit}`, bucket => convertDeltaC(ctx, bucket.ambient_temp_delta_c, token), colors.comparison, { yAxisID: 'y', parentSeriesKey: 'ambient:temp_delta' }),
    ...comparisonSeriesForBuckets(buckets, sensorComparison, 'Humidity delta vs room %RH', bucket => bucket.ambient_humidity_delta_pct, colors.comparison, { yAxisID: 'y1', parentSeriesKey: 'ambient:humidity_delta' })
  );
  const deltaOptions = dualAxisSensorChartOptions(ctx, colors, `Temperature Delta ${tempUnit}`, 'Humidity Delta %RH', true);
  deltaOptions.plugins.tooltip = tooltipOptions;
  applyAxisBounds(deltaOptions, sensorDeltaDatasets, 'y', { allowNegative: true, minPad: temperatureUnit(ctx, token) === 'f' ? 5 : 2, padRatio: 0.45 });
  applyAxisBounds(deltaOptions, sensorDeltaDatasets, 'y1', { allowNegative: true, minLimit: -100, maxLimit: 100, minPad: 10, padRatio: 0.45 });
  const config = { type: 'line', data: { labels, datasets: sensorDeltaDatasets }, options: deltaOptions, plugins };
  if (runner) return runner.construct(c, config);
  const renderCtx = c.getContext?.('2d');
  return renderCtx ? new Chart(renderCtx, config) : null;
}

function constructSensorDrafts(ctx, { runner, Chart, labels, buckets, probeSeries, sensorComparison, tempTargetBand, humidityTargetBand, colors, tempUnit, tooltipOptions, hasTemp, hasHumidity, hasGradient, hasDelta, makePlugins, token }) {
  const palette = colors || chartPalette(ctx);
  const drafts = {};
  if (hasTemp) {
    const canvas = doc(ctx)?.getElementById('chart-sensor-temp');
    drafts.sensorTemp = buildSensorTempChart(ctx, { runner, Chart, canvas, labels, buckets, probeSeries, sensorComparison, tempTargetBand, colors: palette, tempUnit, tooltipOptions, plugins: makePlugins('sensorTemp'), token });
  }
  if (hasHumidity) {
    const canvas = doc(ctx)?.getElementById('chart-sensor-humidity');
    drafts.sensorHumidity = buildSensorHumidityChart(ctx, { runner, Chart, canvas, labels, buckets, probeSeries, sensorComparison, humidityTargetBand, colors: palette, tooltipOptions, plugins: makePlugins('sensorHumidity') });
  }
  if (hasGradient) {
    const canvas = doc(ctx)?.getElementById('chart-sensor-gradient');
    drafts.sensorGradient = buildSensorGradientChart(ctx, { runner, Chart, canvas, labels, buckets, sensorComparison, colors: palette, tempUnit, tooltipOptions, plugins: makePlugins('sensorGradient'), token });
  }
  if (hasDelta) {
    const canvas = doc(ctx)?.getElementById('chart-sensor-delta');
    drafts.sensorDelta = buildSensorDeltaChart(ctx, { runner, Chart, canvas, labels, buckets, sensorComparison, colors: palette, tempUnit, tooltipOptions, plugins: makePlugins('sensorDelta'), token });
  }
  return drafts;
}

function targetSummary(ctx, buckets, targets, baseline) {
  const options = { activeTrendRange: ctx.state.activeTrendRange, hardwareCardsEnabled: hardwareCardsActiveForTrends(ctx) };
  const temps = buckets.filter(bucket => Number.isFinite(bucket.temp_c));
  const humidities = buckets.filter(bucket => Number.isFinite(bucket.humidity_pct));
  const describe = (name, count, summary) => summary.pct === null
    ? summary.note
    : `${summary.pct}% of ${count} ${name} bucket${count === 1 ? '' : 's'} in range`;
  if (!targets.tempDay && !targets.tempNight && !targets.humidityDay && !targets.humidityNight) {
    return targets.tempBasking ? 'No enclosure target set' : 'No target set';
  }
  return [
    describe('temperature', temps.length, sensorTrendInsights.tempTargetSummary(temps, targets, baseline, options)),
    describe('humidity', humidities.length, sensorTrendInsights.humidityTargetSummary(humidities, targets, baseline, options))
  ].join(' · ');
}

function trackSummary(ctx, eventPayload, timingRows, token) {
  if (eventPayload?.unavailable) return 'Environmental timing unavailable';
  if (!timingRows.length) return eventPayload?.warnings?.length ? 'Review timing in Settings.' : 'No scheduled events in this period.';
  if (ctx.state.activeTrendRange !== '1d') return 'Schedule summary below. Use 24h for event tracks.';
  const overlays = token?.overlayPrefs ?? trendOverlayPrefs(ctx);
  if (!overlays.schedules) return 'Event tracks off · see schedule below';
  const tracks = ['Temperature', 'Humidity'].filter(name =>
    doc(ctx)?.querySelector(`[data-chart-key="sensor${name === 'Temperature' ? 'Temp' : name}"] .chart-event-timeline`));
  return tracks.length ? `Event tracks below ${tracks.join(' and ')}` : 'No tracks to show · see schedule below';
}

function renderSensorInsights(ctx, data, targets, scheduleEvents, baseline = {}, options = {}) {
  const el = doc(ctx)?.getElementById('sensor-insights-grid');
  if (!el) return;
  const buckets = Array.isArray(data?.buckets) ? data.buckets : [];
  if (!buckets.length) {
    el.innerHTML = '';
    return;
  }
  const {
    eventPayload = ctx.state.currentEnvironmentEvents,
    token = null,
    baselineAvailable = true,
    probeSeries = []
  } = options;
  const metadata = data?.metadata || {};
  const tempUnitLabel = temperatureUnitLabel(ctx, token);
  const baskingText = targets.tempBasking
    ? ` · basking ${formatTargetInputValue(ctx, convertTempC(ctx, targets.tempBasking.min, token))}-${formatTargetInputValue(ctx, convertTempC(ctx, targets.tempBasking.max, token))} ${tempUnitLabel}`
    : '';
  const grads = buckets.map(b => convertDeltaC(ctx, b.temp_gradient_c, token)).filter(v => Number.isFinite(v));
  const spreads = buckets.map(b => b.humidity_spread_pct).filter(v => Number.isFinite(v));
  let gradientHealthBody;
  if (!grads.length && !spreads.length) {
    gradientHealthBody = probeSeries.length <= 1 ? 'Gradient unavailable — multiple probes required' : 'No gradient telemetry in range';
  } else if (grads.length && spreads.length) {
    gradientHealthBody = `Max temp gradient ${displayValue(Math.max(...grads))} ${tempUnitLabel} · max humidity spread ${displayValue(Math.max(...spreads))}% RH`;
  } else if (grads.length) {
    gradientHealthBody = `Max temp gradient ${displayValue(Math.max(...grads))} ${tempUnitLabel} · humidity spread unavailable`;
  } else {
    gradientHealthBody = `Temp gradient unavailable · max humidity spread ${displayValue(Math.max(...spreads))}% RH`;
  }
  let latestWithDelta = null;
  for (let i = buckets.length - 1; i >= 0; i--) {
    const b = buckets[i];
    if (Number.isFinite(b?.ambient_temp_delta_c) || Number.isFinite(b?.ambient_humidity_delta_pct)) {
      latestWithDelta = b;
      break;
    }
  }
  let latestRoomBody;
  if (metadata.ambient_available === false) {
    latestRoomBody = 'Room reference unavailable for this period.';
  } else if (!latestWithDelta) {
    latestRoomBody = 'Room reference delta unavailable — no paired room telemetry in range';
  } else {
    const tDelta = Number.isFinite(latestWithDelta.ambient_temp_delta_c)
      ? `Enclosure ${displayValue(convertDeltaC(ctx, latestWithDelta.ambient_temp_delta_c, token))} ${tempUnitLabel} vs room`
      : 'Temp delta unavailable';
    const hDelta = Number.isFinite(latestWithDelta.ambient_humidity_delta_pct)
      ? `${displayValue(latestWithDelta.ambient_humidity_delta_pct)}% RH`
      : 'humidity delta unavailable';
    latestRoomBody = `${tDelta} · ${hDelta}`;
  }
  const targetRangeBody = !baselineAvailable
    ? 'Target range unavailable — baseline authority could not be verified'
    : targetSummary(ctx, buckets, targets, baseline) + baskingText;
  const timingRows = environmentEventSummaryRows(eventPayload, { resolveColor: (name, fallback) => cssChartColor(ctx, name, fallback) });
  const timingWarnings = Array.isArray(eventPayload?.warnings) ? eventPayload.warnings : [];
  const escapeHtml = dep(ctx, 'escapeHtml', String);
  const escapeAttr = dep(ctx, 'escapeAttr', String);
  const timingSummaryHtml = eventPayload?.unavailable === true
    ? `<div class="sensor-insight-card sensor-timing-summary-card">
        <strong>Environmental timing unavailable</strong>
        <span>Schedules could not be loaded for this period.</span>
      </div>`
    : (timingRows.length
      ? `<div class="sensor-insight-card sensor-timing-summary-card">
          <strong>Scheduled events</strong>
          <ul class="sensor-timing-summary-list">
            ${timingRows.map(row => `<li><i style="--timing-color:${escapeAttr(row.color || 'rgba(255,255,255,0.35)')}"></i><b>${escapeHtml(row.time.split('-').map(t => localClock(t, clockFormat())).join('–'))}</b><span>${escapeHtml(row.label)}</span></li>`).join('')}
          </ul>
          ${timingWarnings.length ? `<span>${timingWarnings.length} timing row${timingWarnings.length === 1 ? '' : 's'} need review in Settings.</span>` : ''}
        </div>`
      : (timingWarnings.length
        ? `<div class="sensor-insight-card sensor-timing-summary-card">
            <strong>Environmental timing needs review</strong>
            <span>Timing rows are saved, but none can be plotted. Review Settings for ${timingWarnings.length} invalid row${timingWarnings.length === 1 ? '' : 's'}.</span>
          </div>`
        : ''));
  const cards = [
    { title: 'Coverage', body: `${metadata.usable_rows ?? 'Unknown'} usable rows · ${metadata.heater_rows_excluded ?? 'Unknown'} heater rows excluded · ${metadata.fault_values_dropped ?? 'Unknown'} fault values dropped` },
    { title: 'Target range', body: targetRangeBody },
    { title: 'Gradient and spread', body: gradientHealthBody },
    { title: 'Latest room context', body: latestRoomBody },
    { title: 'Environmental timing', body: trackSummary(ctx, eventPayload, timingRows, token) }
  ];
  el.innerHTML = cards.map(card => `
    <div class="sensor-insight-card">
      <strong>${escapeHtml(card.title)}</strong>
      <span>${escapeHtml(card.body)}</span>
    </div>
  `).join('') + timingSummaryHtml;
}

function intervalTitle(bucket, timezone) {
  // Calendar boundaries can have different UTC offsets within one interval.
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const boundary = instant => {
    const parts = Object.fromEntries(format.formatToParts(new Date(instant)).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day} ${localClock(`${parts.hour}:${parts.minute}`, clockFormat())}`;
  };
  return `${boundary(bucket.starts_at)}\nto ${boundary(bucket.ends_at)} (exclusive)\n${timezone}`;
}

function prepareSensorChartConfig(ctx, { token, buckets, sensorComparison, baseline, baselineAvailable, overlayPrefs, tempUnit, window }) {
  const targets = baselineAvailable ? environmentTargets.normalizeEnvironmentTargets(baseline) : environmentTargets.normalizeEnvironmentTargets({});
  const scheduleEvents = overlayPrefs.schedules ? buildScheduleOverlayEventsFromPayload(ctx.state.currentEnvironmentEvents, {
    activeTrendRange: ctx.state.activeTrendRange,
    resolveColor: (name, fallback) => cssChartColor(ctx, name, fallback),
    window
  }) : [];
  const { tempTargetBand, humidityTargetBand } = baselineAvailable
    ? buildSensorTargetBands(ctx, buckets, sensorTrendInsights.sensorTrendLabels(buckets), targets, baseline, overlayPrefs, tempUnit, token)
    : { tempTargetBand: [], humidityTargetBand: [] };
  const fontOptions = trendFontOptions();
  const timezone = window?.timezone || '';
  const colors = chartPalette(ctx);
  const tooltipOptions = trendTooltipOptions(colors, fontOptions, {
    titleCallback: items => {
      const index = items[0]?.dataIndex;
      const bucket = buckets[index];
      if (!['90d', '1y'].includes(window?.range) || !timezone || !bucket?.starts_at || !bucket.ends_at) {
        return trendTooltipTitle(bucket, timezone);
      }
      const title = intervalTitle(bucket, timezone);
      const prior = items.some(item => item.dataset?.comparison) && trendComparison.comparisonBucketForCurrentBucket(sensorComparison, bucket);
      return prior?.starts_at && prior.ends_at ? `${title}\nComparison: ${intervalTitle(prior, timezone)}` : title;
    }
  });
  return { targets, scheduleEvents, tempTargetBand, humidityTargetBand, tooltipOptions, colors };
}

export {
  temperatureUnitLabel,
  convertTempC,
  convertDeltaC,
  displayValue,
  constructSensorDrafts,
  renderSensorInsights,
  prepareSensorChartConfig
};
