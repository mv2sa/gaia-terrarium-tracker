'use strict';

const nodeFs = require('fs');
const { B_KEYS, sha256 } = require('../sensor-recovery-canonical-types');
const { validateBatch } = require('../sensor-authority-domain');
const { hashSensorPayload } = require('../sensor-authority-canonical');
const {
  REPLAY_BATCH_MAX_BYTES,
  REPLAY_BATCH_MAX_EVENTS,
  REPLAY_REQUEST_ENVELOPE_MAX_BYTES
} = require('../sensor-recovery-canonical-constants');
const {
  canonicalRecoveryArtifact
} = require('../sensor-recovery-canonical-artifacts');
const {
  parseRecoveryEnvelope,
  signRecoveryEnvelope,
  verifyRecoveryEnvelope,
  validateReplayCursorProgress
} = require('../sensor-recovery-canonical-transport');
const {
  buildAck,
  serializeAck,
  signAckHeaders
} = require('../sensor-authority-ack');
const {
  RECOVERY_REPLAY_PATH,
  verifyRecoveryReplayRequest
} = require('../sensor-authority-auth');
const {
  getRecoveryEpoch,
  transitionRecoveryEpoch
} = require('./epoch');
const {
  loadSecretKey
} = require('./attest');
const {
  assertTailReadiness
} = require('./seals');
const {
  consumeRecoveryReplayNonce
} = require('./replay-nonce');
const {
  recordPrefixEvidence,
  assertPrefixEvidenceComplete,
  assertActivationComplete,
  verifyLogicalMetadataParity
} = require('./ledger');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');

function extractBindingB(doc) {
  const b = {};
  for (const k of B_KEYS) {
    b[k] = doc[k];
  }
  return b;
}

// The frozen v1 ACK coverage field is `committed_through_sequence`: the batch's last covered
// sequence endpoint, including a gap marker's range end, never a generation seal. The batch may
// submit explicit event sequences; a gap marker event carries `range_end`, and the covered endpoint
// is the maximum of the last submitted starting sequence and every declared range end.
function committedThroughSequenceForBatch(reqDoc, batch) {
  let covered = reqDoc.cursor_after;
  for (const e of batch.events) {
    const rangeEnd = e.range_end ?? e.rangeEnd ?? e.gap_range_end;
    if (Number.isSafeInteger(rangeEnd) && rangeEnd > covered) {
      covered = rangeEnd;
    }
    if (Number.isSafeInteger(e.sequence) && e.sequence > covered) {
      covered = e.sequence;
    }
  }
  return covered;
}

// Resolves the exact transmitted request envelope bytes W. A signed recovery envelope carries its
// exact bytes in `.bytes`; a raw Buffer/string IS the transmitted bytes. Only a bare object without
// bytes falls back to canonical compact JSON.
function resolveReplayRequestBytes(replayEnvelope) {
  if (Buffer.isBuffer(replayEnvelope)) return replayEnvelope;
  if (typeof replayEnvelope === 'string') return Buffer.from(replayEnvelope, 'utf8');
  if (replayEnvelope && typeof replayEnvelope === 'object') {
    if (Buffer.isBuffer(replayEnvelope.bytes)) return replayEnvelope.bytes;
    if (typeof replayEnvelope.text === 'string') return Buffer.from(replayEnvelope.text, 'utf8');
  }
  return Buffer.from(JSON.stringify(replayEnvelope), 'utf8');
}

