'use strict';

const {
  resolveInstallationTimezone,
  civilDate,
  civilDateAdd,
  civilDateStartInstant,
  partsAt,
  zonedWallTimeToInstant
} = require('./trend-window');
const { resolvePhotoperiodIntervals } = require('./hardware-cards');

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function mean(arr) {
  const v = arr.filter(isFiniteNum);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

function quantileFromSorted(v, q) {
  if (!v.length) return null;
  const pos = (v.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return v[base + 1] !== undefined ? v[base] + rest * (v[base + 1] - v[base]) : v[base];
}

function quantile(arr, q) {
  const v = arr.filter(isFiniteNum).slice().sort((a, b) => a - b);
  return quantileFromSorted(v, q);
}

function median(arr) {
  return quantile(arr, 0.5);
}

function minOf(arr) {
  let min = null;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (isFiniteNum(v)) {
      if (min === null || v < min) {
        min = v;
      }
    }
  }
  return min;
}

function maxOf(arr) {
  let max = null;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (isFiniteNum(v)) {
      if (max === null || v > max) {
        max = v;
      }
    }
  }
  return max;
}

function round(v, n = 2) {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** n;
  return Math.round(v * f) / f;
}

function computePointStats(values) {
  const n = values.length;
  if (!n) {
    return { count: 0, mean: null, median: null, min: null, max: null, iqr: null };
  }
  const filtered = [];
  let sum = 0;
  let min = null;
  let max = null;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (isFiniteNum(v)) {
      filtered.push(v);
      sum += v;
      if (min === null || v < min) min = v;
      if (max === null || v > max) max = v;
    }
  }
  const fn = filtered.length;
  if (!fn) {
    return { count: 0, mean: null, median: null, min: null, max: null, iqr: null };
  }
  filtered.sort((a, b) => a - b);
  const q25 = quantileFromSorted(filtered, 0.25);
  const q50 = quantileFromSorted(filtered, 0.5);
  const q75 = quantileFromSorted(filtered, 0.75);
  return {
    count: n,
    mean: round(sum / fn, 2),
    median: round(q50, 2),
    min: round(min, 2),
    max: round(max, 2),
    iqr: fn >= 2 ? round(q75 - q25, 2) : null
  };
}

