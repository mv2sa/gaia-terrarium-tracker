import { escapeHtml as e, escapeAttr } from '../../domain/html-escape.js';
import { displayClockOptions } from '../../core/clock-preference.js';
import { SUMMARY_SOURCES } from './summary-contract.js';
import { factualTime, sourceLabel } from '../evidence/media.js';
import { preserveDetails } from './render-state.js';

const reasons = Object.freeze({
  missing_probe: 'Selected probe unavailable', ambiguous_probe: 'Probe identity is ambiguous', reference: 'Room reference excluded',
  metadata_unavailable: 'Probe context unavailable', reported_fault: 'Recorded sensor fault', heater_active: 'Recorded heater activity excluded',
  incompatible_unit: 'Different measurement unit', calibration_unavailable: 'Calibration unavailable', out_of_range: 'Reading outside sensor limits',
  missing_reading: 'No reading recorded', source_unavailable: 'Historical source unavailable', insufficient_support: 'Incomplete historical support',
  partial_coverage: 'Incomplete coverage', no_supported_data: 'No supported history'
});
const states = { available: 'Available', partial: 'Partial history', unavailable: 'Unavailable' };
const label = metric => `24 hrs ${metric === 'temperature' ? 'Temperature' : 'Humidity'} Mean`;
const number = value => new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value);

function coverageText(value, description) {
  if (!Number.isFinite(value) || value < 0 || value > 100) return `${description} unavailable`;
  // Display precision must not turn a nonzero interval into none, or partial support into full.
  const percentage = value > 0 && value < 0.1 ? `<${number(0.1)}%`
    : value > 99.9 && value < 100 ? `>${number(99.9)}%` : `${number(value)}%`;
  return `${percentage} ${description.toLowerCase()}`;
}

function format(ctx, value, metric) {
  if (!Number.isFinite(value)) return 'Unavailable';
  return metric === 'temperature' ? `${number(Number(ctx.deps.convertTempC(value)))}${ctx.deps.temperatureUnitLabel()}` : `${number(value)}% RH`;
}

function latestMarkup(sensors, timezone) {
  return `<p class="evidence-meta" data-summary-latest>Latest source: ${e(sourceLabel(sensors?.source))} · ${e(factualTime(sensors?.checked_at, 'checked', timezone))}</p>`;
}

const methodology = '<p class="evidence-meta overview-mean-limitation">Each contributing probe’s supported-time mean has equal weight. Different probes may cover different hours; coverage is selected probe-time, not time with all probes reporting.</p>';
function details(key, title, content) {
  return `<details class="photo-details overview-summary-detail${key === 'coverage' ? ' overview-mean-details' : ''}" data-overview-detail="${key}"><summary>${title}</summary><div class="overview-summary-detail-body">${content}</div></details>`;
}

function summaryStructure(metrics, sources, metricDetails, coverage, message = '') {
  const pending = message === 'Loading selected-probe history…';
  return `<div class="overview-mean-values">${metrics}</div><p class="evidence-meta overview-summary-progress" data-summary-phase>${pending ? 'Loading' : 'History checked'}</p><p class="evidence-meta overview-summary-progress${pending ? ' visually-hidden' : ''}" data-summary-message${message ? '' : ' hidden'}>${e(message)}</p><details class="photo-details overview-summary-history" data-overview-detail="history"><summary>History summary</summary><div class="overview-summary-details">`
    + details('sources', 'Sources &amp; timing', sources + '<p class="evidence-meta" data-summary-refresh-context hidden>Showing the previous calculation window while history refreshes.</p>')
    + details('temperature', 'Temperature details', metricDetails.temperature)
    + details('humidity', 'Humidity details', metricDetails.humidity)
    + details('methodology', 'Methodology', methodology)
    + details('coverage', 'Probe coverage &amp; exclusions', coverage) + '</div></details>';
}

function unsettledMarkup(state, message, latest = '') {
  const pending = state === 'loading';
  const detail = `<p class="evidence-meta">${pending ? 'Historical details will appear when this summary finishes loading.' : 'Historical details unavailable.'}</p>`;
  const values = ['temperature', 'humidity'].map(metric => metricValue(metric, pending ? 'Loading…' : 'Unavailable', pending ? 'History pending' : 'History unavailable')).join('');
  return summaryStructure(values, latest + `<p class="evidence-meta">${pending ? 'Historical source and calculation window pending.' : 'Historical source and calculation window unavailable.'}</p>`, { temperature: detail, humidity: detail }, detail, message);
}

export function summaryPending(message = 'Loading selected-probe history…', latest = '') {
  return unsettledMarkup('loading', message, latest);
}

export function summaryUnavailable(message, latest = '') {
  return unsettledMarkup('unavailable', message, latest);
}

