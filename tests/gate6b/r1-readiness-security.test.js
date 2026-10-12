'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  activateRecovery,
  admitRecoveryReplay,
  getRecoveryEpoch,
  intakeAttestation,
  markReady,
  materializeR1,
  prepareRecovery,
  recoveryReadiness,
  recoveryTailReport,
  stageRecovery,
  transitionRecoveryEpoch
} = require('../../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
const { canonicalRecoveryArtifact, recoverySwitchDigests } = require('../../lib/sensor-recovery-canonical-artifacts');
const { signRecoveryEnvelope } = require('../../lib/sensor-recovery-canonical-transport');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { signSignedRequest, RECOVERY_REPLAY_PATH } = require('../../lib/sensor-authority-auth');

const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const cfgText = '{"channel":0,"terrarium":"terra-r","label":"humidity"}';
const calText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const cfg = { id: 'cfg-r', sha256: digest(Buffer.from(cfgText)), payload_hex: Buffer.from(cfgText).toString('hex') };
const cal = { id: 'cal-r', sha256: digest(Buffer.from(calText)), payload_hex: Buffer.from(calText).toString('hex') };
const common = {
  recovery_id: 'a'.repeat(32), recovery_root_id: '11111111-1111-4111-8111-111111111111',
  installation_id: '22222222-2222-4222-8222-222222222222', archive_sha256: 'c'.repeat(64),
  dla_root_sha256: 'd'.repeat(64), endpoint: 'https://recovery.invalid'
};

function reading() {
  const data = {
    producer_id: 'producer-r', generation_id: 'generation-r', sequence: 1, event_type: 'reading',
    terrarium_id: 'terra-r', label: 'humidity', config_revision_id: cfg.id, calibration_revision_id: cal.id,
    observed_at_utc: '2026-10-01T00:00:00.000Z', original_timestamp: '2026-10-01T00:00:00.000Z',
    source_timezone: 'UTC', received_at_utc: '2026-10-01T00:00:00.000Z', raw_value: 50, raw_unit: '%',
    calibrated_value: 50, calibrated_unit: '%', heater_state: null, heater_reason: null
  };
  return { ...data, payload_hash: hashSensorPayload(data) };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-ready-'));
  fs.chmodSync(dir, 0o700);
  const authDir = path.join(dir, 'auth'); fs.mkdirSync(authDir, { mode: 0o700 });
  const r1 = new Database(':memory:');
  const dlaDir = path.join(dir, common.recovery_id); fs.mkdirSync(dlaDir, { mode: 0o700 });
  const dlaPath = path.join(dlaDir, 'dla.sqlite'); const dla = new Database(dlaPath); createDlaSchema(dla);
  const e = reading();
  dla.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('producer-r', 'node-r', 'terra-r', 'humidity', 1);
  dla.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run(cfg.id, 'terra-r', 'humidity', cfgText, cfg.sha256, 1);
  dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run(cal.id, 'terra-r', 'humidity', calText, cal.sha256, 1);
  dla.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('producer-r', 'generation-r', 'terra-r', 'humidity', 4, 'active', 'capture', 1);
  dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('producer-r', 'generation-r', cfg.id, cal.id, 1);
  dla.prepare('INSERT INTO sensor_events (event_rowid,producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(61, e.producer_id, e.generation_id, e.sequence, e.payload_hash, e.event_type, e.terrarium_id, e.label, e.config_revision_id, e.calibration_revision_id, e.observed_at_utc, e.original_timestamp, e.source_timezone, e.received_at_utc, e.raw_value, e.raw_unit, e.calibrated_value, e.calibrated_unit, null, null);
  dla.pragma('foreign_keys=OFF');
  dla.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?)').run('act-r', 'node-r', 1, 'e'.repeat(64), 1);
  dla.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?)').run('act-r', 'node-r', 'f'.repeat(64), 1, 1, 'd'.repeat(64), 1);
  dla.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?,?,?,?)').run('act-r', 'producer-r', 'generation-r', 1);
  dla.pragma('foreign_keys=ON');
  const binding = {
    contract_version: 'sensor-recovery-target-binding-v1', recovery_id: common.recovery_id,
    job_id: '55555555-5555-4555-8555-555555555555', archive_sha256: common.archive_sha256,
    bound_at_utc: '2026-10-01T00:00:00.000Z'
  };
  const bindingPath = path.join(dlaDir, 'target-binding.json');
  fs.writeFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600 });
  fs.chmodSync(bindingPath, 0o600); fs.chmodSync(dlaPath, 0o600);
  dla.pragma('query_only = ON');
  const sourceIdentity = readVerifiedDlaIdentity(dla, dlaPath, { fs });
  const verifiedCommon = { ...common, dla_root_sha256: sourceIdentity.dlaRootSha256 };
  materializeR1({ dla, dlaPath, sourceIdentity, r1Path: r1, Database, fs });
  const ownerInput = {
    contract_version: 'bw07-recovery-owner-input-v1', ...verifiedCommon,
    nodes: [{ node_id: 'node-r', fresh_credential_id: 'cred-r', operation_id: '33333333-3333-4333-8333-333333333333', scopes: [{ terrarium_id: 'terra-r', label: 'humidity', max_archived_fence: 4, config_revision: cfg, calibration_revision: cal }] }]
  };
  const key = Buffer.alloc(32, 9);
  const prep = prepareRecovery({ r1, dla, ownerInput, authDir, fs, randomBytes: () => key, now: 3 });
  return { dir, r1, dla, authDir, key, ownerInput, prep, e, close() { r1.close(); dla.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function activated(h) {
  const pair = h.prep.pairArtifacts['node-r']; const p = pair.value;
  const oldPointer = { terrarium_id: 'terra-r', label: 'humidity', producer_id: 'producer-r', generation_id: 'generation-r', fence: 4, config_revision: cfg, calibration_revision: cal };
  const att = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-attestation-v1', recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id,
    installation_id: p.installation_id, archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256, owner_input_sha256: p.owner_input_sha256,
    endpoint: p.endpoint, node_id: p.node_id, fresh_credential_id: p.fresh_credential_id, operation_id: p.operation_id,
    state: 'attested', nonce: 'e'.repeat(64), pair_sha256: pair.sha256, challenge_nonce: p.nonce,
    active_assignments: [{ pointer: oldPointer, counter_at_attestation: 1 }], historical_seals: [],
    max_known_fences: [{ terrarium_id: 'terra-r', label: 'humidity', max_known_fence: 4 }], local_sample_high_water: 1
  });
  const attEnv = signRecoveryEnvelope({ artifact: att, signingCredentialId: 'cred-r', secretKey: h.key });
  intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pair, attestationEnvelope: attEnv, fs, now: 4 });
  const staged = stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-r': pair }, attestations: { 'node-r': att }, fs, now: 5 });
  const auth = staged.authorizations['node-r']; const next = auth.value.new_assignments[0];
  const seal = [{ pointer: oldPointer, final_sequence: 1 }];
  const b = Object.fromEntries(['recovery_id','recovery_root_id','installation_id','archive_sha256','dla_root_sha256','owner_input_sha256','endpoint','node_id','fresh_credential_id','operation_id'].map(k => [k, p[k]]));
  const switchHashes = recoverySwitchDigests({ B: b, node_id: p.node_id, assignments: [next], new_assignments: [next], pair_sha256: pair.sha256, authorization_sha256: auth.sha256, old_seals: seal, local_sample_high_water: 1 });
  const receipt = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-activation-receipt-v1', recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id,
    installation_id: p.installation_id, archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256, owner_input_sha256: p.owner_input_sha256,
    endpoint: p.endpoint, node_id: p.node_id, fresh_credential_id: p.fresh_credential_id, operation_id: p.operation_id,
    state: 'switched', nonce: 'f'.repeat(64), pair_sha256: pair.sha256, attestation_sha256: att.sha256,
    authorization_sha256: auth.sha256, old_seals: seal, new_assignments: [next], active_map_sha256: switchHashes.active_map.sha256,
    transport_binding_sha256: switchHashes.transport_binding.sha256, local_sample_high_water: 1, switch_record_sha256: switchHashes.switch_record.sha256
  });
  const receiptEnv = signRecoveryEnvelope({ artifact: receipt, signingCredentialId: 'cred-r', secretKey: h.key });
  activateRecovery({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifacts: { 'node-r': pair }, attestations: { 'node-r': att }, authorizations: { 'node-r': auth }, receiptEnvelopes: { 'node-r': receiptEnv }, fs, now: 6 });
  return { pair, receipt, receiptEnv };
}