function parseTimeStringToMinutes(str) {
  if (typeof str !== 'string' || !str.trim()) return null;
  const match = str.trim().match(/^(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = match[2] !== undefined ? parseInt(match[2], 10) : 0;
  const ampm = match[4]?.toLowerCase();
  if (minutes < 0 || minutes > 59) return null;
  if (ampm) {
    if (hours < 1 || hours > 12) return null;
    hours = hours % 12;
    if (ampm === 'pm') hours += 12;
  } else {
    if (hours < 0 || hours > 23) return null;
  }
  return hours * 60 + minutes;
}

function formatMinutesToHHMM(totalMinutes) {
  const m = ((totalMinutes % 1440) + 1440) % 1440;
  const hours = Math.floor(m / 60);
  const mins = m % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

function normalizeMainLightsSchedule(scheduleInput) {
  let rawList = [];
  if (Array.isArray(scheduleInput)) {
    rawList = scheduleInput;
  } else if (scheduleInput && typeof scheduleInput === 'object') {
    if (Array.isArray(scheduleInput.hardware)) {
      const hwIntervals = resolvePhotoperiodIntervals(scheduleInput);
      if (hwIntervals && hwIntervals.length) {
        return {
          available: true,
          reason: null,
          entries: hwIntervals.map(iv => ({
            startMinutes: iv.start_min,
            endMinutes: iv.end_min === 1440 ? 0 : iv.end_min,
            durationMinutes: null,
            timingMode: 'wall_clock_end'
          }))
        };
      }
      return { available: false, reason: 'missing_schedule', entries: [] };
    }
    if (Array.isArray(scheduleInput.main_lights)) {
      rawList = scheduleInput.main_lights;
    } else if (scheduleInput.schedules && Array.isArray(scheduleInput.schedules.main_lights)) {
      rawList = scheduleInput.schedules.main_lights;
    }
  }
  if (!rawList.length) {
    return { available: false, reason: 'missing_schedule', entries: [] };
  }
  const entries = [];
  let pendingOn = null;
  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      return { available: false, reason: 'invalid_schedule', entries: [] };
    }
    const action = String(item.action || '').trim().toUpperCase();
    const startTimeStr = item.start_time || item.start || item.time;
    const endTimeStr = item.end_time || item.end;
    const durationMin = Number(item.duration_minutes);
    const startMin = parseTimeStringToMinutes(startTimeStr);
    const endMin = parseTimeStringToMinutes(endTimeStr);
    if (action === 'OFF') {
      if (startMin !== null && pendingOn !== null) {
        entries.push({ startMinutes: pendingOn.startMinutes, endMinutes: startMin, timingMode: 'wall_clock_end' });
        pendingOn = null;
      } else {
        return { available: false, reason: 'invalid_schedule', entries: [] };
      }
      continue;
    }
    if (action === 'ON' && endMin === null && !Number.isFinite(durationMin)) {
      if (startMin !== null && pendingOn === null) {
        pendingOn = { startMinutes: startMin };
      } else {
        return { available: false, reason: 'invalid_schedule', entries: [] };
      }
      continue;
    }
    if (startMin !== null && endMin !== null) {
      const timingMode = item.timing_mode === 'duration' ? 'duration' : 'wall_clock_end';
      entries.push({
        startMinutes: startMin,
        endMinutes: endMin,
        durationMinutes: timingMode === 'duration' && Number.isFinite(durationMin) && durationMin > 0
          ? durationMin
          : null,
        timingMode
      });
    } else if (startMin !== null && Number.isFinite(durationMin) && durationMin > 0) {
      entries.push({
        startMinutes: startMin,
        endMinutes: (startMin + durationMin) % 1440,
        durationMinutes: durationMin,
        timingMode: 'duration'
      });
    } else {
      return { available: false, reason: 'invalid_schedule', entries: [] };
    }
  }
  if (!entries.length || pendingOn !== null) {
    return { available: false, reason: 'invalid_schedule', entries: [] };
  }
  return { available: true, reason: null, entries };
}

function mergeIntervals(intervals) {
  const merged = [];
  for (const interval of intervals.slice().sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)) {
    const last = merged.at(-1);
    if (!last || interval.startMs > last.endMs) {
      merged.push({ startMs: interval.startMs, endMs: interval.endMs });
    } else {
      last.endMs = Math.max(last.endMs, interval.endMs);
    }
  }
  return merged;
}

