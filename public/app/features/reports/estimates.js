import { civilDateNumber } from './view-model.js';

export function selectedDays(range = {}) {
  if (range.timeframe === 'custom') {
    const start = civilDateNumber(range.startDate), end = civilDateNumber(range.endDate);
    return start !== null && end !== null && end >= start && end - start < 366 ? end - start + 1 : null;
  }
  const days = Number(range.timeframe);
  return Number.isInteger(days) && days > 0 && days <= 366 ? days : null;
}

export function installationDate(instant, timezone) {
  if (!timezone) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: timezone,
      year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(instant)).map(part => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch { return null; }
}

export function progressRange(range = {}, today) {
  const days = selectedDays(range);
  const end = civilDateNumber(range.timeframe === 'custom' ? range.endDate : today);
  return days && end !== null ? { start: end - days + 1, end, days } : null;
}

export function friendlyDate(date) {
  if (civilDateNumber(date) === null) return '';
  // A civil date is not a browser-local instant. UTC formatting preserves its day everywhere.
  return new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' })
    .format(new Date(`${date}T00:00:00Z`));
}
