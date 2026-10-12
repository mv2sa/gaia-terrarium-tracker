'use strict';

// Test-only assertion helpers for the fixture/response budgets frozen in
// `lib/arcadia-contract.json` -> `budgets`. Centralizing the budget reads here means every
// Arcadia test asserts against the one canonical contract instead of re-typing the numbers, so a
// future contract change can never silently desync a hardcoded expectation in a test file.

const contract = require('../../../lib/arcadia-contract.json');

const BUDGETS = Object.freeze({ ...contract.budgets });

// Asserts a freshly provisioned (pristine) workspace stayed within its file-count, byte-size, and
// provisioning-time budgets. `stats` is `{ fileCount, totalBytes, elapsedMs }`; `elapsedMs` is
// optional so this can also validate stats gathered without a timing component.
function assertWithinPristineBudgets({ fileCount, totalBytes, elapsedMs } = {}) {
  if (typeof fileCount === 'number') {
    expect(fileCount).toBeLessThanOrEqual(BUDGETS.maximum_pristine_workspace_files);
  }
  if (typeof totalBytes === 'number') {
    expect(totalBytes).toBeLessThanOrEqual(BUDGETS.maximum_pristine_workspace_bytes);
  }
  if (typeof elapsedMs === 'number') {
    expect(elapsedMs).toBeLessThanOrEqual(BUDGETS.maximum_provision_milliseconds);
  }
}

// Asserts a representative API list/response payload (already serialized, e.g. `JSON.stringify`d
// or a raw response body string/Buffer) stays under the contract's response-size ceiling.
function assertWithinListResponseBudget(payload) {
  const bytes = Buffer.byteLength(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  expect(bytes).toBeLessThanOrEqual(BUDGETS.maximum_list_response_bytes);
  return bytes;
}

module.exports = {
  BUDGETS,
  assertWithinPristineBudgets,
  assertWithinListResponseBudget
};
