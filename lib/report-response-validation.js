'use strict';

const { isValidIanaTimezone, civilDate, civilDateAdd, civilDateStartInstant } = require('./trend-window');
const { publicChangeField, publicChangeValue } = require('./report-change-fields');
const { ENCLOSURE_CHANGE_ROOTS, formatDefaultSummary } = require('./report-changes');
const { resolveEventValue } = require('./report-presentation');
const { validReportRapidChanges } = require('./report-rapid-changes');

const SECTION_KEYS = Object.freeze([
  'targets', 'schedules', 'residents', 'profiles', 'notes', 'weights',
  'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'
]);
const SECTION_STATES = new Set(['included', 'partial', 'empty', 'unavailable', 'not_measured', 'not_applicable', 'not_included']);
const SECTION_LABELS = Object.freeze([
  'Environmental targets', 'Schedules', 'Residents', 'Care profiles', 'Caretaker notes',
  'Weight measurements', 'Length measurements', 'Sensor telemetry', 'Plants', 'Cleanup crew', 'Substrate'
]);
const INVALID = 'REPORT_RECORD_INVALID';
const CHANGE_CONTAINER_STATES = new Set(['not_included', 'not_measured', 'unavailable', 'available', 'partial']);
const CHANGE_CONTAINER_REASONS = new Set([
  'deselected', 'not_configured', 'reference_scope', 'source_unavailable', 'no_rows',
  'comparisons_unavailable', 'baseline_unavailable', 'invalid_period',
  'no_metric_series', 'cadence_unavailable', 'insufficient_qualifying_dates',
  'series_continuity_unavailable', 'series_changed', 'reference_configuration_unavailable',
  'reference_source_identity_unavailable', 'reference_not_acquired'
]);
const COMPARISON_CONTINUITY = new Set(['continuous', 'series_changed', 'series_continuity_unavailable']);
const COMPARISON_REASONS = new Set([
  'no_metric_series', 'cadence_unavailable', 'insufficient_qualifying_dates',
  'series_continuity_unavailable', 'series_changed'
]);
const COMPARISON_LIMITATIONS = new Set([
  'limited_temporal_coverage', 'partial_date_window', 'insufficient_qualifying_dates',
  'series_changed', 'series_continuity_unavailable', 'no_metric_series', 'cadence_unavailable'
]);
const COMPARISON_KEYS = new Set([
  'series_id', 'name', 'metric', 'unit', 'delta_unit', 'continuity', 'status', 'reason',
  'expected_complete_dates', 'comparable_complete_dates', 'supported_window_count',
  'comparison_basis', 'coverage_limited', 'limitations', 'from', 'to', 'delta'
]);
const ENDPOINT_KEYS = new Set([
  'date', 'value', 'n', 'supported_ms', 'duration_ms', 'coverage_pct', 'start_ms', 'end_ms', 'partial_date'
]);
const CONFIGURATION_EVENT_KEYS = new Set([
  'timestamp', 'category', 'field', 'action', 'summary', 'old_value', 'old_value_available',
  'old_value_state', 'new_value', 'new_value_available', 'new_value_state', 'old_display', 'new_display'
]);
const CONFIGURATION_PROVENANCE_KEYS = new Set([
  'source', 'retention_limit', 'retained_count', 'invalid_timestamp_count', 'excluded_count', 'history_completeness'
]);

