'use strict';

const { PRIVATE_KEYS, NOTE_KEYS, keyName } = require('./evidence-value');
const { createRejection } = require('./rejection');

const SAFE_JOB_ERROR_CODES = Object.freeze(new Set([
  'INTERRUPTED_IN_FLIGHT', 'GOOGLE_API_ERROR', 'OPENAI_API_ERROR', 'HOSTED_PROVIDER_API_ERROR',
  'NETWORK_ERROR', 'REQUEST_TIMEOUT', 'REQUEST_ABORTED', 'RESPONSE_TOO_LARGE',
  'INVALID_RESPONSE', 'INVALID_EVIDENCE_CITATION', 'SAFETY_POLICY_VIOLATION',
  'INPUT_TOKEN_LIMIT_EXCEEDED', 'PROJECTION_TOO_LARGE', 'PROJECTION_TOO_DEEP',
  'PROJECTION_INVALID_VALUE', 'PROJECTION_INVALID_STATE', 'PROJECTION_INVALID_SCOPE',
  'ARTIFACT_DISK_FULL', 'ARTIFACT_SAVE_FAILED', 'ARTIFACT_SAVE_UNCERTAIN',
  'REPORT_LATEST_UNAVAILABLE', 'REPORT_RESTORE_BLOCKED', 'REPORT_SCOPE_UNAVAILABLE',
  'STATE_MUTATION_CONFLICT', 'WEEKLY_AUTHORITY_CHANGED_IN_FLIGHT', 'WEEKLY_ENRICHMENT_FAILED'
]));

const MANIFEST_ALLOWED = new Set([
  'scope_name', 'period', 'model', 'sections', 'manifest_sections',
  'evidence_count', 'record_count', 'compaction', 'notes_included',
  'omissions', 'omission_details', 'snapshot_id', 'provider'
]);
const PERIOD_KEYS = new Set([
  'startDate', 'endDate', 'start_date', 'end_date', 'startMs', 'endMs',
  'timezone', 'instantIso', 'instantMs', 'generatedOn', 'finalDatePartial', 'timeframe'
]);
const OMISSION_DETAIL_KEYS = new Set(['path', 'count', 'from', 'to', 'reason']);
const MANIFEST_SECTION_KEYS = new Set(['key', 'label', 'state', 'reason', 'record_count']);
const KNOWN_PROVIDERS = new Set([
  'google', 'openai', 'azure_foundry', 'opencode_zen', 'openrouter',
  'Google', 'OpenAI', 'Azure AI Foundry', 'OpenCode Zen', 'OpenRouter'
]);
const WEEKLY_STATUS_KEYS = new Set([
  'type', 'period_key', 'start_date', 'end_date', 'status', 'probe_count', 'coverage_gap_provenance'
]);
const WEEKLY_GAP_KEYS = new Set(['reason', 'count', 'first_at', 'last_at']);
const WEEKLY_METRIC_KEYS = new Set([
  'type', 'period_key', 'start_date', 'end_date', 'recorded_label', 'name', 'series_id',
  'metric', 'unit', 'sample_count', 'mean', 'coverage_pct', 'basis', 'continuity'
]);

const fail = (code, status = 503) => Object.assign(new Error(code), { code, status });
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isText = (v, max = 16000) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isNullableText = (v, max = 512) => v === null || (typeof v === 'string' && v.length <= max);
const isNonNegInt = v => Number.isSafeInteger(v) && v >= 0;

function validateClosedPeriod(period, code) {
  if (period === undefined || period === null) return;
  if (typeof period === 'string') {
    if (!isText(period, 256)) throw fail(code);
    return;
  }
  if (!isPlainObj(period)) throw fail(code);
  for (const [k, v] of Object.entries(period)) {
    if (!PERIOD_KEYS.has(k)) throw fail(code);
    if (k === 'finalDatePartial') {
      if (v !== null && typeof v !== 'boolean') throw fail(code);
    } else if (['startMs', 'endMs', 'instantMs', 'timeframe'].includes(k)) {
      if (v !== null && (!Number.isFinite(v) || v < 0)) throw fail(code);
    } else if (!isNullableText(v, 128)) {
      throw fail(code);
    }
  }
}

