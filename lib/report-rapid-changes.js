'use strict';

const { RAPID_CHANGE_CRITERIA, detectRapidChanges, meetsRapidChangeThreshold, rapidChangeStatus } = require('./sensor-report-rapid-changes');
const {
  TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C, HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT,
  sanitizeMarkdownInline
} = require('./sensor-report-series');
const { formatTemperature, formatHumidity, reportNumber } = require('./report-presentation');
const { reportClimateDates, classifyRapidChanges, qualifiesAgainstBaseline, climateDrift, reportDriftSchedule } = require('./report-climate-patterns');
const { baskingLabelSet } = require('./basking-probes');

const CONTRACT_VERSION = 'report-rapid-changes-v1';
const CONTEXT_VERSION = 'report-rapid-changes-v2';
const METRICS = Object.keys(RAPID_CHANGE_CRITERIA.thresholds);
const MINUTE = 60_000;

async function withReportRapidChanges(telemetry, { period, temperatureUnit, baseline, baselineUnavailable, terrarium, isReferenceReport, inclusions, yieldEventLoop, hardwareCardsEnabled = false }) {
  const selected = telemetry.evidence?.windows.find(({ window }) => window.mode === 'selected_period' &&
    window.start_ms === period.startMs && window.end_ms === period.endMs);
  const probes = [];
  const baskingSet = baskingLabelSet(baseline?.baskingProbes, terrarium?.id);
  const dates = selected?.series.length ? reportClimateDates(period, baseline, terrarium, baselineUnavailable) : [];
  const completeDates = dates.filter(day => day.start >= period.startMs && day.end <= period.endMs);
  const driftSchedule = selected?.series.length && period.timeframe >= 30
    ? reportDriftSchedule(selected.schedule, baseline, period, { hardwareCardsEnabled })
    : null;
  const targets = inclusions.includeTargets && !isReferenceReport ? baseline?.environment_targets : null;
  for (const { series_id, name, recorded_label, metrics } of selected?.series || []) {
    const isBasking = baskingSet.has(recorded_label);
    const evaluated = {};
    for (const metric of METRICS) {
      const series = metrics[metric]._seriesData;
      const runs = [];
      const result = await detectRapidChanges(series, metric, yieldEventLoop, run => runs.push(run));
      evaluated[metric] = await classifyRapidChanges(result, series, runs, metric, dates, yieldEventLoop);
      evaluated[metric].drift = driftSchedule ? climateDrift(series, metric, completeDates, driftSchedule, targets, { isBasking }) : [];
    }
    probes.push({ series_id, name, recorded_label, metrics: evaluated });
  }
  const evidence = { contract_version: CONTEXT_VERSION, criteria: RAPID_CHANGE_CRITERIA, probes };
  return {
    ...telemetry,
    details: { ...telemetry.details, rapid_changes: evidence },
    markdown: telemetry.markdown + renderDriftMarkdown(probes, temperatureUnit, period.timeframe) +
      renderRapidChangesMarkdown(evidence, period, temperatureUnit)
  };
}

function formatMeasurement(value, metric, temperatureUnit, delta = false) {
  const options = { delta, signed: delta };
  const text = metric === 'temp_c' ? formatTemperature(value, temperatureUnit, options) : formatHumidity(value, options);
  return sanitizeMarkdownInline(text);
}

function renderMetricMarkdown(evidence, metric, period, temperatureUnit) {
  const label = metric === 'temp_c' ? 'Air temperature' : 'Relative humidity';
  if (evidence.status === 'insufficient_evidence') return `**${label}** · Insufficient comparable readings.\n\n`;
  const coverage = reportNumber(100 * evidence.evaluated_ms / (period.endMs - period.startMs), { thresholds: [0, 100] });
  const heading = `**${label}** · ${sanitizeMarkdownInline(coverage)}% of the selected period evaluated.\n\n`;
  const unjudged = evidence.candidate_count - evidence.compared_count;
  const comparison = unjudged > 0 ? `Insufficient comparable history to judge ${unjudged} rapid ${unjudged === 1 ? 'change' : 'changes'}.\n\n` : '';
  if (evidence.status === 'insufficient_history') return heading + comparison;
  if (evidence.status === 'no_qualifying_changes') {
    return heading + 'No unexpected rapid changes identified in comparable intervals.\n\n' + comparison;
  }
  const rows = evidence.changes.map(change => {
    const start = new Date(change.start_ms).toISOString();
    const end = new Date(change.end_ms).toISOString();
    const from = formatMeasurement(change.start_value, metric, temperatureUnit);
    const to = formatMeasurement(change.end_value, metric, temperatureUnit);
    const delta = formatMeasurement(change.delta, metric, temperatureUnit, true);
    const elapsed = sanitizeMarkdownInline(reportNumber(change.elapsed_ms / MINUTE));
    const upper = formatMeasurement(change.baseline_upper, metric, temperatureUnit, true).replace(/^\+/, '');
    return `| ${start} | ${from} | ${end} | ${to} | ${elapsed} min | ${delta} | ${change.reading_count} | ${upper} across ${change.baseline_days} comparable days |`;
  });
  return heading + comparison + '| Start (UTC) | Start reading | End (UTC) | End reading | Elapsed | Change | Readings | Usual upper change |\n' +
    '| --- | --- | --- | --- | --- | --- | --- | --- |\n' + rows.join('\n') + '\n\n';
}