function isLightsOnAt(timestampMs, intervals = []) {
  if (!intervals || intervals.length === 0) return false;
  if (intervals.length <= 4) {
    return intervals.some(interval => {
      const startMs = interval.start_ms ?? interval.startMs;
      const endMs = interval.end_ms ?? interval.endMs;
      return timestampMs >= startMs && timestampMs < endMs;
    });
  }
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const interval = intervals[mid];
    const startMs = interval.start_ms ?? interval.startMs;
    const endMs = interval.end_ms ?? interval.endMs;
    if (timestampMs < startMs) {
      high = mid - 1;
    } else if (timestampMs >= endMs) {
      low = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

function serializeIntervals(intervals) {
  return intervals.map(item => ({
    start_ms: item.startMs,
    end_ms: item.endMs,
    start_at: new Date(item.startMs).toISOString(),
    end_at: new Date(item.endMs).toISOString()
  }));
}

function availableExpandedSchedule(intervals, fullIntervals) {
  const expanded = { available: true, reason: null, intervals };
  Object.defineProperty(expanded, 'fullIntervals', {
    value: fullIntervals,
    enumerable: false
  });
  return expanded;
}

function expandMainLightsSchedule({ schedule, timezone, startMs, endMs }) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return { available: false, reason: 'invalid_window', intervals: [] };
  }
  if (Array.isArray(schedule) && Number.isFinite(schedule[0]?.start_ms ?? schedule[0]?.startMs)) {
    if (schedule.some(item => !item || typeof item !== 'object')) {
      return { available: false, reason: 'invalid_schedule', intervals: [] };
    }
    const rawIntervals = schedule
      .map(item => {
        const s = Number(item.start_ms ?? item.startMs);
        const e = Number(item.end_ms ?? item.endMs);
        return Number.isFinite(s) && Number.isFinite(e) && s < e ? { startMs: s, endMs: e } : null;
      })
      .filter(Boolean);
    const merged = mergeIntervals(rawIntervals);
    const clipped = merged
      .map(item => ({ startMs: Math.max(item.startMs, startMs), endMs: Math.min(item.endMs, endMs) }))
      .filter(item => item.startMs < item.endMs);
    return availableExpandedSchedule(serializeIntervals(clipped), serializeIntervals(merged));
  }
  const normalized = normalizeMainLightsSchedule(schedule);
  if (!normalized.available) {
    return { available: false, reason: normalized.reason, intervals: [] };
  }
  const tz = resolveInstallationTimezone(timezone);
  const startCivil = civilDate(startMs, tz);
  const endCivil = civilDate(endMs - 1, tz);
  const bufferedStartCivil = civilDateAdd(startCivil, -1);
  const bufferedEndCivil = civilDateAdd(endCivil, 1);
  const rawIntervals = [];
  let wallTimeUnresolvable = false;
  let curr = bufferedStartCivil;
  while (curr <= bufferedEndCivil) {
    for (const entry of normalized.entries) {
      const startTimeStr = formatMinutesToHHMM(entry.startMinutes);
      const t1 = zonedWallTimeToInstant(curr, startTimeStr, tz);
      let t2;
      let failedDate = curr;
      if (entry.timingMode === 'duration') {
        t2 = Number.isFinite(t1) ? t1 + entry.durationMinutes * 60000 : NaN;
      } else {
        const endTimeStr = formatMinutesToHHMM(entry.endMinutes);
        if (entry.startMinutes < entry.endMinutes) {
          t2 = zonedWallTimeToInstant(curr, endTimeStr, tz);
        } else {
          failedDate = civilDateAdd(curr, 1);
          t2 = zonedWallTimeToInstant(failedDate, endTimeStr, tz);
        }
      }
      const currInWindow = curr >= startCivil && curr <= endCivil;
      const endInWindow = failedDate >= startCivil && failedDate <= endCivil;
      if ((!Number.isFinite(t1) && currInWindow) || (!Number.isFinite(t2) && endInWindow)) {
        wallTimeUnresolvable = true;
      }
      if (Number.isFinite(t1) && Number.isFinite(t2) && t1 < t2) {
        rawIntervals.push({ startMs: t1, endMs: t2 });
      }
    }
    curr = civilDateAdd(curr, 1);
  }
  if (wallTimeUnresolvable) {
    return { available: false, reason: 'wall_time_unresolvable', intervals: [] };
  }
  const merged = mergeIntervals(rawIntervals);
  const clipped = merged
    .map(item => ({ startMs: Math.max(item.startMs, startMs), endMs: Math.min(item.endMs, endMs) }))
    .filter(item => item.startMs < item.endMs);
  return availableExpandedSchedule(serializeIntervals(clipped), serializeIntervals(merged));
}

function findHourBoundaries(startMs, endMs, timezone) {
  const boundaries = [];
  let curr = startMs;
  while (curr < endMs) {
    const parts = partsAt(curr, timezone);
    const m = Number(parts.minute);
    const s = Number(parts.second);
    const ms = curr % 1000;
    const remaining = 3600000 - (m * 60000 + s * 1000 + ms);
    const nextBoundary = curr + remaining;
    if (nextBoundary < endMs) {
      boundaries.push(nextBoundary);
      curr = nextBoundary;
    } else {
      break;
    }
  }
  return boundaries;
}

function* splitIntervalsByBoundariesSteps({ supportedIntervals, dayIntervals = [], timezone, batchSize = 1000 } = {}) {
  const subIntervals = [];
  const intervals = Array.isArray(supportedIntervals) ? supportedIntervals : [];
  for (let i = 0; i < intervals.length; i++) {
    const interval = intervals[i];
    const s = interval.startMs;
    const e = interval.endMs;
    const val = interval.value;
    const cuts = new Set();
    for (const d of dayIntervals) {
      if (d.start_ms > s && d.start_ms < e) cuts.add(d.start_ms);
      if (d.end_ms > s && d.end_ms < e) cuts.add(d.end_ms);
    }
    const hourCuts = findHourBoundaries(s, e, timezone);
    for (const h of hourCuts) cuts.add(h);
    const sortedCuts = Array.from(cuts).sort((a, b) => a - b);
    let cur = s;
    for (const cut of sortedCuts) {
      const mid = (cur + cut) / 2;
      const isDay = isLightsOnAt(mid, dayIntervals);
      const localHour = Number(partsAt(mid, timezone).hour);
      subIntervals.push({
        startMs: cur,
        endMs: cut,
        durationMs: cut - cur,
        value: val,
        isDay,
        localHour
      });
      cur = cut;
    }
    const mid = (cur + e) / 2;
    const isDay = isLightsOnAt(mid, dayIntervals);
    const localHour = Number(partsAt(mid, timezone).hour);
    subIntervals.push({
      startMs: cur,
      endMs: e,
      durationMs: e - cur,
      value: val,
      isDay,
      localHour
    });
    if ((i + 1) % batchSize === 0) yield;
  }
  yield;
  return subIntervals;
}

