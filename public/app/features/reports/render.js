import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { fieldLabel, formatEvidenceValue, SECTION_STATES, summaryWindows } from './view-model.js';
import { targetsSummary } from './targets.js';
import { changesSummary } from './changes.js';
import { appendRapidChangesSummary } from './rapid-changes.js';

const e = escapeHtml;
const attr = escapeAttr;

export function reportInstant(instant, timezone) {
  if (typeof instant !== 'string' || !Number.isFinite(Date.parse(instant))) return 'Time unavailable';
  if (!timezone || (['UTC', 'Etc/UTC'].includes(timezone) && instant.endsWith('Z'))) return instant;
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, dateStyle: 'short', timeStyle: 'medium'
  });
  const date = new Date(instant);
  const offset = new Intl.DateTimeFormat('en', { timeZone: timezone, timeZoneName: 'longOffset' })
    .formatToParts(date).find(part => part.type === 'timeZoneName').value;
  return `${formatter.format(date)} ${timezone} (${offset})`;
}

function statLine(label, value, key, path, unit) {
  const formatted = formatEvidenceValue(value, key, path, unit);
  const text = /_ms$/.test(key) ? formatted.replace(/ \([^)]+ ms\)$/, '') : formatted;
  return `<div><dt>${e(label)}</dt><dd>${e(text)}</dd></div>`;
}

function metricSummary(metric, key, unit) {
  const label = key === 'temp_c' ? 'Air temperature' : 'Relative humidity';
  if (!metric || typeof metric !== 'object') return `<section><h5>${label}</h5><p class="evidence-meta">Metric evidence unavailable.</p></section>`;
  const stats = metric.sample_stats || {};
  const duration = metric.duration || {};
  const path = key;
  const lines = [statLine('Minimum', stats.min, 'min', path, unit), statLine('Maximum', stats.max, 'max', path, unit)];
  if (stats.mean !== undefined) lines.push(statLine('Mean', stats.mean, 'mean', path, unit));
  if (metric.sample_count !== undefined || stats.count !== undefined) lines.push(statLine('Recorded samples', metric.sample_count ?? stats.count, 'count', path, unit));
  if (duration.coverage_pct !== undefined) lines.push(statLine('Measurement coverage', duration.coverage_pct, 'coverage_pct', path, unit));
  const durationKey = ['covered_duration_ms', 'known_duration_ms', 'known_duration_hours', 'covered_duration_hours'].find(candidate => duration[candidate] !== undefined);
  if (durationKey) lines.push(statLine('Supported duration', duration[durationKey], durationKey, path, unit));
  return `<section class="reports-summary-metric"><h5>${label}</h5>${metric.available === false || duration.available === false ? '<p class="evidence-meta">Some duration evidence is unavailable.</p>' : ''}<dl class="reports-summary-values">${lines.join('')}</dl></section>`;
}

function probeSummary(probe, unit) {
  const metrics = probe.metrics || {};
  const name = probe.name || probe.recorded_label || probe.series_id || 'Probe';
  return `<article class="reports-probe-card" data-report-probe="${attr(probe.series_id || probe.label || name)}"><h4>${e(name)}</h4>${metricSummary(metrics.temp_c, 'temp_c', unit)}${metricSummary(metrics.humidity_pct, 'humidity_pct', unit)}</article>`;
}

