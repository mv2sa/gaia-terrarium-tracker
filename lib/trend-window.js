'use strict';

const TREND_RANGE_DAYS = Object.freeze({
  '1d': 1,
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
  '2y': 730
});

const TREND_COMPARISON_OPTIONS = Object.freeze({
  none: { label: 'None', offset: '', amount: 0, unit: 'day' },
  previous_day: { label: 'Previous day', offset: '-1d', amount: 1, unit: 'day' },
  previous_week: { label: 'Previous week', offset: '-1w', amount: 7, unit: 'day' },
  previous_month: { label: 'Previous month', offset: '-1mo', amount: 1, unit: 'month' },
  previous_3_months: { label: '3 months ago', offset: '-3mo', amount: 3, unit: 'month' },
  previous_6_months: { label: '6 months ago', offset: '-6mo', amount: 6, unit: 'month' },
  previous_year: { label: '1 year ago', offset: '-1y', amount: 1, unit: 'year' },
  previous_2_years: { label: '2 years ago', offset: '-2y', amount: 2, unit: 'year' }
});

const FORMATTER_CACHE_MAX = 64;
const formatterCache = new Map();
// Bind pure conversion functions once; Date construction stays clock-injectable.
const { UTC: dateUtc } = Date;
const toNumber = Number;
const toStringValue = String;

function getCachedFormatter(timezone) {
  let formatter = formatterCache.get(timezone);
  if (!formatter) {
    if (formatterCache.size >= FORMATTER_CACHE_MAX) {
      const firstKey = formatterCache.keys().next().value;
      formatterCache.delete(firstKey);
    }
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
    formatterCache.set(timezone, formatter);
  }
  return formatter;
}

function isValidIanaTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    getCachedFormatter(timezone.trim());
    return true;
  } catch (_) {
    return false;
  }
}

function resolveInstallationTimezone(timezone) {
  let candidate;
  if (timezone !== undefined && timezone !== null && timezone !== '') {
    candidate = toStringValue(timezone).trim();
  } else {
    const envTz = process.env.TZ && process.env.TZ !== 'undefined' ? toStringValue(process.env.TZ).trim() : '';
    candidate = envTz || 'Etc/UTC';
  }
  if (!isValidIanaTimezone(candidate)) {
    const error = new Error(`Invalid IANA timezone: "${candidate}"`);
    error.code = 'INVALID_TIMEZONE';
    throw error;
  }
  return candidate;
}

function normalizeRange(range) {
  const value = String(range || '30d').toLowerCase();
  if (value === '24h') return '1d';
  return Object.prototype.hasOwnProperty.call(TREND_RANGE_DAYS, value) ? value : '30d';
}

function rangeDays(range) {
  return TREND_RANGE_DAYS[normalizeRange(range)];
}

function parseDate(value) {
  if (value === null) return null;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split('-').map(toNumber);
  const date = new Date(dateUtc(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? value : undefined;
}

const OFFSET_CACHE_MAX = 32768;
const offsetCache = new Map();
const HOUR_MS = 3600000;
const MIN_FAST_MS = 0;
const MAX_FAST_MS = 253402300799999;

function rawPartsAt(date, timezone) {
  const formatter = getCachedFormatter(timezone);
  const parts = formatter.formatToParts(date);
  const out = {};
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.type !== 'literal') {
      out[part.type] = part.value;
    }
  }
  return out;
}

function computeUtcOffsetMs(p, t) {
  const year = toNumber(p.year);
  const month = toNumber(p.month);
  const day = toNumber(p.day);
  const hour = toNumber(p.hour) % 24;
  const minute = toNumber(p.minute);
  const second = toNumber(p.second);
  const wallUtc = dateUtc(year, month - 1, day, hour, minute, second);
  const floorSecond = Math.floor(t / 1000) * 1000;
  return wallUtc - floorSecond;
}

function offsetFor(ms, timezone) {
  const bucket = Math.floor(ms / HOUR_MS);
  const key = `${timezone}\u0000${bucket}`;
  if (offsetCache.has(key)) {
    return offsetCache.get(key);
  }
  const start = bucket * HOUR_MS;
  const end = start + HOUR_MS - 1;
  const pStart = rawPartsAt(new Date(start), timezone);
  const pEnd = rawPartsAt(new Date(end), timezone);
  const a = computeUtcOffsetMs(pStart, start);
  const b = computeUtcOffsetMs(pEnd, end);
  const entry = a === b ? {
    offset: a,
    midnightHour: toNumber(pStart.hour) % 24 === 0 ? pStart.hour : undefined
  } : null;
  if (offsetCache.size >= OFFSET_CACHE_MAX) {
    const firstKey = offsetCache.keys().next().value;
    offsetCache.delete(firstKey);
  }
  offsetCache.set(key, entry);
  return entry;
}

