import { civilDateNumber } from './view-model.js';

const STAGES = Object.freeze({ acquisition: 'Reading retained evidence', calculation: 'Calculating climate evidence',
  records: 'Preparing saved records', formatting: 'Formatting report', saving: 'Saving report' });
const UNITS = Object.freeze({ history_rows: 'history rows', windows: 'windows', sections: 'sections', report: 'reports', work_items: 'work items' });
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
  const waiting = Number.isFinite(phase) ? 1 + ((Number(bar.dataset.waitingCeiling) || 40) - 1) * (1 - (1 - phase) ** 3) : 1;
  const value = reported === 100 ? 99 : reported ? floor + (100 - floor) * (reported - baseline) / (100 - baseline) : waiting;
  return Math.min(99, Math.max(previous, Math.floor(value)));
}

function safeAction(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  const unsafe = /\p{Cc}|https?:\/\/|(?:^|\s)(?:\/\S|[a-z]:\\)|\b(?:error|exception|traceback|token|password|secret|authorization|api[_ ]?key)\s*[:=]/iu;
  return text.length <= 240 && !unsafe.test(text) ? text : '';
}

export function renderProgress(doc, data, { reset = false, complete = false, activityMs, range } = {}) {
  const step = Number.isInteger(data?.step) && Number.isInteger(data?.total_steps)
    && data.step > 0 && data.step <= data.total_steps ? `Stage ${data.step} of ${data.total_steps}: ` : '';
  const stageLabel = Object.hasOwn(STAGES, data?.stage) ? STAGES[data.stage] : 'Generating report…';
  const action = safeAction(data?.action);
  const label = action || stageLabel;
  const stage = doc.getElementById('reports-progress-stage');
  const activityOnly = Number.isFinite(activityMs);
  const text = complete ? 'Report ready' : reset ? 'Preparing report…' : activityOnly ? stage.textContent : step + label;
  if (stage.textContent !== text) stage.textContent = text;
  const bar = doc.getElementById('reports-progress-bar');
  const value = displayProgress(bar, data, { reset, complete, activityMs, range });
  const percentage = `${value}%`;
  if (bar.getAttribute('aria-valuenow') !== String(value)) bar.setAttribute('aria-valuenow', String(value));
  if (bar.getAttribute('aria-valuetext') !== `${percentage} · ${text}`) bar.setAttribute('aria-valuetext', `${percentage} · ${text}`);
  const fill = doc.getElementById('reports-progress-fill'), percent = doc.getElementById('reports-progress-percent');
  if (fill.style.width !== `${value}%`) fill.style.width = `${value}%`;
  if (percent.textContent !== percentage) percent.textContent = percentage;
  if (activityOnly) return;
  const units = doc.getElementById('reports-progress-units');
  const completed = data?.completed_units;
  const total = data?.total_units;
  const knownWork = Number.isInteger(completed) && completed >= 0 && Object.hasOwn(UNITS, data?.unit);
  const knownTotal = knownWork && Number.isInteger(total) && total > 0 && completed <= total;
  units.hidden = !knownWork || complete;
  const message = knownWork ? `${completed}${knownTotal ? ` of ${total}` : ''} ${UNITS[data.unit]} completed in this stage${knownTotal ? '' : ' · total unavailable'}` : '';
  if (units.textContent !== message) units.textContent = message;
}