function invalid() {
  throw Object.assign(new Error('Report record is invalid.'), { code: INVALID });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertJsonSafe(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid();
    return;
  }
  if (typeof value !== 'object' || seen.has(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (Array.isArray(value)) {
    if (proto !== Array.prototype || Object.getOwnPropertySymbols(value).length) invalid();
    const ownKeys = Object.keys(value);
    if (ownKeys.length !== value.length || ownKeys.some((key, index) => key !== String(index))) invalid();
    seen.add(value);
    for (let i = 0; i < value.length; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
      assertJsonSafe(descriptor.value, seen);
    }
    seen.delete(value);
    return;
  }
  if (proto !== Object.prototype && proto !== null) invalid();
  if (Object.getOwnPropertySymbols(value).length) invalid();
  seen.add(value);
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
    assertJsonSafe(descriptor.value, seen);
  }
  if (Object.getOwnPropertyNames(value).length !== Object.keys(value).length) invalid();
  seen.delete(value);
}

function hasString(value, key, nonempty = false) {
  return typeof value[key] === 'string' && (!nonempty || value[key].length > 0);
}

function validCivilDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function validIsoInstant(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return false;
  return new Date(value).toISOString() === value;
}

function validatePeriod(period) {
  if (!isObject(period) || !Number.isSafeInteger(period.timeframe) || period.timeframe < 1 || period.timeframe > 366 ||
      !hasString(period, 'timezone', true) || !validIsoInstant(period.instantIso) || !hasString(period, 'generatedOn', true) ||
      !validCivilDate(period.startDate) || !validCivilDate(period.endDate) ||
      !Number.isSafeInteger(period.instantMs) || !Number.isSafeInteger(period.startMs) || !Number.isSafeInteger(period.endMs) ||
      period.startDate > period.endDate || period.startMs > period.endMs || period.endMs > period.instantMs ||
      typeof period.finalDatePartial !== 'boolean' || Date.parse(period.instantIso) !== period.instantMs) invalid();
  if (!isValidIanaTimezone(period.timezone)) invalid();
  const timeframe = (Date.parse(`${period.endDate}T00:00:00.000Z`) - Date.parse(`${period.startDate}T00:00:00.000Z`)) / 86400000 + 1;
  const currentLocalDate = civilDate(period.instantMs, period.timezone);
  const expectedEndMs = period.endDate < currentLocalDate
    ? civilDateStartInstant(civilDateAdd(period.endDate, 1), period.timezone)
    : period.instantMs;
  const expectedFinalDatePartial = period.endDate === currentLocalDate &&
    period.instantMs !== civilDateStartInstant(currentLocalDate, period.timezone);
  if (timeframe !== period.timeframe || period.startMs !== civilDateStartInstant(period.startDate, period.timezone) ||
      period.endMs !== expectedEndMs || period.finalDatePartial !== expectedFinalDatePartial) invalid();
}

function validateSections(sections) {
  if (!Array.isArray(sections) || sections.length !== SECTION_KEYS.length) invalid();
  sections.forEach((section, index) => {
    if (!isObject(section) || section.key !== SECTION_KEYS[index] || section.label !== SECTION_LABELS[index] ||
        !SECTION_STATES.has(section.state) || !(section.reason === null || hasString(section, 'reason')) ||
        !Array.isArray(section.records) || typeof section.markdown !== 'string') invalid();
    if (section.state === 'not_included' && (section.records.length !== 0 || section.markdown !== '')) invalid();
  });
}

function validateSampleStats(stats, expectedCount) {
  if (!isObject(stats) || !nonnegativeInteger(stats.count) || stats.count !== expectedCount) invalid();
  const values = ['mean', 'median', 'min', 'max'];
  if (stats.count === 0) {
    if (values.some(key => stats[key] !== null) || stats.iqr !== null) invalid();
    return;
  }
  if (values.some(key => !Number.isFinite(stats[key])) ||
      !(stats.iqr === null || (Number.isFinite(stats.iqr) && stats.iqr >= 0)) ||
      stats.min > stats.max || stats.mean < stats.min || stats.mean > stats.max ||
      stats.median < stats.min || stats.median > stats.max) invalid();
}

function validateSamplePoint(point) {
  if (point === null) return;
  if (!isObject(point) || !validIsoInstant(point.timestamp) || !Number.isSafeInteger(point.ts_ms) ||
      Date.parse(point.timestamp) !== point.ts_ms || !Number.isFinite(point.value)) invalid();
}

function validateOptionalMetricEvidence(metric, sampleCount, { sampleFieldNames }) {
  validateSampleStats(metric.sample_stats, sampleCount);
  if (!isObject(metric.cadence) || (metric.cadence.available !== undefined && typeof metric.cadence.available !== 'boolean') ||
      (metric.cadence.interval_count !== undefined && !nonnegativeInteger(metric.cadence.interval_count)) ||
      (metric.cadence.cadence_ms !== undefined && metric.cadence.cadence_ms !== null &&
        (!Number.isFinite(metric.cadence.cadence_ms) || metric.cadence.cadence_ms < 0)) ||
      !isObject(metric.duration) || (metric.duration.available !== undefined && typeof metric.duration.available !== 'boolean')) invalid();
  validateSamplePoint(metric[sampleFieldNames[0]]);
  validateSamplePoint(metric[sampleFieldNames[1]]);
  if (sampleCount === 0 && (metric[sampleFieldNames[0]] !== null || metric[sampleFieldNames[1]] !== null)) invalid();
  if (sampleCount > 0 && (!metric[sampleFieldNames[0]] || !metric[sampleFieldNames[1]])) invalid();
}

function validateTelemetry(telemetry, allowSynthetic) {
  if (!isObject(telemetry) || !isObject(telemetry.summary) || !isObject(telemetry.details)) invalid();
  const summary = telemetry.summary;
  const syntheticSummary = allowSynthetic && summary.synthetic === true && summary.source === 'arcadia_demo_simulator';
  const noDataSummary = summary.history_status === 'not_applicable' && summary.latest_status === 'not_applicable' &&
    summary.probe_count === 0 && Array.isArray(summary.windows) && summary.windows.length === 0;
  if ((!syntheticSummary && !noDataSummary && (!hasString(summary, 'as_of', true) || !hasString(summary, 'timezone', true) ||
      !Number.isSafeInteger(summary.selected_days) || summary.selected_days < 1)) ||
      (!syntheticSummary && !noDataSummary && !['c', 'f'].includes(summary.temperature_unit)) ||
      !hasString(summary, 'history_status', true) || !hasString(summary, 'latest_status', true) ||
      !Number.isSafeInteger(summary.probe_count) || summary.probe_count < 0 || !Array.isArray(summary.windows)) invalid();
  for (const window of summary.windows) {
    if (!isObject(window) || !isObject(window.window) || !isObject(window.schedule) || !Array.isArray(window.probes)) invalid();
    for (const probe of window.probes) {
      if (!isObject(probe) || !hasString(probe, 'series_id', true) || !hasString(probe, 'name', true) ||
          !isObject(probe.metrics)) invalid();
      for (const metric of Object.values(probe.metrics)) {
        if (!isObject(metric) || !Number.isSafeInteger(metric.sample_count) || metric.sample_count < 0 ||
            !(metric.latest === null || isObject(metric.latest)) || !(metric.first === null || isObject(metric.first))) invalid();
        validateOptionalMetricEvidence(metric, metric.sample_count, { sampleFieldNames: ['first', 'latest'] });
      }
    }
  }
  const details = telemetry.details;
  if (!isObject(details.history) || !hasString(details.history, 'status', true) ||
      !isObject(details.latest) || !hasString(details.latest, 'status', true) || !Array.isArray(details.latest.readings) ||
      !Array.isArray(details.descriptors) || !(details.evidence === null || isObject(details.evidence)) ||
      !(details.event_response === null || isObject(details.event_response)) ||
      (!Array.isArray(details.source_exclusion_provenance) &&
        !((syntheticSummary || noDataSummary) && details.source_exclusion_provenance === undefined))) invalid();
  if (details.history.source !== undefined && details.history.source !== null && typeof details.history.source !== 'string') invalid();
  if (details.history.error_code !== undefined && details.history.error_code !== null && typeof details.history.error_code !== 'string') invalid();
  if (details.history.diagnostics !== undefined && !Array.isArray(details.history.diagnostics)) invalid();
  if (details.latest.captured_at !== undefined && details.latest.captured_at !== null && typeof details.latest.captured_at !== 'string') invalid();
  if (details.latest.heater_active !== undefined && typeof details.latest.heater_active !== 'boolean') invalid();
  for (const reading of details.latest.readings) {
    if (!isObject(reading) || !hasString(reading, 'series_id', true) || !hasString(reading, 'name', true)) invalid();
    for (const metric of ['temp_c', 'humidity_pct']) {
      if (reading[metric] !== undefined && reading[metric] !== null && !Number.isFinite(reading[metric])) invalid();
    }
  }
  for (const descriptor of details.descriptors) {
    if (!isObject(descriptor) || !hasString(descriptor, 'series_id', true) ||
        !(hasString(descriptor, 'name', true) || hasString(descriptor, 'recorded_label', true))) invalid();
  }
  if (details.evidence) {
    const evidence = details.evidence;
    if (evidence.contract_version !== 'sensor-telemetry-evidence-v1' || !hasString(evidence, 'as_of', true) ||
        !hasString(evidence, 'timezone', true) || !isObject(evidence.status) || !Array.isArray(evidence.windows) ||
        !Array.isArray(evidence.source_exclusion_provenance)) invalid();
    for (const evidenceWindow of evidence.windows) {
      if (!isObject(evidenceWindow) || !isObject(evidenceWindow.window) || !isObject(evidenceWindow.schedule) ||
          !Array.isArray(evidenceWindow.coverage_gap_provenance) || !Array.isArray(evidenceWindow.series) ||
          (evidenceWindow.daily_consistency !== undefined && !isObject(evidenceWindow.daily_consistency)) ||
          (evidenceWindow.window.mode === 'selected_period' && !isObject(evidenceWindow.daily_consistency))) invalid();
      for (const series of evidenceWindow.series) {
        if (!isObject(series) || !hasString(series, 'series_id', true) || !isObject(series.metrics)) invalid();
        for (const metric of Object.values(series.metrics)) {
        if (!isObject(metric) || !isObject(metric.sample_stats) || !isObject(metric.cadence) ||
              !isObject(metric.duration) || !(metric.first_sample === null || isObject(metric.first_sample)) ||
              !(metric.last_sample === null || isObject(metric.last_sample))) invalid();
          validateOptionalMetricEvidence(metric, metric.sample_stats.count,
            { sampleFieldNames: ['first_sample', 'last_sample'] });
        }
      }
    }
  }
  if (details.event_response) {
    const response = details.event_response;
    if (!(hasString(response, 'scheduleStatus', true) || hasString(response, 'status', true)) ||
        !Array.isArray(response.windows) || (response.warnings !== undefined && !Array.isArray(response.warnings))) invalid();
    if (response.evidence !== undefined && response.evidence !== null && !isObject(response.evidence)) invalid();
    if (response.scheduleChanges !== undefined && !Array.isArray(response.scheduleChanges)) invalid();
  }
}

function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every(key => allowed.has(key));
}

function nonnegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function approximatelyEqual(left, right) {
  return Math.abs(left - right) <= 1e-9 * Math.max(1, Math.abs(left), Math.abs(right));
}

function countCompletePeriodDates(period) {
  let count = 0;
  for (let date = period.startDate; date <= period.endDate; date = civilDateAdd(date, 1)) {
    const dayStart = civilDateStartInstant(date, period.timezone);
    const dayEnd = civilDateStartInstant(civilDateAdd(date, 1), period.timezone);
    if (dayStart >= period.startMs && dayEnd <= period.endMs) count += 1;
  }
  return count;
}

function validateComparisonEndpoint(endpoint, period) {
  if (!isObject(endpoint) || !hasOnlyKeys(endpoint, ENDPOINT_KEYS) || !validCivilDate(endpoint.date) ||
      endpoint.date < period.startDate || endpoint.date > period.endDate || !Number.isFinite(endpoint.value) ||
      !Number.isSafeInteger(endpoint.n) || endpoint.n < 1 || !Number.isFinite(endpoint.supported_ms) ||
      endpoint.supported_ms <= 0 || !Number.isSafeInteger(endpoint.duration_ms) || endpoint.duration_ms <= 0 ||
      !Number.isFinite(endpoint.coverage_pct) || endpoint.coverage_pct < 0 || endpoint.coverage_pct > 100) invalid();

  const dayStart = civilDateStartInstant(endpoint.date, period.timezone);
  const dayEnd = civilDateStartInstant(civilDateAdd(endpoint.date, 1), period.timezone);
  const expectedStart = Math.max(dayStart, period.startMs);
  const expectedEnd = Math.min(dayEnd, period.endMs);
  const expectedPartial = expectedStart > dayStart || expectedEnd < dayEnd;
  const hasBounds = ['start_ms', 'end_ms', 'partial_date'].some(key => Object.hasOwn(endpoint, key));
  if (hasBounds && (!Number.isSafeInteger(endpoint.start_ms) || !Number.isSafeInteger(endpoint.end_ms) ||
      typeof endpoint.partial_date !== 'boolean')) invalid();
  // Legacy endpoints described complete dates only. Validate their implied bounds without adding fields.
  const startMs = hasBounds ? endpoint.start_ms : dayStart;
  const endMs = hasBounds ? endpoint.end_ms : dayEnd;
  const partialDate = hasBounds ? endpoint.partial_date : false;
  if (expectedStart >= expectedEnd || startMs !== expectedStart || endMs !== expectedEnd ||
      startMs >= endMs || endpoint.duration_ms !== endMs - startMs ||
      endMs > period.endMs || endpoint.supported_ms > endpoint.duration_ms ||
      partialDate !== expectedPartial || civilDate(startMs, period.timezone) !== endpoint.date ||
      !approximatelyEqual(endpoint.coverage_pct, endpoint.supported_ms / endpoint.duration_ms * 100)) invalid();
  return { partial: expectedPartial, sparse: endpoint.supported_ms < endpoint.duration_ms };
}