function partsAt(milliseconds, timezone) {
  const tz = resolveInstallationTimezone(timezone);
  const date = new Date(toNumber(milliseconds instanceof Date ? milliseconds.getTime() : milliseconds));
  const ms = date.getTime();
  if (!Number.isFinite(ms) || ms < MIN_FAST_MS || ms > MAX_FAST_MS) {
    return rawPartsAt(date, tz);
  }
  const entry = offsetFor(ms, tz);
  if (entry === null) {
    return rawPartsAt(date, tz);
  }
  const d = new Date(ms + entry.offset);
  const utcH = d.getUTCHours();
  let hourStr;
  if (utcH === 0) {
    if (entry.midnightHour !== undefined) {
      hourStr = entry.midnightHour;
    } else {
      return rawPartsAt(date, tz);
    }
  } else {
    hourStr = toStringValue(utcH).padStart(2, '0');
  }
  return {
    month: toStringValue(d.getUTCMonth() + 1).padStart(2, '0'),
    day: toStringValue(d.getUTCDate()).padStart(2, '0'),
    year: toStringValue(d.getUTCFullYear()),
    hour: hourStr,
    minute: toStringValue(d.getUTCMinutes()).padStart(2, '0'),
    second: toStringValue(d.getUTCSeconds()).padStart(2, '0')
  };
}

function civilDate(value, timezone) {
  const tz = resolveInstallationTimezone(timezone);
  if (value instanceof Date || typeof value === 'number') {
    try {
      const parts = partsAt(value, tz);
      return `${parts.year}-${parts.month}-${parts.day}`;
    } catch (_) {
      return undefined;
    }
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return parseDate(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      const parts = partsAt(parsed, tz);
      return `${parts.year}-${parts.month}-${parts.day}`;
    }
  }
  return undefined;
}

function getUtcOffsetMinutes(milliseconds, timezone) {
  const tz = resolveInstallationTimezone(timezone);
  const parts = partsAt(milliseconds, tz);
  const wallUtc = dateUtc(
    toNumber(parts.year),
    toNumber(parts.month) - 1,
    toNumber(parts.day),
    toNumber(parts.hour) % 24,
    toNumber(parts.minute),
    toNumber(parts.second)
  );
  const utcMs = typeof milliseconds === 'number' ? milliseconds : new Date(milliseconds).getTime();
  const normalizedUtc = utcMs - (utcMs % 1000);
  return Math.round((wallUtc - normalizedUtc) / 60000);
}

function formatUtcOffset(offsetMinutes) {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const h = String(Math.floor(abs / 60)).padStart(2, '0');
  const m = String(abs % 60).padStart(2, '0');
  return `${sign}${h}:${m}`;
}

function getCandidateOffsets(targetUtc, tz) {
  const offsets = new Set();
  const offCenter = getUtcOffsetMinutes(targetUtc, tz);
  offsets.add(offCenter);
  const offStart = getUtcOffsetMinutes(targetUtc - 14 * 3600000, tz);
  const offEnd = getUtcOffsetMinutes(targetUtc + 14 * 3600000, tz);
  offsets.add(offStart);
  offsets.add(offEnd);
  if (offStart !== offEnd || offCenter !== offStart) {
    offsets.add(getUtcOffsetMinutes(targetUtc - 7 * 3600000, tz));
    offsets.add(getUtcOffsetMinutes(targetUtc + 7 * 3600000, tz));
    offsets.add(getUtcOffsetMinutes(targetUtc - 2 * 3600000, tz));
    offsets.add(getUtcOffsetMinutes(targetUtc + 2 * 3600000, tz));
  }
  return offsets;
}