function replayPrefix(h, pair, receipt) {
  const replayEvent = Object.fromEntries(['producer_id','generation_id','sequence','event_type','terrarium_id','label','config_revision_id','calibration_revision_id','observed_at_utc','original_timestamp','source_timezone','raw_value','raw_unit','calibrated_value','calibrated_unit','payload_hash'].map(key => [key, h.e[key]]));
  const batch = { batch_id: 'prefix-r', node_id: 'node-r', producer_id: 'producer-r', generation_id: 'generation-r', fence: 4, terrarium_id: 'terra-r', label: 'humidity', events: [replayEvent] };
  const nonce = '1'.repeat(64); const sentAt = 1000;
  const binding = Object.fromEntries(['recovery_id','recovery_root_id','installation_id','archive_sha256','dla_root_sha256','owner_input_sha256','endpoint','node_id','fresh_credential_id','operation_id'].map(k => [k, pair.value[k]]));
  const doc = {
    contract_version: 'bw07-recovery-replay-request-v1', ...binding, state: 'replay', nonce, sent_at_ms: sentAt,
    receipt_sha256: receipt.sha256, cursor_before: 0, cursor_after: 1, batch_hex: Buffer.from(JSON.stringify(batch)).toString('hex')
  };
  const artifact = canonicalRecoveryArtifact(doc);
  const envelope = signRecoveryEnvelope({ artifact, signingCredentialId: 'cred-r', secretKey: h.key });
  const fields = {
    protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH, credential_id: 'cred-r', node_id: 'node-r',
    batch_id: batch.batch_id, generation_id: batch.generation_id, fence: '4', body_sha256: digest(envelope.bytes), timestamp: '1', nonce
  };
  const headers = Object.fromEntries(Object.entries({
    'x-tt-protocol-version': fields.protocol_version, 'x-tt-method': fields.method, 'x-tt-path': fields.path,
    'x-tt-credential-id': fields.credential_id, 'x-tt-node-id': fields.node_id, 'x-tt-batch-id': fields.batch_id,
    'x-tt-generation-id': fields.generation_id, 'x-tt-fence': fields.fence, 'x-tt-body-sha256': fields.body_sha256,
    'x-tt-timestamp': fields.timestamp, 'x-tt-nonce': nonce, 'x-tt-signature': signSignedRequest(h.key, fields)
  }));
  return admitRecoveryReplay({ r1: h.r1, authDir: h.authDir, replayEnvelope: envelope, requestHeaders: headers, fs, now: () => sentAt });
}

