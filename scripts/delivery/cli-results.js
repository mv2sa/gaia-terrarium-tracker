'use strict';

const SOURCE_CATEGORIES = new Set(['argument', 'local-state', 'remote', 'receipt', 'head', 'base', 'tree', 'review',
  'checks-unknown', 'checks-pending', 'checks-failed', 'protection', 'push', 'pr', 'merge', 'concurrent']);
const DEPLOY_CODES = new Set(['DEPLOY_UNSAFE', 'DEPLOY_FAILED', 'DEPLOY_PROCESS', 'DEPLOY_DAEMON', 'DEPLOY_PATH',
  'DEPLOY_DURABILITY', 'DEPLOY_LOCKED', 'DEPLOY_STATE_LOCATION', 'DEPLOY_PLAN', 'DEPLOY_DRIFT', 'DEPLOY_IMAGE',
  'DEPLOY_APPROVAL', 'DEPLOY_EXISTING_STATE', 'DEPLOY_ENVELOPE', 'DEPLOY_NO_CHANGE', 'DEPLOY_COMPATIBILITY',
  'DEPLOY_RECOVERY_STATE', 'DEPLOY_ENV', 'DEPLOY_HEALTH_POLICY', 'DEPLOY_INPUT', 'DEPLOY_PROFILE',
  'DEPLOY_RUNTIME_IDENTITY', 'DEPLOY_RUNTIME_ENVELOPE', 'DEPLOY_API_IDENTITY', 'DEPLOY_HEALTH', 'DEPLOY_TOOLING',
  'DEPLOY_REVIEW', 'DEPLOY_RECOVERY_RUNTIME', 'DEPLOY_RECOVERY_DRIFT']);
const COMPONENTS = new Set(['source-tree', 'source-bytes', 'gate-policy', 'dependencies', 'toolchain',
  'environment-policy', 'comparison-base', 'missing-identity', 'aggregate-identity']);
const RELEASE_CATEGORIES = new Set(['argument', 'ledger', 'source', 'registry', 'metadata', 'changed']);
const PREFLIGHT_ERRORS = new Set(['PREFLIGHT_CANCELLED', 'PREFLIGHT_FAILED', 'PREFLIGHT_SNAPSHOT_DRIFT',
  'PREFLIGHT_ORIGIN_DRIFT', 'PREFLIGHT_CLEANUP_FAILED']);
const PREFLIGHT_PHASES = new Set(['capture', 'snapshot', 'verify-before', 'execute', 'verify-after', 'recapture', 'cleanup']);

function preflightResult(result) {
  const diagnostic = { fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true };
  const flagsValid = Object.entries(diagnostic).every(([key, value]) => result?.[key] === value);
  const timings = [];
  const seen = new Set();
  let timingsValid = Array.isArray(result?.timings) && result.timings.length <= PREFLIGHT_PHASES.size;
  if (timingsValid) for (const entry of result.timings) {
    const durationKey = entry && Object.hasOwn(entry, 'elapsedMs') ? 'elapsedMs' : 'durationMs';
    if (!entry || Object.keys(entry).length !== 2 || !Object.hasOwn(entry, 'phase') ||
        !Object.hasOwn(entry, durationKey) || !PREFLIGHT_PHASES.has(entry.phase) || seen.has(entry.phase) ||
        !Number.isFinite(entry[durationKey]) || entry[durationKey] < 0 || entry[durationKey] > 86400000) {
      timingsValid = false; break;
    }
    seen.add(entry.phase); timings.push({ phase: entry.phase, elapsedMs: entry[durationKey] });
  }
  const ok = result?.success === true && flagsValid && timingsValid && !Object.hasOwn(result, 'error');
  return { ok, ...(!ok ? { code: PREFLIGHT_ERRORS.has(result?.error) ? result.error : 'DELIVERY_OPERATION_REFUSED' } : {}),
    ...diagnostic, ...(timingsValid ? { timings } : {}) };
}

