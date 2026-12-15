'use strict';

const path = require('path');
const { projectAllocationStatus } = require('./source-allocation-guard');
const { failureDiagnosticProperty, projectFailureDiagnostic } = require('./failure-diagnostic');
const { resourceReadinessSummary, RESOURCE_REFUSAL_ACTIONS } = require('../local-ci/resource-readiness');
const { projectGateTimingsResult } = require('../local-ci/gate-timings');
const { projectFrontendAdvisory } = require('./frontend-journeys');
const { projectSourceCapacity } = require('./source-capacity-status-projection');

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
  'PREFLIGHT_ORIGIN_DRIFT', 'PREFLIGHT_CLEANUP_FAILED', 'DIAGNOSTIC_RESOURCE_PREREQUISITE_FAILED']);
const PREFLIGHT_PHASES = new Set(['capture', 'snapshot', 'verify-before', 'execute', 'verify-after', 'recapture', 'cleanup']);
const HOOK_CODES = new Set(['HOOK_MODE_UNSAFE', 'HOOK_MISSING', 'HOOK_DISABLED', 'HOOK_WIRING_INVALID', 'HOOK_ANCESTRY_UNSAFE']);
const RELEASE_PREVIEW_STATES = new Set(['unknown', 'available', 'reserved-matching', 'collision', 'exists', 'unassessed']);
const RELEASE_ACTIVITY = new Set(['unknown', 'active', 'unresolved', 'none-observed']);
const RELEASE_NEXT_ACTIONS = new Set(['verify-existing', 'refresh-source', 'inspect-blockers', 'reserve']);
const ADMIN_CLASSES = new Set(['release-reservation-v1', 'project-closeout-v1', 'project-closeout-v2', 'release-reservation-v2']);
const ADMIN_COMPONENTS = ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'];
const PROJECT_CLOSEOUT_V2_COMPONENTS = [
  'sourceDigest', 'policyDigest', 'checkerDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest'
];
const READY_ERRORS = new Set([
  ...HOOK_CODES,
  'PREREQUISITE_GH_CLI_UNAVAILABLE', 'PREREQUISITE_GH_CLI_UNTRUSTED', 'PREREQUISITE_GH_CLI_CHANGED',
  'READY_CANDIDATE_BINDING_INVALID', 'READY_CHANGED_PATH_INVALID', 'READY_TEST_SELECTION_LIMIT',
  'READY_DIAGNOSTIC_REPORT_SLOT_OCCUPIED', 'READY_BINDING_INVALID', 'READY_DIAGNOSTIC_REPORT_UNSAFE',
  'READY_DIAGNOSTIC_REPORT_CHANGED', 'READY_DIAGNOSTIC_REPORT_INVALID', 'READY_SNAPSHOT_DRIFT',
  'READY_COHORT_INVALID', 'READY_REQUIRED_TEST_MISSING', 'READY_CHANGED_PATH_LIMIT',
  'READY_CANCELLED', 'READY_FAILED', 'DIAGNOSTIC_EVIDENCE_LOCATION_UNKNOWN', 'DIAGNOSTIC_REPORT_INVALID',
  'DIAGNOSTIC_CHECKS_FAILED', 'DIAGNOSTIC_RESULTS_INCOMPLETE', 'DIAGNOSTIC_IMPACT_UNASSESSED',
  'DIAGNOSTIC_ORIGIN_DRIFT', 'DIAGNOSTIC_CLEANUP_UNKNOWN', 'DIAGNOSTIC_CANCELLED',
  'DIAGNOSTIC_CONSUMER_REGISTRATION_UNAVAILABLE', 'DIAGNOSTIC_CONSUMER_REGISTRATION_INVALID',
  'DIAGNOSTIC_CONSUMER_OWNERSHIP_UNCONFIRMED', 'DIAGNOSTIC_CONSUMER_CLEANUP_UNKNOWN',
  'DIAGNOSTIC_EXECUTION_FAILED', 'DIAGNOSTIC_FAILED', 'DIAGNOSTIC_RESOURCE_PREREQUISITE_FAILED'
]);
const READY_PROFILES = new Set(['mixed', 'ui', 'python', 'delivery', 'docs']);
const READY_CATEGORIES = new Set(['ui', 'python', 'delivery', 'docs']);
const READY_STAGES = new Set(['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual']);
const DIAGNOSTIC_STATUSES = new Set(['pass', 'fail', 'error', 'warn', 'skipped-by-fail-fast', 'not-started']);
const DIAGNOSTIC_SIGNALS = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGHUP', 'SIGILL', 'SIGINT', 'SIGKILL',
  'SIGPIPE', 'SIGQUIT', 'SIGSEGV', 'SIGTERM']);
const SAFE_RELATIVE = value => typeof value === 'string' && value.length <= 512 && !path.isAbsolute(value) &&
  !value.includes('\\') && /^[A-Za-z0-9_./-]+$/.test(value) && value.split('/').every(part => part && !['.', '..', '.git'].includes(part));
const isSemver = value => {
  try { return require('../../lib/services/release-ledger').isStrictSemver(value); } catch (_) { return false; }
};
const isRevision = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);

function preflightResult(result) {
  const diagnostic = { fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
    fullGateRequired: true, mode: 'preflight' };
  const flagsValid = Object.entries(diagnostic).every(([key, value]) => result?.[key] === value);
  const resourceReadiness = result?.resourceReadiness === undefined ? undefined : resourceReadinessSummary(result.resourceReadiness);
  const resourceValid = result?.resourceReadiness === undefined || resourceReadiness !== null;
  const resourceRefusal = result?.resourceRefusal === undefined ? undefined : safeResourceRefusal(result.resourceRefusal);
  const resourceRefusalValid = result?.resourceRefusal === undefined || resourceRefusal !== null;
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
  const expected = require('../local-ci/delivery-preflight-profile');
  const summary = result?.failureSummary === undefined ? undefined
    : projectFailureSummary(result.failureSummary, [expected.PROFILE_COMMAND.id], expected.PREFLIGHT_TEST_FILES,
      undefined, expected.SELECTED_NODE_INVENTORY_MODE);
  const evidenceValid = result?.evidenceId === undefined || /^[a-f0-9]{64}$/.test(result.evidenceId);
  const diagnosticReport = summary?.diagnostic;
  const diagnosticValid = result?.success !== true || Boolean(diagnosticReport && diagnosticReport.outcome === 'passed' &&
    diagnosticReport.source?.stable === true && diagnosticReport.caseInventory?.complete === true &&
    diagnosticReport.caseInventory.mode === expected.SELECTED_NODE_INVENTORY_MODE &&
    JSON.stringify(diagnosticReport.repro) === JSON.stringify(require('../local-ci/diagnostic-report').diagnosticReproduction(
      expected.PREFLIGHT_TEST_FILES, undefined, expected.SELECTED_NODE_INVENTORY_MODE)) &&
    diagnosticReport.execution?.coverageProvider === 'babel' && diagnosticReport.execution.maxWorkers === 4 &&
    diagnosticReport.execution.coverageEntries === diagnosticReport.execution.eligibleSources);
  const ok = result?.success === true && flagsValid && timingsValid && evidenceValid && resourceValid && resourceRefusalValid &&
    resourceRefusal === undefined && diagnosticValid &&
    (result?.failureSummary === undefined || summary !== null) && !Object.hasOwn(result, 'error') &&
    result.cleanupUnknown !== true && result.evidenceState !== 'unknown';
  return { ok, ...(!ok ? { code: PREFLIGHT_ERRORS.has(result?.error) || READY_ERRORS.has(result?.error) ? result.error : 'DELIVERY_OPERATION_REFUSED' } : {}),
     ...diagnostic, ...(timingsValid ? { timings } : {}), ...(summary ? { failureSummary: summary } : {}),
     ...(resourceReadiness ? { resourceReadiness } : {}),
     ...(resourceRefusal ? { resourceRefusal } : {}),
    ...(result?.cleanupUnknown === true ? { cleanupUnknown: true } : {}),
    ...(result?.evidenceState === 'unknown' ? { evidenceState: 'unknown' } : {}),
    ...(evidenceValid && result?.evidenceId ? { evidenceId: result.evidenceId } : {}) };
}

