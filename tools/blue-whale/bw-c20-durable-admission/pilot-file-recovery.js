'use strict';

const fs = require('fs');
const path = require('path');
const { withObservationLock } = require('../../../lib/observation-lock');
const { withFileMutationLock } = require('../../../lib/fs-mutation-lock');
const {
  sha256,
  savePrivateJsonlState,
  removePreparedIntent,
  appendPublicationRecord,
  buildPublicationRecord
} = require('./pilot-file-journal');
const { RESIDENT_ID } = require('../../../lib/resident-profile-schema');
const { decodePrivateState, verifyRawPrefix, readExact } = require('./pilot-file-proof');
const { recordObservationCommitted } = require('./pilot-file-obs');
const { payloadPath, readPrivateJson } = require('./pilot-file-security');

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || path.isAbsolute(relPath)) return false;
  const normalized = path.normalize(relPath);
  return !normalized.startsWith('..' + path.sep) && normalized !== '..';
}

function validateIntentPreflight(intent, roots, incarnations, registry) {
  if (!intent || typeof intent !== 'object') return false;
  const { transactionId, kind, root, path: relPath, sourceIncarnation, basis } = intent;
  if (!transactionId || typeof transactionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(transactionId)) return false;
  if (!['observation_append', 'profile_put', 'profile_delete'].includes(kind)) return false;
  if (!['N', 'R'].includes(root) || !roots[root] || !isSafeRelativePath(relPath)) return false;
  if (sourceIncarnation !== incarnations[root]) return false;
  if (!basis || typeof basis !== 'object' || !basis.terrariumId) return false;
  if (!registry.terrariums?.some(t => t.id === basis.terrariumId)) return false;
  if (kind.startsWith('profile_') && (!basis.residentId || !RESIDENT_ID.test(basis.residentId))) return false;
  if (kind === 'observation_append' && (root !== 'N' ||
      !new RegExp(`^${basis.terrariumId}/observations/\\d{4}-\\d{2}-\\d{2}-observations\\.jsonl$`).test(relPath))) return false;
  if (kind.startsWith('profile_') && (root !== 'R' || relPath !== `${basis.terrariumId}/${basis.residentId}.json`)) return false;
  return true;
}

function safeReadSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function reconcileObsIntent({
  intent,
  roots,
  incarnations,
  pubsDir,
  intentsDir,
  publicationsMap,
  seqState,
  stateDir,
  jsonlStates,
  processedTransactions,
  costs
}) {
  const { transactionId, path: relPath } = intent;
  const fullPath = payloadPath(roots.N, relPath);
  const obsDir = path.dirname(fullPath);
  const fileName = path.basename(fullPath);

  const lockOptions = {
    startupRecovery: true,
    isOwnerAlive: (owner) => isPidAlive(owner.pid)
  };

  return withObservationLock(obsDir, fileName, async () => {
    const currentIntent = readPrivateJson(path.join(intentsDir, `${transactionId}.json`), true);
    const committed = [...publicationsMap.values()].find(pub => pub.transactionId === transactionId);
    if (committed) {
      if (committed.kind !== intent.kind || committed.path !== intent.path || committed.requestDigest !== intent.requestDigest) {
        return { transactionId, status: 'BLOCKED', reason: 'committed-intent-binding-mismatch' };
      }
      return { transactionId, status: 'COMMITTED', resolution: 'already-committed-before-checkpoint', publication: committed };
    }
    if (!currentIntent) return { transactionId, status: 'ABORTED', resolution: 'intent-already-resolved' };
    if (JSON.stringify(currentIntent) !== JSON.stringify(intent)) return { transactionId, status: 'BLOCKED', reason: 'intent-changed-under-lock' };
    const currentSize = safeReadSize(fullPath);
    let state;
    try { state = decodePrivateState(intent.basis.observationState); } catch (_) {
      return { transactionId, status: 'BLOCKED', reason: 'conflicting-or-partial-state' };
    }
    const startSize = intent.expectedStart;
    if (state.capturedRawSize !== startSize || !verifyRawPrefix(fullPath, state, costs)) {
      return { transactionId, status: 'BLOCKED', reason: 'conflicting-or-partial-state' };
    }

    if ((currentSize || 0) === startSize) {
      removePreparedIntent(intentsDir, transactionId);
      return { transactionId, status: 'ABORTED', resolution: 'exact-preimage-unchanged' };
    }

    if (currentSize === intent.expectedEnd) {
      const length = intent.expectedEnd - intent.expectedStart;
      const buf = readExact(fullPath, intent.expectedStart, length, costs, 'recoverySourceReads');

      if (sha256(buf) === intent.expectedBytesHash) {
        const fd = fs.openSync(fullPath, 'r');
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        const pubRecord = recordObservationCommitted({
          ctx: { transactionId, relPath, requestDigest: intent.requestDigest }, fullPath,
          fromOffset: startSize, expectedEnd: intent.expectedEnd, state, jsonlStates,
          pubsDir, stateDir, publicationsMap, processedTransactions, seqState, incarnations, costs,
          rawHash: intent.expectedBytesHash, lastByte: buf[buf.length - 1], intentsDir, intent
        });
        removePreparedIntent(intentsDir, transactionId);
        return {
          transactionId,
          status: 'COMMITTED',
          resolution: 'exact-postimage-finalized',
          publication: pubRecord
        };
      }
    }

    return {
      transactionId,
      status: 'BLOCKED',
      reason: 'conflicting-or-partial-state'
    };
  }, lockOptions);
}

