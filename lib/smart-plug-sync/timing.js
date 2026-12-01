'use strict';

const { canonicalizeEntry } = require('../environment-events');
const { isValidIanaTimezone, civilDate, zonedWallTimeToInstant } = require('../trend-window');

const cache = new Map();
const validClock = value => typeof value === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value.trim());
// Check every civil date in the current and next calendar year. This is a bounded
// safety screen, not a claim about firmware DST behavior or future timezone rules.
function safeClock(time, timezone, year) {
  const key = `${timezone}|${year}|${time}`;
  if (cache.has(key)) return cache.get(key);
  let safe = true;
  for (let day = Date.UTC(year, 0, 1), end = Date.UTC(year + 2, 0, 1); day < end; day += 86400000) {
    const date = new Date(day).toISOString().slice(0, 10);
    const early = zonedWallTimeToInstant(date, time, timezone);
    const late = zonedWallTimeToInstant(date, time, timezone, { disambiguation: 'later' });
    if (!Number.isFinite(early) || early !== late) { safe = false; break; }
  }
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, safe);
  return safe;
}

function projectFanTiming(baseline, timingId, timezone, nowMs) {
  if (typeof timingId !== 'string' || !timingId || typeof timezone !== 'string' ||
      !timezone.trim() || timezone !== timezone.trim() || !isValidIanaTimezone(timezone) ||
      !Number.isFinite(nowMs)) return null;
  const rows = baseline?.schedules?.ventilation?.timer;
  if (!Array.isArray(rows)) return null;
  const matches = rows.filter(row => row && row.id === timingId);
  if (matches.length !== 1) return null;
  try {
    const raw = matches[0];
    if ((raw.start_time && !validClock(raw.start_time)) ||
        (raw.end_time && !validClock(raw.end_time)) ||
        (raw.timing_mode === 'wall_clock_end' && !validClock(raw.end_time))) return null;
    const row = canonicalizeEntry('fan', raw);
    if (row.action !== 'run' || row.max_intensity_pct <= 0 || row.timing_mode !== 'wall_clock_end' ||
        !row.start_time || !row.end_time || row.start_time === row.end_time) return null;
    const year = Number(civilDate(nowMs, timezone)?.slice(0, 4));
    if (!Number.isInteger(year) || year < 1970 || year > 9997 ||
        !safeClock(row.start_time, timezone, year) || !safeClock(row.end_time, timezone, year)) return null;
    return { start: row.start_time, end: row.end_time, timezone };
  } catch (_) { return null; }
}

module.exports = { projectFanTiming };
