import { escapeHtml as e } from '../../domain/html-escape.js';
import { reportNumber } from './format.js';
import { formatEvidenceValue } from './view-model.js';

const MINUTE = 60_000;
const PAGE_SIZE = 50;

function endpoint(ms, value, metric, unit) {
  const stamp = new Date(ms).toISOString();
  return `<time datetime="${stamp}">${stamp}</time> · ${e(formatEvidenceValue(value, 'value', metric, unit))}`;
}

function changeLine(change, metric, unit) {
  const delta = formatEvidenceValue(change.delta, 'delta', metric, unit);
  const elapsed = reportNumber(change.elapsed_ms / MINUTE);
  const comparison = change.baseline_days === undefined ? '' : `<br>Usual upper change ${e(formatEvidenceValue(change.baseline_upper, 'delta', metric, unit).replace(/^\+/, ''))} · ${change.baseline_days} comparable days`;
  return `<li class="evidence-meta reports-endpoint-window" tabindex="-1"><strong>${e(delta)}</strong> over ${e(elapsed)} min · ${change.reading_count} readings<br>From ${endpoint(change.start_ms, change.start_value, metric, unit)}<br>To ${endpoint(change.end_ms, change.end_value, metric, unit)}${comparison}</li>`;
}

function metricSummary(evidence, metric, periodMs, contextual) {
  const title = metric === 'temp_c' ? 'Air temperature' : 'Relative humidity';
  let content = '<p class="reports-section-state">Insufficient comparable readings.</p>';
  if (evidence.status !== 'insufficient_evidence') {
    const coverage = reportNumber(100 * evidence.evaluated_ms / periodMs, { thresholds: [0, 100] });
    const count = evidence.changes.length;
    const unjudged = contextual ? evidence.candidate_count - evidence.compared_count : 0;
    content = `<p class="evidence-meta">${e(coverage)}% of the selected period evaluated.</p>`;
    if (unjudged) content += `<p class="reports-section-state">Insufficient comparable history to judge ${unjudged} rapid ${unjudged === 1 ? 'change' : 'changes'}.</p>`;
    if (count) {
      const kind = contextual ? 'unexpected' : 'measured';
      content += `<details class="reports-info" data-rapid-change-metric="${metric}"><summary>${count} ${kind} ${count === 1 ? 'change' : 'changes'}</summary><ul></ul><button type="button" class="btn secondary" hidden>Show more changes</button></details>`;
    } else if (evidence.status === 'no_qualifying_changes') {
      content += `<p class="reports-section-state">${contextual ? 'No unexpected rapid changes identified in comparable intervals.' : 'No qualifying changes in evaluated intervals.'}</p>`;
    }
  }
  return `<section class="reports-summary-metric"><h5>${title}</h5>${content}</section>`;
}

function bindChanges(details, changes, metric, unit) {
  const list = details.querySelector('ul');
  const more = details.querySelector('button');
  const showNext = () => {
    const offset = list.childElementCount;
    list.insertAdjacentHTML('beforeend', changes.slice(offset, offset + PAGE_SIZE).map(change => changeLine(change, metric, unit)).join(''));
    more.hidden = list.childElementCount === changes.length;
    return list.children[offset];
  };
  details.addEventListener('toggle', () => {
    if (details.open && list.childElementCount === 0) showNext();
  });
  more.addEventListener('click', () => showNext()?.focus());
}

function driftRow(row, metric, unit) {
  const format = value => e(formatEvidenceValue(value, 'value', metric, unit));
  const phase = { day: 'Day', night: 'Night', all: 'Full day' }[row.phase];
  const result = row.status === 'available'
    ? `${format(row.from)} → ${format(row.to)} · ${e(formatEvidenceValue(row.to - row.from, 'delta', metric, unit))}`
    : row.status === 'insufficient_coverage' ? 'Insufficient comparable days' : 'Probe or calibration continuity unavailable';
  const target = row.target ? `<p class="evidence-meta">Currently saved target · ${row.target.min === null ? 'No minimum' : format(row.target.min)} to ${row.target.max === null ? 'no maximum' : format(row.target.max)}</p>` : '';
  return `<li class="evidence-meta reports-endpoint-window"><strong>${phase} · ${result}</strong><br>${row.early_days}/${row.expected_days} days (${e(row.early_start)} – ${e(row.early_end)}) vs. ${row.late_days}/${row.expected_days} days (${e(row.late_start)} – ${e(row.late_end)})${target}</li>`;
}