function splitIntervalsByBoundaries(args) {
  const gen = splitIntervalsByBoundariesSteps(args);
  let res = gen.next();
  while (!res.done) res = gen.next();
  return res.value;
}

async function splitIntervalsByBoundariesAsync(args = {}) {
  const yieldFn = args?.yieldEventLoop || args?.yieldFn;
  const batchSize = args?.batchSize || 1000;
  const gen = splitIntervalsByBoundariesSteps({ ...args, batchSize });
  let res = gen.next();
  while (!res.done) {
    if (typeof yieldFn === 'function') await yieldFn();
    res = gen.next();
  }
  return res.value;
}

const TEMPERATURE_BAND_KEYS = ['lt_20', 'from_20_to_22', 'from_22_to_24', 'from_24_to_27', 'from_27_to_29', 'gt_29'];
const TEMPERATURE_BAND_LABELS = {
  lt_20: '<20°C',
  from_20_to_22: '20-<22°C',
  from_22_to_24: '22-<24°C',
  from_24_to_27: '24-<27°C',
  from_27_to_29: '27-29°C',
  gt_29: '>29°C'
};

function getTemperatureBandKey(v) {
  if (v < 20.0) return 'lt_20';
  if (v < 22.0) return 'from_20_to_22';
  if (v < 24.0) return 'from_22_to_24';
  if (v < 27.0) return 'from_24_to_27';
  if (v <= 29.0) return 'from_27_to_29';
  return 'gt_29';
}

function listWindowCivilDates(startMs, endMs, timezone) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) {
    return [];
  }
  const tz = resolveInstallationTimezone(timezone);
  const startCivil = civilDate(startMs, tz);
  const endCivil = civilDate(endMs - 1, tz);
  const dates = [];
  let curr = startCivil;
  while (curr <= endCivil) {
    dates.push(curr);
    curr = civilDateAdd(curr, 1);
  }
  return dates;
}

function resolveLocalDateBounds(dateStr, timezone) {
  const tz = resolveInstallationTimezone(timezone);
  const startMs = civilDateStartInstant(dateStr, tz);
  const nextDate = civilDateAdd(dateStr, 1);
  const endMs = civilDateStartInstant(nextDate, tz);
  return {
    date: dateStr,
    startMs,
    endMs,
    durationMs: endMs - startMs
  };
}

function computePhaseTemperatureBands({
  subIntervals = [],
  scheduleAvailable = false,
  scheduleReason = null,
  durationAvailable = false,
  durationReason = null,
  totalDayMs = 0,
  totalNightMs = 0
} = {}) {
  if (!scheduleAvailable) {
    const unavail = { available: false, reason: scheduleReason || 'schedule_unavailable' };
    return { lights_on: unavail, lights_off: unavail, day: unavail, night: unavail };
  }
  if (!durationAvailable) {
    const unavail = { available: false, reason: durationReason || 'duration_unavailable' };
    return { lights_on: unavail, lights_off: unavail, day: unavail, night: unavail };
  }

  function computeSinglePhase(phaseSubs, totalPhaseMs) {
    const knownMs = phaseSubs.reduce((sum, item) => sum + item.durationMs, 0);
    if (knownMs === 0) {
      return {
        available: false,
        reason: 'no_covered_duration',
        bands: null,
        covered_duration_ms: 0,
        covered_duration_hours: 0,
        coverage_pct: totalPhaseMs > 0 ? 0 : null
      };
    }
    const bandTotals = {
      lt_20: 0,
      from_20_to_22: 0,
      from_22_to_24: 0,
      from_24_to_27: 0,
      from_27_to_29: 0,
      gt_29: 0
    };
    for (const item of phaseSubs) {
      const key = getTemperatureBandKey(item.value);
      bandTotals[key] += item.durationMs;
    }
    const bands = {};
    for (const key of TEMPERATURE_BAND_KEYS) {
      const ms = bandTotals[key];
      bands[key] = {
        label: TEMPERATURE_BAND_LABELS[key],
        duration_ms: ms,
        duration_hours: round(ms / 3600000, 2),
        pct: round((ms / knownMs) * 100, 1)
      };
    }
    return {
      available: true,
      reason: null,
      covered_duration_ms: knownMs,
      covered_duration_hours: round(knownMs / 3600000, 2),
      coverage_pct: totalPhaseMs > 0 ? round((knownMs / totalPhaseMs) * 100, 2) : null,
      bands
    };
  }

  const daySub = subIntervals.filter(item => item.isDay);
  const nightSub = subIntervals.filter(item => !item.isDay);

  const lightsOn = computeSinglePhase(daySub, totalDayMs);
  const lightsOff = computeSinglePhase(nightSub, totalNightMs);

  return {
    lights_on: lightsOn,
    lights_off: lightsOff,
    day: lightsOn,
    night: lightsOff
  };
}