function sourceLifecycle(result, action) {
  if (!['source push', 'source pr', 'source merge'].includes(action)) return {};
  const safe = {};
  if (typeof result?.operationId === 'string' && result.operationId.length === 32 && /^[a-f0-9]{32}$/.test(result.operationId)) safe.operationId = result.operationId;
  if (result?.cleanupUncertain === true) safe.cleanupUncertain = true;
  if (['verified', 'rejected', 'unknown'].includes(result?.outcome)) safe.outcome = result.outcome;
  if (['released', 'retained', 'uncertain'].includes(result?.lockState)) safe.lockState = result.lockState;
  else if (action === 'source push' && ['predecessor-current', 'successor-current'].includes(result?.lockState)) safe.lockState = 'retained';
  if (action === 'source push' && result?.recovery) {
    const projected = recoveryLifecycle(result).recovery;
    if (projected) safe.recovery = projected;
  }
  if (action === 'source merge' && result && Object.hasOwn(result, 'anchorHandoff')) {
    const handoff = result.anchorHandoff;
    if (isRecord(handoff) && Object.keys(handoff).sort().join(',') === 'anchorId,authority,status' &&
        handoff.authority === false && handoff.status === 'registered' && /^[a-f0-9]{64}$/.test(handoff.anchorId || '')) {
      safe.anchorHandoff = { status: 'registered', anchorId: handoff.anchorId, authority: false };
    } else if (isRecord(handoff) && Object.keys(handoff).sort().join(',') === 'authority,category,status' &&
        handoff.authority === false && handoff.status === 'incomplete' &&
        ['immutable-object-unavailable', 'refused', 'cancelled', 'shared-base-diverged', 'accepted-context-contradictory'].includes(handoff.category)) {
      safe.anchorHandoff = { status: 'incomplete', category: handoff.category, authority: false };
    } else safe.anchorHandoff = { status: 'incomplete', category: 'refused', authority: false };
    if (safe.anchorHandoff.status === 'incomplete') safe.ok = false;
  }
  return safe;
}

const RECOVERY_STATES = new Set(['not-started', 'predecessor-current', 'approval-consumed', 'consumed-before-transfer',
  'consumption-uncertain', 'transfer-uncertain', 'transferred-before-intent', 'transferred-blocked',
  'rejection-uncertain', 'intent-uncertain', 'intent-persisted', 'prepared', 'verified-current',
  'verified-released', 'rejected-blocked', 'unknown-blocked', 'historical-noncurrent']);
const RECOVERY_LOCK_STATES = new Set(['unverified', 'predecessor-current', 'successor-current', 'released', 'not-current', 'uncertain']);
function recoveryLifecycle(result) {
  const safe = {};
  if (typeof result?.operationId === 'string' && /^[a-f0-9]{32}$/.test(result.operationId)) safe.operationId = result.operationId;
  if (['verified', 'rejected', 'unknown'].includes(result?.outcome)) safe.outcome = result.outcome;
  if (RECOVERY_LOCK_STATES.has(result?.lockState)) safe.lockState = result.lockState;
  if (typeof result?.cleanupUncertain === 'boolean') safe.cleanupUncertain = result.cleanupUncertain;
  const recovery = result?.recovery;
  if (recovery && typeof recovery === 'object' && !Array.isArray(recovery)) {
    const projected = {};
    if (['autonomous', 'approved'].includes(recovery.mode)) projected.mode = recovery.mode;
    for (const key of ['intentId', 'planId', 'predecessorId', 'successorId']) {
      if (typeof recovery[key] === 'string' && /^[a-f0-9]{32}$/.test(recovery[key]) && key !== 'planId' ||
          key === 'planId' && typeof recovery[key] === 'string' && /^[a-f0-9]{64}$/.test(recovery[key])) projected[key] = recovery[key];
    }
    if (recovery.approvalConsumed === null || typeof recovery.approvalConsumed === 'boolean') projected.approvalConsumed = recovery.approvalConsumed;
    if (RECOVERY_STATES.has(recovery.recoveryState)) projected.recoveryState = recovery.recoveryState;
    if (RECOVERY_LOCK_STATES.has(recovery.lockState)) projected.lockState = recovery.lockState;
    if (typeof recovery.cleanupUncertain === 'boolean') projected.cleanupUncertain = recovery.cleanupUncertain;
    if (Object.keys(projected).length) safe.recovery = projected;
  }
  return safe;
}
function sourceRecoveryResult(result, action) {
  const actionHint = require('./source-errors').closeoutRecoveryAction(result?.closeoutRecoveryReason);
  if (action === 'source recovery-plan') {
    const validExpiry = result?.expiresAt === null || (Number.isSafeInteger(result?.expiresAt) && result.expiresAt >= 0);
    if (result?.ok !== true || result.authority !== false || result.approvalRequired !== false || result.journalReadOnly !== true ||
        !/^[a-f0-9]{64}$/.test(result.planId || '') || !/^[a-f0-9]{32}$/.test(result.intentId || '') || !validExpiry) {
      return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', authority: false, approvalRequired: false, journalReadOnly: true,
        ...(actionHint || {}), ...(SOURCE_CATEGORIES.has(result?.error?.category) ? { error: { category: result.error.category } } : {}) };
    }
    return { ok: true, planId: result.planId, intentId: result.intentId, expiresAt: result.expiresAt,
      authority: false, approvalRequired: false, journalReadOnly: true };
  }
  const lifecycle = recoveryLifecycle(result);
  const recovery = lifecycle.recovery;
  const ok = result?.ok === true && result.releaseHandoffBlocked !== true && result.pushed === true &&
    result.mutated === true && result.outcome === 'verified' && result.lockState === 'released' &&
    result.cleanupUncertain === false && recovery?.approvalConsumed === true &&
    recovery.recoveryState === 'verified-released' && recovery.lockState === 'released' && recovery.cleanupUncertain === false;
  const safe = { ok, ...lifecycle };
  if (!ok) {
    safe.code = 'DELIVERY_OPERATION_REFUSED';
    if (actionHint) Object.assign(safe, recovery?.approvalConsumed !== false &&
      ['successor-current', 'uncertain', 'consumed-before-transfer'].includes(recovery?.lockState === 'predecessor-current'
        ? recovery?.recoveryState : recovery?.lockState)
      ? require('./source-errors').closeoutRecoveryAction('execution-retained') : actionHint);
    if (SOURCE_CATEGORIES.has(result?.error?.category)) safe.error = { category: result.error.category };
  }
  return safe;
}

