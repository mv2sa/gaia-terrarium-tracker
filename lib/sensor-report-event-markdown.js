'use strict';

const { compareUtf8, sanitizeMarkdownInline } = require('./sensor-report-series');
const { civilDate } = require('./trend-window');

const METRIC_LABELS = Object.freeze({
  temp_c: 'Air temp °C',
  humidity_pct: 'RH %',
  dew_point_c: 'Dew point °C'
});
const SYSTEM_LABELS = Object.freeze({
  lights: 'Lights',
  uvb: 'UVB',
  fog: 'Fog',
  mist: 'Mist/rain',
  fan: 'Fan'
});
const STATE_LABELS = Object.freeze({
  available: 'available',
  complete: 'complete',
  partial: 'partial',
  report_truncated: 'partial/report-truncated',
  qualified: 'qualified',
  reached: 'reached',
  recovered: 'recovered',
  unrecovered_within_window: 'not recovered within observed window',
  crossed_below: 'crossed below after event',
  already_below_at_end: 'already below at event end',
  not_below_within_window: 'not below within observed window',
  target_not_reached: 'saved target not reached',
  threshold_not_reached: 'threshold not reached',
  unknown_gap: 'unavailable due to coverage gap',
  unavailable: 'unavailable',
  sparse_baseline: 'unavailable: sparse baseline',
  sparse_first60: 'unavailable: sparse first 60m',
  sparse_baseline_and_first60: 'unavailable: sparse baseline and first 60m',
  sparse_cycle: 'unavailable: sparse event cycle',
  baseline_unavailable: 'unavailable: baseline',
  metric_not_qualified: 'unavailable: metric not coverage-qualified',
  metric_not_applicable: 'not applicable to metric',
  response_rate_unavailable: 'unavailable: response rate',
  instant_or_zero_duration: 'unavailable: instant or zero-duration event',
  ambiguous_transition_actions: 'unavailable: mixed transition actions',
  action_not_applicable: 'not applicable to action'
});
const EVENT_RESPONSE_DISCLOSURE =
  'This is a descriptive schedule-aligned association, not causation. Compound sequences are confounded.';
const EVENT_RESPONSE_SCHEDULE_DISCLOSURE =
  'The current saved schedules were applied retrospectively; historical schedule revisions are unavailable.';
const EVENT_RESPONSE_MEASUREMENT_DISCLOSURE =
  'SHT31 probes measure local air temperature and relative humidity at the probe, not surface ' +
  'temperature. Dew point is derived only from co-temporal supported air temperature and relative ' +
  'humidity; it does not show surface wetness or drying. Reported response timing uses the earliest ' +
  'supported interval and has uncertainty of one observed metric cadence. Saved targets are ' +
  'keeper-saved targets, not safety thresholds.';

