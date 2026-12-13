'use strict';

const { buildMetricSeriesAsync } = require('./sensor-report-series');
const { measureSupportedWindow } = require('./sensor-report-event-metrics');
const { OVERVIEW_SENSOR_SUMMARY_METHOD, OVERVIEW_SENSOR_SUMMARY_VERSION } = require('./overview-sensor-selection');

const DAY_MS = 86400000;
const METRICS = Object.freeze({
  temperature: { field: 'temp_c', unit: 'temp_c', unitNames: ['C', '°C', 'celsius'], outputUnit: 'C', min: -40, max: 85 },
  humidity: { field: 'humidity_pct', unit: 'humidity_pct', unitNames: ['%', 'pct', 'percent'], outputUnit: '%RH', min: 0, max: 100 }
});
const SOURCE_POLICIES = new Set(['server_sensor_authority', 'pi_sensor_history', 'restored_sensor_cache', 'demo_session_cache']);
const METADATA_EXCLUSIONS = new Set(['unmapped', 'ambiguous', 'incompatible']);

function safeSource(value) { return SOURCE_POLICIES.has(value) ? value : 'unavailable'; }
function safeReason(value, fallback = 'no_supported_data') {
  return ['missing_probe', 'ambiguous_probe', 'reference', 'metadata_unavailable', 'reported_fault',
    'heater_active', 'incompatible_unit', 'calibration_unavailable', 'out_of_range', 'missing_reading',
    'source_unavailable', 'insufficient_support', 'partial_coverage', 'no_supported_data',
    'basking_probe_excluded', 'selected_probe_is_basking'].includes(value) ? value : fallback;
}
function rowsOf(history) { return Array.isArray(history) ? history : Array.isArray(history?.rows) ? history.rows : []; }
function pairCopy(pair) { return { terrarium: pair.terrarium, label: pair.label }; }
function isReportedFault(value) {
  return value === true || (typeof value === 'string' && value.trim() !== '') ||
    (typeof value === 'number' && value !== 0);
}
function evidenceFault(row, reading) {
  return isReportedFault(row?.fault) || isReportedFault(row?.fault_code) ||
    isReportedFault(reading?.fault) || isReportedFault(reading?.fault_code) ||
    reading?.fault_reported === true;
}
function metricUnit(reading, descriptor, metric, row) {
  const levels = [reading?.units, row?.units, descriptor?.units];
  for (const units of levels) {
    if (units && typeof units === 'object') {
      const value = units[metric.unit];
      if (value != null && !metric.unitNames.includes(value)) {
        return 'incompatible_unit';
      }
    }
  }
  return null;
}
function metricLineageIdentity(sourceReading, metric) {
  const key = metric.field;
  const lineage = sourceReading?._lineage?.[key] || sourceReading?._lineage?.[key === 'temp_c' ? 'temperature' : key];
  const producer = (typeof lineage?.producer_id === 'string' && lineage.producer_id.trim()) ||
    (typeof sourceReading?.producer_id === 'string' && sourceReading.producer_id.trim()) || null;
  const calibration = (typeof lineage?.calibration_revision_id === 'string' && lineage.calibration_revision_id.trim()) ||
    (typeof sourceReading?.calibration_revision_id === 'string' && sourceReading.calibration_revision_id.trim()) || null;
  if (!producer && !calibration) return null;
  return `${producer || ''}::${calibration || ''}`;
}
function lineageExclusion(reading, metric) {
  const key = metric.field;
  const lineage = reading?._lineage?.[key] || reading?._lineage?.[key === 'temp_c' ? 'temperature' : key];
  if (lineage && (lineage.conflict === true || lineage.available === false)) return 'calibration_unavailable';
  if (reading?.calibration_available === false || reading?.calibration_conflict === true || reading?.identity_ambiguous === true ||
      (Object.hasOwn(reading, 'calibration_revision_id') &&
        (typeof reading.calibration_revision_id !== 'string' || !reading.calibration_revision_id.trim()))) return 'calibration_unavailable';
  return null;
}
function readingFor(row, descriptor, label) {
  const readings = row?.readings && typeof row.readings === 'object' ? row.readings :
    (row?.probes && typeof row.probes === 'object' ? row.probes : {});
  return readings[descriptor.series_id] || readings[label] || null;
}
function invalidDescriptorReason(descriptor) {
  if (descriptor.role === 'reference') return 'reference';
  if (METADATA_EXCLUSIONS.has(descriptor.metadata_status)) return 'metadata_unavailable';
  return null;
}
function mapDescriptors(history, pairs) {
  const descriptors = Array.isArray(history?.probe_series) ? history.probe_series : [];
  const seriesIds = new Map();
  for (const descriptor of descriptors) {
    if (typeof descriptor?.series_id === 'string') seriesIds.set(descriptor.series_id, (seriesIds.get(descriptor.series_id) || 0) + 1);
  }
  return pairs.map(pair => {
    const matches = descriptors.filter(descriptor => descriptor?.recorded_label === pair.label);
    if (matches.length > 1) return { pair, descriptor: null, reason: 'ambiguous_probe' };
    if (!matches.length || typeof matches[0]?.series_id !== 'string' || !matches[0].series_id) return { pair, descriptor: null, reason: 'missing_probe' };
    if (seriesIds.get(matches[0].series_id) > 1) return { pair, descriptor: null, reason: 'ambiguous_probe' };
    return { pair, descriptor: matches[0], reason: invalidDescriptorReason(matches[0]) };
  });
}

