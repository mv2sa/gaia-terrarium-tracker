import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { fieldLabel, formatEvidenceValue, SECTION_STATES, summaryWindows } from './view-model.js';

const e = escapeHtml;
const attr = escapeAttr;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isScalar = value => value === null || typeof value !== 'object';

function childPath(path, key) { return path ? `${path}.${key}` : key; }

function evidenceLabel(key, path) {
  const codeMap = /(?:^|\.)(?:excluded|exclusions|source_exclusions|status_counts|qualification_counts)(?:\.|$)/.test(path);
  return e(fieldLabel(key)) + (codeMap ? ` <code class="reports-evidence-code">${e(key)}</code>` : '');
}

function tableCell(value, key, path, unit) {
  if (isScalar(value)) return e(formatEvidenceValue(value, key, path, unit));
  return `<details class="reports-cell-details"><summary>${e(fieldLabel(key))} details</summary>${renderEvidence(value, { title: fieldLabel(key), path: childPath(path, key), unit })}</details>`;
}

// Every allowlisted field and array member is retained. Disclosure is presentation, not sampling.
export function renderEvidence(value, { title = 'Evidence', path = '', unit = 'c' } = {}) {
  if (isScalar(value)) return `<p class="reports-record-text">${e(formatEvidenceValue(value, path.split('.').at(-1), path, unit))}</p>`;
  if (Array.isArray(value)) {
    if (!value.length) return '<p class="evidence-meta">No entries returned.</p>';
    if (!value.every(isObject)) return `<ol class="reports-record-list">${value.map((entry, index) => `<li>${renderEvidence(entry, { title: `${title} ${index + 1}`, path, unit })}</li>`).join('')}</ol>`;
    const keys = [...new Set(value.flatMap(entry => Object.keys(entry)))];
    if (!keys.length) return `<p class="evidence-meta">${value.length} empty records returned.</p>`;
    return `<div class="reports-table-scroll" role="region" aria-label="${attr(title)} table" tabindex="0"><table data-report-table><caption>${e(title)} · ${value.length} ${value.length === 1 ? 'record' : 'records'}</caption><thead><tr>${keys.map(key => `<th scope="col">${evidenceLabel(key, path)}</th>`).join('')}</tr></thead><tbody>${value.map(entry => {
      const rowPath = entry.metric ? childPath(path, entry.metric) : path;
      return `<tr>${keys.map(key => `<td>${tableCell(entry[key], key, rowPath, unit)}</td>`).join('')}</tr>`;
    }).join('')}</tbody></table></div>`;
  }
  const entries = Object.entries(value);
  if (!entries.length) return '<p class="evidence-meta">No fields returned.</p>';
  const scalar = entries.filter(([, entry]) => isScalar(entry));
  const groups = entries.filter(([, entry]) => !isScalar(entry));
  return `${scalar.length ? `<dl class="reports-evidence-fields">${scalar.map(([key, entry]) => `<div><dt>${evidenceLabel(key, path)}</dt><dd>${e(formatEvidenceValue(entry, key, path, unit))}</dd></div>`).join('')}</dl>` : ''}${groups.map(([key, entry]) => `<section class="reports-evidence-group"><h5>${e(fieldLabel(key))}</h5>${renderEvidence(entry, { title: fieldLabel(key), path: childPath(path, key), unit })}</section>`).join('')}`;
}

function statLine(label, value, key, path, unit) {
  const formatted = formatEvidenceValue(value, key, path, unit);
  const text = /_ms$/.test(key) ? formatted.replace(/ \([^)]+ ms\)$/, '') : formatted;
  return `<div><dt>${e(label)}</dt><dd>${e(text)}</dd></div>`;
}

function metricSummary(metric, key, unit) {
  const label = key === 'temp_c' ? 'Air temperature' : 'Relative humidity';
  if (!metric || typeof metric !== 'object') return `<section><h5>${label}</h5><p class="evidence-meta">Metric evidence unavailable. Review the source status in the full details.</p></section>`;
  const stats = metric.sample_stats || {};
  const duration = metric.duration || {};
  const path = key;
  const lines = [statLine('Minimum', stats.min, 'min', path, unit), statLine('Maximum', stats.max, 'max', path, unit)];
  if (stats.mean !== undefined) lines.push(statLine('Mean', stats.mean, 'mean', path, unit));
  if (metric.sample_count !== undefined || stats.count !== undefined) lines.push(statLine('Recorded samples', metric.sample_count ?? stats.count, 'count', path, unit));
  if (duration.coverage_pct !== undefined) lines.push(statLine('Measurement coverage', duration.coverage_pct, 'coverage_pct', path, unit));
  const durationKey = ['covered_duration_ms', 'known_duration_ms', 'known_duration_hours', 'covered_duration_hours'].find(candidate => duration[candidate] !== undefined);
  if (durationKey) lines.push(statLine('Supported duration', duration[durationKey], durationKey, path, unit));
  return `<section class="reports-summary-metric"><h5>${label}</h5>${metric.available === false || duration.available === false ? '<p class="evidence-meta">Some duration evidence is unavailable. Review the full details.</p>' : ''}<dl class="reports-summary-values">${lines.join('')}</dl></section>`;
}