function zonedWallTimeToInstant(dateStr, timeStr, timezone, options = {}) {
  const tz = resolveInstallationTimezone(timezone);
  const dateOnly = parseDate(dateStr);
  if (!dateOnly || typeof timeStr !== 'string') return NaN;
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return NaN;
  const h = toNumber(match[1]);
  const m = toNumber(match[2]);
  const s = toNumber(match[3] || 0);
  if (h < 0 || h > 23 || m < 0 || m > 59 || s < 0 || s > 59) return NaN;

  const [year, month, day] = dateOnly.split('-').map(toNumber);
  const targetUtc = dateUtc(year, month - 1, day, h, m, s);
  const offsets = getCandidateOffsets(targetUtc, tz);
  const matches = [];

  for (const offsetMin of offsets) {
    const candidate = targetUtc - offsetMin * 60000;
    const verified = partsAt(candidate, tz);
    if (
      `${verified.year}-${verified.month}-${verified.day}` === dateOnly &&
      toNumber(verified.hour) % 24 === h &&
      toNumber(verified.minute) === m &&
      toNumber(verified.second) === s
    ) {
      matches.push(candidate);
    }
  }

  if (!matches.length) return NaN;
  matches.sort((a, b) => a - b);
  const disambiguation = options.disambiguation || 'earlier';
  return disambiguation === 'later' ? matches.at(-1) : matches[0];
}

function civilDateToMs(dateStr, timezone, hour = 0, minute = 0, second = 0) {
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
  return zonedWallTimeToInstant(dateStr, timeStr, timezone);
}

function civilDateStartInstant(dateStr, timezone) {
  const tz = resolveInstallationTimezone(timezone);
  const target = parseDate(dateStr);
  if (!target) return NaN;

  const exactMidnight = zonedWallTimeToInstant(target, '00:00:00', tz);
  if (Number.isFinite(exactMidnight)) return exactMidnight;

  const [year, month, day] = target.split('-').map(Number);
  const approxUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  let lo = approxUtc - 16 * 3600000;
  let hi = approxUtc + 16 * 3600000;

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const dateAtMid = civilDate(mid, tz);
    if (!dateAtMid || dateAtMid < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  return civilDate(lo, tz) === target ? lo : NaN;
}

function civilDateEndInstant(dateStr, timezone) {
  const tz = resolveInstallationTimezone(timezone);
  const target = parseDate(dateStr);
  if (!target) return NaN;
  let nextDate = civilDateAdd(target, 1);
  let nextInstant = civilDateStartInstant(nextDate, tz);
  while (!Number.isFinite(nextInstant) && nextDate <= civilDateAdd(target, 3)) {
    nextDate = civilDateAdd(nextDate, 1);
    nextInstant = civilDateStartInstant(nextDate, tz);
  }
  return nextInstant;
}

function localDateBoundary(value, timezone) {
  const dateStr = civilDate(value, timezone);
  return civilDateStartInstant(dateStr, timezone);
}

function civilDateAdd(dateStr, days) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

function civilMonthAdd(dateStr, months) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const targetDate = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth() + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDay);
  return new Date(Date.UTC(targetDate.getUTCFullYear(), targetDate.getUTCMonth(), clampedDay)).toISOString().slice(0, 10);
}

function civilYearAdd(dateStr, years) {
  return civilMonthAdd(dateStr, years * 12);
}

function listIntersectingCivilDates(startMs, endMs, timezone) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
  const tz = resolveInstallationTimezone(timezone);
  const startCivil = civilDate(startMs, tz);
  const endCivil = civilDate(endMs - 1, tz);
  const dates = [];
  let curr = startCivil;
  while (curr <= endCivil) {
    if (Number.isFinite(civilDateStartInstant(curr, tz))) {
      dates.push(curr);
    }
    curr = civilDateAdd(curr, 1);
  }
  return dates;
}

