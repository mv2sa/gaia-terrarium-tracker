import { formatWeightDate, installationDate } from '../values.js';
import { weightDefinition } from './definitions.js';
import { seriesName } from '../lengths/values.js';
import { TARGET_HELP, targetDisplay, weightTargetBands } from '../target-values.js';
import { targetBandValues } from '../../../domain/chart-options.js';
import { telemetryOverlayPlugin } from '../../trends/telemetry-overlays.js';
import { handOffResidentFocus } from '../../residents/history-focus.js';

export function measurementDialogMarkup(unavailable = false) {
  return `<div class="weight-dialog-card glass-card" role="dialog" aria-modal="true" aria-labelledby="weight-title">
    <header class="weight-dialog-header">
      <span id="weight-draft-status" class="evidence-meta" role="status" hidden></span>
      <span class="evidence-eyebrow">Resident record</span>
      <button type="button" class="btn-close" data-weight-close aria-label="Close measurements">×</button>
    </header>
    <div class="weight-dialog-body">
      <h2 id="weight-title" tabindex="-1">${unavailable ? 'Measurements unavailable' : 'Measurements'}</h2>
    ${unavailable ? '' : '<div class="measurement-tabs" role="tablist" aria-label="Measurement"><button type="button" id="weight-tab" role="tab" data-measurement-tab="weight" aria-controls="weight-panel" aria-selected="true" tabindex="0">Weight</button><button type="button" id="length-tab" role="tab" data-measurement-tab="length" aria-controls="length-panel" aria-selected="false" tabindex="-1">Length</button></div>'}
      ${unavailable ? '<p role="alert">Access or context changed. Previous resident details have been cleared. Close this dialog and open an authorized resident’s measurements.</p>' : '<section id="weight-panel" role="tabpanel" aria-labelledby="weight-tab"></section><section id="length-panel" role="tabpanel" aria-labelledby="length-tab" hidden></section>'}
    </div>
  </div>`;
}
function lengthSeriesMarkup() {
  return '<div class="form-group length-series"><label for="length-series">History measurement type</label><select id="length-series" class="custom-select"><option value="svl">Snout-Vent Length</option><option value="total" selected>Total Length</option></select></div>';
}
function lengthTypeMarkup() {
  return `<div class="form-group full-width"><label for="length-type">Measurement type</label><select id="length-type" class="custom-select" required><option value="">Choose a measurement type</option><option value="svl">Snout-Vent Length</option><option value="total">Total Length</option><option value="other">Other</option></select></div>
    <div id="length-label-group" class="form-group full-width" hidden><label for="length-label">Measurement label</label><input id="length-label" type="text" list="length-labels" data-preserve-whitespace="true" autocomplete="off" aria-describedby="length-label-help"><datalist id="length-labels"></datalist><span id="length-label-help" class="evidence-meta">Choose an existing label or enter a new one.</span></div>`;
}

