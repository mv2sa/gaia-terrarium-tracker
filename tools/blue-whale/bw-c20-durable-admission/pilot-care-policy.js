'use strict';

// Bounded first care-append policy. This is foundation-only: it names the exact
// native weight-append envelope (kind, path, workflow inventory, projected
// operation field set) shared by the care publication validator and the legacy
// control converter. It grants no authority, no source/cache access and no
// native/cold integration claim; that remains a dependent parent graph.

const CARE_APPEND_KIND = 'care_append';
const CARE_APPEND_OPERATION = 'append-eof-patch';
const CARE_WEIGHT_WORKFLOWS = Object.freeze(['weight_record']);
const CARE_OPERATION_FIELDS = Object.freeze([
  'kind',
  'supersedesEof',
  'completeBytes',
  'eofBytes',
  'eofHash'
]);
const CARE_FILE_PATTERN = /^[a-zA-Z0-9_-]+\/care\/resident-weights\.jsonl$/;
// The legacy control fold reconstructs both native care ledgers; the new strict
// care append wire admits only resident-weights.jsonl. This pattern is the fold's
// care-directory scope, never a wildcard care admission.
const CARE_LEDGER_PATTERN = /^[a-zA-Z0-9_-]+\/care\/resident-(?:weights|lengths)\.jsonl$/;

function isCareFilePath(value) {
  return typeof value === 'string' && CARE_FILE_PATTERN.test(value);
}

function isCareLedgerPath(value) {
  return typeof value === 'string' && CARE_LEDGER_PATTERN.test(value);
}

module.exports = {
  CARE_APPEND_KIND,
  CARE_APPEND_OPERATION,
  CARE_WEIGHT_WORKFLOWS,
  CARE_OPERATION_FIELDS,
  CARE_FILE_PATTERN,
  CARE_LEDGER_PATTERN,
  isCareFilePath,
  isCareLedgerPath
};