function validateReplayRequestEnvelope(r1, replayEnvelope, authDir, fsImpl, isolatedLoopback) {
  const env = (replayEnvelope && typeof replayEnvelope === 'object' && replayEnvelope.value && typeof replayEnvelope.value.artifact === 'string')
    ? replayEnvelope.value
    : replayEnvelope;

  const parsed = parseRecoveryEnvelope(env, {
    isolatedLoopback,
    maxBytes: REPLAY_REQUEST_ENVELOPE_MAX_BYTES
  });

  const reqDoc = parsed.artifact.value;
  if (reqDoc.contract_version !== 'bw07-recovery-replay-request-v1') {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Invalid replay request contract_version: ${reqDoc.contract_version}`,
      400
    );
  }

  const signerCredId = parsed.envelope.signing_credential_id;
  const credRow = r1.prepare(
    'SELECT state, node_id FROM sensor_node_credentials WHERE credential_id = ?'
  ).get(signerCredId);

  if (!credRow || credRow.state !== 'active') {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Credential '${signerCredId}' is not an active fresh-trust credential.`,
      401
    );
  }
  if (credRow.node_id !== reqDoc.node_id) {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Replay credential '${signerCredId}' is not bound to node '${reqDoc.node_id}'.`,
      401
    );
  }

  const secretKey = loadSecretKey(authDir, signerCredId, fsImpl);

  // Verify the envelope signature AND that every B field matches the pinned fresh-trust binding.
  // verifyRecoveryEnvelope re-derives B from the artifact and compares the signed bytes.
  verifyRecoveryEnvelope(env, {
    pinnedB: extractBindingB(reqDoc),
    secretKey,
    isolatedLoopback
  });

  // An exact node/receipt/replay-trust binding: the request must carry the same B as the committed
  // activation and the activation receipt being replayed must already be recorded for this node.
  return { reqDoc, parsed, secretKey };
}

function assertReplayReceiptBinding(r1, reqDoc, secretKey, isolatedLoopback = false) {
  const activation = r1.prepare(
    'SELECT receipt_sha256, receipt_blob FROM sensor_recovery_activations WHERE node_id = ? AND operation_id = ?'
  ).get(reqDoc.node_id, reqDoc.operation_id);
  if (!activation || activation.receipt_sha256 !== reqDoc.receipt_sha256) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay request receipt_sha256 does not match node activation receipt.', 403);
  }
  const verifiedReceipt = verifyRecoveryEnvelope(activation.receipt_blob, {
    pinnedB: extractBindingB(reqDoc),
    secretKey,
    isolatedLoopback
  });
  const receipt = verifiedReceipt.artifact.value;
  if (verifiedReceipt.artifact.sha256 !== activation.receipt_sha256 ||
      receipt.contract_version !== 'bw07-recovery-activation-receipt-v1' ||
      receipt.node_id !== reqDoc.node_id || receipt.operation_id !== reqDoc.operation_id) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Stored activation receipt does not match the replay identity and pinned binding.', 403);
  }
}

function verifySignedReplayRequest(reqDoc, rawRequestBytes, headers, secretKey, now) {
  if (!Buffer.isBuffer(rawRequestBytes) || !headers || typeof headers !== 'object') {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Exact signed replay request bytes and headers are required.', 400);
  }
  const currentTime = typeof now === 'function' ? now : () => Number(now);
  return verifyRecoveryReplayRequest({
    headers,
    rawBody: rawRequestBytes,
    path: RECOVERY_REPLAY_PATH,
    secret: secretKey,
    now: currentTime
  });
}

function assertRequestArtifactBindings(reqDoc, signedFields) {
  if (signedFields.credential_id !== reqDoc.fresh_credential_id ||
      signedFields.node_id !== reqDoc.node_id ||
      signedFields.nonce !== reqDoc.nonce ||
      Number(signedFields.timestamp) !== Math.floor(reqDoc.sent_at_ms / 1000)) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Signed request identity, nonce, or time does not match the replay artifact.', 401);
  }
}

function parseAndValidateReplayBatch(reqDoc, hashPayload = hashSensorPayload) {
  const vBytes = Buffer.from(reqDoc.batch_hex, 'hex');
  if (vBytes.length > REPLAY_BATCH_MAX_BYTES) {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Replay batch payload exceeds quota of ${REPLAY_BATCH_MAX_BYTES} bytes.`,
      413
    );
  }

  let batch;
  try {
    batch = JSON.parse(vBytes.toString('utf8'));
  } catch (_) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay batch_hex is not valid JSON.', 400);
  }

  if (!batch || typeof batch !== 'object' || !Array.isArray(batch.events)) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay batch must contain an events array.', 400);
  }

  if (batch.events.length > REPLAY_BATCH_MAX_EVENTS) {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Replay batch event count ${batch.events.length} exceeds limit of ${REPLAY_BATCH_MAX_EVENTS}.`,
      413
    );
  }

  if (typeof batch.batch_id !== 'string' || !batch.batch_id) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay batch must declare a batch_id.', 400);
  }
  if (batch.node_id !== reqDoc.node_id) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay batch node_id does not match the signed request.', 403);
  }
  if (typeof batch.producer_id !== 'string' || !batch.producer_id ||
      typeof batch.generation_id !== 'string' || !batch.generation_id) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay batch must declare producer_id and generation_id.', 400);
  }

  let validated;
  try {
    validated = validateBatch(batch, hashPayload);
  } catch (error) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, error.message, Number.isInteger(error.status) ? error.status : 400);
  }
  return {
    batch: {
      ...batch,
      terrarium_id: validated.terrariumId,
      label: validated.label,
      producer_id: validated.producerId,
      generation_id: validated.generationId,
      node_id: validated.nodeId,
      fence: validated.fence,
      events: validated.events
    },
    vBytes
  };
}

function verifyBatchAgainstTailSeals(r1, batch) {
  const producerId = batch.producer_id;
  const generationId = batch.generation_id;

  const generation = r1.prepare(
    'SELECT g.fence, g.terrarium_id, g.label, g.purpose, p.node_id FROM sensor_generations g JOIN sensor_producers p ON p.producer_id = g.producer_id WHERE g.producer_id = ? AND g.generation_id = ?'
  ).get(producerId, generationId);
  if (!generation || generation.fence !== batch.fence || generation.terrarium_id !== batch.terrarium_id ||
      generation.label !== batch.label || generation.node_id !== batch.node_id || generation.purpose !== 'capture') {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay batch generation, fence, node, or scope does not match the archived generation.', 403);
  }

  const seal = r1.prepare(
    'SELECT final_sequence FROM sensor_recovery_tail_seals WHERE producer_id = ? AND generation_id = ?'
  ).get(producerId, generationId);

  if (!seal) {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Generation '${generationId}' for producer '${producerId}' has no attested tail seal in R1; replay rejected.`,
      403
    );
  }

  for (const e of batch.events) {
    const eventEnd = e.rangeEnd ?? e.gap_range_end ?? e.sequence;
    if (!Number.isSafeInteger(eventEnd) || eventEnd < e.sequence || eventEnd > seal.final_sequence) {
      throw createR1Error(
        ERROR_CODES.R1_REPLAY_REJECTED,
        `Event interval ${e.sequence}-${eventEnd} exceeds attested tail seal final_sequence ${seal.final_sequence}.`,
        409
      );
    }
  }

  return seal;
}