export function measurementPanelMarkup(definition = weightDefinition, archived = false) {
  const options = definition.units.map(unit => `<option value="${unit}">${unit}</option>`).join('');
  return `      <p id="${definition.id}-context" class="section-desc"></p>
      <div class="weight-preference"><label class="form-label" for="${definition.id}-display-unit">Shared display unit</label><select id="${definition.id}-display-unit" class="custom-select">${options}</select><span id="${definition.id}-preference-status" role="status"></span></div>
      ${definition.target ? `<section id="weight-target-group" class="weight-target-group" aria-labelledby="weight-target-title"${archived ? ' hidden' : ''}>
        <h3 id="weight-target-title">Weight target</h3><p id="weight-target-help" class="section-desc">${TARGET_HELP}</p>
        ${archived ? '<p id="weight-target-readonly" class="weight-target-bounds"></p><p class="evidence-meta">Archived resident · Read-only</p>' : `<form id="weight-target-form" novalidate>
          <fieldset id="weight-target-fields" aria-describedby="weight-target-help"><legend class="visually-hidden">Weight target values</legend><div class="weight-target-grid">
            <div class="form-group"><label for="weight-target-lower">Lower value</label><input id="weight-target-lower" data-target-bound="lower" type="text" inputmode="decimal" data-preserve-whitespace="true" autocomplete="off" required aria-describedby="weight-target-help"></div>
            <div class="form-group"><label for="weight-target-upper">Upper value</label><input id="weight-target-upper" data-target-bound="upper" type="text" inputmode="decimal" data-preserve-whitespace="true" autocomplete="off" required aria-describedby="weight-target-help"></div>
            <div class="form-group"><label for="weight-target-unit">Target unit</label><select id="weight-target-unit" data-target-bound="unit" class="custom-select">${options}</select></div>
          </div></fieldset>
          <div class="weight-target-actions"><button type="submit" id="weight-target-save" class="btn secondary">Save target</button><button type="button" id="weight-target-clear" class="btn tertiary" hidden>Clear target</button></div>
        </form>`}
        <p id="weight-target-status" role="status" aria-live="polite" hidden></p>
      </section>` : ''}
      ${definition.id === 'length' ? lengthSeriesMarkup() : ''}
      <section class="weight-history" aria-label="Recorded ${definition.plural}">
        <p id="${definition.id}-history-status" role="status" aria-live="polite" hidden></p>
        ${definition.target ? '<p id="weight-target-summary" class="weight-target-bounds" hidden></p>' : ''}
        <div class="weight-chart-shell"><canvas id="${definition.id}-chart" role="img" aria-label="Recorded ${definition.plural} by date. Use Edit ${definition.id} to read exact values and earlier versions." aria-describedby="${definition.id}-accessible-values"></canvas><div id="${definition.id}-chart-state" class="chart-plot-state" data-chart-state="loading"><div class="chart-plot-state-body"><span class="chart-state-spinner" aria-hidden="true"></span><span>Loading ${definition.id} history…</span></div></div></div>
        <div id="${definition.id}-accessible-values" class="visually-hidden"></div>
        <div class="weight-history-actions"><button type="button" class="btn secondary" data-${definition.id}-correct>Edit ${definition.id}</button><button type="button" class="btn secondary" data-${definition.id}-more hidden>Load more dates</button><button type="button" class="btn secondary" data-${definition.id}-reload hidden>Retry loading</button><a class="btn secondary" id="${definition.id}-export-json" download>Export JSON</a><a class="btn secondary" id="${definition.id}-export-csv" download>Export CSV</a></div>
      </section>
      <form id="${definition.id}-entry-form" class="weight-entry-form" novalidate>
        <h3 id="${definition.id}-entry-title">Record a ${definition.id}</h3><p id="${definition.id}-correction-copy" class="section-desc" hidden>Choose a date to read its ${definition.id} and earlier versions. Saving a correction keeps the original.</p>
        <div id="${definition.id}-date-picker" hidden><label for="${definition.id}-recorded-date">Recorded dates shown in the graph</label><select id="${definition.id}-recorded-date" class="custom-select"><option value="">Choose a recorded date</option></select><p class="evidence-meta">Load more dates above, or enter any date below to look through all history.</p></div>
        <div class="form-group"><label for="${definition.id}-measured">Measurement date</label><input id="${definition.id}-measured" type="date" class="custom-date-input" required aria-describedby="${definition.id}-timezone"><span id="${definition.id}-timezone" class="evidence-meta"></span></div>
        <p id="${definition.id}-date-status" role="status" aria-live="polite" hidden></p>
        <button type="button" class="btn secondary" data-${definition.id}-date-retry hidden>Retry date</button>
        <fieldset id="${definition.id}-entry-fields"><legend class="visually-hidden">Measurement</legend><div class="form-grid">${definition.id === 'length' ? lengthTypeMarkup() : ''}
          <div class="form-group"><label for="${definition.id}-value">${definition.name}</label><input id="${definition.id}-value" type="text" inputmode="decimal" data-preserve-whitespace="true" autocomplete="off" ${definition.id === 'weight' ? 'placeholder="e.g. 42.50"' : ''} required></div>
          <div class="form-group"><label for="${definition.id}-unit">Unit entered</label><select id="${definition.id}-unit" class="custom-select">${options}</select></div>
           <div class="form-group full-width"><label for="${definition.id}-note">Note <span class="evidence-meta">Optional</span></label><textarea id="${definition.id}-note" rows="3" data-preserve-whitespace="true" ${definition.id === 'weight' ? 'placeholder="Optional context about this measurement"' : ''}></textarea></div>
        </div></fieldset>
        <details id="${definition.id}-amendments" hidden><summary>Original entry &amp; amendments</summary><div id="${definition.id}-amendment-values"></div></details>
        <p id="${definition.id}-save-status" role="status" aria-live="polite" hidden></p>
        <div class="weight-entry-actions"><button type="submit" class="btn primary" id="${definition.id}-save">Save ${definition.id}</button><button type="button" class="btn secondary" data-${definition.id}-new hidden>Cancel correction</button></div>
      </form>
  `;
}

function text(doc, tag, value, className) {
  const node = doc.createElement(tag); node.textContent = value;
  if (className) node.className = className;
  return node;
}

export function renderMeasurementValues(doc, view, definition = weightDefinition) {
  const root = doc.getElementById(`${definition.id}-accessible-values`);
  const list = doc.createElement('ul');
  const summary = doc.getElementById(`${definition.id}-target-summary`);
  if (summary) { summary.textContent = view.target ? targetDisplay(view.target, view.unit).text : ''; summary.hidden = !view.target; }
  if (view.target) list.append(text(doc, 'li', summary.textContent));
  if (view.target && !view.items.length) list.append(text(doc, 'li', 'No weights recorded yet.'));
  for (const item of view.items) list.append(text(doc, 'li', `${formatWeightDate(item.measured_date)}: ${definition.display(item.source_value, view.unit, item.source_unit)} ${view.unit}`));
  root.replaceChildren(list);
  const select = doc.getElementById(`${definition.id}-recorded-date`), previous = select.value;
  select.replaceChildren(new Option('Choose a recorded date', ''));
  for (const item of view.items) select.add(new Option(`${formatWeightDate(item.measured_date)} · ${definition.display(item.source_value, view.unit, item.source_unit)} ${view.unit}`, item.measured_date));
  select.value = previous;
}

