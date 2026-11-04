import { escapeHtml as e, escapeAttr as attr } from '../../domain/html-escape.js';
import { fieldLabel, formatEvidenceValue } from './view-model.js';
import { CHANGE_STATES } from './changes-model.js';
import { reportDuration, reportNumber } from './format.js';

const REASONS = Object.freeze({
  series_changed: 'The recorded sensor or calibration changed. A difference cannot be compared.',
  series_continuity_unavailable: 'Sensor and calibration continuity is unknown. A difference cannot be compared.',
  insufficient_qualifying_dates: 'Fewer than two supported windows are available. No difference is calculated.',
  cadence_unavailable: 'Reading cadence is unavailable. Supported time cannot be compared.',
  no_metric_series: 'No readings are available for this measurement.'
});

function endpoint(value, metric, label, unit) {
  return `<div class="reports-change-endpoint"><p class="evidence-eyebrow">${label} · <time datetime="${attr(value.date)}">${e(value.date)}</time></p><p class="reports-change-value">${e(formatEvidenceValue(value.value, 'value', metric, unit))}</p></div>`;
}

function endpointDetails(value, label) {
  const bounds = value.start_ms !== undefined && value.end_ms !== undefined
    ? `<p class="evidence-meta reports-endpoint-window">${value.partial_date ? 'Partial date · ' : ''}${e(new Date(value.start_ms).toISOString())} – ${e(new Date(value.end_ms).toISOString())}</p>` : '';
  return `<div><p class="evidence-eyebrow">${label} · ${e(value.date)}</p>${bounds}<p class="evidence-meta">${e(reportNumber(value.coverage_pct, { thresholds: [0, 100] }))}% coverage · ${e(reportDuration(value.supported_ms))} supported of ${e(reportDuration(value.duration_ms))} · ${value.n} samples</p></div>`;
}

function measurementDetails(row) {
  const endpoints = [row.from ? endpointDetails(row.from, row.to ? 'From' : 'Recorded window') : '', row.to ? endpointDetails(row.to, 'To') : ''].join('');
  const count = row.supported_window_count !== undefined ? ` · ${row.supported_window_count} supported ${row.supported_window_count === 1 ? 'window' : 'windows'}` : '';
  return `<details class="reports-info reports-measurement-details"><summary>Measurement details</summary>${endpoints ? `<div class="reports-change-endpoints">${endpoints}</div>` : ''}<p class="evidence-meta reports-comparison-dates">${row.comparable_complete_dates} comparable of ${row.expected_complete_dates} expected complete dates${count}</p></details>`;
}

function coverageNotice(row, period) {
  const limited = row.coverage_limited || row.comparison_basis === 'limited_windows';
  const mismatch = [row.from, row.to].some(value => value && value.coverage_pct < 100)
    || (row.from && row.to && row.from.supported_ms !== row.to.supported_ms);
  if (!limited && !mismatch) return '';
  const requested = limited ? `Requested range: ${period.startDate} – ${period.endDate}. Only the supported windows shown below are compared. ` : '';
  return `<p class="reports-coverage-notice evidence-meta"><strong>Limited time coverage.</strong> ${e(requested)}${mismatch ? 'Covered hours differ or are incomplete, which limits comparison.' : 'These windows do not cover the full requested range.'}</p>`;
}

function comparison(row, unit, period) {
  const label = row.metric === 'temp_c' ? 'Air temperature' : 'Relative humidity';
  const difference = row.status === 'available'
    ? `<p class="reports-change-delta">${e(formatEvidenceValue(row.delta, 'delta', row.metric, unit))}</p><p class="evidence-meta">Supported-time mean difference</p>`
    : `<p class="reports-section-state">Comparison unavailable${row.reason ? ` · ${e(fieldLabel(row.reason))}` : ''}</p><p class="evidence-meta">${e(REASONS[row.reason] || 'There is not enough comparable evidence to calculate a difference.')}</p>`;
  const endpoints = [row.from ? endpoint(row.from, row.metric, row.to ? 'From' : 'Recorded window', unit) : '', row.to ? endpoint(row.to, row.metric, 'To', unit) : ''].join('');
  return `<article class="reports-probe-card reports-change-card"><h5>${label}</h5><p class="evidence-meta">${e(row.name)}</p>${difference}${coverageNotice(row, period)}${endpoints ? `<div class="reports-change-endpoints">${endpoints}</div>` : ''}${measurementDetails(row)}</article>`;
}

function comparisons(container, title, report, selected) {
  if (!selected) return `<section class="reports-change-group"><h4>${title}</h4><p class="reports-section-state">Not included</p></section>`;
  const source = container.source_name || container.source_id;
  const state = `${CHANGE_STATES[container.status]}${container.reason ? ` · ${fieldLabel(container.reason)}` : ''}`;
  return `<section class="reports-change-group"><h4>${title}</h4>${source ? `<p class="evidence-meta">Configured room reference: ${e(source)}</p>` : ''}${container.status !== 'available' || !container.comparisons.length ? `<p class="reports-section-state">${e(state)}</p>` : ''}<div class="reports-probe-grid">${container.comparisons.map(row => comparison(row, report.temperature_unit, report.period)).join('')}</div></section>`;
}

export function changesSummary(report) {
  const changes = report.changes;
  if (!changes) return '<section class="reports-summary-window reports-changes"><h3>What changed</h3><p class="reports-section-state">Change comparisons are unavailable in this report response. This does not mean nothing changed.</p></section>';
  const sensors = report.sections.find(section => section.key === 'sensors').state !== 'not_included';
  return `<section class="reports-summary-window reports-changes"><h3>What changed</h3><details class="reports-info"><summary>About climate comparisons</summary><p class="evidence-meta">Values are server-calculated supported-time means for the earliest and latest comparable dates, or the limited windows shown. They are not a trend estimate. Differences do not establish causation or animal welfare.</p></details>${comparisons(changes.climate, 'Enclosure climate', report, sensors)}${comparisons(changes.reference, 'Room reference', report, sensors)}</section>`;
}