async function historyForMetric(history, descriptor, label, metricName, options) {
  const metric = METRICS[metricName], rows = rowsOf(history), projected = [];
  let observedReason = null;
  const remember = reason => { if (!observedReason && reason) observedReason = reason; };
  let lastValidIdentity = null;
  let lastValidTs = null;
  for (let index = 0; index < rows.length; index += 1) {
    if (options.signal?.aborted) throw Object.assign(new Error('Summary cancelled'), { code: 'OVERVIEW_CANCELLED' });
    const row = rows[index];
    if (!row || typeof row !== 'object') continue;
    const timestamp = row.timestamp || row.ts || row.observed_at_utc;
    const output = { timestamp, ...(row.heater_active ? { heater_active: true } : {}),
      ...(row.instrumentation_gap ? { instrumentation_gap: row.instrumentation_gap } : {}) };
    if (row.heater_active) {
      remember('heater_active');
      output.instrumentation_gap ||= { reason: 'overview_excluded' };
    } else {
      const sourceReading = readingFor(row, descriptor, label);
      if (sourceReading) {
        const reason = row.role === 'reference' || sourceReading.role === 'reference' ? 'reference' :
          (METADATA_EXCLUSIONS.has(row.metadata_status) || METADATA_EXCLUSIONS.has(sourceReading.metadata_status) ? 'metadata_unavailable' :
            (sourceReading.heater_active === true ? 'heater_active' : (evidenceFault(row, sourceReading) ? 'reported_fault' :
              (metricUnit(sourceReading, descriptor, metric, row) || lineageExclusion(sourceReading, metric)))));
        const value = sourceReading[metric.field];
        const outside = typeof value === 'number' && Number.isFinite(value) && (value < metric.min || value > metric.max);
        const invalidValue = value !== null && value !== undefined && (typeof value !== 'number' || !Number.isFinite(value));
        if (reason) remember(reason);
        else if (outside) remember('out_of_range');
        else if (value == null || invalidValue) remember('missing_reading');
        if (reason || outside || invalidValue || value == null) output.instrumentation_gap ||= { reason: 'overview_excluded' };

        const currentTs = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
        if (!reason && !outside && !invalidValue && value != null && Number.isFinite(currentTs)) {
          const currentIdentity = metricLineageIdentity(sourceReading, metric);
          if (lastValidIdentity !== null && currentIdentity !== null && currentIdentity !== lastValidIdentity && lastValidTs !== null && currentTs > lastValidTs) {
            const barrierTs = typeof timestamp === 'number'
              ? Math.floor((lastValidTs + currentTs) / 2)
              : new Date(Math.floor((lastValidTs + currentTs) / 2)).toISOString();
            projected.push({ timestamp: barrierTs, instrumentation_gap: { reason: 'lineage_change' } });
          }
          lastValidIdentity = currentIdentity;
          lastValidTs = currentTs;
        }

        const safeReading = { ...sourceReading, [metric.field]: reason || outside || invalidValue ? null : value };
        if (sourceReading._lineage && typeof sourceReading._lineage === 'object') {
          Object.defineProperty(safeReading, '_lineage', { value: sourceReading._lineage, enumerable: false });
        }
        output.readings = { [descriptor.series_id]: safeReading };
      }
    }
    projected.push(output);
    if ((index + 1) % (options.batchSize || 128) === 0) await options.yieldEventLoop();
  }
  await options.yieldEventLoop();
  return { history: { contract_version: history?.contract_version, probe_series: [descriptor], rows: projected }, reason: observedReason };
}

function metricStatus(contributors, expected, degraded) {
  const supported = contributors.filter(item => item.supported_ms > 0);
  if (!supported.length) return 'unavailable';
  return !degraded && supported.length === expected && supported.every(item => item.supported_ms === DAY_MS)
    ? 'available' : 'partial';
}