const SOURCE_PHASES = new Set(['created', 'authorized', 'intent', 'response', 'verification', 'terminal']);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isOperationId = value => typeof value === 'string' && value.length === 32 && /^[a-f0-9]{32}$/.test(value);
const isOid = value => typeof value === 'string' && [40, 64].includes(value.length) && /^[a-f0-9]+$/.test(value);
const isKind = value => ['push', 'pr', 'merge'].includes(value);

function safeResourceRefusal(value) {
  if (!isRecord(value) || Object.keys(value).sort().join(',') !== 'action,category' ||
      !Object.hasOwn(RESOURCE_REFUSAL_ACTIONS, value.category) || RESOURCE_REFUSAL_ACTIONS[value.category] !== value.action) return null;
  return { category: value.category, action: value.action };
}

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
  if (action === 'source status' && isRecord(result?.resume)) {
    const r = result.resume;
    if (result.ok !== true || result.readOnly !== true || result.authority !== false ||
        result.releaseHandoffBlocked !== true || !['running', 'confirmed', 'unknown'].includes(r.state) ||
        !(r.requestId === null || isOperationId(r.requestId)) ||
        !(r.operationId === null || isOperationId(r.operationId)) ||
        !(r.hasIntent === null || typeof r.hasIntent === 'boolean') ||
        !(r.outcome === null || ['verified', 'rejected', 'unknown'].includes(r.outcome)) ||
        !['not-recorded', 'started', 'released', 'unknown'].includes(r.cleanupState) ||
        !['current', 'historical-or-prepared', 'absent', 'uncertain'].includes(r.coordinationState) ||
        (r.state === 'running' && (!r.requestId || r.outcome !== null)) ||
        (r.state === 'confirmed' && (!r.requestId || !r.operationId ||
          !(r.hasIntent === true && r.outcome === 'verified' ||
            r.hasIntent === false && r.outcome === 'rejected' && r.cleanupState === 'released')))) {
      return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags };
    }
    return { ok: true, ...flags, resume: { requestId: r.requestId, operationId: r.operationId,
      state: r.state, hasIntent: r.hasIntent, outcome: r.outcome, cleanupState: r.cleanupState,
      coordinationState: r.coordinationState } };
  }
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
  const allocationDescriptor = Object.getOwnPropertyDescriptor(result, 'allocationGuard');
  const allocationGuard = allocationDescriptor && Object.hasOwn(allocationDescriptor, 'value')
    ? projectAllocationStatus(allocationDescriptor.value) : null;
  if (allocationDescriptor && (!allocationDescriptor.enumerable || !allocationGuard)) return refusal;
  const capacityDescriptor = Object.getOwnPropertyDescriptor(result, 'capacity');
  const capacity = capacityDescriptor ? projectSourceCapacity(
    capacityDescriptor.enumerable && Object.hasOwn(capacityDescriptor, 'value') ? capacityDescriptor.value : undefined) : null;
  return { ok: true, ...flags, operations, ...(allocationGuard ? { allocationGuard } : {}), ...(capacity ? { capacity } : {}) };
}

function failedCoordinatorCommands(rows) {
  if (!Array.isArray(rows)) return [];
  const commands = require('../local-ci/command-manifest').ALL_STAGE_COMMANDS;
  const definitions = new Map(commands.map(command => [command.id, command]));
  const seen = new Set();
  const projected = [];
  for (const row of rows) {
    const command = definitions.get(row?.id);
    if (!command || seen.has(command.id) || !['fail', 'error'].includes(row.status) ||
        !(row.exitCode === null || Number.isSafeInteger(row.exitCode) && row.exitCode >= 0 && row.exitCode <= 255) ||
        !(row.signal === null || DIAGNOSTIC_SIGNALS.has(row.signal))) continue;
    seen.add(command.id);
    projected.push({ id: command.id, stage: command.stage, status: row.status, exitCode: row.exitCode, signal: row.signal });
    if (projected.length === commands.length) break;
  }
  return projected;
}

function failedCoordinatorFiles(files) {
  if (!Array.isArray(files)) return [];
  return [...new Set(files.filter(file => SAFE_RELATIVE(file) &&
    /^tests\/[A-Za-z0-9_./-]+\.(?:test|spec)\.[cm]?js$/.test(file)))].sort().slice(0, 100);
}

function coordinatorDiagnostics(result) {
  const safe = {};
  if (['passed', 'failed', 'unavailable'].includes(result?.coordinatorStatus)) safe.coordinatorStatus = result.coordinatorStatus;
  for (const key of ['drift', 'receiptDrift']) if (Array.isArray(result?.[key])) {
    safe[key] = [...new Set(result[key].filter(value => COMPONENTS.has(value)))];
  }
  const commands = failedCoordinatorCommands(Array.isArray(result?.failureSummary?.failed)
    ? result.failureSummary.failed : result?.failedCommands);
  const files = failedCoordinatorFiles(Array.isArray(result?.failedFiles)
    ? result.failedFiles : result?.failureSummary?.diagnostic?.failedFiles);
  if (commands.length) safe.failedCommands = commands;
  if (files.length) safe.failedFiles = files;
  return safe;
}

function gateStatusTimings(result) {
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(result, 'timings'); }
  catch (_) { return projectGateTimingsResult(null); }
  if (!descriptor) return undefined;
  return projectGateTimingsResult(Object.hasOwn(descriptor, 'value') ? descriptor.value : null);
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
  if (safe.run?.terminal === true && ['failed', 'aborted'].includes(safe.run.status) &&
      result.failureSummary?.runId === safe.run.runId && result.failureSummary.cleanupCertain === !safe.cleanupUnknown) {
    const commandIds = require('../local-ci/command-manifest').ALL_STAGE_COMMANDS.map(command => command.id);
    const summary = projectGateStatusFailureSummary(result.failureSummary, commandIds);
    if (summary) safe.failureSummary = summary;
  }
  const timings = gateStatusTimings(result);
  if (timings !== undefined) safe.timings = timings;
  let recurrence;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(result, 'recurrenceEvidence');
    if (descriptor) recurrence = require('../local-ci/gate-recurrence-view').projectGateRecurrence(
      Object.hasOwn(descriptor, 'value') ? descriptor.value : null);
  } catch (_) { recurrence = { status: 'unavailable' }; }
  if (recurrence !== undefined) safe.recurrence = recurrence;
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

