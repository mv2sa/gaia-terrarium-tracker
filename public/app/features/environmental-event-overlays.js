// Pure environmental-event overlay helpers extracted from public/app.js.
// These build the plain event/summary-row data model used to draw
// schedule/event overlays on trend charts (chart drawing itself stays in
// public/app.js, tied to Chart.js/canvas) — no DOM or module-level state,
// so they are imported directly by public/app.js (see the guarded
//
// Welfare note: overlays are purely additive annotations layered on top of
// the real sensor/observation series — they never modify, hide, or
// interpolate the underlying data, so gaps/missing readings stay visible.
import { parseClockRange, eventLabelForMinutes } from '../domain/schedule-time.js';

const SCHEDULE_SYSTEMS = {
  Lights: { colorToken: '--chart-event-lights', lane: 0 },
  UVB: { colorToken: '--chart-event-uvb', lane: 1 },
  Fog: { colorToken: '--chart-event-fog', lane: 2 },
  Mist: { colorToken: '--chart-event-mist', lane: 3 },
  Fan: { colorToken: '--chart-event-fan', lane: 4 }
};

const ENV_EVENT_COLOR_TOKENS = {
  lights: '--chart-event-lights',
  uvb: '--chart-event-uvb',
  fog: '--chart-event-fog',
  mist: '--chart-event-mist',
  fan: '--chart-event-fan',
  heat: '--chart-event-heat',
  custom: '--chart-event-custom'
};

// resolveColor(token, fallback) resolves a CSS custom-property token to a
// concrete color (public/app.js passes its DOM-backed cssChartColor here);
// defaulting to the fallback keeps this module DOM-free.
function eventColorForRole(role, fallback = 'rgba(255,255,255,0.34)', resolveColor = (_token, fb) => fb) {
  const token = ENV_EVENT_COLOR_TOKENS[role];
  return token ? resolveColor(token, fallback) : fallback;
}

