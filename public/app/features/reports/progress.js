import { civilDateNumber } from './view-model.js';
import { friendlyDate, initialEstimate, progressRange, recordCursor, remainingLabel, selectedDays } from './estimates.js';

const STAGES = Object.freeze({ calculation: 'Calculating report…', assembly: 'Preparing and saving report…',
  records: 'Preparing and saving report…', formatting: 'Preparing and saving report…', saving: 'Saving report…' });
const views = new WeakMap();
export const hasProgress = data => ['acquisition', 'calculation', 'assembly', 'records', 'formatting', 'saving'].includes(data?.stage)
  && typeof data.pct === 'number' && Number.isFinite(data.pct) && data.pct >= 0 && data.pct <= 100;
// These anchors control waiting motion, not completed work or time remaining.
const WAITING_ANCHORS = Object.freeze([[3, 60], [7, 50], [14, 45], [30, 40], [90, 30], [180, 20]]);

export function waitingCeiling(range = {}) {
  let days = Number(range.timeframe);
  if (range.timeframe === 'custom') {
    const start = civilDateNumber(range.startDate), end = civilDateNumber(range.endDate);
    days = start !== null && end !== null && end >= start ? end - start + 1 : 30;
  }
  if (!Number.isFinite(days) || days <= 0) days = 30;
  for (let index = 1; index < WAITING_ANCHORS.length; index++) {
    const [fromDays, fromPct] = WAITING_ANCHORS[index - 1], [toDays, toPct] = WAITING_ANCHORS[index];
    if (days <= toDays) return Math.round(Math.min(60, Math.max(20, fromPct + (toPct - fromPct) * (days - fromDays) / (toDays - fromDays))));
  }
  return 20;
}

function displayProgress(bar, data, { reset, complete, activityMs, range }) {
  const previous = Number(bar.getAttribute('aria-valuenow')) || 1;
  if (reset) {
    bar.dataset.reportedProgress = '';
    bar.dataset.waitingFloor = '0';
    bar.dataset.serverBaseline = '0';
    bar.dataset.waitingCeiling = String(waitingCeiling(range));
    return 1;
  }
  if (complete) return 100;
  const pct = typeof data?.pct === 'number' && Number.isFinite(data.pct) && data.pct > 0 && data.pct <= 100 ? data.pct : 0;
  if (pct) {
    if (!bar.dataset.reportedProgress) {
      // Before waiting has advanced, the server's original scale is already continuous.
      // Otherwise anchor its first receipt at the existing fill, with no handoff jump.
      bar.dataset.waitingFloor = String(previous > 1 ? previous : 0);
      bar.dataset.serverBaseline = String(previous > 1 ? pct : 0);
    }
    bar.dataset.reportedProgress = String(Math.max(Number(bar.dataset.reportedProgress) || 0, pct));
  }
  const reported = Number(bar.dataset.reportedProgress) || 0;
  const floor = Number(bar.dataset.waitingFloor) || 0;
  const baseline = Number(bar.dataset.serverBaseline) || 0;
  const phase = Math.min(1, Math.max(0, (activityMs - 1000) / 60000));
  const waiting = Number.isFinite(phase) ? 1 + ((Number(bar.dataset.waitingCeiling) || 40) - 1) * phase : 1;
  const value = reported === 100 ? 99 : reported ? floor + (100 - floor) * (reported - baseline) / (100 - baseline) : waiting;
  return Math.min(99, Math.max(previous, Math.floor(value)));
}

export function renderProgress(doc, data, { reset = false, complete = false, activityMs, elapsedMs, range, today, sensors = true, outage = false } = {}) {
  const bar = doc.getElementById('reports-progress-bar');
  if (reset || !views.has(bar)) views.set(bar, { initial: initialEstimate(range), days: selectedDays(range), bounds: progressRange(range, today), sensors });
  const state = views.get(bar);
  const stage = doc.getElementById('reports-progress-stage');
  const activityOnly = Number.isFinite(activityMs);
  if (!reset && !activityOnly && data?.stage === 'acquisition') recordCursor(state, data.cursor_date, elapsedMs);
  const query = state.days && state.sensors ? `Querying ${state.days} ${state.days === 1 ? 'day' : 'days'} of sensor history…` : 'Preparing report…';
  const label = data?.stage === 'acquisition' ? state.cursor ? 'Reading enclosure history' : query
    : Object.hasOwn(STAGES, data?.stage) ? STAGES[data.stage] : query;
  const text = complete ? 'Report ready' : reset ? query : activityOnly ? stage.textContent : label;
  if (stage.textContent !== text) stage.textContent = text;
  const date = doc.getElementById('reports-progress-date');
  if (!activityOnly) {
    const dateText = !complete && data?.stage === 'acquisition' && state.cursor ? `: ${friendlyDate(state.cursor)}` : '';
    if (date && date.textContent !== dateText) date.textContent = dateText;
  }
  const value = displayProgress(bar, data, { reset, complete, activityMs, range });
  const percentage = `${value}%`;
  if (bar.getAttribute('aria-valuenow') !== String(value)) bar.setAttribute('aria-valuenow', String(value));
  if (bar.getAttribute('aria-valuetext') !== `${percentage} · ${text}`) bar.setAttribute('aria-valuetext', `${percentage} · ${text}`);
  const fill = doc.getElementById('reports-progress-fill'), percent = doc.getElementById('reports-progress-percent');
  if (fill.style.width !== `${value}%`) fill.style.width = `${value}%`;
  if (percent.textContent !== percentage) percent.textContent = percentage;
  const timer = doc.getElementById('reports-progress-elapsed');
  const duration = reset ? 0 : activityOnly ? activityMs : elapsedMs;
  if (Number.isFinite(duration)) {
    const text = outage ? 'Still working…' : remainingLabel(state, duration);
    if (timer.textContent !== text) timer.textContent = text;
  }
  if (activityOnly) return;
  const units = doc.getElementById('reports-progress-units');
  units.hidden = true;
  if (units.textContent) units.textContent = '';
}