function validateOmissionDetails(list, code) {
  if (list === undefined) return;
  if (!Array.isArray(list) || list.length > 200) throw fail(code);
  for (const item of list) {
    if (!isPlainObj(item) || Object.keys(item).some(k => !OMISSION_DETAIL_KEYS.has(k))) throw fail(code);
    if (!isText(item.path, 256) || !isNonNegInt(item.count) || !isNullableText(item.from, 128) ||
        !isNullableText(item.to, 128) || (item.reason !== undefined && !isNullableText(item.reason, 128))) {
      throw fail(code);
    }
  }
}

function validateManifestSections(list, code) {
  if (list === undefined) return;
  if (!Array.isArray(list) || list.length > 64) throw fail(code);
  for (const item of list) {
    if (!isPlainObj(item) || Object.keys(item).some(k => !MANIFEST_SECTION_KEYS.has(k))) throw fail(code);
    if (!isText(item.key, 64) || !isText(item.label, 128) || !isText(item.state, 32) ||
        !isNullableText(item.reason, 128) || !isNonNegInt(item.record_count)) {
      throw fail(code);
    }
  }
}

function validateClosedManifest(manifest, snapshotId, code) {
  if (!isPlainObj(manifest) || Object.keys(manifest).some(k => !MANIFEST_ALLOWED.has(k))) throw fail(code);
  if (!isText(manifest.scope_name, 16000) || !Array.isArray(manifest.sections) || manifest.sections.length > 64 ||
      !manifest.sections.every(s => isText(s, 128)) || !isNonNegInt(manifest.evidence_count) ||
      !isNonNegInt(manifest.record_count) || typeof manifest.notes_included !== 'boolean' ||
      manifest.snapshot_id !== snapshotId) {
    throw fail(code);
  }
  if (manifest.provider !== undefined && !KNOWN_PROVIDERS.has(manifest.provider)) throw fail(code);
  if (manifest.compaction !== undefined && typeof manifest.compaction !== 'boolean') throw fail(code);
  if (manifest.model !== undefined && (!isPlainObj(manifest.model) || !isText(manifest.model.id, 128) ||
      (manifest.model.name !== undefined && !isText(manifest.model.name, 256)) ||
      Object.keys(manifest.model).some(k => !['id', 'name'].includes(k)))) {
    throw fail(code);
  }
  validateClosedPeriod(manifest.period, code);
  if (manifest.omissions !== undefined && (!Array.isArray(manifest.omissions) || manifest.omissions.length > 200 ||
      !manifest.omissions.every(s => isText(s, 512)))) {
    throw fail(code);
  }
  validateOmissionDetails(manifest.omission_details, code);
  validateManifestSections(manifest.manifest_sections, code);
}

const WEEKLY_STATUS_ID = /^ev_weekly_(?:current|previous_week|previous_month|previous_3_months)_status$/;
const WEEKLY_METRIC_ID = /^ev_weekly_(?:current|previous_week|previous_month|previous_3_months)_\d+_(?:temp_c|humidity_pct)$/;

function validateWeeklyStatusValue(value, code) {
  if (!isPlainObj(value) || value.type !== 'weekly_period_status' ||
      Object.keys(value).some(k => !WEEKLY_STATUS_KEYS.has(k)) ||
      !isText(value.period_key, 32) || !isText(value.start_date, 32) || !isText(value.end_date, 32) ||
      !isText(value.status, 32) || !isNonNegInt(value.probe_count) ||
      !Array.isArray(value.coverage_gap_provenance) || value.coverage_gap_provenance.length > 100) {
    throw fail(code);
  }
  for (const g of value.coverage_gap_provenance) {
    if (!isPlainObj(g) || Object.keys(g).some(k => !WEEKLY_GAP_KEYS.has(k)) ||
        !isText(g.reason, 64) || !Number.isSafeInteger(g.count) || g.count < 1 ||
        !isText(g.first_at, 64) || !isText(g.last_at, 64)) {
      throw fail(code);
    }
  }
}

