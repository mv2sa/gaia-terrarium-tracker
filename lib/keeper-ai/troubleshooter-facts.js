'use strict';

const nodeCrypto = require('crypto');
const { redactText } = require('./redaction');
const {
  RUNBOOK_CATALOG_VERSION,
  SUBSYSTEM_IDS,
  SYMPTOM_CODES,
  TRIGGER_CODE_ALLOWLIST,
  findRunbookForSymptom,
  matchRunbooksForSymptoms
} = require('./troubleshooter-runbooks');

const TROUBLESHOOTER_CONTRACT_VERSION = 'troubleshooter-v1';
const REQUESTED_SUBSYSTEMS = new Set(['all', ...SUBSYSTEM_IDS]);
const DISCLOSURES = Object.freeze({
  instrumentation_only: 'System diagnostics describe sensor, camera, report, timelapse, and backup instrumentation only, not animal health or welfare status.',
  safety_boundary: 'Gaia Terrarium Tracker provides environmental monitoring support, not veterinary advice. Consult a qualified veterinarian for animal health or behavior concerns.'
});

const fail = (code, status) => Object.assign(new Error(code), { code, status });

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function sanitizeLabel(value) {
  if (typeof value !== 'string') return null;
  const cleaned = redactText(value.normalize('NFKC'))
    .replace(/(?:^|[\s"'`=:(])((?:[A-Za-z0-9._-]+[/\\]){2,}[A-Za-z0-9._-]+|[A-Za-z0-9._-]+[/\\][A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}|[A-Za-z0-9._-]+\\[A-Za-z0-9._-]+)/g,
      (match, part) => match.replace(part, '[redacted-path]'))
    .replace(/@(\d+)/g, ' at $1')
    .replace(/\{\{/g, '(')
    .replace(/\}\}/g, ')')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.slice(0, 160) || null;
}

function normalizeTroubleshooterRequest(raw) {
  const data = raw === undefined || raw === null ? {} : raw;
  if (typeof data !== 'object' || Array.isArray(data)) throw fail('INVALID_BODY', 400);
  const allowed = new Set(['subsystem', 'terrarium_id', 'trigger_code']);
  if (Object.keys(data).some(key => !allowed.has(key))) throw fail('INVALID_BODY', 400);

  const subsystem = data.subsystem === undefined || data.subsystem === null || data.subsystem === ''
    ? 'all'
    : data.subsystem;
  if (typeof subsystem !== 'string' || !REQUESTED_SUBSYSTEMS.has(subsystem)) {
    throw fail('INVALID_BODY', 400);
  }

  let terrarium_id = null;
  if (data.terrarium_id !== undefined && data.terrarium_id !== null && data.terrarium_id !== '') {
    if (typeof data.terrarium_id !== 'string' || !data.terrarium_id.trim() || data.terrarium_id.length > 128) {
      throw fail('TROUBLESHOOTER_SCOPE_INVALID', 400);
    }
    terrarium_id = data.terrarium_id.trim();
  }

  let trigger_code = null;
  if (data.trigger_code !== undefined && data.trigger_code !== null && data.trigger_code !== '') {
    if (typeof data.trigger_code !== 'string' || data.trigger_code.length > 80 ||
        !/^[A-Z0-9_]+$/.test(data.trigger_code.trim())) {
      throw fail('INVALID_BODY', 400);
    }
    trigger_code = data.trigger_code.trim();
  }

  return { subsystem, terrarium_id, trigger_code };
}

function sanitizeFactValue(value, depth = 0) {
  if (depth > 4 || value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
  if (typeof value === 'string') return sanitizeLabel(value);
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizeFactValue(item, depth + 1));
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!/^[a-z0-9_]{1,64}$/i.test(key)) continue;
    if (/(?:path|dir|file|url|uri|host|ip|password|secret|token|key|stack|trace|raw|log|note)/i.test(key)) continue;
    out[key] = sanitizeFactValue(entry, depth + 1);
  }
  return out;
}

function computeDiagnosticSnapshotHash(snapshot, crypto = nodeCrypto) {
  const { diagnostic_snapshot_hash: _ignored, ...body } = snapshot;
  return crypto.createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');
}

