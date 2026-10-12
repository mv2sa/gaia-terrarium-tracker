'use strict';

const crypto = require('crypto');
const nodeFs = require('fs');
const {
  validateRecoveryAuthorizationContext
} = require('../sensor-recovery-canonical-context');
const {
  canonicalRecoveryArtifact
} = require('../sensor-recovery-canonical-artifacts');
const {
  signRecoveryEnvelope,
  verifyRecoveryEnvelope
} = require('../sensor-recovery-canonical-transport');
const {
  scopeCompare,
  B_KEYS
} = require('../sensor-recovery-canonical-types');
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
  requireExactArtifact
} = require('./ledger');

function findMaxArchivedFence(r1, terrariumId, label) {
  const row = r1.prepare(
    'SELECT MAX(fence) AS m FROM sensor_generations WHERE terrarium_id = ? AND label = ?'
  ).get(terrariumId, label);
  return (row && typeof row.m === 'number') ? row.m : 0;
}

function extractBindingB(doc) {
  const binding = {};
  for (const key of B_KEYS) binding[key] = doc[key];
  return binding;
}

function resolveProducerIdForScope(r1, nodeId, terrariumId, label, ts) {
  const row = r1.prepare(
    'SELECT producer_id FROM sensor_producers WHERE node_id = ? AND terrarium_id = ? AND label = ?'
  ).get(nodeId, terrariumId, label);
  if (row && row.producer_id) {
    return row.producer_id;
  }
  const freshProducerId = `prod-${nodeId}-${terrariumId}-${label}`.replace(/[^A-Za-z0-9_-]/g, '-');
  r1.prepare(
    'INSERT INTO sensor_producers (producer_id, node_id, terrarium_id, label, created_at_ms) VALUES (?, ?, ?, ?, ?)'
  ).run(freshProducerId, nodeId, terrariumId, label, ts);
  return freshProducerId;
}

