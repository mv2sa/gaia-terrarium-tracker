'use strict';

const path = require('path');
const crypto = require('crypto');
const nodeFs = require('fs');
const {
  unwrapAndValidateOwnerInput,
  validateRecoveryPairContext
} = require('../sensor-recovery-canonical-context');
const {
  canonicalRecoveryArtifact
} = require('../sensor-recovery-canonical-artifacts');
const {
  getRecoveryEpoch,
  transitionRecoveryEpoch
} = require('./epoch');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');
const { readFreshSecret } = require('./files');
const { assertOwnerScopesHaveLineage } = require('./prepare-lineage');
const {
  persistOwnerInput,
  persistPair,
  recordExpectedPrefix,
  loadPinnedOwnerInput,
  storedArtifact
} = require('./ledger');

function inspectAuthDir(authDir, fsImpl) {
  if (!authDir || typeof authDir !== 'string') {
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, 'authDir must be provided as a string.', 400);
  }
  let stat;
  try {
    stat = fsImpl.lstatSync(authDir);
  } catch (err) {
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, `authDir inaccessible: ${err.message}`, 500);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, 'authDir must be a real directory, not a symlink.', 500);
  }
  if ((stat.mode & 0o777) !== 0o700) {
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, 'authDir must have private 0700 permissions.', 500);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, 'authDir must be owned by current user.', 500);
  }
}

function writeSecretKeyFile(authDir, credentialId, keyBytes, fsImpl) {
  const keyPath = path.join(authDir, `${credentialId}.key`);
  try {
    fsImpl.writeFileSync(keyPath, keyBytes, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      let existingKey;
      try {
        existingKey = readFreshSecret(keyPath, { fs: fsImpl, expectedBytes: keyBytes.length });
      } catch (readError) {
        throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, `Existing key file is not a fresh private secret: ${readError.message}`, 500);
      }
      if (!Buffer.isBuffer(existingKey) ||
          !crypto.timingSafeEqual(existingKey, keyBytes)) {
        throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, 'Existing key file differs from the candidate; refusing to overwrite it.', 409);
      }
    } else {
      throw createR1Error(ERROR_CODES.R1_AUTH_INSECURE, `Failed to write key file: ${err.message}`, 500);
    }
  }
}

function prepareRecoveryNode(r1, node, ownerDoc, ownerInputSha, options) {
  const { authDir, fsImpl, ts, randomBytes, isolatedLoopback } = options;
  const K = randomBytes(32);
  writeSecretKeyFile(authDir, node.fresh_credential_id, K, fsImpl);

  r1.prepare(
    'INSERT INTO sensor_node_credentials (credential_id, node_id, state, created_at_ms, revoked_at_ms) VALUES (?, ?, ?, ?, ?)'
  ).run(node.fresh_credential_id, node.node_id, 'pending', ts, null);

  r1.prepare(
    'INSERT INTO sensor_recovery_nodes (node_id, fresh_credential_id, operation_id, scopes_json, created_at_ms) VALUES (?, ?, ?, ?, ?)'
  ).run(node.node_id, node.fresh_credential_id, node.operation_id, JSON.stringify(node.scopes), ts);

  const pairDoc = {
    contract_version: 'bw07-recovery-pair-v1',
    recovery_id: ownerDoc.recovery_id,
    recovery_root_id: ownerDoc.recovery_root_id,
    installation_id: ownerDoc.installation_id,
    archive_sha256: ownerDoc.archive_sha256,
    dla_root_sha256: ownerDoc.dla_root_sha256,
    owner_input_sha256: ownerInputSha,
    endpoint: ownerDoc.endpoint,
    node_id: node.node_id,
    fresh_credential_id: node.fresh_credential_id,
    operation_id: node.operation_id,
    state: 'prepared',
    nonce: randomBytes(32).toString('hex'),
    issued_at_ms: ts,
    expires_at_ms: ts + 900000,
    scopes: node.scopes
  };

  const pairArtifact = canonicalRecoveryArtifact(pairDoc, { isolatedLoopback });
  validateRecoveryPairContext(pairArtifact, { ownerInput: ownerDoc, nowMs: ts, isolatedLoopback });
  persistPair(r1, pairArtifact, ts);

  return pairArtifact;
}

function prepareRecovery(options = {}) {
  const {
    r1,
    ownerInput,
    authDir,
    fs: fsImpl = nodeFs,
    now = Date.now,
    randomBytes = crypto.randomBytes,
    isolatedLoopback = false,
    dla = null
  } = options;

  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to prepareRecovery.', 400);
  }

  const epoch = getRecoveryEpoch(r1);
  if (!epoch || (epoch.phase !== 'materialized' && epoch.phase !== 'prepared')) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Cannot prepare recovery from epoch phase '${epoch ? epoch.phase : 'uninitialized'}'; must be 'materialized'.`,
      409
    );
  }

  const approved = unwrapAndValidateOwnerInput(ownerInput, { isolatedLoopback });
  if (epoch.phase === 'prepared') {
    const pinned = loadPinnedOwnerInput(r1, { isolatedLoopback });
    if (pinned.sha256 !== approved.sha256 || !pinned.bytes.equals(approved.bytes)) {
      throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Owner retry differs from the locally pinned Owner input.', 409);
    }
    const pairArtifacts = {};
    for (const node of approved.value.nodes) {
      pairArtifacts[node.node_id] = storedArtifact(r1, 'sensor_recovery_pairs', 'pair_blob', node.node_id, 'bw07-recovery-pair-v1', isolatedLoopback);
    }
    return Object.freeze({ epoch, pairArtifacts: Object.freeze(pairArtifacts), ownerInputSha256: pinned.sha256 });
  }
  inspectAuthDir(authDir, fsImpl);

  const ts = typeof now === 'function' ? now() : Number(now);
  const pairArtifacts = {};

  r1.transaction(() => {
    persistOwnerInput(r1, approved, ts);
    assertOwnerScopesHaveLineage(r1, approved.value);
    recordExpectedPrefix(r1, dla);
    for (const node of approved.value.nodes) {
      const pair = prepareRecoveryNode(r1, node, approved.value, approved.sha256, {
        authDir,
        fsImpl,
        ts,
        randomBytes,
        isolatedLoopback
      });
      pairArtifacts[node.node_id] = pair;
    }
    transitionRecoveryEpoch(r1, 'prepared', { now: ts });
  })();

  return Object.freeze({
    epoch: getRecoveryEpoch(r1),
    pairArtifacts: Object.freeze(pairArtifacts),
    ownerInputSha256: approved.sha256
  });
}

module.exports = {
  prepareRecovery
};