function climateSummary(telemetry, unit, section, timezone) {
  if (!telemetry) return `<section class="reports-climate"><h3>Climate evidence</h3><p class="reports-section-state">${e(section.state === 'included' ? 'Climate measurements unavailable for this report.' : SECTION_STATES[section.state])}${section.reason ? ` · ${e(fieldLabel(section.reason))}` : ''}</p></section>`;
  const summary = telemetry.summary;
  const windows = summaryWindows(summary);
  const climate = windows.map(window => {
    const probes = window.probes || [];
    const bounds = window.window || {};
    const start = bounds.start_at || (Number.isFinite(bounds.start_ms) ? new Date(bounds.start_ms).toISOString() : null);
    const end = bounds.end_at || (Number.isFinite(bounds.end_ms) ? new Date(bounds.end_ms).toISOString() : null);
    const coverageNotice = bounds.is_clamped && bounds.effective_start_date
      ? `<p class="evidence-meta">Recording began on ${e(bounds.effective_start_date)}. Calculations cover this shorter recorded window; the requested dates remain above.</p>` : '';
    const range = start || end ? `<p class="evidence-meta">${e(start ? reportInstant(start, timezone) : 'Start unavailable')} – ${e(end ? reportInstant(end, timezone) : 'End unavailable')}</p>` : '';
    return `<section class="reports-summary-window"><h3>${e(window.label || bounds.label || fieldLabel(bounds.id || 'Selected report range'))}</h3>${range}${coverageNotice}<div class="reports-probe-grid">${probes.map(probe => probeSummary(probe, unit)).join('')}</div></section>`;
  }).join('');
  const sources = [['Historical readings', summary.history_status], ['Reading at generation', summary.latest_status]];
  const sourceMarkup = `<dl class="reports-source-status">${sources.map(([label, state]) => `<div><dt>${label}</dt><dd data-report-source-state="${attr(state || 'unavailable')}">${e(formatEvidenceValue(state, 'status'))}</dd></div>`).join('')}</dl>`;
  return `<section class="reports-climate"><h3>Climate evidence</h3><details class="reports-info"><summary>About sensor measurements</summary><p class="evidence-meta">SHT31 readings measure local air temperature and relative humidity at each probe, not surface temperature. Air dew point does not establish surface wetness or drying. Coverage and supported duration describe recorded evidence, not a welfare assessment.</p></details>${sourceMarkup}${climate || '<p class="evidence-meta">No climate measurements were returned for this range. Review the source and section states.</p>'}</section>`;
}

export function renderReport(ctx, report, snapshot) {
  const doc = ctx.deps.document;
  const unit = report.temperature_unit;
  const period = report.period;
  doc.getElementById('reports-metadata').innerHTML = `<div><p class="evidence-eyebrow">${report.scope.kind === 'reference' ? 'Reference zone · ambient evidence' : 'Enclosure evidence'}</p><h3>${e(report.scope.name)}</h3>${report.scope.kind === 'reference' ? '<p class="evidence-meta">Ambient reference measurements, not an animal-enclosure assessment.</p>' : ''}</div><dl class="reports-metadata-fields"><div><dt>Report dates</dt><dd>${e(period.startDate)} – ${e(period.endDate)} (inclusive)</dd></div><div><dt>Installation timezone</dt><dd>${e(period.timezone)}</dd></div><div><dt>Report instant</dt><dd><time datetime="${attr(period.instantIso)}">${e(reportInstant(period.instantIso, period.timezone))}</time></dd></div><div><dt>Final date</dt><dd>${period.finalDatePartial ? 'Partial through the report instant' : 'Complete'}</dd></div><div><dt>Temperature display</dt><dd>${unit === 'f' ? 'Fahrenheit (°F)' : 'Celsius (°C)'} · source measurements remain Celsius</dd></div></dl>`;
  const saved = snapshot?.status === 'saved'
    ? `Saved snapshot · ${reportInstant(snapshot.saved_at, period.timezone)}. Not live data.`
    : 'Demo report · synthetic evidence. Not saved.';
  doc.getElementById('reports-metadata').insertAdjacentHTML('afterbegin', `<p class="reports-snapshot-label evidence-meta">${e(saved)}</p>`);
  const sensors = report.sections.find(section => section.key === 'sensors');
  const summary = doc.getElementById('reports-summary');
  const showSensors = sensors.state !== 'not_included';
  summary.innerHTML = showSensors ? climateSummary(report.telemetry, unit, sensors, period.timezone) : '';
  if (showSensors) appendRapidChangesSummary(summary, report);
  summary.insertAdjacentHTML('beforeend', targetsSummary(report) + changesSummary(report));
  doc.getElementById('reports-result').hidden = false;
  doc.getElementById('btn-download-report').disabled = false;
}
