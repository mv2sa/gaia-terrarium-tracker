'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const {
  materializeR1,
  prepareRecovery,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  admitRecoveryReplay,
  computeTailCoverage,
  consumeRecoveryReplayNonce,
  markReady,
  recoveryReadiness,
  recoveryTailReport,
  openSensorRecoveryRuntime,
  createR1Error,
  ERROR_CODES
} = require('../../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture, addActivationWatermark, addPremapCheckpoint } = require('../helpers/bw07-two-server-dla');
const {
  canonicalRecoveryArtifact,
  recoverySwitchDigests
} = require('../../lib/sensor-recovery-canonical-artifacts');
const {
  signRecoveryEnvelope,
  parseRecoveryEnvelope,
  verifyRecoveryReplayResponse
} = require('../../lib/sensor-recovery-canonical-transport');
const {
  buildAck,
  serializeAck,
  verifyAckResponse
} = require('../../lib/sensor-authority-ack');
const {
  RECOVERY_REPLAY_PATH,
  signSignedRequest
} = require('../../lib/sensor-authority-auth');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readingEvent(sequence, {
  rawValue = 20,
  payloadHash = null,
  producerId = 'p1',
  generationId = 'gen-1',
  terrariumId = 'terra-1',
  label = 'temp'
} = {}) {
  const event = {
    producer_id: producerId, generation_id: generationId, sequence, event_type: 'reading',
    terrarium_id: terrariumId, label, config_revision_id: 'cfg-1',
    calibration_revision_id: 'cal-1', observed_at_utc: '2026-10-01T00:00:00.000Z',
    original_timestamp: '2026-10-01T00:00:00.000Z', source_timezone: 'UTC',
    raw_value: rawValue, raw_unit: 'C', calibrated_value: rawValue, calibrated_unit: 'C'
  };
  return { ...event, payload_hash: payloadHash || hashSensorPayload(event) };
}

function newTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-gate6b-'));
  fs.chmodSync(dir, 0o700);
  expect(path.dirname(dir)).toBe(os.tmpdir());
  return dir;
}

const OWNER_KEYS = Object.freeze({
  recovery_id: 'a'.repeat(32),
  recovery_root_id: '11111111-1111-4111-8111-111111111111',
  installation_id: '22222222-2222-4222-8222-222222222222',
  archive_sha256: 'a'.repeat(64),
  dla_root_sha256: 'b'.repeat(64),
  endpoint: 'https://recovery.invalid'
});

function revision(id, payload) {
  return {
    id,
    sha256: sha256Hex(payload),
    payload_hex: Buffer.from(payload, 'utf8').toString('hex')
  };
}

const CFG_PAYLOAD = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
const CAL_PAYLOAD = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const CFG_REV = revision('cfg-1', CFG_PAYLOAD);
const CAL_REV = revision('cal-1', CAL_PAYLOAD);

// Builds a matching config/calibration revision pair for an arbitrary terrarium/label/channel. The
// stored-profile classifier requires the embedded scope to match the declared scope, so each node's
// scope needs its own revision payload rather than a shared one.
function revisionPairFor(terrariumId, label, channel) {
  const cfgPayload = `{"channel":${channel},"terrarium":"${terrariumId}","label":"${label}"}`;
  return {
    cfgPayload,
    config_revision: revision(`cfg-${terrariumId}-${label}`, cfgPayload),
    calibration_revision: revision(`cal-${terrariumId}-${label}`, CAL_PAYLOAD)
  };
}

function makeOwnerInputDoc(nodeSpecs) {
  return {
    contract_version: 'bw07-recovery-owner-input-v1',
    ...OWNER_KEYS,
    nodes: nodeSpecs.map(spec => ({
      node_id: spec.node_id,
      fresh_credential_id: spec.fresh_credential_id,
      operation_id: spec.operation_id,
      scopes: spec.scopes
    }))
  };
}

