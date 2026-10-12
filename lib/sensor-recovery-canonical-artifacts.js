'use strict';

const {
  ASSIGNMENTS_MAX_COUNT,
  B_KEYS,
  canonicalBytes,
  canonicalError,
  decodeFatalUtf8,
  exactKeys,
  historicalSealCompare,
  HISTORICAL_SEALS_MAX_COUNT,
  normalizeActiveObservation,
  normalizeApprovedScope,
  normalizeBindingB,
  normalizeByteHex,
  normalizeHex,
  normalizeMachineId,
  normalizeMaximumFence,
  normalizePointer,
  normalizeSafeInt,
  normalizeTailSeal,
  normalizeUuid,
  PAIR_DEADLINE_MS,
  scopeCompare,
  sha256
} = require('./sensor-recovery-canonical-types');
const {
  ARTIFACT_VERSIONS,
  ARTIFACT_SUFFIX_KEYS,
  REPLAY_REQUEST_ENVELOPE_MAX_BYTES,
  REPLAY_BATCH_MAX_BYTES,
  REPLAY_ACK_MAX_BYTES,
  REPLAY_BATCH_MAX_EVENTS,
  ENVELOPE_MAX_BYTES_BY_VERSION
} = require('./sensor-recovery-canonical-constants');

function normalizePointersArray(input, name, { maxCount = ASSIGNMENTS_MAX_COUNT, kind = 'current', allowEmpty = false } = {}) {
  if (!Array.isArray(input)) throw canonicalError(`${name} must be an array.`);
  if (!allowEmpty && input.length === 0) throw canonicalError(`${name} array must not be empty.`);
  if (input.length > maxCount) throw canonicalError(`${name} exceeds maximum of ${maxCount} pointers.`);
  const normalized = input.map(p => normalizePointer(p, { kind })).sort(scopeCompare);
  const seenScopes = new Set();
  const seenProdGen = new Set();
  const seenChannels = new Set();
  for (let i = 0; i < normalized.length; i += 1) {
    const scopeKey = `${normalized[i].terrarium_id}\0${normalized[i].label}`;
    const prodGenKey = `${normalized[i].producer_id}\0${normalized[i].generation_id}`;
    if (seenScopes.has(scopeKey)) throw canonicalError(`${name} contains duplicate scope.`);
    if (seenProdGen.has(prodGenKey)) throw canonicalError(`${name} contains duplicate producer/generation identity.`);
    seenScopes.add(scopeKey);
    seenProdGen.add(prodGenKey);
    if (kind === 'current') {
      const channel = normalized[i]._channel;
      if (seenChannels.has(channel)) {
        throw canonicalError(`${name} contains duplicate physical channel.`);
      }
      seenChannels.add(channel);
    }
  }
  return normalized;
}

function normalizeHistoricalSealsArray(input, name, { maxCount = HISTORICAL_SEALS_MAX_COUNT } = {}) {
  if (!Array.isArray(input)) throw canonicalError(`${name} must be an array.`);
  if (input.length > maxCount) throw canonicalError(`${name} exceeds maximum of ${maxCount} historical seals.`);
  const normalized = input.map(normalizeTailSeal).sort(historicalSealCompare);
  const seenProdGen = new Set();
  for (let i = 0; i < normalized.length; i += 1) {
    const prodGenKey = `${normalized[i].pointer.producer_id}\0${normalized[i].pointer.generation_id}`;
    if (seenProdGen.has(prodGenKey)) {
      throw canonicalError(`${name} contains duplicate producer/generation identity.`);
    }
    seenProdGen.add(prodGenKey);
  }
  return normalized;
}

