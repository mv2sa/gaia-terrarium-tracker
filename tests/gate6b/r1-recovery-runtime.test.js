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
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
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
    const event = readingEvent(s, { payloadHash: null });
    dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      1000 + s, 'p1', 'gen-1', s, event.payload_hash, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
      event.observed_at_utc, event.original_timestamp, event.source_timezone, event.observed_at_utc,
      20.0, 'C', 20.0, 'C', null, null
    );
  }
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
  const ownerDoc = {
    ...makeOwnerInputDoc(nodeSpecs),
    recovery_id: boundDla.sourceIdentity.recoveryId,
    archive_sha256: boundDla.sourceIdentity.archiveSha256,
    dla_root_sha256: boundDla.sourceIdentity.dlaRootSha256
  };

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

describe('gate6b R1 recovery runtime: trust, seals, replay, nonce and readiness', () => {
  test('consumeRecoveryReplayNonce is durable, idempotent-rejecting, and prunes expired rows', () => {
    const db = new Database(':memory:');
    const { createRecoveryRuntimeSchema } = require('../../lib/sensor-recovery-runtime/schema');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_node_credentials (credential_id, node_id, state, created_at_ms, revoked_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('cred-1', 'node-1', 'active', 0, null);

    expect(consumeRecoveryReplayNonce(db, { credentialId: 'cred-1', nodeId: 'node-1', nonce: 'a'.repeat(64), timestampSeconds: 1000, now: () => 1000000 }).nonce).toBe('a'.repeat(64));
    // Same nonce is a durable replay.
    expect(() => consumeRecoveryReplayNonce(db, { credentialId: 'cred-1', nodeId: 'node-1', nonce: 'a'.repeat(64), timestampSeconds: 1000, now: () => 1000000 }))
      .toThrow(/has already been used/);

    // Expired prior rows are pruned and a fresh claim succeeds.
    db.prepare('INSERT INTO sensor_credential_nonces (credential_id, nonce, expires_at_ms) VALUES (?, ?, ?)').run('cred-1', 'b'.repeat(64), 1);
    consumeRecoveryReplayNonce(db, { credentialId: 'cred-1', nodeId: 'node-1', nonce: 'c'.repeat(64), timestampSeconds: 2000, now: () => 5_000_000 });
    // The prior claims expired below the new clock and were pruned; only the fresh claim remains.
    expect(db.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c).toBe(1);
    expect(db.prepare('SELECT nonce FROM sensor_credential_nonces').get().nonce).toBe('c'.repeat(64));

    // Invalid inputs reject before touching the table.
    expect(() => consumeRecoveryReplayNonce(db, { credentialId: '', nodeId: 'node-1', nonce: 'a'.repeat(64) })).toThrow(/credential is invalid/);
    expect(() => consumeRecoveryReplayNonce(db, { credentialId: 'cred-1', nodeId: 'node-1', nonce: 'XYZ' })).toThrow(/nonce is invalid/);
    expect(() => consumeRecoveryReplayNonce(db, { credentialId: 'cred-1', nodeId: 'node-1', nonce: 'a'.repeat(64), now: () => -1 })).toThrow(/clock is invalid/);
    expect(() => consumeRecoveryReplayNonce(null, { credentialId: 'cred-1', nodeId: 'node-1', nonce: 'a'.repeat(64) })).toThrow(/Database handle must be provided/);
    db.close();
  });

  test('full two-node lifecycle reaches aggregate activated only after every node receipt', () => {
    const terra2 = revisionPairFor('terra-2', 'humidity', 1);
    const h = buildHarness({
      extraScopes: [{
        producer_id: 'p2', node_id: 'node-2', terrarium_id: 'terra-2', label: 'humidity', generation_id: 'gen-2', fence: 1,
        config_revision: terra2.config_revision, calibration_revision: terra2.calibration_revision
      }],
      nodeSpecs: [
        { node_id: 'node-1', fresh_credential_id: 'cred-fresh-1', operation_id: '33333333-3333-4333-8333-333333333333', scopes: [{ terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 7, config_revision: CFG_REV, calibration_revision: CAL_REV }] },
        { node_id: 'node-2', fresh_credential_id: 'cred-fresh-2', operation_id: '44444444-4444-4444-8444-444444444444', scopes: [{ terrarium_id: 'terra-2', label: 'humidity', max_archived_fence: 1, config_revision: terra2.config_revision, calibration_revision: terra2.calibration_revision }] }
      ]
    });
    try {
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_recovery_nodes').get().c).toBe(2);

      // Build prerequisites for both nodes manually so we can test partial aggregation.
      const historyFor = (terrariumId) => (terrariumId === 'terra-2'
        ? { producer_id: 'p2', generation_id: 'gen-2', fence: 1, max_known_fence: 1, counter: h.sequenceCount }
        : defaultHistory(h.sequenceCount));
      const pairs = {};
      const atts = {};
      const auths = {};
      const receipts = {};
      for (const nodeId of ['node-1', 'node-2']) {
        const pair = h.prep.pairArtifacts[nodeId];
        const scope = pair.value.scopes[0];
        const attestation = buildAttestation(pair, scope, historyFor(scope.terrarium_id));
        const attEnvelope = signRecoveryEnvelope({ artifact: attestation, signingCredentialId: pair.value.fresh_credential_id, secretKey: h.secretKey });
        intakeAttestation({ r1: h.r1Db, dla: h.dlaDb, authDir: h.authDir, attestationEnvelope: attEnvelope, pairArtifact: pair, fs });
        pairs[nodeId] = pair;
        atts[nodeId] = attestation;
      }

      const stage = stageRecovery({ r1: h.r1Db, authDir: h.authDir, pairArtifacts: pairs, attestations: atts, fs });
      for (const nodeId of ['node-1', 'node-2']) {
        const auth = stage.authorizations[nodeId];
        auths[nodeId] = auth;
        const history = historyFor(pairs[nodeId].value.scopes[0].terrarium_id);
        const receipt = buildReceipt(pairs[nodeId], atts[nodeId], auth, h.secretKey, history);
        receipts[nodeId] = signRecoveryEnvelope({ artifact: receipt, signingCredentialId: pairs[nodeId].value.fresh_credential_id, secretKey: h.secretKey });
      }

      const partial = activateRecovery({
        r1: h.r1Db,
        dla: h.dlaDb,
        authDir: h.authDir,
        pairArtifacts: pairs,
        attestations: atts,
        authorizations: auths,
        receiptEnvelopes: { 'node-1': receipts['node-1'] },
        fs
      });
      // One of two receipts must NOT aggregate to activated.
      expect(partial.epoch.phase).toBe('staged');
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c).toBe(1);

      const full = activateRecovery({
        r1: h.r1Db,
        dla: h.dlaDb,
        authDir: h.authDir,
        pairArtifacts: pairs,
        attestations: atts,
        authorizations: auths,
        receiptEnvelopes: receipts,
        fs
      });
      expect(full.epoch.phase).toBe('activated');
      expect(h.r1Db.prepare('SELECT count(DISTINCT node_id) c FROM sensor_recovery_activations').get().c).toBe(2);
    } finally {
      h.cleanup();
    }
  });

  test('replay rejects a wrong-key signature, wrong context and out-of-seal events', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const batch = {
        batch_id: 'replay-batch-1',
        node_id: 'node-1',
        producer_id: 'p1',
        generation_id: 'gen-1',
        fence: 7,
        terrarium_id: 'terra-1', label: 'temp',
        events: [readingEvent(1)]
      };
      const good = buildReplayRequest({
        pair, receipt, secretKey: h.secretKey, batch,
        nonce: 'f'.repeat(64), sentAtMs: 1000, cursorafter: 1
      });

      // Wrong signing key for the same artifact.
      const wrongKeyArtifact = canonicalRecoveryArtifact(JSON.parse(good.artifact.text));
      const wrongKeyEnvelope = signRecoveryEnvelope({ artifact: wrongKeyArtifact, signingCredentialId: 'cred-fresh-1', secretKey: crypto.randomBytes(32) });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: wrongKeyEnvelope, fs }))
        .toThrow(/Invalid envelope signature|signature/);

      // A request whose nonce has not been spent but whose receipt binding is wrong rejects after
      // consuming; a different request carrying a mismatched receipt is refused.
      const tampered = JSON.parse(good.artifact.text);
      tampered.nonce = 'd'.repeat(64);
      tampered.receipt_sha256 = 'f'.repeat(64);
      const tamperedArt = canonicalRecoveryArtifact(tampered);
      const tamperedEnv = signRecoveryEnvelope({ artifact: tamperedArt, signingCredentialId: 'cred-fresh-1', secretKey: h.secretKey });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: tamperedEnv, requestHeaders: signedReplayHeaders(tamperedEnv, h.secretKey), now: () => 1000, fs }))
        .toThrow(/does not match node activation receipt/);

      const changedBinding = JSON.parse(good.artifact.text);
      changedBinding.nonce = 'c'.repeat(64);
      changedBinding.dla_root_sha256 = 'c'.repeat(64);
      const changedBindingArtifact = canonicalRecoveryArtifact(changedBinding);
      const changedBindingEnvelope = signRecoveryEnvelope({ artifact: changedBindingArtifact, signingCredentialId: 'cred-fresh-1', secretKey: h.secretKey });
      expect(() => admitRecoveryReplay({
        r1: h.r1Db, authDir: h.authDir, replayEnvelope: changedBindingEnvelope,
        requestHeaders: signedReplayHeaders(changedBindingEnvelope, h.secretKey), now: () => 1000, fs
      })).toThrow(/does not match pinned binding/);
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_credential_nonces WHERE credential_id = ? AND nonce = ?')
        .get('cred-fresh-1', 'c'.repeat(64)).c).toBe(1);

      // Out-of-seal: sequence beyond the attested final_sequence rejects.
      const outOfSeal = buildReplayRequest({
        pair, receipt, secretKey: h.secretKey,
        batch: { ...batch, events: [readingEvent(999)] },
        nonce: 'e'.repeat(64), sentAtMs: 1000, cursorafter: 999
      });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: outOfSeal.envelope, requestHeaders: outOfSeal.requestHeaders, now: () => 1000, fs }))
        .toThrow(/exceeds attested tail seal/);

      // Happy path admits and adds zero rows for a prefix replay.
      const admitted = admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: good.envelope, requestHeaders: good.requestHeaders, now: 1000, fs });
      expect(admitted.success).toBe(true);
      expect(admitted.newPhysicalRows).toBe(0);
      expect(admitted.newCanonicalRows).toBe(0);
      expect(admitted.ackArtifact.contract_version).toBe('bw07-recovery-replay-ack-v1');
    } finally {
      h.cleanup();
    }
  });

  test('replay nonce is consumed before a semantic rejection and cannot be reused', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const nonce = '1'.repeat(64);
      // Request with a conflicting payload over an existing physical identity passes signature but
      // fails semantic dedup; the nonce must already be consumed.
      const conflicting = buildReplayRequest({
        pair, receipt, secretKey: h.secretKey,
        batch: {
          batch_id: 'replay-batch-conflict',
          node_id: 'node-1',
          producer_id: 'p1',
          generation_id: 'gen-1',
          fence: 7,
          terrarium_id: 'terra-1', label: 'temp',
          events: [readingEvent(1, { rawValue: 99 })]
        },
        nonce, sentAtMs: 1000, cursorafter: 1
      });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: conflicting.envelope, requestHeaders: conflicting.requestHeaders, now: () => 1000, fs }))
        .toThrow(/conflicts with an existing physical identity/);

      // The exact same nonce now rejects as already used, even before semantics.
      const replayAgain = buildReplayRequest({
        pair, receipt, secretKey: h.secretKey,
        batch: {
          batch_id: 'replay-batch-conflict',
          node_id: 'node-1',
          producer_id: 'p1',
          generation_id: 'gen-1',
          fence: 7,
          terrarium_id: 'terra-1', label: 'temp',
          events: [readingEvent(1, { rawValue: 99 })]
        },
        nonce, sentAtMs: 1000, cursorafter: 1
      });
      expect(() => admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: replayAgain.envelope, requestHeaders: replayAgain.requestHeaders, now: () => 1000, fs }))
        .toThrow(/has already been used/);
    } finally {
      h.cleanup();
    }
  });

  test('prefix replay is idempotent and never resurrects premap-excluded identities', () => {
    const h = buildHarness({ premapExclusions: [2] });
    try {
      const { pair, receipt } = runNodeToActivated(h);

      // The excluded identity is physically present, copied from DLA, and anti-joined by the view.
      const excludedHash = readingEvent(2).payload_hash;
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_recovery_event_exclusions').get().c).toBe(1);
      const physicalBefore = h.r1Db.prepare('SELECT count(*) c FROM sensor_events').get().c;
      const canonicalBefore = h.r1Db.prepare('SELECT count(*) c FROM sensor_canonical_events').get().c;
      expect(canonicalBefore).toBe(physicalBefore - 1);

      const batch = {
        batch_id: 'replay-prefix',
        node_id: 'node-1',
        producer_id: 'p1',
        generation_id: 'gen-1',
        fence: 7,
        terrarium_id: 'terra-1', label: 'temp',
        events: [
          readingEvent(1),
          readingEvent(2, { payloadHash: excludedHash })
        ]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '2'.repeat(64), sentAtMs: 1000, cursorafter: 2 });
      const admitted = admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, requestHeaders: req.requestHeaders, now: () => 1000, fs });
      expect(admitted.newPhysicalRows).toBe(0);
      expect(admitted.newCanonicalRows).toBe(0);
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_events').get().c).toBe(physicalBefore);
      expect(h.r1Db.prepare('SELECT count(*) c FROM sensor_canonical_events').get().c).toBe(canonicalBefore);
    } finally {
      h.cleanup();
    }
  });

  test('the recovery ACK body is the exact frozen v1 ACK and hashes SHA256(W) and SHA256(V)', () => {
    const h = buildHarness();
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const batch = {
        batch_id: 'ack-batch',
        node_id: 'node-1',
        producer_id: 'p1',
        generation_id: 'gen-1',
        fence: 7,
        terrarium_id: 'terra-1', label: 'temp', events: [readingEvent(1)]
      };
      const req = buildReplayRequest({ pair, receipt, secretKey: h.secretKey, batch, nonce: '3'.repeat(64), sentAtMs: 1000, cursorafter: 1 });
      const admitted = admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: req.envelope, requestHeaders: req.requestHeaders, now: () => 1000, fs });

      const ackBytes = Buffer.from(admitted.ackArtifact.ack_body_hex, 'hex');
      const ack = JSON.parse(ackBytes.toString('utf8'));
      // Exact frozen nine-key order, no final_sequence/events.
      expect(Object.keys(ack)).toEqual([
        'batch_id', 'committed_through_sequence', 'fence', 'generation_id', 'node_id',
        'protocol_version', 'request_body_sha256', 'request_credential_id', 'signing_credential_id'
      ]);
      expect(ack.committed_through_sequence).toBe(1);
      // The ACK body is exactly serialized by the shared codec.
      expect(serializeAck(ack).equals(ackBytes)).toBe(true);
      // Inner ACK hashes the actual transmitted recovery ACK envelope bytes W.
      const wBytes = req.envelope.bytes;
      expect(ack.request_body_sha256).toBe(sha256Hex(wBytes));
      // Recovery ACK batch_body_sha256 hashes the decoded batch bytes V.
      const vBytes = Buffer.from(req.artifact.value.batch_hex, 'hex');
      expect(admitted.ackArtifact.batch_body_sha256).toBe(sha256Hex(vBytes));
    } finally {
      h.cleanup();
    }
  });

  test('retained prefix proof plus complete tail coverage unlocks READY', () => {
    const h = buildHarness({ sequenceCount: 5 });
    try {
      const { pair, receipt } = runNodeToActivated(h);
      const prefixBatch = {
        batch_id: 'ready-prefix', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1',
        fence: 7, terrarium_id: 'terra-1', label: 'temp',
        events: Array.from({ length: 5 }, (_, index) => readingEvent(index + 1))
      };
      const prefix = buildReplayRequest({ pair, receipt, secretKey: h.secretKey,
        batch: prefixBatch, nonce: '8'.repeat(64), sentAtMs: 1000, cursorafter: 5 });
      admitRecoveryReplay({ r1: h.r1Db, authDir: h.authDir, replayEnvelope: prefix.envelope,
        requestHeaders: signedReplayHeaders(prefix.envelope, h.secretKey), now: () => 1000, fs });
      // READY's retained-prefix gate is satisfied only after all exact archived identities replay.
      const completeReport = recoveryTailReport(h.r1Db);
      expect(completeReport.complete).toBe(false);
      expect(completeReport.prefix.complete).toBe(true);
      expect(completeReport.activation_complete).toBe(true);
      expect(completeReport.logical_metadata_verified).toBe(false);
      expect(completeReport.seals.every(seal => seal.complete)).toBe(true);
      expect(completeReport.seals[0].final_sequence).toBe(5);

      // Construct a *new* generation seal whose range is not covered, and prove READY blocks and
      // itemizes the missing interval.
      h.r1Db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-gap', 'terra-1', 'temp', 9, 'retired', 'capture', 100);
      h.r1Db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run('p1', 'gen-gap', 'terra-1', 'temp', 4, 100);
      const report = recoveryTailReport(h.r1Db);
      expect(report.complete).toBe(false);
      const gap = report.seals.find(s => s.generation_id === 'gen-gap');
      expect(gap.complete).toBe(false);
      expect(gap.missing_intervals.length).toBe(1);
      expect(gap.missing_intervals[0].start).toBe(1);
      expect(gap.missing_intervals[0].end).toBe(4);

      expect(() => markReady({ r1: h.r1Db, dla: h.dlaDb })).toThrow(/incomplete tail coverage/);
      expect(recoveryReadiness(h.r1Db).ready).toBe(false);
      expect(recoveryReadiness(h.r1Db).status).toBe(503);

      // Remove the deliberately uncovered seal; READY now succeeds.
      h.r1Db.pragma('foreign_keys = OFF');
      h.r1Db.exec('DROP TRIGGER IF EXISTS sensor_recovery_tail_seals_no_delete');
      h.r1Db.prepare('DELETE FROM sensor_recovery_tail_seals WHERE generation_id = ?').run('gen-gap');
      h.r1Db.pragma('foreign_keys = ON');
      const ready = markReady({ r1: h.r1Db, dla: h.dlaDb, now: 2000 });
      expect(ready.ready).toBe(true);
      expect(recoveryReadiness(h.r1Db).status).toBe(200);
    } finally {
      h.cleanup();
    }
  });

});