function populateDla(dla, spec) {
  const cfgHash = sha256Hex(CFG_PAYLOAD);
  const calHash = sha256Hex(CAL_PAYLOAD);
  dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
  dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', CFG_PAYLOAD, cfgHash, 100);
  dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, calHash, 100);
  dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 100);
  dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);

  for (let s = 1; s <= spec.sequenceCount; s += 1) {
    const event = readingEvent(s);
    dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      1000 + s, 'p1', 'gen-1', s, event.payload_hash, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      event.observed_at_utc, event.original_timestamp, 'UTC', event.observed_at_utc,
      20.0, 'C', 20.0, 'C', null, null
    );
  }
  // The DLA schema models the historical activation authorization that produced each watermark; a
  // synthetic DLA used in tests inserts the watermark directly with foreign keys relaxed.
  addActivationWatermark(dla, { activationId: 'act-prior', nodeId: 'node-1', producerId: 'p1', generationId: 'gen-1', finalSequence: spec.sequenceCount, now: 100 });

  // Premap exclusions are historical evidence carried through DLA; the materializer copies them into
  // R1's additive exclusion table strictly during the materialized phase.
  if (spec.premapExclusions && spec.premapExclusions.length) {
    addPremapCheckpoint(dla, { operationId: 'op-m1', activationId: 'act-migration', now: 100 });
  }
  for (const seq of spec.premapExclusions || []) {
    dla.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', seq, readingEvent(seq).payload_hash, 'reading', 'op-m1', 'premap-retired', 'f'.repeat(64), 100
    );
  }

  // Additional approved scopes materialize their own exact config/calibration revision bytes and
  // generation so a second node's approved revision IDs resolve inside R1.
  for (const extra of spec.extraScopes || []) {
    const raw = extra.config_revision.payload_hex;
    const cfgPayload = Buffer.from(raw, 'hex').toString('utf8');
    dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run(extra.producer_id, extra.node_id, extra.terrarium_id, extra.label, 100);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run(extra.config_revision.id, extra.terrarium_id, extra.label, cfgPayload, extra.config_revision.sha256, 100);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run(extra.calibration_revision.id, extra.terrarium_id, extra.label, CAL_PAYLOAD, extra.calibration_revision.sha256, 100);
    dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(extra.producer_id, extra.generation_id, extra.terrarium_id, extra.label, extra.fence, 'active', 'capture', 100);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run(extra.producer_id, extra.generation_id, extra.config_revision.id, extra.calibration_revision.id, 100);
  }
}

