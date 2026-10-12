'use strict';

const crypto = require('crypto');
const nodeFs = require('fs');
const { sha256 } = require('../sensor-recovery-canonical-types');
const {
  validateRecoveryReceiptContext,
  validateRecoveryActivationAckContext,
  unwrapAndValidateArtifact
} = require('../sensor-recovery-canonical-context');
const {
  B_KEYS
} = require('../sensor-recovery-canonical-types');
const {
  canonicalRecoveryArtifact
} = require('../sensor-recovery-canonical-artifacts');
const {
  verifyRecoveryEnvelope,
  signRecoveryEnvelope,
  parseRecoveryEnvelope
} = require('../sensor-recovery-canonical-transport');
const {
  resolveHistoricalSeal
} = require('./seals');
const {
  getRecoveryEpoch,
  transitionRecoveryEpoch
} = require('./epoch');
const {
  loadSecretKey
} = require('./attest');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');
const {
  loadPinnedOwnerInput,
  storedArtifact,
  requireExactArtifact,
  canonicalEnvelopeText
} = require('./ledger');

function recordTailSeals(r1, oldSeals, attestationDoc, ts, dla = null) {
  const historicalProdGens = new Set(
    attestationDoc.historical_seals.map(s => `${s.pointer.producer_id}\0${s.pointer.generation_id}`)
  );

  for (const s of oldSeals) {
    const key = `${s.pointer.producer_id}\0${s.pointer.generation_id}`;
    if (historicalProdGens.has(key)) {
      const sealSource = dla || r1;
      const resolved = resolveHistoricalSeal(sealSource, s.pointer);
      if (resolved.final_sequence !== s.final_sequence) {
        throw createR1Error(
          ERROR_CODES.R1_SEAL_MISMATCH,
          `Receipt historical seal final_sequence ${s.final_sequence} does not match R1 resolution ${resolved.final_sequence} for ${s.pointer.producer_id}/${s.pointer.generation_id}.`,
          409
        );
      }
    }

    // Scope comes from the ARCHIVE generation row, never from the Pi's claim.
    const archived = r1.prepare('SELECT terrarium_id, label FROM sensor_generations WHERE producer_id=? AND generation_id=?')
      .get(s.pointer.producer_id, s.pointer.generation_id);
    if (!archived || archived.terrarium_id !== s.pointer.terrarium_id || archived.label !== s.pointer.label) {
      throw createR1Error(ERROR_CODES.R1_SEAL_MISMATCH, 'Receipt seal scope does not match the archived generation.', 409);
    }
    const prior = r1.prepare('SELECT terrarium_id,label,final_sequence FROM sensor_recovery_tail_seals WHERE producer_id=? AND generation_id=?')
      .get(s.pointer.producer_id, s.pointer.generation_id);
    if (prior) {
      if (prior.terrarium_id !== archived.terrarium_id || prior.label !== archived.label || prior.final_sequence !== s.final_sequence) {
        throw createR1Error(ERROR_CODES.R1_SEAL_MISMATCH, 'Receipt retry attempts to replace a retained tail seal.', 409);
      }
      continue;
    }
    r1.prepare(
      'INSERT INTO sensor_recovery_tail_seals (producer_id, generation_id, terrarium_id, label, final_sequence, sealed_at_ms) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(
      s.pointer.producer_id,
      s.pointer.generation_id,
      archived.terrarium_id,
      archived.label,
      s.final_sequence,
      ts
    );
  }
}

function promoteNodeGenerationsAndCredentials(r1, node, newAssignments) {
  r1.prepare(
    "UPDATE sensor_node_credentials SET state = 'active' WHERE credential_id = ? AND node_id = ?"
  ).run(node.fresh_credential_id, node.node_id);

  for (const p of newAssignments) {
    r1.prepare(
      "UPDATE sensor_generations SET state = 'retired' WHERE terrarium_id = ? AND label = ? AND state = 'active' AND purpose = 'capture'"
    ).run(p.terrarium_id, p.label);

    r1.prepare(
      "UPDATE sensor_generations SET state = 'active' WHERE generation_id = ?"
    ).run(p.generation_id);
  }
}

function extractBindingB(doc) {
  const b = {};
  for (const k of B_KEYS) {
    b[k] = doc[k];
  }
  return b;
}

function storedEnvelopeText(input) {
  if (typeof input === 'string') return input;
  if (Buffer.isBuffer(input)) return input.toString('utf8');
  if (input && Buffer.isBuffer(input.bytes)) return input.bytes.toString('utf8');
  if (input && typeof input.text === 'string') return input.text;
  const envelope = input && input.value && typeof input.value.artifact === 'string' ? input.value : input;
  return JSON.stringify(envelope);
}