function validateComparisonRow(row, period, completeDates) {
  if (!isObject(row) || !hasOnlyKeys(row, COMPARISON_KEYS) || !hasString(row, 'series_id', true) ||
      !hasString(row, 'name', true) || !['temp_c', 'humidity_pct'].includes(row.metric) ||
      row.unit !== (row.metric === 'temp_c' ? 'C' : '%RH') ||
      row.delta_unit !== (row.metric === 'temp_c' ? 'C' : 'percentage_points') ||
      !COMPARISON_CONTINUITY.has(row.continuity) || !['available', 'unavailable'].includes(row.status) ||
      !(row.reason === null || (hasString(row, 'reason', true) && COMPARISON_REASONS.has(row.reason))) ||
      !nonnegativeInteger(row.expected_complete_dates) || row.expected_complete_dates !== completeDates ||
      !nonnegativeInteger(row.comparable_complete_dates) || row.comparable_complete_dates > row.expected_complete_dates ||
      !Object.hasOwn(row, 'from') || !Object.hasOwn(row, 'to') ||
      !(row.from === null || isObject(row.from)) || !(row.to === null || isObject(row.to)) ||
      !Object.hasOwn(row, 'delta') || !(row.delta === null || Number.isFinite(row.delta))) invalid();
  if (row.supported_window_count !== undefined &&
      (!nonnegativeInteger(row.supported_window_count) || row.supported_window_count > period.timeframe ||
       row.supported_window_count < row.comparable_complete_dates)) invalid();
  if (row.comparison_basis !== undefined && !['complete_dates', 'limited_windows'].includes(row.comparison_basis)) invalid();
  if (row.coverage_limited !== undefined && typeof row.coverage_limited !== 'boolean') invalid();
  if (row.limitations !== undefined && (!Array.isArray(row.limitations) ||
      row.limitations.some(item => typeof item !== 'string' || !COMPARISON_LIMITATIONS.has(item)) ||
      new Set(row.limitations).size !== row.limitations.length)) invalid();

  const from = row.from === null ? null : validateComparisonEndpoint(row.from, period);
  const to = row.to === null ? null : validateComparisonEndpoint(row.to, period);
  const inferredSupportedCount = row.supported_window_count ?? (row.to ? 2 : row.from ? 1 : 0);
  const earlyUnavailable = ['no_metric_series', 'cadence_unavailable'].includes(row.reason) &&
    row.supported_window_count === 0 && row.from === null && row.to === null;
  if ((row.to && !row.from) || (row.from && row.to && row.from.date >= row.to.date) ||
      (row.comparison_basis === 'complete_dates' &&
        !earlyUnavailable && (row.comparable_complete_dates < 2 || !row.from || !row.to || from.partial || to.partial)) ||
      (row.comparison_basis === 'limited_windows' && row.comparable_complete_dates >= 2) ||
      (row.comparison_basis === 'limited_windows' && inferredSupportedCount === 0 && (row.from || row.to)) ||
      (row.comparison_basis === 'limited_windows' && inferredSupportedCount === 1 && (!row.from || row.to)) ||
      (row.comparison_basis === 'limited_windows' && inferredSupportedCount >= 2 && (!row.from || !row.to))) invalid();

  if (row.status === 'available') {
    if (row.reason !== null || row.continuity !== 'continuous' || !row.from || !row.to || !Number.isFinite(row.delta) ||
        !approximatelyEqual(row.delta, row.to.value - row.from.value)) invalid();
  } else if (row.delta !== null || !hasString(row, 'reason', true) ||
      (row.continuity === 'continuous' && row.from && row.to) ||
      (row.continuity === 'series_changed' && row.reason !== 'series_changed') ||
      (row.continuity === 'series_continuity_unavailable' &&
        !['series_continuity_unavailable', 'insufficient_qualifying_dates', 'no_metric_series', 'cadence_unavailable'].includes(row.reason)) ||
      (row.continuity === 'continuous' && row.reason !== 'insufficient_qualifying_dates')) invalid();

  const knownCoverageLimit = row.comparison_basis === 'limited_windows' ||
    row.comparable_complete_dates < row.expected_complete_dates || Boolean(from?.partial || to?.partial || from?.sparse || to?.sparse);
  if ((knownCoverageLimit && row.coverage_limited === false) ||
      (row.limitations?.includes('limited_temporal_coverage') && row.coverage_limited === false) ||
      (knownCoverageLimit && row.limitations && !earlyUnavailable && !row.limitations.includes('limited_temporal_coverage')) ||
      ((from?.partial || to?.partial) && row.limitations && !row.limitations.includes('partial_date_window')) ||
      (!earlyUnavailable && row.to === null && row.limitations && !row.limitations.includes('insufficient_qualifying_dates')) ||
      (row.continuity === 'series_changed' && row.limitations && !row.limitations.includes('series_changed')) ||
      (!earlyUnavailable && row.continuity === 'series_continuity_unavailable' && row.limitations &&
        !row.limitations.includes('series_continuity_unavailable'))) invalid();
}