export function renderMeasurementAmendments(doc, records, timezone, formatTime, definition = weightDefinition) {
  const root = doc.getElementById(`${definition.id}-amendment-values`); root.replaceChildren();
  doc.getElementById(`${definition.id}-amendments`).hidden = !records.length;
  for (const record of records) {
    const entry = doc.createElement('div'); entry.className = 'weight-amendment';
    entry.append(text(doc, 'strong', `${record.source_value} ${record.source_unit}${record.effective === false ? ' · Earlier version' : ' · Current'}`));
    if (definition.id === 'length') entry.append(text(doc, 'p', seriesName(record), 'evidence-meta'));
    entry.append(text(doc, 'p', formatWeightDate(record.measured_date), 'evidence-meta'));
    entry.append(text(doc, 'p', `Entered ${formatTime(record.entered_at, timezone)} · ${record.actor?.label || 'Keeper'}`, 'evidence-meta'));
    if (record.note) entry.append(text(doc, 'p', record.note, 'weight-note'));
    root.append(entry);
  }
}

export function renderMeasurementChart(ctx, view, definition = weightDefinition) {
  const doc = ctx.deps.document;
  view.chart?.destroy(); view.chart = null;
  const canvas = doc.getElementById(`${definition.id}-chart`), state = doc.getElementById(`${definition.id}-chart-state`);
  const Chart = ctx.deps.window.Chart;
  if ((!view.items.length && !view.target) || !Chart) {
    state.hidden = false; state.dataset.chartState = 'empty';
    state.textContent = view.items.length ? `Graph unavailable. Use Edit ${definition.id} to read recorded dates and values.` : definition.id === 'length' && view.seriesKey === 'total' ? 'No Total Length measurements recorded yet.' : `No ${definition.plural} recorded yet.`;
    return;
  }
  const color = name => ctx.deps.window.getComputedStyle(canvas).getPropertyValue(name).trim();
  const items = view.items.slice().sort((a, b) => a.measured_date.localeCompare(b.measured_date));
  const times = items.map(item => Date.parse(`${item.measured_date}T00:00:00Z`));
  const first = times.length ? times.reduce((min, value) => Math.min(min, value), Infinity)
    : Date.parse(`${installationDate(new Date(), view.timezone || 'UTC')}T00:00:00Z`);
  const last = times.length ? times.reduce((max, value) => Math.max(max, value), -Infinity) : first;
  const padding = first === last ? 43200000 : Math.max(86400000, (last - first) * 0.04);
  const targetBands = definition.target ? weightTargetBands(view.target, view.unit, color) : [];
  const points = items.map((item, index) => ({ x: times[index], y: definition.plot(item[definition.canonical], view.unit) }));
  const values = [...points.map(point => point.y), ...targetBandValues(targetBands)];
  const min = Math.min(...values), max = Math.max(...values);
  const yPadding = Math.max((max - min) * 0.12, max * 0.04);
  // Length frames only recorded positive values; it has no zero baseline or target.
  const bounds = targetBands.length || definition.id === 'length' ? { min: Math.max(min / 2, min - yPadding), max: max + yPadding } : {};
  view.chart = new Chart(canvas, { type: 'scatter', data: { datasets: [{ label: `${definition.name} (${view.unit})`,
    data: points,
    pointRadius: 4, pointHoverRadius: 6, pointBorderWidth: 1, backgroundColor: color('--chart-temperature'), borderColor: color('--chart-temperature'),
    showLine: true, borderWidth: 2, tension: 0, spanGaps: false, fill: false }] },
  plugins: [telemetryOverlayPlugin],
  options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { display: false }, telemetryOverlays: { targetBands },
    tooltip: { callbacks: { title: contexts => formatWeightDate(items[contexts[0].dataIndex].measured_date), label: context => { const item = items[context.dataIndex]; return `${definition.display(item.source_value, view.unit, item.source_unit)} ${view.unit}`; } } } },
    scales: { x: { type: 'linear', min: first - padding, max: last + padding, ticks: { maxTicksLimit: 4, color: color('--text-secondary'), callback: value => formatWeightDate(new Date(value).toISOString().slice(0, 10)) }, grid: { color: color('--chart-grid') } },
      y: { beginAtZero: false, ...bounds, title: { display: true, text: `${definition.name} (${view.unit})`, color: color('--text-secondary') }, ticks: { color: color('--text-secondary'), callback: value => definition.axis(value, view.unit) }, grid: { color: color('--chart-grid') } } } } });
  if (doc.activeElement === state) handOffResidentFocus(doc.getElementById(`${definition.id}-entry-title`), state);
  state.hidden = true;
}
