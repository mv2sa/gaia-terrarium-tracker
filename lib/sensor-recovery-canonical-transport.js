'use strict';

const crypto = require('crypto');
const {
  B_KEYS,
  canonicalBytes,
  canonicalError,
  decodeFatalUtf8,
  exactKeys,
  HEX64,
  normalizeBindingB,
  normalizeHex,
  normalizeMachineId,
  normalizePositiveSafeInt,
  normalizeSafeInt,
  sha256
} = require('./sensor-recovery-canonical-types');
const {
  REPLAY_REQUEST_ENVELOPE_MAX_BYTES,
  REPLAY_RESPONSE_ENVELOPE_MAX_BYTES,
  REPLAY_BATCH_MAX_BYTES,
  REPLAY_ACK_MAX_BYTES,
  REPLAY_BATCH_MAX_EVENTS,
  ENVELOPE_MAX_BYTES_BY_VERSION
} = require('./sensor-recovery-canonical-constants');
const {
  canonicalRecoveryArtifact,
  parseRecoveryArtifact
} = require('./sensor-recovery-canonical-artifacts');

function lengthPrefixed(buf) {
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64BE(BigInt(buf.length), 0);
  return Buffer.concat([prefix, buf]);
}

function recoverySigningBase(contract_version, operation_id, fresh_credential_id, artifactSha256) {
  return Buffer.concat([
    lengthPrefixed(Buffer.from(contract_version, 'utf8')),
    lengthPrefixed(Buffer.from(operation_id, 'ascii')),
    lengthPrefixed(Buffer.from(fresh_credential_id, 'ascii')),
    lengthPrefixed(Buffer.from(artifactSha256, 'ascii'))
  ]);
}

function constantTimeEqual(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) return false;
  return crypto.timingSafeEqual(Buffer.from(aHex, 'ascii'), Buffer.from(bHex, 'ascii'));
}

function signRecoveryEnvelope({ artifact, signingCredentialId, secretKey, isolatedLoopback = false }) {
  if (!Buffer.isBuffer(secretKey) || secretKey.length !== 32) {
    throw canonicalError('secretKey must be a 32-byte Buffer.');
  }

  let inputArtifact;
  if (artifact && typeof artifact === 'object' && artifact.value && typeof artifact.value === 'object') {
    inputArtifact = artifact.value;
  } else if (typeof artifact === 'string' || Buffer.isBuffer(artifact)) {
    inputArtifact = parseRecoveryArtifact(artifact, { isolatedLoopback }).value;
  } else if (artifact && typeof artifact === 'object' && artifact.contract_version) {
    inputArtifact = artifact;
  } else {
    throw canonicalError('artifact must be a canonical recovery artifact string or object.');
  }

  const canonicalArt = canonicalRecoveryArtifact(inputArtifact, { isolatedLoopback });
  const credentialId = normalizeMachineId(signingCredentialId, 'signingCredentialId');
  if (credentialId !== canonicalArt.value.fresh_credential_id) {
    throw canonicalError('signingCredentialId must match artifact fresh_credential_id.');
  }

  const base = recoverySigningBase(
    canonicalArt.value.contract_version,
    canonicalArt.value.operation_id,
    canonicalArt.value.fresh_credential_id,
    canonicalArt.sha256
  );

  const signature = crypto.createHmac('sha256', secretKey).update(base).digest('hex');

  const value = {
    artifact: canonicalArt.text,
    sha256: canonicalArt.sha256,
    signing_credential_id: credentialId,
    signature
  };
  exactKeys(value, ['artifact', 'sha256', 'signing_credential_id', 'signature'], 'recovery_envelope');

  const rawBytes = canonicalBytes(value);
  const maxEnvelopeBytes = ENVELOPE_MAX_BYTES_BY_VERSION[canonicalArt.value.contract_version];
  if (rawBytes.length > maxEnvelopeBytes) {
    throw canonicalError(`Signed envelope exceeds maximum quota of ${maxEnvelopeBytes} bytes for ${canonicalArt.value.contract_version}.`);
  }

  return {
    value,
    text: rawBytes.toString('utf8'),
    bytes: rawBytes,
    sha256: sha256(rawBytes)
  };
}

