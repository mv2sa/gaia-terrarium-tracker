'use strict';

const crypto = require('crypto');
const { sha256 } = require('../../lib/sensor-recovery-canonical-types');

// Length prefix helper matching normative u64BE framing
function lp(buf) {
  const prefix = Buffer.alloc(8);
  prefix.writeBigUInt64BE(BigInt(buf.length), 0);
  return Buffer.concat([prefix, buf]);
}

// Independent reference function to compute expected HMAC signature
function expectedHmacSignature(secretKey, contractVersion, operationId, freshCredentialId, artifactSha) {
  const base = Buffer.concat([
    lp(Buffer.from(contractVersion, 'utf8')),
    lp(Buffer.from(operationId, 'ascii')),
    lp(Buffer.from(freshCredentialId, 'ascii')),
    lp(Buffer.from(artifactSha, 'ascii'))
  ]);
  return crypto.createHmac('sha256', secretKey).update(base).digest('hex');
}

function createCanonicalTestVectors() {
  const testSecretKey = Buffer.alloc(32, 0x11);
  const cfgPayload = '{"channel":0,"terrarium":"terra","label":"temp"}';
  const calPayload = '{"temp_offset_c":0,"humidity_offset_pct":0}';

  const cfgSha = sha256(Buffer.from(cfgPayload, 'utf8'));
  const calSha = sha256(Buffer.from(calPayload, 'utf8'));

  const validCfgRev = Object.freeze({
    id: 'c-1',
    sha256: cfgSha,
    payload_hex: Buffer.from(cfgPayload, 'utf8').toString('hex')
  });

  const validCalRev = Object.freeze({
    id: 'ca-1',
    sha256: calSha,
    payload_hex: Buffer.from(calPayload, 'utf8').toString('hex')
  });

  const validScopeQ = Object.freeze({
    terrarium_id: 'terra',
    label: 'temp',
    max_archived_fence: 7,
    config_revision: validCfgRev,
    calibration_revision: validCalRev
  });

  const validOldPointer = Object.freeze({
    terrarium_id: 'terra',
    label: 'temp',
    producer_id: 'p-old-a',
    generation_id: 'g-old-a',
    fence: 7,
    config_revision: validCfgRev,
    calibration_revision: validCalRev
  });

  const validNewPointer = Object.freeze({
    terrarium_id: 'terra',
    label: 'temp',
    producer_id: 'p-new-a',
    generation_id: '44444444-4444-4444-8444-444444444444',
    fence: 8,
    config_revision: validCfgRev,
    calibration_revision: validCalRev
  });

  const validActiveObservation = Object.freeze({
    pointer: validOldPointer,
    counter_at_attestation: 100
  });

  const validHistPointer = Object.freeze({
    terrarium_id: 'terra',
    label: 'temp',
    producer_id: 'p-old-a',
    generation_id: '55555555-5555-4555-8555-555555555555',
    fence: 5,
    config_revision: validCfgRev,
    calibration_revision: validCalRev
  });

  const validHistSeal = Object.freeze({
    pointer: validHistPointer,
    final_sequence: 50
  });

  const validClosingSeal = Object.freeze({
    pointer: validOldPointer,
    final_sequence: 100
  });

  const validTailSeal = validClosingSeal;

  const validMaxFence = Object.freeze({
    terrarium_id: 'terra',
    label: 'temp',
    max_known_fence: 7
  });

  const baseOwnerInput = {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: 'a'.repeat(32),
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: 'a'.repeat(64),
    dla_root_sha256: 'b'.repeat(64),
    endpoint: 'https://recovery.invalid',
    nodes: [
      {
        node_id: 'node-a',
        fresh_credential_id: 'credential-new-a',
        operation_id: '33333333-3333-4333-8333-333333333333',
        scopes: [validScopeQ]
      }
    ]
  };

  const validB = Object.freeze({
    recovery_id: 'a'.repeat(32),
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: 'a'.repeat(64),
    dla_root_sha256: 'b'.repeat(64),
    owner_input_sha256: '5e7fa60f46a228598aad43c95162c17d76fe414f7364c99db32cc6a83064c653',
    endpoint: 'https://recovery.invalid',
    node_id: 'node-a',
    fresh_credential_id: 'credential-new-a',
    operation_id: '33333333-3333-4333-8333-333333333333'
  });

  return {
    testSecretKey,
    cfgPayload,
    calPayload,
    cfgSha,
    calSha,
    validCfgRev,
    validCalRev,
    validScopeQ,
    validOldPointer,
    validNewPointer,
    validActiveObservation,
    validHistPointer,
    validHistSeal,
    validClosingSeal,
    validTailSeal,
    validMaxFence,
    baseOwnerInput,
    validB
  };
}

module.exports = {
  expectedHmacSignature,
  createCanonicalTestVectors
};
