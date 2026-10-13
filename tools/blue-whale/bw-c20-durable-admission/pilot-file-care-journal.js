'use strict';

// Cohort journal handler for the native care ledger. It mirrors the observation
// append publication path (pilot-file-obs.js) using the Gate1-approved care wire:
// a prepared intent, a `care_append` publication built from the approved care
// projection, a private checkpoint and a processedTransactions entry. It performs
// no native write and holds no authority; the private care protocol calls it under
// the held baseline cadence.
//
// METERING: this handler increments the shared per-operation cost counters
// (sourceSeed/sourceReads/hash/journal/retainedBytes). The native weight service
// also reads and hashes the whole ledger on every record, so these are
// per-operation counters, NOT a standalone care meter and NOT an O(1) claim.

const fs = require('fs');
const path = require('path');
const { seedCareProjection, appendCareProjection } = require('./pilot-care-projection');
const { CARE_APPEND_OPERATION } = require('./pilot-care-policy');
const {
  canonicalJson, sha256, savePrivateJsonlState, loadPrivateJsonlState,
  writePreparedIntent, removePreparedIntent, appendPublicationRecord, buildPublicationRecord,
  ZERO_DIGEST
} = require('./pilot-file-journal');
const { BlockedStateError, TruncatedSourceError } = require('./file-errors');
const { statSource, seedRawProof, nextRawProof } = require('./pilot-file-proof');

function careRelPath(terrariumId, workflow = 'weight_record') {
  if (workflow === 'weight_record') return `${terrariumId}/care/resident-weights.jsonl`;
  if (workflow === 'length_record') return `${terrariumId}/care/resident-lengths.jsonl`;
  throw new TypeError('Signed native care workflow required');
}

function getOrInitCareState({ fullPath, relPath, stateDir, jsonlStates, costs, publicationsMap }) {
  if (jsonlStates.has(relPath)) return jsonlStates.get(relPath);
  const loaded = loadPrivateJsonlState(stateDir, 'N', relPath);
  if (loaded) {
    if (loaded.category !== 'care') throw new BlockedStateError('Private care state category mismatch');
    const atState = loaded.publicationSequence === '0'
      ? ZERO_DIGEST : publicationsMap.get(loaded.publicationSequence)?.digest;
    if (atState !== loaded.publicationDigest) throw new BlockedStateError('Private care state is ahead of publication history');
    costs.meta.count += 1;
    const currentSize = statSource(fullPath)?.size || 0;
    if (currentSize < loaded.capturedRawSize) {
      throw new TruncatedSourceError(
        `Care source truncated below captured boundary: ${currentSize} < ${loaded.capturedRawSize}`,
        { currentSize, capturedRawSize: loaded.capturedRawSize }
      );
    }
    if (!Array.isArray(loaded.rawSegments)) throw new BlockedStateError('Care raw proof is missing');
    jsonlStates.set(relPath, loaded);
    return loaded;
  }
  if (publicationsMap && [...publicationsMap.values()].some(p => p.root === 'N' && p.path === relPath)) {
    throw new BlockedStateError('Lost care checkpoint requires explicit recovery');
  }
  costs.meta.count += 1;
  let fullBuf = Buffer.alloc(0);
  if (statSource(fullPath)) {
    fullBuf = fs.readFileSync(fullPath);
    costs.sourceSeed.count += 1;
    costs.sourceSeed.bytes += fullBuf.length;
    costs.hash.count += 1;
    costs.hash.bytes += fullBuf.length;
  }
  const seeded = seedCareProjection({ sourceBuf: fullBuf });
  const state = {
    ...seeded.state, rawCarry: Buffer.from(seeded.eofBytes),
    ...seedRawProof(fullPath, fullBuf), publicationSequence: '0', publicationDigest: ZERO_DIGEST
  };
  savePrivateJsonlState(stateDir, 'N', relPath, state);
  jsonlStates.set(relPath, state);
  return state;
}

function writeCareIntent({ intentsDir, operationId, relPath, publicationKind = 'care_append', preSize, plannedBytesHash, requestDigest, incarnation, terrariumId, contextEpoch }) {
  const intent = {
    transactionId: operationId,
    kind: publicationKind,
    state: 'PREPARED',
    root: 'N',
    path: relPath,
    expectedStart: preSize,
    expectedBytesHash: plannedBytesHash,
    requestDigest,
    sourceIncarnation: incarnation,
    basis: { terrariumId, contextEpoch: contextEpoch || null, retainedBoundary: preSize }
  };
  writePreparedIntent(intentsDir, operationId, intent);
  return intent;
}

