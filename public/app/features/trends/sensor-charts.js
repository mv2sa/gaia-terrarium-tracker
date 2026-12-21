/* v8 ignore start -- Sensor trend Chart.js rendering extracted from public/app.js; covered by smoke/visual and app integration tests. */
import * as sensorTrendInsights from '../sensor-trend-insights.js';
import * as trendComparison from '../trend-comparison.js';
import { classifyResidentContext } from '../../domain/resident-context.js';
import {
  SENSOR_TREND_CHART_KEYS,
  sensorMetaText
} from './view-model.js';
import { attachSeriesControls, destroyTrendCharts, trendOverlayPrefs } from './chart-controls.js';
import { timelineLayoutPlugin, setupTrendLifecycle } from './chart-lifecycle.js';
import { renderEventTimelineForChart } from './event-timeline.js';
import { telemetryOverlayPlugin } from './telemetry-overlays.js';
import { bindChartTap } from './chart-style.js';
import {
  getChartCard,
  isTokenCurrent,
  setCardStateLayer,
  setDomainError,
  showRecovery,
  setCardEmpty,
  setCardUnavailable,
  setCardNotes,
  revealDomainPopulated,
  registerTrendDraftBatch,
  releaseTrendDraftBatch
} from './chart-state.js';
import { createSafeChartRunner, createChartReadinessPlugin } from './chart-construction.js';
import {
  temperatureUnitLabel,
  convertTempC,
  convertDeltaC,
  displayValue,
  constructSensorDrafts,
  renderSensorInsights,
  prepareSensorChartConfig
} from './sensor-chart-builders.js';

function dep(ctx, name, fallback = undefined) {
  return ctx?.deps?.[name] ?? fallback;
}

function doc(ctx) {
  return dep(ctx, 'document', typeof document !== 'undefined' ? document : null);
}

function chartCtor(ctx) {
  return dep(ctx, 'Chart', globalThis.Chart);
}

function sensorSeriesDescriptors(data = {}) {
  return (Array.isArray(data?.probe_series) ? data.probe_series : [])
    .filter(item => item && typeof item.series_id === 'string' && item.series_id && typeof item.name === 'string')
    .map(item => ({ seriesId: item.series_id, name: item.name }));
}

function unwrapBaseline(baseline, fallback = {}) {
  const classified = classifyResidentContext(baseline);
  return classified ? classified.data : (baseline || fallback);
}

function isSensorTempPlottable(buckets) {
  return Array.isArray(buckets) && buckets.some(b =>
    Number.isFinite(b?.temp_c) || (b?.probes && Object.values(b.probes).some(p => Number.isFinite(p?.temp_c)))
  );
}

function isSensorHumidityPlottable(buckets) {
  return Array.isArray(buckets) && buckets.some(b =>
    Number.isFinite(b?.humidity_pct) || (b?.probes && Object.values(b.probes).some(p => Number.isFinite(p?.humidity_pct)))
  );
}

function isSensorGradientPlottable(buckets, probeSeries = []) {
  if (!Array.isArray(buckets)) return false;
  const hasFiniteGrad = buckets.some(b => Number.isFinite(b?.temp_gradient_c));
  const hasFiniteSpread = buckets.some(b => Number.isFinite(b?.humidity_spread_pct));
  if (!hasFiniteGrad && !hasFiniteSpread) return false;
  return !(probeSeries.length <= 1 && !hasFiniteGrad && !hasFiniteSpread);
}

function isSensorDeltaPlottable(buckets, metadata = {}) {
  if (metadata.ambient_available === false || !Array.isArray(buckets)) return false;
  return buckets.some(b => Number.isFinite(b?.ambient_temp_delta_c) || Number.isFinite(b?.ambient_humidity_delta_pct));
}

function sensorTempSummaryText(ctx, buckets = [], metadata = {}, token = null) {
  if (!Array.isArray(buckets) || !buckets.length || !isSensorTempPlottable(buckets)) {
    return 'No temperature telemetry in this range.';
  }
  const unit = temperatureUnitLabel(ctx, token);
  const enclosureTemps = buckets.map(b => b?.temp_c).filter(Number.isFinite);
  const display = c => displayValue(convertTempC(ctx, c, token));
  const sourceRowsText = metadata.usable_rows != null ? ` (${metadata.usable_rows} source row${metadata.usable_rows === 1 ? '' : 's'})` : '';

  if (enclosureTemps.length) {
    const mean = display(enclosureTemps.reduce((s, v) => s + v, 0) / enclosureTemps.length);
    const min = display(Math.min(...enclosureTemps));
    const max = display(Math.max(...enclosureTemps));
    return `Temperature summary: mean ${mean} ${unit} (min ${min}, max ${max}) across ${enclosureTemps.length} aggregate bucket${enclosureTemps.length === 1 ? '' : 's'}${sourceRowsText}.`;
  }

  const probeValues = buckets.flatMap(b => Object.values(b?.probes || {}).map(p => p?.temp_c).filter(Number.isFinite));
  const activeProbes = new Set(buckets.flatMap(b => Object.keys(b?.probes || {}).filter(k => Number.isFinite(b.probes[k]?.temp_c))));
  if (!probeValues.length) return 'No temperature telemetry in this range.';

  const mean = display(probeValues.reduce((s, v) => s + v, 0) / probeValues.length);
  const min = display(Math.min(...probeValues));
  const max = display(Math.max(...probeValues));
  return `Temperature summary: probe mean ${mean} ${unit} (min ${min}, max ${max}) across ${probeValues.length} probe reading${probeValues.length === 1 ? '' : 's'} (${activeProbes.size} probe series)${sourceRowsText}.`;
}

