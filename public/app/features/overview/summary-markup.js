import { escapeHtml as e, escapeAttr } from '../../domain/html-escape.js';
import { displayClockOptions } from '../../core/clock-preference.js';
import { SUMMARY_SOURCES } from './summary-contract.js';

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

export function summaryPending(message = 'Loading selected-probe history…') {
  return ['temperature', 'humidity'].map(metric => `<div class="overview-mean-metric"><dl class="overview-readings"><div><dt>${label(metric)}</dt><dd>Unavailable</dd></div></dl></div>`).join('') + `<p class="evidence-meta" data-summary-message>${e(message)}</p>`;
}

export function summaryShell(selection) {
  const validKey = /^[a-f0-9]{64}$/.test(selection?.summary_key || '');
  return `<div class="overview-historical-summary" data-overview-summary data-summary-key="${escapeAttr(selection?.summary_key || '')}" data-summary-state="${validKey ? 'loading' : 'unavailable'}" role="region" aria-label="24-hour selected-probe means" aria-busy="${validKey}"><div data-summary-content>${summaryPending(validKey ? undefined : '24-hour summary unavailable. A current saved selection is required; latest readings are shown separately in All probes.')}</div><button type="button" class="btn secondary small" data-summary-retry hidden>Retry 24-hour summary</button><span class="visually-hidden" data-summary-announcement role="status" aria-live="polite" aria-atomic="true"></span></div>`;
}

function periodTime(at, timezone) {
  let text;
  try { text = new Date(at).toLocaleString(undefined, { ...displayClockOptions(), ...(timezone ? { timeZone: timezone } : {}), dateStyle: 'medium', timeStyle: 'short' }); }
  catch { text = at; }
  return `<time datetime="${escapeAttr(at)}">${e(text)}</time>`;
}

function metricMarkup(ctx, metric, name) {
  const coverage = coverageText(metric.coverage_pct, 'Selected probe-time coverage');
  const range = metric.count ? `<p class="evidence-meta overview-mean-range">Selected-probe 24-hour means: lowest ${e(format(ctx, metric.min, name))} (${e(metric.min_probe.label)}); highest ${e(format(ctx, metric.max, name))} (${e(metric.max_probe.label)}). Not observation extremes.</p>` : '<p class="evidence-meta">Selected-probe 24-hour mean range unavailable.</p>';
  return `<div class="overview-mean-metric" data-summary-metric="${name}"><dl class="overview-readings"><div><dt>${label(name)}</dt><dd>${e(format(ctx, metric.value, name))}</dd></div></dl><p class="evidence-meta">${states[metric.status]} · ${metric.count} of ${metric.expected} selected probes contributing · ${e(coverage)}</p>${range}</div>`;
}

export function summaryMarkup(ctx, data, timezone) {
  const metrics = ['temperature', 'humidity'];
  return `<p class="evidence-meta overview-mean-period">${e(SUMMARY_SOURCES[data.source])}<br>Calculation window (24 elapsed hours): ${periodTime(data.window.start_at, timezone)} – ${periodTime(data.window.end_at, timezone)}${timezone ? ` · ${e(timezone)}` : ''}. End excluded.</p>`
    + metrics.map(name => metricMarkup(ctx, data.metrics[name], name)).join('')
    + '<p class="evidence-meta overview-mean-limitation">Each contributing probe’s supported-time mean has equal weight. Different probes may cover different hours; coverage is selected probe-time, not time with all probes reporting.</p>'
    + `<details class="photo-details overview-mean-details"><summary>Probe coverage &amp; exclusions</summary>${metrics.map(name => `<h5>${label(name)}</h5><ul>${data.metrics[name].contributors.map(probe => `<li class="evidence-meta">${e(probe.label)} · ${e(format(ctx, probe.value, name))} · ${e(coverageText(probe.coverage_pct, 'Coverage'))} · ${e(number(probe.supported_ms / 3600000))} of 24 h supported${probe.reason ? ` · ${e(Object.hasOwn(reasons, probe.reason) ? reasons[probe.reason] : 'Historical support limited')}` : ''}</li>`).join('')}</ul>`).join('')}</details>`;
}

export function summarySignature(data) {
  return JSON.stringify([data.source, data.status, ...['temperature', 'humidity'].map(name => data.metrics[name])]);
}