function findSubIntervalsInRange(subIntervals, startMs, endMs) {
  if (!Array.isArray(subIntervals) || subIntervals.length === 0) return [];
  let low = 0;
  let high = subIntervals.length - 1;
  let startIdx = subIntervals.length;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (subIntervals[mid].endMs > startMs) {
      startIdx = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  const matching = [];
  for (let i = startIdx; i < subIntervals.length; i++) {
    const sub = subIntervals[i];
    if (sub.startMs >= endMs) break;
    matching.push(sub);
  }
  return matching;
}

function evaluateWarmOpportunityDate({ dateStr, tz, wStart, wEnd, dayIntervals, subIntervals }) {
  const dayBounds = resolveLocalDateBounds(dateStr, tz);
  const rawIntervalsForDate = [];
  for (const dayInterval of dayIntervals) {
    const pStart = Math.max(dayInterval.start_ms, dayBounds.startMs, wStart);
    const pEnd = Math.min(dayInterval.end_ms, dayBounds.endMs, wEnd);
    if (pStart < pEnd) {
      rawIntervalsForDate.push({ startMs: pStart, endMs: pEnd });
    }
  }
  const mergedIntervalsForDate = mergeIntervals(rawIntervalsForDate);
  if (!mergedIntervalsForDate.length) {
    return null;
  }

  let scheduledMs = 0;
  let coveredMs = 0;
  let ge24Ms = 0;
  let gt29Ms = 0;

  for (const interval of mergedIntervalsForDate) {
    const pStart = interval.startMs;
    const pEnd = interval.endMs;
    scheduledMs += (pEnd - pStart);

    const candidateSubs = findSubIntervalsInRange(subIntervals, pStart, pEnd);
    for (const sub of candidateSubs) {
      if (sub.startMs < pEnd && sub.endMs > pStart) {
        const sStart = Math.max(sub.startMs, pStart);
        const sEnd = Math.min(sub.endMs, pEnd);
        const dur = sEnd - sStart;
        coveredMs += dur;
        if (sub.value >= 24.0) {
          ge24Ms += dur;
        }
        if (sub.value > 29.0) {
          gt29Ms += dur;
        }
      }
    }
  }

  return {
    date: dateStr,
    scheduled_duration_ms: scheduledMs,
    scheduled_duration_hours: round(scheduledMs / 3600000, 2),
    covered_duration_ms: coveredMs,
    covered_duration_hours: round(coveredMs / 3600000, 2),
    coverage_pct: round((coveredMs / scheduledMs) * 100, 2),
    has_covered_data: coveredMs > 0,
    hours_ge_24: round(ge24Ms / 3600000, 2),
    has_ge_24: ge24Ms > 0,
    hours_gt_29: round(gt29Ms / 3600000, 2),
    has_gt_29: gt29Ms > 0,
    intervals: mergedIntervalsForDate.map(i => ({
      start_ms: i.startMs,
      end_ms: i.endMs,
      start_at: new Date(i.startMs).toISOString(),
      end_at: new Date(i.endMs).toISOString()
    }))
  };
}

function* computeWarmOpportunityEvidenceSteps(options = {}, batchSize = 5) {
  const {
    subIntervals = [],
    window,
    dayIntervals = [],
    scheduleAvailable = false,
    scheduleReason = null,
    durationAvailable = false,
    durationReason = null,
    timezone
  } = options;
  if (window?.mode !== 'selected_period') {
    return undefined;
  }
  if (!scheduleAvailable) {
    return { available: false, reason: scheduleReason || 'schedule_unavailable' };
  }
  if (!durationAvailable) {
    return { available: false, reason: durationReason || 'duration_unavailable' };
  }

  const tz = resolveInstallationTimezone(timezone || window?.timezone);
  const wStart = (window?.is_clamped && window?.effective_start_date)
    ? civilDateStartInstant(window.effective_start_date, tz)
    : window.start_ms;
  const wEnd = window.end_ms;
  const civilDates = listWindowCivilDates(wStart, wEnd, tz);

  const dates = [];

  for (let i = 0; i < civilDates.length; i++) {
    const dateStr = civilDates[i];
    const entry = evaluateWarmOpportunityDate({ dateStr, tz, wStart, wEnd, dayIntervals, subIntervals });
    if (entry) {
      dates.push(entry);
    }
    if ((i + 1) % batchSize === 0) yield;
  }
  yield;

  if (!dates.length) {
    return { available: false, reason: 'no_light_dates' };
  }

  const expectedDates = dates.length;
  const coveredDates = dates.filter(d => d.has_covered_data);
  const coveredCount = coveredDates.length;
  const medianCoveragePct = coveredCount > 0 ? round(median(coveredDates.map(d => d.coverage_pct)), 1) : null;
  const datesWithGe24 = dates.filter(d => d.has_ge_24).length;
  const datesWithGt29 = dates.filter(d => d.has_gt_29).length;

  let medianHoursGe24 = null;
  let minHoursGe24 = null;
  let maxHoursGe24 = null;

  if (coveredCount > 0) {
    const ge24List = coveredDates.map(d => d.hours_ge_24);
    medianHoursGe24 = round(median(ge24List), 2);
    minHoursGe24 = round(Math.min(...ge24List), 2);
    maxHoursGe24 = round(Math.max(...ge24List), 2);
  }

  return {
    available: true,
    reason: null,
    expected_dates: expectedDates,
    covered_dates: coveredCount,
    median_coverage_pct: medianCoveragePct,
    dates_with_ge_24: datesWithGe24,
    median_hours_ge_24: medianHoursGe24,
    min_hours_ge_24: minHoursGe24,
    max_hours_ge_24: maxHoursGe24,
    dates_with_gt_29: datesWithGt29,
    dates,
    expected_periods: expectedDates,
    covered_periods: coveredCount,
    periods_with_ge_24: datesWithGe24,
    periods_with_gt_29: datesWithGt29,
    periods: dates
  };
}

function computeWarmOpportunityEvidence(options) {
  const gen = computeWarmOpportunityEvidenceSteps(options);
  let res = gen.next();
  while (!res.done) res = gen.next();
  return res.value;
}

async function computeWarmOpportunityEvidenceAsync(options = {}) {
  const yieldFn = options?.yieldEventLoop || options?.yieldFn;
  const batchSize = options?.batchSize || 5;
  const gen = computeWarmOpportunityEvidenceSteps(options, batchSize);
  let res = gen.next();
  while (!res.done) {
    if (typeof yieldFn === 'function') await yieldFn();
    res = gen.next();
  }
  return res.value;
}

module.exports = {
  isFiniteNum,
  mean,
  quantile,
  median,
  minOf,
  maxOf,
  round,
  computePointStats,
  parseTimeStringToMinutes,
  formatMinutesToHHMM,
  normalizeMainLightsSchedule,
  mergeIntervals,
  isLightsOnAt,
  expandMainLightsSchedule,
  findHourBoundaries,
  splitIntervalsByBoundaries,
  splitIntervalsByBoundariesAsync,
  TEMPERATURE_BAND_KEYS,
  TEMPERATURE_BAND_LABELS,
  getTemperatureBandKey,
  listWindowCivilDates,
  resolveLocalDateBounds,
  computePhaseTemperatureBands,
  computeWarmOpportunityEvidence,
  computeWarmOpportunityEvidenceAsync,
  findSubIntervalsInRange
};