export function summaryShell(selection, sensors, timezone) {
  const validKey = /^[a-f0-9]{64}$/.test(selection?.summary_key || '');
  const latest = latestMarkup(sensors, timezone);
  const content = validKey ? summaryPending(undefined, latest) : summaryUnavailable('24-hour summary unavailable. A current saved selection is required; latest readings are shown separately in All probes.', latest);
  return `<div class="overview-historical-summary" data-overview-summary data-summary-key="${escapeAttr(selection?.summary_key || '')}" data-summary-state="${validKey ? 'loading' : 'unavailable'}" role="region" aria-label="24-hour selected-probe means" aria-busy="${validKey}"><div data-summary-content>${content}</div><button type="button" class="btn secondary small" data-summary-retry hidden>Retry 24-hour summary</button><span class="visually-hidden" data-summary-announcement role="status" aria-live="polite" aria-atomic="true"></span></div>`;
}

export function updateSummaryContent(slot, content) {
  const root = slot.querySelector('[data-summary-content]');
  const latest = root.querySelector('[data-summary-latest]')?.outerHTML || '';
  const restore = preserveDetails(root);
  root.innerHTML = content;
  const source = root.querySelector('[data-overview-detail="sources"] .overview-summary-detail-body');
  if (source && !source.querySelector('[data-summary-latest]')) source.insertAdjacentHTML('afterbegin', latest);
  restore(root);
}

export function refreshingSummary(slot) {
  slot.dataset.summaryState = 'refreshing';
  slot.setAttribute('aria-busy', 'true');
  // Swap an existing compact status line, never insert a long paragraph above the camera.
  slot.querySelector('[data-summary-phase]').textContent = 'Refreshing';
  slot.querySelector('[data-summary-refresh-context]').hidden = false;
  const message = slot.querySelector('[data-summary-message]');
  message.hidden = true;
}

export function settleRefreshingSummary(slot, status) {
  slot.dataset.summaryState = status;
  slot.setAttribute('aria-busy', 'false');
  slot.querySelector('[data-summary-phase]').textContent = 'History checked';
  slot.querySelector('[data-summary-refresh-context]').hidden = true;
  slot.querySelector('[data-summary-message]').hidden = true;
}

function periodTime(at, timezone) {
  let text;
  try { text = new Date(at).toLocaleString(undefined, { ...displayClockOptions(), ...(timezone ? { timeZone: timezone } : {}), dateStyle: 'medium', timeStyle: 'short' }); }
  catch { text = at; }
  return `<time datetime="${escapeAttr(at)}">${e(text)}</time>`;
}

function metricValue(name, value, qualifier) {
  return `<div class="overview-mean-metric" data-summary-metric="${name}"><dl class="overview-readings"><div><dt>${label(name)}</dt><dd><span class="overview-mean-value">${e(value)}</span></dd></div></dl><p class="evidence-meta overview-mean-qualifier"><span>${e(qualifier)}</span></p></div>`;
}

function metricDetails(ctx, metric, name) {
  const coverage = coverageText(metric.coverage_pct, 'Selected probe-time coverage');
  const range = metric.count ? `<p class="evidence-meta overview-mean-range">Selected-probe 24-hour means: lowest ${e(format(ctx, metric.min, name))} (${e(metric.min_probe.label)}); highest ${e(format(ctx, metric.max, name))} (${e(metric.max_probe.label)}). Not observation extremes.</p>` : '<p class="evidence-meta">Selected-probe 24-hour mean range unavailable.</p>';
  return `<p class="evidence-meta">${states[metric.status]} · ${metric.count} of ${metric.expected} selected probes contributing · ${e(coverage)}</p>${range}`;
}

export function summaryMarkup(ctx, data, timezone) {
  const metrics = ['temperature', 'humidity'];
  const sources = `<p class="evidence-meta overview-mean-period">${e(SUMMARY_SOURCES[data.source])}<br>Calculation window (24 elapsed hours): ${periodTime(data.window.start_at, timezone)} – ${periodTime(data.window.end_at, timezone)}${timezone ? ` · ${e(timezone)}` : ' · display timezone not recorded'}. End excluded.</p>`;
  const values = metrics.map(name => metricValue(name, format(ctx, data.metrics[name].value, name), states[data.metrics[name].status])).join('');
  const coverage = metrics.map(name => `<h5>${label(name)}</h5><ul>${data.metrics[name].contributors.map(probe => `<li class="evidence-meta">${e(probe.label)} · ${e(format(ctx, probe.value, name))} · ${e(coverageText(probe.coverage_pct, 'Coverage'))} · ${e(number(probe.supported_ms / 3600000))} of 24 h supported${probe.reason ? ` · ${e(Object.hasOwn(reasons, probe.reason) ? reasons[probe.reason] : 'Historical support limited')}` : ''}</li>`).join('')}</ul>`).join('');
  return summaryStructure(values, sources, Object.fromEntries(metrics.map(name => [name, metricDetails(ctx, data.metrics[name], name)])), coverage);
}

export function summarySignature(data) {
  return JSON.stringify([data.source, data.status, ...['temperature', 'humidity'].map(name => data.metrics[name])]);
}