function normalizeSubsystemSummary(id, raw) {
  const VALID_STATUSES = new Set(['ok', 'fault_detected', 'unavailable', 'timed_out', 'historical_restored', 'owner_only', 'not_configured']);
  const status = VALID_STATUSES.has(raw?.status) ? raw.status : 'unavailable';
  return {
    subsystem: id,
    status,
    checked_count: Number.isSafeInteger(raw?.checked_count) && raw.checked_count >= 0 ? raw.checked_count : 0,
    fault_count: 0,
    note: sanitizeLabel(raw?.note)
  };
}

// Only IDs selected by the strict registry reader may be used for local
// navigation. The provider projection continues to use the redacted labels.
function navigation(id, navigationIds) {
  return id && navigationIds?.has(id) ? { navigation_id: id } : {};
}

function normalizeRawSymptom(raw, factIdLookup, navigationIds) {
  const subsystem = raw.subsystem;
  const code = Object.hasOwn(SYMPTOM_CODES, raw.symptom_code) ? raw.symptom_code : SYMPTOM_CODES.SYM_UNMATCHED;
  const runbook = code === SYMPTOM_CODES.SYM_UNMATCHED ? null : findRunbookForSymptom(code);
  const factIds = (raw.fact_ids || [])
    .map(key => factIdLookup.get(key) || key)
    .filter(id => typeof id === 'string' && /^D-\d+$/.test(id));
  const severity = ['error', 'warning', 'info'].includes(raw.severity) ? raw.severity : 'warning';
  return {
    symptom_code: code,
    subsystem,
    severity,
    title: runbook ? runbook.title : 'Unmatched diagnostic symptom',
    summary: runbook ? runbook.summary : 'An unrecognized symptom was reported with no matching Gaia runbook.',
    terrarium_id: sanitizeLabel(raw.terrarium_id),
    ...navigation(raw.terrarium_id, navigationIds),
    enclosure_name: sanitizeLabel(raw.enclosure_name),
    fact_ids: [...new Set(factIds)],
    runbook_id: runbook ? runbook.runbook_id : null,
    matched: Boolean(runbook),
    source: raw.source === 'client_reported' ? 'client_reported' : 'server'
  };
}

function collectFactsAndSummaries(targetSubsystems, rawSubsystems) {
  const subsystems = [], facts = [], factIdLookup = new Map();
  for (const id of targetSubsystems) {
    const raw = rawSubsystems[id];
    const summary = normalizeSubsystemSummary(id, raw);
    subsystems.push(summary);
    if (summary.status === 'owner_only') continue;
    for (const entry of raw?.facts || []) {
      const factId = `D-${String(facts.length + 1).padStart(2, '0')}`;
      if (entry.local_key) factIdLookup.set(entry.local_key, factId);
      const terrariumId = sanitizeLabel(entry.terrarium_id);
      const scopeName = sanitizeLabel(entry.scope_name) || terrariumId || 'Installation';
      const label = sanitizeLabel(entry.label) || 'Diagnostic fact';
      facts.push({
        id: factId, subsystem: id, category: sanitizeLabel(entry.category) || id,
        terrarium_id: terrariumId, scope_name: scopeName, label, value: sanitizeFactValue(entry.value),
        source_view: {
          fact_id: factId, subsystem: id, terrarium_id: terrariumId, scope_name: scopeName,
          target: sanitizeLabel(entry.in_app_target), label
        }
      });
    }
  }
  return { subsystems, facts, factIdLookup };
}

function collectServerSymptoms(targetSubsystems, rawSubsystems, factIdLookup, navigationIds) {
  const symptoms = [], seen = new Set();
  for (const id of targetSubsystems) {
    const raw = rawSubsystems[id];
    if (!raw || raw.status === 'owner_only') continue;
    for (const rawSymptom of raw.symptoms || []) {
      const normalized = normalizeRawSymptom({ ...rawSymptom, subsystem: id }, factIdLookup, navigationIds);
      const key = JSON.stringify([id, normalized.symptom_code, normalized.navigation_id ?? normalized.terrarium_id, normalized.source]);
      if (seen.has(key)) continue;
      seen.add(key);
      symptoms.push(normalized);
    }
  }
  return symptoms;
}