function buildNewPointerForScope(r1, nodeId, scopeQ, maxKnownFences, activeAssignments, ts) {
  const { terrarium_id, label, max_archived_fence, config_revision, calibration_revision } = scopeQ;
  const maxDb = findMaxArchivedFence(r1, terrarium_id, label);
  const maxQ = max_archived_fence;

  const fenceItem = maxKnownFences.find(f => f.terrarium_id === terrarium_id && f.label === label);
  const maxPi = fenceItem ? fenceItem.max_known_fence : 0;

  const activeItem = activeAssignments.find(a => a.pointer.terrarium_id === terrarium_id && a.pointer.label === label);
  const maxActive = activeItem ? activeItem.pointer.fence : 0;

  const newFence = Math.max(maxDb, maxQ, maxPi, maxActive) + 1;
  if (!Number.isSafeInteger(newFence) || newFence > 9007199254740991) {
    throw createR1Error(ERROR_CODES.R1_STAGE_INVALID, `Calculated fence ${newFence} exceeds safe integer limit.`, 500);
  }

  const freshGenId = crypto.randomUUID();
  const producerId = resolveProducerIdForScope(r1, nodeId, terrarium_id, label, ts);

  r1.prepare(
    'INSERT INTO sensor_generations (producer_id, generation_id, terrarium_id, label, fence, state, purpose, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(producerId, freshGenId, terrarium_id, label, newFence, 'staged', 'capture', ts);

  r1.prepare(
    'INSERT INTO sensor_generation_revisions (producer_id, generation_id, config_revision_id, calibration_revision_id, created_at_ms) VALUES (?, ?, ?, ?, ?)'
  ).run(producerId, freshGenId, config_revision.id, calibration_revision.id, ts);

  return {
    terrarium_id,
    label,
    producer_id: producerId,
    generation_id: freshGenId,
    fence: newFence,
    config_revision,
    calibration_revision
  };
}

function stageNodeAuthorization(r1, node, pair, attestation, options) {
  const { authDir, fsImpl, ts, randomBytes, isolatedLoopback } = options;
  const pairDoc = pair.value;
  const attestationDoc = attestation.value;

  const newPointers = [];
  for (const scopeQ of pairDoc.scopes) {
    const pointer = buildNewPointerForScope(
      r1,
      node.node_id,
      scopeQ,
      attestationDoc.max_known_fences,
      attestationDoc.active_assignments,
      ts
    );
    newPointers.push(pointer);
  }
  newPointers.sort(scopeCompare);

  const authDoc = {
    contract_version: 'bw07-recovery-authorization-v1',
    recovery_id: pairDoc.recovery_id,
    recovery_root_id: pairDoc.recovery_root_id,
    installation_id: pairDoc.installation_id,
    archive_sha256: pairDoc.archive_sha256,
    dla_root_sha256: pairDoc.dla_root_sha256,
    owner_input_sha256: pairDoc.owner_input_sha256,
    endpoint: pairDoc.endpoint,
    node_id: node.node_id,
    fresh_credential_id: node.fresh_credential_id,
    operation_id: node.operation_id,
    state: 'staged',
    nonce: randomBytes(32).toString('hex'),
    pair_sha256: pair.sha256,
    attestation_sha256: attestation.sha256,
    issued_at_ms: ts,
    expires_at_ms: pairDoc.expires_at_ms,
    old_assignments: attestationDoc.active_assignments.map(a => a.pointer),
    new_assignments: newPointers,
    historical_seals: attestationDoc.historical_seals
  };

  const authArtifact = canonicalRecoveryArtifact(authDoc, { isolatedLoopback });
  validateRecoveryAuthorizationContext(authArtifact, {
    pairArtifact: pair,
    attestationArtifact: attestation,
    nowMs: ts,
    isolatedLoopback
  });

  const secretKey = loadSecretKey(authDir, node.fresh_credential_id, fsImpl);
  const authEnvelope = signRecoveryEnvelope({
    artifact: authArtifact,
    signingCredentialId: node.fresh_credential_id,
    secretKey,
    isolatedLoopback
  });

  const authText = authArtifact.bytes.toString('utf8');
  const prior = r1.prepare('SELECT authorization_blob,authorization_sha256,pair_sha256,attestation_sha256,expires_at_ms FROM sensor_recovery_authorizations WHERE node_id=? AND operation_id=?')
    .get(node.node_id, node.operation_id);
  if (prior) {
    throw createR1Error(ERROR_CODES.R1_STAGE_INVALID, 'Prepared epoch already contains an issued authorization; refusing a divergent grant.', 409);
  }
  r1.prepare(
    'INSERT INTO sensor_recovery_authorizations (authorization_id, node_id, operation_id, nonce, pair_sha256, attestation_sha256, authorization_blob, authorization_sha256, issued_at_ms, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    authArtifact.value.operation_id,
    node.node_id,
    authArtifact.value.operation_id,
    authArtifact.value.nonce,
    authArtifact.value.pair_sha256,
    authArtifact.value.attestation_sha256,
    authText,
    authArtifact.sha256,
    authArtifact.value.issued_at_ms,
    authArtifact.value.expires_at_ms,
    ts
  );

  return { authArtifact, authEnvelope };
}

function stageRecovery(options = {}) {
  const {
    r1,
    authDir,
    pairArtifacts,
    attestations,
    fs: fsImpl = nodeFs,
    now = Date.now,
    randomBytes = crypto.randomBytes,
    isolatedLoopback = false
  } = options;

  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to stageRecovery.', 400);
  }

  const epoch = getRecoveryEpoch(r1);
  if (!epoch || (epoch.phase !== 'prepared' && epoch.phase !== 'staged')) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Cannot stage recovery from epoch phase '${epoch ? epoch.phase : 'uninitialized'}'; must be 'prepared'.`,
      409
    );
  }

  const nodes = r1.prepare('SELECT node_id, fresh_credential_id, operation_id FROM sensor_recovery_nodes ORDER BY node_id').all();
  if (nodes.length === 0) {
    throw createR1Error(ERROR_CODES.R1_STAGE_INVALID, 'No recovery nodes registered to stage.', 400);
  }

  const ts = typeof now === 'function' ? now() : Number(now);
  const owner = loadPinnedOwnerInput(r1, { isolatedLoopback });
  const authorizations = {};
  const authorizationEnvelopes = {};

  if (epoch.phase === 'staged') {
    for (const node of nodes) {
      const pair = storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', node.node_id, 'bw07-recovery-pair-v1', isolatedLoopback);
      const attestation = storedArtifact(r1, 'sensor_recovery_attestations', 'attestation_blob', node.node_id, 'bw07-recovery-attestation-v1', isolatedLoopback);
      const auth = storedArtifact(r1, 'sensor_recovery_authorizations', 'authorization_blob', node.node_id, 'bw07-recovery-authorization-v1', isolatedLoopback);
      requireExactArtifact(pairArtifacts && (pairArtifacts[node.node_id] || pairArtifacts), pair, 'bw07-recovery-pair-v1', isolatedLoopback);
      requireExactArtifact(attestations && (attestations[node.node_id] || attestations), attestation, 'bw07-recovery-attestation-v1', isolatedLoopback);
      const secretKey = loadSecretKey(authDir, node.fresh_credential_id, fsImpl);
      const storedAttEnvelope = r1.prepare('SELECT attestation_blob FROM sensor_recovery_attestations WHERE node_id=?').get(node.node_id).attestation_blob;
      verifyRecoveryEnvelope(storedAttEnvelope, { pinnedB: extractBindingB(pair.value), secretKey, isolatedLoopback });
      const envelope = signRecoveryEnvelope({ artifact: auth, signingCredentialId: node.fresh_credential_id, secretKey, isolatedLoopback });
      authorizations[node.node_id] = auth;
      authorizationEnvelopes[node.node_id] = envelope.value;
    }
    return Object.freeze({ epoch, authorizations: Object.freeze(authorizations), authorizationEnvelopes: Object.freeze(authorizationEnvelopes) });
  }

  r1.transaction(() => {
    for (const node of nodes) {
      const pair = storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', node.node_id, 'bw07-recovery-pair-v1', isolatedLoopback);
      const attestation = storedArtifact(r1, 'sensor_recovery_attestations', 'attestation_blob', node.node_id, 'bw07-recovery-attestation-v1', isolatedLoopback);
      const pairInput = pairArtifacts && (pairArtifacts[node.node_id] || pairArtifacts);
      const attInput = attestations && (attestations[node.node_id] || attestations);
      requireExactArtifact(pairInput, pair, 'bw07-recovery-pair-v1', isolatedLoopback);
      requireExactArtifact(attInput, attestation, 'bw07-recovery-attestation-v1', isolatedLoopback);
      const approved = owner.value.nodes.find(candidate => candidate.node_id === node.node_id);
      if (!approved || approved.fresh_credential_id !== node.fresh_credential_id || approved.operation_id !== node.operation_id ||
          pair.value.owner_input_sha256 !== owner.sha256 || pair.value.expires_at_ms !== r1.prepare('SELECT expires_at_ms FROM sensor_recovery_pairs WHERE node_id=?').get(node.node_id).expires_at_ms) {
        throw createR1Error(ERROR_CODES.R1_STAGE_INVALID, 'Stored node/pair binding differs from pinned Owner input.', 409);
      }
      const signedAtt = r1.prepare('SELECT attestation_blob FROM sensor_recovery_attestations WHERE node_id=?').get(node.node_id).attestation_blob;
      verifyRecoveryEnvelope(signedAtt, { pinnedB: extractBindingB(pair.value), secretKey: loadSecretKey(authDir, node.fresh_credential_id, fsImpl), isolatedLoopback });

      const { authArtifact, authEnvelope } = stageNodeAuthorization(r1, node, pair, attestation, {
        authDir,
        fsImpl,
        ts,
        randomBytes,
        isolatedLoopback
      });

      authorizations[node.node_id] = authArtifact;
      authorizationEnvelopes[node.node_id] = authEnvelope.value;
    }

    transitionRecoveryEpoch(r1, 'staged', { now: ts });
  })();

  return Object.freeze({
    epoch: getRecoveryEpoch(r1),
    authorizations: Object.freeze(authorizations),
    authorizationEnvelopes: Object.freeze(authorizationEnvelopes)
  });
}

module.exports = {
  findMaxArchivedFence,
  resolveProducerIdForScope,
  buildNewPointerForScope,
  stageRecovery
};