function frontendAdvisoryResult(result) {
  if (!Object.hasOwn(result, 'frontendAdvisory')) return {};
  const descriptor = Object.getOwnPropertyDescriptor(result, 'frontendAdvisory');
  let projection;
  try {
    projection = descriptor && Object.hasOwn(descriptor, 'value')
      ? projectFrontendAdvisory(descriptor.value) : null;
  } catch (_) {
    projection = null;
  }
  if (projection?.valid === true) return { frontendAdvisory: projection.value };
  const error = projection?.error === 'frontend-advisory-budget'
    ? 'frontend-advisory-budget' : 'malformed-frontend-advisory';
  return { frontendAdvisory: { authority: false, selectionComplete: false, fullGateRequired: true, error } };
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
    hasUnassessedImpact: Boolean(result.hasUnassessedImpact),
    ...frontendAdvisoryResult(result)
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

function checkoutPrepareResult(result) {
  if (!result || result.ok !== true || !result.hooks || !result.dependencies) {
    const hookCode = HOOK_CODES.has(result?.hookCode) ? result.hookCode : null;
    const preparationState = ['partial-or-uncertain', 'unchanged'].includes(result?.preparationState)
      ? result.preparationState : undefined;
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: false, authority: false,
      ...(hookCode ? { error: { category: 'local-state', code: hookCode } } : {}),
      ...(preparationState ? { preparationState } : {}) };
  }
  const hookStatus = ['ready', 'blocked'].includes(result.hooks.status) ? result.hooks.status : 'unknown';
  const dependencyStatus = ['ready', 'missing'].includes(result.dependencies.status) ? result.dependencies.status : 'unknown';
  return { ok: hookStatus === 'ready', readOnly: false, authority: false,
    hooks: { status: hookStatus, verified: result.hooks.verified === true },
    dependencies: { status: dependencyStatus, localNodeModules: result.dependencies.localNodeModules === true } };
}