function canonicalRecoveryArtifact(input, { isolatedLoopback = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw canonicalError('Artifact must be a JSON object.');
  }
  const version = input.contract_version;
  if (!ARTIFACT_VERSIONS.includes(version)) {
    throw canonicalError(`Unsupported recovery artifact version: ${version}`);
  }

  const expectedSuffix = ARTIFACT_SUFFIX_KEYS[version];
  const expectedKeys = ['contract_version', ...B_KEYS, ...expectedSuffix];
  exactKeys(input, expectedKeys, version);

  const bindingB = normalizeBindingB(input, { isolatedLoopback, standalone: false });
  const normalized = {
    contract_version: version,
    ...bindingB
  };

  const maxPayloadBytes = ENVELOPE_MAX_BYTES_BY_VERSION[version];
  if (version === 'bw07-recovery-pair-v1' || version === 'bw07-recovery-attestation-v1' || version === 'bw07-recovery-authorization-v1') {
    normalizePreparationPayload(input, normalized);
  } else if (version === 'bw07-recovery-activation-receipt-v1' || version === 'bw07-recovery-activation-ack-v1') {
    normalizeActivationPayload(input, normalized);
  } else {
    normalizeReplayPayload(input, normalized);
  }

  const rawBytes = Buffer.concat([canonicalBytes(normalized), Buffer.from('\n', 'ascii')]);
  if (rawBytes.length > maxPayloadBytes) {
    throw canonicalError(`Artifact exceeds maximum quota of ${maxPayloadBytes} bytes.`);
  }

  const text = rawBytes.toString('utf8');
  return {
    value: normalized,
    text,
    bytes: rawBytes,
    sha256: sha256(rawBytes)
  };
}