function validateWeeklyMetricValue(value, code) {
  if (!isPlainObj(value) || value.type !== 'weekly_comparison_metric' ||
      Object.keys(value).some(k => !WEEKLY_METRIC_KEYS.has(k)) ||
      !isText(value.period_key, 32) || !isText(value.start_date, 32) || !isText(value.end_date, 32) ||
      !isText(value.recorded_label, 128) || !isText(value.name, 128) || !isText(value.series_id, 128) ||
      !['temp_c', 'humidity_pct'].includes(value.metric) || !['C', '%RH'].includes(value.unit) ||
      !isNonNegInt(value.sample_count) || (value.mean !== null && !Number.isFinite(value.mean)) ||
      (value.coverage_pct !== null && !Number.isFinite(value.coverage_pct)) ||
      !isText(value.basis, 128) || !isText(value.continuity, 128)) {
    throw fail(code);
  }
}

function validateClosedTypedWeeklyEvidence(value, evidenceId, code) {
  if (typeof evidenceId === 'string' && WEEKLY_STATUS_ID.test(evidenceId)) {
    validateWeeklyStatusValue(value, code);
    return true;
  }
  if (typeof evidenceId === 'string' && WEEKLY_METRIC_ID.test(evidenceId)) {
    validateWeeklyMetricValue(value, code);
    return true;
  }
  if (isPlainObj(value) && value.type === 'weekly_period_status') {
    validateWeeklyStatusValue(value, code);
    return true;
  }
  if (isPlainObj(value) && value.type === 'weekly_comparison_metric') {
    validateWeeklyMetricValue(value, code);
    return true;
  }
  return false;
}

function validateClosedEvidenceValue(value, code, { evidenceId = null, notesIncluded = true } = {}, depth = 0, seen = new WeakSet()) {
  if (depth === 0 && validateClosedTypedWeeklyEvidence(value, evidenceId, code)) return;
  if (depth > 20) throw fail(code);
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) throw fail(code); return; }
  if (typeof value === 'string') { if (value.length > 100000) throw fail(code); return; }
  if (typeof value !== 'object' || seen.has(value)) throw fail(code);
  seen.add(value);
  if (Array.isArray(value)) {
    if (value.length > 500) throw fail(code);
    for (const item of value) validateClosedEvidenceValue(item, code, { notesIncluded }, depth + 1, seen);
  } else {
    if (!isPlainObj(value)) throw fail(code);
    const propNames = Object.keys(value);
    if (propNames.length > 256) throw fail(code);
    for (const k of propNames) {
      const normalized = keyName(k);
      if (PRIVATE_KEYS.test(normalized) || ['__proto__', 'constructor', 'prototype'].includes(normalized)) {
        throw fail(code);
      }
      if (!notesIncluded && NOTE_KEYS.test(normalized) && !['notes_included', 'note_count', 'notes_count'].includes(normalized)) {
        throw fail(code);
      }
      validateClosedEvidenceValue(value[k], code, { notesIncluded }, depth + 1, seen);
    }
  }
  seen.delete(value);
}

function validateClosedJobDiagnostics(errorCode, rejection, code) {
  if (errorCode !== null && (typeof errorCode !== 'string' || !SAFE_JOB_ERROR_CODES.has(errorCode))) {
    throw fail(code);
  }
  if (rejection !== null) {
    if (!isPlainObj(rejection) || Object.keys(rejection).length !== 2 ||
        !Object.hasOwn(rejection, 'stage') || !Object.hasOwn(rejection, 'reason') ||
        createRejection(rejection.stage, rejection.reason) === null) {
      throw fail(code);
    }
  }
}

module.exports = {
  SAFE_JOB_ERROR_CODES,
  MANIFEST_ALLOWED,
  validateClosedManifest,
  validateClosedEvidenceValue,
  validateClosedJobDiagnostics
};
