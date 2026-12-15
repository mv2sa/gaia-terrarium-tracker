'use strict';

const nodeCrypto = require('crypto');
const { redactText } = require('./redaction');
const { isHostedModelId } = require('./hosted-provider-policy');
const { extractScalarInventory } = require('./scalar-inventory');
const { computeDiagnosticSnapshotHash, sanitizeLabel } = require('./troubleshooter-facts');

const TROUBLESHOOTER_PROJECTION_VERSION = 'troubleshooter-projection-v1';
const TROUBLESHOOTER_PROMPT_LIMIT_BYTES = 32768;
const TROUBLESHOOTER_OMISSION_FOOTER = 'Additional diagnostic facts omitted due to projection byte budget.';
const TROUBLESHOOTER_OMISSION_FOOTER_BYTES = 96;
const EXCLUDED_CATEGORIES = Object.freeze([
  'raw_logs',
  'stack_traces',
  'filesystem_paths',
  'urls_and_hostnames',
  'credentials',
  'photos',
  'keeper_notes',
  'care_sheets'
]);

function canonical(value) {
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function isAllowedModelId(raw, provider) {
  if (!raw || raw.includes('..') || redactText(raw) !== raw) return false;
  return isHostedModelId(provider, raw) || isHostedModelId('openrouter', raw) ||
    /^models\/gemini-[a-z0-9][a-z0-9._-]{0,119}$/i.test(raw) || /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw);
}

function sanitizeModelMeta(model, provider) {
  const rawId = model.id.normalize('NFKC').trim();
  const id = isAllowedModelId(rawId, provider) ? rawId : sanitizeLabel(rawId);
  const rawName = (model.name || '').normalize('NFKC').trim();
  const name = !rawName ? id : (isAllowedModelId(rawName, provider) ? rawName : sanitizeLabel(rawName));
  return { id, name };
}

function normalizeFactForScalarInventory(value) {
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      if (/_hours$/.test(key)) out[key] = { value: entry, unit: 'h' };
      else if (/_minutes$/.test(key)) out[key] = { value: entry, unit: 'min' };
      else if (/_pct$/.test(key)) out[key] = { value: entry, unit: '%' };
      else out[key] = { count: entry };
    } else {
      out[key] = entry;
    }
  }
  return out;
}

function buildCandidates(snapshot) {
  const candidates = [{
    id: 'D-00',
    section: 'diagnostic_summary',
    subsystem: 'all',
    label: 'Diagnostic inspection summary',
    scope_id: snapshot.requested.terrarium_id,
    scope_name: 'Installation',
    source_view: { fact_id: 'D-00', subsystem: 'all', terrarium_id: null, scope_name: 'Installation', target: 'reports', label: 'Diagnostic inspection summary' },
    value: {
      type: 'troubleshooter_summary',
      caller_role: snapshot.caller_role,
      restored_mode: Boolean(snapshot.restored_mode),
      requested_subsystem: snapshot.requested.subsystem,
      timezone: snapshot.timezone,
      matched_runbook_count: snapshot.matched_runbooks.length,
      symptom_count: snapshot.symptoms.length,
      unmatched_count: snapshot.unmatched_count,
      subsystems: snapshot.subsystems.map(item => ({ subsystem: item.subsystem, status: item.status, fault_count: item.fault_count }))
    }
  }];

  for (const fact of snapshot.facts) {
    candidates.push({
      id: fact.id,
      section: 'facts',
      subsystem: fact.subsystem,
      label: fact.label,
      scope_id: fact.terrarium_id,
      scope_name: fact.scope_name,
      source_view: fact.source_view,
      value: {
        type: 'diagnostic_fact',
        subsystem: fact.subsystem,
        category: fact.category,
        terrarium_id: fact.terrarium_id,
        scope_name: fact.scope_name,
        label: fact.label,
        ...normalizeFactForScalarInventory(fact.value)
      }
    });
  }
  return candidates;
}

function projectLines(candidates, snapshot) {
  const evidenceMap = new Map(), lines = [], omitted = new Map();
  let bytes = 0;

  // Always reserve budget for symptoms + matched runbook step catalog first so grounding is complete.
  const catalogBlock = [
    `SYMPTOMS ${JSON.stringify(snapshot.symptoms.map(item => ({
      symptom_code: item.symptom_code,
      subsystem: item.subsystem,
      severity: item.severity,
      terrarium_id: item.terrarium_id,
      enclosure_name: item.enclosure_name,
      fact_ids: item.fact_ids,
      runbook_id: item.runbook_id,
      source: item.source
    })))}`,
    `MATCHED_RUNBOOKS ${JSON.stringify(snapshot.matched_runbooks.map(rb => ({
      runbook_id: rb.runbook_id,
      subsystem: rb.subsystem,
      symptom_codes: rb.symptom_codes,
      required_role: rb.required_role,
      title: rb.title,
      steps: rb.steps.map(step => ({
        step_id: step.step_id,
        title: step.title,
        actor: step.actor,
        default_order: step.default_order
      }))
    })))}`
  ];
  const catalogBytes = Buffer.byteLength(catalogBlock.join('\n'), 'utf8');
  const maxFactBytes = TROUBLESHOOTER_PROMPT_LIMIT_BYTES - TROUBLESHOOTER_OMISSION_FOOTER_BYTES - catalogBytes - 1;

  for (const candidate of candidates) {
    const { inventory, identities, annotatedValue } = extractScalarInventory(candidate.id, candidate.value);
    const line = `${candidate.id} ${JSON.stringify(annotatedValue)}`;
    const nextBytes = bytes + (lines.length ? 1 : 0) + Buffer.byteLength(line, 'utf8');
    if (nextBytes > maxFactBytes) {
      if (candidate.id === 'D-00') {
        throw Object.assign(new Error('Diagnostic projection exceeded maximum byte budget.'), { code: 'PROJECTION_TOO_LARGE', status: 413 });
      }
      omitted.set(candidate.section, (omitted.get(candidate.section) || 0) + 1);
      continue;
    }
    evidenceMap.set(candidate.id, {
      id: candidate.id,
      label: candidate.label,
      section: candidate.section,
      subsystem: candidate.subsystem,
      value: candidate.value,
      inventory,
      identities,
      scope_id: candidate.scope_id,
      source_view: candidate.source_view
    });
    lines.push(line);
    bytes = nextBytes;
  }

  lines.push(...catalogBlock);
  const omissions = [...omitted].map(([section, count]) => ({ section, count, reason: 'projection_byte_budget' }));
  if (omissions.length) lines.push(TROUBLESHOOTER_OMISSION_FOOTER);
  return { evidenceMap, projectionText: lines.join('\n'), omissions };
}