function eventLocalParts(value, timezone = '') {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return null;
  if (!timezone) {
    return {
      date: date.toLocaleDateString('en-CA'),
      minute: date.getHours() * 60 + date.getMinutes()
    };
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).formatToParts(date).reduce((result, part) => {
      if (part.type !== 'literal') result[part.type] = part.value;
      return result;
    }, {});
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`,
      minute: (Number(parts.hour) % 24) * 60 + Number(parts.minute)
    };
  } catch (_) {
    return null;
  }
}

function eventMinuteOfDay(value, timezone = '') {
  return eventLocalParts(value, timezone)?.minute ?? null;
}

function eventRangeMinutes(event, timezone = '') {
  const start = eventLocalParts(event?.starts_at, timezone);
  if (!start) return null;
  const startMin = start.minute;
  const end = eventLocalParts(event?.ends_at, timezone);
  let endMin = end?.minute ?? null;
  if (endMin !== null) {
    if (end.date > start.date) {
      endMin += 1440;
    }
  }
  return { startMin, endMin };
}

// activeTrendRange/resolveColor are passed in explicitly (module-level
// state/DOM-backed color lookup in public/app.js) rather than read from
// shared globals, so this stays pure and independently testable.
function buildScheduleOverlayEventsFromPayload(payload, { activeTrendRange = '30d', resolveColor, window = null } = {}) {
  if (activeTrendRange !== '1d') return [];
  const eventWindow = payload?.window || window || null;
  const timezone = eventWindow?.timezone || '';
  return (Array.isArray(payload?.events) ? payload.events : [])
    .map(event => {
      const startsMs = event.starts_at ? Date.parse(event.starts_at) : null;
      const endsMs = event.ends_at ? Date.parse(event.ends_at) : null;
      const range = eventRangeMinutes(event, timezone);
      if (!Number.isFinite(startsMs) && !range) return null;

      const isSpan = event.is_duration && ((endsMs !== null && endsMs > startsMs) || (range && range.endMin !== null && range.endMin > range.startMin));

      return {
        type: event.type || 'event',
        kind: isSpan ? 'span' : 'instant',
        startMin: range ? range.startMin : (startsMs ? eventMinuteOfDay(startsMs, timezone) : 0),
        endMin: range ? range.endMin : (endsMs ? eventMinuteOfDay(endsMs, timezone) : null),
        starts_at: event.starts_at || null,
        ends_at: event.ends_at || null,
        starts_ms: startsMs,
        ends_ms: endsMs,
        window: eventWindow,
        color: eventColorForRole(event.color_role || event.type, undefined, resolveColor),
        lane: Number.isFinite(Number(event.lane)) ? Number(event.lane) : 0,
        systemLabel: event.system_label || event.type || 'Event',
        shortLabel: event.label || event.system_label || 'Event',
        rawTime: event.starts_at || ''
      };
    })
    .filter(Boolean);
}

function formatZonedTime(isoStringOrMs, timezone = 'Etc/UTC') {
  if (!isoStringOrMs) return '';
  if (typeof isoStringOrMs === 'string') {
    if (!isoStringOrMs.endsWith('Z') && !/[+-]\d{2}(:?\d{2})?$/.test(isoStringOrMs)) {
      const match = isoStringOrMs.match(/T(\d{2}:\d{2})/);
      if (match) return match[1];
    }
  }
  const date = new Date(isoStringOrMs);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(date).reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = part.value;
      return acc;
    }, {});
    return `${parts.hour}:${parts.minute}`;
  } catch (_) {
    return date.toISOString().slice(11, 16);
  }
}

function environmentEventSummaryRows(payload, { resolveColor } = {}) {
  const timezone = payload?.window?.timezone || 'Etc/UTC';
  const unique = new Map();
  (Array.isArray(payload?.events) ? payload.events : []).forEach(event => {
    let timeStr = '';
    let sortMinutes = 0;
    if (event.starts_at) {
      const startTime = formatZonedTime(event.starts_at, timezone);
      const endTime = event.ends_at ? formatZonedTime(event.ends_at, timezone) : '';
      timeStr = event.is_duration && endTime && endTime !== startTime ? `${startTime}-${endTime}` : startTime;
      const [h, m] = startTime.split(':').map(Number);
      sortMinutes = (h || 0) * 60 + (m || 0);
    } else {
      const range = eventRangeMinutes(event, timezone);
      if (!range) return;
      timeStr = range.endMin !== null && range.endMin > range.startMin
        ? `${eventLabelForMinutes(range.startMin)}-${eventLabelForMinutes(range.endMin)}`
        : eventLabelForMinutes(range.startMin);
      sortMinutes = range.startMin;
    }
    const key = `${event.type}|${event.label}|${timeStr}`;
    if (!unique.has(key)) {
      unique.set(key, {
        type: event.system_label || event.type || 'Event',
        time: timeStr,
        minutes: sortMinutes,
        color: eventColorForRole(event.color_role || event.type, undefined, resolveColor),
        label: `${event.label || event.action || 'Scheduled event'}${event.max_intensity_pct !== null && event.max_intensity_pct !== undefined ? ` · max ${event.max_intensity_pct}%` : ''}`
      });
    }
  });
  return [...unique.values()].sort((a, b) => a.minutes - b.minutes || a.type.localeCompare(b.type));
}

function buildScheduleOverlayEvents(baseline = {}, labels = [], { activeTrendRange = '30d', resolveColor } = {}) {
  const schedules = baseline.schedules || {};
  const events = [];
  const add = (type, rows, shortLabel) => {
    const system = SCHEDULE_SYSTEMS[type] || SCHEDULE_SYSTEMS.Fan;
    const color = resolveColor ? resolveColor(system.colorToken, 'rgba(255,255,255,0.34)') : 'rgba(255,255,255,0.34)';
    (Array.isArray(rows) ? rows : []).forEach(row => {
      const range = parseClockRange(row);
      if (!range) return;
      const suffix = typeof shortLabel === 'function' ? shortLabel(row) : shortLabel;
      events.push({
        type,
        kind: range.endMin !== null && range.endMin > range.startMin ? 'span' : 'instant',
        startMin: range.startMin,
        endMin: range.endMin,
        color,
        lane: system.lane,
        shortLabel: suffix,
        rawTime: row.time || ''
      });
    });
  };
  if (activeTrendRange !== '1d') return [];
  const actionLabel = prefix => row => {
    const action = String(row.action || row.desc || '').toLowerCase();
    if (/\boff\b|\bstop\b|sunset|night|\b0\s*%?\b/.test(action)) return `${prefix} off`;
    if (/\bon\b|\bstart\b|sunrise|day|\b100\s*%?\b|full/.test(action)) return `${prefix} on`;
    return prefix;
  };
  add('Lights', schedules.main_lights, actionLabel('Light'));
  add('UVB', schedules.uvb_lights?.timer, actionLabel('UVB'));
  add('Fog', schedules.fogger, 'Fog');
  add('Mist', schedules.mist_king, 'Mist');
  add('Fan', schedules.ventilation?.timer, 'Fan');
  return events;
}

function scheduleSummaryRows(baseline = {}, { resolveColor } = {}) {
  const schedules = baseline.schedules || {};
  const rows = [];
  const addRows = (type, entries, describe) => {
    const system = SCHEDULE_SYSTEMS[type] || SCHEDULE_SYSTEMS.Fan;
    const color = resolveColor ? resolveColor(system.colorToken, 'rgba(255,255,255,0.34)') : 'rgba(255,255,255,0.34)';
    (Array.isArray(entries) ? entries : []).forEach(entry => {
      const range = parseClockRange(entry);
      if (!range) return;
      rows.push({
        type,
        time: entry.time || eventLabelForMinutes(range.startMin),
        minutes: range.startMin,
        range,
        color,
        label: describe(entry)
      });
    });
  };
  const actionText = fallback => entry => {
    const action = String(entry.action || entry.desc || '').trim();
    return action ? `${fallback}: ${action}` : fallback;
  };
  addRows('Lights', schedules.main_lights, actionText('Lights'));
  addRows('UVB', schedules.uvb_lights?.timer, actionText('UVB'));
  addRows('Fog', schedules.fogger, entry => `Fog${entry.desc ? `: ${entry.desc}` : ''}`);
  addRows('Mist', schedules.mist_king, entry => `Misting${entry.duration ? ` (${entry.duration})` : ''}${entry.desc ? `: ${entry.desc}` : ''}`);
  addRows('Fan', schedules.ventilation?.timer, entry => `Fans${entry.desc ? `: ${entry.desc}` : ''}`);
  return rows.sort((a, b) => a.minutes - b.minutes || a.type.localeCompare(b.type));
}

function scheduleVisibleMinuteDomain(labels) {
  const hours = labels
    .map(label => {
      const match = String(label || '').match(/^(\d{2}):00$/);
      return match ? Number(match[1]) : null;
    })
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (!hours.length) return null;
  return { start: hours[0] * 60, end: (hours[hours.length - 1] + 1) * 60 };
}

// xScale only needs a getPixelForValue(index) method (Chart.js scale
// shape), so this can be unit-tested with a plain mock — no real canvas
// or Chart instance required.
function scheduleXForMinute(xScale, chartArea, labels, minuteValue, domain = scheduleVisibleMinuteDomain(labels)) {
  if (!domain) return null;
  if (!Number.isFinite(Number(minuteValue))) return null;
  const minute = Math.max(domain.start, Math.min(domain.end, Number(minuteValue)));
  if (minute >= domain.end) return chartArea.right;
  if (minute <= domain.start) return chartArea.left;
  const hour = Math.floor(minute / 60);
  const frac = (minute % 60) / 60;
  const label = `${String(hour).padStart(2, '0')}:00`;
  const nextLabel = `${String(hour + 1).padStart(2, '0')}:00`;
  const index = labels.indexOf(label);
  if (index < 0) return null;
  const x0 = xScale.getPixelForValue(index);
  const nextIndex = labels.indexOf(nextLabel);
  const x1 = nextIndex >= 0 ? xScale.getPixelForValue(nextIndex) : chartArea.right;
  return x0 + (x1 - x0) * frac;
}

function scheduleXForInstant(xScale, chartArea, window, instantMs) {
  if (!chartArea || !Number.isFinite(Number(instantMs))) return null;
  const startMs = window?.start_ms ?? (window?.start_at ? Date.parse(window.start_at) : null);
  const endMs = window?.end_ms ?? (window?.end_at ? Date.parse(window.end_at) : null);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;

  const width = chartArea.right - chartArea.left;
  const fraction = Math.max(0, Math.min(1, (Number(instantMs) - startMs) / (endMs - startMs)));
  return chartArea.left + fraction * width;
}

export {
  SCHEDULE_SYSTEMS,
  ENV_EVENT_COLOR_TOKENS,
  eventColorForRole,
  eventLocalParts,
  eventMinuteOfDay,
  eventRangeMinutes,
  formatZonedTime,
  buildScheduleOverlayEventsFromPayload,
  environmentEventSummaryRows,
  buildScheduleOverlayEvents,
  scheduleSummaryRows,
  scheduleVisibleMinuteDomain,
  scheduleXForMinute,
  scheduleXForInstant
};
