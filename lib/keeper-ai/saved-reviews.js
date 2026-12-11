'use strict';

const { RETENTION_MS, scopeSegments, withScopeArtifactLock, readAnchoredJsonFile, writeAnchoredJsonFile,
  listAnchoredFilenames, unlinkAnchoredFileInCtx } = require('./artifact-io');
const { MANIFEST_ALLOWED, validateClosedManifest, validateClosedEvidenceValue } = require('./artifact-schema');
const { validateResponseEnvelope, validateTopLevelSchema, validateApprovedSourceViews,
  validateFindingStructure } = require('./safety-schema');

const SAVED_REVIEW_CONTRACT = 'keeper-saved-review-v1';
const MAX_SAVED_REVIEWS_PER_SCOPE = 12;
const SAVED_REVIEW_PREFIX = 'ai-review-';
const SAVE_ID_PATTERN = /^ai-review-(\d{13})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const TOP_KEYS = ['contract_version', 'save_id', 'scope', 'question', 'generated_at', 'saved_at', 'expires_at',
  'notes_included', 'source', 'manifest', 'provenance', 'usage', 'response', 'cited_evidence'];
const SCOPE_KEYS = ['id', 'kind', 'name'];
const SOURCE_OPTIONAL = ['kind', 'saved_at', 'snapshot_id', 'report_id', 'review_id', 'turn_index'];
const PROVENANCE_KEYS = ['provider', 'model', 'model_version', 'execution', 'generated_at', 'prompt_version', 'schema_version', 'snapshot_id'];
const USAGE_KEYS = ['prompt_tokens', 'output_tokens', 'thinking_tokens', 'total_tokens'];

const fail = (code, status = 503) => Object.assign(new Error(code), { code, status });
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const text = v => typeof v === 'string' && !!v.trim() && v.length <= 16000;
const nullableText = v => v === null || (typeof v === 'string' && v.length <= 512);
const iso = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const nonNegInt = v => Number.isSafeInteger(v) && v >= 0;
const exactKeys = (value, allowed) => obj(value) && Object.keys(value).length === allowed.length &&
  allowed.every(key => Object.hasOwn(value, key));

function validateUsage(usage) {
  if (!exactKeys(usage, USAGE_KEYS) || !USAGE_KEYS.every(key => nonNegInt(usage[key]))) {
    throw fail('SAVED_REVIEW_CORRUPT');
  }
}

function validateProvenance(prov) {
  if (!exactKeys(prov, PROVENANCE_KEYS) || !text(prov.provider) || !text(prov.model) ||
      !nullableText(prov.model_version) || !['provider', 'local_boundary'].includes(prov.execution) ||
      !iso(prov.generated_at) || !text(prov.prompt_version) || !text(prov.schema_version) || !text(prov.snapshot_id)) {
    throw fail('SAVED_REVIEW_CORRUPT');
  }
}

function validateCitedAndResponse(record) {
  if (!Array.isArray(record.cited_evidence)) throw fail('SAVED_REVIEW_CORRUPT');
  const ids = new Set();
  for (const item of record.cited_evidence) {
    if (!exactKeys(item, ['id', 'label', 'value', 'section']) || !text(item.id) || !text(item.label) ||
        !text(item.section) || ids.has(item.id)) throw fail('SAVED_REVIEW_CORRUPT');
    validateClosedEvidenceValue(item.value, 'SAVED_REVIEW_CORRUPT', { evidenceId: item.id, notesIncluded: record.notes_included });
    ids.add(item.id);
  }
  validateResponseEnvelope(record.response, ids);
  validateTopLevelSchema(record.response);
  validateApprovedSourceViews(record.response.approved_source_views, ids);
  record.response.evidence_backed_findings.forEach((f, i) => validateFindingStructure(f, i, ids));
  const used = new Set([...record.response.approved_source_views,
    ...record.response.evidence_backed_findings.flatMap(f => f.evidence_ids)]);
  if (ids.size !== used.size || [...ids].some(idValue => !used.has(idValue))) throw fail('SAVED_REVIEW_CORRUPT');
}