function reconcileProfilePutLocked({
  intent,
  fullPath,
  relPath,
  incarnations,
  pubsDir,
  intentsDir,
  publicationsMap,
  seqState
}) {
  const { transactionId } = intent;
  let bytes = null;
  try {
    bytes = fs.readFileSync(fullPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  if (bytes === null) {
    if (intent.beforeRevision === null) {
      removePreparedIntent(intentsDir, transactionId);
      return { transactionId, status: 'ABORTED', resolution: 'exact-preimage-unchanged' };
    }
    return { transactionId, status: 'BLOCKED', reason: 'conflicting-or-partial-state' };
  }

  const currentHash = sha256(bytes);
  if (currentHash === intent.expectedPostimageHash) {
    const parsedDoc = JSON.parse(bytes.toString('utf8'));
    const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
    const pubRecord = buildPublicationRecord({
      sequence: nextSeq,
      parentDigest: seqState.lastDigest,
      transactionId,
      kind: 'profile_put',
      root: 'R',
      path: relPath,
      sourceIncarnation: incarnations.R,
      sourceRange: null,
      projectedBytes: bytes.toString('base64'),
      hash: currentHash,
      postimage: parsedDoc,
      requestDigest: intent.requestDigest,
      tombstone: false
    });
    appendPublicationRecord(pubsDir, pubRecord);
    removePreparedIntent(intentsDir, transactionId);
    seqState.lastSequence = nextSeq;
    seqState.lastDigest = pubRecord.digest;
    publicationsMap.set(nextSeq, pubRecord);
    return {
      transactionId,
      status: 'COMMITTED',
      resolution: 'exact-postimage-finalized',
      publication: pubRecord
    };
  }

  if (intent.basis?.preimageHash && currentHash === intent.basis.preimageHash) {
    removePreparedIntent(intentsDir, transactionId);
    return { transactionId, status: 'ABORTED', resolution: 'exact-preimage-unchanged' };
  }

  return { transactionId, status: 'BLOCKED', reason: 'conflicting-or-partial-state' };
}

function reconcileProfileDeleteLocked({
  intent,
  fullPath,
  relPath,
  incarnations,
  pubsDir,
  intentsDir,
  publicationsMap,
  seqState
}) {
  const { transactionId } = intent;
  let bytes = null;
  try {
    bytes = fs.readFileSync(fullPath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  if (bytes === null) {
    if (!intent.basis?.preimageHash) return { transactionId, status: 'BLOCKED', reason: 'tombstone-has-no-predecessor' };
    const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
    const pubRecord = buildPublicationRecord({
      sequence: nextSeq,
      parentDigest: seqState.lastDigest,
      transactionId,
      kind: 'profile_delete',
      root: 'R',
      path: relPath,
      sourceIncarnation: incarnations.R,
      sourceRange: null,
      projectedBytes: null,
      hash: null,
      postimage: null,
      requestDigest: intent.requestDigest,
      tombstone: true
    });
    appendPublicationRecord(pubsDir, pubRecord);
    removePreparedIntent(intentsDir, transactionId);
    seqState.lastSequence = nextSeq;
    seqState.lastDigest = pubRecord.digest;
    publicationsMap.set(nextSeq, pubRecord);
    return {
      transactionId,
      status: 'COMMITTED',
      resolution: 'exact-postimage-finalized',
      publication: pubRecord
    };
  }

  if (intent.basis?.preimageHash && sha256(bytes) === intent.basis.preimageHash) {
    removePreparedIntent(intentsDir, transactionId);
    return { transactionId, status: 'ABORTED', resolution: 'exact-preimage-unchanged' };
  }

  return { transactionId, status: 'BLOCKED', reason: 'conflicting-or-partial-state' };
}

async function reconcileProfileIntent({
  intent,
  roots,
  incarnations,
  pubsDir,
  intentsDir,
  publicationsMap,
  seqState
}) {
  const { kind, path: relPath } = intent;
  const fullPath = payloadPath(roots.R, relPath);
  const lockFile = path.join(roots.N, intent.basis.terrariumId, 'enclosure_baseline.json.mutation-lock');

  const lockOptions = {
    startupRecovery: true,
    isOwnerAlive: (owner) => isPidAlive(owner.pid)
  };

  return withFileMutationLock(lockFile, async () => {
    if (kind === 'profile_put') {
      return reconcileProfilePutLocked({
        intent,
        fullPath,
        relPath,
        incarnations,
        pubsDir,
        intentsDir,
        publicationsMap,
        seqState
      });
    }
    return reconcileProfileDeleteLocked({
      intent,
      fullPath,
      relPath,
      incarnations,
      pubsDir,
      intentsDir,
      publicationsMap,
      seqState
    });
  }, lockOptions);
}

async function reconcileSingleIntent({
  intentEntry,
  roots,
  incarnations,
  registry,
  pubsDir,
  intentsDir,
  publicationsMap,
  seqState,
  stateDir,
  jsonlStates,
  processedTransactions,
  costs
}) {
  if (intentEntry.corrupt) {
    return {
      transactionId: intentEntry.file,
      status: 'BLOCKED',
      reason: 'corrupt-intent-residue',
      file: intentEntry.file
    };
  }

  const intent = intentEntry.intent;
  if (!validateIntentPreflight(intent, roots, incarnations, registry)) {
    return {
      transactionId: intent?.transactionId || intentEntry.file,
      status: 'BLOCKED',
      reason: 'invalid-intent-shape-or-path',
      file: intentEntry.file
    };
  }

  const { transactionId, kind } = intent;
  let alreadyCommitted = null;
  for (const pub of publicationsMap.values()) {
    if (pub.transactionId === transactionId) {
      alreadyCommitted = pub;
      break;
    }
  }

  if (alreadyCommitted) {
    if (alreadyCommitted.kind !== intent.kind || alreadyCommitted.path !== intent.path ||
        alreadyCommitted.requestDigest !== intent.requestDigest) {
      return { transactionId, status: 'BLOCKED', reason: 'committed-intent-binding-mismatch' };
    }
    if (alreadyCommitted.kind === 'observation_append') {
      if (!intent.nextState || alreadyCommitted.requestDigest !== intent.requestDigest) {
        return { transactionId, status: 'BLOCKED', reason: 'missing-committed-checkpoint-evidence' };
      }
      const state = { ...decodePrivateState(intent.nextState), publicationSequence: alreadyCommitted.sequence,
        publicationDigest: alreadyCommitted.digest };
      savePrivateJsonlState(stateDir, 'N', intent.path, state);
      jsonlStates.set(intent.path, state);
    }
    processedTransactions.set(transactionId, alreadyCommitted);
    removePreparedIntent(intentsDir, transactionId);
    return {
      transactionId,
      status: 'COMMITTED',
      resolution: 'already-committed-before-checkpoint',
      publication: alreadyCommitted
    };
  }

  if (kind === 'observation_append') {
    return reconcileObsIntent({
      intent,
      roots,
      incarnations,
      pubsDir,
      intentsDir,
      publicationsMap,
      seqState,
      stateDir,
      jsonlStates,
      processedTransactions,
      costs
    });
  }

  return reconcileProfileIntent({
    intent,
    roots,
    incarnations,
    pubsDir,
    intentsDir,
    publicationsMap,
    seqState
  });
}

module.exports = {
  isPidAlive,
  isSafeRelativePath,
  validateIntentPreflight,
  reconcileObsIntent,
  reconcileProfileIntent,
  reconcileSingleIntent
};
