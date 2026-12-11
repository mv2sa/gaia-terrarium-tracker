'use strict';

const { weeklyRevision } = require('../weekly-report-periods');
const { RETENTION_MS, scopeSegments, withScopeArtifactLock, readAnchoredJsonFile, writeAnchoredJsonFile,
  listAnchoredFilenames, unlinkAnchoredFileInCtx } = require('./artifact-io');
const { validateClosedManifest, validateClosedEvidenceValue, validateClosedJobDiagnostics } = require('./artifact-schema');
const { validateResponseEnvelope, validateTopLevelSchema, validateApprovedSourceViews,
  validateFindingStructure } = require('./safety-schema');

const WEEKLY_ENRICHMENT_CONTRACT = 'keeper-weekly-enrichment-v1';
const WEEKLY_JOB_CONTRACT = 'keeper-weekly-job-v1';
const WEEKLY_JOB_FILE = 'ai-weekly-job.json';
const WEEKLY_ENRICHMENT_PREFIX = 'ai-weekly-';
const JOB_STATUSES = new Set(['pending', 'waiting_daily_cap', 'waiting_capacity', 'count_in_flight', 'counted',
  'generation_in_flight', 'completed', 'paused_reconfirm', 'failed_manual_retry', 'save_uncertain']);
const SIDECAR_KEYS = ['contract_version', 'scope', 'revision_id', 'saturday', 'report_saved_at', 'generated_at',
  'expires_at', 'snapshot_id', 'question', 'notes_included', 'manifest', 'response', 'provenance', 'usage', 'cited_evidence'];
const PROVENANCE_KEYS = ['provider', 'model', 'model_version', 'execution', 'generated_at', 'prompt_version', 'schema_version', 'snapshot_id'];
const USAGE_KEYS = ['prompt_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens'];
const JOB_KEYS = ['version', 'contract_version', 'scope', 'revision_id', 'saturday', 'status', 'notes_included',
  'provider', 'model', 'count_checkpoint', 'error_code', 'rejection', 'updated_at', 'restore_epoch',
  'consent_revision', 'provider_config_epoch'];
const CHECKPOINT_KEYS = ['payload_digest', 'total_tokens', 'input_token_limit', 'provider', 'model',
  'key_revision', 'config_epoch', 'prompt_version', 'schema_version', 'snapshot_id', 'counted_at'];

const fail = (code, status = 503) => Object.assign(new Error(code), { code, status });
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const text = v => typeof v === 'string' && !!v.trim() && v.length <= 16000;
const nullableText = v => v === null || (typeof v === 'string' && v.length <= 512);
const iso = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const integer = v => Number.isSafeInteger(v) && v >= 0;
const keys = (value, expected) => obj(value) && Object.keys(value).length === expected.length &&
  expected.every(k => Object.hasOwn(value, k));

function revisionFor(scope, id) {
  scopeSegments(scope);
  const revision = weeklyRevision(id);
  if (revision.kind !== scope.kind) throw fail('REPORT_WEEKLY_INVALID', 400);
  return revision;
}

function validateSidecarScope(scopeObj, scope) {
  if (!obj(scopeObj) || scopeObj.id !== scope.id || scopeObj.kind !== scope.kind) throw fail('WEEKLY_ENRICHMENT_CORRUPT');
  const scopeKeys = Object.keys(scopeObj);
  if (scopeKeys.some(k => !['id', 'kind', 'name'].includes(k)) ||
      (scopeObj.name !== undefined && !text(scopeObj.name))) throw fail('WEEKLY_ENRICHMENT_CORRUPT');
}