function resolveTrendWindow(opts = {}) {
  const timezone = resolveInstallationTimezone(opts.timezone);
  const range = normalizeRange(opts.range);
  const rangeDaysCount = rangeDays(range);

  let anchorMs;
  if (opts.asOf !== undefined && opts.asOf !== null && opts.asOf !== '') {
    anchorMs = typeof opts.asOf === 'number' ? opts.asOf : Date.parse(opts.asOf);
  } else if (opts.as_of !== undefined && opts.as_of !== null && opts.as_of !== '') {
    anchorMs = typeof opts.as_of === 'number' ? opts.as_of : Date.parse(opts.as_of);
  } else if (opts.now !== undefined && opts.now !== null && opts.now !== '') {
    anchorMs = typeof opts.now === 'number' ? opts.now : Date.parse(opts.now);
  } else {
    anchorMs = Date.now();
  }
  if (!Number.isFinite(anchorMs)) {
    throw new Error('Invalid anchor timestamp (now / asOf)');
  }

  const anchorIso = new Date(anchorMs).toISOString();
  const anchorCivil = civilDate(anchorMs, timezone);

  let mode;
  let startMs;
  let endMs;
  let selectedDate = null;
  let isRolling = false;

  if (range === '1d') {
    const reqDate = opts.date ? String(opts.date).trim() : '';
    selectedDate = reqDate || anchorCivil;
    if (!parseDate(selectedDate)) {
      const error = new Error('Trend date range is invalid.');
      error.code = 'TREND_WINDOW_RANGE_INVALID';
      throw error;
    }
    if (!reqDate || reqDate === anchorCivil) {
      mode = 'rolling_24h';
      isRolling = true;
      endMs = anchorMs;
      startMs = endMs - 86400000;
    } else {
      mode = 'calendar_day';
      startMs = civilDateStartInstant(selectedDate, timezone);
      endMs = civilDateEndInstant(selectedDate, timezone);
    }
  } else {
    mode = 'calendar_range';
    isRolling = false;
    const reqEnd = opts.date ? String(opts.date).trim() : (opts.end ? String(opts.end).trim() : anchorCivil);
    selectedDate = reqEnd;
    const reqStart = opts.start ? String(opts.start).trim() : civilDateAdd(selectedDate, -(rangeDaysCount - 1));
    if (!parseDate(reqStart) || !parseDate(selectedDate) || reqStart > selectedDate ||
        !Number.isFinite(civilDateStartInstant(reqStart, timezone)) ||
        !Number.isFinite(civilDateStartInstant(selectedDate, timezone))) {
      const error = new Error('Trend date range is invalid.');
      error.code = 'TREND_WINDOW_RANGE_INVALID';
      throw error;
    }
    const actualSpanDays = Math.round((Date.parse(`${selectedDate}T00:00:00Z`) - Date.parse(`${reqStart}T00:00:00Z`)) / 86400000) + 1;
    if (actualSpanDays > rangeDaysCount) {
      const error = new Error(`Trend date range exceeds the ${range} limit.`);
      error.code = 'TREND_WINDOW_RANGE_INVALID';
      throw error;
    }
    startMs = civilDateStartInstant(reqStart, timezone);
    endMs = civilDateEndInstant(selectedDate, timezone);
  }

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    const error = new Error('Trend date range is invalid.');
    error.code = 'TREND_WINDOW_RANGE_INVALID';
    throw error;
  }

  const startAt = new Date(startMs).toISOString();
  const endAt = new Date(endMs).toISOString();
  const durationMs = endMs - startMs;
  const intersectingDates = listIntersectingCivilDates(startMs, endMs, timezone);
  const id = `trend:${mode}:${range}:${startAt}:${endAt}:${timezone}`;

  const windowResult = {
    id,
    mode,
    range,
    range_days: rangeDaysCount,
    is_rolling: isRolling,
    start_at: startAt,
    end_at: endAt,
    start_ms: startMs,
    end_ms: endMs,
    duration_ms: durationMs,
    anchor_at: anchorIso,
    timezone,
    selected_date: selectedDate,
    civil_start_date: civilDate(startMs, timezone),
    civil_end_date: civilDate(endMs - 1, timezone),
    intersecting_dates: intersectingDates
  };

  if (opts.comparison && opts.comparison !== 'none') {
    windowResult.comparison = resolveComparisonTrendWindow(windowResult, opts.comparison, timezone);
  }

  return windowResult;
}