function releasePreviewResult(result) {
  const flags = { readOnly: true, authority: false, publicationAuthorization: false, deploymentAuthorization: false };
  const refuse = () => ({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', ...flags });
  if (!isRecord(result) || result.ok !== true || !isSemver(result.version) || !isRevision(result.revision) ||
      !isRecord(result.remoteSource) || !isRecord(result.localTracking) || !isRecord(result.versionAvailability) ||
      !RELEASE_ACTIVITY.has(result.observedActivity) || !RELEASE_NEXT_ACTIONS.has(result.nextAction)) return refuse();
  const remote = result.remoteSource;
  const local = result.localTracking;
  if (typeof remote.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(remote.repository) ||
      remote.branch !== 'master' || !(remote.head === 'unknown' || isRevision(remote.head)) ||
      ![true, false, 'unknown'].includes(remote.containsRevision) ||
      local.ref !== 'refs/remotes/origin/master' || !(local.head === 'unknown' || isRevision(local.head)) ||
      ![true, false, 'unknown'].includes(local.fresh)) return refuse();

  let liveTarget = null;
  if (result.liveTarget !== null) {
    const live = result.liveTarget;
    if (!isRecord(live) || typeof live.ok !== 'boolean') return refuse();
    if (live.ok) {
      if (!isSemver(live.version) || !isRevision(live.revision) || !Number.isSafeInteger(live.appDataFormatVersion) ||
          live.appDataFormatVersion < 1 || ![true, false, 'unknown'].includes(live.containsRevision)) return refuse();
      liveTarget = { ok: true, version: live.version, revision: live.revision,
        appDataFormatVersion: live.appDataFormatVersion, containsRevision: live.containsRevision };
    } else {
      const status = Number.isSafeInteger(live.status) && live.status >= 100 && live.status <= 599 ? live.status : 'unknown';
      liveTarget = { ok: false, status };
    }
  }

  const availability = result.versionAvailability;
  if (!RELEASE_PREVIEW_STATES.has(availability.ledger) || !isRecord(availability.gitTag) ||
      !RELEASE_PREVIEW_STATES.has(availability.gitTag.local) || availability.gitTag.remote !== 'unassessed' ||
      availability.gitTagLocal !== availability.gitTag.local || availability.gitTagRemote !== 'unassessed' ||
       availability.registry !== 'unassessed') return refuse();
  if (result.nextAction === 'reserve' && (availability.gitTag.remote === 'unassessed' ||
      availability.registry === 'unassessed' || result.comprehensiveActivityAuthority !== 'verified')) return refuse();
  return { ok: true, ...flags, version: result.version, revision: result.revision,
    remoteSource: { repository: remote.repository, branch: 'master', head: remote.head, containsRevision: remote.containsRevision },
    localTracking: { ref: 'refs/remotes/origin/master', head: local.head, fresh: local.fresh },
    liveTarget, versionAvailability: { ledger: availability.ledger,
      gitTag: { local: availability.gitTag.local, remote: 'unassessed' }, registry: 'unassessed' },
    observedActivity: result.observedActivity, comprehensiveActivityAuthority: 'unknown', nextAction: result.nextAction };
}

function readyProfile(result) {
  const profile = result?.profile;
  const expectedKeys = ['categories', 'fullGateRequired', 'impactAssessed', 'name', 'omittedStages', 'ready',
    'selectedChecksPassed', 'selectedCommandIds', 'selectedTestFiles', ...(profile?.cohort === undefined ? [] : ['cohort'])];
  if (!isRecord(profile) || Object.keys(profile).sort().join(',') !== expectedKeys.sort().join(',') ||
      !READY_PROFILES.has(profile.name) || typeof profile.impactAssessed !== 'boolean' ||
      profile.cohort !== undefined && !['native', 'browser'].includes(profile.cohort) ||
      profile.fullGateRequired !== true || profile.ready !== false || typeof profile.selectedChecksPassed !== 'boolean' ||
      !Array.isArray(profile.categories) || profile.categories.length > READY_CATEGORIES.size ||
      profile.categories.some(value => !READY_CATEGORIES.has(value)) || new Set(profile.categories).size !== profile.categories.length ||
       !Array.isArray(profile.selectedTestFiles) || profile.selectedTestFiles.length > require('../local-ci/delivery-test-selection').MAX_SELECTED_TEST_FILES ||
      profile.selectedTestFiles.some(value => !SAFE_RELATIVE(value) || !/^tests\/[A-Za-z0-9_./-]+\.test\.js$/.test(value)) ||
      new Set(profile.selectedTestFiles).size !== profile.selectedTestFiles.length ||
      !Array.isArray(profile.selectedCommandIds) || profile.selectedCommandIds.length < 1 || profile.selectedCommandIds.length > 100 ||
      profile.selectedCommandIds.some(value => typeof value !== 'string' || value.length > 128 || !/^[a-z0-9-]+$/.test(value)) ||
      new Set(profile.selectedCommandIds).size !== profile.selectedCommandIds.length ||
      !Array.isArray(profile.omittedStages) || profile.omittedStages.length > READY_STAGES.size ||
      profile.omittedStages.some(value => !READY_STAGES.has(value)) || new Set(profile.omittedStages).size !== profile.omittedStages.length) return null;
  const knownCommands = new Set(require('../local-ci/command-manifest').ALL_STAGE_COMMANDS.map(command => command.id));
  knownCommands.add('delivery-ready-node');
  knownCommands.add('delivery-ready-test-source-lint');
  if (profile.cohort === 'browser') knownCommands.add(require('../local-ci/browser-cohort').command.id);
  const lintIndex = profile.selectedCommandIds.indexOf('delivery-ready-test-source-lint');
  const nodeIndex = profile.selectedCommandIds.indexOf('delivery-ready-node');
  if (profile.selectedCommandIds.some(id => !knownCommands.has(id)) || lintIndex < 0 || nodeIndex < 0 || lintIndex > nodeIndex) return null;
  const { PREFLIGHT_TEST_FILES } = require('../local-ci/delivery-preflight-profile');
  if (profile.cohort === 'native') {
    const { DIAGNOSTIC_MODE_FILES } = require('../local-ci/native-qualification-profile');
    if (JSON.stringify(profile.selectedTestFiles) !== JSON.stringify(DIAGNOSTIC_MODE_FILES['diagnostic-native-cohort-v1'])) return null;
  } else if (profile.cohort === 'browser') {
    const { BROWSER_NODE_DIAGNOSTIC_MODE, DIAGNOSTIC_MODE_FILES } = require('../local-ci/native-qualification-profile');
    const BROWSER_NODE_FILES = DIAGNOSTIC_MODE_FILES[BROWSER_NODE_DIAGNOSTIC_MODE];
    if (JSON.stringify(profile.selectedTestFiles) !== JSON.stringify(BROWSER_NODE_FILES)) return null;
  } else if (PREFLIGHT_TEST_FILES.some(file => !profile.selectedTestFiles.includes(file))) return null;
  return { name: profile.name, impactAssessed: profile.impactAssessed, categories: [...profile.categories],
    ...(profile.cohort ? { cohort: profile.cohort } : {}),
    selectedTestFiles: [...profile.selectedTestFiles], selectedCommandIds: [...profile.selectedCommandIds],
    omittedStages: [...profile.omittedStages], fullGateRequired: true, ready: false,
    selectedChecksPassed: profile.selectedChecksPassed };
}

function projectFailureSummary(summary, expectedIds, readyFiles, nativeMode, inventoryMode) {
  if (!isRecord(summary) || Object.keys(summary).sort().join(',') !==
      'artifactIds,candidate,cleanupCertain,commands,failed,failedCount,notStarted,notStartedCount,outcome,runId,version' &&
      Object.keys(summary).sort().join(',') !==
      'artifactIds,candidate,cleanupCertain,commands,diagnostic,failed,failedCount,notStarted,notStartedCount,outcome,runId,version') return null;
  const outcomes = new Set(['passed', 'failed', 'not-started', 'infrastructure-unknown', 'retention-unknown']);
  if (summary.version !== 1 || typeof summary.runId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(summary.runId) ||
      !outcomes.has(summary.outcome) || !isRecord(summary.candidate) ||
      Object.keys(summary.candidate).sort().join(',') !== 'candidateTree,fingerprint' ||
      !/^[a-f0-9]{64}$/.test(summary.candidate.fingerprint || '') || !isRevision(summary.candidate.candidateTree) ||
      !Number.isSafeInteger(summary.failedCount) || summary.failedCount < 0 ||
      !Number.isSafeInteger(summary.notStartedCount) || summary.notStartedCount < 0 ||
      typeof summary.cleanupCertain !== 'boolean' || !Array.isArray(summary.commands) || summary.commands.length > 100 ||
      !Array.isArray(summary.failed) || !Array.isArray(summary.notStarted) || !Array.isArray(summary.artifactIds) ||
      summary.artifactIds.length > 16 || summary.artifactIds.some(id => typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id))) return null;

  const commandManifest = require('../local-ci/command-manifest');
  const definitions = new Map(commandManifest.ALL_STAGE_COMMANDS.map(command => [command.id, command]));
  const preflight = require('../local-ci/delivery-preflight-profile').PROFILE_COMMAND;
  definitions.set(preflight.id, preflight);
  const browser = require('../local-ci/browser-cohort').command;
  definitions.set(browser.id, browser);
  if (readyFiles) {
    const readyProfile = require('../local-ci/delivery-ready-profile');
    const dynamic = readyProfile.nodeCommand(readyFiles, nativeMode, inventoryMode);
    definitions.set(dynamic.id, dynamic);
    const lint = readyProfile.testSourceLintCommand(readyFiles);
    definitions.set(lint.id, lint);
  }
  for (const row of summary.commands) {
    if (!isRecord(row) || Object.keys(row).sort().join(',') !== 'argv,cmd,command,durationMs,exitCode,id,signal,stage,status' ||
        typeof row.id !== 'string' || !/^[a-z0-9-]{1,128}$/.test(row.id) ||
        typeof row.command !== 'string' || typeof row.cmd !== 'string' || !Array.isArray(row.argv) ||
        !row.argv.every(arg => typeof arg === 'string' && arg.length <= 65536 && !arg.includes('\0')) ||
        typeof row.stage !== 'string' || !['structure', 'lint', 'node', 'frontend', 'python', 'browser', 'visual'].includes(row.stage) ||
        !DIAGNOSTIC_STATUSES.has(row.status) || row.exitCode !== null && (!Number.isSafeInteger(row.exitCode) || row.exitCode < 0 || row.exitCode > 255) ||
        row.signal !== null && !DIAGNOSTIC_SIGNALS.has(row.signal) ||
         row.durationMs !== null && (!Number.isFinite(row.durationMs) || row.durationMs < 0 || row.durationMs > 86400000)) return null;
  }
  const actualIds = summary.commands.map(row => row.id);
  if (new Set(actualIds).size !== actualIds.length || expectedIds && JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) return null;
  for (const row of summary.commands) {
    const command = definitions.get(row.id);
    if (!command || row.command !== commandManifest.commandIdentity(command) || row.cmd !== command.run.cmd ||
        JSON.stringify(row.argv) !== JSON.stringify(command.run.args) || row.stage !== command.stage) return null;
  }
  const failedRows = summary.commands.filter(row => ['fail', 'error'].includes(row.status));
  const notStartedRows = summary.commands.filter(row => row.status === 'not-started');
  if (summary.failedCount !== failedRows.length || summary.notStartedCount !== notStartedRows.length ||
      JSON.stringify(summary.notStarted) !== JSON.stringify(notStartedRows.map(row => row.id)) ||
      summary.failed.length !== failedRows.length) return null;
  for (let index = 0; index < failedRows.length; index++) {
    const safe = summary.failed[index], row = failedRows[index];
    if (!isRecord(safe) || Object.keys(safe).sort().join(',') !== 'command,durationMs,exitCode,id,signal,status' ||
        ['command', 'durationMs', 'exitCode', 'id', 'signal', 'status'].some(key => safe[key] !== (key === 'command' ? row.command : row[key]))) return null;
  }
  let diagnostic;
  if (Object.hasOwn(summary, 'diagnostic')) {
    try { diagnostic = require('../local-ci/failure-summary').safeDiagnosticPayload(summary.diagnostic); }
    catch (_) { return null; }
    if (readyFiles) {
      const selected = new Set(readyFiles);
      if (diagnostic.failedFiles.some(file => !selected.has(file))) return null;
      const { BROWSER_NODE_DIAGNOSTIC_MODE } = require('../local-ci/native-qualification-profile');
      const expectedInventoryMode = inventoryMode ||
        (nativeMode === BROWSER_NODE_DIAGNOSTIC_MODE ? BROWSER_NODE_DIAGNOSTIC_MODE : undefined);
      const expectedRepro = require('../local-ci/diagnostic-report').diagnosticReproduction(
        readyFiles, nativeMode, inventoryMode);
      if (!diagnostic.repro || JSON.stringify(diagnostic.repro) !== JSON.stringify(expectedRepro) ||
          diagnostic.caseInventory?.mode !== expectedInventoryMode) return null;
    }
  }
  return { version: 1, runId: summary.runId, candidate: { fingerprint: summary.candidate.fingerprint,
    candidateTree: summary.candidate.candidateTree }, outcome: summary.outcome,
  failedCount: summary.failedCount, notStartedCount: summary.notStartedCount,
  commands: summary.commands.map(({ id, stage, status, exitCode, signal, durationMs }) => ({ id, stage, status, exitCode, signal, durationMs })),
  failed: failedRows.map(({ id, stage, status, exitCode, signal, durationMs }) => ({ id, stage, status, exitCode, signal, durationMs })),
  notStarted: notStartedRows.map(row => row.id), artifactIds: [...summary.artifactIds], cleanupCertain: summary.cleanupCertain,
  ...(diagnostic ? { diagnostic } : {}) };
}

function projectGateStatusFailureSummary(summary, knownIds) {
  if (!isRecord(summary) || Object.keys(summary).sort().join(',') !==
      'artifactIds,candidate,cleanupCertain,diagnostic,failed,failedCount,notStarted,notStartedCount,outcome,runId,version' &&
      Object.keys(summary).sort().join(',') !==
      'artifactIds,candidate,cleanupCertain,failed,failedCount,notStarted,notStartedCount,outcome,runId,version') return null;
  if (summary.version !== 1 || typeof summary.runId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(summary.runId) ||
      !['failed', 'not-started', 'infrastructure-unknown', 'retention-unknown'].includes(summary.outcome) ||
      !isRecord(summary.candidate) || Object.keys(summary.candidate).sort().join(',') !== 'candidateTree,fingerprint' ||
      !/^[a-f0-9]{64}$/.test(summary.candidate.fingerprint || '') || !isRevision(summary.candidate.candidateTree) ||
      !Number.isSafeInteger(summary.failedCount) || summary.failedCount < 0 ||
      !Number.isSafeInteger(summary.notStartedCount) || summary.notStartedCount < 0 ||
      typeof summary.cleanupCertain !== 'boolean' || !Array.isArray(summary.failed) ||
      !Array.isArray(summary.notStarted) || !Array.isArray(summary.artifactIds) || summary.artifactIds.length > 16 ||
      summary.artifactIds.some(id => typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id))) return null;
  const commandMap = new Map(require('../local-ci/command-manifest').ALL_STAGE_COMMANDS.map(command => [command.id, command]));
  if (summary.failedCount !== summary.failed.length || summary.notStartedCount !== summary.notStarted.length ||
      summary.failed.length > commandMap.size || summary.notStarted.length > commandMap.size ||
      summary.notStarted.some(id => typeof id !== 'string' || !commandMap.has(id)) ||
      new Set(summary.notStarted).size !== summary.notStarted.length) return null;
  const failed = [];
  const seen = new Set(summary.notStarted);
  for (const row of summary.failed) {
    if (!isRecord(row) || Object.keys(row).sort().join(',') !== 'durationMs,exitCode,id,signal,status' ||
        !commandMap.has(row.id) || seen.has(row.id) || !['fail', 'error'].includes(row.status) ||
        row.exitCode !== null && (!Number.isSafeInteger(row.exitCode) || row.exitCode < 0 || row.exitCode > 255) ||
        row.signal !== null && !DIAGNOSTIC_SIGNALS.has(row.signal) ||
         row.durationMs !== null && (!Number.isFinite(row.durationMs) || row.durationMs < 0 || row.durationMs > 86400000)) return null;
    seen.add(row.id);
    failed.push({ id: row.id, stage: commandMap.get(row.id).stage, status: row.status,
      exitCode: row.exitCode, signal: row.signal, durationMs: row.durationMs });
  }
  if (summary.notStarted.some(id => !knownIds.includes(id))) return null;
  let diagnostic;
  if (Object.hasOwn(summary, 'diagnostic')) {
    try { diagnostic = require('../local-ci/failure-summary').safeDiagnosticPayload(summary.diagnostic); }
    catch (_) { return null; }
  }
  return { version: 1, runId: summary.runId,
    candidate: { fingerprint: summary.candidate.fingerprint, candidateTree: summary.candidate.candidateTree },
    outcome: summary.outcome, failedCount: summary.failedCount, notStartedCount: summary.notStartedCount,
    failed, notStarted: [...summary.notStarted], artifactIds: [...summary.artifactIds], cleanupCertain: summary.cleanupCertain,
    ...(diagnostic ? { diagnostic } : {}) };
}