function sensorHumiditySummaryText(buckets = [], metadata = {}) {
  if (!Array.isArray(buckets) || !buckets.length || !isSensorHumidityPlottable(buckets)) {
    return 'No humidity telemetry in this range.';
  }
  const enclosureHums = buckets.map(b => b?.humidity_pct).filter(v => Number.isFinite(v));
  const sourceRowsText = metadata.usable_rows != null ? ` (${metadata.usable_rows} source row${metadata.usable_rows === 1 ? '' : 's'})` : '';

  if (enclosureHums.length) {
    const mean = displayValue(enclosureHums.reduce((s, v) => s + v, 0) / enclosureHums.length);
    const min = displayValue(Math.min(...enclosureHums));
    const max = displayValue(Math.max(...enclosureHums));
    return `Humidity summary: mean ${mean}% RH (min ${min}, max ${max}) across ${enclosureHums.length} aggregate bucket${enclosureHums.length === 1 ? '' : 's'}${sourceRowsText}.`;
  }

  const probeValues = buckets.flatMap(b => Object.values(b?.probes || {}).map(p => p?.humidity_pct).filter(v => Number.isFinite(v)));
  const activeProbes = new Set(buckets.flatMap(b => Object.keys(b?.probes || {}).filter(k => Number.isFinite(b.probes[k]?.humidity_pct))));
  if (!probeValues.length) return 'No humidity telemetry in this range.';

  const mean = displayValue(probeValues.reduce((s, v) => s + v, 0) / probeValues.length);
  const min = displayValue(Math.min(...probeValues));
  const max = displayValue(Math.max(...probeValues));
  return `Humidity summary: probe mean ${mean}% RH (min ${min}, max ${max}) across ${probeValues.length} probe reading${probeValues.length === 1 ? '' : 's'} (${activeProbes.size} probe series)${sourceRowsText}.`;
}

function sensorGradientSummaryText(ctx, buckets = [], token = null, probeSeries = []) {
  if (!buckets.length) return 'No gradient telemetry in this range.';
  const unit = temperatureUnitLabel(ctx, token);
  const grads = buckets.map(b => convertDeltaC(ctx, b.temp_gradient_c, token)).filter(v => Number.isFinite(v));
  const spreads = buckets.map(b => b.humidity_spread_pct).filter(v => Number.isFinite(v));
  if (!grads.length && !spreads.length) {
    return probeSeries.length <= 1
      ? 'Gradient summary: unavailable — multiple probes required to calculate thermal gradient and humidity spread.'
      : 'No gradient telemetry in this range.';
  }
  const maxGrad = grads.length ? displayValue(Math.max(...grads)) : null;
  const maxSpread = spreads.length ? displayValue(Math.max(...spreads)) : null;
  if (maxGrad !== null && maxSpread !== null) {
    return `Gradient summary: max temperature gradient ${maxGrad} ${unit}, max humidity spread ${maxSpread}% RH.`;
  }
  if (maxGrad !== null) {
    return `Gradient summary: max temperature gradient ${maxGrad} ${unit} (humidity spread unavailable).`;
  }
  return `Gradient summary: max humidity spread ${maxSpread}% RH (temperature gradient unavailable).`;
}