function validateComparisonContainer(container, key, period, completeDates) {
  const allowed = key === 'reference'
    ? new Set(['status', 'reason', 'comparisons', 'source_id', 'source_name'])
    : new Set(['status', 'reason', 'comparisons']);
  if (!isObject(container) || !hasOnlyKeys(container, allowed) || !CHANGE_CONTAINER_STATES.has(container.status) ||
      !(container.reason === null || (hasString(container, 'reason', true) && CHANGE_CONTAINER_REASONS.has(container.reason))) ||
      !Array.isArray(container.comparisons)) invalid();
  if (key === 'reference') {
    for (const field of ['source_id', 'source_name']) {
      if (container[field] !== undefined && container[field] !== null && typeof container[field] !== 'string') invalid();
    }
  }
  container.comparisons.forEach(row => validateComparisonRow(row, period, completeDates));
  const availableCount = container.comparisons.filter(row => row.status === 'available').length;
  if (['not_included', 'not_measured'].includes(container.status) && container.comparisons.length !== 0) invalid();
  if (container.status === 'available' && (container.reason !== null || !container.comparisons.length || availableCount !== container.comparisons.length)) invalid();
  if (container.status === 'partial' && (container.reason !== null || availableCount === 0 || availableCount === container.comparisons.length)) invalid();
  if (container.status === 'unavailable' && (container.reason === null || availableCount !== 0)) invalid();
  if (container.status === 'not_included' && !['deselected', 'reference_scope'].includes(container.reason)) invalid();
  if (container.status === 'not_measured' && container.reason !== 'not_configured') invalid();
}