function readyResult(result) {
  const fixed = { mode: 'ready', ready: false, authority: false, fullRun: false,
    receiptPublished: false, fullGateRequired: true, selectedCoverageOnly: true };
  const resourceReadiness = result?.resourceReadiness === undefined ? undefined : resourceReadinessSummary(result.resourceReadiness);
  const resourceRefusal = result?.resourceRefusal === undefined ? undefined : safeResourceRefusal(result.resourceRefusal);
  const refusal = code => ({ ok: false, success: false, code: READY_ERRORS.has(code) ? code : 'DELIVERY_OPERATION_REFUSED',
    ...fixed, ...(result?.cleanupUnknown === true ? { cleanupUnknown: true } : {}),
    ...(result?.evidenceState === 'unknown' ? { evidenceState: 'unknown' } : {}),
    ...(resourceReadiness ? { resourceReadiness } : {}), ...(resourceRefusal ? { resourceRefusal } : {}) });
  const allowedFields = ['ok', 'success', 'fullRun', 'receiptPublished', 'authority', 'fullGateRequired', 'mode',
    'selectedCoverageOnly', 'error', 'cleanupUnknown', 'evidenceState', 'evidenceId', 'failureSummary', 'profile', 'timings',
    'resourceReadiness', 'resourceRefusal',
    'diagnosticReport', 'cohortReport', 'reproduction', 'candidateTree'];
  if (!isRecord(result) || result.mode !== 'ready' || result.ok !== (result.success === true) ||
      Object.keys(result).some(key => !allowedFields.includes(key)) ||
      result.fullRun !== false || result.receiptPublished !== false || result.authority !== false ||
      result.fullGateRequired !== true || result.selectedCoverageOnly !== true ||
      result.resourceReadiness !== undefined && !resourceReadiness ||
      result.resourceRefusal !== undefined && !resourceRefusal) return refusal();
  const timings = [];
  const phases = new Set(['capture', 'snapshot', 'verify-before', 'execute', 'verify-after', 'recapture', 'cleanup']);
  if (!Array.isArray(result.timings) || result.timings.length > phases.size) return refusal();
  const seen = new Set();
  for (const entry of result.timings) {
    if (!isRecord(entry) || Object.keys(entry).sort().join(',') !== 'durationMs,phase' || !phases.has(entry.phase) ||
        seen.has(entry.phase) || !Number.isFinite(entry.durationMs) || entry.durationMs < 0 || entry.durationMs > 86400000) return refusal();
    seen.add(entry.phase); timings.push({ phase: entry.phase, durationMs: entry.durationMs });
  }
  const profile = result.profile === undefined ? undefined : readyProfile(result);
  if (result.profile !== undefined && !profile) return refusal(result.error);
  let reproduction;
  if (profile?.cohort) {
    reproduction = require('../local-ci/diagnostic-report').cohortReproduction(profile.cohort);
    if (result.reproduction !== undefined && JSON.stringify(result.reproduction) !== JSON.stringify(reproduction)) return refusal(result.error);
  } else if (result.reproduction !== undefined) return refusal(result.error);
  if (result.success === true && (!profile || profile.impactAssessed !== true || profile.selectedChecksPassed !== true ||
      result.error !== undefined || result.cleanupUnknown === true || result.evidenceState !== undefined ||
      resourceReadiness?.status === 'blocked' || resourceRefusal !== undefined)) return refusal(result.error);
  if (result.cleanupUnknown !== undefined && typeof result.cleanupUnknown !== 'boolean') return refusal(result.error);
  if (result.evidenceState !== undefined && result.evidenceState !== 'unknown') return refusal(result.error);
  if (result.evidenceId !== undefined && !/^[a-f0-9]{64}$/.test(result.evidenceId)) return refusal(result.error);
  if (result.error !== undefined && typeof result.error !== 'string') return refusal();
  const error = result.error === undefined ? undefined : READY_ERRORS.has(result.error) ? result.error : 'DELIVERY_OPERATION_REFUSED';
  let failureSummary;
  if (result.failureSummary !== undefined) {
    const expectedIds = profile?.selectedCommandIds;
    const nativeMode = profile?.cohort === 'native' ? require('../local-ci/delivery-ready-profile').NATIVE_COHORT_MODE
      : profile?.cohort === 'browser' ? require('../local-ci/native-qualification-profile').BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
    const inventoryMode = profile?.cohort === undefined
      ? require('../local-ci/delivery-preflight-profile').SELECTED_NODE_INVENTORY_MODE : undefined;
    failureSummary = projectFailureSummary(result.failureSummary, expectedIds, profile?.selectedTestFiles, nativeMode, inventoryMode);
    if (!failureSummary) return refusal(error);
  }
  const candidateTree = result.candidateTree ?? failureSummary?.candidate?.candidateTree;
  if (candidateTree !== undefined && !isRevision(candidateTree) ||
      result.candidateTree !== undefined && failureSummary && result.candidateTree !== failureSummary.candidate.candidateTree ||
      result.success === true && !isRevision(candidateTree)) return refusal(error);
  let diagnosticReport;
  if (result.diagnosticReport !== undefined) {
    if (!profile) return refusal(error);
    try { diagnosticReport = require('../local-ci/failure-summary').safeDiagnosticPayload(result.diagnosticReport); }
    catch (_) { return refusal(error); }
    const nativeMode = profile?.cohort === 'native' ? require('../local-ci/delivery-ready-profile').NATIVE_COHORT_MODE
      : profile?.cohort === 'browser' ? require('../local-ci/native-qualification-profile').BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
    const inventoryMode = profile?.cohort === undefined
      ? require('../local-ci/delivery-preflight-profile').SELECTED_NODE_INVENTORY_MODE
      : profile?.cohort === 'browser' ? require('../local-ci/native-qualification-profile').BROWSER_NODE_DIAGNOSTIC_MODE : undefined;
    const expectedRepro = require('../local-ci/diagnostic-report').diagnosticReproduction(profile?.selectedTestFiles,
      nativeMode, inventoryMode === require('../local-ci/delivery-preflight-profile').SELECTED_NODE_INVENTORY_MODE
        ? inventoryMode : undefined);
    if (diagnosticReport.caseInventory?.mode !== inventoryMode ||
        JSON.stringify(diagnosticReport.repro) !== JSON.stringify(expectedRepro)) return refusal(error);
    if (result.success === true && (diagnosticReport.outcome !== 'passed' || diagnosticReport.source?.stable !== true)) return refusal(error);
  }
  if (result.success === true && (!diagnosticReport || diagnosticReport.caseInventory?.complete !== true ||
      diagnosticReport.execution?.coverageProvider !== 'babel' || diagnosticReport.execution.maxWorkers !== 4 ||
      diagnosticReport.execution.coverageEntries !== diagnosticReport.execution.eligibleSources)) return refusal(error);
  let cohortReport;
  if (result.cohortReport !== undefined) {
    if (profile?.cohort !== 'browser') return refusal(error);
    try {
      const { validateBrowserCohortReport } = require('../local-ci/delivery-ready-profile');
      const manifest = require('../local-ci/command-manifest');
      const trustedCommands = manifest.ALL_STAGE_COMMANDS.filter(command => profile.selectedCommandIds.includes(command.id));
      cohortReport = validateBrowserCohortReport(result.cohortReport, {
        profile: { trustedCommands }, candidateTree
      });
    } catch (_) { cohortReport = null; }
    if (!cohortReport || result.success === true && (!cohortReport.completeInventory || !cohortReport.passed)) return refusal(error);
  } else if (profile?.cohort === 'browser') return refusal(error);
  if (result.success === true && profile?.cohort === 'native' &&
      (!diagnosticReport || diagnosticReport.outcome !== 'passed' || diagnosticReport.source?.stable !== true ||
       diagnosticReport.caseInventory?.complete !== true || diagnosticReport.native?.mode !== 'diagnostic-native-cohort-v1' ||
       diagnosticReport.native.criticalPositive?.status !== 'passed')) return refusal(error);
  if (profile && failureSummary && failureSummary.commands.length !== profile.selectedCommandIds.length) return refusal(error);
  return { ok: result.success === true, success: result.success === true, ...fixed,
    ...(candidateTree ? { candidateTree } : {}),
     ...(error ? { error } : {}), ...(result.cleanupUnknown === true ? { cleanupUnknown: true } : {}),
     ...(result.evidenceState === 'unknown' ? { evidenceState: 'unknown' } : {}),
     ...(result.evidenceId ? { evidenceId: result.evidenceId } : {}),
    ...(failureSummary ? { failureSummary } : {}), ...(profile ? { profile } : {}),
    ...(diagnosticReport ? { diagnosticReport } : {}), ...(cohortReport ? { cohortReport } : {}),
    ...(reproduction ? { reproduction } : {}),
     ...(resourceReadiness ? { resourceReadiness } : {}), ...(resourceRefusal ? { resourceRefusal } : {}), timings };
}

