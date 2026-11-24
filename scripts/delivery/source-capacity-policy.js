'use strict';

// The stores retain independent hard caps. Ordinary starts and continuations
// must leave space for an independently reviewed response to an interruption.
// This policy grants neither a reservation nor authority to spend that tail.
const NATIVE_LIMIT = 272;
const JOURNAL_LIMIT = 256;
const PROTECTED_TAIL = 2;
const STAGE_RUNWAY = Object.freeze({ push: 6, pr: 2, merge: 1, recoverPush: 1 });

function requiredSourceCapacity(method) {
  if (typeof method !== 'string' || !Object.hasOwn(STAGE_RUNWAY, method)) throw new Error('Unsupported source capacity stage.');
  return STAGE_RUNWAY[method] + PROTECTED_TAIL;
}

function requiredNativeCapacity(method) {
  // A legacy direct recorder with no stage cannot spend the expansion: its
  // last admissible allocation remains the 256th record.
  return method === undefined ? Math.max(requiredSourceCapacity('push'), NATIVE_LIMIT - 256 + 1) :
    requiredSourceCapacity(method);
}

// App push/PR/merge and reservation push/PR/merge. The second push has the
// same trusted per-command floor, after three records have already been spent.
const RELEASE_START = Math.max(...['push', 'pr', 'merge', 'push', 'pr', 'merge'].map(
  (stage, spent) => spent + requiredSourceCapacity(stage)));
const WARNING_FREE = RELEASE_START;

module.exports = { NATIVE_LIMIT, JOURNAL_LIMIT, PROTECTED_TAIL, WARNING_FREE, RELEASE_START, STAGE_RUNWAY,
  requiredSourceCapacity, requiredNativeCapacity };