function validateValueProjection(event, side, schema, action) {
  const keys = [`${side}_value`, `${side}_value_available`, `${side}_value_state`];
  const [valueKey, availableKey, stateKey] = keys;
  const hasValue = Object.hasOwn(event, valueKey);
  const hasAvailable = Object.hasOwn(event, availableKey);
  const hasState = Object.hasOwn(event, stateKey);
  if (hasValue && !publicChangeValue(schema, event[valueKey])) invalid();
  if (hasAvailable && typeof event[availableKey] !== 'boolean') invalid();
  if (hasState && !['recorded', 'unset', 'unavailable', 'withheld'].includes(event[stateKey])) invalid();
  if (hasState) {
    const state = event[stateKey];
    if (state === 'recorded' && (!hasValue || (hasAvailable && event[availableKey] !== true))) invalid();
    if (state === 'unset' && ((hasValue && event[valueKey] !== null) || (hasAvailable && event[availableKey] !== true))) invalid();
    if (['unavailable', 'withheld'].includes(state) && ((hasValue && event[valueKey] !== null) ||
        (hasAvailable && event[availableKey] !== false))) invalid();
  } else if (hasAvailable && event[availableKey] === false && hasValue && event[valueKey] !== null) invalid();

  if (hasState) return [event[stateKey]];
  if (side === 'old' && action === 'added' || side === 'new' && action === 'removed') return ['unset'];
  if (hasAvailable && event[availableKey] === false) return ['unavailable', 'withheld'];
  if (hasValue) return ['recorded'];
  return ['unavailable', 'withheld'];
}