function safeAcceptanceIdentity(value) {
  if (!isRecord(value)) return null;
  if (Object.keys(value).length === 1 && value.reusable === false) return { reusable: false };
  const required = ['runId', 'fingerprint', 'candidateTree', 'comparisonBase'];
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => ![...required, 'policy', 'receiptId'].includes(key)) ||
      typeof value.runId !== 'string' || value.runId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(value.runId) ||
      !/^[a-f0-9]{64}$/.test(value.fingerprint || '') || !isRevision(value.candidateTree) || !isRevision(value.comparisonBase)) return null;
  const safe = Object.fromEntries(required.map(key => [key, value[key]]));
  if (Object.hasOwn(value, 'policy') || Object.hasOwn(value, 'receiptId')) {
    if (!Object.hasOwn(value, 'policy') || !Object.hasOwn(value, 'receiptId') || !ADMIN_CLASSES.has(value.policy) ||
        !/^[a-f0-9]{64}$/.test(value.receiptId || '')) return null;
    safe.policy = value.policy; safe.receiptId = value.receiptId;
  }
  return safe;
}

function adminAnchorResult(result, action) {
  const readOnly = action === 'admin anchor-import';
  if (action === 'admin anchor-export' && isRecord(result) && result.ok === false && result.authority === false &&
      isRecord(result.prerequisite) && Object.keys(result.prerequisite).sort().join(',') === 'action,category' &&
      result.prerequisite.category === 'immutable-object-unavailable' &&
      result.prerequisite.action === 'make-verified-object-available-locally') {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: false, authority: false,
      prerequisite: { category: 'immutable-object-unavailable', action: 'make-verified-object-available-locally' } };
  }
  if (!isRecord(result) || result.ok !== true || result.authority !== false ||
      typeof result.anchorId !== 'string' || !/^[a-f0-9]{64}$/.test(result.anchorId)) {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly, authority: false };
  }
  return { ok: true, readOnly, authority: false, anchorId: result.anchorId };
}