describe('R1 readiness requires retained-prefix and logical proof', () => {
  test('archive coverage alone is insufficient; exact signed prefix replay plus DLA metadata parity reaches READY', () => {
    const h = setup();
    try {
      const { pair, receipt } = activated(h);
      expect(recoveryTailReport(h.r1).seals[0].complete).toBe(true);
      expect(() => markReady({ r1: h.r1, dla: h.dla, now: 10 })).toThrow(/Retained prefix replay evidence incomplete/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_logical_evidence').get().c).toBe(0);

      const replay = replayPrefix(h, pair, receipt);
      expect(replay.newPhysicalRows).toBe(0);
      expect(replay.newCanonicalRows).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_prefix_evidence').get().c).toBe(1);
      expect(() => markReady({ r1: h.r1, now: 11 })).toThrow(/Both R1 and validated DLA handles/);
      const ready = markReady({ r1: h.r1, dla: h.dla, now: 12 });
      expect(ready.ready).toBe(true);
      expect(recoveryReadiness(h.r1).ready).toBe(true);
      expect(recoveryTailReport(h.r1)).toMatchObject({ complete: true, prefix: { expected: 1, verified: 1, complete: true }, activation_complete: true, logical_metadata_verified: true });
    } finally { h.close(); }
  });

  test('a persisted READY phase with missing metadata verification is reported unavailable', () => {
    const h = setup();
    try {
      h.r1.exec('DROP TRIGGER sensor_recovery_epoch_ready_proofs');
      h.r1.prepare('UPDATE sensor_recovery_epoch SET phase=? WHERE epoch_id=1').run('staged');
      h.r1.prepare('UPDATE sensor_recovery_epoch SET phase=? WHERE epoch_id=1').run('activated');
      h.r1.prepare('UPDATE sensor_recovery_epoch SET phase=? WHERE epoch_id=1').run('ready');
      const status = recoveryReadiness(h.r1);
      expect(status.ready).toBe(false);
      expect(status.status).toBe(503);
      expect(status.message).toMatch(/proof invalid/);
    } finally { h.close(); }
  });

  test('direct aggregate phase transition cannot bypass durable readiness proofs', () => {
    const h = setup();
    try {
      h.r1.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?,?,?,?,?,?)')
        .run('producer-r', 'generation-r', 'terra-r', 'humidity', 1, 1);
      transitionRecoveryEpoch(h.r1, 'staged', { now: 4 });
      transitionRecoveryEpoch(h.r1, 'activated', { now: 5 });
      expect(() => transitionRecoveryEpoch(h.r1, 'ready', { now: 6 }))
        .toThrow(/sensor_recovery_epoch READY proofs are incomplete/);
      expect(getRecoveryEpoch(h.r1).phase).toBe('activated');
    } finally { h.close(); }
  });
});
