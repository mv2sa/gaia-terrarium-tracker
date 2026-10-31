'use strict';

// Never expose arbitrary exception messages, child output, environment, or paths.
const categories = new Set(['argument', 'local-state', 'remote', 'receipt', 'head', 'base',
  'tree', 'review', 'checks-unknown', 'checks-pending', 'checks-failed', 'protection',
  'push', 'pr', 'merge', 'concurrent']);
function fail(category) {
  const error = new Error('Source delivery refused.');
  error.sourceCategory = categories.has(category) ? category : 'remote';
  throw error;
}
function failure(error) {
  const category = categories.has(error?.sourceCategory) ? error.sourceCategory : 'remote';
  return { ok: false, error: { category, message: `Source delivery refused: ${category}.` }, releaseHandoffBlocked: true };
}
module.exports = { fail, failure };