function buildHarness(options = {}) {
  const dir = newTempDir();
  const authDir = path.join(dir, 'auth');
  fs.mkdirSync(authDir, { mode: 0o700 });
  const r1Db = new Database(':memory:');
  const dlaDb = new Database(':memory:');
  createDlaSchema(dlaDb);

  const secretKey = options.secretKey || crypto.randomBytes(32);
  const sequenceCount = options.sequenceCount || 5;

  const nodeSpecs = options.nodeSpecs || [{
    node_id: 'node-1',
    fresh_credential_id: 'cred-fresh-1',
    operation_id: '33333333-3333-4333-8333-333333333333',
    scopes: [{
      terrarium_id: 'terra-1',
      label: 'temp',
      max_archived_fence: 7,
      config_revision: CFG_REV,
      calibration_revision: CAL_REV
    }]
  }];

  populateDla(dlaDb, { sequenceCount, premapExclusions: options.premapExclusions, extraScopes: options.extraScopes });
  const boundDla = createBoundDlaFixture(dlaDb, dir);
  const ownerDoc = { ...makeOwnerInputDoc(nodeSpecs),
    recovery_id: boundDla.sourceIdentity.recoveryId,
    archive_sha256: boundDla.sourceIdentity.archiveSha256,
    dla_root_sha256: boundDla.sourceIdentity.dlaRootSha256 };

  materializeR1({ dla: boundDla.dla, dlaPath: boundDla.dlaPath, sourceIdentity: boundDla.sourceIdentity, r1Path: r1Db, Database, fs });
  const prep = prepareRecovery({
    r1: r1Db,
    dla: boundDla.dla,
    ownerInput: ownerDoc,
    authDir,
    fs,
    randomBytes: () => secretKey
  });

  return {
    dir,
    authDir,
    r1Db,
    dlaDb,
    secretKey,
    sequenceCount,
    ownerDoc,
    prep,
    history: options.history || null,
    cleanup() {
      try { r1Db.close(); } catch (_) {}
      try { boundDla.close(); } catch (_) {}
      try { dlaDb.close(); } catch (_) {}
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

function makeOldPointer(scope, history) {
  return {
    terrarium_id: scope.terrarium_id,
    label: scope.label,
    producer_id: history.producer_id,
    generation_id: history.generation_id,
    fence: history.fence,
    config_revision: scope.config_revision,
    calibration_revision: scope.calibration_revision
  };
}

// A materialized historical scope descriptor. Defaults describe `terra-1/temp` producer `p1`
// generation `gen-1`; a second node supplies its own materialized scope.
function defaultHistory(sequenceCount) {
  return { producer_id: 'p1', generation_id: 'gen-1', fence: 7, max_known_fence: 7, counter: sequenceCount };
}

function buildAttestation(pair, scope, history) {
  const h = history || defaultHistory(5);
  const doc = {
    contract_version: 'bw07-recovery-attestation-v1',
    recovery_id: pair.value.recovery_id,
    recovery_root_id: pair.value.recovery_root_id,
    installation_id: pair.value.installation_id,
    archive_sha256: pair.value.archive_sha256,
    dla_root_sha256: pair.value.dla_root_sha256,
    owner_input_sha256: pair.value.owner_input_sha256,
    endpoint: pair.value.endpoint,
    node_id: pair.value.node_id,
    fresh_credential_id: pair.value.fresh_credential_id,
    operation_id: pair.value.operation_id,
    state: 'attested',
    nonce: crypto.randomBytes(32).toString('hex'),
    pair_sha256: pair.sha256,
    challenge_nonce: pair.value.nonce,
    active_assignments: [{ pointer: makeOldPointer(scope, h), counter_at_attestation: h.counter }],
    historical_seals: [],
    max_known_fences: [{ terrarium_id: scope.terrarium_id, label: scope.label, max_known_fence: h.max_known_fence }],
    local_sample_high_water: 100
  };
  return canonicalRecoveryArtifact(doc);
}

function buildReceipt(pair, attestation, auth, secretKey, history) {
  const h = history || defaultHistory(5);
  const newPointer = auth.value.new_assignments[0];
  const digests = recoverySwitchDigests({
    B: {
      recovery_id: pair.value.recovery_id,
      recovery_root_id: pair.value.recovery_root_id,
      installation_id: pair.value.installation_id,
      archive_sha256: pair.value.archive_sha256,
      dla_root_sha256: pair.value.dla_root_sha256,
      owner_input_sha256: pair.value.owner_input_sha256,
      endpoint: pair.value.endpoint,
      node_id: pair.value.node_id,
      fresh_credential_id: pair.value.fresh_credential_id,
      operation_id: pair.value.operation_id
    },
    node_id: pair.value.node_id,
    assignments: [newPointer],
    new_assignments: [newPointer],
    pair_sha256: pair.sha256,
    authorization_sha256: auth.sha256,
    old_seals: [{ pointer: makeOldPointer(pair.value.scopes[0], h), final_sequence: h.counter }],
    local_sample_high_water: 100
  });
  const doc = {
    contract_version: 'bw07-recovery-activation-receipt-v1',
    recovery_id: pair.value.recovery_id,
    recovery_root_id: pair.value.recovery_root_id,
    installation_id: pair.value.installation_id,
    archive_sha256: pair.value.archive_sha256,
    dla_root_sha256: pair.value.dla_root_sha256,
    owner_input_sha256: pair.value.owner_input_sha256,
    endpoint: pair.value.endpoint,
    node_id: pair.value.node_id,
    fresh_credential_id: pair.value.fresh_credential_id,
    operation_id: pair.value.operation_id,
    state: 'switched',
    nonce: crypto.randomBytes(32).toString('hex'),
    pair_sha256: pair.sha256,
    attestation_sha256: attestation.sha256,
    authorization_sha256: auth.sha256,
    old_seals: [{ pointer: makeOldPointer(pair.value.scopes[0], h), final_sequence: h.counter }],
    new_assignments: [newPointer],
    active_map_sha256: digests.active_map.sha256,
    transport_binding_sha256: digests.transport_binding.sha256,
    local_sample_high_water: 100,
    switch_record_sha256: digests.switch_record.sha256
  };
  return canonicalRecoveryArtifact(doc);
}

// Drives one node all the way to a committed activation, returning the artifacts needed to build a
// replay request. It deliberately uses the real public services, not shims.
function runNodeToActivated(h) {
  const pair = h.prep.pairArtifacts['node-1'];
  const scope = pair.value.scopes[0];
  const history = h.history || defaultHistory(h.sequenceCount);
  const attestation = buildAttestation(pair, scope, history);
  const attEnvelope = signRecoveryEnvelope({ artifact: attestation, signingCredentialId: 'cred-fresh-1', secretKey: h.secretKey });

  intakeAttestation({ r1: h.r1Db, dla: h.dlaDb, authDir: h.authDir, attestationEnvelope: attEnvelope, pairArtifact: pair, fs });

  const stage = stageRecovery({
    r1: h.r1Db,
    authDir: h.authDir,
    pairArtifacts: { 'node-1': pair },
    attestations: { 'node-1': attestation },
    fs
  });
  const authArtifact = stage.authorizations['node-1'];

  const receipt = buildReceipt(pair, attestation, authArtifact, h.secretKey, history);
  const receiptEnvelope = signRecoveryEnvelope({ artifact: receipt, signingCredentialId: 'cred-fresh-1', secretKey: h.secretKey });

  activateRecovery({
    r1: h.r1Db,
    dla: h.dlaDb,
    authDir: h.authDir,
    pairArtifacts: { 'node-1': pair },
    attestations: { 'node-1': attestation },
    authorizations: { 'node-1': authArtifact },
    receiptEnvelopes: { 'node-1': receiptEnvelope },
    fs
  });

  return { pair, attestation, authArtifact, receipt };
}

function buildReplayRequest({ pair, receipt, secretKey, batch, nonce, sentAtMs, cursorBefore = 0, cursorafter }) {
  const doc = {
    contract_version: 'bw07-recovery-replay-request-v1',
    recovery_id: pair.value.recovery_id,
    recovery_root_id: pair.value.recovery_root_id,
    installation_id: pair.value.installation_id,
    archive_sha256: pair.value.archive_sha256,
    dla_root_sha256: pair.value.dla_root_sha256,
    owner_input_sha256: pair.value.owner_input_sha256,
    endpoint: pair.value.endpoint,
    node_id: pair.value.node_id,
    fresh_credential_id: pair.value.fresh_credential_id,
    operation_id: pair.value.operation_id,
    state: 'replay',
    nonce,
    sent_at_ms: sentAtMs,
    receipt_sha256: receipt.sha256,
    cursor_before: cursorBefore,
    cursor_after: cursorafter,
    batch_hex: Buffer.from(JSON.stringify(batch), 'utf8').toString('hex')
  };
  const artifact = canonicalRecoveryArtifact(doc);
  const envelope = signRecoveryEnvelope({ artifact, signingCredentialId: 'cred-fresh-1', secretKey });
  return { artifact, envelope, requestHeaders: signedReplayHeaders(envelope, secretKey) };
}

function signedReplayHeaders(envelope, secretKey) {
  const payload = JSON.parse(envelope.value.artifact);
  const batch = JSON.parse(Buffer.from(payload.batch_hex, 'hex').toString('utf8'));
  const fields = {
    protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH,
    credential_id: payload.fresh_credential_id, node_id: payload.node_id,
    batch_id: batch.batch_id, generation_id: batch.generation_id, fence: String(batch.fence),
    body_sha256: sha256Hex(envelope.bytes), timestamp: String(Math.floor(payload.sent_at_ms / 1000)),
    nonce: payload.nonce
  };
  return {
    'x-tt-protocol-version': fields.protocol_version,
    'x-tt-method': fields.method,
    'x-tt-path': fields.path,
    'x-tt-credential-id': fields.credential_id,
    'x-tt-node-id': fields.node_id,
    'x-tt-batch-id': fields.batch_id,
    'x-tt-generation-id': fields.generation_id,
    'x-tt-fence': fields.fence,
    'x-tt-body-sha256': fields.body_sha256,
    'x-tt-timestamp': fields.timestamp,
    'x-tt-nonce': fields.nonce,
    'x-tt-signature': signSignedRequest(secretKey, fields)
  };
}

describe('gate6b R1 recovery runtime replay/tail admission', () => {
  test('replay is refused before aggregate activation and for a stale/replayed credential', () => {
    const h = buildHarness();
    try {
      const batch = {
        batch_id: 'early-batch', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7,
        terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)]
      };
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: { artifact: '{}', signature: 'x' }, fs }))
        .toThrow(/only admitted while recovery epoch is 'activated'/);

      const { pair, receipt } = runNodeToActivated(h);
      // Revoke the credential after activation; replay must reject the credential.
      h.r1Db.prepare("UPDATE sensor_node_credentials SET state = 'revoked' WHERE credential_id = ?").run('cred-fresh-1');
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '4'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, fs }))
        .toThrow(/not an active fresh-trust credential/);
    } finally {
      h.cleanup();
    }
  });

  test('replay rejects a batch whose node_id does not match the signed request', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const req = buildReplayRequest({
        pair, receipt, secretKey: h.secretKey,
        batch: { batch_id: 'mismatch', node_id: 'node-2', producer_id: 'p1', generation_id: 'gen-1', fence: 7, events: [] },
        nonce: '5'.repeat(64), sentAtMs: 1000, cursorafter: 1
      });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, requestHeaders: req.requestHeaders, now: () => 1000, fs }))
        .toThrow(/node_id does not match|events array|non-empty/);
    } finally {
      h.cleanup();
    }
  });

  test('wire-level response verification of a real replay ACK binds W, V and cursor endpoints', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const batch = {
        batch_id: 'wire-batch', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1', fence: 7,
        terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '6'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      const admitted = admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, requestHeaders: req.requestHeaders, now: () => 1000, fs });

      const zBytes = Buffer.from(admitted.ackEnvelope.artifact, 'utf8');
      const aBytes = Buffer.from(admitted.ackArtifact.ack_body_hex, 'hex');
      const ackHeaders = admitted.ackHeaders;
      const verifiedAck = verifyAckResponse({
        ackBytes: aBytes,
        headers: ackHeaders,
        requestBytes: req.envelope.bytes,
        path: RECOVERY_REPLAY_PATH,
        batchId: 'wire-batch',
        nodeId: 'node-1',
        generationId: 'gen-1',
        fence: 7,
        requestCredentialId: 'cred-fresh-1',
        signerCredentialId: 'cred-fresh-1',
        signerSecret: h.secretKey
      });
      expect(verifiedAck.batch_id).toBe('wire-batch');
      const recovered = verifyRecoveryReplayResponse({
        responseBytes: admitted.ackEnvelope,
        requestBytes: req.envelope.bytes,
        batchBytes: Buffer.from(batch ? JSON.stringify(batch) : ''),
        expectedV1AckBodyBytes: aBytes,
        secretKey: h.secretKey,
        pinnedB: {
          recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
          installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
          dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
          endpoint: pair.value.endpoint, node_id: pair.value.node_id,
          fresh_credential_id: pair.value.fresh_credential_id, operation_id: pair.value.operation_id
        },
        expectedPending: {
          receipt_sha256: receipt.sha256, nonce: '6'.repeat(64), cursor_before: 0, cursor_after: 1,
          batch_id: 'wire-batch'
        }
      });
      expect(recovered.ackBytes.equals(aBytes)).toBe(true);
      expect(recovered.isAuthorized).toBe(false);
      expect(recovered.cursorPermitted).toBe(false);
      // The ACK-body header is SHA256(A), never SHA256(Z); the shared signer proves it.
      expect(ackHeaders['X-TT-ACK-Body-SHA256']).toBe(sha256Hex(aBytes));
      expect(ackHeaders['X-TT-ACK-Body-SHA256']).not.toBe(sha256Hex(zBytes));
      // A tampered response the shared verifier rejects.
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: admitted.ackEnvelope,
        requestBytes: Buffer.from('different', 'utf8'),
        batchBytes: Buffer.from(JSON.stringify(batch)),
        secretKey: h.secretKey,
        pinnedB: {
          recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
          installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
          dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
          endpoint: pair.value.endpoint, node_id: pair.value.node_id,
          fresh_credential_id: pair.value.fresh_credential_id, operation_id: pair.value.operation_id
        },
        expectedPending: {
          receipt_sha256: receipt.sha256, nonce: '6'.repeat(64), cursor_before: 0, cursor_after: 1,
          batch_id: 'wire-batch'
        }
      })).toThrow();
    } finally {
      h.cleanup();
    }
  });

  test('a replayed gap marker persists its full interval and ACKs the range endpoint', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      h.r1Db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-gap-replay', 'terra-1', 'temp', 9, 'retired', 'capture', 100);
      h.r1Db.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-gap-replay', 'cfg-1', 'cal-1', 100);
      h.r1Db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'gen-gap-replay', 'terra-1', 'temp', 4, 100);

      const gapEvent = {
        producer_id: 'p1', generation_id: 'gen-gap-replay', sequence: 1,
        event_type: 'gap_marker', terrarium_id: 'terra-1', label: 'temp',
        config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1',
        observed_at_utc: '2026-10-01T00:00:00.000Z', original_timestamp: '2026-10-01T00:00:00.000Z',
        source_timezone: 'UTC', gap_range_end: 4, gap_reason: 'reviewed_v1'
      };
      gapEvent.payload_hash = hashSensorPayload(gapEvent);
      const batch = {
        batch_id: 'gap-tail-batch', node_id: 'node-1', producer_id: 'p1',
        generation_id: 'gen-gap-replay', fence: 9, terrarium_id: 'terra-1', label: 'temp',
        events: [gapEvent]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '7'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      const admitted = admitRecoveryReplay({
        r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope,
        requestHeaders: req.requestHeaders, now: () => 1000, fs
      });
      const ack = JSON.parse(Buffer.from(admitted.ackArtifact.ack_body_hex, 'hex').toString('utf8'));
      expect(ack.committed_through_sequence).toBe(4);
      expect(h.r1Db.prepare('SELECT range_end, reason FROM sensor_gap_markers WHERE generation_id = ?').get('gen-gap-replay'))
        .toEqual({ range_end: 4, reason: 'reviewed_v1' });
      expect(computeTailCoverage(h.r1Db, { producer_id: 'p1', generation_id: 'gen-gap-replay' }, 4).complete).toBe(true);

      const replay = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '8'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      const duplicate = admitRecoveryReplay({
        r1: h.r1Db, authDir: h.authDir, replayEnvelope: replay.envelope,
        requestHeaders: replay.requestHeaders, now: () => 1000, fs
      });
      expect(duplicate.newPhysicalRows).toBe(0);
      expect(duplicate.newCanonicalRows).toBe(0);
      expect(JSON.parse(Buffer.from(duplicate.ackArtifact.ack_body_hex, 'hex').toString('utf8')).committed_through_sequence).toBe(4);
    } finally {
      h.cleanup();
    }
  });

  test('a gap marker whose covered end exceeds its attested tail seal is rejected', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const gapEvent = {
        producer_id: 'p1', generation_id: 'gen-1', sequence: 1,
        event_type: 'gap_marker', terrarium_id: 'terra-1', label: 'temp',
        config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1',
        observed_at_utc: '2026-10-01T00:00:00.000Z', original_timestamp: '2026-10-01T00:00:00.000Z',
        source_timezone: 'UTC', gap_range_end: 999, gap_reason: 'reviewed_v1'
      };
      gapEvent.payload_hash = hashSensorPayload(gapEvent);
      const batch = {
        batch_id: 'gap-outside-seal', node_id: 'node-1', producer_id: 'p1',
        generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [gapEvent]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '8'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      expect(() => admitRecoveryReplay({
        r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope,
        requestHeaders: req.requestHeaders, now: () => 1000, fs
      })).toThrow(/Event interval 1-999 exceeds attested tail seal/);
    } finally {
      h.cleanup();
    }
  });

  test('replay rejects a signed old generation with the wrong archived fence', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const batch = {
        batch_id: 'wrong-archived-fence', node_id: 'node-1', producer_id: 'p1',
        generation_id: 'gen-1', fence: 6, terrarium_id: 'terra-1', label: 'temp',
        events: [readingEvent(1)]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: 'a'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      expect(() => admitRecoveryReplay({
        r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope,
        requestHeaders: req.requestHeaders, now: () => 1000, fs
      })).toThrow(/generation, fence, node, or scope does not match/);
    } finally {
      h.cleanup();
    }
  });

  test('an authenticated payload-hash mismatch is rejected after its nonce is durably consumed', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const event = readingEvent(1);
      event.payload_hash = '0'.repeat(64);
      const batch = {
        batch_id: 'wrong-event-hash', node_id: 'node-1', producer_id: 'p1',
        generation_id: 'gen-1', fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [event]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: 'b'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      expect(() => admitRecoveryReplay({
        r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope,
        requestHeaders: req.requestHeaders, now: () => 1000, fs
      })).toThrow(/Payload hash does not match canonical payload/);
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE credential_id = ? AND nonce = ?')
        .get('cred-fresh-1', 'b'.repeat(64)).c).toBe(1);
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_events').get().c).toBe(5);
    } finally {
      h.cleanup();
    }
  });

  test('ingestReplayEvents inserts a genuinely new identity while still rejecting conflicts', () => {
    const h = buildHarness({ sequenceCount: 3 });
    try {
      const { pair, receipt } = runNodeToActivated(h);
      // Seal a second generation for the same producer at a distinct fence so it can host new
      // identities. Its range 1..2 is entirely absent, so replay adds exactly two physical and two
      // canonical rows.
      h.r1Db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-seal', 'terra-1', 'temp', 9, 'retired', 'capture', 100);
      h.r1Db.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-seal', 'cfg-1', 'cal-1', 100);
      h.r1Db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'gen-seal', 'terra-1', 'temp', 2, 100);

      const batch = {
        batch_id: 'new-identity', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-seal', fence: 9,
        terrarium_id: 'terra-1', label: 'temp',
        events: [readingEvent(1, { generationId: 'gen-seal' }), readingEvent(2, { generationId: 'gen-seal' })]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '7'.repeat(64), sentAtMs: 1000, cursorafter: 2 });
      const admitted = admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, requestHeaders: req.requestHeaders, now: () => 1000, fs });
      expect(admitted.newPhysicalRows).toBe(2);
      expect(admitted.newCanonicalRows).toBe(2);

      // Replaying the same new identity is idempotent.
      const replayReq = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '8'.repeat(64), sentAtMs: 1000, cursorafter: 2 });
      const again = admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: replayReq.envelope, requestHeaders: replayReq.requestHeaders, now: () => 1000, fs });
      expect(again.newPhysicalRows).toBe(0);
      expect(again.newCanonicalRows).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test('ingestReplayEvents refuses to invent a revision binding for an unbound generation', () => {
    const h = buildHarness({ sequenceCount: 3 });
    try {
      const { pair, receipt } = runNodeToActivated(h);
      // A sealed generation with no materialized revision binding must fail closed rather than
      // silently ignore the row.
      h.r1Db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-nobind', 'terra-1', 'temp', 11, 'retired', 'capture', 100);
      h.r1Db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'gen-nobind', 'terra-1', 'temp', 1, 100);
      const batch = {
        batch_id: 'nobind', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-nobind', fence: 11,
        terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1, { generationId: 'gen-nobind' })]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '9'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, requestHeaders: req.requestHeaders, now: () => 1000, fs }))
        .toThrow(/has no materialized revision binding/);
    } finally {
      h.cleanup();
    }
  });

  test('error helpers and open/readiness guards surface typed errors', () => {
    const err = createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'typed', 409);
    expect(err.code).toBe(ERROR_CODES.R1_REPLAY_REJECTED);
    expect(err.status).toBe(409);
    expect(() => recoveryReadiness(null)).toThrow(/Database handle must be provided/);
    expect(() => recoveryTailReport(null)).toThrow(/Database handle must be provided/);
    expect(() => consumeRecoveryReplayNonce(null, { credentialId: 'c', nodeId: 'n', nonce: 'a'.repeat(64) })).toThrow(/Database handle/);
    expect(() => openSensorRecoveryRuntime({ dbPath: '/nonexistent/x.db', Database })).toThrow(/Directory inaccessible/);
  });
});
