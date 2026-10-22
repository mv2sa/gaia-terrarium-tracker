import { civilDateNumber } from './view-model.js';

export function selectedDays(range = {}) {
  if (range.timeframe === 'custom') {
    const start = civilDateNumber(range.startDate), end = civilDateNumber(range.endDate);
    return start !== null && end !== null && end >= start && end - start < 366 ? end - start + 1 : null;
  }
  const days = Number(range.timeframe);
  return Number.isInteger(days) && days > 0 && days <= 366 ? days : null;
}

// Time samples supplied by the keeper: 14 dates takes 30–45s, 90 takes 180–240s.
// Below 14 use proportional scaling; above it interpolate/extrapolate each bound.
// These are waiting-time estimates, independent of the progress-meter ceilings.
export function initialEstimate(range) {
  const days = selectedDays(range);
  if (!days) return null;
  return days <= 14 ? [30, 45].map(seconds => seconds * days / 14)
    : [30 + (days - 14) * 150 / 76, 45 + (days - 14) * 195 / 76];
}

export function estimateLabel(estimate, { remaining = false } = {}) {
  if (!estimate) return '';
  const minutes = estimate[0] >= 60;
  const rounded = estimate.map(seconds => minutes ? Math.round(seconds / 30) / 2 : Math.max(remaining ? 0 : 5, Math.round(seconds / 5) * 5));
  if (remaining && !minutes) rounded[1] = Math.max(5, rounded[1]);
  return `About ${rounded[0]}${rounded[1] === rounded[0] ? '' : `–${rounded[1]}`} ${minutes ? 'min' : 'sec'}`;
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

export function recordCursor(state, date, elapsedMs) {
  const day = civilDateNumber(date);
  if (day === null || (state.bounds && (day < state.bounds.start || day > state.bounds.end))
    || (state.cursor && date <= state.cursor)) return;
  state.cursor = date;
  if (!state.bounds || !Number.isFinite(elapsedMs) || elapsedMs < 1000) return;
  // Scan position estimates time, not measurement coverage. Reserve the downstream fifth
  // instead of predicting zero time at the last history date, before calculation/save.
  const fraction = (day - state.bounds.start + 1) / state.bounds.days * 0.8;
  const observed = elapsedMs * (1 / fraction - 1);
  const previous = state.remainingMs === undefined ? observed
    : Math.max(0, state.remainingMs - (elapsedMs - state.estimateAt));
  const smoothed = previous * 0.75 + observed * 0.25;
  // Once an old estimate has expired, wait for this new real cursor before calibrating
  // afresh. Do not pin a genuinely slower scan to a stale near-zero countdown.
  state.remainingMs = state.remainingMs === undefined || previous === 0 ? observed
    : Math.max(previous * 0.5, Math.min(Math.max(5000, previous * 1.5), smoothed));
  state.estimateAt = elapsedMs;
}

export function remainingLabel(state, elapsedMs) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return 'Still working…';
  if (state.remainingMs === undefined) {
    const bounds = state.initial?.map(seconds => Math.max(0, seconds - elapsedMs / 1000));
    return bounds?.[1] > 0 ? `${estimateLabel(bounds, { remaining: true })} left` : 'Still working…';
  }
  const remaining = state.remainingMs - (elapsedMs - state.estimateAt);
  if (remaining <= 0) return 'Still working…';
  const seconds = Math.max(5, Math.round(remaining / 5000) * 5);
  const duration = seconds < 120 ? `${seconds} sec`
    : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} sec` : ''}`;
  return `About ${duration} left`;
}