function buildTroubleshooterProjection({
  snapshot,
  model,
  provider,
  crypto = nodeCrypto
}) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || snapshot.scope === 'demo' ||
      !Array.isArray(snapshot.facts) || !Array.isArray(snapshot.symptoms) || !Array.isArray(snapshot.matched_runbooks)) {
    throw Object.assign(new Error('Invalid diagnostic snapshot.'), { code: 'PROJECTION_INVALID_STATE', status: 409 });
  }
  if (!snapshot.ai_eligible || snapshot.unmatched_count > 0 || snapshot.matched_runbooks.length === 0) {
    throw Object.assign(new Error('No curated runbook matched all detected symptoms.'), { code: 'NO_MATCHING_RUNBOOK', status: 409 });
  }

  const candidates = buildCandidates(snapshot);
  const { evidenceMap, projectionText, omissions } = projectLines(candidates, snapshot);
  const diagnosticSnapshotHash = computeDiagnosticSnapshotHash(snapshot, crypto);

  const allowedRunbookIds = new Set(snapshot.matched_runbooks.map(rb => rb.runbook_id));
  const allowedStepIds = new Set(snapshot.matched_runbooks.flatMap(rb => rb.steps.map(step => step.step_id)));
  const allowedSymptomCodes = new Set(snapshot.symptoms.filter(item => item.matched).map(item => item.symptom_code));
  const knownDisplayNames = new Set([
    ...allowedRunbookIds,
    ...allowedStepIds,
    ...allowedSymptomCodes,
    ...snapshot.symptoms.map(item => item.enclosure_name).filter(Boolean),
    ...snapshot.symptoms.map(item => item.terrarium_id).filter(Boolean)
  ]);
  for (const entry of evidenceMap.values()) {
    for (const token of [entry.scope_id, entry.source_view.scope_name, ...entry.identities]) {
      if (typeof token === 'string' && token.trim()) knownDisplayNames.add(token);
    }
  }

  const preparedProjectionHash = crypto.createHash('sha256').update(JSON.stringify(canonical({
    diagnostic_snapshot_hash: diagnosticSnapshotHash,
    projection_version: TROUBLESHOOTER_PROJECTION_VERSION,
    runbook_catalog_version: snapshot.runbook_catalog_version,
    projection_text: projectionText
  }))).digest('hex');

  const safeModel = sanitizeModelMeta(model, provider);
  const manifest = {
    projection_version: TROUBLESHOOTER_PROJECTION_VERSION,
    runbook_catalog_version: snapshot.runbook_catalog_version,
    diagnostic_snapshot_hash: diagnosticSnapshotHash,
    prepared_projection_hash: preparedProjectionHash,
    generated_at: snapshot.generated_at,
    timezone: snapshot.timezone,
    caller_role: snapshot.caller_role,
    requested_subsystem: snapshot.requested.subsystem,
    provider,
    model: safeModel,
    counts: {
      facts_included: evidenceMap.size,
      symptoms_detected: snapshot.symptoms.length,
      matched_runbooks: snapshot.matched_runbooks.length,
      curated_steps: allowedStepIds.size,
      unmatched_symptoms: snapshot.unmatched_count
    },
    projection_bytes: Buffer.byteLength(projectionText, 'utf8'),
    projection_limit_bytes: TROUBLESHOOTER_PROMPT_LIMIT_BYTES,
    compacted: omissions.length > 0,
    omissions,
    excluded_categories: [...EXCLUDED_CATEGORIES]
  };

  return {
    projectionVersion: TROUBLESHOOTER_PROJECTION_VERSION,
    diagnosticSnapshotHash,
    preparedProjectionHash,
    projectionText,
    evidenceMap,
    allowedRunbookIds,
    allowedStepIds,
    allowedSymptomCodes,
    knownDisplayNames,
    manifest
  };
}

module.exports = {
  TROUBLESHOOTER_PROJECTION_VERSION,
  TROUBLESHOOTER_PROMPT_LIMIT_BYTES,
  EXCLUDED_CATEGORIES,
  buildTroubleshooterProjection
};
