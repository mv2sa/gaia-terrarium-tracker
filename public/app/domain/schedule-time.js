// Pure schedule parsing/time helpers extracted from public/app.js. These
// operate only on plain strings/numbers/row data (no DOM or module-level
// state), so they are imported directly by public/app.js (see the
// the browser.

function minutesToInputTime(minutes) {
  if (!Number.isFinite(Number(minutes))) return '';
  const normalized = ((Math.floor(Number(minutes)) % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

// eventLabelForMinutes shares its formatting with minutesToInputTime in
// public/app.js (both format a minute-of-day as HH:MM); kept as a
// separate export here to preserve the original call sites/signatures.
function eventLabelForMinutes(minutes) {
  return minutesToInputTime(minutes);
}

function parseClockParts(hourText, minuteText, suffixText) {
  let hour = Number(hourText);
  const minute = Number(minuteText || 0);
  const suffix = (suffixText || '').toLowerCase();
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (suffix === 'pm' && hour < 12) hour += 12;
  if (suffix === 'am' && hour === 12) hour = 0;
  if (hour < 0 || hour > 23) return null;
  return hour * 60 + minute;
}

function parseClockMinutes(text) {
  const match = String(text || '').match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (!match) return null;
  return parseClockParts(match[1], match[2], match[3]);
}

function clockMatches(text) {
  return Array.from(String(text || '').matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/gi));
}

function parseDurationMinutes(text) {
  const match = String(text || '').match(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  if (unit.startsWith('h')) return amount * 60;
  if (unit.startsWith('s')) return amount / 60;
  return amount;
}

function parseClockRange(row = {}) {
  const text = String(row.time || '');
  const matches = clockMatches(text);
  if (!matches.length) return null;
  const first = matches[0];
  const second = matches[1];
  const firstSuffix = first[3] || (second && second[3]) || '';
  const startMin = parseClockParts(first[1], first[2], firstSuffix);
  if (startMin === null) return null;

  let endMin = null;
  if (second) {
    const secondSuffix = second[3] || first[3] || '';
    endMin = parseClockParts(second[1], second[2], secondSuffix);
  } else {
    const duration = parseDurationMinutes(row.duration);
    if (duration !== null) endMin = startMin + duration;
  }
  if (endMin !== null && endMin <= startMin) endMin += 1440;
  return { startMin, endMin };
}

function parseOptionalRowPercent(value, fallback = 100) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
}

function scheduleEntryForForm(row = {}) {
  const range = parseClockRange(row);
  const startTime = row.start_time || (range ? minutesToInputTime(range.startMin) : '');
  const durationMinutes = row.duration_minutes ?? (row.duration ? parseDurationMinutes(row.duration) : '');
  const startMinutes = parseClockMinutes(startTime);
  const endTime = row.end_time ||
    (range && range.endMin !== null ? minutesToInputTime(range.endMin) : '') ||
    (startMinutes !== null && durationMinutes ? minutesToInputTime(startMinutes + Number(durationMinutes)) : '');
  return {
    id: row.id || '',
    label: row.label || row.desc || '',
    start_time: startTime,
    end_time: endTime,
    duration_minutes: durationMinutes,
    max_intensity_pct: row.max_intensity_pct ?? 100,
    action: row.action || '',
    desc: row.desc || '',
    chart_visible: row.chart_visible !== false
  };
}

export {
  minutesToInputTime,
  eventLabelForMinutes,
  parseClockParts,
  parseClockMinutes,
  clockMatches,
  parseDurationMinutes,
  parseClockRange,
  parseOptionalRowPercent,
  scheduleEntryForForm
};
