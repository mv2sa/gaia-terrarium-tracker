'use strict';

const fs = require('fs');
const path = require('path');
const { makeProfile } = require('../../../lib/resident-profile-schema');
const {
  canonicalJson,
  sha256,
  writePreparedIntent,
  removePreparedIntent,
  appendPublicationRecord,
  buildPublicationRecord
} = require('./pilot-file-journal');
const {
  CapsExceededError,
  BlockedStateError
} = require('./file-errors');

const CAP_PROFILE_MAX_BYTES = 256 * 1024;

function profileRequestDigest(ctx) {
  return sha256(canonicalJson({ kind: ctx.type === 'put' ? 'profile_put' : 'profile_delete', path: ctx.relPath,
    contextEpoch: ctx.contextEpoch, expectedRevision: ctx.expectedRevision, profile: ctx.profile || null }));
}

function verifyProfileFlushed(fullPath, postimageBytes, costs) {
  costs.meta.count += 1;
  if (!fs.existsSync(fullPath)) {
    throw new BlockedStateError('Flushed profile destination file does not exist');
  }
  const flushedBytes = fs.readFileSync(fullPath);
  costs.sourceReads.count += 1;
  costs.sourceReads.bytes += flushedBytes.length;
  costs.hash.count += 1;
  costs.hash.bytes += flushedBytes.length;
  if (!flushedBytes.equals(postimageBytes)) {
    throw new BlockedStateError('Flushed profile bytes do not match expected postimage');
  }
  costs.retainedBytes += postimageBytes.length;
}

function safeReadPreimage(fullPath, costs) {
  costs.meta.count += 1;
  let bytes = null;
  let revision = null;
  try {
    bytes = fs.readFileSync(fullPath);
    costs.sourceReads.count += 1;
    costs.sourceReads.bytes += bytes.length;
    const doc = JSON.parse(bytes.toString('utf8'));
    revision = doc.revision || null;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const hash = bytes ? sha256(bytes) : null;
  return { bytes, revision, hash };
}

function recordProfilePutCommitted({
  ctx,
  postimageDoc,
  postimageBytes,
  expectedHash,
  incarnations,
  intentsDir,
  pubsDir,
  publicationsMap,
  processedTransactions,
  seqState,
  costs,
  fault
}) {
  if (ctx.cohort) require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort);
  const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
  const pubRecord = buildPublicationRecord({
    sequence: nextSeq,
    parentDigest: seqState.lastDigest,
    transactionId: ctx.transactionId,
    kind: 'profile_put',
    root: 'R',
    path: ctx.relPath,
    sourceIncarnation: incarnations.R,
    sourceRange: null,
    projectedBytes: postimageBytes.toString('base64'),
    hash: expectedHash,
    postimage: postimageDoc,
    requestDigest: profileRequestDigest(ctx),
    tombstone: false
  });

  appendPublicationRecord(pubsDir, pubRecord);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(pubRecord));

  removePreparedIntent(intentsDir, ctx.transactionId);
  seqState.lastSequence = nextSeq;
  seqState.lastDigest = pubRecord.digest;
  publicationsMap.set(nextSeq, pubRecord);

  if (processedTransactions) {
    processedTransactions.set(ctx.transactionId, {
      transactionId: ctx.transactionId,
      kind: 'profile_put',
      path: ctx.relPath,
      hash: expectedHash,
      requestDigest: profileRequestDigest(ctx),
      sequence: nextSeq,
      digest: pubRecord.digest,
      postimage: postimageDoc
    });
  }

  fault('after-committed-before-checkpoint', { transactionId: ctx.transactionId, relPath: ctx.relPath });
}

