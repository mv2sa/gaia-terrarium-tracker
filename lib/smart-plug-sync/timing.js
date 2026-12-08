'use strict';

const { canonicalizeEntry } = require('../environment-events');
const { isValidIanaTimezone, civilDate, zonedWallTimeToInstant } = require('../trend-window');

const cache = new Map();
const validClock = value => typeof value === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value.trim());
const SMART_PLUG_TARGETS = Object.freeze(['main_lights', 'uvb_lights', 'fogger', 'mist_king', 'ventilation']);
const isValidTarget = target => SMART_PLUG_TARGETS.includes(target);

function validIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length < 1 || intervals.length > 10) return false;
  const endpoints = new Set(), segments = [];
  for (const interval of intervals) {
    if (!interval || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(interval.start || '') ||
        !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(interval.end || '')) return false;
    const minute = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const start = minute(interval.start), end = minute(interval.end);
    if (start === end || endpoints.has(start) || endpoints.has(end)) return false;
    endpoints.add(start); endpoints.add(end);
    const next = start < end ? [[start, end]] : [[start, 1440], [0, end]];
    for (const [a, b] of next) {
      if (segments.some(([c, d]) => a < d && c < b)) return false;
      segments.push([a, b]);
    }
  }
  return true;
}

function targetRows(baseline, target) {
  const schedules = baseline?.schedules;
  return {
    main_lights: [schedules?.main_lights, 'lights'],
    uvb_lights: [schedules?.uvb_lights?.timer, 'uvb'],
    fogger: [schedules?.fogger, 'fog'],
    mist_king: [schedules?.mist_king, 'mist'],
    ventilation: [schedules?.ventilation?.timer, 'fan']
  }[target];
}

function projectTargetSchedule(baseline, target, timezone, nowMs) {
  if (!isValidTarget(target) || typeof timezone !== 'string' || !timezone.trim() ||
      timezone !== timezone.trim() || !isValidIanaTimezone(timezone) || !Number.isFinite(nowMs)) return null;
  const [rows, system] = targetRows(baseline, target);
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 10) return null;
  try {
    const year = Number(civilDate(nowMs, timezone)?.slice(0, 4));
    if (!Number.isInteger(year) || year < 1970 || year > 9997) return null;
    const intervals = [];
    for (const raw of rows) {
      if (!raw || typeof raw !== 'object' ||
          (raw.start_time && !validClock(raw.start_time)) || (raw.end_time && !validClock(raw.end_time)) ||
          (raw.timing_mode === 'wall_clock_end' && !validClock(raw.end_time))) return null;
      const row = canonicalizeEntry(system, raw);
      if (row.action !== (system === 'lights' || system === 'uvb' ? 'ON' : 'run') ||
          (['lights', 'uvb', 'fan'].includes(system) && !(row.max_intensity_pct > 0)) ||
          row.timing_mode !== 'wall_clock_end' || !row.start_time || !row.end_time ||
          row.start_time === row.end_time || !safeClock(row.start_time, timezone, year) ||
          !safeClock(row.end_time, timezone, year)) return null;
      intervals.push({ start: row.start_time, end: row.end_time });
    }
    if (!validIntervals(intervals)) return null;
    intervals.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
    return { intervals, timezone };
  } catch (_) { return null; }
}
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

function legacyFanRowKey(baseline, timingId) {
  const rows = baseline?.schedules?.ventilation?.timer;
  if (typeof timingId !== 'string' || !timingId || !Array.isArray(rows)) return null;
  const matches = rows.filter(row => row && row.id === timingId);
  if (matches.length !== 1) return null;
  try {
    const raw = matches[0];
    if ((raw.start_time && !validClock(raw.start_time)) || (raw.end_time && !validClock(raw.end_time)) ||
        (raw.timing_mode === 'wall_clock_end' && !validClock(raw.end_time))) return null;
    const row = canonicalizeEntry('fan', raw);
    return JSON.stringify({ action: row.action, timing_mode: row.timing_mode, start_time: row.start_time,
      end_time: row.end_time, max_intensity_pct: row.max_intensity_pct });
  } catch (_) { return null; }
}

module.exports = { SMART_PLUG_TARGETS, isValidTarget, validIntervals, projectTargetSchedule, legacyFanRowKey };
