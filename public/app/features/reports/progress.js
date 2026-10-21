const STAGES = Object.freeze({ acquisition: 'Reading retained evidence', calculation: 'Calculating climate evidence',
  records: 'Preparing saved records', formatting: 'Formatting report', saving: 'Saving report' });
const UNITS = Object.freeze({ history_rows: 'history rows', windows: 'windows', sections: 'sections', report: 'reports', work_items: 'work items' });
// Only the server can account for completed work. The small initial reserve is
// explicitly waiting activity, never invented stage completion or an ETA.
const ACTIVITY_CAP = 8;

function safeAction(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  const unsafe = /\p{Cc}|https?:\/\/|(?:^|\s)(?:\/\S|[a-z]:\\)|\b(?:error|exception|traceback|token|password|secret|authorization|api[_ ]?key)\s*[:=]/iu;
  return text.length <= 240 && !unsafe.test(text) ? text : '';
}

export function renderProgress(doc, data, { reset = false, complete = false, activityMs } = {}) {
  const step = Number.isInteger(data?.step) && Number.isInteger(data?.total_steps)
    && data.step > 0 && data.step <= data.total_steps ? `Stage ${data.step} of ${data.total_steps}: ` : '';
  const stageLabel = Object.hasOwn(STAGES, data?.stage) ? STAGES[data.stage] : 'Generating report…';
  const action = safeAction(data?.action);
  const label = action || stageLabel;
  const stage = doc.getElementById('reports-progress-stage');
  const activityOnly = Number.isFinite(activityMs);
  const text = complete ? 'Report ready' : reset ? 'Requesting report…' : activityOnly ? stage.textContent : step + label;
  if (stage.textContent !== text) stage.textContent = text;
  const bar = doc.getElementById('reports-progress-bar');
  const previous = Number(bar.getAttribute('aria-valuenow')) || 1;
  if (reset) bar.dataset.reportedProgress = '';
  const pct = typeof data?.pct === 'number' && Number.isFinite(data.pct) && data.pct >= 0 && data.pct <= 99 ? data.pct : 0;
  if (!activityOnly && pct > 0) bar.dataset.reportedProgress = String(Math.max(Number(bar.dataset.reportedProgress) || 0, Math.floor(pct)));
  const activity = activityOnly ? Math.min(ACTIVITY_CAP, 1 + Math.floor(Math.max(0, activityMs) / 5000)) : 1;
  const value = complete ? 100 : reset ? 1 : Math.min(99, Math.max(previous, Math.floor(pct), activity));
  const percentage = complete ? '100%' : `Estimated ${Number(bar.dataset.reportedProgress) >= value ? '' : 'activity '}${value}%`;
  bar.setAttribute('aria-valuenow', String(value));
  bar.setAttribute('aria-valuetext', `${percentage} · ${text}`);
  doc.getElementById('reports-progress-fill').style.width = `${value}%`;
  doc.getElementById('reports-progress-percent').textContent = percentage;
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