function recordProfileDeleteCommitted({
  ctx,
  incarnations,
  intentsDir,
  pubsDir,
  publicationsMap,
  processedTransactions,
  seqState,
  costs,
  fault
}) {
  if (ctx.cohort) require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort);
  const nextSeq = String(BigInt(seqState.lastSequence) + 1n);
  const pubRecord = buildPublicationRecord({
    sequence: nextSeq,
    parentDigest: seqState.lastDigest,
    transactionId: ctx.transactionId,
    kind: 'profile_delete',
    root: 'R',
    path: ctx.relPath,
    sourceIncarnation: incarnations.R,
    sourceRange: null,
    projectedBytes: null,
    hash: null,
    postimage: null,
    requestDigest: profileRequestDigest(ctx),
    tombstone: true
  });

  appendPublicationRecord(pubsDir, pubRecord);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(pubRecord));

  removePreparedIntent(intentsDir, ctx.transactionId);
  seqState.lastSequence = nextSeq;
  seqState.lastDigest = pubRecord.digest;
  publicationsMap.set(nextSeq, pubRecord);

  if (processedTransactions) {
    processedTransactions.set(ctx.transactionId, {
      transactionId: ctx.transactionId,
      kind: 'profile_delete',
      path: ctx.relPath,
      hash: null,
      requestDigest: profileRequestDigest(ctx),
      sequence: nextSeq,
      digest: pubRecord.digest,
      postimage: null
    });
  }

  fault('after-committed-before-checkpoint', { transactionId: ctx.transactionId, relPath: ctx.relPath });
}