function resolveComparisonTrendWindow(primaryWindow, comparisonKeyOrObj, timezone) {
  const key = typeof comparisonKeyOrObj === 'object' && comparisonKeyOrObj ? comparisonKeyOrObj.key : String(comparisonKeyOrObj || 'none');
  if (!key || key === 'none' || !Object.prototype.hasOwnProperty.call(TREND_COMPARISON_OPTIONS, key)) {
    return null;
  }
  const option = TREND_COMPARISON_OPTIONS[key];
  const tz = resolveInstallationTimezone(timezone || primaryWindow.timezone);

  let compStartMs;
  let compEndMs;
  const compMode = primaryWindow.mode;
  let compSelectedDate = '';

  if (primaryWindow.is_rolling) {
    if (option.unit === 'day') {
      const elapsedShiftMs = option.amount * 86400000;
      compEndMs = primaryWindow.end_ms - elapsedShiftMs;
      compStartMs = primaryWindow.start_ms - elapsedShiftMs;
    } else if (option.unit === 'month') {
      const primaryAnchorCivil = civilDate(primaryWindow.end_ms, tz);
      const shiftedCivil = civilMonthAdd(primaryAnchorCivil, -option.amount);
      const shiftDiffDays = Math.round((Date.parse(`${shiftedCivil}T00:00:00Z`) - Date.parse(`${primaryAnchorCivil}T00:00:00Z`)) / 86400000);
      const elapsedShiftMs = -shiftDiffDays * 86400000;
      compEndMs = primaryWindow.end_ms - elapsedShiftMs;
      compStartMs = compEndMs - primaryWindow.duration_ms;
    } else {
      const primaryAnchorCivil = civilDate(primaryWindow.end_ms, tz);
      const shiftedCivil = civilYearAdd(primaryAnchorCivil, -option.amount);
      const shiftDiffDays = Math.round((Date.parse(`${shiftedCivil}T00:00:00Z`) - Date.parse(`${primaryAnchorCivil}T00:00:00Z`)) / 86400000);
      const elapsedShiftMs = -shiftDiffDays * 86400000;
      compEndMs = primaryWindow.end_ms - elapsedShiftMs;
      compStartMs = compEndMs - primaryWindow.duration_ms;
    }
  } else if (primaryWindow.mode === 'calendar_day') {
    if (option.unit === 'day') {
      compSelectedDate = civilDateAdd(primaryWindow.selected_date, -option.amount);
    } else if (option.unit === 'month') {
      compSelectedDate = civilMonthAdd(primaryWindow.selected_date, -option.amount);
    } else {
      compSelectedDate = civilYearAdd(primaryWindow.selected_date, -option.amount);
    }
    compStartMs = civilDateStartInstant(compSelectedDate, tz);
    compEndMs = civilDateEndInstant(compSelectedDate, tz);
  } else {
    let startCivil;
    const primarySpanDays = Math.round((Date.parse(`${primaryWindow.civil_end_date}T00:00:00Z`) - Date.parse(`${primaryWindow.civil_start_date}T00:00:00Z`)) / 86400000);
    if (option.unit === 'day') {
      startCivil = civilDateAdd(primaryWindow.civil_start_date, -option.amount);
    } else if (option.unit === 'month') {
      startCivil = civilMonthAdd(primaryWindow.civil_start_date, -option.amount);
    } else {
      startCivil = civilYearAdd(primaryWindow.civil_start_date, -option.amount);
    }
    const endCivil = civilDateAdd(startCivil, primarySpanDays);
    compSelectedDate = endCivil;
    compStartMs = civilDateStartInstant(startCivil, tz);
    compEndMs = civilDateEndInstant(endCivil, tz);
  }

  if (!Number.isFinite(compStartMs) || !Number.isFinite(compEndMs) || compEndMs <= compStartMs) {
    return null;
  }

  const compStartAt = new Date(compStartMs).toISOString();
  const compEndAt = new Date(compEndMs).toISOString();
  const compDurationMs = compEndMs - compStartMs;
  const compIntersecting = listIntersectingCivilDates(compStartMs, compEndMs, tz);

  return {
    key,
    label: option.label,
    offset: option.offset,
    unit: option.unit,
    amount: option.amount,
    id: `trend-compare:${key}:${primaryWindow.id}`,
    mode: compMode,
    range: primaryWindow.range,
    range_days: primaryWindow.range_days,
    is_rolling: primaryWindow.is_rolling,
    start_at: compStartAt,
    end_at: compEndAt,
    start_ms: compStartMs,
    end_ms: compEndMs,
    duration_ms: compDurationMs,
    anchor_at: primaryWindow.anchor_at,
    timezone: tz,
    selected_date: compSelectedDate || null,
    civil_start_date: civilDate(compStartMs, tz),
    civil_end_date: civilDate(compEndMs - 1, tz),
    intersecting_dates: compIntersecting
  };
}

