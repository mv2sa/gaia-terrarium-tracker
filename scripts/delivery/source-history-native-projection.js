'use strict';

const path = require('path');
const { isOrdinarySourceHistoryAcceptance } = require('./source-history-policy');
const fail = () => { throw new Error('Source termination evidence unavailable.'); };

function readOrdinaryReleasedPr(journal, operationId) {
  // status joins cleanup and ownership with the same validated live record.
  const operation = journal.status().find(record => record.operationId === operationId);
  if (!operation || operation.kind !== 'pr' || operation.outcome !== 'verified' ||
      operation.cleanupState !== 'released' || operation.coordinationState !== 'absent' ||
      !isOrdinarySourceHistoryAcceptance(operation.acceptanceIdentity) || !['intent', 'verification', 'terminal']
        .every(phase => operation.phases.some(value => value.phase === phase))) fail();
  return operation;
}

// A projection only: the caller has already checked the live native chain and lease evidence.
function projectSettledNativePr(proof, operation, directoryPath) {
  const directory = proof.manifest.directories.find(entry => entry.path === directoryPath);
  if (!directory) fail();
  const device = Number(directory.device), inode = Number(directory.inode);
  if (!Number.isSafeInteger(device) || !Number.isSafeInteger(inode)) fail();
  const files = proof.manifest.files.map(file => Object.freeze([path.basename(file.path), file.sha256]))
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const sequence = files.filter(([name]) => /^\d+\.json$/.test(name)).length;
  if (sequence < 1 || sequence > 128) fail();
  return Object.freeze({ requestId: proof.requestId, operationId: operation.operationId, bindingDigest: operation.bindingDigest,
    generation: operation.generation, owner: proof.owner, bootId: proof.bootId,
    registryId: proof.registryId, digest: proof.registryDigest, sequence,
    identity: Object.freeze({ device, inode }), files: Object.freeze(files) });
}

module.exports = { readOrdinaryReleasedPr, projectSettledNativePr };
