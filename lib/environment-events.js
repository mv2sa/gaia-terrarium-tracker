'use strict';

const {
  resolveTrendWindow,
  resolveInstallationTimezone,
  civilDateToMs,
  civilDateAdd
} = require('./trend-window');
const { createEnvironmentAnalysisApi } = require('./environment-event-analysis');
const { HARDWARE_TYPES, canonicalClock } = require('./hardware-cards');

const RANGE_DAYS = Object.freeze({
  '1d': 1,
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
  '2y': 730
});

const SYSTEMS = Object.freeze({
  lights: { label: 'Lights', colorRole: 'lights', lane: 0 },
  uvb: { label: 'UVB', colorRole: 'uvb', lane: 1 },
  fog: { label: 'Fog', colorRole: 'fog', lane: 2 },
  mist: { label: 'Mist/Rain', colorRole: 'mist', lane: 3 },
  fan: { label: 'Fans/Ventilation', colorRole: 'fan', lane: 4 }
});

const LEGACY_CLOCK = /(\d{1,2})(?::(\d{2}))?(?:\s*(am|pm))?/;
const LEGACY_CLOCK_FRAGMENTS = new RegExp(LEGACY_CLOCK.source, 'gi');
const LEGACY_SCHEDULE_TIME = new RegExp(
  `^${LEGACY_CLOCK.source}(?:\\s*(?:[-–—]|to)\\s*${LEGACY_CLOCK.source})?$`, 'i'
);

function normalizeRange(range) {
  const value = String(range || '30d').toLowerCase();
  if (value === '24h') return '1d';
  return Object.prototype.hasOwnProperty.call(RANGE_DAYS, value) ? value : '30d';
}