function sensorDeltaSummaryText(ctx, buckets = [], metadata = {}, token = null) {
  if (metadata.ambient_available === false) return 'Room reference delta unavailable for this period.';
  if (!Array.isArray(buckets) || !buckets.length) return 'No room reference delta telemetry in this range.';

  let latestWithDelta = null;
  for (let i = buckets.length - 1; i >= 0; i--) {
    const b = buckets[i];
    if (Number.isFinite(b?.ambient_temp_delta_c) || Number.isFinite(b?.ambient_humidity_delta_pct)) {
      latestWithDelta = b;
      break;
    }
  }
  if (!latestWithDelta) {
    return 'Room reference delta unavailable: no paired room reference telemetry in this range.';
  }

  const unit = temperatureUnitLabel(ctx, token);
  const hasTemp = Number.isFinite(latestWithDelta.ambient_temp_delta_c);
  const hasHum = Number.isFinite(latestWithDelta.ambient_humidity_delta_pct);
  const tempPart = hasTemp
    ? `enclosure ${displayValue(convertDeltaC(ctx, latestWithDelta.ambient_temp_delta_c, token))} ${unit} vs room`
    : 'temperature delta unavailable';
  const humPart = hasHum
    ? `${displayValue(latestWithDelta.ambient_humidity_delta_pct)}% RH vs room`
    : 'humidity delta unavailable';

  return `Latest available room comparison: ${tempPart}, ${humPart}.`;
}
function populateSensorSummaries(ctx, buckets = [], metadata = {}, chartMap = {}, token = null, probeSeries = []) {
  const docObj = doc(ctx);
  const summaries = {
    sensorTemp: sensorTempSummaryText(ctx, buckets, metadata, token),
    sensorHumidity: sensorHumiditySummaryText(buckets, metadata),
    sensorGradient: sensorGradientSummaryText(ctx, buckets, token, probeSeries),
    sensorDelta: sensorDeltaSummaryText(ctx, buckets, metadata, token)
  };

  for (const [key, text] of Object.entries(summaries)) {
    const chart = chartMap[key] || ctx.state?.trendCharts?.[key];
    const card = chart?.canvas?.closest?.('.trend-chart-card') || getChartCard(docObj, key);
    if (!card) continue;
    const summaryEl = card.querySelector('[data-chart-slot="summary"]');
    if (summaryEl) {
      summaryEl.textContent = text;
      const canvas = chart?.canvas || card.querySelector('canvas');
      if (canvas) {
        canvas.setAttribute('aria-describedby', summaryEl.id || `chart-summary-${key}`);
      }
    }
  }
}

function buildSensorComparison(comparison, data, ctx) {
  const activeComparison = ctx?.state?.activeTrendComparison || 'none';
  if (activeComparison === 'none') return null;
  const rawComp = data?.comparison || comparison?.data || comparison;
  if (!rawComp || typeof rawComp !== 'object') return null;
  const normalized = (rawComp.startDate && rawComp.currentStartDate)
    ? rawComp
    : trendComparison.normalizeComparisonEnvelope(rawComp, data?.window || ctx?.state?.currentTrendWindow);
  if (!normalized || normalized.key !== activeComparison) return null;
  return normalized;
}

function sourceMetadata(metadata) {
  if (!metadata) return {};
  return ['pi_sensor_history', 'server_sensor_authority'].includes(metadata.source_policy)
    ? { ...metadata, cache_partial: false } : metadata;
}

function sourceSummary(data, metadata, range) {
  if (metadata.available === false) return 'Unavailable';
  const text = sensorMetaText(data, metadata, range);
  return metadata.source_policy === 'pi_sensor_history' ? `${text} · live sensor history` : text;
}

function cacheCoverage(metadata) {
  const source = metadata.source_policy === 'demo_session_cache' ? 'Demo history'
    : metadata.source_policy === 'restored_sensor_cache' ? 'restored cache' : 'local cache';
  return `${source} covers ${metadata.cache_days ?? '?'} of ${metadata.cache_expected_days ?? '?'} days in this range`;
}

function roomCoverage(metadata, prefix = '') {
  if (!metadata?.ambient_available || !metadata.ambient_cache_partial) return '';
  return `${prefix}Room Reference uses restored history for ${metadata.ambient_cache_days} of ${metadata.ambient_cache_expected_days} days. Room differences are partial.`;
}

function comparisonNote(ctx, charts, data) {
  if (!ctx.state.activeTrendComparison || ctx.state.activeTrendComparison === 'none') return '';
  if (!Object.values(charts).some(chart => chart?.data.datasets.some(dataset => dataset.comparison))) {
    return 'Comparison unavailable for this period.';
  }
  const prior = sourceMetadata(data.comparison?.metadata);
  const notes = [];
  if (prior.cache_partial) notes.push(`Comparison partial: ${cacheCoverage(prior)}.`);
  else if (prior.source_policy === 'restored_sensor_cache') notes.push('Comparison uses restored history.');
  if (charts.sensorDelta?.data.datasets.some(dataset => dataset.comparison)) {
    if (prior.ambient_cache_partial) notes.push(roomCoverage(prior, 'Comparison '));
    else if (restoredRoomReference(prior)) notes.push('Comparison Room Reference uses restored history.');
  } else if (charts.sensorDelta && prior.ambient_available === false) {
    notes.push('Comparison Room Reference unavailable.');
  }
  return notes.join(' ');
}

function restoredRoomReference(metadata) {
  return metadata.source_policy === 'pi_sensor_history' && metadata.ambient_available === true && metadata.ambient_source === 'restored_sensor_cache';
}

