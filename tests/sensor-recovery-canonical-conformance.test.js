'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  canonicalOwnerInput,
  canonicalRecoveryArtifact,
  parseRecoveryArtifact,
  recoverySwitchDigests,
  signRecoveryEnvelope,
  parseRecoveryEnvelope,
  verifyRecoveryEnvelope,
  bindRecoveryReplayHeaders,
  verifyRecoveryReplayHeaders,
  verifyRecoveryReplayResponse,
  validateReplayCursorProgress,
  validateReplayWireBindings,
  PAIR_DEADLINE_MS,
  sha256
} = require('../lib/sensor-recovery-canonical');

const {
  createCanonicalTestVectors
} = require('./helpers/sensor-recovery-canonical-fixture');

const rootDir = path.resolve(__dirname, '..');

function resolvePythonBinary() {
  if (process.env.VENV_PYTHON && fs.existsSync(process.env.VENV_PYTHON)) {
    return process.env.VENV_PYTHON;
  }
  if (process.env.T && fs.existsSync(path.join(process.env.T, 'venv/bin/python'))) {
    return path.join(process.env.T, 'venv/bin/python');
  }
  try {
    const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], { encoding: 'utf8', cwd: rootDir }).stdout.trim();
    if (gitDir) {
      const venvPy = path.join(gitDir, 'ex02-toolset/venv/bin/python');
      if (fs.existsSync(venvPy)) {
        return venvPy;
      }
    }
  } catch (_err) {
    // Fall back to python3
  }
  return 'python3';
}

const pythonBin = resolvePythonBinary();

function runPython(script, input = null) {
  const fullScript = `import sys; sys.path.insert(0, ${JSON.stringify(rootDir)});\n${script}`;
  return execFileSync(pythonBin, ['-I', '-B', '-c', fullScript], {
    input: input || undefined,
    encoding: 'utf8',
    cwd: rootDir
  });
}