function validateSidecar(record, scope, rev) {
  try {
    if (!keys(record, SIDECAR_KEYS) || record.contract_version !== WEEKLY_ENRICHMENT_CONTRACT ||
        record.revision_id !== rev.id || record.saturday !== rev.saturday || record.report_saved_at !== rev.saved_at ||
        !iso(record.generated_at) || !iso(record.expires_at) ||
        Date.parse(record.expires_at) !== Date.parse(rev.saved_at) + RETENTION_MS ||
        !text(record.snapshot_id) || !text(record.question) || typeof record.notes_included !== 'boolean' ||
        !keys(record.provenance, PROVENANCE_KEYS) ||
        !text(record.provenance.provider) || !text(record.provenance.model) ||
        !nullableText(record.provenance.model_version) || !['provider', 'local_boundary'].includes(record.provenance.execution) ||
        !iso(record.provenance.generated_at) || !text(record.provenance.prompt_version) ||
        !text(record.provenance.schema_version) || record.provenance.snapshot_id !== record.snapshot_id ||
        !keys(record.usage, USAGE_KEYS) || !USAGE_KEYS.every(k => integer(record.usage[k])) ||
        !Array.isArray(record.cited_evidence)) {
      throw fail('WEEKLY_ENRICHMENT_CORRUPT');
    }
    validateSidecarScope(record.scope, scope);
    validateClosedManifest(record.manifest, record.snapshot_id, 'WEEKLY_ENRICHMENT_CORRUPT');
    const ids = new Set();
    for (const item of record.cited_evidence) {
      if (!keys(item, ['id', 'label', 'value', 'section']) || !text(item.id) || !text(item.label) ||
          !text(item.section) || ids.has(item.id)) throw fail('WEEKLY_ENRICHMENT_CORRUPT');
      validateClosedEvidenceValue(item.value, 'WEEKLY_ENRICHMENT_CORRUPT', { evidenceId: item.id, notesIncluded: record.notes_included });
      ids.add(item.id);
    }
    validateResponseEnvelope(record.response, ids);
    validateTopLevelSchema(record.response);
    validateApprovedSourceViews(record.response.approved_source_views, ids);
    record.response.evidence_backed_findings.forEach((f, i) => validateFindingStructure(f, i, ids));
    const used = new Set([...record.response.approved_source_views,
      ...record.response.evidence_backed_findings.flatMap(f => f.evidence_ids)]);
    if (ids.size !== used.size || [...ids].some(id => !used.has(id))) throw fail('WEEKLY_ENRICHMENT_CORRUPT');
    return record;
  } catch (error) {
    if (error.code === 'WEEKLY_ENRICHMENT_CORRUPT') throw error;
    throw fail('WEEKLY_ENRICHMENT_CORRUPT');
  }
}

function validateJob(job, scope) {
  if (!keys(job, JOB_KEYS) || job.version !== 1 || job.contract_version !== WEEKLY_JOB_CONTRACT ||
      !obj(job.scope) || job.scope.id !== scope.id || job.scope.kind !== scope.kind ||
      Object.keys(job.scope).some(k => !['id', 'kind'].includes(k)) ||
      !JOB_STATUSES.has(job.status) || typeof job.notes_included !== 'boolean' ||
      !(job.provider === null || text(job.provider)) || !(job.model === null || text(job.model)) ||
      !iso(job.updated_at) || !integer(job.restore_epoch) || !integer(job.consent_revision) ||
      !integer(job.provider_config_epoch)) {
    throw fail('WEEKLY_JOB_CORRUPT');
  }
  validateClosedJobDiagnostics(job.error_code, job.rejection, 'WEEKLY_JOB_CORRUPT');
  let rev;
  try { rev = revisionFor(scope, job.revision_id); } catch (_) { throw fail('WEEKLY_JOB_CORRUPT'); }
  if (job.saturday !== rev.saturday) throw fail('WEEKLY_JOB_CORRUPT');
  const c = job.count_checkpoint;
  if (c !== null && (!keys(c, CHECKPOINT_KEYS) ||
    !['payload_digest', 'provider', 'model', 'key_revision', 'prompt_version', 'schema_version', 'snapshot_id'].every(k => text(c[k])) ||
    !integer(c.total_tokens) || !integer(c.input_token_limit) || !integer(c.config_epoch) || !iso(c.counted_at))) {
    throw fail('WEEKLY_JOB_CORRUPT');
  }
  return job;
}

function detailView(r) {
  return {
    contract_version: r.contract_version, scope: { ...r.scope }, revision_id: r.revision_id,
    saturday: r.saturday, report_saved_at: r.report_saved_at, generated_at: r.generated_at,
    expires_at: r.expires_at, snapshot_id: r.snapshot_id, question: r.question,
    notes_included: r.notes_included, manifest: r.manifest, response: r.response,
    provenance: { ...r.provenance }, usage: { ...r.usage }
  };
}

