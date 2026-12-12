'use strict';

const { canonicalError, normalizeHex, normalizeMachineId, normalizeSafeInt, sha256 } = require('./sensor-recovery-canonical-types');

function verifyReplayResponseDigests(payload, { expectedRequestSha256, expectedBatchBodySha256, requestBytes, batchBytes, constantTimeEqual }) {
  // Derive SHA(W) and SHA(V) from bytes directly when provided; never trust wrapper claim alone
  let reqSha = expectedRequestSha256;
  if (requestBytes) {
    const rawReqBuf = Buffer.isBuffer(requestBytes) ? requestBytes : Buffer.from(requestBytes, 'utf8');
    const computedReqSha = sha256(rawReqBuf);
    if (expectedRequestSha256 && expectedRequestSha256 !== computedReqSha) {
      throw canonicalError('expectedRequestSha256 mismatch with requestBytes digest.');
    }
    reqSha = computedReqSha;
  }
  if (!reqSha || !constantTimeEqual(payload.request_sha256, reqSha)) {
    throw canonicalError('Response request_sha256 does not match transmitted request envelope digest.');
  }

  let batchSha = expectedBatchBodySha256;
  if (batchBytes) {
    const rawBatchBuf = Buffer.isBuffer(batchBytes) ? batchBytes : Buffer.from(batchBytes, 'utf8');
    const computedBatchSha = sha256(rawBatchBuf);
    if (expectedBatchBodySha256 && expectedBatchBodySha256 !== computedBatchSha) {
      throw canonicalError('expectedBatchBodySha256 mismatch with batchBytes digest.');
    }
    batchSha = computedBatchSha;
  }
  if (!batchSha || !constantTimeEqual(payload.batch_body_sha256, batchSha)) {
    throw canonicalError('Response batch_body_sha256 does not match submitted batch bytes.');
  }

}

function verifyReplayResponsePendingContext(payload, expectedPending, { constantTimeEqual }) {
  if (!expectedPending || typeof expectedPending !== 'object' || Array.isArray(expectedPending)) {
    throw canonicalError('expectedPending context is required for replay response verification.');
  }
  for (const field of ['receipt_sha256', 'nonce', 'batch_id']) {
    if (typeof expectedPending[field] !== 'string') {
      throw canonicalError(`expectedPending.${field} is required.`);
    }
  }
  for (const field of ['cursor_before', 'cursor_after']) {
    if (expectedPending[field] === undefined || expectedPending[field] === null) {
      throw canonicalError(`expectedPending.${field} is required.`);
    }
  }
  normalizeHex(expectedPending.receipt_sha256, 64, 'expectedPending.receipt_sha256');
  normalizeHex(expectedPending.nonce, 64, 'expectedPending.nonce');
  normalizeMachineId(expectedPending.batch_id, 'expectedPending.batch_id');
  normalizeSafeInt(expectedPending.cursor_before, 'expectedPending.cursor_before', 0);
  normalizeSafeInt(expectedPending.cursor_after, 'expectedPending.cursor_after', 0);
  if (!constantTimeEqual(payload.receipt_sha256, expectedPending.receipt_sha256)) {
    throw canonicalError('Response receipt_sha256 does not match expected pending receipt.');
  }
  if (!constantTimeEqual(payload.nonce, expectedPending.nonce)) {
    throw canonicalError('Response nonce does not match expected attempt nonce.');
  }
  if (payload.batch_id !== expectedPending.batch_id) {
    throw canonicalError('Response batch_id does not match expected pending batch.');
  }
  if (payload.cursor_before !== expectedPending.cursor_before) {
    throw canonicalError('Response cursor does not match expected pending cursor endpoints.');
  }
  if (payload.cursor_after !== expectedPending.cursor_after) {
    throw canonicalError('Response cursor does not match expected pending cursor endpoints.');
  }

}

function verifyReplayResponseAckAndSharedVerifier(payload, { expectedV1AckBodyBytes, sharedV1Verifier }) {
  const ackBytes = Buffer.from(payload.ack_body_hex, 'hex');
  if (expectedV1AckBodyBytes && !ackBytes.equals(expectedV1AckBodyBytes)) {
    throw canonicalError('Response ack_body_hex does not match expected v1 ACK body.');
  }

  const ackSha256 = sha256(ackBytes);

  // Decoded A extraction is NEVER authorizing on its own. Cursor advancement requires the shared
  // validated wire checker (validateReplayWireBindings) with a complete typed pending/current
  // attempt (B, generation, fence, final coverage). A real boolean true here grants nothing.
  if (sharedV1Verifier !== null && sharedV1Verifier !== undefined) {
    if (typeof sharedV1Verifier !== 'function') {
      throw canonicalError('sharedV1Verifier must be a function when provided.');
    }
    const verification = sharedV1Verifier({
      ackBytes,
      ackSha256,
      requestSha256: payload.request_sha256,
      batchBodySha256: payload.batch_body_sha256
    });
    if (verification && typeof verification.then === 'function') {
      throw canonicalError('sharedV1Verifier must be synchronous; unresolved async verification is never authorization.');
    }
  }

  return { ackBytes, ackSha256 };
}

module.exports = { verifyReplayResponseDigests, verifyReplayResponsePendingContext, verifyReplayResponseAckAndSharedVerifier };
