'use strict';

const { BUDGETS } = require('./blue-whale-c05b');

const OWNER_POLICY_REVISION = 'owner-approved-exact-5000-apply-900s-case-1200s';
const FIXTURE_CASE = 'entries-5000';
const FIXTURE_PHASE = 'generate-independent-source-files';
const FIXTURE_SETUP_MS = 180000;
const CONFIRMED_APPLY_PHASE = 'fresh-key-confirmed-apply';
const CONFIRMED_APPLY_MS = 900000;
const EXTENDED_CASE_MS = 1200000;

function phaseBudget(caseId, phaseName) {
  if (caseId === FIXTURE_CASE && phaseName === FIXTURE_PHASE) return FIXTURE_SETUP_MS;
  if (caseId === FIXTURE_CASE && phaseName === CONFIRMED_APPLY_PHASE) return CONFIRMED_APPLY_MS;
  return BUDGETS.operationMs;
}

function caseBudget(caseId) { return caseId === FIXTURE_CASE ? EXTENDED_CASE_MS : BUDGETS.caseMs; }

function phaseExceeded(caseId, phaseName, elapsedMs, signalAborted = false) {
  return Boolean(signalAborted) || elapsedMs > phaseBudget(caseId, phaseName);
}

function phaseBudgetPolicy() {
  return {
    ownerPolicyRevision: OWNER_POLICY_REVISION,
    defaultOperationMs: BUDGETS.operationMs,
    wholeCaseMs: BUDGETS.caseMs,
    overrides: [
      { caseId: FIXTURE_CASE, phase: FIXTURE_PHASE, setupLimitMs: FIXTURE_SETUP_MS },
      { caseId: FIXTURE_CASE, phase: CONFIRMED_APPLY_PHASE, operationLimitMs: CONFIRMED_APPLY_MS }
    ],
    caseOverrides: [{ caseId: FIXTURE_CASE, caseLimitMs: EXTENDED_CASE_MS }]
  };
}

module.exports = { phaseBudget, caseBudget, phaseExceeded, phaseBudgetPolicy };