function renderRapidChangesMarkdown(evidence, period, temperatureUnit) {
  const { criteria, probes } = evidence;
  const temperature = formatTemperature(criteria.thresholds.temp_c, temperatureUnit, { delta: true });
  let md = '### Unexpected rapid changes\n\n' +
    `Rapid candidates are rises or drops of at least ${temperature} or ${criteria.thresholds.humidity_pct} RH percentage points ` +
    `within ${criteria.max_window_ms / MINUTE} minutes. Each change uses at least ${criteria.min_readings} comparable readings. ` +
    `Readings must be no more than ${criteria.max_gap_ms / MINUTE} minutes apart and within twice the observed cadence. ` +
    'Coverage counts only evaluated intervals with recorded probe and calibration continuity. ' +
    'Findings exceed the usual upper change (90th percentile) by at least ' +
    `${formatTemperature(1, temperatureUnit, { delta: true })} or 5 RH percentage points across at least eight prior comparable days. ` +
    'Comparisons match local time and use currently saved schedules as timing context. A recorded schedule edit limits comparisons to newer readings. Timing alone cannot confirm equipment operation.\n\n';
  if (!probes.length) return md + 'Insufficient comparable readings in the selected period.\n\n';
  for (const { name, recorded_label, metrics } of probes) {
    const probe = name === recorded_label ? name : `${name} (${recorded_label})`;
    md += `#### Probe · ${sanitizeMarkdownInline(probe)}\n\n`;
    for (const metric of METRICS) md += renderMetricMarkdown(metrics[metric], metric, period, temperatureUnit);
  }
  return md;
}

function renderDriftMarkdown(probes, unit, timeframe) {
  if (timeframe < 30) return '';
  if (!probes.some(probe => METRICS.some(metric => probe.metrics[metric].drift.length))) {
    return '### Temperature and humidity drift\n\nInsufficient comparable days in the selected period.\n\n';
  }
  let md = '### Temperature and humidity drift\n\n' +
    'Early and late medians compare adequately covered days in the first and last thirds. Day and night follow the currently saved lighting schedule. Targets are currently saved values.\n\n';
  for (const probe of probes) {
    md += `#### Probe · ${sanitizeMarkdownInline(probe.name)}\n\n`;
    for (const metric of METRICS) for (const row of probe.metrics[metric].drift) {
      const format = value => formatMeasurement(value, metric, unit);
      const name = metric === 'temp_c' ? 'Air temperature' : 'Relative humidity';
      const comparable = row.status === 'available' ? `${format(row.from)} → ${format(row.to)} (${formatMeasurement(row.to - row.from, metric, unit, true)})`
        : row.status === 'insufficient_coverage' ? 'Insufficient comparable days' : 'Probe or calibration continuity unavailable';
      const target = row.target ? ` · Currently saved target ${row.target.min === null ? 'no minimum' : format(row.target.min)} to ${row.target.max === null ? 'no maximum' : format(row.target.max)}` : '';
      md += `- ${name} · ${row.phase === 'all' ? 'Full day' : row.phase} · ${comparable} · ${row.early_days}/${row.expected_days} days (${row.early_start} – ${row.early_end}) vs. ${row.late_days}/${row.expected_days} days (${row.late_start} – ${row.late_end})${target}\n`;
    }
    md += '\n';
  }
  return md;
}

function hasExactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function validCriteria(value) {
  return hasExactKeys(value, ['max_window_ms', 'max_gap_ms', 'min_readings', 'thresholds']) &&
    value.max_window_ms === RAPID_CHANGE_CRITERIA.max_window_ms && value.max_gap_ms === RAPID_CHANGE_CRITERIA.max_gap_ms &&
    value.min_readings === RAPID_CHANGE_CRITERIA.min_readings && hasExactKeys(value.thresholds, METRICS) &&
    METRICS.every(metric => value.thresholds[metric] === RAPID_CHANGE_CRITERIA.thresholds[metric]);
}