// Strict prefix-replay dedup: the authoritative identity of an event is its
// (producer_id, generation_id, sequence). An existing identical identity adds zero rows; a different
// payload under an already-present physical identity is a conflict and rejects. This is what makes
// prefix replay idempotent without resurrecting premap-excluded identities (their physical rows
// remain present and are excluded only by the R1 canonical view, never deleted or re-added).
function assertNoConflictingReplayIdentity(r1, producerId, generationId, event) {
  const existing = r1.prepare(
    'SELECT payload_hash, event_type FROM sensor_events WHERE producer_id = ? AND generation_id = ? AND sequence = ?'
  ).get(producerId, generationId, event.sequence);
  if (!existing) return false;
  const payloadHash = typeof event.payload_hash === 'string' ? event.payload_hash : null;
  const eventType = event.event_type || 'reading';
  if (existing.payload_hash !== payloadHash || existing.event_type !== eventType) {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Replay event ${producerId}/${generationId}#${event.sequence} conflicts with an existing physical identity; refusing to overwrite.`,
      409
    );
  }
  if (eventType === 'gap_marker') {
    const gap = r1.prepare(
      'SELECT range_end, reason FROM sensor_gap_markers WHERE producer_id = ? AND generation_id = ? AND sequence = ?'
    ).get(producerId, generationId, event.sequence);
    if (!gap || gap.range_end !== (event.rangeEnd ?? event.gap_range_end) || gap.reason !== event.gap_reason) {
      throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Replay gap identity conflicts with the stored gap interval.', 409);
    }
  }
  return true;
}

