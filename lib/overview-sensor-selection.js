'use strict';

const crypto = require('crypto');
const { baskingLabelSet } = require('./basking-probes');

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const OVERVIEW_SENSOR_SUMMARY_METHOD = 'equal_probe_supported_time_means';
const OVERVIEW_SENSOR_SUMMARY_VERSION = 'overview-sensor-summary-v1';

function invalid() {
  throw Object.assign(new Error('Invalid overview sensor configuration.'), { status: 400, code: 'OVERVIEW_CONFIG_INVALID' });
}

function probePair(value, terrariumId) {
  if (!object(value) || Object.keys(value).length !== 2 ||
      value.terrarium !== terrariumId || typeof value.terrarium !== 'string' || !value.terrarium ||
      typeof value.label !== 'string' || !value.label.trim() || value.label.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(value.label)) invalid();
  return { terrarium: value.terrarium, label: value.label };
}

// The surrounding config remains an open merge contract. The keeper explicitly confirms
// comparable placement by choosing mean members; names/purpose text are never interpreted.
function validateOverviewSensor(value, terrariumId) {
  if (!object(value) || !['named', 'mean'].includes(value.mode) || !Object.hasOwn(value, 'selectedProbe') ||
      Object.keys(value).some(key => !['mode', 'selectedProbe', 'meanProbes'].includes(key))) invalid();
  const meanProbes = value.meanProbes === undefined ? [] : value.meanProbes;
  if (!Array.isArray(meanProbes) || meanProbes.length > 64 || (value.mode === 'mean' && !meanProbes.length)) invalid();
  const pairs = meanProbes.map(pair => probePair(pair, terrariumId));
  if (new Set(pairs.map(pair => pair.label)).size !== pairs.length) invalid();
  return { mode: value.mode, selectedProbe: value.selectedProbe === null ? null : probePair(value.selectedProbe, terrariumId), meanProbes: pairs };
}

function overviewSensorSummaryKey(selection) {
  if (!selection || selection.mode !== 'mean' || !Array.isArray(selection.meanProbes)) invalid();
  const normalized = validateOverviewSensor({ mode: selection.mode, selectedProbe: selection.selectedProbe ?? null,
    meanProbes: selection.meanProbes }, selection.meanProbes[0]?.terrarium);
  const canonical = JSON.stringify([OVERVIEW_SENSOR_SUMMARY_VERSION, OVERVIEW_SENSOR_SUMMARY_METHOD,
    normalized.mode, normalized.meanProbes]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

const METRICS = {
  temperature: { field: 'temperature_c', unit: 'temp_c', units: ['C', '°C', 'celsius'], min: -40, max: 85 },
  humidity: { field: 'humidity_pct', unit: 'humidity_pct', units: ['%', 'pct', 'percent'], min: 0, max: 100 }
};

function exclusion(probe, metric) {
  if (!probe) return 'missing_probe';
  if (probe.role === 'reference') return 'reference';
  if (probe.heater_active) return 'heater_active';
  if (probe.fault_reported) return 'reported_fault';
  if (['unmapped', 'ambiguous', 'incompatible'].includes(probe.metadata_status)) return 'metadata_unavailable';
  if (probe.freshness !== 'fresh') return probe.freshness === 'stale' ? 'stale' : 'timestamp_unavailable';
  const unit = probe.units?.[metric.unit];
  if (unit != null && !metric.units.includes(unit)) return 'incompatible_unit';
  const value = probe[metric.field];
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'missing_reading';
  if (value < metric.min || value > metric.max) return 'out_of_range';
  return null;
}

function meanMetric(pairs, probes, name, sourceStatus, excluded, baskingSet) {
  const metric = METRICS[name], eligible = [];
  for (const pair of pairs) {
    const matches = probes.filter(probe => probe.recorded_label === pair.label);
    const reason = baskingSet.has(pair.label) ? 'basking_probe_excluded' :
      sourceStatus === 'unavailable' ? 'source_unavailable' : matches.length > 1 ? 'ambiguous_probe' : exclusion(matches[0], metric);
    if (reason) excluded.push({ ...pair, metric: name, reason });
    else eligible.push({ pair, value: matches[0][metric.field] });
  }
  // Stable ties follow the keeper's saved order, never mux/logical identity.
  const sorted = [...eligible].sort((a, b) => a.value - b.value);
  const count = eligible.length, expected = pairs.length;
  return {
    value: count ? eligible.reduce((sum, item) => sum + item.value, 0) / count : null,
    stats: { count, expected, min: count ? sorted[0].value : null, max: count ? sorted[count - 1].value : null,
      min_probe: count ? sorted[0].pair : null, max_probe: count ? sorted[count - 1].pair : null,
      status: count === 0 ? 'unavailable' : count === expected ? 'available' : 'partial' }
  };
}

function selectedMean(selection, sensors, probes, baskingSet) {
  const excluded = [];
  const temperature = meanMetric(selection.meanProbes, probes, 'temperature', sensors.status, excluded, baskingSet);
  const humidity = meanMetric(selection.meanProbes, probes, 'humidity', sensors.status, excluded, baskingSet);
  const statuses = [temperature.stats.status, humidity.stats.status];
  const status = statuses.every(value => value === 'available') ? 'available' : statuses.every(value => value === 'unavailable') ? 'unavailable' : 'partial';
  return { status, probe: null, mean: { temperature_c: temperature.value, humidity_pct: humidity.value,
    temperature: temperature.stats, humidity: humidity.stats, excluded } };
}

function overviewSensorSelection(config, sensors, terrariumId, baskingProbes = []) {
  const selection = validateOverviewSensor(config.overviewSensor === undefined ? { mode: 'named', selectedProbe: null } : config.overviewSensor, terrariumId);
  const probes = sensors.probes || [];
  const common = { mode: selection.mode, selected_probe: selection.selectedProbe, mean_probes: selection.meanProbes };
  const baskingSet = baskingLabelSet(baskingProbes, terrariumId);
  if (selection.mode === 'mean') return { ...common, summary_key: overviewSensorSummaryKey(selection), ...selectedMean(selection, sensors, probes, baskingSet) };
  if (selection.selectedProbe && baskingSet.has(selection.selectedProbe.label)) {
    return { ...common, status: 'unavailable', probe: null, mean: null, error: { code: 'OVERVIEW_PROBE_BASKING' }, reason: 'selected_probe_is_basking' };
  }
  const matches = selection.selectedProbe === null ? probes.filter(item => !baskingSet.has(item.recorded_label)).slice(0, 1) : probes.filter(item => item.recorded_label === selection.selectedProbe.label);
  if (selection.selectedProbe === null && probes.length && !matches.length && sensors.status === 'available') {
    return { ...common, status: 'unavailable', probe: null, mean: null, reason: 'selected_probe_is_basking' };
  }
  if (matches.length > 1) return { ...common, status: 'unavailable', probe: null, mean: null, error: { code: 'OVERVIEW_PROBE_AMBIGUOUS' } };
  const probe = matches[0];
  return { ...common,
    status: sensors.status === 'available' ? (probe ? probe.freshness : 'missing') : sensors.status,
    probe: probe || null, mean: null };
}

module.exports = { validateOverviewSensor, overviewSensorSummaryKey, overviewSensorSelection,
  OVERVIEW_SENSOR_SUMMARY_METHOD, OVERVIEW_SENSOR_SUMMARY_VERSION };