function renderSensorStateNotes(ctx, state, metadata, comparison) {
  if (!state) return;
  const notes = [];
  if (metadata.source_policy === 'restored_sensor_cache' || metadata.source_policy === 'local_sensor_cache') {
    notes.push(metadata.live_pi_unavailable ? 'Showing restored sensor history from local cache; live sensor telemetry is unavailable.' : 'Showing sensor history from local cache.');
  }
  if (metadata.cache_partial) notes.push(`Instrumentation gap: ${cacheCoverage(metadata)}. Averages are partial.`);
  if (metadata.ambient_available === false) notes.push('Room Reference delta unavailable for this period.');
  else if (metadata.ambient_cache_partial) notes.push(`Instrumentation gap: ${roomCoverage(metadata)}`);
  else if (restoredRoomReference(metadata)) notes.push('Room Reference uses restored history.');
  if (comparison) notes.push(comparison);
  const envEvents = ctx?.state?.currentEnvironmentEvents;
  if (envEvents?.unavailable === true || envEvents?.error) {
    notes.push('Environmental timing unavailable for this period.');
  }
  state.innerHTML = notes.map(note => `<div class="chart-state-card sensor-trends-note">${dep(ctx, 'escapeHtml', String)(note)}</div>`).join('');
}

function publishSensorMeta(ctx, metaText, windowBoundaryText) {
  const meta = doc(ctx)?.getElementById('sensor-trends-meta');
  if (meta) meta.textContent = metaText;
  ['chart-sensor-temp', 'chart-sensor-humidity', 'chart-sensor-gradient', 'chart-sensor-delta'].forEach(canvasId => {
    const canvas = doc(ctx)?.getElementById(canvasId);
    if (canvas) {
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `${canvasId.replace('chart-sensor-', 'Sensor ')} · ${metaText}${windowBoundaryText}`);
    }
  });
}

function classifySensorCards(buckets, metadata, probeSeries) {
  const hasTemp = isSensorTempPlottable(buckets);
  const hasHumidity = isSensorHumidityPlottable(buckets);
  const hasGradient = isSensorGradientPlottable(buckets, probeSeries);
  const hasDelta = isSensorDeltaPlottable(buckets, metadata);

  const plottableKeys = [];
  const emptyKeys = [];
  const unavailableKeys = [];

  if (hasTemp) plottableKeys.push('sensorTemp');
  else emptyKeys.push('sensorTemp');

  if (hasHumidity) plottableKeys.push('sensorHumidity');
  else emptyKeys.push('sensorHumidity');

  if (hasGradient) {
    plottableKeys.push('sensorGradient');
  } else if (probeSeries.length <= 1) {
    unavailableKeys.push('sensorGradient');
  } else {
    emptyKeys.push('sensorGradient');
  }

  if (hasDelta) {
    plottableKeys.push('sensorDelta');
  } else {
    unavailableKeys.push('sensorDelta');
  }

  return { hasTemp, hasHumidity, hasGradient, hasDelta, plottableKeys, emptyKeys, unavailableKeys };
}

function collectSensorCardNotes({ envDegraded, baselineAvailable, metadata, priorRoom, hasTemp, hasHumidity, hasGradient, hasDelta }) {
  const tempNotes = [];
  const humNotes = [];
  const gradNotes = [];
  const deltaNotes = [];

  if (envDegraded) {
    const envNote = { title: 'Environmental timing unavailable', detail: 'Schedules could not be verified for this period.' };
    tempNotes.push(envNote);
    humNotes.push(envNote);
  }

  if (!baselineAvailable) {
    const targetNote = { title: 'Target authority unavailable', detail: 'Baseline targets could not be verified.' };
    tempNotes.push(targetNote);
    humNotes.push(targetNote);
  }

  if (metadata.cache_partial) {
    const cacheNote = { title: 'Partial cache', detail: `${cacheCoverage(metadata)}; aggregates are partial.` };
    tempNotes.push(cacheNote);
    humNotes.push(cacheNote);
    gradNotes.push(cacheNote);
    deltaNotes.push(cacheNote);
  }

  for (const detail of [roomCoverage(metadata), roomCoverage(priorRoom, 'Comparison ')]) {
    if (detail) deltaNotes.push({ title: 'Instrumentation gap', detail });
  }
  const partialKeys = [];
  if (hasTemp && tempNotes.length) partialKeys.push('sensorTemp');
  if (hasHumidity && humNotes.length) partialKeys.push('sensorHumidity');
  if (hasGradient && gradNotes.length) partialKeys.push('sensorGradient');
  if (hasDelta && deltaNotes.length) partialKeys.push('sensorDelta');

  return { tempNotes, humNotes, gradNotes, deltaNotes, partialKeys };
}