function createWeeklyEnrichmentStore({ notesDir, fs, path, crypto, nowMs = () => Date.now(), lockFd }) {
  const args = scope => ({ fs, path, notesDir, scope });
  const filename = rev => `${WEEKLY_ENRICHMENT_PREFIX}${rev.id}.json`;
  const expired = rev => nowMs() - Date.parse(rev.saved_at) >= RETENTION_MS;
  const locked = (scope, work) => withScopeArtifactLock({ ...args(scope), work, ...(lockFd ? { lockFd } : {}) });
  function readRecord(scope, rev) {
    const record = readAnchoredJsonFile({ ...args(scope), filename: filename(rev) });
    return record === null ? null : validateSidecar(record, scope, rev);
  }
  function scan(scope, ctx = null) {
    const names = listAnchoredFilenames({ ...args(scope), prefix: WEEKLY_ENRICHMENT_PREFIX });
    const records = [];
    let pruned = 0;
    for (const name of names) {
      if (name === WEEKLY_JOB_FILE) continue;
      let rev;
      try { rev = weeklyRevision(name.slice(WEEKLY_ENRICHMENT_PREFIX.length, -5)); }
      catch (_) { throw fail('WEEKLY_ENRICHMENT_CORRUPT'); }
      if (rev.kind !== scope.kind) continue;
      if (expired(rev)) {
        if (ctx) { unlinkAnchoredFileInCtx({ fs, ctx, filename: name }); pruned++; }
        continue;
      }
      const record = readRecord(scope, rev);
      if (record) records.push(record);
    }
    return { records, pruned };
  }
  function publishEnrichment({ scope, revisionId, record }) {
    const rev = revisionFor(scope, revisionId);
    validateSidecar(record, scope, rev);
    return locked(scope, ctx => {
      scan(scope, ctx);
      writeAnchoredJsonFile({ ...args(scope), crypto, filename: filename(rev), value: record, noOverwrite: true, ctx });
      return detailView(record);
    });
  }
  function listEnrichments({ scope, prune = false }) {
    const records = prune ? locked(scope, ctx => scan(scope, ctx).records) : scan(scope).records;
    return records.map(r => ({ revision_id: r.revision_id, saturday: r.saturday, report_saved_at: r.report_saved_at,
      generated_at: r.generated_at, expires_at: r.expires_at, provider: r.provenance.provider,
      model: r.provenance.model, notes_included: r.notes_included }))
      .sort((a, b) => b.saturday.localeCompare(a.saturday) || b.report_saved_at.localeCompare(a.report_saved_at));
  }
  function checked(scope, revisionId) {
    const rev = revisionFor(scope, revisionId);
    return expired(rev) ? null : readRecord(scope, rev);
  }
  function readEnrichment({ scope, revisionId }) {
    const record = checked(scope, revisionId);
    return record ? detailView(record) : null;
  }
  function readEnrichmentEvidence({ scope, revisionId, evidenceId }) {
    const item = checked(scope, revisionId)?.cited_evidence.find(e => e.id === evidenceId);
    if (!item) throw fail('EVIDENCE_NOT_FOUND', 404);
    return { id: item.id, label: item.label, value: item.value, section: item.section };
  }
  function readJob({ scope }) {
    const job = readAnchoredJsonFile({ ...args(scope), filename: WEEKLY_JOB_FILE });
    return job === null ? null : validateJob(job, scope);
  }
  function saveJob(scope, job, ctx) {
    validateJob(job, scope);
    writeAnchoredJsonFile({ ...args(scope), crypto, filename: WEEKLY_JOB_FILE, value: job, ctx });
    return job;
  }
  function writeJob({ scope, job }) { return locked(scope, ctx => saveJob(scope, job, ctx)); }
  function mutateJob({ scope, mutator }) {
    return locked(scope, ctx => saveJob(scope, mutator(readJob({ scope })), ctx));
  }
  function pruneExpired({ scope }) { return locked(scope, ctx => ({ pruned: scan(scope, ctx).pruned })); }
  return { publishEnrichment, listEnrichments, readEnrichment, readEnrichmentEvidence, readJob, writeJob, mutateJob, pruneExpired };
}

module.exports = { WEEKLY_ENRICHMENT_CONTRACT, WEEKLY_JOB_CONTRACT, JOB_STATUSES, createWeeklyEnrichmentStore };