function probeSummary(probe, unit) {
  const metrics = probe.metrics || {};
  const name = probe.name || probe.recorded_label || probe.series_id || 'Probe';
  return `<article class="reports-probe-card" data-report-probe="${attr(probe.series_id || probe.label || name)}"><h4>${e(name)}</h4>${metricSummary(metrics.temp_c, 'temp_c', unit)}${metricSummary(metrics.humidity_pct, 'humidity_pct', unit)}${probe.target_ranges || probe.targets ? `<section class="reports-evidence-group"><h5>Saved target range evidence</h5>${renderEvidence(probe.target_ranges || probe.targets, { title: `${name} target evidence`, unit })}</section>` : ''}</article>`;
}

function climateSummary(telemetry, unit) {
  if (!telemetry) return '';
  const summary = telemetry.summary;
  const windows = summaryWindows(summary);
  const climate = windows.map(window => {
    const probes = window.probes || [];
    const bounds = window.window || {};
    const start = bounds.start_at || (Number.isFinite(bounds.start_ms) ? new Date(bounds.start_ms).toISOString() : null);
    const end = bounds.end_at || (Number.isFinite(bounds.end_ms) ? new Date(bounds.end_ms).toISOString() : null);
    const coverageNotice = bounds.is_clamped && bounds.effective_start_date
      ? `<p class="evidence-meta">Recording began on ${e(bounds.effective_start_date)}. Calculations cover this shorter recorded window; the requested dates remain above.</p>` : '';
    return `<section class="reports-summary-window"><h3>${e(window.label || bounds.label || fieldLabel(bounds.id || 'Selected report range'))}</h3>${start || end ? `<p class="evidence-meta">${e(start || 'Start unavailable')} – ${e(end || 'End unavailable')}</p>` : ''}${coverageNotice}<div class="reports-probe-grid">${probes.map(probe => probeSummary(probe, unit)).join('')}</div></section>`;
  }).join('');
  const sources = [['Historical readings', summary.history_status], ['Latest reading', summary.latest_status]];
  const sourceMarkup = `<dl class="reports-source-status">${sources.map(([label, state]) => `<div><dt>${label}</dt><dd data-report-source-state="${attr(state || 'unavailable')}">${e(formatEvidenceValue(state, 'status'))}</dd></div>`).join('')}</dl>`;
  return `<section class="reports-climate"><h3>Climate evidence</h3><p class="evidence-meta">SHT31 readings measure local air temperature and relative humidity at each probe, not surface temperature. Air dew point does not establish surface wetness or drying.</p>${sourceMarkup}${climate || '<p class="evidence-meta">No climate measurements were returned for this range. Review the source and section states; missing measurements are not a welfare assessment.</p>'}</section>`;
}

function contextSummary(report) {
  const targets = report.sections.find(section => section.key === 'targets');
  const targetMarkup = targets.records.length ? `<section class="reports-summary-window"><h3>Saved target context</h3><p class="evidence-meta">Keeper-saved target ranges, not welfare thresholds. Historical measurements are separate evidence.</p>${renderEvidence(targets.records, { title: 'Saved target ranges', path: 'targets', unit: report.temperature_unit })}</section>` : '';
  const events = report.telemetry?.details?.event_response;
  if (!events) return targetMarkup;
  const eventWindows = events.evidence?.windows || [];
  const counts = eventWindows.flatMap(window => (window.signatures || []).map(signature => ({
    window: window.window?.id, signature: signature.signature, probe: signature.probe_name || signature.probe_id,
    metric: signature.metric, scheduled_count: signature.scheduled_count, qualifying_count: signature.qualifying_count,
    confounded: signature.confounded, compound: signature.compound, status_counts: signature.status_counts,
    contributing_samples: { baseline: signature.statistics?.baseline_mean?.n ?? null,
      first_60_coverage: signature.coverage?.first60_pct?.n ?? null, full_120_coverage: signature.coverage?.full120_pct?.n ?? null }
  })));
  return `${targetMarkup}<section class="reports-summary-window"><h3>Schedule-aligned evidence</h3><p class="evidence-meta">Current saved schedules are applied retrospectively; historical revisions are unavailable. Associations do not establish causation. Scheduled counts do not confirm that equipment operated.</p>${events.scheduleStatus ? `<p class="evidence-meta">Schedule context: ${e(fieldLabel(events.scheduleStatus))}</p>` : ''}${counts.length ? renderEvidence(counts, { title: 'Scheduled and coverage-qualified responses', unit: report.temperature_unit }) : '<p class="evidence-meta">No schedule-response summary is available. Review the full details for source, coverage and response-period limitations.</p>'}</section>`;
}

