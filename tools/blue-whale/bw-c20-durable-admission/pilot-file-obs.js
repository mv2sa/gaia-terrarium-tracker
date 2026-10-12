'use strict';

const fs = require('fs');
const path = require('path');
const { seedProjection, appendProjection } = require('./file-jsonl');
const {
  canonicalJson,
  sha256,
  savePrivateJsonlState,
  loadPrivateJsonlState,
  writePreparedIntent,
  removePreparedIntent,
  appendPublicationRecord,
  buildPublicationRecord
} = require('./pilot-file-journal');
const {
  BlockedStateError,
  TruncatedSourceError
} = require('./file-errors');
const { statSource, seedRawProof, assertControlledBoundary, verifyRawPrefix, nextRawProof,
  encodePrivateState } = require('./pilot-file-proof');

function getOrInitObservationState({
  fullPath,
  relPath,
  stateDir,
  jsonlStates,
  costs,
  publicationsMap
}) {
  if (jsonlStates.has(relPath)) return jsonlStates.get(relPath);
  const loaded = loadPrivateJsonlState(stateDir, 'N', relPath);
  if (loaded) {
    const atState = loaded.publicationSequence === '0' ? '0'.repeat(64) : publicationsMap.get(loaded.publicationSequence)?.digest;
    if (atState !== loaded.publicationDigest) throw new BlockedStateError('Private observation state is ahead of publication history');
    costs.meta.count += 1;
    const currentSize = statSource(fullPath)?.size || 0;
    if (currentSize < loaded.capturedRawSize) {
      throw new TruncatedSourceError(
        `Observation source truncated below captured boundary: ${currentSize} < ${loaded.capturedRawSize}`,
        { currentSize, capturedRawSize: loaded.capturedRawSize }
      );
    }
    if (!Array.isArray(loaded.rawSegments)) throw new BlockedStateError('Observation raw proof is missing');
    jsonlStates.set(relPath, loaded);
    return loaded;
  }

  if (publicationsMap && [...publicationsMap.values()].some(p => p.root === 'N' && p.path === relPath)) {
    throw new BlockedStateError('Lost observation checkpoint requires explicit recovery');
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

  const seeded = seedProjection({ sourceBuf: fullBuf, category: 'observations' });
  const state = { ...seeded.state, ...seedRawProof(fullPath, fullBuf), publicationSequence: '0', publicationDigest: '0'.repeat(64) };
  savePrivateJsonlState(stateDir, 'N', relPath, state);
  jsonlStates.set(relPath, state);
  return state;
}

function verifyFlushedBytes(fullPath, expectedStart, expectedEnd, expectedBytes, costs) {
  costs.meta.count += 1;
  const flushedStat = fs.statSync(fullPath);
  if (flushedStat.size !== expectedEnd) {
    throw new BlockedStateError(`Flushed observation size mismatch: expected ${expectedEnd}, actual ${flushedStat.size}`);
  }

  const verifyFd = fs.openSync(fullPath, 'r');
  const readBuf = Buffer.alloc(expectedBytes.length);
  let readCount = 0;
  try {
    while (readCount < readBuf.length) {
      const nr = fs.readSync(verifyFd, readBuf, readCount, readBuf.length - readCount, expectedStart + readCount);
      if (nr === 0) break;
      readCount += nr;
    }
  } finally {
    fs.closeSync(verifyFd);
  }
  costs.sourceReads.count += 1;
  costs.sourceReads.bytes += readCount;
  costs.hash.count += 1;
  costs.hash.bytes += readBuf.length;

  if (readCount !== readBuf.length || !readBuf.equals(expectedBytes)) {
    throw new BlockedStateError('Flushed observation bytes mismatch under lock');
  }
}

function recordObservationCommitted({
  ctx,
  fullPath,
  fromOffset,
  expectedEnd,
  state,
  jsonlStates,
  pubsDir,
  stateDir,
  publicationsMap,
  processedTransactions,
  seqState,
  incarnations,
  costs,
  rawHash,
  lastByte,
  intentsDir,
  intent,
  fault = () => {}
}) {
  if (ctx.cohort) require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort, fullPath, ctx.opCap);
  const proj = appendProjection({
    sourcePath: fullPath,
    fromOffset,
    currentSize: expectedEnd,
    rawCarry: state.rawCarry,
    category: 'observations',
    lastEofFragmentHash: state.lastEofFragmentHash
  });

  costs.retainedBytes += proj.projectedBytes.length;
  costs.sourceReads.count += 1;
  costs.sourceReads.bytes += proj.accounting.readBytes;
  costs.hash.count += 1;
  costs.hash.bytes += proj.projectedBytes.length;
  const nextState = { ...proj.nextState, ...nextRawProof(fullPath, state, fromOffset, expectedEnd, rawHash, lastByte) };
  writePreparedIntent(intentsDir, ctx.transactionId, { ...intent, nextState: encodePrivateState(nextState) });

  const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
  const pubFields = {
    sequence: nextSeq,
    parentDigest: seqState.lastDigest,
    transactionId: ctx.transactionId,
    kind: 'observation_append',
    root: 'N',
    path: ctx.relPath,
    sourceIncarnation: incarnations.N,
    sourceRange: proj.range,
    projectedOperation: { kind: 'append-eof-patch', supersedesEof: proj.range.supersedesEof,
      completeBytes: proj.completeBytes.toString('base64'), eofBytes: proj.eofBytes.toString('base64'),
      eofHash: proj.nextState.lastEofFragmentHash },
    requestDigest: ctx.requestDigest || sha256(canonicalJson({ kind: 'observation_append', path: ctx.relPath, record: ctx.record })),
    projectedBytes: proj.projectedBytes.toString('base64'),
    hash: sha256(proj.projectedBytes),
    postimage: null,
    tombstone: false
  };
  if (ctx.isBirth) {
    pubFields.birth = true;
    pubFields.birthCommitment = Object.freeze({
      presence: true,
      commitmentHash: ctx.birthCommitmentHash || (typeof ctx.getBirthCommitmentHash === 'function' ? ctx.getBirthCommitmentHash() : null)
    });
  }
  const pubRecord = buildPublicationRecord(pubFields);
  if (ctx.isBirth) {
    ctx.completeBirth(pubRecord);
    fault('completed-beforepub', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  }

  appendPublicationRecord(pubsDir, pubRecord);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(pubRecord));

  seqState.lastSequence = nextSeq;
  seqState.lastDigest = pubRecord.digest;
  publicationsMap.set(nextSeq, pubRecord);
  if (ctx.isBirth) {
    fault('pub', { transactionId: ctx.transactionId, relPath: ctx.relPath });
    fault('after-publication-before-checkpoint', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  }
  fault('after-committed-before-checkpoint', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  const persisted = {
    ...nextState,
    publicationSequence: nextSeq,
    publicationDigest: pubRecord.digest
  };
  savePrivateJsonlState(stateDir, 'N', ctx.relPath, persisted);
  jsonlStates.set(ctx.relPath, persisted);
  if (ctx.isBirth) fault('after-checkpoint-before-intent-removal', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  const reqHash = pubRecord.requestDigest;
  processedTransactions.set(ctx.transactionId, {
    transactionId: ctx.transactionId,
    kind: 'observation_append',
    path: ctx.relPath,
    hash: reqHash,
    requestDigest: reqHash,
    sequence: nextSeq,
    digest: pubRecord.digest
  });
  return pubRecord;
}

async function handleObsAppendLocked({
  ctx,
  obsDir,
  fileName,
  fn,
  stateDir,
  pubsDir,
  intentsDir,
  publicationsMap,
  processedTransactions,
  jsonlStates,
  seqState,
  incarnations,
  registry,
  costs,
  fault
}) {
  const fullPath = path.join(obsDir, fileName);
  const reqHash = sha256(canonicalJson({ kind: 'observation_append', path: ctx.relPath, record: ctx.record }));
  if (processedTransactions.has(ctx.transactionId)) {
    const existing = processedTransactions.get(ctx.transactionId);
    if (existing.kind === 'observation_append' && existing.path === ctx.relPath && (existing.requestDigest || existing.hash) === reqHash) {
      return { transactionId: ctx.transactionId, sequence: existing.sequence, digest: existing.digest, status: 'COMMITTED', replayed: true };
    }
    throw new BlockedStateError(`Transaction ID "${ctx.transactionId}" conflict: duplicate ID with conflicting input`);
  }

  const state = getOrInitObservationState({ fullPath, relPath: ctx.relPath, stateDir, jsonlStates, costs, publicationsMap });
  costs.meta.count += 1;
  const currentSize = statSource(fullPath)?.size || 0;
  const fromOffset = state.capturedRawSize;
  if (currentSize < fromOffset) throw new TruncatedSourceError('Observation source truncated');
  const { needsSeparator } = assertControlledBoundary(fullPath, state, costs);

  const lineBytes = Buffer.from(JSON.stringify(ctx.record) + '\n', 'utf8');
  const expectedAppendBytes = needsSeparator ? Buffer.concat([Buffer.from('\n'), lineBytes]) : lineBytes;
  const expectedStart = currentSize;
  const expectedEnd = currentSize + expectedAppendBytes.length;
  const expectedBytesHash = sha256(expectedAppendBytes);

  const intent = {
    transactionId: ctx.transactionId,
    kind: 'observation_append',
    state: 'PREPARED',
    root: 'N',
    path: ctx.relPath,
    expectedStart,
    expectedEnd,
    expectedBytesHash,
    requestDigest: reqHash,
    sourceIncarnation: incarnations.N,
    basis: {
      terrariumId: ctx.terrariumId,
      contextEpoch: registry.contexts[ctx.terrariumId] || null,
      retainedBoundary: fromOffset,
      observationState: encodePrivateState(state)
    }
  };

  writePreparedIntent(intentsDir, ctx.transactionId, intent);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(intent));

  fault('before-publish', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  fault('before-native', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  let result;
  try {
    if (ctx.cohort) require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort, fullPath, ctx.opCap);
    result = await fn();
  } catch (nativeErr) {
    costs.meta.count += 1;
    if (ctx.isBirth) throw nativeErr;
    if ((statSource(fullPath)?.size || 0) === currentSize && verifyRawPrefix(fullPath, state, costs)) {
      removePreparedIntent(intentsDir, ctx.transactionId);
      throw nativeErr;
    }
    throw new BlockedStateError('Observation source mutated unexpectedly during rejected append');
  }

  costs.writes.count += 1;
  costs.writes.bytes += expectedAppendBytes.length;
  fault('after-flush-before-committed', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  verifyFlushedBytes(fullPath, expectedStart, expectedEnd, expectedAppendBytes, costs);

  fault('after-append-before-pub', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  fault('append', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  const pubRecord = recordObservationCommitted({
    ctx,
    fullPath,
    fromOffset,
    expectedEnd,
    state,
    jsonlStates,
    pubsDir,
    stateDir,
    publicationsMap,
    processedTransactions,
    seqState,
    incarnations,
    costs,
    rawHash: expectedBytesHash,
    lastByte: expectedAppendBytes[expectedAppendBytes.length - 1],
    intentsDir,
    intent,
    fault
  });

  removePreparedIntent(intentsDir, ctx.transactionId);

  fault('after-checkpoint-before-pending-clear', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  fault('checkpoint', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  fault('pendingclear', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  if (ctx.isBirth && typeof ctx.finishBirth === 'function') {
    ctx.finishBirth(pubRecord);
  }

  fault('after-pending-clear', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  return {
    transactionId: ctx.transactionId,
    sequence: seqState.lastSequence,
    digest: seqState.lastDigest,
    status: 'COMMITTED',
    replayed: false,
    result
  };
}

module.exports = {
  getOrInitObservationState,
  verifyFlushedBytes,
  recordObservationCommitted,
  handleObsAppendLocked
};
