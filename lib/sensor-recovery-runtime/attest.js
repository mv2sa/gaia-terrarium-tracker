'use strict';

const path = require('path');
const nodeFs = require('fs');
const {
  validateRecoveryAttestationContext,
  unwrapAndValidateArtifact
} = require('../sensor-recovery-canonical-context');
const {
  B_KEYS
} = require('../sensor-recovery-canonical-types');
const {
  parseRecoveryEnvelope,
  verifyRecoveryEnvelope
} = require('../sensor-recovery-canonical-transport');
const {
  resolveHistoricalSeal
} = require('./seals');
const {
  getRecoveryEpoch
} = require('./epoch');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');
const { readFreshSecret } = require('./files');
const {
  loadPinnedOwnerInput,
  storedArtifact,
  requireExactArtifact,
  canonicalEnvelopeText,
  insertExactOrRequireSame
} = require('./ledger');

function loadSecretKey(authDir, credentialId, fsImpl = nodeFs) {
  const keyPath = path.join(authDir, `${credentialId}.key`);
  let keyBytes;
  try {
    keyBytes = readFreshSecret(keyPath, { fs: fsImpl, expectedBytes: 32 });
  } catch (err) {
    if (err && /invalid length/.test(err.message)) {
      throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, `Secret key for ${credentialId} must be exactly 32 bytes.`, 500);
    }
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, `Key file inaccessible for ${credentialId}: ${err.message}`, 404);
  }
  if (!Buffer.isBuffer(keyBytes)) {
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, `Secret key for ${credentialId} must be exactly 32 bytes.`, 500);
  }
  return keyBytes;
}

function attestationPointerError(pointer, reason) {
  return createR1Error(
    ERROR_CODES.R1_ATTESTATION_INVALID,
    `Attested pointer ${pointer.producer_id}/${pointer.generation_id} ${reason}.`,
    403
  );
}

// Every attested pointer (active or historical) must resolve to a generation that the ARCHIVE
// attributes to the attesting node, with the archived scope, fence and revision identities. A node
// can never attest, seal or relabel another node's generation.
function assertPointerOwnedByNode(r1, nodeId, pointer, { requireRevisions }) {
  const producer = r1.prepare('SELECT node_id, terrarium_id, label FROM sensor_producers WHERE producer_id = ?')
    .get(pointer.producer_id);
  if (!producer || producer.node_id !== nodeId) throw attestationPointerError(pointer, 'is not owned by the attesting node');
  if (producer.terrarium_id !== pointer.terrarium_id || producer.label !== pointer.label) {
    throw attestationPointerError(pointer, 'does not match the archived producer scope');
  }
  const generation = r1.prepare(
    'SELECT terrarium_id, label, fence FROM sensor_generations WHERE producer_id = ? AND generation_id = ?'
  ).get(pointer.producer_id, pointer.generation_id);
  if (!generation) throw attestationPointerError(pointer, 'was not found in R1 historical generations');
  if (generation.terrarium_id !== pointer.terrarium_id || generation.label !== pointer.label ||
      generation.fence !== pointer.fence) {
    throw attestationPointerError(pointer, 'does not match the archived generation scope and fence');
  }
  const revisions = r1.prepare(
    'SELECT config_revision_id, calibration_revision_id FROM sensor_generation_revisions WHERE producer_id = ? AND generation_id = ?'
  ).all(pointer.producer_id, pointer.generation_id);
  // Historical (retired) generations may predate revision linkage in the archive; when the archive
  // does retain revision rows they must still match. Active pointers always require a match.
  if (!requireRevisions && revisions.length === 0) return;
  const matches = revisions.some(row => row.config_revision_id === pointer.config_revision.id &&
    row.calibration_revision_id === pointer.calibration_revision.id);
  if (!matches) throw attestationPointerError(pointer, 'does not match the archived revision identities');
}

function maxRetainedSequence(r1, pointer) {
  const event = r1.prepare('SELECT COALESCE(MAX(sequence), 0) AS value FROM sensor_events WHERE producer_id = ? AND generation_id = ?')
    .get(pointer.producer_id, pointer.generation_id).value;
  const gap = r1.prepare('SELECT COALESCE(MAX(range_end), 0) AS value FROM sensor_gap_markers WHERE producer_id = ? AND generation_id = ?')
    .get(pointer.producer_id, pointer.generation_id).value;
  return Math.max(event, gap);
}

function verifyAttestationAgainstR1Maps(r1, attestationArtifact, dla = null) {
  const sealSource = dla || r1;
  const nodeId = attestationArtifact.node_id;
  for (const histSeal of attestationArtifact.historical_seals) {
    assertPointerOwnedByNode(r1, nodeId, histSeal.pointer, { requireRevisions: false });
    const resolved = resolveHistoricalSeal(sealSource, histSeal.pointer);
    if (resolved.final_sequence !== histSeal.final_sequence) {
      throw createR1Error(
        ERROR_CODES.R1_SEAL_MISMATCH,
        `Attested historical seal final_sequence ${histSeal.final_sequence} does not match R1 seal ${resolved.final_sequence} for ${histSeal.pointer.producer_id}/${histSeal.pointer.generation_id}.`,
        409
      );
    }
  }

  for (const active of attestationArtifact.active_assignments) {
    assertPointerOwnedByNode(r1, nodeId, active.pointer, { requireRevisions: true });
    if (active.counter_at_attestation < maxRetainedSequence(r1, active.pointer)) {
      throw createR1Error(
        ERROR_CODES.R1_SEAL_MISMATCH,
        `Attested closing counter ${active.counter_at_attestation} is below the sequences R1 already retains for ${active.pointer.producer_id}/${active.pointer.generation_id}.`,
        409
      );
    }
  }
}

