'use strict';

const { sensorChannel } = require('./overview-channels');
const { baskingLabelSet } = require('./basking-probes');
const { TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C, HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT } = require('./sensor-report-series');

const MAX_CAPTURE_DIFFERENCE_MS = 2 * 60 * 1000;

function heaterActive(latest) {
  return Boolean(latest?.heater_active || latest?.mode === 'cycling');
}

function climateValues(probe) {
  const usable = !probe.heater_active && !probe.fault_reported;
  const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  return {
    temp_c: usable && !probe.units?.temp_c && within(probe.temperature_c, TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C) ? probe.temperature_c : null,
    humidity_pct: usable && !probe.units?.humidity_pct && within(probe.humidity_pct, HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT) ? probe.humidity_pct : null
  };
}

function captureFrame(latest, nowMs, scopeKind, baskingSet) {
  if (!latest?.readings || heaterActive(latest)) return null;
  const eligible = sensorChannel(latest, nowMs).probes
    .filter(probe => probe.freshness === 'fresh' && (scopeKind === 'reference' || (probe.role !== 'reference' && !baskingSet.has(probe.recorded_label))))
    .map(probe => ({ observed_at: probe.observed_at, ...climateValues(probe) }))
    .filter(probe => probe.temp_c !== null || probe.humidity_pct !== null);
  if (!eligible.length) return null;
  const capturedAt = eligible.reduce((last, probe) => probe.observed_at > last ? probe.observed_at : last, '');
  const frame = eligible.filter(probe => probe.observed_at === capturedAt);
  function mean(metric) {
    const values = frame.map(probe => probe[metric]).filter(Number.isFinite);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  }
  return { capturedAt, temp_c: mean('temp_c'), humidity_pct: mean('humidity_pct') };
}

function roomSnapshot(enclosure, reference, nowMs, options = {}) {
  const baskingSet = baskingLabelSet(options.baskingProbes, options.terrariumId);
  const room = captureFrame(reference, nowMs, 'reference', baskingSet);
  if (!room) return null;
  const enclosureFrame = captureFrame(enclosure, nowMs, 'enclosure', baskingSet);
  const paired = enclosureFrame && Math.abs(Date.parse(room.capturedAt) - Date.parse(enclosureFrame.capturedAt)) <= MAX_CAPTURE_DIFFERENCE_MS;
  return {
    room: { temp_c: room.temp_c, humidity_pct: room.humidity_pct },
    capturedAt: room.capturedAt,
    enclosureCapturedAt: enclosureFrame?.capturedAt ?? null,
    roomMean: room.temp_c, roomRhMean: room.humidity_pct,
    enclMean: paired ? enclosureFrame.temp_c : null, enclRhMean: paired ? enclosureFrame.humidity_pct : null
  };
}

module.exports = { heaterActive, climateValues, roomSnapshot };
