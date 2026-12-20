'use strict';

const { sensorEvidenceTime } = require('./sensor-evidence-time');

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const text = value => typeof value === 'string' ? value : null;

function probeMetadata(data, desc, reading) {
  const sources = [data, desc, reading].filter(object);
  const metadata = {};
  if (sources.some(source => source.role === 'reference')) metadata.role = 'reference';
  // The dry-down cycle marker (`mode: 'cycling'`) preserves the last VALID pre-heater readings, so
  // the heater flag must not exclude them from means. `heater_active` is only meaningful as an
  // exclusion signal for readings actually captured while the heater was energized.
  if (data?.mode !== 'cycling' && sources.some(source => Object.hasOwn(source, 'heater_active'))) {
    metadata.heater_active = sources.some(source => Boolean(source.heater_active));
  }
  if (sources.some(source => Object.hasOwn(source, 'fault') || Object.hasOwn(source, 'fault_code'))) {
    metadata.fault_reported = sources.some(source => Boolean(source.fault || source.fault_code));
  }
  // No unit declaration means the canonical temp_c/humidity_pct contract applies.
  // A contradictory explicit declaration is preserved only as a sanitized incompatibility.
  const units = {};
  for (const [key, accepted] of [['temp_c', ['C', '°C', 'celsius']], ['humidity_pct', ['%', 'pct', 'percent']]]) {
    if (sources.some(source => source.units?.[key] != null && !accepted.includes(source.units[key]))) units[key] = 'incompatible';
  }
  if (Object.keys(units).length) metadata.units = units;
  return metadata;
}

function freshness(value, now, maxAge, basis, numeric = false) {
  if (!numeric) return { ...sensorEvidenceTime(value, now, maxAge), timestamp_basis: basis };
  const ms = finite(value);
  if (value === null || value === undefined || value === '') return { freshness: 'unknown', observed_at: null, timestamp_basis: basis };
  if (!Number.isFinite(ms) || ms < 0 || ms > 8640000000000000 || ms > now + 300000) return { freshness: 'invalid', observed_at: null, timestamp_basis: basis };
  return { freshness: now - ms <= maxAge ? 'fresh' : 'stale', observed_at: new Date(ms).toISOString(), timestamp_basis: basis };
}

function readingTime(mode, timestamp, now) {
  const evidence = freshness(timestamp, now, 1800000, 'source_payload');
  if (evidence.freshness !== 'fresh') return { ...evidence, live_basis: 'offline' };
  const live = mode === 'live' && now - Date.parse(evidence.observed_at) <= 120000;
  return { ...evidence, live_basis: mode === 'cycling' ? 'cycling' : live ? 'live' : 'logged' };
}

function requiresProbeTime(data) {
  // Legacy feeds without a mode date the sample as a whole, with optional
  // per-probe overrides. They can establish a logged reading, never Live.
  // In mixed live/cycling samples an undated probe cannot borrow the feed time.
  return (data.mode === 'live' || data.mode === 'cycling') &&
    Object.values(data.readings || {}).some(r => object(r) && Object.hasOwn(r, 'timestamp'));
}

function sensorChannel(data, now) {
  if (!object(data) || data.contract_version !== 'sensor-telemetry-v2' || !Array.isArray(data.probe_series) || !object(data.readings)) throw new Error('Invalid sensor adapter');
  const individualTimes = requiresProbeTime(data);
  const ids = new Set();
  const probes = data.probe_series.map(desc => {
    if (!object(desc) || typeof desc.series_id !== 'string' || !desc.series_id || ids.has(desc.series_id)) throw new Error('Invalid probe descriptor');
    ids.add(desc.series_id);
    const reading = Object.hasOwn(data.readings, desc.series_id) ? data.readings[desc.series_id] : null;
    if (reading !== null && !object(reading)) throw new Error('Invalid probe reading');
    const timestamp = individualTimes || !reading || Object.hasOwn(reading, 'timestamp') ? reading?.timestamp : data.timestamp;
    return { series_id: desc.series_id, label: text(desc.name) || text(desc.recorded_label), purpose: text(desc.purpose), recorded_label: text(desc.recorded_label),
      metadata_status: text(desc.metadata_status), temperature_c: finite(reading?.temp_c), humidity_pct: finite(reading?.humidity_pct),
      ...probeMetadata(data, desc, reading),
      ...readingTime(data.mode, timestamp, now) };
  });
  return { status: probes.length ? 'available' : 'missing', source: 'pi_latest', checked_at: new Date(now).toISOString(), contract_version: 'sensor-telemetry-v2',
    ...readingTime(data.mode, data.timestamp, now), probes };
}

function targetChannel(data) {
  if (data === null) return { status: 'missing', source: 'saved_baseline', values: null };
  if (!object(data)) throw new Error('Invalid target adapter');
  const values = {};
  for (const key of ['temperature_day', 'temperature_night', 'temperature_basking', 'humidity_day', 'humidity_night']) {
    const units = key.startsWith('temperature') ? ['min_c', 'max_c'] : ['min_pct', 'max_pct'];
    const range = data[key];
    values[key] = Object.fromEntries(units.map(unit => [unit, finite(range?.[unit])]));
  }
  return { status: Object.values(values).some(range => Object.values(range).some(value => value !== null)) ? 'available' : 'missing', source: 'saved_baseline', values };
}

function cameraChannel(data, now) {
  if (!object(data) || !['available', 'missing', 'not_configured', 'unavailable'].includes(data.status)) throw new Error('Invalid camera adapter');
  const time = freshness(data.status === 'available' ? data.mtimeMs : null, now, 86400000, 'filesystem_mtime', true);
  return { status: data.status, checked_at: new Date(now).toISOString(), source_time: time.observed_at, ...time };
}

function mediaChannel(data) {
  if (!object(data)) throw new Error('Invalid media adapter');
  const url = value => typeof value === 'string' && /^\/api\//.test(value) && !/[\\\r\n]/.test(value) ? value : null;
  const originalUrl = url(data.originalUrl);
  const thumbnailUrl = url(data.thumbnailUrl);
  return { id: text(data.id), original_url: originalUrl, thumbnail_url: thumbnailUrl,
    original_status: originalUrl ? 'available' : 'unavailable', thumbnail_status: thumbnailUrl ? 'available' : 'unavailable' };
}

module.exports = { sensorChannel, probeMetadata, requiresProbeTime, targetChannel, cameraChannel, mediaChannel };