function rangeDays(range) {
  return RANGE_DAYS[normalizeRange(range)];
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function dateLabel(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseClockParts(hourText, minuteText, suffixText, strictTiming = false) {
  let hour = Number(hourText);
  const minute = Number(minuteText || 0);
  const suffix = String(suffixText || '').toLowerCase();
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (strictTiming && suffix && (hour < 1 || hour > 12)) return null;
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  if (hour < 0 || hour > 23) return null;
  return hour * 60 + minute;
}

function parseCanonicalTime(text) {
  const match = String(text || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  return match ? parseClockParts(match[1], match[2], '') : null;
}

function parseSavedClock(value, strictTiming) {
  const minutes = parseCanonicalTime(value);
  if (strictTiming && value != null &&
      (typeof value !== 'string' || (value.trim() && minutes === null))) {
    throw new TypeError('Invalid saved schedule time');
  }
  return minutes;
}

function clockMatches(text) {
  return Array.from(String(text || '').matchAll(LEGACY_CLOCK_FRAGMENTS));
}

function parseLegacyClock(match, adjacentSuffix, strictTiming) {
  const [, hour, minute, explicitSuffix] = match;
  const hourNumber = Number(hour);
  const suffix = explicitSuffix || (hourNumber >= 1 && hourNumber <= 12 ? adjacentSuffix : '');
  return parseClockParts(hour, minute, suffix, strictTiming);
}

function parseLegacyTime(value, strictTiming) {
  const text = typeof value === 'string' ? value.trim() : value;
  if (strictTiming && text != null && text !== '' &&
      (typeof text !== 'string' || !LEGACY_SCHEDULE_TIME.test(text))) {
    throw new TypeError('Invalid saved legacy schedule time');
  }
  const [first, second] = clockMatches(text);
  if (!first) return { startMin: null, endMin: null, hasEnd: false };

  const startMin = parseLegacyClock(first, second?.[3], strictTiming);
  const endMin = second ? parseLegacyClock(second, first[3], strictTiming) : null;
  if (strictTiming && (startMin === null || (second && endMin === null))) {
    throw new TypeError('Invalid saved legacy schedule clock');
  }
  return { startMin, endMin, hasEnd: Boolean(second) };
}

function parseClockMinutes(text) {
  const match = clockMatches(text)[0];
  return match ? parseClockParts(match[1], match[2], match[3]) : null;
}

const DURATION_FRAGMENT = /(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i;
const SAVED_DURATION = new RegExp(`^\\+?${DURATION_FRAGMENT.source}$`, 'i');

function parseDurationMinutes(text, { strictTiming = false } = {}) {
  const value = String(text || '').trim();
  const match = value.match(strictTiming ? SAVED_DURATION : DURATION_FRAGMENT);
  if (!match) {
    if (strictTiming && value) throw new TypeError('Invalid saved schedule duration');
    return null;
  }
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit.startsWith('h')) return amount * 60;
  if (unit.startsWith('s')) return amount / 60;
  return amount;
}

function minutesToTime(minutes) {
  const normalized = ((Math.floor(minutes) % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(normalized / 60))}:${pad2(normalized % 60)}`;
}

function slugify(value) {
  const slug = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug.length ? slug : 'event';
}

function inferAction(system, row) {
  const explicit = String(row.action || '').trim();
  if (system === 'lights' || system === 'uvb') {
    const zeroIntensity = /(?<![\w.])(?:0+|0*\.0+)(?![\w.])/.test(explicit);
    return /\boff\b|\bstop\b|sunset|night/i.test(explicit) || zeroIntensity ? 'OFF' : 'ON';
  }
  if (explicit) return explicit;
  if (system === 'fog' || system === 'mist' || system === 'fan') return 'run';
  return '';
}

function inferLabel(system, row, action) {
  const explicit = String(row.label || '').trim();
  if (explicit && !((system === 'lights' || system === 'uvb') && /\b\d+\s*%/.test(explicit))) return explicit;
  const desc = String(row.desc || '').trim();
  if (desc) return desc;
  const systemConfig = SYSTEMS[system];
  const systemLabel = systemConfig ? systemConfig.label : 'Event';
  return action ? `${systemLabel} ${action}` : systemLabel;
}

function systemSupportsMaxIntensity(system) {
  return system === 'lights' || system === 'uvb' || system === 'fan';
}

function normalizeMaxIntensity(system, row, action) {
  if (!systemSupportsMaxIntensity(system)) return null;
  const explicit = Number(row.max_intensity_pct);
  if (Number.isFinite(explicit) && explicit >= 0 && explicit <= 100) return explicit;
  const text = `${row.label || ''} ${row.action || ''} ${row.desc || ''}`;
  const percentMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
  if (percentMatch && action !== 'OFF') {
    const value = Number(percentMatch[1]);
    if (Number.isFinite(value) && value >= 0 && value <= 100) return value;
  }
  return 100;
}

function durationBetween(startMin, endMin) {
  if (startMin === null || endMin === null) return null;
  const adjustedEnd = endMin <= startMin ? endMin + 1440 : endMin;
  return adjustedEnd - startMin;
}

function withEndTime(entry, endTime) {
  const startMin = parseCanonicalTime(entry.start_time);
  const endMin = parseCanonicalTime(endTime);
  const result = {
    ...entry,
    end_time: endTime,
    duration_minutes: durationBetween(startMin, endMin),
    timing_mode: 'wall_clock_end'
  };
  return result;
}

function canonicalizeEntry(system, row = {}, index = 0, strictTiming = false) {
  const action = inferAction(system, row);
  const label = inferLabel(system, row, action);
  const maxIntensity = normalizeMaxIntensity(system, row, action);
  let startMin = parseSavedClock(row.start_time, strictTiming);
  let endMin = parseSavedClock(row.end_time, strictTiming);
  const numericDuration = Number(row.duration_minutes);
  if (strictTiming && (numericDuration < 0 || (typeof row.duration_minutes === 'string' &&
      /^\s*[-−]\s*(?:\d|\.\d)/.test(row.duration_minutes)))) {
    throw new TypeError('Invalid saved schedule duration');
  }
  let duration = Number.isFinite(numericDuration) && numericDuration > 0
    ? numericDuration
    : parseDurationMinutes(row.duration, { strictTiming });

  const persistedTimingMode = row.timing_mode === 'duration' || row.timing_mode === 'wall_clock_end'
    ? row.timing_mode
    : null;
  let hasExplicitEnd = persistedTimingMode === 'wall_clock_end';
  const legacy = strictTiming || startMin === null ? parseLegacyTime(row.time, strictTiming) : null;
  if (startMin === null) {
    startMin = legacy.startMin;
    if (legacy.hasEnd && endMin === null) {
      endMin = legacy.endMin;
      hasExplicitEnd = true;
    }
  } else if (endMin !== null && persistedTimingMode !== 'duration') {
    hasExplicitEnd = true;
  }

  if (strictTiming && hasExplicitEnd && endMin === null) {
    throw new TypeError('Invalid saved schedule end time');
  }
  if (endMin === null && startMin !== null && duration !== null) {
    endMin = startMin + duration;
  }
  if (duration === null && startMin !== null && endMin !== null) {
    duration = durationBetween(startMin, endMin);
  }

  const idBase = row.id || `${system}-${slugify(label)}-${startMin === null ? index : minutesToTime(startMin).replace(':', '')}`;
  const result = {
    id: slugify(idBase),
    label,
    start_time: startMin === null ? '' : minutesToTime(startMin),
    end_time: endMin === null ? '' : minutesToTime(endMin),
    // This field also feeds subsequent Settings edits and elapsed event times.
    // Rounding to hundredths of a minute changes a 20-second pulse to 19.8s.
    duration_minutes: duration,
    timing_mode: hasExplicitEnd ? 'wall_clock_end' : (duration !== null ? 'duration' : 'instant'),
    max_intensity_pct: maxIntensity,
    action,
    desc: String(row.desc || '').trim(),
    chart_visible: row.chart_visible !== false
  };

  return result;
}

function validateEntry(system, entry, pathName = '') {
  if (!SYSTEMS[system]) return { ok: false, warning: { path: pathName, system, reason: 'Unknown event system' } };
  const startMin = parseCanonicalTime(entry.start_time);
  if (startMin === null) return { ok: false, warning: { path: pathName, system, reason: 'Start time is required' } };
  const endMin = entry.end_time ? parseCanonicalTime(entry.end_time) : null;
  if ((system === 'lights' || system === 'uvb') && endMin === null) return { ok: false, warning: { path: pathName, system, reason: 'End time is required for lighting ranges' } };
  if (entry.end_time && endMin === null) return { ok: false, warning: { path: pathName, system, reason: 'End time is invalid' } };
  if (entry.duration_minutes !== null && entry.duration_minutes !== undefined && (!Number.isFinite(Number(entry.duration_minutes)) || Number(entry.duration_minutes) <= 0)) {
    return { ok: false, warning: { path: pathName, system, reason: 'Duration must be a positive number of minutes' } };
  }
  if (systemSupportsMaxIntensity(system) && (!Number.isFinite(Number(entry.max_intensity_pct)) || Number(entry.max_intensity_pct) < 0 || Number(entry.max_intensity_pct) > 100)) {
    return { ok: false, warning: { path: pathName, system, reason: 'Max intensity must be between 0 and 100%' } };
  }
  return { ok: true, startMin, endMin };
}

function cloneBaseline(baseline) {
  return JSON.parse(JSON.stringify(baseline === null || baseline === undefined ? {} : baseline));
}

function mapEntries(entries, system, strictTiming) {
  return (Array.isArray(entries) ? entries : []).map((entry, index) => canonicalizeEntry(system, entry, index, strictTiming));
}

function compareLightingStarts(a, b) {
  return (parseCanonicalTime(a.start_time) ?? 0) - (parseCanonicalTime(b.start_time) ?? 0);
}

function mapLightingEntries(entries, system, strictTiming) {
  const canonical = mapEntries(entries, system, strictTiming).map((entry, index) => ({
    entry,
    intensityStep: /^\s*(?:\d+(?:\.\d+)?|\.\d+)\s*%\s*$/.test(entries[index]?.action ?? '')
  })).sort((a, b) => compareLightingStarts(a.entry, b.entry));
  // A recurring timer can turn off after midnight. Begin pairing just after an OFF.
  const first = strictTiming ? canonical.findLastIndex(({ entry }) => entry.action === 'OFF' && !entry.end_time) + 1 : 0;
  const ordered = first ? [...canonical.slice(first), ...canonical.slice(0, first)] : canonical;
  const out = [];
  let open = null;
  ordered.forEach(({ entry, intensityStep }) => {
    // Reports requires the complete timing context before classifying measured changes.
    // A timed intensity step is valid while a standalone ON entry is open.
    if (strictTiming && (!entry.start_time || (entry.action === 'OFF' && (entry.end_time || !open)))) {
      throw new TypeError('Invalid saved lighting transition');
    }
    if (entry.action === 'OFF' && !entry.end_time) {
      if (open) {
        out.push(withEndTime(open, entry.start_time));
        open = null;
      }
      return;
    }
    if (entry.action === 'ON' && !entry.end_time) {
      if (strictTiming && open && !intensityStep) throw new TypeError('Unpaired saved lighting transition');
      if (!open) open = entry;
      return;
    }
    if (entry.action === 'ON') out.push(entry);
  });
  if (open) out.push(open);
  return strictTiming ? out.sort(compareLightingStarts) : out;
}

function canonicalizeBaselineSchedules(baseline = {}, { strictTiming = false } = {}) {
  const next = cloneBaseline(baseline);
  const schedules = next.schedules || {};
  next.schedules = {
    ...schedules,
    main_lights: mapLightingEntries(schedules.main_lights, 'lights', strictTiming),
    uvb_lights: {
      ...(schedules.uvb_lights || {}),
      timer: mapLightingEntries(schedules.uvb_lights?.timer, 'uvb', strictTiming)
    },
    fogger: mapEntries(schedules.fogger, 'fog', strictTiming),
    mist_king: mapEntries(schedules.mist_king, 'mist', strictTiming),
    ventilation: {
      ...(schedules.ventilation || {}),
      timer: mapEntries(schedules.ventilation?.timer, 'fan', strictTiming)
    }
  };
  return next;
}

function scheduleCollections(baseline) {
  const schedules = baseline.schedules;
  return [
    { system: 'lights', path: 'schedules.main_lights', entries: schedules.main_lights },
    { system: 'uvb', path: 'schedules.uvb_lights.timer', entries: schedules.uvb_lights?.timer },
    { system: 'fog', path: 'schedules.fogger', entries: schedules.fogger },
    { system: 'mist', path: 'schedules.mist_king', entries: schedules.mist_king },
    { system: 'fan', path: 'schedules.ventilation.timer', entries: schedules.ventilation?.timer }
  ];
}

function hardwareCardCollections(baseline) {
  if (!Array.isArray(baseline?.hardware)) return [];
  const collections = [];
  let lane = 0;
  baseline.hardware.forEach((card, cardIndex) => {
    if (!card || typeof card !== 'object') return;
    if (card.mode !== 'timer' && card.mode !== 'timer_and_trigger') return;
    if (!Array.isArray(card.timers)) return;
    const spec = HARDWARE_TYPES[card.type] || { label: 'Hardware', colorRole: 'custom' };
    collections.push({
      system: `hardware:${card.id}`,
      systemLabel: card.name || spec.label,
      colorRole: spec.colorRole,
      lane,
      cardId: card.id,
      hardwareType: card.type,
      path: `hardware[${cardIndex}].timers`,
      entries: card.timers
    });
    lane += 1;
  });
  return collections;
}

function validateHardwareTimerEntry(entry, pathName, system) {
  const startClock = canonicalClock(entry?.start_time);
  const endClock = canonicalClock(entry?.end_time);
  if (!startClock || !endClock || startClock === endClock) {
    return { ok: false, warning: { path: pathName, system, reason: 'Invalid hardware timer start or end time' } };
  }
  const startMin = parseCanonicalTime(startClock);
  const endMin = parseCanonicalTime(endClock);
  const durationMinutes = durationBetween(startMin, endMin);
  return { ok: true, startMin, endMin, durationMinutes, startClock, endClock };
}

function occurrenceForHardwareTimer({ terrarium, collection, entry, dateStr, index }) {
  if (entry?.chart_visible === false) return { skipped: true };
  const pathName = `${collection.path}[${index}]`;
  const validation = validateHardwareTimerEntry(entry, pathName, collection.system);
  if (!validation.ok) return { warning: validation.warning };
  const start = localDateTime(dateStr, validation.startMin);
  const end = addMinutes(start, validation.durationMinutes);
  return {
    event: {
      id: `${terrarium || 'default'}:${collection.system}:${entry.id || index}:${dateStr}`,
      terrarium: terrarium || null,
      source: 'scheduled',
      type: collection.system,
      card_id: collection.cardId,
      hardware_type: collection.hardwareType,
      system_label: collection.systemLabel,
      label: entry.label || collection.systemLabel,
      action: 'ON',
      desc: '',
      max_intensity_pct: null,
      starts_at: start.toISOString(),
      ends_at: end.toISOString(),
      is_duration: true,
      color_role: collection.colorRole,
      lane: collection.lane,
      chart_visible: true,
      source_path: pathName
    }
  };
}

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60000);
}

function localDateTime(dateStr, minutes) {
  const date = new Date(`${dateStr}T00:00:00`);
  return addMinutes(date, minutes);
}

function occurrenceForEntry({ terrarium, system, entry, dateStr, pathName, index }) {
  if (entry.chart_visible === false) return { skipped: true };
  const validation = validateEntry(system, entry, `${pathName}[${index}]`);
  if (!validation.ok) return { warning: validation.warning };
  const config = SYSTEMS[system];
  const start = localDateTime(dateStr, validation.startMin);
  const duration = Number(entry.duration_minutes);
  const end = duration && duration > 0 ? addMinutes(start, duration) : null;
  return {
    event: {
      id: `${terrarium || 'default'}:${system}:${entry.id}:${dateStr}`,
      terrarium: terrarium || null,
      source: 'scheduled',
      type: system,
      system_label: config.label,
      label: entry.label,
      action: entry.action,
      desc: entry.desc || '',
      max_intensity_pct: entry.max_intensity_pct,
      starts_at: start.toISOString(),
      ends_at: end ? end.toISOString() : null,
      is_duration: !!end,
      color_role: config.colorRole,
      lane: config.lane,
      chart_visible: true,
      source_path: `${pathName}[${index}]`
    }
  };
}

function dateRange(endDateStr, days) {
  const end = new Date(`${endDateStr}T12:00:00`);
  const out = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(end);
    date.setDate(end.getDate() - offset);
    out.push(dateLabel(date));
  }
  return out;
}

function visibleWindow(endDateStr, days) {
  const dates = dateRange(endDateStr, days);
  return {
    dates,
    start: localDateTime(dates[0], 0),
    end: localDateTime(endDateStr, 1440)
  };
}

function clipOccurrenceToWindow(event, window) {
  const start = new Date(event.starts_at);
  const end = event.ends_at ? new Date(event.ends_at) : null;
  if (!end) {
    return start >= window.start && start < window.end ? event : null;
  }
  if (end <= window.start || start >= window.end) return null;
  const clippedStart = start < window.start ? window.start : start;
  const clippedEnd = end > window.end ? window.end : end;
  return {
    ...event,
    starts_at: clippedStart.toISOString(),
    ends_at: clippedEnd.toISOString(),
    is_duration: clippedEnd > clippedStart
  };
}

function buildEnvironmentEventsResponse(baseline = {}, opts = {}) {
  const range = normalizeRange(opts.range);
  const days = rangeDays(range);
  const endDate = opts.date || dateLabel(new Date());
  const terrarium = opts.terrarium || null;
  const canonical = canonicalizeBaselineSchedules(baseline);
  const events = [];
  const warnings = [];
  const warningKeys = new Set();
  const window = visibleWindow(endDate, days);
  const expandOccurrences = range === '1d';
  const dates = expandOccurrences ? dateRange(endDate, days + 1) : [endDate];

  const useHardwareCards = opts.hardwareCardsEnabled === true && Array.isArray(baseline?.hardware);
  if (useHardwareCards) {
    for (const collection of hardwareCardCollections(baseline)) {
      collection.entries.forEach((entry, index) => {
        dates.forEach(dateStr => {
          const result = occurrenceForHardwareTimer({ terrarium, collection, entry, dateStr, index });
          if (result.warning) {
            const warningKey = `${result.warning.path}:${result.warning.system}:${result.warning.reason}`;
            if (!warningKeys.has(warningKey)) {
              warningKeys.add(warningKey);
              warnings.push(result.warning);
            }
          }
          if (result.event) {
            if (expandOccurrences) {
              const clipped = clipOccurrenceToWindow(result.event, window);
              if (clipped) events.push(clipped);
            } else {
              events.push(result.event);
            }
          }
        });
      });
    }
  } else {
    for (const collection of scheduleCollections(canonical)) {
      collection.entries.forEach((entry, index) => {
        dates.forEach(dateStr => {
          const result = occurrenceForEntry({
            terrarium,
            system: collection.system,
            entry,
            dateStr,
            pathName: collection.path,
            index
          });
          if (result.warning) {
            const warningKey = `${result.warning.path}:${result.warning.system}:${result.warning.reason}`;
            if (!warningKeys.has(warningKey)) {
              warningKeys.add(warningKey);
              warnings.push(result.warning);
            }
          }
          if (result.event) {
            if (expandOccurrences) {
              const clipped = clipOccurrenceToWindow(result.event, window);
              if (clipped) events.push(clipped);
            } else {
              events.push(result.event);
            }
          }
        });
      });
    }
  }

  return {
    range,
    date: endDate,
    source: 'baseline_schedules',
    events,
    warnings,
    metadata: {
      range_days: days,
      recurring: true,
      expanded_occurrences: expandOccurrences,
      systems: Object.keys(SYSTEMS)
    }
  };
}

function formatScheduleEntry(entry) {
  const row = entry === null || entry === undefined ? {} : entry;
  const start = row.start_time || row.time || '';
  const end = row.end_time && row.timing_mode !== 'duration' ? `-${row.end_time}` : '';
  const minutes = Number(row.duration_minutes);
  const elapsed = Number.isFinite(minutes) && minutes > 0 && !Number.isInteger(minutes)
    ? `${Number((minutes * 60).toPrecision(12))} seconds` : `${row.duration_minutes} minutes`;
  const duration = row.duration_minutes ? ` for ${elapsed}` : (row.duration ? ` for ${row.duration}` : '');
  const intensity = row.max_intensity_pct !== null && row.max_intensity_pct !== undefined ? ` max ${row.max_intensity_pct}%` : '';
  const action = row.action ? ` ${row.action}` : '';
  const desc = row.desc ? ` (${row.desc})` : '';
  return `${start}${end}${duration}${intensity}${action}${desc}`.trim() || 'Not configured';
}

const {
  buildEnvironmentAnalysisOccurrences,
  compareAnalysisOccurrence,
  analysisWarningComparator
} = createEnvironmentAnalysisApi({
  systems: SYSTEMS,
  canonicalizeBaselineSchedules,
  scheduleCollections,
  validateEntry,
  parseCanonicalTime,
  durationBetween
});

function buildEnvironmentOccurrencesForWindow(baseline = {}, windowOrOpts = {}, opts = {}) {
  const window = windowOrOpts && windowOrOpts.id && windowOrOpts.start_ms !== undefined
    ? windowOrOpts
    : resolveTrendWindow(windowOrOpts);
  const timezone = resolveInstallationTimezone(window.timezone || opts.timezone);
  const terrarium = opts.terrarium || null;
  const canonical = canonicalizeBaselineSchedules(baseline);
  const events = [];
  const warnings = [];

  const startCivil = window.civil_start_date;
  const dayBeforeStart = civilDateAdd(startCivil, -1);
  const endCivil = window.civil_end_date;
  const dates = [];
  let curr = dayBeforeStart;
  while (curr <= endCivil) {
    dates.push(curr);
    curr = civilDateAdd(curr, 1);
  }

  const useHardwareCards = opts.hardwareCardsEnabled === true && Array.isArray(baseline?.hardware);
  if (useHardwareCards) {
    for (const collection of hardwareCardCollections(baseline)) {
      collection.entries.forEach((entry, index) => {
        if (entry?.chart_visible === false) return;
        const pathName = `${collection.path}[${index}]`;
        const validation = validateHardwareTimerEntry(entry, pathName, collection.system);
        if (!validation.ok) {
          warnings.push(validation.warning);
          return;
        }
        dates.forEach(dateStr => {
          const startH = Math.floor(validation.startMin / 60);
          const startM = validation.startMin % 60;
          const startMs = civilDateToMs(dateStr, timezone, startH, startM, 0);
          if (!Number.isFinite(startMs)) {
            warnings.push({ path: pathName, system: collection.system, date: dateStr,
              reason: 'Configured civil time does not exist due to DST spring-forward transition' });
            return;
          }
          const isOvernight = validation.endMin <= validation.startMin;
          const targetEndDate = isOvernight ? civilDateAdd(dateStr, 1) : dateStr;
          const endMs = civilDateToMs(targetEndDate, timezone, Math.floor(validation.endMin / 60), validation.endMin % 60, 0);
          if (!Number.isFinite(endMs)) {
            warnings.push({ path: pathName, system: collection.system, date: targetEndDate,
              reason: 'Configured end civil time does not exist due to DST spring-forward transition' });
            return;
          }
          if (endMs <= window.start_ms || startMs >= window.end_ms) return;
          const clippedStartMs = Math.max(startMs, window.start_ms);
          const clippedEndMs = Math.min(endMs, window.end_ms);
          events.push({
            id: `${terrarium || 'default'}:${collection.system}:${entry.id || index}:${dateStr}`,
            terrarium: terrarium || null,
            source: 'scheduled',
            type: collection.system,
            card_id: collection.cardId,
            hardware_type: collection.hardwareType,
            system_label: collection.systemLabel,
            label: entry.label || collection.systemLabel,
            action: 'ON',
            desc: '',
            max_intensity_pct: null,
            starts_at: new Date(clippedStartMs).toISOString(),
            ends_at: new Date(clippedEndMs).toISOString(),
            is_duration: clippedEndMs > clippedStartMs,
            color_role: collection.colorRole,
            lane: collection.lane,
            chart_visible: true,
            source_path: pathName
          });
        });
      });
    }
  } else {
    for (const collection of scheduleCollections(canonical)) {
      collection.entries.forEach((entry, index) => {
        if (entry.chart_visible === false) return;
        const validation = validateEntry(collection.system, entry, `${collection.path}[${index}]`);
        if (!validation.ok) {
          warnings.push(validation.warning);
          return;
        }

        const config = SYSTEMS[collection.system];
        dates.forEach(dateStr => {
          const startH = Math.floor(validation.startMin / 60);
          const startM = validation.startMin % 60;
          const startMs = civilDateToMs(dateStr, timezone, startH, startM, 0);

          if (!Number.isFinite(startMs)) {
            warnings.push({
              path: `${collection.path}[${index}]`,
              system: collection.system,
              date: dateStr,
              reason: 'Configured civil time does not exist due to DST spring-forward transition'
            });
            return;
          }

          let endMs = null;
          const isExplicitWallEnd = entry.timing_mode === 'wall_clock_end' || (entry.end_time && entry.timing_mode !== 'duration');
          if (isExplicitWallEnd) {
            const isOvernight = validation.endMin <= validation.startMin;
            const targetEndDate = isOvernight ? civilDateAdd(dateStr, 1) : dateStr;
            const endH = Math.floor(validation.endMin / 60);
            const endM = validation.endMin % 60;
            endMs = civilDateToMs(targetEndDate, timezone, endH, endM, 0);
            if (!Number.isFinite(endMs)) {
              warnings.push({
                path: `${collection.path}[${index}]`,
                system: collection.system,
                date: targetEndDate,
                reason: 'Configured end civil time does not exist due to DST spring-forward transition'
              });
              return;
            }
          } else if (entry.duration_minutes !== null && entry.duration_minutes !== undefined && Number(entry.duration_minutes) > 0) {
            endMs = startMs + Number(entry.duration_minutes) * 60000;
          }

          if (endMs === null) {
            if (startMs >= window.start_ms && startMs < window.end_ms) {
              events.push({
                id: `${terrarium || 'default'}:${collection.system}:${entry.id}:${dateStr}`,
                terrarium: terrarium || null,
                source: 'scheduled',
                type: collection.system,
                system_label: config.label,
                label: entry.label,
                action: entry.action,
                desc: entry.desc || '',
                max_intensity_pct: entry.max_intensity_pct,
                starts_at: new Date(startMs).toISOString(),
                ends_at: null,
                is_duration: false,
                color_role: config.colorRole,
                lane: config.lane,
                chart_visible: true,
                source_path: `${collection.path}[${index}]`
              });
            }
          } else {
            if (endMs <= window.start_ms || startMs >= window.end_ms) {
              return;
            }
            const clippedStartMs = Math.max(startMs, window.start_ms);
            const clippedEndMs = Math.min(endMs, window.end_ms);
            events.push({
              id: `${terrarium || 'default'}:${collection.system}:${entry.id}:${dateStr}`,
              terrarium: terrarium || null,
              source: 'scheduled',
              type: collection.system,
              system_label: config.label,
              label: entry.label,
              action: entry.action,
              desc: entry.desc || '',
              max_intensity_pct: entry.max_intensity_pct,
              starts_at: new Date(clippedStartMs).toISOString(),
              ends_at: new Date(clippedEndMs).toISOString(),
              is_duration: clippedEndMs > clippedStartMs,
              color_role: config.colorRole,
              lane: config.lane,
              chart_visible: true,
              source_path: `${collection.path}[${index}]`
            });
          }
        });
      });
    }
  }

  events.sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));

  return {
    contract_version: 'trend-window-v1',
    window: {
      id: window.id,
      mode: window.mode,
      range: window.range,
      range_days: window.range_days,
      is_rolling: window.is_rolling,
      start_at: window.start_at,
      end_at: window.end_at,
      anchor_at: window.anchor_at,
      timezone: window.timezone,
      duration_ms: window.duration_ms,
      selected_date: window.selected_date,
      civil_start_date: window.civil_start_date,
      civil_end_date: window.civil_end_date,
      intersecting_dates: window.intersecting_dates,
      ...(window.comparison ? { comparison: window.comparison } : {})
    },
    range: window.range,
    date: window.selected_date,
    source: 'baseline_schedules',
    events,
    warnings,
    metadata: {
      range_days: window.range_days,
      recurring: true,
      expanded_occurrences: true,
      systems: Object.keys(SYSTEMS)
    }
  };
}

module.exports = {
  normalizeRange,
  rangeDays,
  parseClockParts,
  parseClockMinutes,
  parseDurationMinutes,
  minutesToTime,
  durationBetween,
  canonicalizeEntry,
  validateEntry,
  canonicalizeBaselineSchedules,
  buildEnvironmentEventsResponse,
  buildEnvironmentOccurrencesForWindow,
  buildEnvironmentAnalysisOccurrences,
  buildEnvironmentOccurrencesForAnalysis: buildEnvironmentAnalysisOccurrences,
  compareAnalysisOccurrence,
  analysisWarningComparator,
  formatScheduleEntry,
  dateRange
};
