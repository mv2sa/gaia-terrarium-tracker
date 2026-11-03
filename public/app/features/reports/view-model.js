import { convertTempC, convertDeltaC } from '../../domain/temperature.js';
import { reportNumber, reportDuration } from './format.js';
import { validChanges } from './changes-model.js';

export const REPORT_SECTIONS = Object.freeze([
  ['targets', 'Targets'], ['schedules', 'Schedules'], ['residents', 'Residents'],
  ['profiles', 'Care profiles'], ['notes', 'Notes'], ['weights', 'Weights'],
  ['lengths', 'Resident lengths'], ['sensors', 'Sensors'], ['plants', 'Plants'],
  ['cleanup_crew', 'Cleanup crew'], ['substrate', 'Substrate']
]);
export const REPORT_SECTION_KEYS = REPORT_SECTIONS.map(([key]) => key);
export const SECTION_STATES = Object.freeze({
  included: 'Included', not_included: 'Not included', not_applicable: 'Not applicable',
  not_measured: 'Not measured', empty: 'No records in this range',
  unavailable: 'Unavailable', partial: 'Partial evidence'
});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function civilDateNumber(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return null;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms / 86400000 : null;
}

export function rangeErrors(range, installationToday) {
  if (range.timeframe !== 'custom') return {};
  const start = civilDateNumber(range.startDate);
  const end = civilDateNumber(range.endDate);
  const errors = {};
  if (start === null) errors.startDate = 'Choose a valid start date.';
  if (end === null) errors.endDate = 'Choose a valid end date.';
  if (start !== null && end !== null) {
    if (end < start) errors.endDate = 'End date must be on or after start date.';
    else if (end - start + 1 > 366) errors.endDate = 'Choose a range of no more than 366 calendar dates.';
    else if (installationToday && range.endDate > installationToday) errors.endDate = 'End date cannot be in the future.';
  }
  return errors;
}

export function validateReport(data, scopeId) {
  const period = data?.period;
  if (data?.contract_version !== 'keeper-report-v1' || !object(data.scope)
    || data.scope.id !== scopeId || typeof data.scope.name !== 'string'
    || !['enclosure', 'reference'].includes(data.scope.kind)
    || !['c', 'f'].includes(data.temperature_unit) || !object(period)
    || civilDateNumber(period.startDate) === null || civilDateNumber(period.endDate) === null
    || period.startDate > period.endDate || typeof period.timezone !== 'string'
    || !Number.isFinite(Date.parse(period.instantIso)) || typeof period.finalDatePartial !== 'boolean'
    || typeof data.markdown !== 'string' || !data.markdown.trim()
    || !Array.isArray(data.sections) || data.sections.length !== REPORT_SECTIONS.length) {
    throw new Error('REPORT_RESPONSE_INVALID');
  }
  try { new Intl.DateTimeFormat('en', { timeZone: period.timezone }).format(); }
  catch { throw new Error('REPORT_RESPONSE_INVALID'); }
  for (const [index, section] of data.sections.entries()) {
    if (section?.key !== REPORT_SECTION_KEYS[index] || typeof section.label !== 'string'
      || !Object.hasOwn(SECTION_STATES, section.state) || !Array.isArray(section.records)
      || typeof section.markdown !== 'string' || !(section.reason === null || typeof section.reason === 'string')) {
      throw new Error('REPORT_RESPONSE_INVALID');
    }
  }
  if (data.telemetry != null && (!object(data.telemetry) || !object(data.telemetry.summary)
    || !Array.isArray(data.telemetry.summary.windows) || !object(data.telemetry.details))) {
    throw new Error('REPORT_RESPONSE_INVALID');
  }
  // Legacy absence is supported. A malformed present DTO rejects the whole report so its
  // structured presentation and exact Markdown cannot publish inconsistent evidence.
  if (data.changes != null && !validChanges(data.changes)) throw new Error('REPORT_RESPONSE_INVALID');
  return data;
}

export function validateSnapshot(data, scopeId, { latest = false } = {}) {
  const states = latest ? ['saved', 'absent'] : ['saved', 'synthetic'];
  if (data?.contract_version !== 'keeper-report-latest-v1' || !object(data.scope)
    || data.scope.id !== scopeId || !['enclosure', 'reference'].includes(data.scope.kind)
    || !states.includes(data.status)
    || (Object.hasOwn(data, 'report_id') && !validReportId(data.report_id))) throw new Error('REPORT_RESPONSE_INVALID');
  if (data.status === 'saved') {
    if (typeof data.saved_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(data.saved_at)
      || civilDateNumber(data.saved_at.slice(0, 10)) === null
      || !Number.isFinite(Date.parse(data.saved_at))) throw new Error('REPORT_RESPONSE_INVALID');
  } else if (data.saved_at !== null) throw new Error('REPORT_RESPONSE_INVALID');
  if (data.status === 'absent') {
    if (data.report !== null) throw new Error('REPORT_RESPONSE_INVALID');
  } else {
    validateReport(data.report, scopeId);
    if (data.report.scope.kind !== data.scope.kind) throw new Error('REPORT_RESPONSE_INVALID');
  }
  return data;
}

