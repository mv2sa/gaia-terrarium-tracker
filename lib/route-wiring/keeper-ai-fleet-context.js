'use strict';

const { createSummaryEnvelope } = require('../overview-summary-envelope');

const DAY_MS = 86400000;
const SUPPORT_MS = 15 * 60 * 1000;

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
function invalidMetadata(value, field) {
  return ['unmapped', 'ambiguous', 'incompatible'].includes(value.metadata_status) ||
    value.calibration_available === false || value.calibration_conflict || value.identity_ambiguous ||
    value._lineage?.[field]?.conflict || value._lineage?.[field]?.available === false;
}
function stats(rows, field, start, end) {
  const samples = [];
  for (const row of rows) {
    if (!row || invalidMetadata(row, field) || faulted(row.fault) || faulted(row.fault_code) || row.heater_active || row.instrumentation_gap) continue;
    const timestamp = row.timestamp ?? row.ts ?? row.observed_at_utc;
    const at = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp);
    if (!Number.isFinite(at) || at < start || at > end) continue;
    const readings = row.readings || row.probes || { direct: row };
    for (const reading of Object.values(readings)) {
      if (!reading || invalidMetadata(reading, field) || faulted(reading.fault) || faulted(reading.fault_code) || reading.fault_reported === true || reading.heater_active) continue;
      if (typeof reading[field] === 'number' && Number.isFinite(reading[field]) && withinBounds(field, reading[field])) {
        samples.push({ at, value: reading[field] });
      }
    }
  }
  if (!samples.length) return null;
  const values = samples.map(sample => sample.value);
  const times = [...new Set(samples.map(sample => sample.at))].sort((a, b) => a - b);
  let covered = 0, lastEnd = start;
  for (const at of times) {
    const nextEnd = Math.min(end, at + SUPPORT_MS);
    covered += Math.max(0, nextEnd - Math.max(at, lastEnd));
    lastEnd = Math.max(lastEnd, nextEnd);
  }
  return { min: round1(Math.min(...values)), max: round1(Math.max(...values)),
    mean: round1(values.reduce((sum, value) => sum + value, 0) / values.length),
    sample_count: values.length, coverage_pct: round1(Math.min(100, (covered / DAY_MS) * 100)) };
}
function compactHistory(history, zone, start, end) {
  if (history?.metadata?.available === false) return { status: 'unavailable', zone_id: zone.id, zone_name: zone.name || zone.id };
  const rows = Array.isArray(history?.terrariumHistory)
    ? history.terrariumHistory
    : history?.terrariumHistory?.rows || history?.rows || [];
  const temperature = stats(rows, 'temp_c', start, end), humidity = stats(rows, 'humidity_pct', start, end);
  const base = { zone_id: zone.id, zone_name: zone.name || zone.id };
  if (!temperature && !humidity) return { status: 'insufficient_coverage', ...base };
  const metric = (value, suffix) => value ? { [`min_${suffix}`]: value.min, [`max_${suffix}`]: value.max,
    mean: value.mean, sample_count: value.sample_count, coverage_pct: value.coverage_pct } : null;
  return { status: 'available', ...base, temperature: metric(temperature, 'c'), humidity: metric(humidity, 'pct') };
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
    const window = { start_ms: start, end_ms: end, civil_start_date: civilStart, civil_end_date: civilEnd,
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
    return compactHistory(history, zone, start, end);
  } catch (_) { return unavailable; }
  finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener?.('abort', onAbort);
  }
}
function createFleetBriefingContextReader({ getFleetReviewService, registry, sensorsService, now = Date.now, referenceTimeoutMs = 4000 }) {
  return async function readFleetBriefingInputs({ signal } = {}) {
    const fleetReview = typeof getFleetReviewService === 'function' ? getFleetReviewService() : getFleetReviewService;
    if (typeof fleetReview?.getSnapshot !== 'function') {
      throw Object.assign(new Error('Fleet review unavailable'), { code: 'FLEET_REVIEW_UNAVAILABLE', status: 503 });
    }
    const snapshot = await fleetReview.getSnapshot({ demo: false, readOnly: true });
    let referenceContext;
    try {
      const rows = registry.getRegistryTerrariums(registry.loadRegistry({ strict: true }));
      const zone = rows.find(row => registry.isReferenceZone(row));
      referenceContext = zone ? await referenceSummary({ registry, sensorsService, zone, now, snapshot, referenceTimeoutMs, outerSignal: signal }) : { status: 'not_configured' };
    } catch (_) { referenceContext = { status: 'unavailable' }; }
    return { snapshot, referenceContext };
  };
}
module.exports = { createFleetBriefingContextReader };
