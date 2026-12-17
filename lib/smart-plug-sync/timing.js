'use strict';

const { canonicalizeEntry } = require('../environment-events');
const { civilDate, civilDateAdd, isValidIanaTimezone, zonedWallTimeToInstant } = require('../trend-window');
const {
  HARDWARE_ID_RE, HARDWARE_TYPES, TRIGGER_METRICS, TRIGGER_DIRECTIONS, TRIGGER_PRECEDENCES,
  TRIGGER_ID_RE, isTriggerCapableType
} = require('../hardware-cards');

const cache = new Map();
const validClock = value => typeof value === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value.trim());
const strictClock = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const SMART_PLUG_TARGETS = Object.freeze(['main_lights', 'uvb_lights', 'fogger', 'mist_king', 'ventilation']);
const HARDWARE_TARGET_PREFIX = 'hardware:';
const MAX_REGISTERED_PLUGS = 20;

function parseHardwareTarget(target) {
  if (typeof target !== 'string' || !target.startsWith(HARDWARE_TARGET_PREFIX)) return null;
  const cardId = target.slice(HARDWARE_TARGET_PREFIX.length);
  return HARDWARE_ID_RE.test(cardId) ? cardId : null;
}

const isHardwareTarget = target => parseHardwareTarget(target) !== null;
const isValidTarget = target => SMART_PLUG_TARGETS.includes(target) || isHardwareTarget(target);