export function renderReport(ctx, report) {
  const doc = ctx.deps.document;
  const unit = report.temperature_unit;
  const period = report.period;
  doc.getElementById('reports-metadata').innerHTML = `<div><p class="evidence-eyebrow">${report.scope.kind === 'reference' ? 'Reference zone · ambient evidence' : 'Enclosure evidence'}</p><h3>${e(report.scope.name)}</h3>${report.scope.kind === 'reference' ? '<p class="evidence-meta">Ambient reference measurements, not an animal-enclosure assessment.</p>' : ''}</div><dl class="reports-metadata-fields"><div><dt>Report dates</dt><dd>${e(period.startDate)} – ${e(period.endDate)} (inclusive)</dd></div><div><dt>Installation timezone</dt><dd>${e(period.timezone)}</dd></div><div><dt>Report instant</dt><dd><time datetime="${attr(period.instantIso)}">${e(period.instantIso)}</time></dd></div><div><dt>Final date</dt><dd>${period.finalDatePartial ? 'Partial through the report instant' : 'Complete'}</dd></div><div><dt>Temperature display</dt><dd>${unit === 'f' ? 'Fahrenheit (°F)' : 'Celsius (°C)'} · source measurements remain Celsius</dd></div></dl>`;
  const inventory = `<section class="reports-section-inventory"><h3>Report sections</h3><ul>${report.sections.map(section => `<li data-report-section-state="${attr(section.state)}"><strong>${e(section.label)}</strong><span>${e(SECTION_STATES[section.state])}${['included', 'partial'].includes(section.state) ? ` · ${section.records.length} ${section.records.length === 1 ? 'record' : 'records'}` : ''}</span>${section.reason ? `<small>${e(fieldLabel(section.reason))}</small>` : ''}</li>`).join('')}</ul></section>`;
  doc.getElementById('reports-summary').innerHTML = climateSummary(report.telemetry, unit) + contextSummary(report) + inventory;
  doc.getElementById('reports-details-content').innerHTML = report.sections.map(section => `<section class="reports-full-section" data-report-section="${attr(section.key)}"><h3>${e(section.label)}</h3><p class="reports-section-state" data-report-section-state="${attr(section.state)}">${e(SECTION_STATES[section.state])}${section.reason ? ` · ${e(fieldLabel(section.reason))}` : ''}</p>${renderEvidence(section.records, { title: section.label, path: section.key, unit })}${section.markdown ? `<details class="reports-section-text"><summary>Complete ${e(section.label.toLowerCase())} text</summary><pre class="reports-markdown-text">${e(section.markdown)}</pre></details>` : ''}${section.key === 'sensors' && report.telemetry ? `<div class="reports-telemetry-details"><h4>Complete telemetry evidence</h4><p class="evidence-meta">Current saved schedules are applied retrospectively; historical schedule revisions are unavailable. Schedule-aligned associations do not establish causation. Partial response periods, sample counts, timing uncertainty, exclusions and gaps remain part of the evidence.</p><details class="reports-summary-projection"><summary>Complete server summary</summary>${renderEvidence(report.telemetry.summary, { title: 'Telemetry summary', path: 'telemetry.summary', unit })}</details>${renderEvidence(report.telemetry.details, { title: 'Telemetry evidence', path: 'telemetry', unit })}</div>` : ''}</section>`).join('');
  doc.getElementById('reports-markdown-text').textContent = report.markdown;
  doc.getElementById('reports-details').open = false;
  doc.getElementById('reports-markdown').open = false;
  doc.getElementById('reports-result').hidden = false;
  doc.getElementById('btn-download-report').disabled = false;
}