function activateNodeReceipt(r1, node, prereqs, options) {
  const { pair, attestation, auth, receiptEnvelope } = prereqs;
  const { authDir, fsImpl, ts, randomBytes, isolatedLoopback } = options;

  const env = (typeof receiptEnvelope === 'string' || Buffer.isBuffer(receiptEnvelope))
    ? parseRecoveryEnvelope(receiptEnvelope, { isolatedLoopback }).envelope
    : (receiptEnvelope && typeof receiptEnvelope === 'object' && receiptEnvelope.value && typeof receiptEnvelope.value.artifact === 'string')
      ? receiptEnvelope.value
      : receiptEnvelope;

  const receipt = unwrapAndValidateArtifact(env, 'bw07-recovery-activation-receipt-v1', { isolatedLoopback });
  const receiptDoc = receipt.value;

  const prior = r1.prepare('SELECT receipt_sha256,receipt_blob FROM sensor_recovery_activations WHERE node_id=? AND operation_id=?')
    .get(node.node_id, node.operation_id);
  if (prior) {
    const ack = r1.prepare('SELECT ack_blob,ack_sha256 FROM sensor_recovery_acks WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
    if (prior.receipt_sha256 !== receipt.sha256 || prior.receipt_blob !== canonicalEnvelopeText(receiptEnvelope) || !ack) {
      throw createR1Error(ERROR_CODES.R1_ACTIVATION_INVALID, 'Activation retry diverges from the immutable committed receipt or ACK.', 409);
    }
    const ackVerified = verifyRecoveryEnvelope(ack.ack_blob, { pinnedB: extractBindingB(receiptDoc), secretKey: loadSecretKey(authDir, node.fresh_credential_id, fsImpl), isolatedLoopback });
    if (sha256(Buffer.from(ack.ack_blob, 'utf8')) !== ack.ack_sha256) {
      throw createR1Error(ERROR_CODES.R1_ACTIVATION_INVALID, 'Stored activation ACK digest mismatch.', 409);
    }
    return {
      ackArtifact: ackVerified.artifact,
      ackEnvelope: {
        value: ackVerified.envelope,
        text: ack.ack_blob,
        bytes: Buffer.from(ack.ack_blob, 'utf8'),
        sha256: ack.ack_sha256
      }
    };
  }

  const secretKey = loadSecretKey(authDir, node.fresh_credential_id, fsImpl);
  verifyRecoveryEnvelope(env, {
    pinnedB: extractBindingB(pair.value),
    secretKey,
    isolatedLoopback
  });

  validateRecoveryReceiptContext(receipt, {
    pairArtifact: pair,
    attestationArtifact: attestation,
    authArtifact: auth,
    isolatedLoopback
  });

  recordTailSeals(r1, receiptDoc.old_seals, attestation.value, ts, options.dla);

  const rawBlob = storedEnvelopeText(receiptEnvelope);

  r1.prepare(
    'INSERT INTO sensor_recovery_activations (activation_id, node_id, operation_id, receipt_sha256, receipt_blob, active_map_sha256, transport_binding_sha256, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    receiptDoc.operation_id,
    receiptDoc.node_id,
    receiptDoc.operation_id,
    receipt.sha256,
    rawBlob,
    receiptDoc.active_map_sha256,
    receiptDoc.transport_binding_sha256,
    ts
  );

  promoteNodeGenerationsAndCredentials(r1, node, receiptDoc.new_assignments);

  const ackDoc = {
    contract_version: 'bw07-recovery-activation-ack-v1',
    recovery_id: receiptDoc.recovery_id,
    recovery_root_id: receiptDoc.recovery_root_id,
    installation_id: receiptDoc.installation_id,
    archive_sha256: receiptDoc.archive_sha256,
    dla_root_sha256: receiptDoc.dla_root_sha256,
    owner_input_sha256: receiptDoc.owner_input_sha256,
    endpoint: receiptDoc.endpoint,
    node_id: receiptDoc.node_id,
    fresh_credential_id: receiptDoc.fresh_credential_id,
    operation_id: receiptDoc.operation_id,
    state: 'activated',
    nonce: randomBytes(32).toString('hex'),
    authorization_sha256: auth.sha256,
    receipt_sha256: receipt.sha256,
    active_map_sha256: receiptDoc.active_map_sha256,
    transport_binding_sha256: receiptDoc.transport_binding_sha256
  };

  const ackArtifact = canonicalRecoveryArtifact(ackDoc, { isolatedLoopback });
  validateRecoveryActivationAckContext(ackArtifact, {
    authArtifact: auth,
    receiptArtifact: receipt,
    isolatedLoopback
  });

  const ackEnvelope = signRecoveryEnvelope({
    artifact: ackArtifact,
    signingCredentialId: receiptDoc.fresh_credential_id,
    secretKey,
    isolatedLoopback
  });

  r1.prepare('INSERT INTO sensor_recovery_acks (node_id,operation_id,ack_blob,ack_sha256,created_at_ms) VALUES (?,?,?,?,?)')
    .run(node.node_id, node.operation_id, ackEnvelope.text, ackEnvelope.sha256, ts);

  return { ackArtifact, ackEnvelope };
}

function activateRecovery(options = {}) {
  const {
    r1,
    authDir,
    pairArtifacts,
    attestations,
    authorizations,
    receiptEnvelopes,
    fs: fsImpl = nodeFs,
    now = Date.now,
    randomBytes = crypto.randomBytes,
    isolatedLoopback = false
  } = options;

  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to activateRecovery.', 400);
  }

  const epoch = getRecoveryEpoch(r1);
  if (!epoch || (epoch.phase !== 'staged' && epoch.phase !== 'activated')) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Cannot activate recovery from epoch phase '${epoch ? epoch.phase : 'uninitialized'}'; must be 'staged' or 'activated'.`,
      409
    );
  }

  const nodes = r1.prepare('SELECT node_id, fresh_credential_id, operation_id FROM sensor_recovery_nodes ORDER BY node_id').all();
  if (nodes.length === 0) {
    throw createR1Error(ERROR_CODES.R1_ACTIVATION_INVALID, 'No recovery nodes registered to activate.', 400);
  }

  const ts = typeof now === 'function' ? now() : Number(now);
  const owner = loadPinnedOwnerInput(r1, { isolatedLoopback });
  const activationAcks = {};
  const nodeActivations = [];

  r1.transaction(() => {
    for (const node of nodes) {
      const receiptEnv = (receiptEnvelopes && receiptEnvelopes[node.node_id])
        ? receiptEnvelopes[node.node_id]
        : (receiptEnvelopes && (receiptEnvelopes.artifact || receiptEnvelopes.value?.artifact) ? receiptEnvelopes : null);
      if (!receiptEnv) {
        continue;
      }

      const pair = storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', node.node_id, 'bw07-recovery-pair-v1', isolatedLoopback);
      const attestation = storedArtifact(r1, 'sensor_recovery_attestations', 'attestation_blob', node.node_id, 'bw07-recovery-attestation-v1', isolatedLoopback);
      const auth = storedArtifact(r1, 'sensor_recovery_authorizations', 'authorization_blob', node.node_id, 'bw07-recovery-authorization-v1', isolatedLoopback);
      requireExactArtifact(pairArtifacts && (pairArtifacts[node.node_id] || pairArtifacts), pair, 'bw07-recovery-pair-v1', isolatedLoopback);
      requireExactArtifact(attestations && (attestations[node.node_id] || attestations), attestation, 'bw07-recovery-attestation-v1', isolatedLoopback);
      requireExactArtifact(authorizations && (authorizations[node.node_id] || authorizations), auth, 'bw07-recovery-authorization-v1', isolatedLoopback);
      const approved = owner.value.nodes.find(item => item.node_id === node.node_id);
      const authRow = r1.prepare('SELECT authorization_sha256,pair_sha256,attestation_sha256,expires_at_ms FROM sensor_recovery_authorizations WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
      if (!approved || approved.fresh_credential_id !== node.fresh_credential_id || approved.operation_id !== node.operation_id ||
          pair.value.owner_input_sha256 !== owner.sha256 || !authRow || authRow.authorization_sha256 !== auth.sha256 ||
          authRow.pair_sha256 !== pair.sha256 || authRow.attestation_sha256 !== attestation.sha256 ||
          authRow.expires_at_ms !== pair.value.expires_at_ms) {
        throw createR1Error(ERROR_CODES.R1_ACTIVATION_INVALID, 'Stored prerequisites do not match the pinned Owner and locally issued grant.', 403);
      }

      const { ackArtifact, ackEnvelope } = activateNodeReceipt(r1, node, {
        pair,
        attestation,
        auth,
        receiptEnvelope: receiptEnv
      }, {
        authDir,
        fsImpl,
        ts,
        randomBytes,
        isolatedLoopback,
        dla: options.dla
      });

      activationAcks[node.node_id] = ackEnvelope.value;
      nodeActivations.push({
        node_id: node.node_id,
        ackSha256: ackArtifact.sha256
      });
    }

    const expectedCount = r1.prepare('SELECT count(*) c FROM sensor_recovery_nodes').get().c;
    const activatedCount = r1.prepare('SELECT count(DISTINCT node_id) c FROM sensor_recovery_activations').get().c;

    if (activatedCount === expectedCount && getRecoveryEpoch(r1).phase === 'staged') {
      transitionRecoveryEpoch(r1, 'activated', { now: ts });
    }
  })();

  return Object.freeze({
    epoch: getRecoveryEpoch(r1),
    activationAcks: Object.freeze(activationAcks),
    nodeActivations: Object.freeze(nodeActivations)
  });
}

module.exports = {
  recordTailSeals,
  storedEnvelopeText,
  activateRecovery
};