function publishSensorDrafts(ctx, {
  publishMeta,
  state,
  metadata,
  buckets,
  data,
  targets,
  scheduleEvents,
  baseline,
  token,
  baselineAvailable,
  probeSeries,
  draftCharts,
  tempNotes,
  humNotes,
  gradNotes,
  deltaNotes,
  hasTemp,
  hasHumidity,
  hasGradient,
  hasDelta
}) {
  publishMeta();
  const comparison = comparisonNote(ctx, draftCharts, data);
  renderSensorStateNotes(ctx, state, metadata, comparison);

  const tempCard = getChartCard(doc(ctx), 'sensorTemp');
  const humCard = getChartCard(doc(ctx), 'sensorHumidity');
  const gradCard = getChartCard(doc(ctx), 'sensorGradient');
  const deltaCard = getChartCard(doc(ctx), 'sensorDelta');

  if (tempCard && hasTemp) setCardNotes(tempCard, tempNotes);
  if (humCard && hasHumidity) setCardNotes(humCard, humNotes);
  if (gradCard && hasGradient) setCardNotes(gradCard, gradNotes);
  if (deltaCard && hasDelta) setCardNotes(deltaCard, deltaNotes);

  if (!hasTemp && tempCard) setCardEmpty(tempCard, { title: 'No temperature telemetry in this range', detail: 'No temperature measurements were recorded for this period.' });
  if (!hasHumidity && humCard) setCardEmpty(humCard, { title: 'No humidity telemetry in this range', detail: 'No humidity measurements were recorded for this period.' });
  if (!hasGradient && gradCard) {
    if (probeSeries.length <= 1) {
      setCardUnavailable(doc(ctx), 'sensorGradient', { title: 'Gradient and spread unavailable', detail: 'Multiple probes are required to calculate thermal gradient and humidity spread.' });
    } else {
      setCardEmpty(gradCard, { title: 'No gradient telemetry in this range', detail: 'No gradient or spread measurements were recorded for this period.' });
    }
  }
  if (!hasDelta && deltaCard) {
    const detail = 'No paired room reference telemetry in this range.';
    setCardUnavailable(doc(ctx), 'sensorDelta', { title: metadata.ambient_available === false ? 'Room reference unavailable' : 'Room reference delta unavailable', detail });
  }

  if (draftCharts.sensorTemp) attachSeriesControls(ctx, 'sensorTemp', draftCharts.sensorTemp);
  if (draftCharts.sensorHumidity) attachSeriesControls(ctx, 'sensorHumidity', draftCharts.sensorHumidity);
  if (draftCharts.sensorGradient) attachSeriesControls(ctx, 'sensorGradient', draftCharts.sensorGradient);
  if (draftCharts.sensorDelta) attachSeriesControls(ctx, 'sensorDelta', draftCharts.sensorDelta);

  if (draftCharts.sensorTemp) renderEventTimelineForChart(ctx, 'sensorTemp', scheduleEvents, { chart: draftCharts.sensorTemp });
  if (draftCharts.sensorHumidity) renderEventTimelineForChart(ctx, 'sensorHumidity', scheduleEvents, { chart: draftCharts.sensorHumidity });

  populateSensorSummaries(ctx, buckets, metadata, draftCharts, token, probeSeries);
  renderSensorInsights(ctx, data, targets, scheduleEvents, baseline, {
    trendBuckets: ctx.state.currentTrendBuckets,
    eventPayload: ctx.state.currentEnvironmentEvents,
    token,
    baselineAvailable,
    probeSeries
  });
  const failed = Object.keys(draftCharts).filter(key => !draftCharts[key]);
  if (token?.signal) {
    for (const chart of Object.values(draftCharts)) {
      if (chart) bindChartTap(ctx, chart, token.signal);
    }
  }
  for (const key of failed) setCardUnavailable(doc(ctx), key, { title: 'Chart unavailable', detail: 'This chart could not be displayed.' });
  if (failed.length) showRecovery(ctx, 'Some charts are unavailable.', 'Reload the app to try again.', 'reload');
  Object.assign(ctx.state.trendCharts, draftCharts);
  const partial = failed.length || metadata.cache_partial || deltaNotes.length || !baselineAvailable || ctx.state.currentEnvironmentEvents?.unavailable;
  return [partial ? 'Sensor telemetry partially loaded.' : 'Sensor telemetry loaded.',
    comparison, failed.length ? 'Reload the app to retry unavailable charts.' : ''].filter(Boolean).join(' ');
}