function sourceLifecycle(result, action) {
  if (!['source push', 'source pr', 'source merge'].includes(action)) return {};
  const safe = {};
  if (typeof result?.operationId === 'string' && result.operationId.length === 32 && /^[a-f0-9]{32}$/.test(result.operationId)) safe.operationId = result.operationId;
  if (result?.cleanupUncertain === true) safe.cleanupUncertain = true;
  if (['verified', 'rejected', 'unknown'].includes(result?.outcome)) safe.outcome = result.outcome;
  if (['released', 'retained', 'uncertain'].includes(result?.lockState)) safe.lockState = result.lockState;
  return safe;
}

const SOURCE_PHASES = new Set(['created', 'authorized', 'intent', 'response', 'verification', 'terminal']);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isOperationId = value => typeof value === 'string' && value.length === 32 && /^[a-f0-9]{32}$/.test(value);
const isOid = value => typeof value === 'string' && [40, 64].includes(value.length) && /^[a-f0-9]+$/.test(value);
const isKind = value => ['push', 'pr', 'merge'].includes(value);

function statusSummary(record) {
  if (!isRecord(record) || !isOperationId(record.operationId) || !isKind(record.kind) || record.authority !== false ||
      ![null, 'verified', 'rejected', 'unknown'].includes(record.outcome) ||
      !['alive', 'different-owner', 'unknown'].includes(record.ownerLiveness) ||
      !['not-recorded', 'started', 'released'].includes(record.cleanupState) || typeof record.cleanupUncertain !== 'boolean' ||
      !['current', 'historical-or-prepared', 'absent', 'uncertain'].includes(record.coordinationState) ||
      !Array.isArray(record.phases) || record.phases.length > SOURCE_PHASES.size) return null;
  const phases = [];
  for (const entry of record.phases) {
    if (!isRecord(entry) || !SOURCE_PHASES.has(entry.phase) || phases.includes(entry.phase)) return null;
    phases.push(entry.phase);
  }
  const fields = ['operationId', 'kind', 'outcome', 'ownerLiveness', 'cleanupState', 'cleanupUncertain', 'coordinationState'];
  return { ...Object.fromEntries(fields.map(key => [key, record[key]])), phases };
}

function reconcileSummary(result) {
  if (!isOperationId(result.operationId) || !isKind(result.kind) || !['unknown', 'verified'].includes(result.effect) ||
      !['inconclusive', 'desired-state-observed', 'conflicting', 'historical-verified'].includes(result.observation) ||
      !['unproven', 'exact-merge-identity'].includes(result.attribution)) return null;
  if (Object.hasOwn(result, 'number') && (!Number.isSafeInteger(result.number) || result.number < 1)) return null;
  for (const key of ['mergedCommit', 'mergedTree', 'parent']) if (Object.hasOwn(result, key) && !isOid(result[key])) return null;
  if (Object.hasOwn(result, 'currentBaseMatches') && typeof result.currentBaseMatches !== 'boolean') return null;
  const historical = result.observation === 'historical-verified';
  if (historical ? result.kind !== 'merge' || result.effect !== 'verified' || result.attribution !== 'exact-merge-identity' ||
      !Object.hasOwn(result, 'number') || !['mergedCommit', 'mergedTree', 'parent'].every(key => isOid(result[key]))
    : result.effect !== 'unknown' || result.attribution !== 'unproven') return null;
  const fields = ['operationId', 'kind', 'effect', 'observation', 'attribution', 'number', 'mergedCommit', 'mergedTree', 'parent', 'currentBaseMatches'];
  return Object.fromEntries(fields.filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]]));
}