function ingestReplayEvents(r1, batch) {
  const producerId = batch.producer_id;
  const generationId = batch.generation_id;

  // A replayed event must reference a real materialized generation revision binding. Falling back to
  // an invented revision ID would either fail closed or, worse, silently ignore the row; resolve the
  // generation's exact config/calibration revisions and refuse when the binding is absent.
  const genRev = r1.prepare(
    'SELECT r.config_revision_id, r.calibration_revision_id, g.terrarium_id, g.label FROM sensor_generation_revisions r JOIN sensor_generations g ON g.producer_id = r.producer_id AND g.generation_id = r.generation_id WHERE r.producer_id = ? AND r.generation_id = ?'
  ).get(producerId, generationId);
  if (!genRev) {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Replay generation ${producerId}/${generationId} has no materialized revision binding; refusing to invent revisions.`,
      409
    );
  }
  for (const event of batch.events) {
    if (event.config_revision_id !== genRev.config_revision_id ||
        event.calibration_revision_id !== genRev.calibration_revision_id) {
      throw createR1Error(
        ERROR_CODES.R1_REPLAY_REJECTED,
        `Replay event ${producerId}/${generationId}#${event.sequence} revision IDs do not match the materialized generation binding.`,
        409
      );
    }
  }

  const prePhysical = r1.prepare('SELECT count(*) c FROM sensor_events').get().c;
  const preCanonical = r1.prepare('SELECT count(*) c FROM sensor_canonical_events').get().c;

  const insertEvent = r1.prepare(
    'INSERT OR IGNORE INTO sensor_events (producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );

  let inserted = 0;
  r1.transaction(() => {
    for (const e of batch.events) {
      if (assertNoConflictingReplayIdentity(r1, producerId, generationId, e)) {
        continue;
      }
      const info = insertEvent.run(
        producerId,
        generationId,
        e.sequence,
        e.payload_hash,
        e.event_type || 'reading',
        e.terrarium_id || batch.terrarium_id || genRev.terrarium_id,
        e.label || batch.label || genRev.label,
        genRev.config_revision_id,
        genRev.calibration_revision_id,
        e.observed_at_utc || new Date().toISOString(),
        e.original_timestamp || new Date().toISOString(),
        e.source_timezone || 'UTC',
        e.received_at_utc || new Date().toISOString(),
        e.raw_value ?? null,
        e.raw_unit ?? null,
        e.calibrated_value ?? null,
        e.calibrated_unit ?? null,
        e.heater_state ?? null,
        e.heater_reason ?? null
      );
      inserted += info.changes;
      if (info.changes && e.event_type === 'gap_marker') {
        r1.prepare(
          'INSERT INTO sensor_gap_markers (producer_id, generation_id, sequence, range_end, reason) VALUES (?, ?, ?, ?, ?)'
        ).run(producerId, generationId, e.sequence, e.rangeEnd, e.gap_reason);
      }
    }
  })();

  const postPhysical = r1.prepare('SELECT count(*) c FROM sensor_events').get().c;
  const postCanonical = r1.prepare('SELECT count(*) c FROM sensor_canonical_events').get().c;

  return {
    inserted,
    newPhysicalRows: postPhysical - prePhysical,
    newCanonicalRows: postCanonical - preCanonical
  };
}