function settleNonPlottableSensorDomain(ctx, {
  token,
  data,
  buckets,
  metadata,
  probeSeries,
  targets,
  scheduleEvents,
  baseline,
  baselineAvailable,
  emptyKeys,
  unavailableKeys
}) {
  destroyTrendCharts(ctx, SENSOR_TREND_CHART_KEYS);
  const docObj = doc(ctx);
  const grid = docObj?.getElementById('sensor-trends-grid');
  if (grid) grid.hidden = false;
  const deltaCard = docObj?.getElementById('sensor-delta-card');
  if (deltaCard) deltaCard.hidden = false;

  const state = docObj?.getElementById('sensor-trends-state');
  const comparison = comparisonNote(ctx, {}, data);
  renderSensorStateNotes(ctx, state, metadata, comparison);

  const metaText = sourceSummary(data, metadata, ctx.state.activeTrendRange);
  const window = data?.window || ctx.state.currentTrendWindow || null;
  publishSensorMeta(ctx, metaText, sensorWindowBoundaryText(window));

  const noSensors = metadata.reason === 'no_sensors';
  const emptyConfigs = {
    sensorTemp: { title: 'No temperature telemetry in this range', detail: noSensors ? 'Sensors are not enabled for this terrarium.' : 'No temperature measurements were recorded for this period.' },
    sensorHumidity: { title: 'No humidity telemetry in this range', detail: noSensors ? 'Sensors are not enabled for this terrarium.' : 'No humidity measurements were recorded for this period.' },
    sensorGradient: { title: 'No gradient telemetry in this range', detail: noSensors ? 'Sensors are not enabled for this terrarium.' : 'No gradient or spread measurements were recorded for this period.' }
  };
  for (const key of emptyKeys) {
    const card = getChartCard(docObj, key);
    if (card && emptyConfigs[key]) setCardEmpty(card, emptyConfigs[key]);
  }

  const gradCard = getChartCard(docObj, 'sensorGradient');
  const deltaCardEl = getChartCard(docObj, 'sensorDelta');

  if (unavailableKeys.includes('sensorGradient') && gradCard) {
    setCardUnavailable(docObj, 'sensorGradient', {
      title: 'Gradient and spread unavailable',
      detail: 'Multiple probes are required to calculate thermal gradient and humidity spread.'
    });
  }
  if (unavailableKeys.includes('sensorDelta') && deltaCardEl) {
    const detail = 'No paired room reference telemetry in this range.';
    setCardUnavailable(docObj, 'sensorDelta', { title: metadata.ambient_available === false ? 'Room reference unavailable' : 'Room reference delta unavailable', detail });
  }

  populateSensorSummaries(ctx, buckets, metadata, {}, token, probeSeries);
  renderSensorInsights(ctx, data, targets, scheduleEvents, baseline, {
    trendBuckets: ctx.state.currentTrendBuckets,
    eventPayload: ctx.state.currentEnvironmentEvents,
    token,
    baselineAvailable,
    probeSeries
  });

  const announcement = noSensors
    ? 'Sensors are not enabled for this terrarium.'
    : 'No sensor telemetry in this range.';

  if (token) {
    revealDomainPopulated(ctx, token, 'sensor', {
      populatedKeys: [],
      emptyKeys,
      unavailableKeys,
      announcement: [announcement, comparison].filter(Boolean).join(' ')
    });
  } else {
    const domainEl = docObj?.getElementById('sensor-trends-card') || docObj?.querySelector('[data-domain="sensor"]');
    if (domainEl) domainEl.setAttribute('aria-busy', 'false');
  }
}

function awaitSensorReadiness(ctx, token, {
  batchKey,
  draftCharts,
  requiredKeys,
  readyKeys,
  partialKeys,
  emptyKeys,
  unavailableKeys,
  publishDrafts,
  setCheckReadiness
}) {
  return new Promise((resolve) => {
    let settled = false;

    const discardDrafts = () => {
      for (const [key, chart] of Object.entries(draftCharts)) {
        try { chart?.destroy(); } catch (_) {}
        if (ctx.state.trendCharts[key] === chart) ctx.state.trendCharts[key] = null;
      }
      releaseTrendDraftBatch(ctx, batchKey, draftCharts);
    };

    const finish = () => {
      token.signal?.removeEventListener?.('abort', cancelDrafts);
      resolve();
    };

    const cancelDrafts = () => {
      if (settled) return;
      settled = true;
      discardDrafts();
      finish();
    };

    const checkReadiness = () => {
      if (settled) return;
      if (!isTokenCurrent(ctx, token)) {
        cancelDrafts();
        return;
      }
      for (const k of requiredKeys) {
        if (!readyKeys.has(k)) return;
      }
      settled = true;
      try {
        const announcement = publishDrafts();
        releaseTrendDraftBatch(ctx, batchKey, draftCharts);
        revealDomainPopulated(ctx, token, 'sensor', {
          populatedKeys: requiredKeys,
          partialKeys,
          emptyKeys,
          unavailableKeys,
          announcement
        });
        setupTrendLifecycle(ctx);
      } catch {
        discardDrafts();
        setDomainError(ctx, token, 'sensor', {
          title: 'Sensor telemetry unavailable',
          detail: 'Charts could not be displayed. Please reload the app.',
          action: 'reload'
        });
      }
      finish();
    };

    if (typeof setCheckReadiness === 'function') {
      setCheckReadiness(checkReadiness);
    }
    token.signal?.addEventListener?.('abort', cancelDrafts, { once: true });
    checkReadiness();
  });
}