function validateReview(record, scope, id) {
  try {
    if (!exactKeys(record, TOP_KEYS) || record.contract_version !== SAVED_REVIEW_CONTRACT || record.save_id !== id ||
        !SAVE_ID_PATTERN.test(id) || Number(SAVE_ID_PATTERN.exec(id)[1]) !== Date.parse(record.generated_at) ||
        !exactKeys(record.scope, SCOPE_KEYS) || record.scope.id !== scope.id || record.scope.kind !== scope.kind ||
        !text(record.scope.name) || !text(record.question) || !iso(record.generated_at) || !iso(record.saved_at) ||
        !iso(record.expires_at) || Date.parse(record.expires_at) !== Date.parse(record.generated_at) + RETENTION_MS ||
        typeof record.notes_included !== 'boolean' ||
        !obj(record.source) || !['latest', 'weekly'].includes(record.source.kind) ||
        !iso(record.source.saved_at) || !text(record.source.snapshot_id) || !text(record.source.review_id) ||
        !nonNegInt(record.source.turn_index) ||
        (record.source.report_id !== undefined && !text(record.source.report_id)) ||
        Object.keys(record.source).some(k => !SOURCE_OPTIONAL.includes(k))) throw fail('SAVED_REVIEW_CORRUPT');
    validateClosedManifest(record.manifest, record.source.snapshot_id, 'SAVED_REVIEW_CORRUPT');
    validateProvenance(record.provenance);
    validateUsage(record.usage);
    validateCitedAndResponse(record);
    return record;
  } catch (error) {
    if (error.code === 'SAVED_REVIEW_CORRUPT') throw error;
    throw fail('SAVED_REVIEW_CORRUPT');
  }
}

function normalizeUsage(usage) {
  return {
    prompt_tokens: nonNegInt(usage?.prompt_tokens) ? usage.prompt_tokens : 0,
    output_tokens: nonNegInt(usage?.output_tokens) ? usage.output_tokens : 0,
    thinking_tokens: nonNegInt(usage?.thinking_tokens) ? usage.thinking_tokens : 0,
    total_tokens: nonNegInt(usage?.total_tokens) ? usage.total_tokens : 0
  };
}

function sanitizeManifest(manifest) {
  if (!obj(manifest)) return manifest;
  const out = {};
  for (const key of Object.keys(manifest)) {
    if (MANIFEST_ALLOWED.has(key)) out[key] = manifest[key];
  }
  return out;
}

function summary(r) {
  return {
    save_id: r.save_id, question: r.question, answer_preview: r.response.answer.slice(0, 240),
    generated_at: r.generated_at, saved_at: r.saved_at, expires_at: r.expires_at,
    notes_included: r.notes_included, provider: r.provenance.provider, model: r.provenance.model,
    execution: r.provenance.execution, source: { ...r.source }
  };
}

function detailView(r) {
  return {
    contract_version: r.contract_version, save_id: r.save_id, scope: { ...r.scope },
    question: r.question, generated_at: r.generated_at, saved_at: r.saved_at, expires_at: r.expires_at,
    notes_included: r.notes_included, source: { ...r.source }, manifest: sanitizeManifest(r.manifest),
    provenance: { ...r.provenance }, usage: { ...r.usage }, response: r.response
  };
}

function buildCanonicalRecord(record, scope, saveId, savedAt, expiresAt) {
  const source = {
    kind: record.source?.kind,
    saved_at: record.source?.saved_at,
    snapshot_id: record.source?.snapshot_id,
    review_id: record.source?.review_id,
    turn_index: record.source?.turn_index,
    ...(record.source?.report_id !== undefined ? { report_id: record.source.report_id } : {})
  };
  const provenance = {
    provider: record.provenance?.provider,
    model: record.provenance?.model,
    model_version: record.provenance?.model_version ?? null,
    execution: record.provenance?.execution,
    generated_at: record.provenance?.generated_at ?? record.generated_at,
    prompt_version: record.provenance?.prompt_version,
    schema_version: record.provenance?.schema_version,
    snapshot_id: record.provenance?.snapshot_id ?? record.source?.snapshot_id
  };
  return {
    contract_version: SAVED_REVIEW_CONTRACT, save_id: saveId,
    scope: { id: scope.id, kind: scope.kind, name: scope.name || scope.id },
    question: record.question, generated_at: record.generated_at, saved_at: savedAt, expires_at: expiresAt,
    notes_included: record.notes_included, source, manifest: sanitizeManifest(record.manifest), provenance,
    usage: normalizeUsage(record.usage), response: record.response, cited_evidence: record.cited_evidence
  };
}