function appendTriggerSymptom({ requested, targetSubsystems, role, facts, symptoms, factIdLookup, navigationIds }) {
  if (!requested.trigger_code) return;
  const mapped = Object.hasOwn(TRIGGER_CODE_ALLOWLIST, requested.trigger_code)
    ? TRIGGER_CODE_ALLOWLIST[requested.trigger_code] : null;
  const triggerSubsystem = mapped ? mapped.subsystem : (requested.subsystem === 'all' ? 'reports' : requested.subsystem);
  if ((triggerSubsystem === 'backup_diagnostics' && role !== 'owner') || !targetSubsystems.includes(triggerSubsystem)) return;
  const symptomCode = mapped ? mapped.symptom_code : SYMPTOM_CODES.SYM_UNMATCHED;
  if (symptoms.some(item => item.symptom_code === symptomCode)) return;
  const triggerFactId = `D-${String(facts.length + 1).padStart(2, '0')}`;
  const terrariumId = sanitizeLabel(requested.terrarium_id);
  const scopeName = terrariumId || 'Installation';
  facts.push({
    id: triggerFactId, subsystem: triggerSubsystem, category: 'client_reported_trigger',
    terrarium_id: terrariumId, scope_name: scopeName, label: 'Client-reported error code',
    value: { reported_code: requested.trigger_code, server_confirmed: false },
    source_view: { fact_id: triggerFactId, subsystem: triggerSubsystem, terrarium_id: terrariumId, scope_name: scopeName, target: null, label: 'Client-reported error code' }
  });
  symptoms.push(normalizeRawSymptom({
    subsystem: triggerSubsystem, symptom_code: symptomCode,
    severity: symptomCode === SYMPTOM_CODES.SYM_UNMATCHED ? 'info' : 'warning',
    terrarium_id: requested.terrarium_id, enclosure_name: requested.terrarium_id,
    fact_ids: [triggerFactId], source: 'client_reported'
  }, factIdLookup, navigationIds));
}

function buildDiagnosticSnapshot({
  rawSubsystems,
  navigationIds,
  role,
  requested,
  restoredMode = false,
  timezone = 'Etc/UTC',
  nowMs = Date.now(),
  scope = 'real',
  crypto = nodeCrypto
}) {
  const targetSubsystems = requested.subsystem === 'all' ? [...SUBSYSTEM_IDS] : [requested.subsystem];
  const { subsystems, facts, factIdLookup } = collectFactsAndSummaries(targetSubsystems, rawSubsystems);
  const symptoms = collectServerSymptoms(targetSubsystems, rawSubsystems, factIdLookup, navigationIds);
  appendTriggerSymptom({ requested, targetSubsystems, role, facts, symptoms, factIdLookup, navigationIds });

  for (const summary of subsystems) {
    const count = symptoms.filter(item => item.subsystem === summary.subsystem).length;
    summary.fault_count = count;
    if (count > 0 && summary.status === 'ok') summary.status = 'fault_detected';
  }

  const matchedRunbooks = matchRunbooksForSymptoms(symptoms.filter(item => item.matched).map(item => item.symptom_code));
  const unmatchedCount = symptoms.filter(item => !item.matched).length;

  const snapshot = {
    contract_version: TROUBLESHOOTER_CONTRACT_VERSION,
    runbook_catalog_version: RUNBOOK_CATALOG_VERSION,
    scope,
    caller_role: role === 'owner' ? 'owner' : 'keeper',
    generated_at: new Date(nowMs).toISOString(),
    timezone: sanitizeLabel(timezone) || 'Etc/UTC',
    restored_mode: Boolean(restoredMode),
    requested: {
      subsystem: requested.subsystem,
      terrarium_id: sanitizeLabel(requested.terrarium_id),
      ...navigation(requested.terrarium_id, navigationIds),
      trigger_code: requested.trigger_code || null
    },
    subsystems,
    facts,
    symptoms,
    matched_runbooks: matchedRunbooks,
    unmatched_count: unmatchedCount,
    ai_eligible: matchedRunbooks.length > 0 && unmatchedCount === 0,
    disclosures: DISCLOSURES
  };

  snapshot.diagnostic_snapshot_hash = computeDiagnosticSnapshotHash(snapshot, crypto);
  return snapshot;
}

module.exports = {
  TROUBLESHOOTER_CONTRACT_VERSION,
  DISCLOSURES,
  sanitizeLabel,
  normalizeTroubleshooterRequest,
  computeDiagnosticSnapshotHash,
  buildDiagnosticSnapshot
};