function validIntervals(intervals) {
  if (!Array.isArray(intervals) || intervals.length < 1 || intervals.length > 10) return false;
  const endpoints = new Set(), segments = [];
  for (const interval of intervals) {
    if (!interval || !strictClock(interval.start || '') || !strictClock(interval.end || '')) return false;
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

function validTriggerRule(rule, maxDurationCap = 1800) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return false;
  if (typeof rule.id !== 'string' || !TRIGGER_ID_RE.test(rule.id)) return false;
  if (typeof rule.sensor_label !== 'string' || !rule.sensor_label.trim() ||
      rule.sensor_label.trim() !== rule.sensor_label || rule.sensor_label.length > 80 ||
      /[\x00-\x1f\x7f]/.test(rule.sensor_label)) return false;
  if (!TRIGGER_METRICS.includes(rule.metric) || !TRIGGER_DIRECTIONS.includes(rule.direction)) return false;
  if (typeof rule.threshold !== 'number' || !Number.isFinite(rule.threshold)) return false;
  if (rule.metric === 'temperature_c' && (rule.threshold < -10 || rule.threshold > 60)) return false;
  if (rule.metric === 'humidity_pct' && (rule.threshold < 0 || rule.threshold > 100)) return false;
  if (typeof rule.release_deadband !== 'number' || !Number.isFinite(rule.release_deadband)) return false;
  if (rule.metric === 'temperature_c' && (rule.release_deadband < 0.2 || rule.release_deadband > 15)) return false;
  if (rule.metric === 'humidity_pct' && (rule.release_deadband < 1 || rule.release_deadband > 40)) return false;
  if (!Number.isInteger(rule.max_duration_sec) || rule.max_duration_sec < 1 || rule.max_duration_sec > maxDurationCap) return false;
  if (!Number.isInteger(rule.cooldown_sec) || rule.cooldown_sec < 60 || rule.cooldown_sec > 86400) return false;
  if (!Number.isInteger(rule.max_runs_per_24h) || rule.max_runs_per_24h < 1 || rule.max_runs_per_24h > 48) return false;
  const stale = rule.max_stale_sec === undefined ? 600 : rule.max_stale_sec;
  if (!Number.isInteger(stale) || stale < 60 || stale > 3600) return false;
  return true;
}

function validTriggers(triggers, maxDurationCap = 1800) {
  if (!Array.isArray(triggers) || triggers.length < 1 || triggers.length > 4) return false;
  const ids = new Set();
  for (const rule of triggers) {
    if (!validTriggerRule(rule, maxDurationCap) || ids.has(rule.id)) return false;
    ids.add(rule.id);
  }
  return true;
}

function canonicalTriggerRule(rule) {
  return {
    id: rule.id,
    sensor_label: rule.sensor_label.trim(),
    metric: rule.metric,
    direction: rule.direction,
    threshold: rule.threshold,
    release_deadband: rule.release_deadband,
    max_duration_sec: rule.max_duration_sec,
    cooldown_sec: rule.cooldown_sec,
    max_runs_per_24h: rule.max_runs_per_24h,
    max_stale_sec: rule.max_stale_sec === undefined ? 600 : rule.max_stale_sec
  };
}

function findHardwareCard(baseline, cardId) {
  if (!Array.isArray(baseline?.hardware)) return null;
  const matches = baseline.hardware.filter(card => card && typeof card === 'object' && card.id === cardId);
  return matches.length === 1 ? matches[0] : null;
}

function projectHardwareTimers(timers, timezone, nowMs) {
  if (!Array.isArray(timers) || timers.length < 1 || timers.length > 10) return null;
  if (typeof timezone !== 'string' || !timezone.trim() || timezone !== timezone.trim() ||
      !isValidIanaTimezone(timezone) || !Number.isFinite(nowMs)) return null;
  try {
    const year = Number(civilDate(nowMs, timezone)?.slice(0, 4));
    if (!Number.isInteger(year) || year < 1970 || year > 9997) return null;
    const intervals = [];
    for (const raw of timers) {
      if (!raw || typeof raw !== 'object' || !strictClock(raw.start_time || '') || !strictClock(raw.end_time || '')) return null;
      if (raw.start_time === raw.end_time || !safeClock(raw.start_time, timezone, year) || !safeClock(raw.end_time, timezone, year)) return null;
      intervals.push({ start: raw.start_time, end: raw.end_time });
    }
    if (!validIntervals(intervals)) return null;
    intervals.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
    return { intervals, timezone };
  } catch (_) { return null; }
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
  const cardId = parseHardwareTarget(target);
  if (cardId) {
    const card = findHardwareCard(baseline, cardId);
    if (!card || !Object.hasOwn(HARDWARE_TYPES, card.type) || card.mode !== 'timer') return null;
    return projectHardwareTimers(card.timers, timezone, nowMs);
  }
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

function projectTargetDesired(baseline, target, timezone, nowMs) {
  if (!isValidTarget(target)) return null;
  const cardId = parseHardwareTarget(target);
  if (!cardId) {
    const schedule = projectTargetSchedule(baseline, target, timezone, nowMs);
    return schedule ? { kind: 'schedule', ...schedule } : null;
  }
  const card = findHardwareCard(baseline, cardId);
  if (!card || !Object.hasOwn(HARDWARE_TYPES, card.type)) return null;
  const spec = HARDWARE_TYPES[card.type];
  if (card.mode === 'timer') {
    const schedule = projectHardwareTimers(card.timers, timezone, nowMs);
    return schedule ? { kind: 'schedule', ...schedule } : null;
  }
  if (card.mode === 'always_on') {
    return spec.baseModes.includes('always_on') ? { kind: 'steady' } : null;
  }
  if (!isTriggerCapableType(card.type)) return null;
  if (typeof timezone !== 'string' || !timezone.trim() || timezone !== timezone.trim() || !isValidIanaTimezone(timezone)) return null;
  if (!validTriggers(card.triggers, spec.maxTriggerDurationSec)) return null;
  const triggers = card.triggers.map(canonicalTriggerRule).sort((a, b) => a.id.localeCompare(b.id));
  if (card.mode === 'trigger') {
    return { kind: 'trigger', triggers, timezone };
  }
  if (card.mode === 'timer_and_trigger') {
    const schedule = projectHardwareTimers(card.timers, timezone, nowMs);
    if (!schedule) return null;
    const precedence = card.trigger_precedence || 'window_gated';
    if (!TRIGGER_PRECEDENCES.includes(precedence)) return null;
    return { kind: 'timer_and_trigger', intervals: schedule.intervals, triggers, precedence, timezone };
  }
  return null;
}

function sameIntervals(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((item, i) => item.start === b[i]?.start && item.end === b[i]?.end);
}

function sameTriggers(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((item, i) => JSON.stringify(canonicalTriggerRule(item)) === JSON.stringify(canonicalTriggerRule(b[i])));
}

function sameDesiredProjection(projected, desired) {
  if (!projected || !desired) return false;
  const pKind = projected.kind || 'schedule';
  const dKind = desired.kind || 'schedule';
  if (pKind !== dKind) return false;
  if (pKind === 'steady') return true;
  if (projected.timezone !== desired.timezone) return false;
  if (pKind === 'schedule') return sameIntervals(projected.intervals, desired.intervals);
  if (pKind === 'trigger') return sameTriggers(projected.triggers, desired.triggers);
  if (pKind === 'timer_and_trigger') {
    return projected.precedence === desired.precedence &&
      sameIntervals(projected.intervals, desired.intervals) &&
      sameTriggers(projected.triggers, desired.triggers);
  }
  return false;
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

function resolveScheduleWindow(intervals, timezone, nowMs) {
  if (!Array.isArray(intervals) || !intervals.length || typeof timezone !== 'string' || !timezone) {
    return { valid: false, inWindow: false, secondsUntilNextEdge: null };
  }
  let today;
  let local;
  try {
    today = civilDate(nowMs, timezone);
    local = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(nowMs));
  } catch (_) {
    return { valid: false, inWindow: false, secondsUntilNextEdge: null };
  }
  if (!today || !strictClock(local)) {
    return { valid: false, inWindow: false, secondsUntilNextEdge: null };
  }
  const days = [civilDateAdd(today, -1), today, civilDateAdd(today, 1)];
  let nextEdgeMs = Infinity;
  let previousEdgeMs = -Infinity;
  for (const { start, end } of intervals) {
    for (const clock of [start, end]) {
      for (const day of days) {
        const early = zonedWallTimeToInstant(day, clock, timezone);
        const late = zonedWallTimeToInstant(day, clock, timezone, { disambiguation: 'later' });
        if (!Number.isFinite(early) || early !== late) {
          return { valid: false, inWindow: false, secondsUntilNextEdge: null };
        }
        if (early > nowMs && early < nextEdgeMs) nextEdgeMs = early;
        if (early <= nowMs && early > previousEdgeMs) previousEdgeMs = early;
      }
    }
  }
  const clockMinutes = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const nowMin = clockMinutes(local);
  const inWindow = intervals.some(({ start, end }) => {
    const s = clockMinutes(start);
    const e = clockMinutes(end);
    return s < e ? (nowMin >= s && nowMin < e) : (nowMin >= s || nowMin < e);
  });
  const secondsUntilNextEdge = Number.isFinite(nextEdgeMs) ? Math.max(0, Math.floor((nextEdgeMs - nowMs) / 1000)) : null;
  return { valid: true, inWindow, secondsUntilNextEdge, secondsSinceEdge: Math.floor((nowMs - previousEdgeMs) / 1000) };
}

function targetHardwareType(baseline, target) {
  const cardId = parseHardwareTarget(target);
  if (!cardId) return null;
  const card = findHardwareCard(baseline, cardId);
  return card && Object.hasOwn(HARDWARE_TYPES, card.type) ? card.type : null;
}

module.exports = {
  MAX_REGISTERED_PLUGS,
  parseHardwareTarget,
  isHardwareTarget,
  isValidTarget,
  validIntervals,
  validTriggers,
  projectTargetSchedule,
  projectTargetDesired,
  sameDesiredProjection,
  resolveScheduleWindow,
  targetHardwareType,
  legacyFanRowKey
};