describe('sensor-recovery-canonical cross-language conformance with independent Python parser', () => {
  const {
    testSecretKey,
    validScopeQ,
    validOldPointer,
    validNewPointer,
    validActiveObservation,
    validHistSeal,
    validClosingSeal,
    validMaxFence,
    baseOwnerInput,
    validB
  } = createCanonicalTestVectors();

  const ownerResult = canonicalOwnerInput(baseOwnerInput);

  const pairArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-pair-v1',
    ...validB,
    state: 'prepared',
    nonce: '1'.repeat(64),
    issued_at_ms: 1700000000000,
    expires_at_ms: 1700000000000 + PAIR_DEADLINE_MS,
    scopes: [validScopeQ]
  });

  const attestationArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-attestation-v1',
    ...validB,
    state: 'attested',
    nonce: '2'.repeat(64),
    pair_sha256: pairArtifact.sha256,
    challenge_nonce: pairArtifact.value.nonce,
    active_assignments: [validActiveObservation],
    historical_seals: [validHistSeal],
    max_known_fences: [validMaxFence],
    local_sample_high_water: 100
  });

  const authArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-authorization-v1',
    ...validB,
    state: 'staged',
    nonce: '3'.repeat(64),
    pair_sha256: pairArtifact.sha256,
    attestation_sha256: attestationArtifact.sha256,
    issued_at_ms: 1700000000100,
    expires_at_ms: pairArtifact.value.expires_at_ms,
    old_assignments: [validOldPointer],
    new_assignments: [validNewPointer],
    historical_seals: [validHistSeal]
  });

  const switchDigests = recoverySwitchDigests({
    B: validB,
    node_id: 'node-a',
    assignments: [validNewPointer],
    pair_sha256: pairArtifact.sha256,
    authorization_sha256: authArtifact.sha256,
    old_seals: [validHistSeal, validClosingSeal],
    new_assignments: [validNewPointer],
    local_sample_high_water: 100
  });

  const receiptArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-activation-receipt-v1',
    ...validB,
    state: 'switched',
    nonce: '4'.repeat(64),
    pair_sha256: pairArtifact.sha256,
    attestation_sha256: attestationArtifact.sha256,
    authorization_sha256: authArtifact.sha256,
    old_seals: [validHistSeal, validClosingSeal],
    new_assignments: [validNewPointer],
    active_map_sha256: switchDigests.active_map.sha256,
    transport_binding_sha256: switchDigests.transport_binding.sha256,
    local_sample_high_water: 100,
    switch_record_sha256: switchDigests.switch_record.sha256
  });

  const ackArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-activation-ack-v1',
    ...validB,
    state: 'activated',
    nonce: '5'.repeat(64),
    authorization_sha256: authArtifact.sha256,
    receipt_sha256: receiptArtifact.sha256,
    active_map_sha256: switchDigests.active_map.sha256,
    transport_binding_sha256: switchDigests.transport_binding.sha256
  });

  const batchBytes = Buffer.from('v1-batch-bytes-conformance', 'utf8');
  const reqArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-replay-request-v1',
    ...validB,
    state: 'replay',
    nonce: '6'.repeat(64),
    sent_at_ms: 1700000000500,
    receipt_sha256: receiptArtifact.sha256,
    cursor_before: 0,
    cursor_after: 10,
    batch_hex: batchBytes.toString('hex')
  });

  const ackBodyBytes = Buffer.from('v1-ack-body-conformance', 'utf8');
  const reqEnvelope = signRecoveryEnvelope({
    artifact: reqArtifact,
    signingCredentialId: validB.fresh_credential_id,
    secretKey: testSecretKey
  });
  const replayAckArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-replay-ack-v1',
    ...validB,
    state: 'accepted',
    nonce: '6'.repeat(64),
    request_sha256: reqEnvelope.sha256,
    receipt_sha256: receiptArtifact.sha256,
    cursor_before: 0,
    cursor_after: 10,
    batch_id: '88888888-8888-4888-8888-888888888888',
    batch_body_sha256: sha256(batchBytes),
    ack_body_hex: ackBodyBytes.toString('hex')
  });

  const pairEnvelope = signRecoveryEnvelope({
    artifact: pairArtifact,
    signingCredentialId: validB.fresh_credential_id,
    secretKey: testSecretKey
  });

  test('Python independently verifies exact Node canonical bytes and signatures', () => {
    const payloadForPython = JSON.stringify({
      secret_key_hex: testSecretKey.toString('hex'),
      owner_raw: ownerResult.bytes.toString('utf8'),
      owner_sha256: ownerResult.sha256,
      pair_raw: pairArtifact.text,
      pair_sha256: pairArtifact.sha256,
      pair_env_raw: pairEnvelope.text,
      pair_env_sig: pairEnvelope.value.signature,
      att_raw: attestationArtifact.text,
      att_sha256: attestationArtifact.sha256,
      auth_raw: authArtifact.text,
      auth_sha256: authArtifact.sha256,
      receipt_raw: receiptArtifact.text,
      receipt_sha256: receiptArtifact.sha256,
      ack_raw: ackArtifact.text,
      ack_sha256: ackArtifact.sha256,
      req_raw: reqArtifact.text,
      req_sha256: reqArtifact.sha256,
      req_env_raw: reqEnvelope.text,
      replay_ack_raw: replayAckArtifact.text,
      replay_ack_sha256: replayAckArtifact.sha256,
      b_fields: validB,
      switch_active_map_sha256: switchDigests.active_map.sha256,
      switch_transport_sha256: switchDigests.transport_binding.sha256,
      switch_record_sha256: switchDigests.switch_record.sha256
    });

    const pyScript = `
import json, sys
from sensors.sensor_recovery_protocol import (
    canonical_owner_input,
    parse_recovery_artifact,
    verify_recovery_envelope,
    recovery_switch_digests,
    validate_recovery_artifact_context,
)

data = json.loads(sys.stdin.read())
key = bytes.fromhex(data["secret_key_hex"])
b_fields = data["b_fields"]

# 1. Owner input parsing
owner_res = canonical_owner_input(data["owner_raw"].encode("utf-8"))
assert owner_res.sha256 == data["owner_sha256"], f"Owner SHA mismatch: {owner_res.sha256} != {data['owner_sha256']}"

# 2. Pair parsing and envelope verification
pair_res = parse_recovery_artifact(data["pair_raw"].encode("utf-8"))
assert pair_res.sha256 == data["pair_sha256"]
pair_env = verify_recovery_envelope(data["pair_env_raw"].encode("utf-8"), key, expected_b=b_fields)
assert pair_env.signature == data["pair_env_sig"]

# 3. Attestation, Auth, Receipt, ACKs, Replay
att_res = parse_recovery_artifact(data["att_raw"].encode("utf-8"))
assert att_res.sha256 == data["att_sha256"]

auth_res = parse_recovery_artifact(data["auth_raw"].encode("utf-8"))
assert auth_res.sha256 == data["auth_sha256"]

receipt_res = parse_recovery_artifact(data["receipt_raw"].encode("utf-8"))
assert receipt_res.sha256 == data["receipt_sha256"]

ack_res = parse_recovery_artifact(data["ack_raw"].encode("utf-8"))
assert ack_res.sha256 == data["ack_sha256"]

req_res = parse_recovery_artifact(data["req_raw"].encode("utf-8"))
assert req_res.sha256 == data["req_sha256"]

rack_res = parse_recovery_artifact(data["replay_ack_raw"].encode("utf-8"))
assert rack_res.sha256 == data["replay_ack_sha256"]

# 4. Context chain validation in Python
assert validate_recovery_artifact_context(pair_res, {"owner_input": owner_res, "now_ms": 1700000000050}) is True
assert validate_recovery_artifact_context(att_res, {"pair": pair_res}) is True
assert validate_recovery_artifact_context(auth_res, {"pair": pair_res, "attestation": att_res, "now_ms": 1700000000150}) is True
assert validate_recovery_artifact_context(receipt_res, {"pair": pair_res, "attestation": att_res, "authorization": auth_res}) is True
assert validate_recovery_artifact_context(ack_res, {"authorization": auth_res, "receipt": receipt_res}) is True
assert validate_recovery_artifact_context(req_res, {"receipt": receipt_res}) is True
assert validate_recovery_artifact_context(rack_res, {"replay_request": req_res, "receipt": receipt_res, "request_envelope": data["req_env_raw"].encode("utf-8")}) is True

print("OK")
`;

    const pyOutput = runPython(pyScript, payloadForPython);
    expect(pyOutput.trim()).toBe('OK');
  });

  test('Node independently verifies exact Python canonical bytes and signatures', () => {
    const pyGenScript = `
import json, hashlib
from sensors.sensor_recovery_protocol import (
    canonical_owner_input,
    canonical_recovery_artifact,
    sign_recovery_envelope,
    recovery_switch_digests,
    PAIR_EXPIRY_MS,
)
from sensors.test_sensor_recovery_protocol_fixtures import (
    TEST_KEY,
    TEST_NODE_ID,
    make_b_fields,
    make_test_owner_input,
    make_test_p,
    make_test_q,
    make_valid_pair_doc,
)

owner_doc = make_test_owner_input()
owner_res = canonical_owner_input(owner_doc)
b_fields = make_b_fields(owner_res.sha256)

pair_doc = make_valid_pair_doc(owner_res.sha256)
pair_res = canonical_recovery_artifact(pair_doc)
pair_env = sign_recovery_envelope(pair_res, TEST_KEY)

out = {
    "key_hex": TEST_KEY.hex(),
    "b_fields": b_fields,
    "owner_bytes": owner_res.raw.decode("utf-8"),
    "owner_sha256": owner_res.sha256,
    "pair_bytes": pair_res.raw.decode("utf-8"),
    "pair_sha256": pair_res.sha256,
    "pair_env_bytes": pair_env.raw.decode("utf-8"),
    "pair_env_sig": pair_env.signature,
}
print(json.dumps(out))
`;

    const pyJsonOutput = runPython(pyGenScript);
    const pyData = JSON.parse(pyJsonOutput);

    const pyKey = Buffer.from(pyData.key_hex, 'hex');
    expect(pyKey.length).toBe(32);

    // 1. Verify Python owner input bytes with Node parser
    const parsedOwner = canonicalOwnerInput(JSON.parse(pyData.owner_bytes));
    expect(parsedOwner.sha256).toBe(pyData.owner_sha256);
    expect(parsedOwner.bytes.toString('utf8')).toBe(pyData.owner_bytes);

    // 2. Verify Python pair artifact bytes with Node parser
    const parsedPair = parseRecoveryArtifact(pyData.pair_bytes);
    expect(parsedPair.sha256).toBe(pyData.pair_sha256);
    expect(parsedPair.text).toBe(pyData.pair_bytes);

    // 3. Verify Python signed envelope with Node verifier
    const verifiedPairEnv = verifyRecoveryEnvelope(pyData.pair_env_bytes, {
      pinnedB: pyData.b_fields,
      secretKey: pyKey
    });
    expect(verifiedPairEnv.envelope.signature).toBe(pyData.pair_env_sig);
    expect(verifiedPairEnv.artifact.sha256).toBe(pyData.pair_sha256);
  });

  test('loopback HTTP vectors pass the full chain cross-language only with explicit isolation', () => {
    const loopbackEndpoint = 'http://127.0.0.1:8443';
    const loopbackOptions = { isolatedLoopback: true };
    const loopbackOwner = { ...baseOwnerInput, endpoint: loopbackEndpoint };
    const ownerResult = canonicalOwnerInput(loopbackOwner, loopbackOptions);
    const loopbackB = { ...validB, endpoint: loopbackEndpoint, owner_input_sha256: ownerResult.sha256 };

    const pairArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-pair-v1',
      ...loopbackB,
      state: 'prepared',
      nonce: '1'.repeat(64),
      issued_at_ms: 1700000000000,
      expires_at_ms: 1700000000000 + PAIR_DEADLINE_MS,
      scopes: [validScopeQ]
    }, loopbackOptions);
    const attestationArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-attestation-v1',
      ...loopbackB,
      state: 'attested',
      nonce: '2'.repeat(64),
      pair_sha256: pairArtifact.sha256,
      challenge_nonce: pairArtifact.value.nonce,
      active_assignments: [validActiveObservation],
      historical_seals: [validHistSeal],
      max_known_fences: [validMaxFence],
      local_sample_high_water: 100
    }, loopbackOptions);
    const authArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-authorization-v1',
      ...loopbackB,
      state: 'staged',
      nonce: '3'.repeat(64),
      pair_sha256: pairArtifact.sha256,
      attestation_sha256: attestationArtifact.sha256,
      issued_at_ms: 1700000000100,
      expires_at_ms: pairArtifact.value.expires_at_ms,
      old_assignments: [validOldPointer],
      new_assignments: [validNewPointer],
      historical_seals: [validHistSeal]
    }, loopbackOptions);
    const switchDigests = recoverySwitchDigests({
      B: loopbackB,
      node_id: 'node-a',
      assignments: [validNewPointer],
      pair_sha256: pairArtifact.sha256,
      authorization_sha256: authArtifact.sha256,
      old_seals: [validHistSeal, validClosingSeal],
      new_assignments: [validNewPointer],
      local_sample_high_water: 100,
      isolatedLoopback: true
    });
    const receiptArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-activation-receipt-v1',
      ...loopbackB,
      state: 'switched',
      nonce: '4'.repeat(64),
      pair_sha256: pairArtifact.sha256,
      attestation_sha256: attestationArtifact.sha256,
      authorization_sha256: authArtifact.sha256,
      old_seals: [validHistSeal, validClosingSeal],
      new_assignments: [validNewPointer],
      active_map_sha256: switchDigests.active_map.sha256,
      transport_binding_sha256: switchDigests.transport_binding.sha256,
      local_sample_high_water: 100,
      switch_record_sha256: switchDigests.switch_record.sha256
    }, loopbackOptions);
    const ackArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-activation-ack-v1',
      ...loopbackB,
      state: 'activated',
      nonce: '5'.repeat(64),
      authorization_sha256: authArtifact.sha256,
      receipt_sha256: receiptArtifact.sha256,
      active_map_sha256: switchDigests.active_map.sha256,
      transport_binding_sha256: switchDigests.transport_binding.sha256
    }, loopbackOptions);
    const batchBytes = Buffer.from('v1-batch-loopback', 'utf8');
    const reqArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-replay-request-v1',
      ...loopbackB,
      state: 'replay',
      nonce: '6'.repeat(64),
      sent_at_ms: 1700000000500,
      receipt_sha256: receiptArtifact.sha256,
      cursor_before: 0,
      cursor_after: 10,
      batch_hex: batchBytes.toString('hex')
    }, loopbackOptions);
    const reqEnvelope = signRecoveryEnvelope({
      artifact: reqArtifact,
      signingCredentialId: loopbackB.fresh_credential_id,
      secretKey: testSecretKey,
      isolatedLoopback: true
    });
    const replayAckArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-replay-ack-v1',
      ...loopbackB,
      state: 'accepted',
      nonce: '6'.repeat(64),
      request_sha256: reqEnvelope.sha256,
      receipt_sha256: receiptArtifact.sha256,
      cursor_before: 0,
      cursor_after: 10,
      batch_id: '88888888-8888-4888-8888-888888888888',
      batch_body_sha256: sha256(batchBytes),
      ack_body_hex: Buffer.from('v1-ack-loopback', 'utf8').toString('hex')
    }, loopbackOptions);

    const payload = JSON.stringify({
      secret_key_hex: testSecretKey.toString('hex'),
      owner_raw: ownerResult.bytes.toString('utf8'),
      pair_raw: pairArtifact.text,
      att_raw: attestationArtifact.text,
      auth_raw: authArtifact.text,
      receipt_raw: receiptArtifact.text,
      ack_raw: ackArtifact.text,
      req_raw: reqArtifact.text,
      req_env_raw: reqEnvelope.text,
      replay_ack_raw: replayAckArtifact.text,
      b_fields: loopbackB
    });

    const pyScript = `
import json, sys
from sensors.sensor_recovery_protocol import (
    canonical_owner_input,
    parse_recovery_artifact,
    validate_recovery_artifact_context,
)

data = json.loads(sys.stdin.read())
opts = {"isolated_loopback": True}

owner_res = canonical_owner_input(data["owner_raw"].encode("utf-8"), opts)
pair_res = parse_recovery_artifact(data["pair_raw"].encode("utf-8"), opts)
att_res = parse_recovery_artifact(data["att_raw"].encode("utf-8"), opts)
auth_res = parse_recovery_artifact(data["auth_raw"].encode("utf-8"), opts)
receipt_res = parse_recovery_artifact(data["receipt_raw"].encode("utf-8"), opts)
ack_res = parse_recovery_artifact(data["ack_raw"].encode("utf-8"), opts)
req_res = parse_recovery_artifact(data["req_raw"].encode("utf-8"), opts)
rack_res = parse_recovery_artifact(data["replay_ack_raw"].encode("utf-8"), opts)

ctx = lambda **k: {**k, "isolated_loopback": True}
assert validate_recovery_artifact_context(pair_res, ctx(owner_input=owner_res, now_ms=1700000000050)) is True
assert validate_recovery_artifact_context(att_res, ctx(pair=pair_res)) is True
assert validate_recovery_artifact_context(auth_res, ctx(pair=pair_res, attestation=att_res, now_ms=1700000000150)) is True
assert validate_recovery_artifact_context(receipt_res, ctx(pair=pair_res, attestation=att_res, authorization=auth_res)) is True
assert validate_recovery_artifact_context(ack_res, ctx(authorization=auth_res, receipt=receipt_res)) is True
assert validate_recovery_artifact_context(req_res, ctx(receipt=receipt_res)) is True
assert validate_recovery_artifact_context(rack_res, ctx(replay_request=req_res, receipt=receipt_res, request_envelope=data["req_env_raw"].encode("utf-8"))) is True

# Without the explicit isolation flag the same loopback vectors are rejected
try:
    parse_recovery_artifact(data["pair_raw"].encode("utf-8"))
    raise SystemExit("loopback pair accepted without isolation")
except SystemExit:
    raise
except Exception:
    pass
print("OK")
`;

    expect(runPython(pyScript, payload).trim()).toBe('OK');

    // Node side: the same loopback envelopes verify only with the flag
    const verifiedReq = verifyRecoveryEnvelope(reqEnvelope.bytes, {
      pinnedB: loopbackB,
      secretKey: testSecretKey,
      isolatedLoopback: true
    });
    expect(verifiedReq.artifact.sha256).toBe(reqArtifact.sha256);
    expect(() => verifyRecoveryEnvelope(reqEnvelope.bytes, {
      pinnedB: loopbackB,
      secretKey: testSecretKey
    })).toThrow(/isolated/);
  });
});