function extractBindingB(doc) {
  const b = {};
  for (const k of B_KEYS) {
    b[k] = doc[k];
  }
  return b;
}

function intakeAttestation(options = {}) {
  const {
    r1,
    authDir,
    attestationEnvelope,
    pairArtifact,
    fs: fsImpl = nodeFs,
    now = Date.now,
    isolatedLoopback = false
  } = options;

  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to intakeAttestation.', 400);
  }

  const epoch = getRecoveryEpoch(r1);
  if (!epoch || (epoch.phase !== 'prepared' && epoch.phase !== 'staged')) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Cannot accept attestation in epoch phase '${epoch ? epoch.phase : 'uninitialized'}'; must be 'prepared' or 'staged'.`,
      409
    );
  }

  const env = (typeof attestationEnvelope === 'string' || Buffer.isBuffer(attestationEnvelope))
    ? parseRecoveryEnvelope(attestationEnvelope, { isolatedLoopback }).envelope
    : (attestationEnvelope && typeof attestationEnvelope === 'object' && attestationEnvelope.value && typeof attestationEnvelope.value.artifact === 'string')
      ? attestationEnvelope.value
      : attestationEnvelope;
  const attestation = unwrapAndValidateArtifact(env, 'bw07-recovery-attestation-v1', { isolatedLoopback });
  const attestationDoc = attestation.value;

  const owner = loadPinnedOwnerInput(r1, { isolatedLoopback });
  const pair = storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', attestationDoc.node_id, 'bw07-recovery-pair-v1', isolatedLoopback);
  const approvedNode = owner.value.nodes.find(candidate => candidate.node_id === attestationDoc.node_id);
  if (!approvedNode || attestationDoc.fresh_credential_id !== approvedNode.fresh_credential_id ||
      attestationDoc.operation_id !== approvedNode.operation_id || attestationDoc.owner_input_sha256 !== owner.sha256) {
    throw createR1Error(ERROR_CODES.R1_ATTESTATION_INVALID, 'Attestation identity does not match the pinned Owner node.', 403);
  }
  requireExactArtifact(pairArtifact, pair, 'bw07-recovery-pair-v1', isolatedLoopback);
  const secretKey = loadSecretKey(authDir, approvedNode.fresh_credential_id, fsImpl);
  verifyRecoveryEnvelope(env, {
    pinnedB: extractBindingB(attestationDoc),
    secretKey,
    isolatedLoopback
  });

  validateRecoveryAttestationContext(attestation, {
    pairArtifact: pair,
    isolatedLoopback
  });

  const rawBlob = canonicalEnvelopeText(attestationEnvelope);
  const old = r1.prepare('SELECT attestation_blob, attestation_sha256, pair_sha256 FROM sensor_recovery_attestations WHERE node_id=? AND operation_id=?')
    .get(attestationDoc.node_id, attestationDoc.operation_id);
  if (old) {
    if (old.attestation_blob !== rawBlob || old.attestation_sha256 !== attestation.sha256 || old.pair_sha256 !== pair.sha256) {
      throw createR1Error(ERROR_CODES.R1_ATTESTATION_INVALID, 'Attestation retry diverges from the immutable first accepted artifact.', 409);
    }
    return Object.freeze({ node_id: attestationDoc.node_id, attestationSha256: attestation.sha256, attestation: attestationDoc });
  }

  verifyAttestationAgainstR1Maps(r1, attestationDoc, options.dla);

  const ts = typeof now === 'function' ? now() : Number(now);
  insertExactOrRequireSame(r1, {
    sql: 'INSERT INTO sensor_recovery_attestations (attestation_id, node_id, operation_id, nonce, pair_sha256, attestation_blob, attestation_sha256, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    params: [
    attestationDoc.operation_id,
    attestationDoc.node_id,
    attestationDoc.operation_id,
    attestationDoc.nonce,
    attestationDoc.pair_sha256,
    rawBlob,
    attestation.sha256,
    ts
    ],
    selectSql: 'SELECT attestation_blob, attestation_sha256, pair_sha256 FROM sensor_recovery_attestations WHERE node_id=? AND operation_id=?',
    selectParams: [attestationDoc.node_id, attestationDoc.operation_id],
    fields: [
      { name: 'attestation_blob', value: rawBlob },
      { name: 'attestation_sha256', value: attestation.sha256 },
      { name: 'pair_sha256', value: pair.sha256 }
    ],
    message: 'Attestation retry diverges from the immutable first accepted artifact.'
  });

  return Object.freeze({
    node_id: attestationDoc.node_id,
    attestationSha256: attestation.sha256,
    attestation: attestationDoc
  });
}

module.exports = {
  loadSecretKey,
  verifyAttestationAgainstR1Maps,
  intakeAttestation
};