function expectedConfigurationSummary(event, oldStates, newStates) {
  const verb = event.action === 'added' ? 'Added' : event.action === 'removed' ? 'Removed' : 'Changed';
  for (const oldStateName of oldStates) {
    for (const newStateName of newStates) {
      const oldState = { state: oldStateName, value: event.old_value };
      const newState = { state: newStateName, value: event.new_value };
      const summary = oldStateName === 'withheld' || newStateName === 'withheld'
        ? `${verb} ${event.field}: [withheld]`
        : formatDefaultSummary(event.action, event.field, oldState, newState);
      if (event.summary === summary) return true;
    }
  }
  return false;
}

function validateConfigurationEvent(event, period, temperatureUnit) {
  if (!isObject(event) || !hasOnlyKeys(event, CONFIGURATION_EVENT_KEYS) || !validIsoInstant(event.timestamp) ||
      !hasString(event, 'category', true) || !hasString(event, 'field', true) ||
      !['added', 'removed', 'changed'].includes(event.action) || !hasString(event, 'summary', true) ||
      event.summary.length > 2048) invalid();
  const timestampMs = Date.parse(event.timestamp);
  if (timestampMs < period.startMs || timestampMs >= period.endMs) invalid();
  const schema = publicChangeField(event.field);
  const root = event.field.match(/^[A-Za-z_]\w*/)?.[0];
  if (!schema || !root || ENCLOSURE_CHANGE_ROOTS[root] !== event.category) invalid();
  const oldStates = validateValueProjection(event, 'old', schema, event.action);
  const newStates = validateValueProjection(event, 'new', schema, event.action);
  if (!expectedConfigurationSummary(event, oldStates, newStates)) invalid();
  for (const side of ['old', 'new']) {
    const key = `${side}_display`;
    if (Object.hasOwn(event, key) && (typeof event[key] !== 'string' ||
        event[key] !== resolveEventValue(event, side, { temperatureUnit }).display)) invalid();
  }
}

