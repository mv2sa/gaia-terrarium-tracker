'use strict';

// Require a real calendar date and an explicit offset, not Date.parse's rollovers
// or host-local interpretation. Evidence clocks allow at most five minutes of skew.
function sensorEvidenceTime(value, now, maxAge) {
  if (value === null || value === undefined || value === '') return { freshness: 'unknown', observed_at: null };
  const match = typeof value === 'string' && /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  const day = match ? Date.parse(`${match[1]}T00:00:00Z`) : NaN;
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== match[1]) return { freshness: 'invalid', observed_at: null };
  const ms = Date.parse(value);
  if (ms < 0 || ms > now + 300000) return { freshness: 'invalid', observed_at: null };
  return { freshness: now - ms <= maxAge ? 'fresh' : 'stale', observed_at: new Date(ms).toISOString() };
}

// A failed acquisition has no reading time. In a mixed live feed, missing
// clocks stay unknown; older logged feeds can still use the shared clock.
function probeClock(feed, readings = Object.values(feed?.readings || {})) {
  const individual = ['live', 'cycling'].includes(feed?.mode) && (
    readings.some(r => r && Object.hasOwn(r, 'timestamp')) ||
    Array.isArray(feed.probe_series) && feed.probe_series.some(d => d && (Object.hasOwn(d, 'timestamp') || Object.hasOwn(d, 'observed_at')))
  );
  return (reading, descriptor) => {
    if (!Number.isFinite(reading?.temp_c) && !Number.isFinite(reading?.humidity_pct)) return null;
    if (Object.hasOwn(reading, 'timestamp')) return reading.timestamp;
    if (descriptor && Object.hasOwn(descriptor, 'timestamp')) return descriptor.timestamp;
    if (descriptor && Object.hasOwn(descriptor, 'observed_at')) return descriptor.observed_at;
    return individual ? null : feed?.timestamp;
  };
}

module.exports = { sensorEvidenceTime, probeClock };