function normalizePreparationPayload(input, normalized) {
  const version = input.contract_version;
  if (version === 'bw07-recovery-pair-v1') {
    if (input.state !== 'prepared') throw canonicalError('pair state must be prepared.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const issued_at_ms = normalizeSafeInt(input.issued_at_ms, 'issued_at_ms', 0);
    const expires_at_ms = normalizeSafeInt(input.expires_at_ms, 'expires_at_ms', issued_at_ms);
    if (expires_at_ms !== issued_at_ms + PAIR_DEADLINE_MS) {
      throw canonicalError('pair expires_at_ms must be exactly issued_at_ms + 900000.');
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw canonicalError('pair scopes array must not be empty.');
    }
    if (input.scopes.length > ASSIGNMENTS_MAX_COUNT) {
      throw canonicalError(`pair scopes exceeds maximum of ${ASSIGNMENTS_MAX_COUNT} scopes.`);
    }
    const scopes = input.scopes.map(scope => {
      const normalizedScope = normalizeApprovedScope(scope);
      delete normalizedScope._channel;
      return normalizedScope;
    }).sort(scopeCompare);
    for (let i = 1; i < scopes.length; i += 1) {
      if (scopeCompare(scopes[i - 1], scopes[i]) === 0) {
        throw canonicalError('Duplicate approved scope in pair artifact.');
      }
    }
    Object.assign(normalized, {
      state: 'prepared',
      nonce,
      issued_at_ms,
      expires_at_ms,
      scopes
    });
  } else if (version === 'bw07-recovery-attestation-v1') {
    if (input.state !== 'attested') throw canonicalError('attestation state must be attested.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const pair_sha256 = normalizeHex(input.pair_sha256, 64, 'pair_sha256');
    const challenge_nonce = normalizeHex(input.challenge_nonce, 64, 'challenge_nonce');
    if (!Array.isArray(input.active_assignments) || input.active_assignments.length === 0) {
      throw canonicalError('active_assignments array must not be empty.');
    }
    if (input.active_assignments.length > ASSIGNMENTS_MAX_COUNT) throw canonicalError('active_assignments exceeds 8.');
    const active_assignments = input.active_assignments.map(normalizeActiveObservation).sort((a, b) => scopeCompare(a.pointer, b.pointer));
    const seenScopes = new Set();
    const seenProdGen = new Set();
    const seenChannels = new Set();
    for (const a of active_assignments) {
      const sKey = `${a.pointer.terrarium_id}\0${a.pointer.label}`;
      const pKey = `${a.pointer.producer_id}\0${a.pointer.generation_id}`;
      if (seenScopes.has(sKey)) throw canonicalError('Duplicate scope in active_assignments.');
      if (seenProdGen.has(pKey)) throw canonicalError('Duplicate producer/generation in active_assignments.');
      seenScopes.add(sKey);
      seenProdGen.add(pKey);
      const channel = a.pointer._channel;
      if (seenChannels.has(channel)) {
        throw canonicalError('Duplicate physical channel in active_assignments.');
      }
      seenChannels.add(channel);
    }
    const historical_seals = normalizeHistoricalSealsArray(input.historical_seals, 'historical_seals', { allowEmpty: true });
    if (!Array.isArray(input.max_known_fences) || input.max_known_fences.length === 0) {
      throw canonicalError('max_known_fences must be a non-empty array.');
    }
    const max_known_fences = input.max_known_fences.map(normalizeMaximumFence).sort(scopeCompare);
    for (let i = 1; i < max_known_fences.length; i += 1) {
      if (scopeCompare(max_known_fences[i - 1], max_known_fences[i]) === 0) {
        throw canonicalError('Duplicate scope in max_known_fences.');
      }
    }
    const local_sample_high_water = normalizeSafeInt(input.local_sample_high_water, 'local_sample_high_water', 0);
    Object.assign(normalized, {
      state: 'attested',
      nonce,
      pair_sha256,
      challenge_nonce,
      active_assignments,
      historical_seals,
      max_known_fences,
      local_sample_high_water
    });
  } else {
    if (input.state !== 'staged') throw canonicalError('authorization state must be staged.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const pair_sha256 = normalizeHex(input.pair_sha256, 64, 'pair_sha256');
    const attestation_sha256 = normalizeHex(input.attestation_sha256, 64, 'attestation_sha256');
    const issued_at_ms = normalizeSafeInt(input.issued_at_ms, 'issued_at_ms', 0);
    const expires_at_ms = normalizeSafeInt(input.expires_at_ms, 'expires_at_ms', issued_at_ms);
    const old_assignments = normalizePointersArray(input.old_assignments, 'old_assignments', { kind: 'current', allowEmpty: true });
    const new_assignments = normalizePointersArray(input.new_assignments, 'new_assignments', { kind: 'current', allowEmpty: false });
    for (const p of new_assignments) {
      normalizeUuid(p.generation_id, 'new_assignments generation_id');
    }
    const historical_seals = normalizeHistoricalSealsArray(input.historical_seals, 'historical_seals', { allowEmpty: true });
    Object.assign(normalized, {
      state: 'staged',
      nonce,
      pair_sha256,
      attestation_sha256,
      issued_at_ms,
      expires_at_ms,
      old_assignments,
      new_assignments,
      historical_seals
    });
  }
}

function normalizeActivationPayload(input, normalized) {
  if (input.contract_version === 'bw07-recovery-activation-receipt-v1') {
    if (input.state !== 'switched') throw canonicalError('receipt state must be switched.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const pair_sha256 = normalizeHex(input.pair_sha256, 64, 'pair_sha256');
    const attestation_sha256 = normalizeHex(input.attestation_sha256, 64, 'attestation_sha256');
    const authorization_sha256 = normalizeHex(input.authorization_sha256, 64, 'authorization_sha256');
    const old_seals = normalizeHistoricalSealsArray(input.old_seals, 'old_seals', { allowEmpty: true });
    const new_assignments = normalizePointersArray(input.new_assignments, 'new_assignments', { kind: 'current', allowEmpty: false });
    const active_map_sha256 = normalizeHex(input.active_map_sha256, 64, 'active_map_sha256');
    const transport_binding_sha256 = normalizeHex(input.transport_binding_sha256, 64, 'transport_binding_sha256');
    const local_sample_high_water = normalizeSafeInt(input.local_sample_high_water, 'local_sample_high_water', 0);
    const switch_record_sha256 = normalizeHex(input.switch_record_sha256, 64, 'switch_record_sha256');
    Object.assign(normalized, {
      state: 'switched',
      nonce,
      pair_sha256,
      attestation_sha256,
      authorization_sha256,
      old_seals,
      new_assignments,
      active_map_sha256,
      transport_binding_sha256,
      local_sample_high_water,
      switch_record_sha256
    });
  } else {
    if (input.state !== 'activated') throw canonicalError('activation ack state must be activated.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const authorization_sha256 = normalizeHex(input.authorization_sha256, 64, 'authorization_sha256');
    const receipt_sha256 = normalizeHex(input.receipt_sha256, 64, 'receipt_sha256');
    const active_map_sha256 = normalizeHex(input.active_map_sha256, 64, 'active_map_sha256');
    const transport_binding_sha256 = normalizeHex(input.transport_binding_sha256, 64, 'transport_binding_sha256');
    Object.assign(normalized, {
      state: 'activated',
      nonce,
      authorization_sha256,
      receipt_sha256,
      active_map_sha256,
      transport_binding_sha256
    });
  }
}

function normalizeReplayPayload(input, normalized) {
  if (input.contract_version === 'bw07-recovery-replay-request-v1') {
    if (input.state !== 'replay') throw canonicalError('replay request state must be replay.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const sent_at_ms = normalizeSafeInt(input.sent_at_ms, 'sent_at_ms', 0);
    const receipt_sha256 = normalizeHex(input.receipt_sha256, 64, 'receipt_sha256');
    const cursor_before = normalizeSafeInt(input.cursor_before, 'cursor_before', 0);
    const cursor_after = normalizeSafeInt(input.cursor_after, 'cursor_after', cursor_before);
    const batch_hex = normalizeByteHex(input.batch_hex, 'batch_hex');
    const batchBytes = Buffer.from(batch_hex, 'hex');
    if (batchBytes.length > REPLAY_BATCH_MAX_BYTES) {
      throw canonicalError('batch_hex decoded size exceeds 1 MiB.');
    }
    try {
      const parsedBatch = JSON.parse(batchBytes.toString('utf8'));
      if (parsedBatch && Array.isArray(parsedBatch.events) && parsedBatch.events.length > REPLAY_BATCH_MAX_EVENTS) {
        throw canonicalError(`batch_hex exceeds maximum of ${REPLAY_BATCH_MAX_EVENTS} events.`);
      }
    } catch (err) {
      if (err.code === 'SENSOR_RECOVERY_CANONICAL_INVALID') throw err;
    }
    Object.assign(normalized, {
      state: 'replay',
      nonce,
      sent_at_ms,
      receipt_sha256,
      cursor_before,
      cursor_after,
      batch_hex
    });
  } else {
    if (input.state !== 'accepted') throw canonicalError('replay ack state must be accepted.');
    const nonce = normalizeHex(input.nonce, 64, 'nonce');
    const request_sha256 = normalizeHex(input.request_sha256, 64, 'request_sha256');
    const receipt_sha256 = normalizeHex(input.receipt_sha256, 64, 'receipt_sha256');
    const cursor_before = normalizeSafeInt(input.cursor_before, 'cursor_before', 0);
    const cursor_after = normalizeSafeInt(input.cursor_after, 'cursor_after', cursor_before);
    const batch_id = normalizeMachineId(input.batch_id, 'batch_id');
    const batch_body_sha256 = normalizeHex(input.batch_body_sha256, 64, 'batch_body_sha256');
    const ack_body_hex = normalizeByteHex(input.ack_body_hex, 'ack_body_hex');
    const ackBytes = Buffer.from(ack_body_hex, 'hex');
    if (ackBytes.length > REPLAY_ACK_MAX_BYTES) {
      throw canonicalError('ack_body_hex decoded size exceeds 4 KiB.');
    }
    Object.assign(normalized, {
      state: 'accepted',
      nonce,
      request_sha256,
      receipt_sha256,
      cursor_before,
      cursor_after,
      batch_id,
      batch_body_sha256,
      ack_body_hex
    });
  }

}

function parseRecoveryArtifact(raw, { isolatedLoopback = false, maxBytes = REPLAY_REQUEST_ENVELOPE_MAX_BYTES } = {}) {
  if (raw === null || raw === undefined) {
    throw canonicalError('Artifact input is required.');
  }

  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > REPLAY_REQUEST_ENVELOPE_MAX_BYTES) {
    throw canonicalError('maxBytes must be a positive safe integer bounded by 2113536 bytes.');
  }

  const text = decodeFatalUtf8(raw);
  const rawBuf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');

  if (rawBuf.length > maxBytes) {
    throw canonicalError(`Artifact exceeds maximum quota of ${maxBytes} bytes.`);
  }

  if (!text.endsWith('\n') || text.endsWith('\r\n')) {
    throw canonicalError('Artifact payload must terminate with exactly one LF.');
  }

  const withoutLf = text.slice(0, -1);
  if (withoutLf.endsWith('\n') || withoutLf.endsWith('\r') || withoutLf.trimEnd() !== withoutLf || withoutLf.trimStart() !== withoutLf) {
    throw canonicalError('Artifact payload must not contain whitespace around canonical JSON.');
  }

  let parsed;
  try {
    parsed = JSON.parse(withoutLf);
  } catch (_) {
    throw canonicalError('Artifact is not valid JSON.');
  }

  const canonical = canonicalRecoveryArtifact(parsed, { isolatedLoopback });
  if (canonical.text !== text) {
    throw canonicalError('Artifact is not canonical compact JSON.');
  }

  return canonical;
}

function recoverySwitchDigests({
  B,
  node_id,
  assignments,
  pair_sha256,
  authorization_sha256,
  old_seals,
  new_assignments,
  local_sample_high_water,
  isolatedLoopback = false
}) {
  const bindingB = normalizeBindingB(B, { isolatedLoopback });
  const nodeId = normalizeMachineId(node_id, 'node_id');
  if (nodeId !== bindingB.node_id) {
    throw canonicalError('node_id must match B.node_id in recoverySwitchDigests.');
  }

  const activeAssignments = normalizePointersArray(assignments, 'assignments', { kind: 'current', allowEmpty: false });
  const newAssignments = normalizePointersArray(new_assignments, 'new_assignments', { kind: 'current', allowEmpty: false });

  if (canonicalBytes(activeAssignments).compare(canonicalBytes(newAssignments)) !== 0) {
    throw canonicalError('assignments and new_assignments must match in switch digests.');
  }

  // 1. active_map
  const activeMapDoc = {
    contract_version: 'bw07-recovery-active-map-v1',
    node_id: nodeId,
    assignments: activeAssignments
  };
  exactKeys(activeMapDoc, ['contract_version', 'node_id', 'assignments'], 'active_map');
  const activeMapBytes = canonicalBytes(activeMapDoc);
  const active_map = {
    value: activeMapDoc,
    bytes: activeMapBytes,
    sha256: sha256(activeMapBytes)
  };

  // 2. transport_binding
  const pairHash = normalizeHex(pair_sha256, 64, 'pair_sha256');
  const authHash = normalizeHex(authorization_sha256, 64, 'authorization_sha256');
  const transportBindingDoc = {
    contract_version: 'bw07-recovery-active-trust-v1',
    ...bindingB,
    pair_sha256: pairHash,
    authorization_sha256: authHash
  };
  exactKeys(transportBindingDoc, ['contract_version', ...B_KEYS, 'pair_sha256', 'authorization_sha256'], 'transport_binding');
  const transportBindingBytes = canonicalBytes(transportBindingDoc);
  const transport_binding = {
    value: transportBindingDoc,
    bytes: transportBindingBytes,
    sha256: sha256(transportBindingBytes)
  };

  // 3. switch_record
  const oldSeals = normalizeHistoricalSealsArray(old_seals, 'old_seals', { allowEmpty: true });
  const localHighWater = normalizeSafeInt(local_sample_high_water, 'local_sample_high_water', 0);
  const switchRecordDoc = {
    contract_version: 'bw07-recovery-switch-record-v1',
    ...bindingB,
    authorization_sha256: authHash,
    old_seals: oldSeals,
    new_assignments: newAssignments,
    active_map_sha256: active_map.sha256,
    transport_binding_sha256: transport_binding.sha256,
    local_sample_high_water: localHighWater
  };
  exactKeys(switchRecordDoc, ['contract_version', ...B_KEYS, 'authorization_sha256', 'old_seals', 'new_assignments', 'active_map_sha256', 'transport_binding_sha256', 'local_sample_high_water'], 'switch_record');
  const switchRecordBytes = canonicalBytes(switchRecordDoc);
  const switch_record = {
    value: switchRecordDoc,
    bytes: switchRecordBytes,
    sha256: sha256(switchRecordBytes)
  };

  return { active_map, transport_binding, switch_record };
}

module.exports = {
  canonicalRecoveryArtifact,
  parseRecoveryArtifact,
  recoverySwitchDigests,
  normalizePointersArray,
  normalizeHistoricalSealsArray
};
