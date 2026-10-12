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

module.exports = { sensorEvidenceTime };
