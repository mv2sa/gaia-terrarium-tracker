'use strict';

const path = require('path');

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
function gateStatusResult(result) {
  const flags = { authority: false, readOnly: true };
  if (!result || typeof result !== 'object' || result.status === 'refused') {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags, status: 'refused', run: null, lastPhase: 'unknown', terminal: false, ownerLiveness: 'unknown', cleanupUnknown: true };
  }
  const safe = {
    ok: true,
    ...flags,
    lastPhase: typeof result.lastPhase === 'string' ? result.lastPhase : 'unknown',
    terminal: Boolean(result.terminal),
    ownerLiveness: typeof result.ownerLiveness === 'string' ? result.ownerLiveness : 'none',
    cleanupUnknown: Boolean(result.cleanupUnknown)
  };
  if (result.run && typeof result.run === 'object') {
    safe.run = {
      runId: result.run.runId,
      phase: result.run.phase,
      status: result.run.status,
      startedAt: result.run.startedAt ?? null,
      endedAt: result.run.endedAt ?? null,
      terminal: Boolean(result.run.terminal)
    };
  } else {
    safe.run = null;
  }
  if (result.receipt && typeof result.receipt === 'object') {
    safe.receipt = {
      runId: result.receipt.runId,
      status: result.receipt.status,
      startedAt: result.receipt.startedAt,
      endedAt: result.receipt.endedAt
    };
  }
  return safe;
}

function deployReadinessResult(result) {
  const flags = { authority: false, readOnly: true };
  if (!result || typeof result !== 'object') {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', assessmentComplete: false, ready: false, ...flags };
  }
  const blockerCount = Array.isArray(result.blockers) ? result.blockers.length : 0;
  const unknownCount = Array.isArray(result.unknown) ? result.unknown.length : 0;
  return {
    ok: true,
    assessmentComplete: true,
    ready: false,
    ...flags,
    blockerCount,
    unknownCount,
    blockers: (result.blockers || []).map(b => {
      const code = typeof b.code === 'string' ? b.code : (typeof b.reason === 'string' ? b.reason : 'UNKNOWN_BLOCKER');
      return {
        component: b.component,
        code,
        reason: code,
        action: b.action
      };
    }),
    unknown: (result.unknown || []).map(u => {
      const code = typeof u.code === 'string' ? u.code : (typeof u.reason === 'string' ? u.reason : 'UNKNOWN_UNASSESSED');
      return {
        component: u.component,
        code,
        reason: code
      };
    }),
    components: result.components || {},
    limitations: Array.isArray(result.limitations) ? [...result.limitations] : []
  };
}

function isSafeRelativeRepoPath(p) {
  if (typeof p !== 'string' || !p || p.includes('\0') || path.isAbsolute(p)) return false;
  const normalized = path.normalize(p);
  if (normalized.startsWith('..') || path.isAbsolute(normalized)) return false;
  return true;
}

function sanitizePreimageAvailability(proofs, comparisonRequired) {
  const entries = [];
  let verified = 0;
  let unavailable = 0;

  if (Array.isArray(proofs)) {
    for (const proof of proofs) {
      if (!proof || typeof proof !== 'object') continue;
      const rawPath = proof.path || proof.relativeRepoPath;
      if (!isSafeRelativeRepoPath(rawPath)) continue;
      const relativeRepoPath = path.normalize(rawPath).replace(/\\/g, '/');
      const availability = (proof.priorPreimageProof === 'verified' || proof.availability === 'verified' || proof.priorPreimageAvailable === true)
        ? 'verified'
        : 'unavailable';
      if (availability === 'verified') {
        verified++;
      } else {
        unavailable++;
      }
      entries.push({
        relativeRepoPath,
        availability,
        canProposeBinding: false,
        needsReview: true
      });
    }
  }

  return {
    comparisonRequired: Boolean(comparisonRequired),
    counts: {
      verified,
      unavailable,
      total: entries.length
    },
    entries
  };
}

function changeImpactResult(result) {
  const flags = { authority: false, readOnly: true };
  if (!result || typeof result !== 'object') {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags };
  }
  const preimageAvailability = sanitizePreimageAvailability(
    result.preimageProofs,
    result.priorPreimageComparisonRequired
  );
  return {
    ok: true,
    ...flags,
    base: result.base,
    commit: result.commit,
    changedFilesCount: Array.isArray(result.changedFiles) ? result.changedFiles.length : 0,
    impactedCategories: Array.isArray(result.impactedCategories) ? [...result.impactedCategories] : [],
    requiresFullGate: true,
    waivesFullGate: false,
    needsReview: Boolean(result.needsReview),
    priorPreimageComparisonRequired: Boolean(result.priorPreimageComparisonRequired),
    preimageAvailability,
    aggregateRequiredChecks: Array.isArray(result.aggregateRequiredChecks) ? [...result.aggregateRequiredChecks] : [],
    affectedCareSelections: result.affectedCareSelections || {},
    bindingRefreshRequired: Boolean(result.bindingRefreshRequired),
    hasUnassessedImpact: Boolean(result.hasUnassessedImpact)
  };
}

function artifactScaffoldResult(result) {
  const flags = { authority: false, readOnly: false };
  if (!result || typeof result !== 'object') {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags };
  }
  const files = Array.isArray(result.files) ? result.files : [];
  const preserved = Array.isArray(result.preserved) ? result.preserved : [];
  const path = require('path');
  return {
    ok: true,
    status: 'completed',
    ...flags,
    counts: {
      written: files.length,
      preserved: preserved.length,
      total: files.length + preserved.length
    },
    artifacts: files.map(p => path.basename(p)),
    preserved: preserved.map(p => path.basename(p))
  };
}

function safeResult(result, action) {
  if (action === 'preflight') return preflightResult(result);
  if (action === 'gate status') return gateStatusResult(result);
  if (action === 'deploy readiness') return deployReadinessResult(result);
  if (action === 'change impact') return changeImpactResult(result);
  if (action === 'artifact scaffold') return artifactScaffoldResult(result);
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
    ? ['reused', 'candidateTree', 'fingerprint', 'runId'] : action === 'setup' ? ['provisioned', 'hooksReady', 'doctorReady', 'nextAction']
      : action === 'release plan' ? ['version', 'revision', 'indexDigest', 'platform', 'manifestDigest', 'imageRef', 'verified']
      : action.startsWith('source ') ? ['pin', 'acceptance', 'protection', 'pushed', 'number', 'created', 'merged', 'mergedCommit', 'mergedTree',
        'baseMoved', 'enforcement', 'reviewPolicy', 'reviewEvidence', 'remotePolicyState', 'releaseHandoffBlocked']
        : ['planHash', 'plan', 'approvalId', 'scope', 'attestationOnly', 'phase', 'verified', 'config', 'child', 'index',
          'platform', 'ref', 'version', 'revision', 'format',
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
  if (action === 'source push') for (const key of ['upToDate', 'mutated']) {
    if (typeof result[key] === 'boolean') safe[key] = result[key];
  }
  if (action === 'release plan') { safe.publicationAuthorization = false; safe.deploymentAuthorization = false; }
  return { ...safe, ...sourceLifecycle(result, action) };
}
module.exports = { safeResult, coordinatorDiagnostics };
