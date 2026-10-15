const STAGES = Object.freeze({ acquisition: 'Reading retained evidence', calculation: 'Calculating climate evidence',
  records: 'Preparing saved records', formatting: 'Formatting report', saving: 'Saving report' });
const CHECKPOINTS = Object.freeze({ acquisition: 0, calculation: 40, records: 75, formatting: 90, saving: 97 });
const UNITS = Object.freeze({ history_rows: 'history rows', windows: 'windows', sections: 'sections', report: 'reports' });

function safeAction(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  const unsafe = /\p{Cc}|https?:\/\/|(?:^|\s)(?:\/\S|[a-z]:\\)|\b(?:error|exception|traceback|token|password|secret|authorization|api[_ ]?key)\s*[:=]/iu;
  return text.length <= 240 && !unsafe.test(text) ? text : '';
}

export function renderProgress(doc, data, { reset = false, complete = false } = {}) {
  const step = Number.isInteger(data?.step) && Number.isInteger(data?.total_steps)
    && data.step > 0 && data.step <= data.total_steps ? `Stage ${data.step} of ${data.total_steps}: ` : '';
  const stageLabel = Object.hasOwn(STAGES, data?.stage) ? STAGES[data.stage] : 'Generating report…';
  const action = safeAction(data?.action);
  const label = action || stageLabel;
  const stage = doc.getElementById('reports-progress-stage');
  const text = complete ? 'Report ready' : reset ? 'Requesting report…' : step + label;
  if (stage.textContent !== text) stage.textContent = text;
  const bar = doc.getElementById('reports-progress-bar');
  const confirmed = Number(bar.getAttribute('aria-valuenow')) || 0;
  const pct = typeof data?.pct === 'number' && Number.isFinite(data.pct) && data.pct >= 0 && data.pct <= 99
    ? data.pct : Object.hasOwn(CHECKPOINTS, data?.stage) && !Object.hasOwn(data, 'pct') ? CHECKPOINTS[data.stage] : confirmed;
  const value = complete ? 100 : reset ? 0 : Math.max(confirmed, pct);
  bar.setAttribute('aria-valuenow', String(value));
  bar.setAttribute('aria-valuetext', `${value}% · ${text}`);
  doc.getElementById('reports-progress-fill').style.width = `${value}%`;
  doc.getElementById('reports-progress-percent').textContent = `${value}%`;
  const units = doc.getElementById('reports-progress-units');
  const completed = data?.completed_units;
  const total = data?.total_units;
  const knownWork = Number.isInteger(completed) && completed >= 0 && Object.hasOwn(UNITS, data?.unit);
  const knownTotal = knownWork && Number.isInteger(total) && total > 0 && completed <= total;
  units.hidden = !knownWork || complete;
  const message = knownWork ? `${completed}${knownTotal ? ` of ${total}` : ''} ${UNITS[data.unit]} completed in this stage${knownTotal ? '' : ' · total unavailable'}` : '';
  if (units.textContent !== message) units.textContent = message;
}