async function calculateMetric({ metricName, mappings, history, window, degraded, options }) {
  const metric = METRICS[metricName], contributors = [];
  for (const mapping of mappings) {
    const pair = pairCopy(mapping.pair);
    if (mapping.reason) {
      contributors.push({ ...pair, value: null, supported_ms: 0, coverage_pct: 0, reason: safeReason(mapping.reason) });
      continue;
    }
    const prepared = await historyForMetric(history, mapping.descriptor, pair.label, metricName, options);
    const series = await buildMetricSeriesAsync({ history: prepared.history, seriesId: mapping.descriptor.series_id,
      recordedLabel: pair.label, metric: metric.field, window: { start_ms: window.start_ms, end_ms: window.end_ms,
        duration_ms: DAY_MS, is_rolling: false }, timezone: 'UTC', yieldEventLoop: options.yieldEventLoop,
      batchSize: options.batchSize || 128 });
    const measured = measureSupportedWindow(series, window.start_ms, window.end_ms);
    const supportedMs = Math.max(0, Math.min(DAY_MS, measured.supported_ms));
    const reason = supportedMs === DAY_MS ? null : safeReason(prepared.reason || (supportedMs ? 'partial_coverage' : 'no_supported_data'));
    contributors.push({ ...pair, value: supportedMs > 0 ? measured.mean : null, supported_ms: supportedMs,
      coverage_pct: supportedMs / DAY_MS * 100, reason });
  }
  const supported = contributors.filter(item => item.supported_ms > 0);
  const totalSupported = contributors.reduce((sum, item) => sum + item.supported_ms, 0);
  const value = supported.length ? supported.reduce((sum, item) => sum + item.value, 0) / supported.length : null;
  // Reduce in saved order; strict comparisons preserve the first probe on a tied mean.
  let minItem = null, maxItem = null;
  for (const item of supported) {
    if (!minItem || item.value < minItem.value) minItem = item;
    if (!maxItem || item.value > maxItem.value) maxItem = item;
  }
  const status = metricStatus(contributors, mappings.length, degraded);
  const excluded = contributors.filter(item => item.supported_ms === 0)
    .map(item => ({ terrarium: item.terrarium, label: item.label, reason: safeReason(item.reason) }));
  return {
    value, unit: metric.outputUnit, status, count: supported.length, expected: mappings.length,
    coverage_pct: mappings.length ? totalSupported / (mappings.length * DAY_MS) * 100 : null,
    supported_ms: totalSupported, expected_ms: mappings.length * DAY_MS,
    min: minItem?.value ?? null, max: maxItem?.value ?? null,
    min_probe: minItem ? pairCopy(minItem) : null, max_probe: maxItem ? pairCopy(maxItem) : null,
    contributors, excluded
  };
}

async function buildOverviewSensorSummary({ terrariumId, selection, selectionKey, window, historyResult,
  source, signal, baskingProbes = [], yieldEventLoop = () => new Promise(resolve => setImmediate(resolve)), batchSize = 128 } = {}) {
  const pairs = selection.meanProbes;
  const history = historyResult?.terrariumHistory || null;
  const sourceValue = safeSource(historyResult?.metadata?.source_policy || historyResult?.source || source);
  const unavailable = historyResult?.metadata?.available === false || sourceValue === 'unavailable' || !history;
  const degraded = unavailable || historyResult?.metadata?.cache_partial === true;
  const mappings = unavailable ? pairs.map(pair => ({ pair, descriptor: null, reason: 'source_unavailable' })) : mapDescriptors(history, pairs);
  const baskingLabels = new Set((Array.isArray(baskingProbes) ? baskingProbes : []).filter(p => p?.terrarium === terrariumId).map(p => p.label));
  for (const mapping of mappings) if (baskingLabels.has(mapping.pair.label)) mapping.reason = 'basking_probe_excluded';
  const options = { signal, yieldEventLoop, batchSize };
  const [temperature, humidity] = await Promise.all([
    calculateMetric({ metricName: 'temperature', mappings, history, window, degraded, options }),
    calculateMetric({ metricName: 'humidity', mappings, history, window, degraded, options })
  ]);
  const values = [temperature, humidity].filter(metric => metric.value !== null);
  const status = values.length === 0 ? 'unavailable' :
    (temperature.status === 'available' && humidity.status === 'available' ? 'available' : 'partial');
  const allBasking = values.length === 0 && !unavailable && mappings.length > 0 && mappings.every(m => m.reason === 'basking_probe_excluded');
  const reason = status === 'available' ? null : (unavailable ? 'source_unavailable' : allBasking ? 'selected_probe_is_basking' : degraded ? 'source_degraded' :
    (values.length ? 'insufficient_support' : 'no_supported_data'));
  return {
    contract_version: OVERVIEW_SENSOR_SUMMARY_VERSION,
    terrarium_id: terrariumId,
    selection_key: selectionKey,
    status,
    reason,
    method: OVERVIEW_SENSOR_SUMMARY_METHOD,
    source: sourceValue,
    window: {
      start_at: new Date(window.start_ms).toISOString(),
      end_at: new Date(window.end_ms).toISOString(),
      duration_ms: DAY_MS
    },
    metrics: { temperature, humidity }
  };
}

module.exports = { buildOverviewSensorSummary, DAY_MS, safeSource, safeReason };