function validateConfigurationContainer(configuration, period, temperatureUnit) {
  if (!isObject(configuration) || !hasOnlyKeys(configuration, new Set(['status', 'reason', 'events', 'provenance'])) ||
      !['not_included', 'unavailable', 'empty', 'available'].includes(configuration.status) ||
      !(configuration.reason === null || ['deselected', 'baseline_unavailable', 'invalid_period'].includes(configuration.reason)) ||
      !Array.isArray(configuration.events) || !isObject(configuration.provenance) ||
      !hasOnlyKeys(configuration.provenance, CONFIGURATION_PROVENANCE_KEYS)) invalid();
  configuration.events.forEach(event => validateConfigurationEvent(event, period, temperatureUnit));
  const provenance = configuration.provenance;
  if (provenance.source !== 'enclosure_change_log' || provenance.retention_limit !== 100 ||
      !nonnegativeInteger(provenance.retained_count) || !nonnegativeInteger(provenance.invalid_timestamp_count) ||
      !nonnegativeInteger(provenance.excluded_count) || provenance.history_completeness !== 'unknown' ||
      configuration.events.length > provenance.retained_count ||
      configuration.events.length + provenance.invalid_timestamp_count + provenance.excluded_count > provenance.retained_count) invalid();
  if ((configuration.status === 'not_included' && (configuration.reason !== 'deselected' || configuration.events.length !== 0)) ||
      (configuration.status === 'unavailable' && (!['baseline_unavailable', 'invalid_period'].includes(configuration.reason) || configuration.events.length !== 0)) ||
      (configuration.status === 'empty' && (configuration.reason !== null || configuration.events.length !== 0)) ||
      (configuration.status === 'available' && (configuration.reason !== null || configuration.events.length === 0))) invalid();
}

function validateChanges(changes, period, temperatureUnit) {
  if (!isObject(changes) || !hasOnlyKeys(changes, new Set(['climate', 'reference', 'configuration']))) invalid();
  const completeDates = countCompletePeriodDates(period);
  validateComparisonContainer(changes.climate, 'climate', period, completeDates);
  validateComparisonContainer(changes.reference, 'reference', period, completeDates);
  validateConfigurationContainer(changes.configuration, period, temperatureUnit);
}

function validateReport(report, expectedScope, { allowSynthetic = false } = {}) {
  if (!isObject(report)) invalid();
  assertJsonSafe(report);
  if (report.contract_version !== 'keeper-report-v1' || !isObject(report.scope) ||
      !hasString(report.scope, 'id', true) || !hasString(report.scope, 'name', true) ||
      !['enclosure', 'reference'].includes(report.scope.kind) || !expectedScope ||
      report.scope.id !== expectedScope.id || report.scope.kind !== expectedScope.kind ||
      !['c', 'f'].includes(report.temperature_unit) || !hasString(report, 'markdown', true)) invalid();
  validatePeriod(report.period);
  validateSections(report.sections);
  if (report.telemetry !== undefined) validateTelemetry(report.telemetry, allowSynthetic);
  const rapidChanges = report.telemetry?.details.rapid_changes;
  if (rapidChanges !== undefined && !validReportRapidChanges(rapidChanges, report.period)) invalid();
  if (report.changes !== undefined) validateChanges(report.changes, report.period, report.temperature_unit);
  if (report.report_id !== undefined && (typeof report.report_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(report.report_id))) invalid();
  return report;
}

function validateLatestRecord(record, expectedScope) {
  if (!isObject(record)) invalid();
  assertJsonSafe(record);
  if (record.contract_version !== 'keeper-report-latest-v1' || !isObject(record.scope) ||
      record.scope.id !== expectedScope?.id || record.scope.kind !== expectedScope?.kind ||
      !['saved', 'absent', 'synthetic'].includes(record.status)) invalid();
  if (record.report_id !== undefined && (typeof record.report_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(record.report_id))) invalid();
  if (record.report_id !== undefined && record.report && record.report.report_id !== undefined && record.report_id !== record.report.report_id) invalid();
  if (record.status === 'absent') {
    if (record.saved_at !== null || record.report !== null) invalid();
  } else if (record.status === 'synthetic') {
    if (record.saved_at !== null || !isObject(record.report)) invalid();
    validateReport(record.report, expectedScope, { allowSynthetic: true });
  } else {
    if (!validIsoInstant(record.saved_at) || !isObject(record.report)) invalid();
    validateReport(record.report, expectedScope);
  }
  return record;
}

module.exports = { validateReport, validateLatestRecord, assertJsonSafe };