function buildReplayAck(reqDoc, batch, vBytes, rawRequestBytes, secretKey, ts, isolatedLoopback) {
  const reqSha = sha256(rawRequestBytes);
  const batchSha = sha256(vBytes);

  // The inner v1 ACK body is produced by the single shared frozen codec, so a recovery ACK is
  // byte-for-byte the same nine-key body the production ingest plane emits. The recovery envelope
  // wraps these exact bytes in `ack_body_hex`; the shared frozen keys carry no `final_sequence` and
  // no `events`.
  const innerAck = buildAck({
    batchId: batch.batch_id,
    committedThroughSequence: committedThroughSequenceForBatch(reqDoc, batch),
    fence: batch.fence,
    generationId: batch.generation_id,
    nodeId: batch.node_id,
    requestBodySha256: reqSha,
    requestCredentialId: reqDoc.fresh_credential_id,
    signingCredentialId: reqDoc.fresh_credential_id
  });
  const innerAckBytes = serializeAck(innerAck);

  const ackDoc = {
    contract_version: 'bw07-recovery-replay-ack-v1',
    recovery_id: reqDoc.recovery_id,
    recovery_root_id: reqDoc.recovery_root_id,
    installation_id: reqDoc.installation_id,
    archive_sha256: reqDoc.archive_sha256,
    dla_root_sha256: reqDoc.dla_root_sha256,
    owner_input_sha256: reqDoc.owner_input_sha256,
    endpoint: reqDoc.endpoint,
    node_id: reqDoc.node_id,
    fresh_credential_id: reqDoc.fresh_credential_id,
    operation_id: reqDoc.operation_id,
    state: 'accepted',
    nonce: reqDoc.nonce,
    request_sha256: reqSha,
    receipt_sha256: reqDoc.receipt_sha256,
    cursor_before: reqDoc.cursor_before,
    cursor_after: reqDoc.cursor_after,
    batch_id: batch.batch_id,
    batch_body_sha256: batchSha,
    ack_body_hex: innerAckBytes.toString('hex')
  };

  const ackArtifact = canonicalRecoveryArtifact(ackDoc, { isolatedLoopback });
  const ackEnvelope = signRecoveryEnvelope({
    artifact: ackArtifact,
    signingCredentialId: reqDoc.fresh_credential_id,
    secretKey,
    isolatedLoopback
  });

  return { ackArtifact, ackEnvelope: ackEnvelope.value, innerAck, innerAckBytes };
}

function admitRecoveryReplay(options = {}) {
  const {
    r1,
    authDir,
    replayEnvelope,
    requestHeaders,
    now = Date.now,
    hashPayload = hashSensorPayload,
    fs: fsImpl = nodeFs,
    isolatedLoopback = false
  } = options;

  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to admitRecoveryReplay.', 400);
  }

  const epoch = getRecoveryEpoch(r1);
  if (!epoch || epoch.phase !== 'activated') {
    throw createR1Error(
      ERROR_CODES.R1_REPLAY_REJECTED,
      `Recovery replay is only admitted while recovery epoch is 'activated', current phase is '${epoch ? epoch.phase : 'uninitialized'}'.`,
      403
    );
  }

  const { reqDoc, secretKey } = validateReplayRequestEnvelope(r1, replayEnvelope, authDir, fsImpl, isolatedLoopback);
  const rawReqBytes = resolveReplayRequestBytes(replayEnvelope);
  const signedRequest = verifySignedReplayRequest(reqDoc, rawReqBytes, requestHeaders, secretKey, now);

  // Durable nonce consumption happens immediately after the signature authenticates the request and
  // strictly BEFORE any semantic parsing/rejection, so a hostile pending body cannot reuse a nonce
  // that was already spent. This never touches ordinary production nonce state.
  consumeRecoveryReplayNonce(r1, {
    credentialId: reqDoc.fresh_credential_id,
    nodeId: reqDoc.node_id,
    nonce: signedRequest.nonce,
    timestampSeconds: Number(signedRequest.fields.timestamp),
    now
  });

  // These are semantic bindings: after the signature is authenticated, consume its nonce first,
  // then refuse a request whose common signed envelope disagrees with the pinned recovery artifact.
  assertRequestArtifactBindings(reqDoc, signedRequest.fields);
  assertReplayReceiptBinding(r1, reqDoc, secretKey, isolatedLoopback);

  const { batch, vBytes } = parseAndValidateReplayBatch(reqDoc, hashPayload);
  if (batch.batch_id !== signedRequest.fields.batch_id ||
      batch.generation_id !== signedRequest.fields.generation_id ||
      String(batch.fence) !== signedRequest.fields.fence) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Signed request batch, generation, or fence does not match the replay batch.', 401);
  }

  verifyBatchAgainstTailSeals(r1, batch);

  const sequences = batch.events.map(e => e.sequence);
  validateReplayCursorProgress({
    cursorBefore: reqDoc.cursor_before,
    cursorAfter: reqDoc.cursor_after,
    submittedStartingSequences: sequences
  });

  const ts = typeof now === 'function' ? now() : Number(now);
  const ingest = ingestReplayEvents(r1, batch);
  r1.transaction(() => recordPrefixEvidence(r1, batch))();

  const { ackArtifact, ackEnvelope } = buildReplayAck(
    reqDoc,
    batch,
    vBytes,
    rawReqBytes,
    secretKey,
    ts,
    isolatedLoopback
  );
  const ackHeaders = signAckHeaders({
    ackBytes: ackArtifact.bytes && Buffer.from(ackArtifact.value.ack_body_hex, 'hex'),
    ack: JSON.parse(Buffer.from(ackArtifact.value.ack_body_hex, 'hex').toString('utf8')),
    path: RECOVERY_REPLAY_PATH,
    signerCredentialId: reqDoc.fresh_credential_id,
    signerSecret: secretKey
  });

  return Object.freeze({
    success: true,
    ackEnvelope,
    ackArtifact: ackArtifact.value,
    ackBytes: Buffer.from(ackArtifact.value.ack_body_hex, 'hex'),
    ackHeaders,
    newPhysicalRows: ingest.newPhysicalRows,
    newCanonicalRows: ingest.newCanonicalRows
  });
}

