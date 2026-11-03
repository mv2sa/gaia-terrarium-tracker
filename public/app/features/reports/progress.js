import { civilDateNumber } from './view-model.js';
import { friendlyDate, progressRange, selectedDays } from './estimates.js';

const STAGES = Object.freeze({ calculation: 'Calculating report…', assembly: 'Preparing and saving report…',
  records: 'Preparing and saving report…', formatting: 'Preparing and saving report…', saving: 'Saving report…' });
const ACQUISITION_ACTIONS = Object.freeze({
  'Preparing report…': 'preparing',
  'Reading latest sensor readings…': 'latest',
  'Querying historical sensor telemetry…': 'query',
  'Reading retained evidence': 'latest',
  'Reading enclosure history…': 'history',
  'Enclosure history scan complete': 'history',
  'Reference acquisition…': 'history',
  'Reference acquisition complete': 'history'
});
const HISTORY_ACTION_PATTERN = /^(?:Reading enclosure history|Reference acquisition) through \d{4}-\d{2}-\d{2}$/;
function resolveAcquisitionAction(action) {
  if (typeof action !== 'string') return null;
  if (Object.hasOwn(ACQUISITION_ACTIONS, action)) return ACQUISITION_ACTIONS[action];
  if (HISTORY_ACTION_PATTERN.test(action)) return 'history';
  return null;
}
const views = new WeakMap();
export const hasProgress = data => ['acquisition', 'calculation', 'assembly', 'records', 'formatting', 'saving'].includes(data?.stage)
  && typeof data.pct === 'number' && Number.isFinite(data.pct) && data.pct >= 0 && data.pct <= 100;
export function renderProgress(doc, data, { reset = false, complete = false, activityMs, elapsedMs, range, today, sensors = true } = {}) {
  const bar = doc.getElementById('reports-progress-bar');
  if (reset || !views.has(bar)) views.set(bar, { days: selectedDays(range), bounds: progressRange(range, today), sensors, pct: null });
  const state = views.get(bar);
  const stage = doc.getElementById('reports-progress-stage');
  const activityOnly = Number.isFinite(activityMs);
  // Delayed receipts may not roll either the meter or its phase/cursor backwards.
  const validPct = typeof data?.pct === 'number' && Number.isFinite(data.pct) && data.pct >= 0 && data.pct <= 100;
  const stale = validPct && state.pct !== null && data.pct < state.pct;
  const action = resolveAcquisitionAction(data?.action);
  if (!reset && !activityOnly && !stale && data?.stage === 'acquisition') {
    const day = civilDateNumber(data.cursor_date);
    if (day !== null && (!state.bounds || (day >= state.bounds.start && day <= state.bounds.end))
      && (!state.cursor || data.cursor_date > state.cursor)) state.cursor = data.cursor_date;
    // Confirmed history work wins over delayed latest-reading receipts, even at equal pct.
    if (action === 'history') state.acquisition = 'history';
    else if (action === 'query' && !state.acquisition) state.acquisition = 'query';
  }
  const query = state.days && state.sensors ? `Querying ${state.days} ${state.days === 1 ? 'day' : 'days'} of sensor history…` : 'Preparing report…';
  const acquisition = state.cursor || state.acquisition === 'history' ? 'Reading enclosure history'
    : !state.acquisition && action === 'preparing' ? 'Preparing report…'
      : action === 'latest' && !state.acquisition ? 'Reading latest sensor readings…' : query;
  const label = data?.stage === 'acquisition' ? acquisition
    : Object.hasOwn(STAGES, data?.stage) ? STAGES[data.stage] : query;
  const text = complete ? 'Report ready' : reset ? 'Preparing report…' : activityOnly || stale ? stage.textContent : label;
  if (stage.textContent !== text) stage.textContent = text;
  const date = doc.getElementById('reports-progress-date');
  if (!activityOnly && !stale) {
    const dateText = !complete && data?.stage === 'acquisition' && state.cursor ? `: ${friendlyDate(state.cursor)}` : '';
    if (date && date.textContent !== dateText) date.textContent = dateText;
  }
  // One server-owned scale. No local motion, phase weights, baseline or rescaling.
  if (complete) state.pct = 100;
  else if (!reset && validPct) {
    state.pct = Math.max(state.pct ?? 0, Math.min(99, data.pct));
  }
  const value = state.pct;
  const percentage = value === null ? '—' : `${value}%`;
  if (value === null) bar.removeAttribute('aria-valuenow');
  else if (bar.getAttribute('aria-valuenow') !== String(value)) bar.setAttribute('aria-valuenow', String(value));
  const accessible = value === null ? text : `${percentage} · ${text}`;
  if (bar.getAttribute('aria-valuetext') !== accessible) bar.setAttribute('aria-valuetext', accessible);
  doc.getElementById('reports-progress').dataset.state = complete ? 'complete' : value === null ? 'waiting' : 'confirmed';
  const fill = doc.getElementById('reports-progress-fill'), percent = doc.getElementById('reports-progress-percent');
  const width = `${value ?? 1}%`;
  if (fill.style.width !== width) fill.style.width = width;
  if (percent.textContent !== percentage) percent.textContent = percentage;
  const timer = doc.getElementById('reports-progress-elapsed');
  const duration = reset ? 0 : activityOnly ? activityMs : elapsedMs;
  if (Number.isFinite(duration)) {
    const seconds = Math.floor(Math.max(0, duration) / 1000);
    const text = `${seconds >= 60 ? `${Math.floor(seconds / 60)}m ` : ''}${seconds % 60}s elapsed`;
    if (timer.textContent !== text) timer.textContent = text;
  }
  if (activityOnly) return;
  const units = doc.getElementById('reports-progress-units');
  units.hidden = true;
  if (units.textContent) units.textContent = '';
}
