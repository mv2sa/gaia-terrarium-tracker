'use strict';

const { randomUUID } = require('crypto');
const { receiptStore, bootId } = require('../../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../../scripts/local-ci/command-manifest');

// Synthetic evidence for disposable Git fixtures only. The typed profile itself
// must never issue this proof or change it during witnessed transport.
function seedPushReceipt(cwd, candidate) {
  const { fingerprint, candidateTree, comparisonBase, sourceDigest, policyDigest,
    dependencyDigest, toolchainDigest, environmentDigest } = candidate;
  const store = receiptStore(cwd);
  const now = Date.now();
  const receipt = { version: 1, status: 'passed', runId: randomUUID(), bootId: bootId(),
    fingerprint, candidateTree, comparisonBase, sourceDigest, policyDigest,
    dependencyDigest, toolchainDigest, environmentDigest, startedAt: now, endedAt: now,
    commands: ALL_STAGE_COMMANDS.map(command => ({ id: commandIdentity(command), status: 'pass' })) };
  const unlock = store.lock({ reclaim: false });
  try {
    store.publish(receipt);
    store.recordRun({ ...receipt, phase: 'terminal', terminal: true, cleanupState: 'clean',
      candidate: { candidateTree, fingerprint } });
  } finally { unlock(); }
  return receipt;
}

module.exports = { seedPushReceipt };