function createSavedReviewsStore({ notesDir, fs, path, crypto, nowMs = () => Date.now(), lockFd }) {
  const args = scope => ({ fs, path, notesDir, scope });
  const expired = r => nowMs() - Date.parse(r.generated_at) >= RETENTION_MS;
  const read = (scope, id) => {
    const value = readAnchoredJsonFile({ ...args(scope), filename: `${id}.json` });
    return value === null ? null : validateReview(value, scope, id);
  };
  function entries(scope, ctx = null) {
    const names = listAnchoredFilenames({ ...args(scope), prefix: SAVED_REVIEW_PREFIX });
    const active = [];
    let pruned = 0;
    for (const filename of names) {
      const id = filename.slice(0, -5);
      if (!SAVE_ID_PATTERN.test(id)) throw fail('SAVED_REVIEW_CORRUPT');
      const item = read(scope, id);
      if (!item) continue;
      if (expired(item)) {
        if (ctx) { unlinkAnchoredFileInCtx({ fs, ctx, filename }); pruned++; }
      } else active.push(item);
    }
    return { active, pruned };
  }
  function locked(scope, work) {
    return withScopeArtifactLock({ ...args(scope), work, ...(lockFd ? { lockFd } : {}) });
  }
  function result(r, already, count) {
    return { saved: true, already_saved: already, save_id: r.save_id, saved_at: r.saved_at,
      generated_at: r.generated_at, expires_at: r.expires_at, count, max_saved: MAX_SAVED_REVIEWS_PER_SCOPE };
  }
  function saveReview({ scope, record }) {
    scopeSegments(scope);
    if (!obj(record) || !iso(record.generated_at)) throw fail('SAVED_REVIEW_CORRUPT');
    return locked(scope, ctx => {
      const { active } = entries(scope, ctx);
      const existing = active.find(r => r.source.review_id === record.source?.review_id &&
        r.source.turn_index === record.source?.turn_index && r.source.snapshot_id === record.source?.snapshot_id &&
        r.generated_at === record.generated_at && record.source?.review_id);
      if (existing) return result(existing, true, active.length);
      if (active.length >= MAX_SAVED_REVIEWS_PER_SCOPE) {
        throw Object.assign(fail('SAVED_REVIEW_LIMIT_REACHED', 409),
          { earliest_expiry_at: active.map(r => r.expires_at).sort()[0] });
      }
      const generated = Date.parse(record.generated_at);
      const saveId = `${SAVED_REVIEW_PREFIX}${generated}-${crypto.randomUUID()}`;
      const savedAt = new Date(nowMs()).toISOString();
      const expiresAt = new Date(generated + RETENTION_MS).toISOString();
      const item = buildCanonicalRecord(record, scope, saveId, savedAt, expiresAt);
      validateReview(item, scope, saveId);
      writeAnchoredJsonFile({ ...args(scope), crypto, filename: `${saveId}.json`, value: item, noOverwrite: true, ctx });
      return result(item, false, active.length + 1);
    });
  }
  function listSavedReviews({ scope }) {
    const { active } = entries(scope);
    active.sort((a, b) => b.saved_at.localeCompare(a.saved_at) || b.save_id.localeCompare(a.save_id));
    return { scope: { id: scope.id, kind: scope.kind, name: scope.name || scope.id },
      max_saved: MAX_SAVED_REVIEWS_PER_SCOPE, count: active.length,
      earliest_expiry_at: active.length ? active.map(r => r.expires_at).sort()[0] : null,
      reviews: active.map(summary) };
  }
  function checked(scope, saveId) {
    scopeSegments(scope);
    if (typeof saveId !== 'string' || !SAVE_ID_PATTERN.test(saveId)) throw fail('SAVED_REVIEW_INVALID', 400);
    const record = read(scope, saveId);
    if (!record || expired(record)) throw fail('SAVED_REVIEW_NOT_FOUND', 404);
    return record;
  }
  function readSavedReview({ scope, saveId }) { return detailView(checked(scope, saveId)); }
  function readSavedReviewEvidence({ scope, saveId, evidenceId }) {
    const item = checked(scope, saveId).cited_evidence.find(e => e.id === evidenceId);
    if (!item) throw fail('EVIDENCE_NOT_FOUND', 404);
    return { id: item.id, label: item.label, value: item.value, section: item.section };
  }
  function pruneExpired({ scope }) { return locked(scope, ctx => ({ pruned: entries(scope, ctx).pruned })); }
  return { saveReview, listSavedReviews, readSavedReview, readSavedReviewEvidence, pruneExpired };
}

module.exports = { MAX_SAVED_REVIEWS_PER_SCOPE, createSavedReviewsStore };