async function handleProfilePutLocked({
  ctx,
  fn,
  roots,
  incarnations,
  intentsDir,
  pubsDir,
  publicationsMap,
  processedTransactions,
  seqState,
  costs,
  fault
}) {
  if (ctx.cohort) require('./pilot-component-bootstrap').assertAuthenticatedFileWriter(ctx.cohort);
  const fullPath = path.join(roots.R, ctx.relPath);
  const { bytes: preimageBytes, revision: beforeRevision, hash: preimageHash } = safeReadPreimage(fullPath, costs);

  const estimatedSize = Buffer.byteLength(JSON.stringify(ctx.profile || {}));
  if (estimatedSize > CAP_PROFILE_MAX_BYTES) {
    throw new CapsExceededError(`Profile exceeds 256 KiB cap: ${estimatedSize} bytes`);
  }

  const postimageDoc = makeProfile({
    terrariumId: ctx.terrariumId,
    residentId: ctx.residentId,
    story: ctx.profile?.story || '',
    highlights: ctx.profile?.highlights || []
  });
  const postimageBytes = Buffer.from(JSON.stringify(postimageDoc) + '\n', 'utf8');
  if (postimageBytes.length > CAP_PROFILE_MAX_BYTES) {
    throw new CapsExceededError(`Profile exceeds 256 KiB cap: ${postimageBytes.length} bytes`);
  }
  const afterRevision = postimageDoc.revision;
  const expectedHash = sha256(postimageBytes);

  if (processedTransactions?.has(ctx.transactionId)) {
    const existing = processedTransactions.get(ctx.transactionId);
    if (existing.kind === 'profile_put' && existing.path === ctx.relPath && existing.requestDigest === profileRequestDigest(ctx)) {
      return {
        transactionId: ctx.transactionId,
        sequence: existing.sequence,
        digest: existing.digest,
        profile: postimageDoc,
        status: 'COMMITTED',
        replayed: true
      };
    }
    throw new BlockedStateError(`Transaction ID "${ctx.transactionId}" conflict: duplicate ID with conflicting input`);
  }

  const intent = {
    transactionId: ctx.transactionId,
    kind: 'profile_put',
    state: 'PREPARED',
    root: 'R',
    path: ctx.relPath,
    beforeRevision,
    afterRevision,
    expectedPostimageHash: expectedHash,
    requestDigest: profileRequestDigest(ctx),
    sourceIncarnation: incarnations.R,
    basis: {
      terrariumId: ctx.terrariumId,
      residentId: ctx.residentId,
      contextEpoch: ctx.contextEpoch,
      expectedRevision: ctx.expectedRevision,
      preimageHash
    }
  };

  writePreparedIntent(intentsDir, ctx.transactionId, intent);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(intent));

  fault('before-publish', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  fault('before-native', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  let result;
  try {
    result = await fn();
  } catch (nativeErr) {
    costs.meta.count += 1;
    let postBytes = null;
    try { postBytes = fs.readFileSync(fullPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const postHash = postBytes ? sha256(postBytes) : null;
    if (preimageHash === postHash) {
      removePreparedIntent(intentsDir, ctx.transactionId);
      throw nativeErr;
    }
    throw new BlockedStateError('Profile source mutated unexpectedly during rejected operation');
  }

  costs.writes.count += 1;
  costs.writes.bytes += postimageBytes.length;
  fault('after-flush-before-committed', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  verifyProfileFlushed(fullPath, postimageBytes, costs);

  recordProfilePutCommitted({
    ctx,
    postimageDoc,
    postimageBytes,
    expectedHash,
    incarnations,
    intentsDir,
    pubsDir,
    publicationsMap,
    processedTransactions,
    seqState,
    costs,
    fault
  });

  return result;
}

async function handleProfileDeleteLocked({
  ctx,
  fn,
  roots,
  incarnations,
  intentsDir,
  pubsDir,
  publicationsMap,
  processedTransactions,
  seqState,
  costs,
  fault
}) {
  const fullPath = path.join(roots.R, ctx.relPath);
  const { revision: beforeRevision, hash: preimageHash } = safeReadPreimage(fullPath, costs);

  if (processedTransactions?.has(ctx.transactionId)) {
    const existing = processedTransactions.get(ctx.transactionId);
    if (existing.kind === 'profile_delete' && existing.path === ctx.relPath && existing.requestDigest === profileRequestDigest(ctx)) {
      return {
        transactionId: ctx.transactionId,
        sequence: existing.sequence,
        digest: existing.digest,
        result: { deleted: true, revision: null },
        status: 'COMMITTED',
        replayed: true
      };
    }
    throw new BlockedStateError(`Transaction ID "${ctx.transactionId}" conflict: duplicate ID with conflicting input`);
  }

  const intent = {
    transactionId: ctx.transactionId,
    kind: 'profile_delete',
    state: 'PREPARED',
    root: 'R',
    path: ctx.relPath,
    beforeRevision,
    afterRevision: null,
    expectedPostimageHash: null,
    requestDigest: profileRequestDigest(ctx),
    sourceIncarnation: incarnations.R,
    basis: {
      terrariumId: ctx.terrariumId,
      residentId: ctx.residentId,
      contextEpoch: ctx.contextEpoch,
      expectedRevision: ctx.expectedRevision,
      preimageHash
    }
  };

  writePreparedIntent(intentsDir, ctx.transactionId, intent);
  costs.journal.count += 1;
  costs.journal.bytes += Buffer.byteLength(JSON.stringify(intent));

  fault('before-publish', { transactionId: ctx.transactionId, relPath: ctx.relPath });
  fault('before-native', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  let result;
  try {
    result = await fn();
  } catch (nativeErr) {
    costs.meta.count += 1;
    let postBytes = null;
    try { postBytes = fs.readFileSync(fullPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const postHash = postBytes ? sha256(postBytes) : null;
    if (preimageHash === postHash) {
      removePreparedIntent(intentsDir, ctx.transactionId);
      throw nativeErr;
    }
    throw new BlockedStateError('Profile source mutated unexpectedly during rejected delete');
  }

  costs.meta.count += 1;
  fault('after-flush-before-committed', { transactionId: ctx.transactionId, relPath: ctx.relPath });

  costs.meta.count += 1;
  if (fs.existsSync(fullPath)) {
    throw new BlockedStateError('Flushed profile destination still exists after delete');
  }

  recordProfileDeleteCommitted({
    ctx,
    incarnations,
    intentsDir,
    pubsDir,
    publicationsMap,
    processedTransactions,
    seqState,
    costs,
    fault
  });

  return result;
}

module.exports = {
  CAP_PROFILE_MAX_BYTES,
  verifyProfileFlushed,
  handleProfilePutLocked,
  handleProfileDeleteLocked
};
