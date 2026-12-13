'use strict';

const { createSummaryEnvelope } = require('../overview-summary-envelope');
const { buildMetricSeriesAsync } = require('../sensor-report-series');

const DAY_MS = 86400000;

function round1(value) {
  return Math.round(value * 10) / 10;
}

function faulted(value) {
  return value === true || (typeof value === 'string' && value.trim() !== '') ||
    (typeof value === 'number' && value !== 0);
}
function withinBounds(field, value) {
  return field === 'temp_c' ? (value >= -40 && value <= 85) : (value >= 0 && value <= 100);
}
function invalidReading(row, reading, descriptor, field) {
  const units = field === 'temp_c' ? ['C', '°C', 'celsius'] : ['%', 'pct', 'percent'];
  const invalid = value => value && (['unmapped', 'ambiguous', 'incompatible'].includes(value.metadata_status) ||
    value.calibration_available === false || value.calibration_conflict || value.identity_ambiguous ||
    value.heater_active || faulted(value.fault) || faulted(value.fault_code) || value.fault_reported ||
    value._lineage?.[field]?.conflict || value._lineage?.[field]?.available === false ||
    value._lineage?.[field === 'temp_c' ? 'temperature' : field]?.conflict ||
    value._lineage?.[field === 'temp_c' ? 'temperature' : field]?.available === false ||
    (Object.hasOwn(value, 'calibration_revision_id') && (typeof value.calibration_revision_id !== 'string' || !value.calibration_revision_id.trim())));
  return invalid(row) || invalid(reading) || invalid(descriptor) ||
    [row.units, reading?.units, descriptor.units].some(unit => unit?.[field] != null && !units.includes(unit[field])) ||
    typeof reading?.[field] !== 'number' || !Number.isFinite(reading[field]) || !withinBounds(field, reading[field]);
}
function projectRows(rows, descriptor, field) {
  const projected = []; let lastIdentity = null, lastTime = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const timestamp = row.timestamp ?? row.ts ?? row.observed_at_utc;
    const reading = (row.readings || row.probes || { direct: row })[descriptor.series_id] ||
      (row.readings || row.probes || {})[descriptor.recorded_label];
    const next = { timestamp, instrumentation_gap: row.instrumentation_gap };
    if (reading || row.heater_active) {
      if (invalidReading(row, reading, descriptor, field)) next.instrumentation_gap ||= { reason: 'excluded' };
      else {
        const lineage = reading._lineage?.[field] || reading._lineage?.[field === 'temp_c' ? 'temperature' : field];
        const producer = lineage?.producer_id || reading.producer_id || '', calibration = lineage?.calibration_revision_id || reading.calibration_revision_id || '';
        const identity = producer || calibration ? `${producer}::${calibration}` : null;
        const time = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
        if (identity && lastIdentity && identity !== lastIdentity && time > lastTime) projected.push({ timestamp: Math.floor((time + lastTime) / 2), instrumentation_gap: { reason: 'lineage_change' } });
        lastIdentity = identity; lastTime = time;
        next.readings = { [descriptor.series_id]: reading };
      }
    }
    projected.push(next);
  }
  return { rows: projected };
}
function metricStats(series, suffix) {
  const samples = series.flatMap(item => item.samples), intervals = series.flatMap(item => item.supportedIntervals).sort((a, b) => a.startMs - b.startMs);
  if (!samples.length) return null;
  let covered = 0, lastEnd = -Infinity;
  for (const interval of intervals) {
    covered += Math.max(0, interval.endMs - Math.max(interval.startMs, lastEnd));
    lastEnd = Math.max(lastEnd, interval.endMs);
  }
  const values = samples.map(sample => sample.value);
  return { [`min_${suffix}`]: round1(Math.min(...values)), [`max_${suffix}`]: round1(Math.max(...values)),
    mean: round1(values.reduce((sum, value) => sum + value, 0) / values.length),
    sample_count: values.length, coverage_pct: round1(Math.min(100, covered / DAY_MS * 100)),
    supported_ms: covered, supported: covered > 0 && samples.length >= 2 };
}
async function compactHistory(history, zone, start, end, yieldEventLoop) {
  if (history?.metadata?.available === false) return { status: 'unavailable', zone_id: zone.id, zone_name: zone.name || zone.id };
  const rows = Array.isArray(history?.terrariumHistory)
    ? history.terrariumHistory
    : history?.terrariumHistory?.rows || history?.rows || [];
  const descriptors = history?.terrariumHistory?.probe_series || history?.probe_series ||
    [...new Set(rows.flatMap(row => Object.keys(row?.readings || row?.probes || (row ? { direct: row } : {}))))].map(id => ({ series_id: id, recorded_label: id }));
  const window = { start_ms: start, end_ms: end, duration_ms: DAY_MS, is_rolling: false };
  const temperatureSeries = [], humiditySeries = [], probes = [];
  for (const descriptor of descriptors) {
    const series = [];
    for (const field of ['temp_c', 'humidity_pct']) {
      series.push(await buildMetricSeriesAsync({ history: projectRows(rows, descriptor, field), seriesId: descriptor.series_id,
        recordedLabel: descriptor.recorded_label, metric: field, window, timezone: 'Etc/UTC', yieldEventLoop }));
    }
    temperatureSeries.push(series[0]); humiditySeries.push(series[1]);
    probes.push({ label: descriptor.name || descriptor.recorded_label || descriptor.series_id,
      temperature: metricStats([series[0]], 'c'), humidity: metricStats([series[1]], 'pct') });
  }
  const temperature = metricStats(temperatureSeries, 'c'), humidity = metricStats(humiditySeries, 'pct');
  const base = { zone_id: zone.id, zone_name: zone.name || zone.id };
  if (!temperature && !humidity) return { status: 'insufficient_coverage', ...base };
  const probeLabels = probes.map(probe => probe.label).filter(Boolean);
  const supportedMetrics = [...(temperature?.supported ? ['temperature'] : []), ...(humidity?.supported ? ['humidity'] : [])];
  return { status: supportedMetrics.length ? 'available' : 'limited', ...base, temperature, humidity,
    supported_metrics: supportedMetrics, probe_count: probeLabels.length,
    probe_labels: probeLabels, merged_probes: probeLabels.length > 1, probes };
}
async function referenceSummary({ registry, sensorsService, zone, now, snapshot, referenceTimeoutMs, outerSignal }) {
  const unavailable = { status: 'unavailable', zone_id: zone.id, zone_name: zone.name || zone.id };
  if (typeof sensorsService?.loadSensorHistoryWindow !== 'function') return unavailable;
  const parsedEnd = Date.parse(snapshot.window?.end_at);
  const end = Number.isFinite(parsedEnd) ? parsedEnd : Number(now()), start = end - DAY_MS, controller = new AbortController();
  const onAbort = () => controller.abort();
  outerSignal?.addEventListener?.('abort', onAbort, { once: true });
  if (outerSignal?.aborted) controller.abort();
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('Reference history timeout')); }, referenceTimeoutMs);
      timer.unref?.();
    });
    const civilDate = at => sensorsService.trendWindowResolver?.civilDate?.(at) || new Date(at).toISOString().slice(0, 10);
    const civilStart = civilDate(start), civilEnd = civilDate(end - 1);
    const dates = typeof sensorsService.dateLabelsBetween === 'function'
      ? sensorsService.dateLabelsBetween(new Date(start), new Date(end - 1)) : [...new Set([civilStart, civilEnd])];
    const window = { start_ms: start, end_ms: end, start_at: new Date(start).toISOString(),
      end_at: new Date(end).toISOString(), duration_ms: DAY_MS, civil_start_date: civilStart, civil_end_date: civilEnd,
      intersecting_dates: dates, include_end_boundary: false };
    const yieldEventLoop = async () => {
      if (controller.signal.aborted) throw Object.assign(new Error('Summary cancelled'), { code: 'SENSOR_HISTORY_CANCELLED' });
      await new Promise(resolve => setImmediate(resolve));
    };
    const history = await Promise.race([sensorsService.loadSensorHistoryWindow({ window,
      tPaths: registry.getTerrariumPaths(zone.id), referenceZoneId: null, allowReferenceScope: true, includeReference: false,
      includeEndBoundary: true, isReferenceZone: registry.isReferenceZone, signal: controller.signal, preserveEvidence: true,
      onProgress: () => {}, yieldEventLoop, chunkTimeoutMs: 0, summary: true, envelope: createSummaryEnvelope(),
      readMode: 'readOnly' }), timeout]);
    return await compactHistory(history, zone, start, end, yieldEventLoop);
  } catch (_) { return unavailable; }
  finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener?.('abort', onAbort);
  }
}
function createFleetBriefingContextReader({ getFleetReviewService, registry, sensorsService, now = Date.now, referenceTimeoutMs = 4000 }) {
  return async function readFleetBriefingInputs({ signal, fleetSnapshotHash } = {}) {
    const fleetReview = typeof getFleetReviewService === 'function' ? getFleetReviewService() : getFleetReviewService;
    if (typeof fleetReview?.getSnapshot !== 'function') {
      throw Object.assign(new Error('Fleet review unavailable'), { code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
    }
    const snapshot = fleetSnapshotHash && typeof fleetReview.readSnapshotByHash === 'function'
      ? fleetReview.readSnapshotByHash(fleetSnapshotHash) : await fleetReview.getSnapshot({ demo: false, readOnly: true });
    if (!snapshot) throw Object.assign(new Error('Fleet snapshot mismatch'), { code: 'SNAPSHOT_MISMATCH', status: 409 });
    let referenceContext;
    try {
      const rows = registry.getRegistryTerrariums(registry.loadRegistry({ strict: true }));
      const zone = rows.find(row => registry.isReferenceZone(row));
      referenceContext = zone ? await referenceSummary({ registry, sensorsService, zone, now, snapshot, referenceTimeoutMs, outerSignal: signal }) : { status: 'not_configured' };
    } catch (_) { referenceContext = { status: 'unavailable' }; }
    if (fleetSnapshotHash && typeof fleetReview.readSnapshotByHash === 'function' &&
        !fleetReview.readSnapshotByHash(fleetSnapshotHash)) {
      throw Object.assign(new Error('Fleet snapshot mismatch'), { code: 'SNAPSHOT_MISMATCH', status: 409 });
    }
    return { snapshot, referenceContext };
  };
}
module.exports = { createFleetBriefingContextReader };