function generateHourlyBucketSlots(window, timezone) {
  const tz = resolveInstallationTimezone(timezone || window.timezone);
  const startMs = window.start_ms;
  const endMs = window.end_ms;
  const slots = [];
  const wallHourCounts = new Map();

  let slotStartMs = startMs;
  let index = 0;

  while (slotStartMs < endMs) {
    const parts = partsAt(slotStartMs, tz);
    const offsetMin = getUtcOffsetMinutes(slotStartMs, tz);
    const utcOffsetStr = formatUtcOffset(offsetMin);
    const localDateStr = `${parts.year}-${parts.month}-${parts.day}`;
    const localTimeStr = `${parts.hour}:${parts.minute}`;
    const startsAtIso = new Date(slotStartMs).toISOString();

    const nextSlotMs = slotStartMs + 3600000;
    const slotEndMs = Math.min(nextSlotMs, endMs);
    const endsAtIso = new Date(slotEndMs).toISOString();
    const wallKey = `${localDateStr} ${parts.hour}:00`;
    wallHourCounts.set(wallKey, (wallHourCounts.get(wallKey) || 0) + 1);

    slots.push({
      key: startsAtIso,
      starts_at: startsAtIso,
      ends_at: endsAtIso,
      starts_ms: slotStartMs,
      ends_ms: slotEndMs,
      label: localTimeStr,
      full_label: `${localDateStr} ${localTimeStr}`,
      local_date: localDateStr,
      local_time: localTimeStr,
      local_hour: Number(parts.hour),
      local_minute: Number(parts.minute),
      utc_offset: utcOffsetStr,
      utc_offset_minutes: offsetMin,
      window_offset_index: index,
      window_offset_ms: slotStartMs - startMs,
      repeated_hour: false,
      _wallKey: wallKey
    });

    slotStartMs = nextSlotMs;
    index += 1;
  }

  for (const slot of slots) {
    if (wallHourCounts.get(slot._wallKey) > 1) {
      slot.repeated_hour = true;
    }
    delete slot._wallKey;
  }

  return slots;
}

function createTrendWindowResolver(config = {}) {
  const boundTimezone = resolveInstallationTimezone(config.timezone);
  const nowFn = typeof config.now === 'function'
    ? config.now
    : (config.now !== undefined && config.now !== null
      ? () => (typeof config.now === 'number' ? config.now : Date.parse(config.now))
      : () => Date.now());

  function resolve(opts = {}) {
    if (opts.timezone && opts.timezone !== boundTimezone) {
      const error = new Error(`Trend window resolver timezone is bound to "${boundTimezone}" and cannot be overridden per-call.`);
      error.code = 'TIMEZONE_OVERRIDE_FORBIDDEN';
      throw error;
    }
    let anchorMs;
    if (opts.asOf !== undefined && opts.asOf !== null && opts.asOf !== '') {
      anchorMs = typeof opts.asOf === 'number' ? opts.asOf : Date.parse(opts.asOf);
    } else if (opts.as_of !== undefined && opts.as_of !== null && opts.as_of !== '') {
      anchorMs = typeof opts.as_of === 'number' ? opts.as_of : Date.parse(opts.as_of);
    } else if (opts.now !== undefined && opts.now !== null && opts.now !== '') {
      anchorMs = typeof opts.now === 'number' ? opts.now : Date.parse(opts.now);
    } else {
      anchorMs = nowFn();
    }
    return resolveTrendWindow({
      ...opts,
      timezone: boundTimezone,
      asOf: anchorMs
    });
  }

  return {
    getTimezone: () => boundTimezone,
    resolve,
    resolveTrendWindow: resolve,
    resolveComparisonTrendWindow: (window, comparison) => resolveComparisonTrendWindow(window, comparison, boundTimezone),
    generateHourlyBucketSlots: (window) => generateHourlyBucketSlots(window, boundTimezone),
    civilDateStartInstant: (dateStr) => civilDateStartInstant(dateStr, boundTimezone),
    civilDateEndInstant: (dateStr) => civilDateEndInstant(dateStr, boundTimezone),
    zonedWallTimeToInstant: (dateStr, timeStr, opts) => zonedWallTimeToInstant(dateStr, timeStr, boundTimezone, opts),
    civilDate: (instant) => civilDate(instant, boundTimezone)
  };
}

module.exports = {
  TREND_RANGE_DAYS,
  TREND_COMPARISON_OPTIONS,
  isValidIanaTimezone,
  resolveInstallationTimezone,
  createTrendWindowResolver,
  normalizeRange,
  rangeDays,
  parseDate,
  partsAt,
  civilDate,
  getUtcOffsetMinutes,
  formatUtcOffset,
  zonedWallTimeToInstant,
  civilDateToMs,
  civilDateStartInstant,
  civilDateEndInstant,
  localDateBoundary,
  civilDateAdd,
  civilMonthAdd,
  civilYearAdd,
  listIntersectingCivilDates,
  resolveTrendWindow,
  resolveComparisonTrendWindow,
  generateHourlyBucketSlots
};