function observationalResult(result, action) {
  const flags = { readOnly: true, authority: false, releaseHandoffBlocked: true };
  const refusal = { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags,
    ...(SOURCE_CATEGORIES.has(result?.error?.category) ? { error: { category: result.error.category } } : {}) };
  if (!isRecord(result) || result.ok !== true || result.readOnly !== true || result.authority !== false || result.releaseHandoffBlocked !== true) return refusal;
  if (action === 'source reconcile') {
    const summary = reconcileSummary(result);
    return summary ? { ok: true, ...flags, ...summary } : refusal;
  }
  if (!Array.isArray(result.operations) || result.operations.length > 256) return refusal;
  const operations = [];
  const ids = new Set();
  for (const record of result.operations) {
    const summary = statusSummary(record);
    if (!summary || ids.has(summary.operationId)) return refusal;
    ids.add(summary.operationId); operations.push(summary);
  }
  return { ok: true, ...flags, operations };
}

function coordinatorDiagnostics(result) {
  const safe = {};
  if (['passed', 'failed', 'unavailable'].includes(result?.coordinatorStatus)) safe.coordinatorStatus = result.coordinatorStatus;
  for (const key of ['drift', 'receiptDrift']) if (Array.isArray(result?.[key])) {
    safe[key] = [...new Set(result[key].filter(value => COMPONENTS.has(value)))];
  }
  return safe;
}
function safeResult(result, action) {
  if (action === 'preflight') return preflightResult(result);
  if (action === 'source status' || action === 'source reconcile') return observationalResult(result, action);
  if (!result || (action === 'doctor' ? result.success !== true : result.ok !== true)) {
    const safe = { ok: false, code: 'DELIVERY_OPERATION_REFUSED' };
    if (action.startsWith('source ') && SOURCE_CATEGORIES.has(result?.error?.category)) safe.error = { category: result.error.category };
    if (action.startsWith('deploy ') && DEPLOY_CODES.has(result?.code)) safe.code = result.code;
    if (action === 'release plan') {
      if (RELEASE_CATEGORIES.has(result?.error?.category)) safe.error = { category: result.error.category };
      safe.publicationAuthorization = false; safe.deploymentAuthorization = false;
    }
    if (action === 'validate') Object.assign(safe, coordinatorDiagnostics(result));
    return { ...safe, ...sourceLifecycle(result, action) };
  }
  const fields = action === 'doctor' ? ['version', 'readOnly', 'success', 'checks'] : action === 'validate'
    ? ['reused', 'candidateTree', 'fingerprint', 'runId'] : action === 'setup' ? []
      : action === 'release plan' ? ['version', 'revision', 'indexDigest', 'platform', 'manifestDigest', 'imageRef', 'verified']
      : action.startsWith('source ') ? ['pin', 'acceptance', 'protection', 'pushed', 'number', 'created', 'merged', 'mergedCommit', 'mergedTree',
        'baseMoved', 'enforcement', 'reviewPolicy', 'reviewEvidence', 'remotePolicyState', 'releaseHandoffBlocked']
        : ['planHash', 'plan', 'approvalId', 'scope', 'attestationOnly', 'phase', 'verified', 'config', 'child', 'index',
          'runtimeStarted', 'reviewSha256', 'reviewerSession', 'ownerSession', 'trust'];
  const safe = { ok: result.releaseHandoffBlocked !== true,
    ...Object.fromEntries(fields.filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]])) };
  if (safe.plan && typeof safe.plan === 'object') {
    safe.plan = { ...safe.plan };
    if (safe.plan.mounts && typeof safe.plan.mounts === 'object') {
      safe.plan.mounts = {
        count: Array.isArray(safe.plan.mounts.descriptors) ? safe.plan.mounts.descriptors.length : 0,
        snapshotHash: safe.plan.mounts.snapshotHash,
        roles: (safe.plan.mounts.descriptors || []).map(d => d.role)
      };
    }
  }
  if (action === 'validate') Object.assign(safe, coordinatorDiagnostics(result));
  if (action === 'release plan') { safe.publicationAuthorization = false; safe.deploymentAuthorization = false; }
  return { ...safe, ...sourceLifecycle(result, action) };
}
module.exports = { safeResult, coordinatorDiagnostics };