function parseRecoveryEnvelope(rawEnvelope, { isolatedLoopback = false, maxBytes = REPLAY_REQUEST_ENVELOPE_MAX_BYTES } = {}) {
  if (rawEnvelope === null || rawEnvelope === undefined) {
    throw canonicalError('Envelope input is required.');
  }

  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > REPLAY_REQUEST_ENVELOPE_MAX_BYTES) {
    throw canonicalError('maxBytes must be a positive safe integer bounded by 2113536 bytes.');
  }

  let text;
  let rawBuf;
  if (Buffer.isBuffer(rawEnvelope)) {
    rawBuf = rawEnvelope;
    text = decodeFatalUtf8(rawEnvelope);
  } else if (typeof rawEnvelope === 'string') {
    text = decodeFatalUtf8(rawEnvelope);
    rawBuf = Buffer.from(rawEnvelope, 'utf8');
  } else if (typeof rawEnvelope === 'object' && !Array.isArray(rawEnvelope)) {
    rawBuf = canonicalBytes(rawEnvelope);
    text = rawBuf.toString('utf8');
  } else {
    throw canonicalError('Envelope input must be a string, Buffer, or object.');
  }

  if (rawBuf.length > maxBytes) {
    throw canonicalError(`Envelope exceeds maximum of ${maxBytes} bytes.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw canonicalError('Envelope is not valid JSON.');
  }

  exactKeys(parsed, ['artifact', 'sha256', 'signing_credential_id', 'signature'], 'envelope');
  const artifactText = parsed.artifact;
  if (typeof artifactText !== 'string') throw canonicalError('artifact must be a string.');

  const canonicalBytesVal = canonicalBytes(parsed);
  if (!canonicalBytesVal.equals(rawBuf)) {
    throw canonicalError('Envelope is not canonical compact JSON.');
  }

  const claimedSha = normalizeHex(parsed.sha256, 64, 'envelope.sha256');
  const claimedSigner = normalizeMachineId(parsed.signing_credential_id, 'envelope.signing_credential_id');
  const claimedSignature = normalizeHex(parsed.signature, 64, 'envelope.signature');

  const recomputedSha = sha256(Buffer.from(artifactText, 'utf8'));
  if (!constantTimeEqual(recomputedSha, claimedSha)) {
    throw canonicalError('Envelope sha256 does not match artifact bytes.');
  }

  const artifact = parseRecoveryArtifact(artifactText, { isolatedLoopback });
  if (claimedSigner !== artifact.value.fresh_credential_id) {
    throw canonicalError('Envelope signing_credential_id does not match payload fresh_credential_id.');
  }

  const expectedEnvelopeQuota = ENVELOPE_MAX_BYTES_BY_VERSION[artifact.value.contract_version];
  if (rawBuf.length > expectedEnvelopeQuota) {
    throw canonicalError(`Envelope exceeds maximum quota of ${expectedEnvelopeQuota} bytes for ${artifact.value.contract_version}.`);
  }

  return {
    envelope: {
      artifact: artifactText,
      sha256: claimedSha,
      signing_credential_id: claimedSigner,
      signature: claimedSignature
    },
    artifact
  };
}

function verifyRecoveryEnvelope(rawEnvelope, { pinnedB, secretKey, isolatedLoopback = false, maxBytes = REPLAY_REQUEST_ENVELOPE_MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(secretKey) || secretKey.length !== 32) {
    throw canonicalError('secretKey must be a 32-byte Buffer.');
  }
  if (!pinnedB || typeof pinnedB !== 'object' || Array.isArray(pinnedB)) {
    throw canonicalError('pinnedB is required.');
  }

  const { envelope, artifact } = parseRecoveryEnvelope(rawEnvelope, { isolatedLoopback, maxBytes });
  const normalizedB = normalizeBindingB(pinnedB, { isolatedLoopback, standalone: true });

  for (const key of B_KEYS) {
    if (artifact.value[key] !== normalizedB[key]) {
      throw canonicalError(`Artifact field ${key} does not match pinned binding.`);
    }
  }

  const base = recoverySigningBase(
    artifact.value.contract_version,
    artifact.value.operation_id,
    artifact.value.fresh_credential_id,
    envelope.sha256
  );
  const expectedSig = crypto.createHmac('sha256', secretKey).update(base).digest('hex');
  if (!constantTimeEqual(expectedSig, envelope.signature)) {
    throw canonicalError('Invalid envelope signature.');
  }

  return { envelope, artifact };
}

function bindRecoveryReplayHeaders({ requestEnvelope, requestEnvelopeBytes = null, sentAtMs, nonce }) {
  const normNonce = normalizeHex(nonce, 64, 'nonce');
  const normTime = normalizeSafeInt(sentAtMs, 'sentAtMs', 0);
  const timestampSeconds = String(Math.floor(normTime / 1000));

  let actualBytes = requestEnvelopeBytes;
  if (actualBytes === null && requestEnvelope && typeof requestEnvelope === 'object' && !Buffer.isBuffer(requestEnvelope)) {
    if (Buffer.isBuffer(requestEnvelope.bytes)) actualBytes = requestEnvelope.bytes;
    else if (Buffer.isBuffer(requestEnvelope.raw)) actualBytes = requestEnvelope.raw;
  }
  if (actualBytes === null && (Buffer.isBuffer(requestEnvelope) || typeof requestEnvelope === 'string')) {
    actualBytes = Buffer.isBuffer(requestEnvelope) ? requestEnvelope : Buffer.from(requestEnvelope, 'utf8');
  }
  if (!Buffer.isBuffer(actualBytes)) {
    throw canonicalError('requestEnvelope actual bytes are required to bind replay headers.');
  }

  const actualSha = sha256(actualBytes);
  if (
    requestEnvelope &&
    typeof requestEnvelope === 'object' &&
    !Buffer.isBuffer(requestEnvelope) &&
    requestEnvelope.sha256 !== undefined &&
    !constantTimeEqual(requestEnvelope.sha256, actualSha)
  ) {
    throw canonicalError('requestEnvelope.sha256 does not match actual transmitted envelope bytes.');
  }

  return {
    'x-tt-body-sha256': actualSha,
    'x-tt-nonce': normNonce,
    'x-tt-timestamp': timestampSeconds
  };
}

function verifyRecoveryReplayHeaders({
  headers,
  requestBytes,
  expectedNonce,
  expectedTimestampSeconds,
  nowSeconds = Math.floor(Date.now() / 1000),
  windowSeconds = 30
}) {
  if (!headers || typeof headers !== 'object') throw canonicalError('Headers object is required.');

  const rawKeys = Object.keys(headers);
  const lowerKeys = rawKeys.map(k => k.toLowerCase());
  if (new Set(lowerKeys).size !== lowerKeys.length) {
    throw canonicalError('Duplicate header with different case.');
  }

  const lowerHeaders = {};
  for (const k of rawKeys) lowerHeaders[k.toLowerCase()] = headers[k];

  const bodyShaHeader = lowerHeaders['x-tt-body-sha256'];
  const nonceHeader = lowerHeaders['x-tt-nonce'];
  const timestampHeader = lowerHeaders['x-tt-timestamp'];

  if (!bodyShaHeader || !nonceHeader || !timestampHeader) {
    throw canonicalError('Missing required recovery replay headers.');
  }

  if (typeof bodyShaHeader !== 'string' || !HEX64.test(bodyShaHeader)) {
    throw canonicalError('Header x-tt-body-sha256 must be a 64-character lowercase hex digest.');
  }

  if (typeof nonceHeader !== 'string' || !HEX64.test(nonceHeader)) {
    throw canonicalError('Header x-tt-nonce must be a 64-character lowercase hex nonce.');
  }

  if (typeof timestampHeader !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(timestampHeader)) {
    throw canonicalError('Header x-tt-timestamp is invalid.');
  }

  const recomputedBodySha = sha256(requestBytes);
  if (!constantTimeEqual(recomputedBodySha, bodyShaHeader)) {
    throw canonicalError('Header x-tt-body-sha256 does not match request envelope bytes.');
  }

  if (!constantTimeEqual(nonceHeader, expectedNonce)) {
    throw canonicalError('Header x-tt-nonce does not match expected attempt nonce.');
  }

  const parsedTimestamp = Number(timestampHeader);
  if (!Number.isSafeInteger(parsedTimestamp) || parsedTimestamp < 0) {
    throw canonicalError('Header x-tt-timestamp is invalid.');
  }

  normalizeSafeInt(nowSeconds, 'nowSeconds', 0);
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 0 || windowSeconds > 30) {
    throw canonicalError('windowSeconds must be an integer between 0 and 30.');
  }

  if (Math.abs(parsedTimestamp - nowSeconds) > windowSeconds) {
    throw canonicalError(`Header x-tt-timestamp is outside the ±${windowSeconds}s freshness window.`);
  }

  if (expectedTimestampSeconds === undefined || expectedTimestampSeconds === null) {
    throw canonicalError('Header x-tt-timestamp artifact correlation is required.');
  }
  if (parsedTimestamp !== expectedTimestampSeconds) {
    throw canonicalError('Header x-tt-timestamp does not match artifact sent_at_ms timestamp.');
  }

  return true;
}

function verifyRecoveryReplayResponse({
  responseBytes,
  expectedRequestSha256 = null,
  expectedBatchBodySha256 = null,
  requestBytes = null,
  batchBytes = null,
  expectedV1AckBodyBytes = null,
  secretKey,
  pinnedB,
  expectedPending = null,
  sharedV1Verifier = null,
  isolatedLoopback = false
}) {
  const verified = verifyRecoveryEnvelope(responseBytes, {
    pinnedB,
    secretKey,
    isolatedLoopback,
    maxBytes: REPLAY_RESPONSE_ENVELOPE_MAX_BYTES
  });

  const payload = verified.artifact.value;
  if (payload.contract_version !== 'bw07-recovery-replay-ack-v1') {
    throw canonicalError('Response artifact must be bw07-recovery-replay-ack-v1.');
  }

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

  return {
    envelope: verified.envelope,
    artifact: verified.artifact,
    ackBytes,
    ackSha256,
    isAuthorized: false,
    cursorPermitted: false
  };
}

function validateReplayCursorProgress({ cursorBefore, cursorAfter, submittedStartingSequences, ackFinalSequence = null, finalCoveredSequence = null }) {
  normalizeSafeInt(cursorBefore, 'cursorBefore', 0);
  normalizeSafeInt(cursorAfter, 'cursorAfter', 0);

  if (cursorAfter <= cursorBefore) {
    throw canonicalError(`cursorAfter (${cursorAfter}) must be strictly greater than cursorBefore (${cursorBefore}) (no empty-batch advancement).`);
  }

  if (!Array.isArray(submittedStartingSequences) || submittedStartingSequences.length === 0) {
    throw canonicalError('submittedStartingSequences must be a non-empty array.');
  }

  for (let i = 0; i < submittedStartingSequences.length; i += 1) {
    const seq = submittedStartingSequences[i];
    normalizeSafeInt(seq, `sequence at index ${i}`, 1);
    if (seq <= cursorBefore) {
      throw canonicalError('Submitted sequences must be strictly greater than cursorBefore.');
    }
    if (i > 0 && seq <= submittedStartingSequences[i - 1]) {
      throw canonicalError('Submitted sequences must be strictly increasing.');
    }
  }

  const expectedCursorAfter = submittedStartingSequences[submittedStartingSequences.length - 1];
  if (cursorAfter !== expectedCursorAfter) {
    throw canonicalError(`cursorAfter must equal the last submitted starting sequence (${expectedCursorAfter}).`);
  }

  if (ackFinalSequence !== null && finalCoveredSequence !== null) {
    normalizeSafeInt(ackFinalSequence, 'ackFinalSequence', 0);
    normalizeSafeInt(finalCoveredSequence, 'finalCoveredSequence', 0);
    if (ackFinalSequence < finalCoveredSequence) {
      throw canonicalError(`ackFinalSequence (${ackFinalSequence}) must cover finalCoveredSequence (${finalCoveredSequence}).`);
    }
  }

  return true;
}

function validateReplayWireQuotas(vBytes, wBytes, aBytes, zBytes) {
  if (!Buffer.isBuffer(vBytes) || !Buffer.isBuffer(wBytes) || !Buffer.isBuffer(aBytes) || !Buffer.isBuffer(zBytes)) {
    throw canonicalError('V, W, A, Z must all be Buffers.');
  }

  if (vBytes.length > REPLAY_BATCH_MAX_BYTES) {
    throw canonicalError(`V bytes exceeds ${REPLAY_BATCH_MAX_BYTES} byte limit.`);
  }
  try {
    const parsedBatch = JSON.parse(vBytes.toString('utf8'));
    if (parsedBatch && Array.isArray(parsedBatch.events) && parsedBatch.events.length > REPLAY_BATCH_MAX_EVENTS) {
      throw canonicalError(`V batch events exceeds ${REPLAY_BATCH_MAX_EVENTS} event limit.`);
    }
  } catch (err) {
    if (err.code === 'SENSOR_RECOVERY_CANONICAL_INVALID') throw err;
  }

  if (wBytes.length > REPLAY_REQUEST_ENVELOPE_MAX_BYTES) {
    throw canonicalError(`W bytes exceeds ${REPLAY_REQUEST_ENVELOPE_MAX_BYTES} byte limit.`);
  }
  if (aBytes.length > REPLAY_ACK_MAX_BYTES) {
    throw canonicalError(`A bytes exceeds ${REPLAY_ACK_MAX_BYTES} byte limit.`);
  }
  if (zBytes.length > REPLAY_RESPONSE_ENVELOPE_MAX_BYTES) {
    throw canonicalError(`Z bytes exceeds ${REPLAY_RESPONSE_ENVELOPE_MAX_BYTES} byte limit.`);
  }
}

function assertReplayPendingCorrelation(expectedPending, recoveryAckPayload, innerAckPayload, isolatedLoopback) {
  if (!expectedPending || typeof expectedPending !== 'object' || Array.isArray(expectedPending)) {
    throw canonicalError('expectedPending context is required for replay wire binding validation.');
  }
  for (const field of ['receipt_sha256', 'nonce', 'batch_id', 'generation_id']) {
    if (typeof expectedPending[field] !== 'string') {
      throw canonicalError(`expectedPending.${field} is required.`);
    }
  }
  for (const field of ['cursor_before', 'cursor_after', 'fence', 'final_sequence']) {
    if (expectedPending[field] === undefined || expectedPending[field] === null) {
      throw canonicalError(`expectedPending.${field} is required.`);
    }
  }
  assertReplayPendingTypes(expectedPending);
  if (!expectedPending.b || typeof expectedPending.b !== 'object' || Array.isArray(expectedPending.b)) {
    throw canonicalError('expectedPending.b current attempt binding is required.');
  }
  const pendingB = normalizeBindingB(expectedPending.b, { standalone: true, isolatedLoopback });
  for (const key of B_KEYS) {
    if (recoveryAckPayload[key] !== pendingB[key]) {
      throw canonicalError(`recovery ACK binding field '${key}' does not match pending current attempt B.`);
    }
  }
  if (typeof innerAckPayload.generation_id !== 'string') {
    throw canonicalError('innerAckPayload.generation_id is required.');
  }
  if (innerAckPayload.fence === undefined || innerAckPayload.fence === null) {
    throw canonicalError('innerAckPayload.fence is required.');
  }
  // The frozen v1 ACK wire body has no `final_sequence`; its coverage field is
  // `committed_through_sequence`. The expected pending context keeps the internal name
  // `final_sequence`, meaning the last batch-covered endpoint (including a gap range end),
  // never a generation seal.
  if (innerAckPayload.committed_through_sequence === undefined || innerAckPayload.committed_through_sequence === null) {
    throw canonicalError('innerAckPayload.committed_through_sequence is required.');
  }
  normalizeMachineId(innerAckPayload.generation_id, 'innerAckPayload.generation_id');
  normalizePositiveSafeInt(innerAckPayload.fence, 'innerAckPayload.fence');
  normalizeSafeInt(innerAckPayload.committed_through_sequence, 'innerAckPayload.committed_through_sequence', 0);

  if (!constantTimeEqual(recoveryAckPayload.receipt_sha256, expectedPending.receipt_sha256)) {
    throw canonicalError('recovery ACK receipt_sha256 does not match pending receipt.');
  }
  if (!constantTimeEqual(recoveryAckPayload.nonce, expectedPending.nonce)) {
    throw canonicalError('recovery ACK nonce does not match pending nonce.');
  }
  if (recoveryAckPayload.cursor_before !== expectedPending.cursor_before) {
    throw canonicalError('recovery ACK cursor_before does not match pending cursor.');
  }
  if (recoveryAckPayload.cursor_after !== expectedPending.cursor_after) {
    throw canonicalError('recovery ACK cursor_after does not match pending cursor.');
  }
  if (recoveryAckPayload.batch_id !== expectedPending.batch_id) {
    throw canonicalError('recovery ACK batch_id does not match pending batch_id.');
  }
  if (innerAckPayload.generation_id !== expectedPending.generation_id) {
    throw canonicalError('inner v1 ACK generation_id does not match pending generation_id.');
  }
  if (innerAckPayload.fence !== expectedPending.fence) {
    throw canonicalError('inner v1 ACK fence does not match pending fence.');
  }
  if (innerAckPayload.committed_through_sequence < expectedPending.final_sequence) {
    throw canonicalError('inner v1 ACK committed_through_sequence does not cover pending final_sequence.');
  }
}

function assertReplayPendingTypes(expectedPending) {
  normalizeHex(expectedPending.receipt_sha256, 64, 'expectedPending.receipt_sha256');
  normalizeHex(expectedPending.nonce, 64, 'expectedPending.nonce');
  normalizeMachineId(expectedPending.batch_id, 'expectedPending.batch_id');
  normalizeMachineId(expectedPending.generation_id, 'expectedPending.generation_id');
  normalizeSafeInt(expectedPending.cursor_before, 'expectedPending.cursor_before', 0);
  normalizeSafeInt(expectedPending.cursor_after, 'expectedPending.cursor_after', 0);
  normalizePositiveSafeInt(expectedPending.fence, 'expectedPending.fence');
  normalizeSafeInt(expectedPending.final_sequence, 'expectedPending.final_sequence', 0);
}

function validateReplayWireBindings({
  vBytes,
  wBytes,
  aBytes,
  zBytes,
  requestHeaders,
  responseHeaders,
  recoveryAckPayload,
  innerAckPayload,
  expectedPending = null,
  sharedV1Verified = false,
  isolatedLoopback = false
}) {
  validateReplayWireQuotas(vBytes, wBytes, aBytes, zBytes);

  if (!requestHeaders || typeof requestHeaders !== 'object') {
    throw canonicalError('requestHeaders is required.');
  }
  if (!responseHeaders || typeof responseHeaders !== 'object') {
    throw canonicalError('responseHeaders is required.');
  }
  if (!recoveryAckPayload || typeof recoveryAckPayload !== 'object') {
    throw canonicalError('recoveryAckPayload is required.');
  }
  if (!innerAckPayload || typeof innerAckPayload !== 'object') {
    throw canonicalError('innerAckPayload is required.');
  }

  // Duplicate case header checks
  const checkCaseHeaders = (hdrs, name) => {
    const keys = Object.keys(hdrs);
    const low = keys.map(k => k.toLowerCase());
    if (new Set(low).size !== low.length) {
      throw canonicalError(`duplicate header with different case in ${name}.`);
    }
    const map = {};
    for (const k of keys) map[k.toLowerCase()] = hdrs[k];
    return map;
  };

  const lowReq = checkCaseHeaders(requestHeaders, 'requestHeaders');
  const lowResp = checkCaseHeaders(responseHeaders, 'responseHeaders');

  const sha_v = sha256(vBytes);
  const sha_w = sha256(wBytes);
  const sha_a = sha256(aBytes);
  const sha_z = sha256(zBytes);

  const reqBodySha = lowReq['x-tt-body-sha256'];
  if (!reqBodySha || !constantTimeEqual(reqBodySha, sha_w)) {
    throw canonicalError(`request X-TT-Body-SHA256 '${reqBodySha}' does not match SHA256(W) '${sha_w}'.`);
  }

  const respAckSha = lowResp['x-tt-ack-body-sha256'];
  if (!respAckSha) {
    throw canonicalError('response X-TT-ACK-Body-SHA256 is required.');
  }
  if (constantTimeEqual(respAckSha, sha_z)) {
    throw canonicalError('response X-TT-ACK-Body-SHA256 matches SHA256(Z); it must match SHA256(A).');
  }
  if (!constantTimeEqual(respAckSha, sha_a)) {
    throw canonicalError(`response X-TT-ACK-Body-SHA256 '${respAckSha}' does not match SHA256(A) '${sha_a}'.`);
  }

  if (!constantTimeEqual(recoveryAckPayload.request_sha256, sha_w)) {
    throw canonicalError(`recovery ACK request_sha256 '${recoveryAckPayload.request_sha256}' does not match SHA256(W) '${sha_w}'.`);
  }
  if (!constantTimeEqual(recoveryAckPayload.batch_body_sha256, sha_v)) {
    throw canonicalError(`recovery ACK batch_body_sha256 '${recoveryAckPayload.batch_body_sha256}' does not match SHA256(V) '${sha_v}'.`);
  }

  if (!constantTimeEqual(innerAckPayload.request_body_sha256, sha_w)) {
    throw canonicalError(`inner v1 ACK request_body_sha256 '${innerAckPayload.request_body_sha256}' does not match SHA256(W) '${sha_w}'.`);
  }

  assertReplayPendingCorrelation(expectedPending, recoveryAckPayload, innerAckPayload, isolatedLoopback);

  const authorized = sharedV1Verified === true;
  return {
    ok: true,
    isAuthorized: authorized,
    cursorPermitted: authorized
  };
}

module.exports = {
  recoverySigningBase,
  signRecoveryEnvelope,
  parseRecoveryEnvelope,
  verifyRecoveryEnvelope,
  bindRecoveryReplayHeaders,
  verifyRecoveryReplayHeaders,
  verifyRecoveryReplayResponse,
  validateReplayCursorProgress,
  validateReplayWireBindings,
  constantTimeEqual
};