function adminValidationResult(result) {
  const refusal = { ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: false, authority: false,
    fullRun: false, receiptPublished: false };
  const diagnosticField = failureDiagnosticProperty(result);
  let failureDiagnostic;
  if (diagnosticField.present && diagnosticField.valid) {
    try {
      const { PROFILE_COMMAND_IDS } = require('./project-closeout-profile');
      failureDiagnostic = projectFailureDiagnostic(diagnosticField.value, {
        expectedDomain: 'project-closeout-v2',
        expectedStage: 'profile-command',
        commandIds: PROFILE_COMMAND_IDS
      });
    } catch (_) {
      failureDiagnostic = null;
    }
  }
  if (diagnosticField.present && result?.ok === true) return refusal;
  if (!isRecord(result)) return refusal;
  if (result.ok !== true || !isRecord(result.evidence)) {
    try {
      if (diagnosticField.present && !Object.getOwnPropertyDescriptor(result, 'evidence') && failureDiagnostic) {
        return { ...refusal, failureDiagnostic };
      }
    } catch (_) { /* A malformed wrapper is a plain refusal. */ }
    return refusal;
  }
  const evidence = result.evidence;
  if (evidence.kind === 'release-reservation-v2-evidence') {
    try { require('./release-reservation-v2-store').validateEvidenceSchema(evidence); }
    catch (_) { return refusal; }
    if (evidence.evidenceId !== result.evidenceId && result.evidenceId !== undefined ||
        evidence.sourceAnchorId !== result.applicationAnchorId && result.applicationAnchorId !== undefined) return refusal;
    return { ok: true, readOnly: false, acceptanceClass: evidence.acceptanceClass,
      evidenceId: evidence.evidenceId, applicationAnchorId: evidence.sourceAnchorId,
      qualificationId: evidence.qualificationId, fullRun: false, receiptPublished: false, authority: false };
  }
  if (evidence.kind === 'project-closeout-v2-evidence') {
    try { require('./project-closeout-store').validateEvidenceSchema(evidence); }
    catch (_) { return refusal; }
    return {
      ok: true,
      readOnly: false,
      authority: false,
      fullRun: false,
      receiptPublished: false,
      acceptanceClass: evidence.acceptanceClass,
      evidenceId: evidence.evidenceId,
      qualificationId: evidence.qualificationId,
      validationRunId: evidence.validationRunId,
      repository: evidence.repository,
      head: evidence.head,
      tree: evidence.tree,
      comparisonBase: evidence.comparisonBase,
      fingerprint: evidence.fingerprint,
      componentDigests: Object.fromEntries(PROJECT_CLOSEOUT_V2_COMPONENTS.map(key =>
        [key, evidence.componentDigests[key]])),
      changedPaths: [...evidence.classification.changedPaths],
      outcome: 'documentation-only-validated',
      boot: evidence.boot,
      startedAt: evidence.times.startedAt,
      expiresAt: evidence.times.expiresAt,
      commandCount: evidence.commands.length
    };
  }
  try {
    require('./admin-store').validateEvidenceSchema(evidence);
  } catch (_) { return refusal; }
  return { ok: true, readOnly: false, authority: false, fullRun: false, receiptPublished: false,
    acceptanceClass: evidence.acceptanceClass, anchorId: evidence.anchorId, evidenceId: evidence.evidenceId,
    validationRunId: evidence.validationRunId, head: evidence.head, tree: evidence.tree,
    comparisonBase: evidence.comparisonBase, fingerprint: evidence.fingerprint,
    componentDigests: Object.fromEntries(ADMIN_COMPONENTS.map(key => [key, evidence.componentDigests[key]])),
    commandCount: evidence.commands.length };
}

function safeResult(result, action) {
  if (action === 'preflight') return preflightResult(result);
  if (action === 'delivery ready') return readyResult(result);
  if (action === 'gate status') return gateStatusResult(result);
  if (action === 'deploy readiness') return deployReadinessResult(result);
  if (action === 'change impact') return changeImpactResult(result);
  if (action === 'artifact scaffold') return artifactScaffoldResult(result);
  if (action === 'artifact review-package') return require('./review-package').toPublicProjection(result);
  if (action === 'checkout prepare') return checkoutPrepareResult(result);
  if (action === 'release preview') return releasePreviewResult(result);
  if (action === 'admin anchor-export' || action === 'admin anchor-import') return adminAnchorResult(result, action);
  if (action === 'admin validate') return adminValidationResult(result);
  if (action === 'source status' || action === 'source reconcile') return observationalResult(result, action);
  if (action === 'source recovery-plan' || action === 'source recover-push') return sourceRecoveryResult(result, action);
  const diagnosticField = failureDiagnosticProperty(result);
  if (action.startsWith('deploy ') && diagnosticField.present && result?.ok === true) {
    return { ok: false, code: 'DELIVERY_OPERATION_REFUSED' };
  }
  if (!result || (action === 'doctor' ? result.success !== true : result.ok !== true)) {
    const safe = { ok: false, code: 'DELIVERY_OPERATION_REFUSED' };
    if (action.startsWith('source ') && SOURCE_CATEGORIES.has(result?.error?.category)) {
      safe.error = { category: result.error.category,
        ...(result.error.category === 'local-state' && (HOOK_CODES.has(result.error.code) ||
          ['SUPERVISION_CAPACITY_FULL', 'SUPERVISION_ADMISSION_REFUSED', 'SOURCE_RUNWAY_INSUFFICIENT'].includes(result.error.code)) ? { code: result.error.code } : {}) };
    }
    if (action.startsWith('deploy ') && DEPLOY_CODES.has(result?.code)) {
      safe.code = result.code;
      if (diagnosticField.present && diagnosticField.valid && ['DEPLOY_FAILED', 'DEPLOY_PROCESS', 'DEPLOY_IMAGE'].includes(result.code)) {
        const failureDiagnostic = projectFailureDiagnostic(diagnosticField.value, { expectedDomain: 'image-deployment' });
        const validCode = failureDiagnostic?.stage === 'local-image-inspection'
          ? ['DEPLOY_FAILED', 'DEPLOY_PROCESS', 'DEPLOY_IMAGE'].includes(result.code)
          : failureDiagnostic?.stage === 'sqlite-final-verification'
            ? ['DEPLOY_FAILED', 'DEPLOY_PROCESS'].includes(result.code) : false;
        if (failureDiagnostic && validCode) safe.failureDiagnostic = failureDiagnostic;
      }
    }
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
  if (action === 'source inspect' && Object.hasOwn(safe, 'acceptance')) {
    const acceptance = safeAcceptanceIdentity(safe.acceptance);
    if (!acceptance) return { ok: false, code: 'DELIVERY_OPERATION_REFUSED' };
    safe.acceptance = acceptance;
  }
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
module.exports = { safeResult, coordinatorDiagnostics, releasePreviewResult, checkoutPrepareResult,
  safeAcceptanceIdentity, adminAnchorResult, adminValidationResult };