function driftSummary(probes, unit, timeframe) {
  const cards = probes.filter(({ metrics }) => metrics.temp_c.drift.length || metrics.humidity_pct.drift.length).map(({ name, metrics }) => {
    const metric = (key, label) => `<section class="reports-summary-metric"><h5>${label}</h5><ul>${metrics[key].drift.map(row => driftRow(row, key, unit)).join('')}</ul></section>`;
    return `<article class="reports-probe-card"><h4>${e(name)}</h4>${metric('temp_c', 'Air temperature')}${metric('humidity_pct', 'Relative humidity')}</article>`;
  }).join('');
  if (!cards && !(timeframe >= 30)) return '';
  const content = cards ? `<div class="reports-probe-grid">${cards}</div>` : '<p class="reports-section-state">Insufficient comparable days in the selected period.</p>';
  return `<section class="reports-summary-window"><h3>Temperature and humidity drift</h3><details class="reports-info"><summary>About drift comparisons</summary><p class="evidence-meta">Early and late medians compare adequately covered days in the first and last thirds. Day and night follow the currently saved lighting schedule. Targets are currently saved values.</p></details>${content}</section>`;
}

export function appendRapidChangesSummary(container, report) {
  const evidence = report.telemetry?.details.rapid_changes;
  if (!evidence) return;
  const { criteria, probes } = evidence;
  const unit = report.temperature_unit;
  const periodMs = report.period.endMs - report.period.startMs;
  const threshold = formatEvidenceValue(criteria.thresholds.temp_c, 'delta', 'temp_c', unit).replace(/^\+/, '');
  const contextual = evidence.contract_version === 'report-rapid-changes-v2';
  const method = `Measured rises or drops of at least ${threshold} or ${criteria.thresholds.humidity_pct} RH percentage points within ${criteria.max_window_ms / MINUTE} minutes. Each change uses at least ${criteria.min_readings} comparable readings. Readings must be no more than ${criteria.max_gap_ms / MINUTE} minutes apart and within twice the observed cadence. Coverage counts only evaluated intervals with recorded probe and calibration continuity. Timestamps are UTC.`;
  const margin = formatEvidenceValue(1, 'delta', 'temp_c', unit).replace(/^\+/, '');
  const comparison = contextual ? ` Findings exceed the usual upper change (90th percentile) by at least ${margin} or 5 RH percentage points across at least eight prior comparable days. Comparisons match local time and use currently saved schedules as timing context. A recorded schedule edit limits comparisons to newer readings.` : '';
  const title = contextual ? 'Unexpected rapid changes' : 'Rapid changes';
  const cards = probes.map(({ name, recorded_label, metrics }) => {
    const probe = name === recorded_label ? name : `${name} (${recorded_label})`;
    return `<article class="reports-probe-card"><h4>${e(probe)}</h4>${metricSummary(metrics.temp_c, 'temp_c', periodMs, contextual)}${metricSummary(metrics.humidity_pct, 'humidity_pct', periodMs, contextual)}</article>`;
  }).join('');
  container.insertAdjacentHTML('beforeend', (contextual ? driftSummary(probes, unit, report.period.timeframe) : '') + `<section class="reports-summary-window"><h3>${title}</h3><details class="reports-info"><summary>About rapid changes</summary><p class="evidence-meta">${e(method + comparison)}</p></details>${cards ? `<div class="reports-probe-grid">${cards}</div>` : '<p class="reports-section-state">Insufficient comparable readings in the selected period.</p>'}</section>`);
  container.lastElementChild.querySelectorAll('article').forEach((card, index) => {
    for (const details of card.querySelectorAll('[data-rapid-change-metric]')) {
      const metric = details.dataset.rapidChangeMetric;
      bindChanges(details, probes[index].metrics[metric].changes, metric, unit);
    }
  });
}
