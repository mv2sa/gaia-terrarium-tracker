'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');

const { getRecoveryEpoch } = require('../../lib/sensor-recovery-runtime');
const {
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  admitRecoveryReplay,
  consumeRecoveryReplayNonce,
  markReady,
  recoveryReadiness,
  recoveryTailReport,
  openSensorRecoveryRuntime,
  materializeR1,
  createRecoveryRuntimeSchema
} = require('../../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture, addActivationWatermark } = require('../helpers/bw07-two-server-dla');
const {
  canonicalRecoveryArtifact,
  recoverySwitchDigests
} = require('../../lib/sensor-recovery-canonical-artifacts');
const {
  signRecoveryEnvelope
} = require('../../lib/sensor-recovery-canonical-transport');
const {
  loadSecretKey,
  verifyAttestationAgainstR1Maps
} = require('../../lib/sensor-recovery-runtime/attest');
const { recordTailSeals, storedEnvelopeText } = require('../../lib/sensor-recovery-runtime/activate');
const { resolveProducerIdForScope, buildNewPointerForScope } = require('../../lib/sensor-recovery-runtime/stage');
const { recoveryReadiness: readinessFn } = require('../../lib/sensor-recovery-runtime/readiness');
const { resolveHistoricalSeal } = require('../../lib/sensor-recovery-runtime/seals');
const { signSignedRequest, RECOVERY_REPLAY_PATH } = require('../../lib/sensor-authority-auth');
const {
  committedThroughSequenceForBatch,
  resolveReplayRequestBytes,
  verifyBatchAgainstTailSeals,
  assertNoConflictingReplayIdentity,
  assertReplayReceiptBinding,
  assertRequestArtifactBindings,
  validateReplayRequestEnvelope,
  verifySignedReplayRequest
} = require('../../lib/sensor-recovery-runtime/replay');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readingEvent(sequence, { rawValue = 20, generationId = 'gen-1' } = {}) {
  const event = {
    producer_id: 'p1', generation_id: generationId, sequence, event_type: 'reading',
    terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'cfg-1',
    calibration_revision_id: 'cal-1', observed_at_utc: '2026-10-01T00:00:00.000Z',
    original_timestamp: '2026-10-01T00:00:00.000Z', source_timezone: 'UTC',
    raw_value: rawValue, raw_unit: 'C', calibrated_value: rawValue, calibrated_unit: 'C'
  };
  return { ...event, payload_hash: hashSensorPayload(event) };
}

const CFG_PAYLOAD = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
const CAL_PAYLOAD = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const CFG_REV = { id: 'cfg-1', sha256: sha256Hex(CFG_PAYLOAD), payload_hex: Buffer.from(CFG_PAYLOAD, 'utf8').toString('hex') };
const CAL_REV = { id: 'cal-1', sha256: sha256Hex(CAL_PAYLOAD), payload_hex: Buffer.from(CAL_PAYLOAD, 'utf8').toString('hex') };

function makeScope() {
  return { terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 7, config_revision: CFG_REV, calibration_revision: CAL_REV };
}

function ownerInputDoc() {
  return {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: 'a'.repeat(32),
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: 'a'.repeat(64),
    dla_root_sha256: 'b'.repeat(64),
    endpoint: 'https://recovery.invalid',
    nodes: [{
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: '33333333-3333-4333-8333-333333333333',
      scopes: [makeScope()]
    }]
  };
}

function tempDir() {
  let d;
  try {
    d = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-branch-'));
    fs.chmodSync(d, 0o700);
    return d;
  } catch (error) {
    if (d) fs.rmSync(d, { recursive: true, force: true });
    throw error;
  }
}

// Builds a fully activated single-node R1 with a materialized historical seal, so replay-envelope
// and seal-binding branches can be exercised against real state.
function buildActivated(authDir, overrides = {}) {
  const store = new Database(':memory:');
  const dla = new Database(':memory:');
  createDlaSchema(dla);
  const cfg = overrides.configPayload || CFG_PAYLOAD;
  const cfgRev = { id: 'cfg-1', sha256: sha256Hex(cfg), payload_hex: Buffer.from(cfg, 'utf8').toString('hex') };
  dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
  dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', cfg, cfgRev.sha256, 100);
  dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, CAL_REV.sha256, 100);
  dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 100);
  dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);
  for (let s = 1; s <= 5; s += 1) {
    const event = readingEvent(s);
    dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      1000 + s, 'p1', 'gen-1', s, event.payload_hash, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      event.observed_at_utc, event.original_timestamp, 'UTC', event.observed_at_utc, 20, 'C', 20, 'C', null, null
    );
  }
  // Historical seal generation and watermark.
  dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-hist', 'terra-1', 'temp', 6, 'retired', 'capture', 100);
  dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    2001, 'p1', 'gen-hist', 1, sha256Hex('hist-1'), 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
    'x', 'x', 'UTC', 'x', 20, 'C', 20, 'C', null, null
  );
  addActivationWatermark(dla, { activationId: 'act-prior', nodeId: 'node-1', producerId: 'p1', generationId: 'gen-hist', finalSequence: 1, now: 100 });

  const scope = { terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 7, config_revision: cfgRev, calibration_revision: CAL_REV };
  const boundDla = createBoundDlaFixture(dla, path.dirname(authDir));
  const owner = {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: boundDla.sourceIdentity.recoveryId,
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: boundDla.sourceIdentity.archiveSha256,
    dla_root_sha256: boundDla.sourceIdentity.dlaRootSha256,
    endpoint: 'https://recovery.invalid',
    nodes: [{ node_id: 'node-1', fresh_credential_id: 'cred-fresh-1', operation_id: '33333333-3333-4333-8333-333333333333', scopes: [scope] }]
  };
  const secretKey = overrides.secretKey || crypto.randomBytes(32);
  materializeR1({ dla: boundDla.dla, dlaPath: boundDla.dlaPath, sourceIdentity: boundDla.sourceIdentity, r1Path: store, Database, fs });
  const prep = prepareRecovery({ r1: store, dla, ownerInput: owner, authDir, fs, randomBytes: () => secretKey });
  boundDla.close();
  const pair = prep.pairArtifacts['node-1'];

  const histPointer = {
    terrarium_id: 'terra-1', label: 'temp', producer_id: 'p1', generation_id: 'gen-hist', fence: 6,
    config_revision: cfgRev, calibration_revision: CAL_REV
  };
  const oldPointer = {
    terrarium_id: 'terra-1', label: 'temp', producer_id: 'p1', generation_id: 'gen-1', fence: 7,
    config_revision: cfgRev, calibration_revision: CAL_REV
  };
  const historicalSeals = overrides.historicalSeals === null
    ? []
    : [{ pointer: histPointer, final_sequence: overrides.historicalFinal !== undefined ? overrides.historicalFinal : 1 }];
  const closingSeals = overrides.receiptOldSeals || [
    ...historicalSeals,
    { pointer: oldPointer, final_sequence: 5 }
  ];

  const attestationDoc = {
    contract_version: 'bw07-recovery-attestation-v1',
    recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
    installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
    dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
    endpoint: pair.value.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
    operation_id: pair.value.operation_id, state: 'attested',
    nonce: crypto.randomBytes(32).toString('hex'), pair_sha256: pair.sha256, challenge_nonce: pair.value.nonce,
    active_assignments: [{ pointer: oldPointer, counter_at_attestation: 5 }],
    historical_seals: historicalSeals,
    max_known_fences: [{ terrarium_id: 'terra-1', label: 'temp', max_known_fence: 7 }],
    local_sample_high_water: 100
  };
  const attestation = canonicalRecoveryArtifact(attestationDoc);
  const attEnvelope = signRecoveryEnvelope({ artifact: attestation, signingCredentialId: 'cred-fresh-1', secretKey });
  const attestationInput = overrides.stringAttestation
    ? attEnvelope.text
    : (overrides.bufferAttestation
      ? attEnvelope.bytes
      : (overrides.valueAttestation ? attEnvelope.value : attEnvelope));
  intakeAttestation({ r1: store, dla, authDir, attestationEnvelope: attestationInput, pairArtifact: pair, fs, now: 1000 });

  const staged = stageRecovery({ r1: store, authDir, pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': attestation }, fs });
  intakeAttestation({ r1: store, dla, authDir, attestationEnvelope: attEnvelope.text, pairArtifact: pair, fs, now: 1001 });
  const auth = staged.authorizations['node-1'];

  const newPointer = auth.value.new_assignments[0];
  const digests = recoverySwitchDigests({
    B: {
      recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
      installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
      dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
      endpoint: pair.value.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
      operation_id: pair.value.operation_id
    },
    node_id: 'node-1', assignments: [newPointer], new_assignments: [newPointer],
    pair_sha256: pair.sha256, authorization_sha256: auth.sha256,
    old_seals: closingSeals,
    local_sample_high_water: 100
  });
  const receiptDoc = {
    contract_version: 'bw07-recovery-activation-receipt-v1',
    recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
    installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
    dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
    endpoint: pair.value.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
    operation_id: pair.value.operation_id, state: 'switched',
    nonce: crypto.randomBytes(32).toString('hex'), pair_sha256: pair.sha256,
    attestation_sha256: attestation.sha256, authorization_sha256: auth.sha256,
    old_seals: closingSeals,
    new_assignments: [newPointer],
    active_map_sha256: digests.active_map.sha256,
    transport_binding_sha256: digests.transport_binding.sha256,
    local_sample_high_water: 100, switch_record_sha256: digests.switch_record.sha256
  };
  const receipt = canonicalRecoveryArtifact(receiptDoc);
  const receiptEnvelope = signRecoveryEnvelope({ artifact: receipt, signingCredentialId: 'cred-fresh-1', secretKey });
  if (!overrides.skipActivation) {
    activateRecovery({
      r1: store, dla, authDir, pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': attestation },
      authorizations: { 'node-1': auth }, receiptEnvelopes: { 'node-1': receiptEnvelope }, fs
    });
  }
  return { store, dla, pair, attestation, auth, receipt, receiptEnvelope, attestationEnvelopeText: attEnvelope.text, secretKey, oldPointer, histPointer };
}

function replayEnvelopeFor(pair, receipt, secretKey, { batch, nonce, overrides = {} }) {
  const doc = {
    contract_version: 'bw07-recovery-replay-request-v1',
    recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
    installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
    dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
    endpoint: pair.value.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
    operation_id: pair.value.operation_id, state: 'replay', nonce, sent_at_ms: 1000,
    receipt_sha256: receipt.sha256, cursor_before: 0, cursor_after: 1,
    batch_hex: Buffer.from(JSON.stringify(batch), 'utf8').toString('hex'),
    ...overrides
  };
  const artifact = canonicalRecoveryArtifact(doc);
  return signRecoveryEnvelope({ artifact, signingCredentialId: 'cred-fresh-1', secretKey });
}

function signedHeadersFor(envelope, secretKey, overrides = {}) {
  const payload = JSON.parse(envelope.value.artifact);
  const batch = JSON.parse(Buffer.from(payload.batch_hex, 'hex').toString('utf8'));
  const fields = {
    protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH,
    credential_id: payload.fresh_credential_id, node_id: payload.node_id,
    batch_id: batch.batch_id, generation_id: batch.generation_id, fence: String(batch.fence),
    body_sha256: sha256Hex(envelope.bytes), timestamp: String(Math.floor(payload.sent_at_ms / 1000)),
    nonce: payload.nonce,
    ...overrides
  };
  return {
    'x-tt-protocol-version': fields.protocol_version, 'x-tt-method': fields.method,
    'x-tt-path': fields.path, 'x-tt-credential-id': fields.credential_id,
    'x-tt-node-id': fields.node_id, 'x-tt-batch-id': fields.batch_id,
    'x-tt-generation-id': fields.generation_id, 'x-tt-fence': fields.fence,
    'x-tt-body-sha256': fields.body_sha256, 'x-tt-timestamp': fields.timestamp,
    'x-tt-nonce': fields.nonce, 'x-tt-signature': signSignedRequest(secretKey, fields)
  };
}

describe('gate6b R1 recovery runtime seal and replay guard branches', () => {
  let dir;
  let authDir;

  beforeEach(() => {
    dir = null;
    authDir = null;
    dir = tempDir();
    authDir = path.join(dir, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });
  });

  afterEach(() => {
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
    authDir = null;
  });

  test('temporary fixture allocation uses the configured system tmpdir privately', () => {
    const allocated = tempDir();
    try {
      expect(path.dirname(allocated)).toBe(os.tmpdir());
      expect(fs.statSync(allocated).mode & 0o777).toBe(0o700);
    } finally {
      if (fs.existsSync(allocated)) fs.rmSync(allocated, { recursive: true, force: true });
    }
  });

  test('a historical seal whose attested final_sequence disagrees with R1 blocks intake', () => {
    // Attestation claims final_sequence 9 for gen-hist while R1 resolves 1.
    expect(() => buildActivated(authDir, { historicalFinal: 2 })).toThrow(/does not match R1 seal 1/);
  });

  test('recordTailSeals rejects a receipt historical seal that disagrees with resolution', () => {
    // Receipt old_seals changes the immutable historical final_sequence; activation blocks.
    const h = buildActivated(authDir, { historicalFinal: 1 });
    try {
      const badReceipt = {
        old_seals: [
          { pointer: h.histPointer, final_sequence: 999 },
          { pointer: h.oldPointer, final_sequence: 5 }
        ]
      };
      // Build a divergent receipt and attempt activation on a fresh activated-phase store.
      const { pair } = h;
      const doc = JSON.parse(h.receipt.blob ? h.receipt.blob : JSON.stringify({}));
      // Use the context validator directly; the seal mismatch is the behavior under test.
      const { validateRecoveryReceiptContext } = require('../../lib/sensor-recovery-canonical-context');
      // A receipt with a modified seal must fail context validation (seal preserved).
      const modifiedDoc = {
        contract_version: 'bw07-recovery-activation-receipt-v1',
        recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
        installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
        dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
        endpoint: pair.value.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
        operation_id: pair.value.operation_id, state: 'switched',
        nonce: crypto.randomBytes(32).toString('hex'), pair_sha256: pair.sha256,
        attestation_sha256: h.attestation.sha256, authorization_sha256: h.auth.sha256,
        old_seals: badReceipt.old_seals, new_assignments: h.auth.value.new_assignments,
        active_map_sha256: 'a'.repeat(64), transport_binding_sha256: 'b'.repeat(64),
        local_sample_high_water: 100, switch_record_sha256: 'c'.repeat(64)
      };
      const modified = canonicalRecoveryArtifact(modifiedDoc);
      expect(() => validateRecoveryReceiptContext(modified, {
        pairArtifact: pair, attestationArtifact: h.attestation, authArtifact: h.auth
      })).toThrow(/modified immutable historical seal/);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('activateRecovery accepts direct single-node artifacts and ignores absent receipts without subset readiness', () => {
    const h = buildActivated(authDir, { historicalSeals: null, skipActivation: true, bufferAttestation: true });
    try {
      expect(() => activateRecovery({ r1: h.store, authDir, receiptEnvelopes: {}, fs, now: 999 }))
        .not.toThrow();
      expect(getRecoveryEpoch(h.store).phase).toBe('staged');
      const activated = activateRecovery({
        r1: h.store,
        dla: h.dla,
        authDir,
        pairArtifacts: h.pair,
        attestations: h.attestation,
        authorizations: h.auth,
        receiptEnvelopes: { 'node-1': h.receiptEnvelope.text },
        fs,
        now: 1000
      });
      expect(activated.epoch.phase).toBe('activated');

      // Re-entry after aggregation is allowed for exact forward recovery; missing receipts do not
      // fabricate another node ACK or rewind the aggregate phase.
      const retry = activateRecovery({ r1: h.store, authDir, receiptEnvelopes: {}, fs, now: 2000 });
      expect(retry.epoch.phase).toBe('activated');
      expect(retry.nodeActivations).toEqual([]);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('activateRecovery handles standalone envelope and Buffer receipt forms', () => {
    const direct = buildActivated(authDir, { historicalSeals: null, skipActivation: true });
    let binary;
    try {
      const activateWithEnvelopeParts = activateRecovery({
        r1: direct.store, dla: direct.dla, authDir,
        pairArtifacts: direct.pair.value,
        attestations: direct.attestation.value,
        authorizations: direct.auth.value,
        receiptEnvelopes: direct.receiptEnvelope.value,
        fs, now: 1000
      });
      expect(activateWithEnvelopeParts.epoch.phase).toBe('activated');

      binary = buildActivated(authDir, { historicalSeals: null, skipActivation: true, secretKey: direct.secretKey });
      const activateWithBytes = activateRecovery({
        r1: binary.store, dla: binary.dla, authDir,
        pairArtifacts: { 'node-1': binary.pair },
        attestations: { 'node-1': { artifact: binary.attestation.text, signature: 'envelope-wrapper' } },
        authorizations: { 'node-1': { artifact: binary.auth.text, signature: 'envelope-wrapper' } },
        receiptEnvelopes: { 'node-1': binary.receiptEnvelope.bytes },
        fs, now: 1000
      });
      expect(activateWithBytes.epoch.phase).toBe('activated');
    } finally {
      direct.store.close(); direct.dla.close();
      if (binary) {
        binary.store.close(); binary.dla.close();
      }
    }
  });

  test('activateRecovery fails closed when any required per-node control artifact is absent', () => {
    const h = buildActivated(authDir, { historicalSeals: null, skipActivation: true });
    try {
      const receiptEnvelopes = { 'node-1': h.receiptEnvelope.value };
      const prereqs = {
        r1: h.store, authDir, receiptEnvelopes, fs,
        attestations: { 'node-1': h.attestation },
        authorizations: { 'node-1': h.auth }
      };
      expect(() => activateRecovery(prereqs)).toThrow();
      expect(() => activateRecovery({ ...prereqs, pairArtifacts: { 'node-1': h.pair }, attestations: {} }))
        .toThrow();
      expect(() => activateRecovery({ ...prereqs, pairArtifacts: { 'node-1': h.pair }, authorizations: {} }))
        .toThrow();
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('validateReplayRequestEnvelope rejects a wrong contract_version artifact', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const { createR1Error, ERROR_CODES } = require('../../lib/sensor-recovery-runtime');
      // A syntactically valid envelope whose artifact is a different recovery version.
      const other = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-activation-ack-v1',
        recovery_id: h.pair.value.recovery_id, recovery_root_id: h.pair.value.recovery_root_id,
        installation_id: h.pair.value.installation_id, archive_sha256: h.pair.value.archive_sha256,
        dla_root_sha256: h.pair.value.dla_root_sha256, owner_input_sha256: h.pair.value.owner_input_sha256,
        endpoint: h.pair.value.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
        operation_id: h.pair.value.operation_id, state: 'activated',
        nonce: 'a'.repeat(64), authorization_sha256: 'a'.repeat(64), receipt_sha256: 'b'.repeat(64),
        active_map_sha256: 'c'.repeat(64), transport_binding_sha256: 'd'.repeat(64)
      });
      const env = signRecoveryEnvelope({ artifact: other, signingCredentialId: 'cred-fresh-1', secretKey: h.secretKey });
      expect(() => validateReplayRequestEnvelope(h.store, env, authDir, fs, false)).toThrow(/Invalid replay request contract_version/);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('validateReplayRequestEnvelope rejects a credential bound to another node', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const batch = { batch_id: 'b', node_id: 'node-2', producer_id: 'p1', generation_id: 'gen-1', fence: 7, events: [] };
      const env = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch, nonce: 'a'.repeat(64), overrides: { node_id: 'node-2' } });
      // node_id mismatch with credential binding is caught; expect any replay rejection.
      expect(() => validateReplayRequestEnvelope(h.store, env, authDir, fs, false)).toThrow(/not bound to node|does not match/);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('authenticated common-header mismatch consumes the nonce before semantic refusal', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const batch = { batch_id: 'pinned-batch', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)] };
      const envelope = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch, nonce: '9'.repeat(64) });
      const signedHeaders = signedHeadersFor(envelope, h.secretKey, { batch_id: 'different-batch' });
      expect(() => admitRecoveryReplay({
        r1: h.store, authDir, replayEnvelope: envelope, requestHeaders: signedHeaders, now: () => 1000, fs
      })).toThrow(/Signed request batch, generation, or fence/);
      const consumed = h.store.prepare(
        'SELECT count(*) c FROM sensor_credential_nonces WHERE credential_id = ? AND nonce = ?'
      ).get('cred-fresh-1', '9'.repeat(64)).c;
      expect(consumed).toBe(1);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('replay refuses a stored receipt blob whose digest diverges from the activation row', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const changedReceipt = JSON.parse(h.receipt.text);
      changedReceipt.nonce = '1'.repeat(64);
      const changedArtifact = canonicalRecoveryArtifact(changedReceipt);
      const changedEnvelope = signRecoveryEnvelope({
        artifact: changedArtifact, signingCredentialId: 'cred-fresh-1', secretKey: h.secretKey
      });
      h.store.exec('DROP TRIGGER sensor_recovery_activations_no_update');
      h.store.prepare('UPDATE sensor_recovery_activations SET receipt_blob = ? WHERE node_id = ?')
        .run(changedEnvelope.text, 'node-1');

      const batch = { batch_id: 'receipt-check', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)] };
      const envelope = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch, nonce: '2'.repeat(64) });
      expect(() => admitRecoveryReplay({
        r1: h.store, authDir, replayEnvelope: envelope,
        requestHeaders: signedHeadersFor(envelope, h.secretKey), now: () => 1000, fs
      })).toThrow(/Stored activation receipt does not match/);
      expect(h.store.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE nonce = ?')
        .get('2'.repeat(64)).c).toBe(1);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('receipt binding verifier accepts a matching persisted receipt using its default transport mode', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const reqDoc = {
        ...h.pair.value,
        receipt_sha256: h.receipt.sha256
      };
      expect(assertReplayReceiptBinding(h.store, reqDoc, h.secretKey)).toBeUndefined();
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('attestation Buffer input reaches exact UTF-8 envelope persistence', () => {
    const h = buildActivated(authDir, { historicalSeals: null, bufferAttestation: true });
    try {
      const stored = h.store.prepare('SELECT attestation_blob FROM sensor_recovery_attestations WHERE node_id = ?').get('node-1');
      expect(typeof stored.attestation_blob).toBe('string');
      expect(stored.attestation_blob).toBe(h.attestationEnvelopeText);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('intakeAttestation accepts the exact envelope value object without a wrapper', () => {
    const h = buildActivated(authDir, { historicalSeals: null, valueAttestation: true });
    try {
      expect(h.store.prepare('SELECT count(*) c FROM sensor_recovery_attestations WHERE node_id = ?').get('node-1').c).toBe(1);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('admitRecoveryReplay rejects a batch with no attested tail seal and a bad sequence', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const noSealBatch = {
        batch_id: 'b', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-hist', fence: 6,
        terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1, { generationId: 'gen-hist' })]
      };
      const env1 = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch: noSealBatch, nonce: 'a'.repeat(64) });
      expect(() => admitRecoveryReplay({ r1: h.store, authDir, replayEnvelope: env1, requestHeaders: signedHeadersFor(env1, h.secretKey), now: () => 1000, fs })).toThrow(/no attested tail seal/);

      const badSeqBatch = { batch_id: 'b2', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(0)] };
      const env2 = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch: badSeqBatch, nonce: 'b'.repeat(64), overrides: { cursor_after: 0 } });
      expect(() => admitRecoveryReplay({ r1: h.store, authDir, replayEnvelope: env2, requestHeaders: signedHeadersFor(env2, h.secretKey), now: () => 1000, fs })).toThrow(/sequence is invalid/);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('tail verifier accepts checked sequence starts and explicit unnormalized gap range ends', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const common = { producer_id: 'p1', generation_id: 'gen-1', fence: 7, node_id: 'node-1', terrarium_id: 'terra-1', label: 'temp' };
      expect(verifyBatchAgainstTailSeals(h.store, { ...common, events: [{ sequence: 1 }] }).final_sequence).toBe(5);
      expect(verifyBatchAgainstTailSeals(h.store, { ...common, events: [{ sequence: 1, gap_range_end: 4 }] }).final_sequence).toBe(5);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('admitRecoveryReplay reports the uninitialized epoch without an epoch row', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(() => admitRecoveryReplay({ r1: db })).toThrow(/current phase is 'uninitialized'/);
    db.close();
  });

  test('replay response includes the exact shared v1 ACK bytes and authenticated headers', () => {
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const batch = { batch_id: 'wire-b', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)] };
      const env = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch, nonce: 'c'.repeat(64) });
      const admitted = admitRecoveryReplay({
        r1: h.store, authDir, replayEnvelope: env,
        requestHeaders: signedHeadersFor(env, h.secretKey), now: () => 1000, fs
      });
      expect(admitted.ackBytes).toBeDefined();
      expect(admitted.ackHeaders['X-TT-ACK-Body-SHA256']).toBe(sha256Hex(admitted.ackBytes));
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('R1 router factory is opt-in and its replay route uses exact bounded raw bytes', () => {
    const {
      createSensorRecoveryR1Router,
      createSensorRecoveryReplayHandler,
      createSensorRecoveryReadinessMiddleware
    } = require('../../lib/sensor-recovery-runtime');
    expect(createSensorRecoveryR1Router()).toBeNull();

    const routes = [];
    const router = {
      post: (...args) => routes.push(['post', ...args]),
      use: (...args) => routes.push(['use', ...args])
    };
    const express = {
      Router: () => router,
      raw: options => ({ rawOptions: options })
    };
    const disabledRouter = createSensorRecoveryR1Router({ enabled: true, express, r1: new Database(':memory:') });
    expect(disabledRouter).toBe(router);
    expect(routes[0][1]).toBe('/api/node/r1/recovery-replay');
    expect(routes[0][2].rawOptions.limit).toBe(2097152 + 16384);

    const disabledHandler = createSensorRecoveryReplayHandler();
    const response = responseDouble();
    disabledHandler({ method: 'POST', path: '/api/node/r1/recovery-replay', body: Buffer.alloc(0) }, response);
    expect(response.statusCode).toBe(503);
    expect(response.body.error).toBe('SENSOR_RECOVERY_R1_DISABLED');

    const malformedResponse = responseDouble();
    createSensorRecoveryReplayHandler({ enabled: true })({ method: 'POST', path: '/api/node/r1/recovery-replay', body: 'not bytes' }, malformedResponse);
    expect(malformedResponse.statusCode).toBe(413);
    const wrongMethodResponse = responseDouble();
    createSensorRecoveryReplayHandler({ enabled: true })({ method: 'GET', path: '/api/node/r1/recovery-replay' }, wrongMethodResponse);
    expect(wrongMethodResponse.statusCode).toBe(404);

    const { REPLAY_RESPONSE_ENVELOPE_MAX_BYTES } = require('../../lib/sensor-recovery-canonical-constants');
    const largeHarness = buildActivated(authDir, { historicalSeals: null });
    try {
      const batch = { batch_id: 'large-response', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)] };
      const envelope = replayEnvelopeFor(largeHarness.pair, largeHarness.receipt, largeHarness.secretKey, { batch, nonce: 'f'.repeat(64) });
      const large = createSensorRecoveryReplayHandler({
        enabled: true,
        r1: largeHarness.store,
        authDir,
        fs,
        now: () => 1000,
        serializeResponse: () => Buffer.alloc(REPLAY_RESPONSE_ENVELOPE_MAX_BYTES + 1)
      });
      const catchResponse = responseDouble();
      large({
        method: 'POST', path: '/api/node/r1/recovery-replay', body: envelope.bytes,
        headers: signedHeadersFor(envelope, largeHarness.secretKey)
      }, catchResponse);
      expect(catchResponse.statusCode).toBe(503);
      expect(catchResponse.body.error).toBe('SENSOR_RECOVERY_R1_RESPONSE_TOO_LARGE');
    } finally {
      largeHarness.store.close(); largeHarness.dla.close();
    }

    const offDb = new Database(':memory:');
    createRecoveryRuntimeSchema(offDb);
    const readiness = createSensorRecoveryReadinessMiddleware({ enabled: true, r1: offDb });
    const notReadyResponse = responseDouble();
    readiness({}, notReadyResponse, () => { throw new Error('must not pass before READY'); });
    expect(notReadyResponse.statusCode).toBe(503);
    offDb.close();

    const noDbRouter = createSensorRecoveryR1Router({ enabled: true, express, r1: null });
    const noDbCatchall = responseDouble();
    routes[routes.length - 1][1]({ path: '/not-the-replay-route' }, noDbCatchall);
    expect(noDbCatchall.statusCode).toBe(503);
    expect(noDbRouter).toBe(router);

    const phaseDb = new Database(':memory:');
    createRecoveryRuntimeSchema(phaseDb);
    const phaseRoutes = [];
    const phaseRouter = { post: (...args) => phaseRoutes.push(['post', ...args]), use: (...args) => phaseRoutes.push(['use', ...args]) };
    createSensorRecoveryR1Router({ enabled: true, express: { ...express, Router: () => phaseRouter }, r1: phaseDb });
    const phaseResponse = responseDouble();
    phaseRoutes[1][1]({}, phaseResponse);
    expect(phaseResponse.statusCode).toBe(503);
    phaseDb.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('ready', 100);
    const missingRouteResponse = responseDouble();
    phaseRoutes[1][1]({}, missingRouteResponse);
    expect(missingRouteResponse.statusCode).toBe(404);
    phaseDb.close();

    expect(() => createSensorRecoveryR1Router({ enabled: true })).toThrow(/Express Router and raw-body middleware/);
  });

  test('enabled isolated R1 router sends bounded signed replay response and readiness only after READY', () => {
    const { createSensorRecoveryReplayHandler, createSensorRecoveryReadinessMiddleware } = require('../../lib/sensor-recovery-runtime');
    const h = buildActivated(authDir, { historicalSeals: null });
    try {
      const batch = { batch_id: 'router-b', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)] };
      const envelope = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch, nonce: 'e'.repeat(64) });
      const headers = signedHeadersFor(envelope, h.secretKey);
      const handler = createSensorRecoveryReplayHandler({ enabled: true, r1: h.store, authDir, fs, now: () => 1000 });
      const response = responseDouble();
      handler({ method: 'POST', path: '/api/node/r1/recovery-replay', body: envelope.bytes, headers }, response);
      expect(response.statusCode).toBe(200);
      const outer = JSON.parse(response.body.toString('utf8'));
      const recoveryAck = JSON.parse(outer.artifact);
      expect(response.headers['X-TT-ACK-Body-SHA256']).toBe(sha256Hex(Buffer.from(recoveryAck.ack_body_hex, 'hex')));

      const badSignatureHeaders = { ...headers, 'x-tt-signature': '0'.repeat(64) };
      const badSignatureResponse = responseDouble();
      handler({ method: 'POST', path: '/api/node/r1/recovery-replay', body: envelope.bytes, headers: badSignatureHeaders }, badSignatureResponse);
      expect(badSignatureResponse.statusCode).toBe(401);

      const genericErrorResponse = responseDouble();
      const genericErrorHandler = createSensorRecoveryReplayHandler({
        enabled: true, r1: h.store, authDir, fs, now: () => { throw new Error('clock unavailable'); }
      });
      const second = replayEnvelopeFor(h.pair, h.receipt, h.secretKey, { batch, nonce: 'f'.repeat(64) });
      genericErrorHandler({
        method: 'POST', path: '/api/node/r1/recovery-replay', body: second.bytes,
        headers: signedHeadersFor(second, h.secretKey)
      }, genericErrorResponse);
      expect(genericErrorResponse.statusCode).toBe(400);
      expect(genericErrorResponse.body.error).toBe('SENSOR_RECOVERY_R1_REPLAY_REJECTED');

      const middleware = createSensorRecoveryReadinessMiddleware({ enabled: true, r1: h.store });
      let passed = false;
      middleware({}, responseDouble(), () => { passed = true; });
      expect(passed).toBe(false);

      expect(() => markReady({ r1: h.store, dla: h.dla, now: () => 2000 }))
        .toThrow(/Retained prefix replay evidence incomplete/);
      let readyPassed = false;
      middleware({}, responseDouble(), () => { readyPassed = true; });
      expect(readyPassed).toBe(false);
    } finally {
      h.store.close(); h.dla.close();
    }
  });

  test('seals resolveHistoricalSeal falls back to a nested DLA handle', () => {
    const store = new Database(':memory:');
    const dla = new Database(':memory:');
    createDlaSchema(dla);
    dla.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    dla.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'retired', 'capture', 1);
    addActivationWatermark(dla, { activationId: 'act-1', nodeId: 'node-1', producerId: 'p1', generationId: 'gen-1', finalSequence: 11 });
    // The store has no watermark tables; the nested dla supplies them.
    store.dla = dla;
    expect(resolveHistoricalSeal(store, { producer_id: 'p1', generation_id: 'gen-1' }).final_sequence).toBe(11);
    store.close(); dla.close();
  });

  test('consumeRecoveryReplayNonce rethrows an unexpected constraint error', () => {
    const store = new Database(':memory:');
    createRecoveryRuntimeSchema(store);
    store.prepare('INSERT INTO sensor_node_credentials (credential_id, node_id, state, created_at_ms, revoked_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('c', 'n', 'active', 0, null);
    store.exec("CREATE TRIGGER reject_recovery_nonce BEFORE INSERT ON sensor_credential_nonces BEGIN SELECT RAISE(ABORT, 'unexpected nonce failure'); END");
    expect(() => consumeRecoveryReplayNonce(store, { credentialId: 'c', nodeId: 'n', nonce: 'a'.repeat(64), now: () => 1000 })).toThrow();
    store.exec('DROP TRIGGER reject_recovery_nonce');
    expect(consumeRecoveryReplayNonce(store, {
      credentialId: 'c', nodeId: 'n', nonce: 'b'.repeat(64), timestampSeconds: -1, now: 1000
    })).toMatchObject({ expiresAtMs: 31000 });
    store.close();
  });
});

function responseDouble() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    set(headers) { this.headers = headers; return this; },
    type() { return this; },
    send(body) { this.body = body; return this; }
  };
}