function createSensorDraftCharts(ctx, { Chart, token, requiredKeys, onChartReady, ...params }) {
  // Isolate canvas registration and cleanup so a failed plot cannot destroy its siblings.
  const runners = [];
  const runner = {
    construct(canvas, config) {
      const single = createSafeChartRunner(Chart);
      runners.push(single);
      try { return single.construct(canvas, config); } catch { return null; }
    }
  };
  function makePlugins(key) {
    const plugins = [telemetryOverlayPlugin, timelineLayoutPlugin];
    if (token) {
      plugins.push(createChartReadinessPlugin(key, (chartKey, chart) => {
        if (typeof onChartReady === 'function') onChartReady(chartKey, chart);
      }));
    }
    return plugins;
  }
  try {
    const draftCharts = constructSensorDrafts(ctx, { ...params, runner, Chart, makePlugins, token });
    if (requiredKeys.every(key => !draftCharts[key])) {
      throw new Error('A required sensor chart canvas is unavailable.');
    }
    return { draftCharts };
  } catch (err) {
    for (const single of runners) single.cleanup();
    throw err;
  }
}

function tryCreateSensorDrafts(ctx, token, draftParams) {
  try {
    return createSensorDraftCharts(ctx, { token, ...draftParams });
  } catch {
    if (token) {
      setDomainError(ctx, token, 'sensor', {
        title: 'Sensor telemetry unavailable',
        detail: 'Charts could not be displayed. Please reload the app.',
        action: 'reload'
      });
    }
    return null;
  }
}

function syncPublishSensorDrafts(ctx, { publishDrafts, requiredKeys, partialKeys }) {
  publishDrafts();
  const docObj = doc(ctx);
  for (const key of requiredKeys) {
    const card = getChartCard(docObj, key);
    if (card) {
      setCardStateLayer(card, partialKeys.includes(key) ? 'partial' : 'populated', '');
      const canvas = card.querySelector('canvas');
      if (canvas) canvas.setAttribute('aria-hidden', 'false');
    }
  }
  setupTrendLifecycle(ctx);
}

function sensorWindowBoundaryText(window) {
  return window && window.start_at && window.end_at
    ? ` · Window: ${window.start_at} to ${window.end_at} (${window.timezone || 'Etc/UTC'})`
    : '';
}

function ensureSensorChartCtor(ctx, token) {
  const Chart = chartCtor(ctx);
  if (typeof Chart === 'undefined') {
    if (token) {
      setDomainError(ctx, token, 'sensor', {
        title: 'Sensor telemetry unavailable',
        detail: 'Chart.js is not loaded. Please reload the app.',
        action: 'reload'
      });
    }
    return null;
  }
  return Chart;
}

function resolveSensorBaselineContext(ctx, baseline, token, options) {
  const unwrappedBaseline = unwrapBaseline(baseline, ctx.state.currentBaseline || {}) || {};
  const baselineAvailable = options?.baselineAvailable !== undefined
    ? options.baselineAvailable
    : (token?.baselineAvailable !== undefined
      ? token.baselineAvailable
      : (ctx.state?.currentBaselineAuthorityAvailable !== false));
  return { baseline: unwrappedBaseline, baselineAvailable };
}

function prepareSensorTrendDomain(ctx, data, comparison, token, { baseline, baselineAvailable }) {
  const buckets = Array.isArray(data?.buckets) ? data.buckets : [];
  const metadata = sourceMetadata(data?.metadata);
  const window = data?.window || ctx.state.currentTrendWindow || null;
  const sensorComparison = buildSensorComparison(comparison, data, ctx);
  const metaText = sourceSummary(data, metadata, ctx.state.activeTrendRange);
  const windowBoundaryText = sensorWindowBoundaryText(window);
  const probeSeries = sensorSeriesDescriptors(data);
  const cards = classifySensorCards(buckets, metadata, probeSeries);

  const overlayPrefs = token?.overlayPrefs || trendOverlayPrefs(ctx);
  const tempUnit = temperatureUnitLabel(ctx, token);
  const chartConfig = prepareSensorChartConfig(ctx, {
    token,
    buckets,
    sensorComparison,
    baseline,
    baselineAvailable,
    overlayPrefs,
    tempUnit,
    window
  });

  return { buckets, metadata, window, sensorComparison, metaText, windowBoundaryText, probeSeries, cards, tempUnit, chartConfig };
}

function resetSensorTrendContainers(ctx) {
  const state = doc(ctx).getElementById('sensor-trends-state');
  const grid = doc(ctx).getElementById('sensor-trends-grid');
  if (state) state.innerHTML = '';
  if (grid) grid.hidden = false;

  const deltaCard = doc(ctx).getElementById('sensor-delta-card');
  if (deltaCard) deltaCard.hidden = false;

  destroyTrendCharts(ctx, SENSOR_TREND_CHART_KEYS);
  return state;
}

