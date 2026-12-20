// Pure schedule parsing/time helpers extracted from public/app.js. These
// operate only on plain strings/numbers/row data (no DOM or module-level
// state), so they are imported directly by public/app.js (see the
// the browser.

function minutesToInputTime(minutes) {
  if (!Number.isFinite(Number(minutes))) return '';
  const normalized = ((Math.floor(Number(minutes)) % 1440) + 1440) % 1440;
  return `${String(Math.floor(normalized / 60)).padStart(2, '0')}:${String(normalized % 60).padStart(2, '0')}`;
}

// Keep sub-minute precision in a duration preview, including across midnight.
function eventLabelForMinutes(minutes) {
  const ms = Math.round(minutes * 60000);
  const time = minutesToInputTime(ms / 60000);
  if (!time || ms % 60000 === 0) return time;
  const seconds = ((ms % 60000) + 60000) % 60000;
  const fraction = seconds % 1000 ? `.${String(seconds % 1000).padStart(3, '0')}` : '';
  return `${time}:${String(Math.floor(seconds / 1000)).padStart(2, '0')}${fraction}`;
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

function rowDuration(row) {
  const minutes = Number(row.duration_minutes);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : parseDurationMinutes(row.duration);
}

// Duration rows can carry a whole-minute end_time for older readers. It may
// equal the start for short pulses. Only a wall-clock range can wrap a day.
function scheduleRange(row) {
  const text = String(row.start_time || row.time || '');
  const matches = clockMatches(text);
  if (!matches.length) return null;
  const first = matches[0];
  const second = matches[1];
  const firstSuffix = first[3] || (second && second[3]) || '';
  const startMin = parseClockParts(first[1], first[2], firstSuffix);
  if (startMin === null) return null;

  let endMin = null;
  const duration = rowDuration(row);
  if (row.timing_mode === 'duration') {
    return { startMin, endMin: duration === null ? null : startMin + duration };
  }
  if (row.end_time) {
    endMin = parseClockMinutes(row.end_time);
  } else if (second) {
    const secondSuffix = second[3] || first[3] || '';
    endMin = parseClockParts(second[1], second[2], secondSuffix);
  } else {
    if (duration !== null) endMin = startMin + duration;
  }
  if (endMin !== null && endMin <= startMin) endMin += 1440;
  return { startMin, endMin };
}

function parseClockRange(row = {}) {
  return row.chart_visible === false ? null : scheduleRange(row);
}

function parseOptionalRowPercent(value, fallback = 100) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
}

function scheduleEntryForForm(row = {}) {
  const range = scheduleRange(row);
  const startTime = row.start_time || (range ? minutesToInputTime(range.startMin) : '');
  const durationMinutes = rowDuration(row) ?? '';
  const endTime = range?.endMin != null ? eventLabelForMinutes(range.endMin) : row.end_time || '';
  const elapsed = row.timing_mode === 'duration' || (!row.end_time && durationMinutes && !row.timing_mode);
  return {
    id: row.id || '',
    label: row.label || row.desc || '',
    start_time: startTime,
    end_time: endTime,
    duration_minutes: durationMinutes,
    ...(elapsed ? { timing_mode: 'duration' } : {}),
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
