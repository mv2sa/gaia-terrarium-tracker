export const SUMMARY_DAY_MS = 86400000;
export const SUMMARY_SOURCES = Object.freeze({
  server_sensor_authority: 'Recorded server sensor history',
  pi_sensor_history: 'Pi sensor history',
  restored_sensor_cache: 'Restored sensor cache · live history not used',
  demo_session_cache: 'Synthetic Demo sensor history',
  unavailable: 'Historical source unavailable'
});

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Arithmetic/serialization tolerance only; completeness below still requires exact supported time.
const close = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-8;
const samePair = (a, b) => a?.terrarium === b?.terrarium && a?.label === b?.label;
const validPair = (pair, id) => object(pair) && pair.terrarium === id && typeof pair.label === 'string'
  && pair.label.trim() && pair.label.length <= 200 && !/[\u0000-\u001f\u007f]/.test(pair.label);

export function summarySelection(selection, id) {
  const pairs = selection?.mean_probes;
  if (selection?.mode !== 'mean' || typeof selection.summary_key !== 'string' || !/^[a-f0-9]{64}$/.test(selection.summary_key) || !Array.isArray(pairs)
      || pairs.length < 1 || pairs.length > 64 || !pairs.every(pair => validPair(pair, id))
      || new Set(pairs.map(pair => pair.label)).size !== pairs.length) return null;
  return { id, key: selection.summary_key, pairs: pairs.map(({ terrarium, label }) => ({ terrarium, label })) };
}

function validMetric(metric, selection, name) {
  if (!object(metric)) return false;
  const { pairs } = selection;
  const low = name === 'temperature' ? -40 : 0, high = name === 'temperature' ? 85 : 100;
  const value = n => Number.isFinite(n) && n >= low && n <= high;
  const { contributors, excluded, count, expected, supported_ms: supported, expected_ms: duration } = metric;
  if (metric.unit !== (name === 'temperature' ? 'C' : '%RH') || !['available', 'partial', 'unavailable'].includes(metric.status)
      || !Number.isInteger(count) || count < 0 || count > pairs.length || expected !== pairs.length
      || duration !== expected * SUMMARY_DAY_MS || !Array.isArray(contributors) || contributors.length !== expected
      || !Array.isArray(excluded) || excluded.length !== expected - count) return false;
  if (!contributors.every((probe, index) => samePair(probe, pairs[index]) && Number.isFinite(probe.supported_ms)
      && probe.supported_ms >= 0 && probe.supported_ms <= SUMMARY_DAY_MS
      && close(probe.coverage_pct, probe.supported_ms / SUMMARY_DAY_MS * 100)
      && (probe.supported_ms > 0 ? value(probe.value) : probe.value === null))) return false;
  const included = contributors.filter(probe => probe.supported_ms > 0);
  const omitted = contributors.filter(probe => probe.supported_ms === 0);
  if (included.length !== count || !excluded.every((probe, index) => samePair(probe, omitted[index]))
      || !close(supported, contributors.reduce((sum, probe) => sum + probe.supported_ms, 0))
      || !close(metric.coverage_pct, supported / duration * 100)) return false;
  if (!count) return metric.status === 'unavailable' && metric.value === null && metric.min === null
    && metric.max === null && metric.min_probe === null && metric.max_probe === null;
  if (metric.status === 'unavailable' || !value(metric.value) || !value(metric.min) || !value(metric.max)
      || (metric.min > metric.value && !close(metric.min, metric.value))
      || (metric.value > metric.max && !close(metric.value, metric.max))
      || !close(metric.value, included.reduce((sum, probe) => sum + probe.value, 0) / count)) return false;
  const min = included.reduce((a, b) => b.value < a.value ? b : a);
  const max = included.reduce((a, b) => b.value > a.value ? b : a);
  return close(metric.min, min.value) && close(metric.max, max.value)
    && samePair(metric.min_probe, min) && samePair(metric.max_probe, max)
    && (metric.status !== 'available' || count === expected && supported === duration);
}

export function validateSensorSummary(data, selection, { demo = false } = {}) {
  if (!selection || !object(data) || data.contract_version !== 'overview-sensor-summary-v1'
      || data.method !== 'equal_probe_supported_time_means' || data.terrarium_id !== selection.id
      || data.selection_key !== selection.key || !Object.hasOwn(SUMMARY_SOURCES, data.source)
      || (data.source === 'demo_session_cache') !== demo && data.source !== 'unavailable') return null;
  const window = data.window;
  const instant = at => typeof at === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(at) && Number.isFinite(Date.parse(at));
  if (!object(window) || window.duration_ms !== SUMMARY_DAY_MS || !instant(window.start_at) || !instant(window.end_at)
      || Date.parse(window.end_at) - Date.parse(window.start_at) !== SUMMARY_DAY_MS
      || !validMetric(data.metrics?.temperature, selection, 'temperature')
      || !validMetric(data.metrics?.humidity, selection, 'humidity')) return null;
  const metrics = [data.metrics.temperature, data.metrics.humidity];
  const status = metrics.every(metric => metric.status === 'unavailable') ? 'unavailable'
    : metrics.every(metric => metric.status === 'available') ? 'available' : 'partial';
  return data.status === status && (data.source !== 'unavailable' || status === 'unavailable') ? data : null;
}
