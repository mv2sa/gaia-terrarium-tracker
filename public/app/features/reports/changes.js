import { escapeHtml as e, escapeAttr as attr } from '../../domain/html-escape.js';
import { fieldLabel, formatEvidenceValue } from './view-model.js';
import { CHANGE_STATES } from './changes-model.js';
import { reportDuration, reportNumber } from './format.js';
import { renderEvidence } from './evidence.js';

function stateText(container) {
  return `${CHANGE_STATES[container.status]}${container.reason ? ` · ${fieldLabel(container.reason)}` : ''}`;
}

function endpoint(endpoint, metric, label, unit) {
  return `<div class="reports-change-endpoint"><p class="evidence-eyebrow">${label} · <time datetime="${attr(endpoint.date)}">${e(endpoint.date)}</time></p><p class="reports-change-value">${e(formatEvidenceValue(endpoint.value, 'value', metric, unit))}</p><p class="evidence-meta">${e(reportNumber(endpoint.coverage_pct, { thresholds: [0, 100] }))}% coverage · ${e(reportDuration(endpoint.supported_ms))} supported of ${e(reportDuration(endpoint.duration_ms))} · ${endpoint.n} samples</p></div>`;
}

function comparison(row, unit) {
  const label = row.metric === 'temp_c' ? 'Air temperature' : 'Relative humidity';
  const heading = `<h5>${label}</h5><p class="evidence-meta">${e(row.name)}</p>`;
  if (row.status !== 'available') return `<article class="reports-probe-card reports-change-card">${heading}<p class="reports-section-state">Comparison unavailable${row.reason ? ` · ${e(fieldLabel(row.reason))}` : ''}</p></article>`;
  const delta = formatEvidenceValue(row.delta, 'delta', row.metric, unit);
  return `<article class="reports-probe-card reports-change-card">${heading}<p class="reports-change-delta">${e(delta)}</p><p class="evidence-meta">Supported-time mean difference</p><div class="reports-change-endpoints">${endpoint(row.from, row.metric, 'From', unit)}${endpoint(row.to, row.metric, 'To', unit)}</div><p class="evidence-meta reports-comparison-dates">${row.comparable_complete_dates ?? 'Unknown'} comparable of ${row.expected_complete_dates ?? 'unknown'} expected complete dates</p></article>`;
}

function comparisons(container, title, unit, selected) {
  if (!selected) return `<section class="reports-change-group"><h4>${title}</h4><p class="reports-section-state">Not included</p></section>`;
  const source = container.source_name || container.source_id;
  return `<section class="reports-change-group"><h4>${title}</h4>${source ? `<p class="evidence-meta">Configured room reference: ${e(source)}</p>` : ''}${container.status !== 'available' || !container.comparisons.length ? `<p class="reports-section-state">${e(stateText(container))}</p>` : ''}<div class="reports-probe-grid">${container.comparisons.map(row => comparison(row, unit)).join('')}</div></section>`;
}

function savedValue(event, key, unit) {
  const state = event[`${key}_state`];
  if (state === 'unset') return '<p class="reports-record-text">Unset</p>';
  if (state === 'unavailable') return '<p class="evidence-meta">Not recorded in this event</p>';
  if (state === 'withheld') return '<p class="evidence-meta">Value unavailable</p>';
  if (event[`${key}_available`] === false || !Object.hasOwn(event, key)) return '<p class="evidence-meta">Not recorded in this event</p>';
  const display = event[key === 'old_value' ? 'old_display' : 'new_display'];
  // The backend owns units and presentation. Never parse or reconvert its display string.
  if (state === 'recorded' && typeof display === 'string') return `<p class="reports-record-text">${e(display)}</p>`;
  if (event[key] === null) {
    const legacyUnset = state === undefined && ((key === 'old_value' && event.action === 'added')
      || (key === 'new_value' && event.action === 'removed'));
    return `<p class="reports-record-text">${legacyUnset ? 'Unset' : 'Recorded null'}</p>`;
  }
  return renderEvidence(event[key], { title: fieldLabel(key), path: `saved_configuration.${event.field}.${key}`, unit });
}

function configuration(container, unit) {
  const events = container.events.map(event => `<li class="reports-saved-change"><header><p class="evidence-eyebrow"><time datetime="${attr(event.timestamp)}">${e(event.timestamp)}</time></p><h5>${e(fieldLabel(event.field))}</h5><p class="evidence-meta">${e(fieldLabel(event.category))} · ${e(fieldLabel(event.action))}</p></header><div class="reports-change-endpoints"><section><h5>Previous value</h5>${savedValue(event, 'old_value', unit)}</section><section><h5>Saved value</h5>${savedValue(event, 'new_value', unit)}</section></div></li>`).join('');
  const provenance = container.provenance;
  return `<section class="reports-change-group"><h4>Saved configuration changes</h4>${container.status !== 'available' || !events ? `<p class="reports-section-state">${e(stateText(container))}</p>` : ''}<details class="reports-info"><summary>About saved changes</summary><p class="evidence-meta">Saved edits do not confirm equipment ran or caused a measured difference. The enclosure change log retains up to 100 events; historic completeness is unknown. No retained changes in this range does not establish that nothing changed.</p>${provenance.retained_count !== undefined ? `<p class="evidence-meta">${e(String(provenance.retained_count))} retained events${provenance.invalid_timestamp_count !== undefined ? ` · ${e(String(provenance.invalid_timestamp_count))} with invalid timestamps` : ''}.</p>` : ''}${provenance.excluded_count !== undefined ? `<p class="evidence-meta">${e(String(provenance.excluded_count))} excluded events or fields.</p>` : ''}</details>${events ? `<ol class="reports-saved-changes">${events}</ol>` : ''}</section>`;
}

export function changesSummary(report) {
  const changes = report.changes;
  if (!changes) return '<section class="reports-summary-window reports-changes"><h3>What changed</h3><p class="reports-section-state">Change comparisons are unavailable in this report response. This does not mean nothing changed.</p></section>';
  const sensors = report.sections.find(section => section.key === 'sensors').state !== 'not_included';
  return `<section class="reports-summary-window reports-changes"><h3>What changed</h3><details class="reports-info"><summary>About climate comparisons</summary><p class="evidence-meta">The earliest and latest comparable complete calendar dates in this range are shown, not a trend estimate. Values are server-calculated supported-time means. A complete date may still have partial measurement coverage; different covered hours limit comparison. These differences do not establish causation or animal welfare.</p></details>${comparisons(changes.climate, 'Enclosure climate', report.temperature_unit, sensors)}${comparisons(changes.reference, 'Room reference', report.temperature_unit, sensors)}${configuration(changes.configuration, report.temperature_unit)}</section>`;
}
