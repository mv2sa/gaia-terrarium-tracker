const STAGES = Object.freeze({ acquisition: 'Reading retained evidence', calculation: 'Calculating climate evidence',
  records: 'Preparing saved records', formatting: 'Formatting report' });
const UNITS = Object.freeze({ history_rows: 'history rows', windows: 'windows', sections: 'sections' });

// Work counts describe only this server stage, never elapsed time or the whole report.
export function renderProgress(doc, data) {
  const step = Number.isInteger(data?.step) && Number.isInteger(data?.total_steps)
    && data.step > 0 && data.step <= data.total_steps ? `Stage ${data.step} of ${data.total_steps}: ` : '';
  const label = Object.hasOwn(STAGES, data?.stage) ? STAGES[data.stage]
    : typeof data?.action === 'string' && data.action.trim() ? data.action : 'Generating report…';
  const stage = doc.getElementById('reports-progress-stage');
  if (stage.textContent !== step + label) stage.textContent = step + label;
  const bar = doc.querySelector('#reports-progress progress');
  const units = doc.getElementById('reports-progress-units');
  const completed = data?.completed_units;
  const total = data?.total_units;
  const knownWork = Number.isInteger(completed) && completed >= 0 && Object.hasOwn(UNITS, data?.unit);
  const determinate = knownWork && Number.isInteger(total) && total > 0 && completed <= total;
  if (determinate) {
    if (!bar.hasAttribute('max') || bar.max !== total) bar.max = total;
    if (!bar.hasAttribute('value') || bar.value !== completed) bar.value = completed;
  }
  else { bar.removeAttribute('value'); bar.removeAttribute('max'); }
  units.hidden = !knownWork;
  const message = knownWork ? `${completed}${determinate ? ` of ${total}` : ''} ${UNITS[data.unit]} completed in this stage` : '';
  if (units.textContent !== message) units.textContent = message;
}
