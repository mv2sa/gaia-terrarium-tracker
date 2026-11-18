'use strict';

// Never expose arbitrary exception messages, child output, environment, or paths.
const categories = new Set(['argument', 'local-state', 'remote', 'receipt', 'head', 'base',
  'tree', 'review', 'checks-unknown', 'checks-pending', 'checks-failed', 'protection',
  'push', 'pr', 'merge', 'concurrent']);

const ALLOWED_HOOK_CODES = new Set([
  'HOOK_MODE_UNSAFE',
  'HOOK_MISSING',
  'HOOK_DISABLED',
  'HOOK_WIRING_INVALID',
  'HOOK_ANCESTRY_UNSAFE'
]);
const CLOSEOUT_RECOVERY_ACTIONS = Object.freeze({
  'insufficient-evidence-window': 'validate-closeout-and-bind-fresh-review',
  'insufficient-execution-window': 'prepare-a-fresh-plan-if-evidence-is-current',
  'approval-expired': 'prepare-a-fresh-plan-and-obtain-exact-consent',
  'evidence-expired': 'validate-closeout-and-bind-fresh-review',
  'candidate-drift': 'inspect-current-base-and-candidate',
  'evidence-unavailable': 'verify-current-closeout-evidence-and-qualification',
  'gate-busy-or-unavailable': 'inspect-existing-gate-ownership',
  'ownership-unproven': 'inspect-native-source-status-without-replaying',
  'execution-retained': 'inspect-native-source-status-without-replaying',
  'clock-unavailable': 'verify-current-wall-clock-and-native-state',
  'cancelled': 'inspect-native-source-status-without-replaying'
});

function closeoutRecoveryAction(reason) {
  return typeof reason === 'string' && Object.hasOwn(CLOSEOUT_RECOVERY_ACTIONS, reason)
    ? { reason, nextAction: CLOSEOUT_RECOVERY_ACTIONS[reason] } : null;
}

function fail(category) {
  const error = new Error('Source delivery refused.');
  error.sourceCategory = categories.has(category) ? category : 'remote';
  throw error;
}
function failure(error) {
  const category = categories.has(error?.sourceCategory) ? error.sourceCategory : 'remote';
  const errObj = { category, message: `Source delivery refused: ${category}.` };
  if (category === 'local-state' && typeof error?.code === 'string' && ALLOWED_HOOK_CODES.has(error.code)) {
    errObj.code = error.code;
  }
  const action = closeoutRecoveryAction(error?.closeoutRecoveryReason);
  return { ok: false, error: errObj, releaseHandoffBlocked: true, ...(action ? { closeoutRecoveryReason: action.reason } : {}) };
}
module.exports = { fail, failure, ALLOWED_HOOK_CODES, closeoutRecoveryAction };