function dispatchSensorTrendDrafts(ctx, token, {
  publishMeta, state, metadata, buckets, data, targets, scheduleEvents, baseline, baselineAvailable, probeSeries, draftCharts, cardNotes, cards, requiredKeys, readyKeys, onReadyRegistrar
}) {
  const publishDrafts = () => publishSensorDrafts(ctx, {
    publishMeta, state, metadata, buckets, data, targets, scheduleEvents, baseline, token, baselineAvailable, probeSeries, draftCharts,
    tempNotes: cardNotes.tempNotes, humNotes: cardNotes.humNotes, gradNotes: cardNotes.gradNotes, deltaNotes: cardNotes.deltaNotes,
    hasTemp: cards.hasTemp, hasHumidity: cards.hasHumidity, hasGradient: cards.hasGradient, hasDelta: cards.hasDelta
  });

  if (!token) {
    syncPublishSensorDrafts(ctx, { publishDrafts, requiredKeys, partialKeys: cardNotes.partialKeys });
    return Promise.resolve();
  }

  const batchKey = registerTrendDraftBatch(ctx, token, 'sensor', draftCharts);
  return awaitSensorReadiness(ctx, token, {
    batchKey, draftCharts, requiredKeys, readyKeys, partialKeys: cardNotes.partialKeys, emptyKeys: cards.emptyKeys, unavailableKeys: cards.unavailableKeys, publishDrafts,
    setCheckReadiness: onReadyRegistrar
  });
}

function renderSensorTrendCharts(ctx, data, baseline = {}, comparison = null, options = {}) {
  const token = options?.token;
  if (token && !isTokenCurrent(ctx, token)) return Promise.resolve();

  const baselineContext = resolveSensorBaselineContext(ctx, baseline, token, options);
  const Chart = ensureSensorChartCtor(ctx, token);
  if (!Chart) return Promise.resolve();

  const domain = prepareSensorTrendDomain(ctx, data, comparison, token, baselineContext);
  const { buckets, metadata, probeSeries, cards, chartConfig } = domain;
  const requiredKeys = [...cards.plottableKeys];

  if (!buckets.length || requiredKeys.length === 0) {
    settleNonPlottableSensorDomain(ctx, {
      token, data, buckets, metadata, probeSeries, targets: chartConfig.targets, scheduleEvents: chartConfig.scheduleEvents,
      baseline: baselineContext.baseline, baselineAvailable: baselineContext.baselineAvailable, emptyKeys: cards.emptyKeys, unavailableKeys: cards.unavailableKeys
    });
    return Promise.resolve();
  }

  const state = resetSensorTrendContainers(ctx);
  const labels = sensorTrendInsights.sensorTrendLabels(buckets);
  const readyKeys = new Set();
  let onReadyNotify = () => {};

  const created = tryCreateSensorDrafts(ctx, token, {
    Chart, requiredKeys, labels, buckets, probeSeries, sensorComparison: domain.sensorComparison,
    tempTargetBand: chartConfig.tempTargetBand, humidityTargetBand: chartConfig.humidityTargetBand, colors: chartConfig.colors,
    tempUnit: domain.tempUnit, tooltipOptions: chartConfig.tooltipOptions, hasTemp: cards.hasTemp, hasHumidity: cards.hasHumidity,
    hasGradient: cards.hasGradient, hasDelta: cards.hasDelta, onChartReady: key => { readyKeys.add(key); onReadyNotify(); }
  });
  if (!created) return Promise.resolve();

  const envEvents = ctx.state.currentEnvironmentEvents;
  const envDegraded = envEvents?.unavailable === true || Boolean(envEvents?.error);
  const cardNotes = collectSensorCardNotes({
    priorRoom: created.draftCharts.sensorDelta?.data.datasets.some(ds => ds.comparison) ? domain.sensorComparison?.metadata : null,
    envDegraded, baselineAvailable: baselineContext.baselineAvailable, metadata, hasTemp: cards.hasTemp, hasHumidity: cards.hasHumidity, hasGradient: cards.hasGradient, hasDelta: cards.hasDelta
  });
  cardNotes.partialKeys = cardNotes.partialKeys.filter(key => created.draftCharts[key]);

  const publishMeta = () => publishSensorMeta(ctx, domain.metaText, domain.windowBoundaryText);

  return dispatchSensorTrendDrafts(ctx, token, {
    publishMeta, state, metadata, buckets, data, targets: chartConfig.targets, scheduleEvents: chartConfig.scheduleEvents, baseline: baselineContext.baseline,
    baselineAvailable: baselineContext.baselineAvailable, probeSeries, draftCharts: created.draftCharts, cardNotes, cards,
    requiredKeys: requiredKeys.filter(key => created.draftCharts[key]), readyKeys, onReadyRegistrar: fn => { onReadyNotify = fn; }
  });
}

export {
  renderSensorTrendCharts,
  unwrapBaseline,
  sensorSeriesDescriptors,
  sensorTempSummaryText,
  sensorHumiditySummaryText,
  sensorDeltaSummaryText,
  populateSensorSummaries
};