const validReportId = value => typeof value === 'string' && value.trim().length > 0
  && value.length <= 128 && !/\p{Cc}/u.test(value);

const FAILURE_CODES = new Set(['REPORT_GENERATION_FAILED', 'REPORT_GENERATION_BUSY', 'REPORT_RESTORE_BLOCKED',
  'REPORT_VALIDATION_FAILED', 'REPORT_SAVE_FAILED', 'REPORT_SAVE_TOO_LARGE', 'RESIDENT_CONTEXT_UNAVAILABLE', 'RESIDENT_CONTEXT_AMBIGUOUS',
  'DATA_REPORT_RANGE_INVALID', 'REPORT_SCOPE_REQUIRED', 'REPORT_SCOPE_UNAVAILABLE']);

export function validateProgress(data, scopeId, reportId) {
  if (data?.contract_version !== 'keeper-report-progress-v2' || data?.scope?.id !== scopeId
    || data.scope.kind !== 'enclosure' || !validReportId(data.report_id) || data.report_id !== reportId
    || !['generating', 'saved', 'failed', 'uncertain', 'unknown'].includes(data.status)
    || (data.status === 'failed' && !FAILURE_CODES.has(data.code))) throw new Error('REPORT_RESPONSE_INVALID');
  return data;
}

export function loadSectionPreferences(storage, scopeId) {
  let saved;
  try { saved = JSON.parse(storage?.getItem(`gaia:data-report-sections:${scopeId}`) || 'null'); } catch { saved = null; }
  return Object.fromEntries(REPORT_SECTION_KEYS.map(key => [key, typeof saved?.[key] === 'boolean' ? saved[key] : true]));
}

export function saveSectionPreferences(storage, scopeId, sections) {
  try { storage?.setItem(`gaia:data-report-sections:${scopeId}`, JSON.stringify(sections)); } catch { /* Optional browser preference. */ }
}

export function reportFilename(report) {
  const name = report.scope.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report';
  return `${name}-data-report-${report.period.startDate}-to-${report.period.endDate}.md`;
}

const FIELD_LABELS = Object.freeze({ temp_c: 'Air temperature', temperature_c: 'Air temperature', humidity_pct: 'Relative humidity',
    dew_point_c: 'Air dew point', day_night: 'Lights-on / lights-off', day: 'Lights-on', night: 'Lights-off',
    n: 'Contributing samples (n)', pct: 'Share (%)', sample_stats: 'Sample statistics',
    coverage_pct: 'Measurement coverage (%)', covered_complete_dates: 'Covered complete dates',
    expected_complete_dates: 'Expected complete dates', total_excluded: 'Excluded readings',
    min_c: 'Minimum temperature', max_c: 'Maximum temperature', iqr: 'Interquartile spread',
    temp_gradient_c: 'Temperature gradient', vertical_temp_gradient_c: 'Vertical temperature gradient',
    dew_point_gradient_c: 'Dew-point gradient', spread_temp_c: 'Temperature spread',
    temp_offset_c: 'Temperature offset', offset_c: 'Temperature offset', delta_c: 'Temperature change',
    change_from_baseline: 'Change from baseline', cycle_change: 'Cycle change',
    minimum_change: 'Minimum change from baseline', maximum_change: 'Maximum change from baseline',
    offset_change: 'Offset change', offset_changes: 'Offset changes', rebound: 'Rebound',
    response_rate_per_hour: 'Response rate',
    report_truncated: 'Report instant reached before the response period ended',
    source_exclusions: 'Source exclusions', coverage_gap_provenance: 'Source-declared gaps' });
const EVIDENCE_STATES = Object.freeze({ ok: 'Available', no_rows: 'No readings returned', no_probes: 'No probe records returned',
  not_applicable: 'Not applicable', not_measured: 'Not measured', unavailable: 'Unavailable',
  partial: 'Partial evidence', confounded: 'Confounded sequence', compound: 'Compound sequence' });
