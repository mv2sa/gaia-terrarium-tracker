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
  return { ok: false, error: errObj, releaseHandoffBlocked: true };
}
module.exports = { fail, failure, ALLOWED_HOOK_CODES };