// Build and durably append the `care_append` publication plus checkpoint and
// processedTransactions entry. `preSize` is the exact pre-write source size.
function publishCareCommitted({
  operationId, relPath, fullPath, preSize, appendedBytes, state, requestDigest, incarnation,
  jsonlStates, stateDir, pubsDir, publicationsMap, processedTransactions, seqState, costs,
  publicationKind = 'care_append'
}) {
  if (state.capturedRawSize !== preSize) throw new BlockedStateError('Care prestate differs from checkpoint boundary');
  const proj = appendCareProjection({ priorState: state, priorEofBytes: state.rawCarry, appendedBytes });
  const finalSize = preSize + appendedBytes.length;
  if (proj.range.to !== String(finalSize)) throw new BlockedStateError('Care projection final size mismatch');
  costs.retainedBytes += proj.projectedBytes.length;
  costs.sourceReads.count += 1;
  costs.sourceReads.bytes += appendedBytes.length;
  costs.hash.count += 1;
  costs.hash.bytes += proj.projectedBytes.length;

  const nextState = {
    ...proj.nextState, rawCarry: Buffer.from(proj.eofBytes),
    ...nextRawProof(fullPath, state, preSize, finalSize, sha256(appendedBytes), appendedBytes[appendedBytes.length - 1])
  };

  const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
  const pubRecord = buildPublicationRecord({
    sequence: nextSeq,
    parentDigest: seqState.lastDigest,
    transactionId: operationId,
    kind: publicationKind,
    ...(publicationKind === 'care_length_append' ? { version: 1 } : {}),
    root: 'N',
    path: relPath,
    sourceIncarnation: incarnation,
    sourceRange: proj.range,
    projectedOperation: {
      kind: CARE_APPEND_OPERATION,
      supersedesEof: proj.range.supersedesEof,
      completeBytes: proj.completeBytes.toString('base64'),
      eofBytes: proj.eofBytes.toString('base64'),
      eofHash: proj.nextState.lastEofFragmentHash
    },
    requestDigest,
    projectedBytes: proj.projectedBytes.toString('base64'),
    hash: sha256(proj.projectedBytes),
    postimage: null,
    tombstone: false
  });

  appendPublicationRecord(pubsDir, pubRecord);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(pubRecord));

  seqState.lastSequence = nextSeq;
  seqState.lastDigest = pubRecord.digest;
  publicationsMap.set(nextSeq, pubRecord);

  const persisted = { ...nextState, publicationSequence: nextSeq, publicationDigest: pubRecord.digest };
  savePrivateJsonlState(stateDir, 'N', relPath, persisted);
  jsonlStates.set(relPath, persisted);

  processedTransactions.set(operationId, {
    transactionId: operationId, kind: publicationKind, path: relPath,
    hash: requestDigest, requestDigest, sequence: nextSeq, digest: pubRecord.digest
  });
  return pubRecord;
}

module.exports = { careRelPath, getOrInitCareState, writeCareIntent, publishCareCommitted, createCareJournalSeam };

// Cohesive cohort-journal seam for one care append: a prepared intent before the
// native write and a care_append publication + checkpoint afterwards.
function createCareJournalSeam({
  tid, operationId, request, roots, stateDir, pubsDir, intentsDir,
  publicationsMap, processedTransactions, seqState, incarnations, costs, jsonlStates, registry, path: pathImpl = path
}) {
  const publicationKind = request.workflow === 'length_record' ? 'care_length_append' : 'care_append';
  const relPath = careRelPath(tid, request.workflow);
  const fullPath = pathImpl.join(roots.N, relPath);
  const requestDigest = sha256(canonicalJson({ kind: publicationKind, path: relPath, operationId, body: request.body }));
  return Object.freeze({
    assertOperationIdAvailable: () => {
      const existing = processedTransactions.get(operationId);
      if (existing && (existing.kind !== publicationKind || existing.requestDigest !== requestDigest)) {
        throw new BlockedStateError('Care operation id reuses a different native/journal transaction kind', {
          category: 'care', reason: 'CARE_OPERATION_ID_CONFLICT'
        });
      }
      return true;
    },
    recordNativeMetrics: snapshot => {
      // Per-operation native IO totals. This preserves the shared cost object and
      // makes the full-ledger read/hash distinct from emitted suffix bytes.
      const meter = Object.freeze({ ...snapshot });
      if (request.workflow === 'length_record') costs.nativeLength = meter;
      else costs.nativeCare = meter;
    },
    onPrepared: ({ preSize, plannedBytesHash }) => {
      const state = getOrInitCareState({ fullPath, relPath, stateDir, jsonlStates, costs, publicationsMap });
      if (state.capturedRawSize !== preSize) throw new BlockedStateError('Care prestate differs from checkpoint boundary');
      writeCareIntent({
        intentsDir, operationId, relPath, publicationKind, preSize, plannedBytesHash, requestDigest,
        incarnation: incarnations.N, terrariumId: tid, contextEpoch: registry.contexts[tid] || null
      });
      costs.journal.count += 1;
    },
    publish: ({ preSize, appendedBytes }) => {
      const state = getOrInitCareState({ fullPath, relPath, stateDir, jsonlStates, costs, publicationsMap });
      const publication = publishCareCommitted({
        operationId, relPath, fullPath, preSize, appendedBytes, state, requestDigest,
        incarnation: incarnations.N, jsonlStates, stateDir, pubsDir, publicationsMap, processedTransactions, seqState, costs,
        publicationKind
      });
      removePreparedIntent(intentsDir, operationId);
      return publication;
    }
  });
}