const TEMPERATURE_STATISTICS = new Set(['value', 'min', 'max', 'mean', 'median', 'p10', 'p90', 'baseline', 'peak', 'minimum', 'maximum', 'iqr', 'stddev']);
const CHANGE_KEYS = new Set([
  'change', 'changes', 'change_from_baseline', 'cycle_change', 'minimum_change', 'maximum_change',
  'rebound', 'response_rate_per_hour', 'offset_change', 'offset_changes', 'offset_c'
]);
const COUNT_KEYS = new Set(['n', 'count', 'sample_count', 'scheduled_count', 'qualifying_count', 'probe_count']);

export function fieldLabel(key) {
  return Object.hasOwn(FIELD_LABELS, key) ? FIELD_LABELS[key] : String(key).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_.]/g, ' ').replace(/^./, c => c.toUpperCase());
}

function evidencePathParts(key, path) {
  return [...String(path || '').split('.'), String(key || '')].filter(Boolean).map(part => part.toLowerCase());
}

function hasChangeSemantics(parts) {
  return parts.some(part => CHANGE_KEYS.has(part)
    || /(?:^|_)(?:delta|change|changes|gradient|spread|iqr|stddev|offset_c)(?:_|$)/.test(part));
}

function signedChange(parts) {
  return parts.some(part => /(?:^|_)(?:delta|change|changes|rebound|offset|response_rate)(?:_|$)/.test(part));
}

function formatTemperature(value, unit, delta, rate, signed) {
  const converted = delta ? convertDeltaC(value, unit) : convertTempC(value, unit);
  const suffix = unit === 'f' ? '°F' : '°C';
  return `${reportNumber(converted, { signed })} ${suffix}${rate ? '/h' : ''}`;
}

export function formatEvidenceValue(value, key = '', path = '', unit = 'c') {
  if (value === null || value === undefined) return 'Not recorded';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value !== 'number') {
    if (value === 'report_truncated') return `${fieldLabel(value)} (report_truncated)`;
    if (/status|state|reason/.test(key) && Object.hasOwn(EVIDENCE_STATES, value)) return EVIDENCE_STATES[value];
    return String(value);
  }
  if (!Number.isFinite(value)) return 'Not recorded';
  if (/contributing_samples|hygiene|(?:^|\.)(?:status_counts|qualification_counts|excluded|exclusions|source_exclusions)(?:\.|$)/.test(path)) return String(value);
  if (COUNT_KEYS.has(key) || /_count$|_dates$|_units$/.test(key) || key === 'retention_limit') return String(Math.round(value));
  const parts = evidencePathParts(key, path);
  const statistic = TEMPERATURE_STATISTICS.has(key);
  if (/cadences/.test(path)) return reportDuration(value);
  const duration = /(?:duration|gap|cadence|uncertainty|horizon|covered|known|supported|elapsed).*_ms$/.test(key)
    || (statistic && /(?:_ms|\.cadence)(?:\.|$)/.test(path));
  if (duration) {
    return reportDuration(value);
  }
  if (/_ms$/.test(key)) return String(value);
  const humidity = parts.includes('humidity_pct');
  const delta = hasChangeSemantics(parts);
  const signed = delta && signedChange(parts);
  const rate = parts.includes('response_rate_per_hour') || /_per_hour$/.test(key);
  const nestedPercent = parts.some(part => part !== 'humidity_pct' && /_pct$/.test(part));
  const percent = key !== 'humidity_pct' && (/_pct$/.test(key) || key === 'pct' || (statistic && nestedPercent));
  const savedTargetBound = ['value', 'min', 'max', 'min_c', 'max_c', 'min_pct', 'max_pct', 'humidity_pct'].includes(key)
    && parts.some(part => ['targets', 'environment_targets', 'target_ranges'].includes(part));
  if (percent) return `${reportNumber(value, { thresholds: savedTargetBound ? [] : [0, 100] })}%`;
  if (humidity) {
    if (delta) return `${reportNumber(value, { signed })} percentage points${rate ? '/h' : ''}`;
    if (!nestedPercent && (key === 'humidity_pct' || statistic || key === 'min_pct' || key === 'max_pct')) return `${reportNumber(value, { thresholds: savedTargetBound ? [] : [0, 80, 100] })}% RH`;
  }
  const temperaturePath = parts.some(part => ['temp_c', 'temperature', 'temperature_c', 'dew_point_c'].includes(part));
  const temperatureValue = /_c$/.test(key) || ((statistic || delta) && temperaturePath);
  if (temperatureValue && (temperaturePath || /_c$/.test(key))) return formatTemperature(value, unit, delta, rate, signed);
  if (/_hours$/.test(key)) return reportDuration(value * 3600000);
  return reportNumber(value, { signed });
}

// The backend owns every statistic. This only selects the selected-window projection for cards.
export function summaryWindows(summary) {
  return Array.isArray(summary?.windows) ? summary.windows : [];
}