function keeperText(value = '') {
  return sanitizeMarkdownInline(value).replace(/^#+\s*/, '');
}

function formatNumber(value, digits = 1) {
  return Number.isFinite(value) ? Number(value).toFixed(digits) : '—';
}

function formatPercent(value) {
  return Number.isFinite(value) ? `${formatNumber(value)}%` : '—';
}

function formatMinutes(value) {
  return Number.isFinite(value) ? `${formatNumber(value / 60000)}m` : '—';
}

function formatSummary(summary, formatter = formatNumber) {
  if (summary.n === 0) return 'unavailable (n=0)';
  const spread = summary.n < 10
    ? `min ${formatter(summary.min)}, max ${formatter(summary.max)}`
    : `p10 ${formatter(summary.p10)}, p90 ${formatter(summary.p90)}`;
  return `${formatter(summary.median)} (${spread}; n=${summary.n})`;
}

function formatChangeSummary(summary) {
  return formatSummary(summary, value => {
    if (!Number.isFinite(value)) return '—';
    return `${value > 0 ? '+' : ''}${formatNumber(value)}`;
  });
}

function formatStates(states) {
  if (states.n === 0) return 'unavailable (n=0)';
  const counts = Object.entries(states)
    .filter(([key, value]) => key !== 'n' && value > 0)
    .sort(([left], [right]) => compareUtf8(left, right))
    .map(([state, count]) => `${STATE_LABELS[state] || sanitizeMarkdownInline(state)}:${count}`);
  return `${counts.join(', ')} (n=${states.n})`;
}

function occurrenceLabel(occurrence) {
  const system = occurrence.system || occurrence.type;
  const systemLabel = SYSTEM_LABELS[system] || String(system);
  const action = String(occurrence.action || 'scheduled');
  const isTransition = (system === 'lights' || system === 'uvb') && ['on', 'off'].includes(action.toLowerCase());
  const duration = Number(occurrence.interval_duration_minutes || occurrence.duration_minutes);
  return `${systemLabel} ${action}${!isTransition && Number.isFinite(duration) && duration > 0 ? ` (${formatNumber(duration)}m)` : ''}`;
}

function signatureLabels(windowEvidence) {
  const labels = new Map();
  for (const bundle of windowEvidence.bundles) {
    const occurrences = Array.from(new Set(bundle.occurrences.map(occurrenceLabel))).sort(compareUtf8);
    labels.set(bundle.signature, occurrences.join(' + '));
  }
  return labels;
}

function signatureKeys(windowEvidence) {
  const signatures = Array.from(new Set(windowEvidence.signatures
    .map(item => item.signature))).sort(compareUtf8);
  return new Map(signatures.map((signature, index) => [signature, `S${index + 1}`]));
}

function windowSignatureCount(windowEvidence, signature) {
  return windowEvidence.bundles.filter(bundle => bundle.signature === signature).length;
}

function metricStatistics(signature) {
  const stats = signature.statistics;
  const cells = [
    `metric states ${formatStates(signature.status_counts)}`,
    `qualification states ${formatStates(signature.qualification_counts)}`,
    `first 60m coverage states ${formatStates(signature.coverage.first60_states)}`,
    `full 120m coverage states ${formatStates(signature.coverage.full120_states)}`,
    `baseline ${formatSummary(stats.baseline_mean)}`,
    `at 15m ${formatSummary(stats.offsets['15m'])}`,
    `15m states ${formatStates(stats.offset_states['15m'])}`,
    `at 30m ${formatSummary(stats.offsets['30m'])}`,
    `30m states ${formatStates(stats.offset_states['30m'])}`,
    `at 60m ${formatSummary(stats.offsets['60m'])}`,
    `60m states ${formatStates(stats.offset_states['60m'])}`,
    `at 120m ${formatSummary(stats.offsets['120m'])}`,
    `120m states ${formatStates(stats.offset_states['120m'])}`,
    `Δ15m ${formatChangeSummary(stats.offset_changes['15m'])}`,
    `Δ30m ${formatChangeSummary(stats.offset_changes['30m'])}`,
    `Δ60m ${formatChangeSummary(stats.offset_changes['60m'])}`,
    `Δ120m ${formatChangeSummary(stats.offset_changes['120m'])}`,
    `minimum ${formatSummary(stats.extrema.minimum_value)}`,
    `minimum Δ ${formatChangeSummary(stats.extrema.minimum_change)}`,
    `maximum ${formatSummary(stats.extrema.maximum_value)}`,
    `maximum Δ ${formatChangeSummary(stats.extrema.maximum_change)}`,
    `minimum observed by ${formatSummary(stats.extrema.minimum_elapsed_ms, formatMinutes)}`,
    `maximum observed by ${formatSummary(stats.extrema.maximum_elapsed_ms, formatMinutes)}`,
    `extrema states ${formatStates(stats.extrema.states)}`,
    `recovery ${formatSummary(stats.recovery_elapsed_ms, formatMinutes)}`,
    `recovery states ${formatStates(stats.recovery_states)}`
  ];
  if (stats.fan.states.n) {
    cells.push(`fan cycle Δ ${formatChangeSummary(stats.fan.cycle_change)}`);
    cells.push(`fan rebound Δ ${formatChangeSummary(stats.fan.rebound)}`);
    cells.push(`fan states ${formatStates(stats.fan.states)}`);
  }
  for (const system of ['fog', 'mist']) {
    if (stats.event_cycles[system].states.n) {
      cells.push(`${SYSTEM_LABELS[system]} cycle Δ ${formatChangeSummary(stats.event_cycles[system].cycle_change)}`);
      cells.push(`${SYSTEM_LABELS[system]} states ${formatStates(stats.event_cycles[system].states)}`);
    }
  }
  if (stats.lighting.states.n) {
    cells.push(`lighting one-hour response rate ${formatChangeSummary(stats.lighting.response_rate_per_hour)}`);
    cells.push(`saved-target time ${formatSummary(stats.lighting.target_elapsed_ms, formatMinutes)}`);
    cells.push(`lighting states ${formatStates(stats.lighting.states)}`);
    cells.push(`saved-target states ${formatStates(stats.lighting.target_states)}`);
  }
  for (const threshold of ['80', '70']) {
    if (stats.wet_thresholds[threshold].states.n) {
      cells.push(`time from event end to below ${threshold}% RH ${formatSummary(stats.wet_thresholds[threshold].elapsed_ms, formatMinutes)}`);
      cells.push(`${threshold}% RH states ${formatStates(stats.wet_thresholds[threshold].states)}`);
    }
  }
  return cells.join('; ');
}

function signatureRow(signature, label, signatureKey, scheduledCount, cadences) {
  const interpretation = signature.compound || signature.confounded
    ? 'compound/confounded sequence'
    : 'descriptive association';
  const cadenceMs = cadences?.get?.(signature.probe_id)?.[signature.metric];
  const timing = Number.isFinite(cadenceMs) ? formatMinutes(cadenceMs) : 'unavailable';
  return `| ${signatureKey} · ${sanitizeMarkdownInline(label)} | ${keeperText(signature.probe_name || signature.probe_id)} | ` +
    `${METRIC_LABELS[signature.metric] || sanitizeMarkdownInline(signature.metric)} | ${interpretation} | ` +
    `${scheduledCount} / ${signature.qualifying_count} | ` +
    `${formatSummary(signature.coverage.baseline_pct, formatPercent)} / ` +
    `${formatSummary(signature.coverage.first60_pct, formatPercent)} / ` +
    `${formatSummary(signature.coverage.full120_pct, formatPercent)} | ${timing} | ${metricStatistics(signature)} |\n`;
}

function windowRows(windowEvidence, cadences) {
  const labels = signatureLabels(windowEvidence);
  const keys = signatureKeys(windowEvidence);
  const ordered = windowEvidence.signatures.slice().sort((left, right) =>
    compareUtf8(left.signature, right.signature) ||
    compareUtf8(left.probe_id, right.probe_id) ||
    compareUtf8(left.metric, right.metric));
  return ordered.map(signature => signatureRow(
    signature,
    labels.get(signature.signature) || 'Scheduled event',
    keys.get(signature.signature),
    windowSignatureCount(windowEvidence, signature.signature),
    cadences
  )).join('');
}

function operationalEventSummaryTable(windowEvidence) {
  let md = `| Event signature | Probe | Metric | Baseline | Peak Δ | Median recovery | Qualified / scheduled |\n` +
    `|---|---|---|---|---|---|---|\n`;
  const labels = signatureLabels(windowEvidence);
  const keys = signatureKeys(windowEvidence);
  const ordered = windowEvidence.signatures.slice().sort((left, right) =>
    compareUtf8(left.signature, right.signature) ||
    compareUtf8(left.probe_id, right.probe_id) ||
    compareUtf8(left.metric, right.metric));
  for (const signature of ordered) {
    const stats = signature.statistics;
    const label = labels.get(signature.signature) || 'Scheduled event';
    const key = keys.get(signature.signature);
    const baseline = formatSummary(stats.baseline_mean);
    const maxChange = stats.extrema?.maximum_change?.median;
    const minChange = stats.extrema?.minimum_change?.median;
    const peakChangeObj = (Math.abs(maxChange || 0) >= Math.abs(minChange || 0))
      ? stats.extrema?.maximum_change
      : stats.extrema?.minimum_change;
    const peakDelta = formatChangeSummary(peakChangeObj);
    const recovery = formatSummary(stats.recovery_elapsed_ms, formatMinutes);
    const scheduled = windowSignatureCount(windowEvidence, signature.signature);
    const count = `${signature.qualifying_count} / ${scheduled}`;
    md += `| ${key} · ${sanitizeMarkdownInline(label)} | ${keeperText(signature.probe_name || signature.probe_id)} | ` +
      `${METRIC_LABELS[signature.metric] || sanitizeMarkdownInline(signature.metric)} | ${baseline} | ${peakDelta} | ${recovery} | ${count} |\n`;
  }
  return md;
}

function renderEventWindow(windowEvidence, windowLabels, cadences) {
  const windowId = windowEvidence.window.id;
  const label = windowLabels.get(windowId) || windowId;
  let md = `### ${sanitizeMarkdownInline(label)}\n\n`;
  if (Number.isFinite(windowEvidence.window.start_ms) && Number.isFinite(windowEvidence.window.end_ms)) {
    md += `- Window: ${new Date(windowEvidence.window.start_ms).toISOString()} to ${new Date(windowEvidence.window.end_ms).toISOString()}\n`;
  }
  md += `- Scheduled bundles: ${windowEvidence.scheduled_bundle_count}\n`;
  if (!windowEvidence.scheduled_bundle_count) {
    return md + `- *No saved environmental events were scheduled in this window.*\n\n`;
  }
  if (!windowEvidence.signatures.length) {
    return md + `- *Event-response series unavailable for this window.*\n\n`;
  }
  md += `\n#### Key operational event impacts\n\n`;
  md += operationalEventSummaryTable(windowEvidence);
  md += `\n<details>\n<summary>Diagnostic Event Logs</summary>\n\n`;
  md += `#### Detailed event response sequence\n\n`;
  md += `| Event signature | Probe | Metric | Interpretation | Scheduled / qualifying | Median coverage baseline / first 60m / full 120m | Timing uncertainty | Statistics |\n` +
    `|---|---|---|---|---|---|---|---|\n`;
  md += windowRows(windowEvidence, cadences);
  md += `\n</details>\n`;
  return md + '\n';
}

function targetAvailabilityLine(targetAvailability) {
  if (!targetAvailability) return '';
  const on = targetAvailability.lights_on ? 'available' : 'unavailable';
  const off = targetAvailability.lights_off ? 'available' : 'unavailable';
  return `- Keeper-saved lighting targets: ON temperature target ${on}; OFF temperature target ${off}.\n\n`;
}

function warningLine(warnings) {
  if (!warnings.length) return '';
  const sorted = warnings.slice().sort((left, right) =>
    compareUtf8(left.path || '', right.path || '') ||
    compareUtf8(left.system || '', right.system || '') ||
    compareUtf8(left.date || '', right.date || '') ||
    compareUtf8(left.reason || '', right.reason || ''));
  return `- Schedule warnings: ${sorted.map(warning => {
    const path = sanitizeMarkdownInline(warning.path || 'schedule');
    const reason = sanitizeMarkdownInline(warning.reason || 'invalid_schedule');
    return `${path}: ${reason}`;
  }).join('; ')}\n\n`;
}

function renderEventResponseMarkdown({
  evidence,
  windows = [],
  scheduleStatus,
  warnings = [],
  cadences = new Map(),
  targetAvailability = null,
  scheduleChanges = []
} = {}) {
  const resolvedScheduleStatus = scheduleStatus || (evidence ? 'ok' : 'no_saved_schedules');
  let md = `## ⏱️ Schedule-aligned environmental event evidence\n\n`;
  md += `> ${EVENT_RESPONSE_DISCLOSURE}\n\n`;
  md += resolvedScheduleStatus === 'ok' || resolvedScheduleStatus === 'partial_saved_schedules'
    ? `> ${EVENT_RESPONSE_SCHEDULE_DISCLOSURE}\n\n`
    : `> No current usable schedule was applied; historical schedule revisions are unavailable.\n\n`;
  if (Array.isArray(scheduleChanges) && scheduleChanges.length > 0) {
    md += `> ⚠️ **Confounded Historical Data (Retrospective Schedule Fallacy)**: ${scheduleChanges.length} schedule change(s) were recorded in the enclosure change log during this report window:\n`;
    for (const change of scheduleChanges) {
      const dateStr = civilDate(change.timestamp, windows[0]?.timezone || 'Etc/UTC') || 'unknown date';
      const desc = change.summary || `${change.action || 'changed'} ${change.path || 'schedule'}`;
      md += `> - **${sanitizeMarkdownInline(dateStr)}**: ${sanitizeMarkdownInline(desc)}\n`;
    }
    md += `> Historical sensor telemetry recorded prior to these revisions was evaluated against rules that were not active at the time. Earlier transition responses, event counts, and bundle statistics are confounded by applying current rules retrospectively.\n\n`;
  }
  md += `> ${EVENT_RESPONSE_MEASUREMENT_DISCLOSURE}\n\n`;
  md += `> A probe and metric qualify only when the 30-minute baseline and first 60 response minutes each have at least 80% supported coverage. Full 120-minute coverage is reported separately. Unsupported gaps are not bridged, offset values are not interpolated, and lighting response rate is the supported +60-minute change from baseline divided by one hour, not a fitted slope.\n\n`;
  md += warningLine(warnings);
  if (resolvedScheduleStatus !== 'ok' && resolvedScheduleStatus !== 'partial_saved_schedules') {
    return md + `- *Event-response evidence unavailable (${sanitizeMarkdownInline(resolvedScheduleStatus)}).*\n\n`;
  }
  if (resolvedScheduleStatus === 'partial_saved_schedules') {
    md += `- Schedule status: partial; invalid entries above were omitted.\n\n`;
  }
  md += targetAvailabilityLine(targetAvailability);
  if (!evidence?.windows?.length) return md + `- *Event-response evidence unavailable (no_windows).*\n\n`;
  const windowLabels = new Map(windows.map(window => [window.id, window.label || window.id]));
  for (const windowEvidence of evidence.windows) md += renderEventWindow(windowEvidence, windowLabels, cadences);
  return md;
}

module.exports = {
  EVENT_RESPONSE_DISCLOSURE,
  EVENT_RESPONSE_SCHEDULE_DISCLOSURE,
  EVENT_RESPONSE_MEASUREMENT_DISCLOSURE,
  renderEventResponseMarkdown
};