function markReady(options = {}) {
  const {
    r1,
    dla,
    now = Date.now,
    isolatedLoopback = false
  } = options;

  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to markReady.', 400);
  }

  const current = getRecoveryEpoch(r1);
  if (!current || (current.phase !== 'activated' && current.phase !== 'ready')) {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, `Cannot mark recovery ready from phase '${current ? current.phase : 'uninitialized'}'.`, 409);
  }
  // READY is the conjunction of complete expected-node activation, the exact retained physical
  // prefix replay proof, per-seal gap-aware tail coverage, and real DLA↔R1 logical metadata parity.
  assertActivationComplete(r1, { isolatedLoopback });
  assertPrefixEvidenceComplete(r1);
  assertTailReadiness(r1, { requireSeals: true });
  const logical = verifyLogicalMetadataParity(r1, dla);
  const oldProof = r1.prepare('SELECT dla_sha256,r1_sha256 FROM sensor_recovery_logical_evidence WHERE singleton=1').get();
  if (oldProof && (oldProof.dla_sha256 !== logical.dlaSha256 || oldProof.r1_sha256 !== logical.r1Sha256)) {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Logical metadata retry diverges from durable parity evidence.', 409);
  }

  let epoch;
  r1.transaction(() => {
    if (!oldProof) {
      const ts = typeof now === 'function' ? now() : Number(now);
      if (!Number.isSafeInteger(ts) || ts < 0) throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Readiness clock is invalid.', 400);
      r1.prepare('INSERT INTO sensor_recovery_logical_evidence (singleton,dla_sha256,r1_sha256,verified_at_ms) VALUES (1,?,?,?)')
        .run(logical.dlaSha256, logical.r1Sha256, ts);
    }
    epoch = transitionRecoveryEpoch(r1, 'ready', { now });
  })();
  return Object.freeze({
    ready: true,
    epoch
  });
}

module.exports = {
  committedThroughSequenceForBatch,
  resolveReplayRequestBytes,
  verifySignedReplayRequest,
  assertRequestArtifactBindings,
  assertReplayReceiptBinding,
  validateReplayRequestEnvelope,
  parseAndValidateReplayBatch,
  assertNoConflictingReplayIdentity,
  verifyBatchAgainstTailSeals,
  ingestReplayEvents,
  admitRecoveryReplay,
  markReady
};