function validChange(change, metric, period, evaluatedMs, contextual) {
  const keys = ['start_ms', 'end_ms', 'start_value', 'end_value', 'delta', 'elapsed_ms', 'reading_count'];
  if (contextual) keys.push('baseline_days', 'baseline_upper');
  if (!hasExactKeys(change, keys)) return false;
  const { start_ms, end_ms, start_value, end_value, delta, elapsed_ms, reading_count } = change;
  const [min, max] = metric === 'temp_c'
    ? [TEMP_PHYSICAL_MIN_C, TEMP_PHYSICAL_MAX_C] : [HUMIDITY_PHYSICAL_MIN_PCT, HUMIDITY_PHYSICAL_MAX_PCT];
  return Number.isSafeInteger(start_ms) && Number.isSafeInteger(end_ms) && start_ms >= period.startMs && end_ms < period.endMs &&
    start_ms < end_ms && elapsed_ms === end_ms - start_ms && elapsed_ms <= Math.min(evaluatedMs, RAPID_CHANGE_CRITERIA.max_window_ms) &&
    [start_value, end_value].every(value => Number.isFinite(value) && value >= min && value <= max) &&
    delta === end_value - start_value && meetsRapidChangeThreshold(Math.abs(delta), metric) &&
    Number.isSafeInteger(reading_count) && reading_count >= RAPID_CHANGE_CRITERIA.min_readings && reading_count <= elapsed_ms + 1 &&
    (!contextual || qualifiesAgainstBaseline(delta, change.baseline_upper, metric, change.baseline_days));
}

function validDriftRow(row, period) {
  if (!hasExactKeys(row, ['phase', 'status', 'target', 'expected_days', 'early_days', 'late_days', 'early_start', 'early_end', 'late_start', 'late_end', 'from', 'to'])) return false;
  const dates = [row.early_start, row.early_end, row.late_start, row.late_end];
  return ['day', 'night', 'all'].includes(row.phase) &&
    dates.every((date, index) => typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      date >= period.startDate && date <= period.endDate && (index === 0 || date >= dates[index - 1])) &&
    Number.isSafeInteger(row.expected_days) && row.expected_days >= 5 && row.expected_days <= Math.floor(period.timeframe / 3) &&
    [row.early_days, row.late_days].every(count => Number.isSafeInteger(count) && count >= 0 && count <= row.expected_days) &&
    (row.target === null || (row.phase !== 'all' && hasExactKeys(row.target, ['min', 'max']) &&
      [row.target.min, row.target.max].every(bound => bound === null || Number.isFinite(bound)))) &&
    (row.status === 'available' ? Number.isFinite(row.from) && Number.isFinite(row.to) :
      ['insufficient_coverage', 'continuity_unavailable'].includes(row.status) && row.from === null && row.to === null);
}

function validMetricEvidence(value, metric, period, contextual) {
  const keys = ['status', 'evaluated_ms', 'changes'];
  if (contextual) keys.push('candidate_count', 'compared_count', 'drift');
  if (!hasExactKeys(value, keys) || !Array.isArray(value.changes)) return false;
  if (contextual && (!Number.isSafeInteger(value.candidate_count) || !Number.isSafeInteger(value.compared_count) ||
      value.candidate_count < value.compared_count || value.compared_count < value.changes.length ||
      (value.candidate_count > 0 && value.evaluated_ms === 0) ||
      !Array.isArray(value.drift) || value.drift.length > 2 || !value.drift.every(row => validDriftRow(row, period)))) return false;
  const { status, evaluated_ms, changes } = value;
  const unassessed = contextual && value.candidate_count > 0 && value.compared_count === 0;
  return Number.isSafeInteger(evaluated_ms) && evaluated_ms >= 0 && evaluated_ms <= period.endMs - period.startMs &&
    status === rapidChangeStatus(evaluated_ms, changes.length, unassessed) &&
    changes.every(change => validChange(change, metric, period, evaluated_ms, contextual));
}

function validReportRapidChanges(value, period) {
  if (!hasExactKeys(value, ['contract_version', 'criteria', 'probes']) || ![CONTRACT_VERSION, CONTEXT_VERSION].includes(value.contract_version) ||
      !validCriteria(value.criteria) || !Array.isArray(value.probes)) return false;
  const seen = new Set();
  for (const probe of value.probes) {
    if (!hasExactKeys(probe, ['series_id', 'name', 'recorded_label', 'metrics']) ||
        ![probe.series_id, probe.name, probe.recorded_label].every(label => typeof label === 'string' && label.trim()) ||
        seen.has(probe.series_id) || !hasExactKeys(probe.metrics, METRICS) ||
        !METRICS.every(metric => validMetricEvidence(probe.metrics[metric], metric, period, value.contract_version === CONTEXT_VERSION))) return false;
    seen.add(probe.series_id);
  }
  return true;
}

module.exports = { withReportRapidChanges, validReportRapidChanges };
