'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  activateRecovery,
  createRecoveryRuntimeSchema,
  initRecoveryEpoch,
  intakeAttestation,
  materializeR1,
  prepareRecovery,
  stageRecovery
} = require('../../lib/sensor-recovery-runtime');
const ledger = require('../../lib/sensor-recovery-runtime/ledger');
const { dataIdentitySha256, recordRecoveryProvenance, recordVerifiedMaterialization } = ledger;
const { unwrapAndValidateOwnerInput } = require('../../lib/sensor-recovery-canonical-context');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { readVerifiedDlaIdentity } = require('../../lib/sensor-recovery-runtime/provenance');
const { canonicalRecoveryArtifact, recoverySwitchDigests } = require('../../lib/sensor-recovery-canonical-artifacts');
const { signRecoveryEnvelope } = require('../../lib/sensor-recovery-canonical-transport');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');

const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const configText = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
const calibrationText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const config = { id: 'cfg-1', sha256: hash(Buffer.from(configText)), payload_hex: Buffer.from(configText).toString('hex') };
const calibration = { id: 'cal-1', sha256: hash(Buffer.from(calibrationText)), payload_hex: Buffer.from(calibrationText).toString('hex') };
const ownerKeys = {
  recovery_id: 'a'.repeat(32), recovery_root_id: '11111111-1111-4111-8111-111111111111',
  installation_id: '22222222-2222-4222-8222-222222222222', archive_sha256: 'a'.repeat(64),
  dla_root_sha256: 'b'.repeat(64), endpoint: 'https://recovery.invalid'
};

function event(sequence = 1) {
  const row = {
    producer_id: 'p1', generation_id: 'gen-1', sequence, event_type: 'reading', terrarium_id: 'terra-1', label: 'temp',
    config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1', observed_at_utc: '2026-10-01T00:00:00.000Z',
    original_timestamp: '2026-10-01T00:00:00.000Z', source_timezone: 'UTC', received_at_utc: '2026-10-01T00:00:00.000Z',
    raw_value: 20, raw_unit: 'C', calibrated_value: 20, calibrated_unit: 'C', heater_state: null, heater_reason: null
  };
  return { ...row, payload_hash: hashSensorPayload(row) };
}

function harness({ twoNode = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-security-'));
  fs.chmodSync(dir, 0o700);
  const authDir = path.join(dir, 'auth');
  fs.mkdirSync(authDir, { mode: 0o700 });
  const r1 = new Database(':memory:');
  const dlaDir = path.join(dir, ownerKeys.recovery_id);
  fs.mkdirSync(dlaDir, { mode: 0o700 });
  const dlaPath = path.join(dlaDir, 'dla.sqlite');
  const dla = new Database(dlaPath);
  createDlaSchema(dla);
  dla.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
  dla.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', configText, config.sha256, 1);
  dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', calibrationText, calibration.sha256, 1);
  dla.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 1);
  dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 1);
  const old = event();
  dla.prepare('INSERT INTO sensor_events (event_rowid,producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(50, old.producer_id, old.generation_id, old.sequence, old.payload_hash, old.event_type, old.terrarium_id, old.label, old.config_revision_id, old.calibration_revision_id, old.observed_at_utc, old.original_timestamp, old.source_timezone, old.received_at_utc, old.raw_value, old.raw_unit, old.calibrated_value, old.calibrated_unit, null, null);
  dla.pragma('foreign_keys=OFF');
  dla.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?)').run('old-act', 'node-1', 1, 'f'.repeat(64), 1);
  dla.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?)').run('old-act', 'node-1', 'e'.repeat(64), 1, 1, 'd'.repeat(64), 1);
  dla.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?,?,?,?)').run('old-act', 'p1', 'gen-1', 1);
  dla.pragma('foreign_keys=ON');
  let secondNode;
  if (twoNode) {
    const cfg2Text = '{"channel":1,"terrarium":"terra-2","label":"humidity"}';
    const cfg2 = { id: 'cfg-2', sha256: hash(Buffer.from(cfg2Text)), payload_hex: Buffer.from(cfg2Text).toString('hex') };
    const cal2 = { id: 'cal-2', sha256: hash(Buffer.from(calibrationText)), payload_hex: Buffer.from(calibrationText).toString('hex') };
    dla.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p2', 'node-2', 'terra-2', 'humidity', 1);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-2', 'terra-2', 'humidity', cfg2Text, cfg2.sha256, 1);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-2', 'terra-2', 'humidity', calibrationText, cal2.sha256, 1);
    dla.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p2', 'gen-2', 'terra-2', 'humidity', 3, 'active', 'capture', 1);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p2', 'gen-2', 'cfg-2', 'cal-2', 1);
    secondNode = { node_id: 'node-2', fresh_credential_id: 'cred-2', operation_id: '44444444-4444-4444-8444-444444444444',
      scopes: [{ terrarium_id: 'terra-2', label: 'humidity', max_archived_fence: 3, config_revision: cfg2, calibration_revision: cal2 }] };
  }
  const binding = {
    contract_version: 'sensor-recovery-target-binding-v1', recovery_id: ownerKeys.recovery_id,
    job_id: '55555555-5555-4555-8555-555555555555', archive_sha256: ownerKeys.archive_sha256,
    bound_at_utc: '2026-10-01T00:00:00.000Z'
  };
  const bindingPath = path.join(dlaDir, 'target-binding.json');
  fs.writeFileSync(bindingPath, JSON.stringify(binding), { mode: 0o600 });
  fs.chmodSync(bindingPath, 0o600);
  fs.chmodSync(dlaPath, 0o600);
  dla.pragma('query_only = ON');
  const sourceIdentity = readVerifiedDlaIdentity(dla, dlaPath, { fs });
  const materializedOwnerKeys = { ...ownerKeys, dla_root_sha256: sourceIdentity.dlaRootSha256 };
  materializeR1({ dla, dlaPath, sourceIdentity, r1Path: r1, Database, fs });
  const owner = {
    contract_version: 'bw07-recovery-owner-input-v1', ...materializedOwnerKeys,
    nodes: [
      { node_id: 'node-1', fresh_credential_id: 'cred-1', operation_id: '33333333-3333-4333-8333-333333333333',
        scopes: [{ terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 7, config_revision: config, calibration_revision: calibration }] },
      ...(secondNode ? [secondNode] : [])
    ]
  };
  const secret = Buffer.alloc(32, 7);
  const prepared = prepareRecovery({ r1, dla, ownerInput: owner, authDir, fs, randomBytes: () => secret, now: 10 });
  return { dir, authDir, r1, dla, dlaPath, owner, sourceIdentity, secret, prepared, old, close() { r1.close(); dla.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function attestationFor(pair, secret, { producerId = 'p1', generationId = 'gen-1', fence = 7, counter = 1 } = {}) {
  const p = pair.value;
  const scope = p.scopes[0];
  const doc = {
    contract_version: 'bw07-recovery-attestation-v1', recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id,
    installation_id: p.installation_id, archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256,
    owner_input_sha256: p.owner_input_sha256, endpoint: p.endpoint, node_id: p.node_id, fresh_credential_id: p.fresh_credential_id,
    operation_id: p.operation_id, state: 'attested', nonce: 'c'.repeat(64), pair_sha256: pair.sha256, challenge_nonce: p.nonce,
    active_assignments: [{ pointer: {
      terrarium_id: scope.terrarium_id, label: scope.label, producer_id: producerId, generation_id: generationId, fence,
      config_revision: scope.config_revision, calibration_revision: scope.calibration_revision
    }, counter_at_attestation: counter }],
    historical_seals: [], max_known_fences: [{ terrarium_id: scope.terrarium_id, label: scope.label, max_known_fence: fence }], local_sample_high_water: 1
  };
  const artifact = canonicalRecoveryArtifact(doc);
  return { artifact, envelope: signRecoveryEnvelope({ artifact, signingCredentialId: p.fresh_credential_id, secretKey: secret }) };
}

function receiptFor(pair, att, auth, secret) {
  const p = pair.value;
  const newPointer = auth.value.new_assignments[0];
  const oldSeal = { pointer: att.value.active_assignments[0].pointer, final_sequence: 1 };
  const digest = recoverySwitchDigests({
    B: Object.fromEntries(['recovery_id','recovery_root_id','installation_id','archive_sha256','dla_root_sha256','owner_input_sha256','endpoint','node_id','fresh_credential_id','operation_id'].map(k => [k, p[k]])),
    node_id: p.node_id, assignments: [newPointer], new_assignments: [newPointer], pair_sha256: pair.sha256,
    authorization_sha256: auth.sha256, old_seals: [oldSeal], local_sample_high_water: 1
  });
  const artifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-activation-receipt-v1', recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id,
    installation_id: p.installation_id, archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256,
    owner_input_sha256: p.owner_input_sha256, endpoint: p.endpoint, node_id: p.node_id, fresh_credential_id: p.fresh_credential_id,
    operation_id: p.operation_id, state: 'switched', nonce: 'd'.repeat(64), pair_sha256: pair.sha256,
    attestation_sha256: att.sha256, authorization_sha256: auth.sha256, old_seals: [oldSeal], new_assignments: [newPointer],
    active_map_sha256: digest.active_map.sha256, transport_binding_sha256: digest.transport_binding.sha256,
    local_sample_high_water: 1, switch_record_sha256: digest.switch_record.sha256
  });
  return signRecoveryEnvelope({ artifact, signingCredentialId: 'cred-1', secretKey: secret });
}

function activate(h, artifacts) {
  return activateRecovery({
    r1: h.r1, dla: h.dla, authDir: h.authDir, fs, now: 15,
    pairArtifacts: { 'node-1': artifacts.pair }, attestations: { 'node-1': artifacts.att },
    authorizations: { 'node-1': artifacts.auth }, receiptEnvelopes: { 'node-1': artifacts.receipt }
  });
}

describe('R1 local durable trust ledger security', () => {
  test('stage refuses an attestation that was never received and durably signed', () => {
    const h = harness();
    try {
      const pair = h.prepared.pairArtifacts['node-1'];
      const att = attestationFor(pair, h.secret);
      const beforeGenerations = h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c;
      expect(() => stageRecovery({
        r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-1': pair },
        attestations: { 'node-1': att.artifact }, fs, now: 12
      })).toThrow(/prerequisite is missing/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_attestations').get().c).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c).toBe(beforeGenerations);
    } finally { h.close(); }
  });

  // The real restart backup needs a bounded I/O allowance under full-gate coverage load.
  test('staging rejects caller-only attestations and changed exact retry artifacts without database writes', async () => {
    const h = harness();
    try {
      const pair = h.prepared.pairArtifacts['node-1'];
      const restartPath = path.join(h.dir, 'restart.db');
      await h.r1.backup(restartPath);
      const restarted = new Database(restartPath);
      expect(ledger.loadPinnedOwnerInput(restarted).sha256).toBe(h.prepared.ownerInputSha256);
      expect(ledger.storedArtifact(restarted, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1').sha256).toBe(pair.sha256);
      restarted.close();
      const att = attestationFor(pair, h.secret);
      const signed = att.envelope;
      intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pair, attestationEnvelope: signed, fs, now: 11 });
      const fake = canonicalRecoveryArtifact({ ...att.artifact.value, nonce: 'e'.repeat(64) });
      const before = h.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c;
      expect(() => stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': fake }, fs, now: 12 })).toThrow(/differs from the exact locally retained artifact/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c).toBe(before);
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 });
      expect(() => stageRecovery({ r1: h.r1, authDir: h.authDir, attestations: att.artifact, fs, now: 13 })).toThrow();
      expect(() => stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: pair, fs, now: 13 })).toThrow();
      const stored = h.r1.prepare('SELECT authorization_blob,authorization_sha256 FROM sensor_recovery_authorizations').get();
      expect(JSON.parse(stored.authorization_blob).contract_version).toBe('bw07-recovery-authorization-v1');
      expect(hash(Buffer.from(stored.authorization_blob))).toBe(stored.authorization_sha256);
      const retry = stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': att.artifact }, fs, now: 13 });
      const directRetry = stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: pair, attestations: att.artifact, fs, now: 13 });
      expect(directRetry.authorizations['node-1'].bytes).toEqual(staged.authorizations['node-1'].bytes);
      expect(retry.authorizations['node-1'].bytes).toEqual(staged.authorizations['node-1'].bytes);
      expect(retry.authorizationEnvelopes['node-1']).toEqual(staged.authorizationEnvelopes['node-1']);
    } finally { h.close(); }
  }, 30000);

  test('activation accepts only the locally issued grant and returns byte-identical durable ACK on exact retry', () => {
    const h = harness();
    try {
      const pair = h.prepared.pairArtifacts['node-1'];
      const att = attestationFor(pair, h.secret);
      intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pair, attestationEnvelope: att.envelope, fs, now: 11 });
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-1': pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 });
      const auth = staged.authorizations['node-1'];
      const receipt = receiptFor(pair, att.artifact, auth, h.secret);
      const changedAuth = canonicalRecoveryArtifact({ ...auth.value, nonce: 'f'.repeat(64) });
      const before = h.r1.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c;
      expect(() => activate(h, { pair, att: att.artifact, auth: changedAuth, receipt })).toThrow(/differs from the exact locally retained artifact/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c).toBe(before);
      const wrongGrantReceipt = canonicalRecoveryArtifact({ ...JSON.parse(receipt.value.artifact), authorization_sha256: 'e'.repeat(64) });
      const wrongGrantEnvelope = signRecoveryEnvelope({ artifact: wrongGrantReceipt, signingCredentialId: 'cred-1', secretKey: h.secret });
      expect(() => activate(h, { pair, att: att.artifact, auth, receipt: wrongGrantEnvelope })).toThrow();
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c).toBe(before);
      const first = activate(h, { pair, att: att.artifact, auth, receipt });
      const second = activate(h, { pair, att: att.artifact, auth, receipt });
      expect(second.activationAcks['node-1']).toEqual(first.activationAcks['node-1']);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_acks').get().c).toBe(1);
      expect(h.r1.prepare('SELECT state FROM sensor_node_credentials WHERE credential_id=?').get('cred-1').state).toBe('active');
      const writeCounts = ['sensor_recovery_activations', 'sensor_recovery_acks', 'sensor_recovery_tail_seals']
        .map(table => h.r1.prepare(`SELECT count(*) c FROM ${table}`).get().c);
      const changedReceipt = canonicalRecoveryArtifact({ ...JSON.parse(receipt.value.artifact), nonce: '9'.repeat(64) });
      const changedEnvelope = signRecoveryEnvelope({ artifact: changedReceipt, signingCredentialId: 'cred-1', secretKey: h.secret });
      expect(() => activate(h, { pair, att: att.artifact, auth, receipt: changedEnvelope })).toThrow(/diverges from the immutable committed receipt/);
      expect(['sensor_recovery_activations', 'sensor_recovery_acks', 'sensor_recovery_tail_seals']
        .map(table => h.r1.prepare(`SELECT count(*) c FROM ${table}`).get().c)).toEqual(writeCounts);
      const badReceiptDoc = JSON.parse(receipt.value.artifact);
      badReceiptDoc.owner_input_sha256 = 'e'.repeat(64);
      const badReceipt = signRecoveryEnvelope({ artifact: canonicalRecoveryArtifact(badReceiptDoc), signingCredentialId: 'cred-1', secretKey: h.secret });
      h.r1.exec('DROP TRIGGER sensor_recovery_activations_no_update');
      h.r1.prepare('UPDATE sensor_recovery_activations SET receipt_sha256=?,receipt_blob=? WHERE node_id=?')
        .run(badReceipt.sha256, badReceipt.text, 'node-1');
      expect(() => ledger.assertActivationComplete(h.r1)).toThrow(/incomplete or inconsistent/);
    } finally { h.close(); }
  });

  test('receipt signed for one node cannot activate another node slot', () => {
    const h = harness({ twoNode: true });
    try {
      const pairs = h.prepared.pairArtifacts;
      const att1 = attestationFor(pairs['node-1'], h.secret);
      const att2 = attestationFor(pairs['node-2'], h.secret, { producerId: 'p2', generationId: 'gen-2', fence: 3, counter: 0 });
      intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-1'], attestationEnvelope: att1.envelope, fs, now: 11 });
      intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-2'], attestationEnvelope: att2.envelope, fs, now: 11 });
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: pairs,
        attestations: { 'node-1': att1.artifact, 'node-2': att2.artifact }, fs, now: 12 });
      const receiptForNode1 = receiptFor(pairs['node-1'], att1.artifact, staged.authorizations['node-1'], h.secret);
      expect(() => activateRecovery({
        r1: h.r1, dla: h.dla, authDir: h.authDir, fs, now: 15,
        pairArtifacts: pairs,
        attestations: { 'node-1': att1.artifact, 'node-2': att2.artifact },
        authorizations: staged.authorizations,
        receiptEnvelopes: { 'node-2': receiptForNode1 }
      })).toThrow();
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_acks').get().c).toBe(0);
    } finally { h.close(); }
  });

  test('Owner roots must match verified materialization and all node fields are immutable', () => {
    const h = harness();
    try {
      const node = h.r1.prepare('SELECT * FROM sensor_recovery_nodes WHERE node_id=?').get('node-1');
      for (const [column, value] of [['fresh_credential_id', 'other'], ['scopes_json', '[]'], ['operation_id', '44444444-4444-4444-8444-444444444444']]) {
        expect(() => h.r1.prepare(`UPDATE sensor_recovery_nodes SET ${column}=? WHERE node_id=?`).run(value, 'node-1')).toThrow(/immutable/);
      }
      expect(node.fresh_credential_id).toBe('cred-1');
      const changed = { ...h.owner, archive_sha256: 'c'.repeat(64) };
      expect(() => prepareRecovery({ r1: h.r1, ownerInput: changed, authDir: h.authDir, dla: h.dla, fs }))
        .toThrow(/Owner retry differs from the locally pinned Owner input/);
      const other = new Database(':memory:');
      createRecoveryRuntimeSchema(other);
      initRecoveryEpoch(other);
       expect(() => prepareRecovery({ r1: other, ownerInput: changed, authDir: h.authDir, dla: h.dla, fs })).toThrow(/Validated source provenance/);
      other.close();
    } finally { h.close(); }
  });

  test('cross-node pair/attestation exchange rejects atomically without publishing either authorization', () => {
    const h = harness({ twoNode: true });
    try {
      const pairs = h.prepared.pairArtifacts;
      const att1 = attestationFor(pairs['node-1'], h.secret);
      const att2 = attestationFor(pairs['node-2'], h.secret, { producerId: 'p2', generationId: 'gen-2', fence: 3, counter: 0 });
      intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-1'], attestationEnvelope: att1.envelope, fs, now: 11 });
      intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-2'], attestationEnvelope: att2.envelope, fs, now: 11 });
      const generationsBefore = h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c;
      expect(() => stageRecovery({
        r1: h.r1, authDir: h.authDir, pairArtifacts: pairs,
        attestations: { 'node-1': att1.artifact, 'node-2': att1.artifact }, fs, now: 12
      })).toThrow(/differs from the exact locally retained artifact/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c).toBe(generationsBefore);
    } finally { h.close(); }
  });

  test('a node cannot attest, seal or relabel a generation owned by another node', () => {
    const h = harness({ twoNode: true });
    try {
      const pairs = h.prepared.pairArtifacts;
      const counts = () => Object.fromEntries(['sensor_recovery_attestations', 'sensor_recovery_authorizations',
        'sensor_recovery_tail_seals', 'sensor_generations'].map(table => [table, h.r1.prepare(`SELECT count(*) c FROM ${table}`).get().c]));
      const before = counts();
      // node-1 signs with its own fresh key but names node-2's producer/generation as its active pointer.
      const hostile = attestationFor(pairs['node-1'], h.secret, { producerId: 'p2', generationId: 'gen-2', fence: 3, counter: 1 });
      expect(() => intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-1'],
        attestationEnvelope: hostile.envelope, fs, now: 11 })).toThrow(/not owned by the attesting node/);
      expect(counts()).toEqual(before);
      // Positive control: node-2's honest attestation for its own generation is still accepted.
      const honest = attestationFor(pairs['node-2'], h.secret, { producerId: 'p2', generationId: 'gen-2', fence: 3, counter: 0 });
      expect(intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-2'],
        attestationEnvelope: honest.envelope, fs, now: 11 }).node_id).toBe('node-2');
      // A closing counter below sequences R1 already retains is refused instead of bricking READY later.
      const stale = attestationFor(pairs['node-1'], h.secret, { counter: 0 });
      expect(() => intakeAttestation({ r1: h.r1, dla: h.dla, authDir: h.authDir, pairArtifact: pairs['node-1'],
        attestationEnvelope: stale.envelope, fs, now: 11 })).toThrow(/below the sequences R1 already retains/);
    } finally { h.close(); }
  });

  test('ledger retries are exact, prefix and metadata evidence are verified, malformed provenance fails closed', () => {
    const h = harness();
    try {
      const pair = h.prepared.pairArtifacts['node-1'];
      const sourceIdentity = ledger.getVerifiedMaterializationIdentity(h.r1);
      expect(sourceIdentity).toEqual(h.sourceIdentity);
      const storedProof = JSON.parse(h.r1.prepare('SELECT materialization_proof_blob FROM sensor_recovery_owner_input').get().materialization_proof_blob);
      expect(Object.keys(storedProof)).toEqual(['contract_version', 'recovery_id', 'archive_sha256', 'dla_root_sha256', 'job_id', 'r1_identity_sha256']);
      expect(storedProof.job_id).toBe(sourceIdentity.jobId);
      expect(ledger.readRecoveryProvenance(h.r1)).toEqual(sourceIdentity);
      expect(ledger.assertRecoveryProvenance(h.r1, sourceIdentity)).toEqual(sourceIdentity);
      expect(() => ledger.assertRecoveryProvenance(h.r1, { ...sourceIdentity, recoveryId: 'f'.repeat(32) })).toThrow(/does not match the persisted/);
      expect(recordRecoveryProvenance(h.r1, sourceIdentity)).toEqual(sourceIdentity);
      const materializationProof = { sourceIdentity, now: () => 50 };
      expect(recordVerifiedMaterialization(h.r1, materializationProof)).toEqual(sourceIdentity);
      expect(() => recordVerifiedMaterialization(h.r1, { ...materializationProof, extra: true })).toThrow(/unexpected or missing keys/);
      expect(() => recordVerifiedMaterialization(h.r1, { sourceIdentity, now: () => -1 })).toThrow(/timestamp is invalid/);
      expect(() => recordRecoveryProvenance(h.r1, { ...sourceIdentity, extra: 'not-allowed' })).toThrow(/unexpected or missing keys/);
      const { dlaRootSha256, ...withoutCanonicalRoot } = sourceIdentity;
      expect(() => recordRecoveryProvenance(h.r1, { ...withoutCanonicalRoot, dlaRoot: dlaRootSha256 })).toThrow(/keys must strictly match expected order/);
      expect(() => recordRecoveryProvenance(h.r1, null)).toThrow(/must be a JSON object/);
      expect(() => recordRecoveryProvenance(h.r1, { ...sourceIdentity, archiveSha256: 'c'.repeat(64) }))
        .toThrow(/already pinned/);
      const wrongRoot = unwrapAndValidateOwnerInput({ ...h.owner, archive_sha256: 'e'.repeat(64) });
      expect(() => ledger.persistOwnerInput(h.r1, wrongRoot, 1)).toThrow(/roots or R1 data identity/);
      expect(dataIdentitySha256({ prepare: () => ({ get: () => null }) })).toMatch(/^[0-9a-f]{64}$/);
      expect(() => ledger.recordExpectedPrefix(h.r1, null)).toThrow(/Validated DLA handle is required/);
      expect(ledger.recordExpectedPrefix(h.r1, h.dla)).toBe(1);
      expect(ledger.verifyLogicalMetadataParity(h.r1, h.dla).dlaSha256).toMatch(/^[0-9a-f]{64}$/);
      const changedDla = new Database(h.dlaPath);
      changedDla.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run('series-r', 'terra-1', 'temp', 'Example', 'capture', 1, 'active', 1, 1, 1);
      expect(() => ledger.verifyLogicalMetadataParity(h.r1, changedDla)).toThrow(/parity failed for sensor_logical_series/);
      changedDla.close();
      const emptyDla = new Database(':memory:'); createDlaSchema(emptyDla);
      expect(() => ledger.recordExpectedPrefix(h.r1, emptyDla)).toThrow(/event count differs/);
      emptyDla.close();

      const proofBatch = { producer_id: 'p1', generation_id: 'gen-1', events: [h.old] };
      expect(() => ledger.assertPrefixEvidenceComplete(h.r1)).toThrow(/evidence incomplete/);
      expect(() => ledger.assertActivationComplete(h.r1)).toThrow(/incomplete or inconsistent/);
      expect(() => ledger.recordPrefixEvidence(h.r1, { ...proofBatch, events: [{ ...h.old, payload_hash: 'f'.repeat(64) }] })).toThrow(/does not match retained prefix/);
      ledger.recordPrefixEvidence(h.r1, proofBatch);
      expect(ledger.recordPrefixEvidence(h.r1, proofBatch)).toBeUndefined();
      expect(ledger.assertPrefixEvidenceComplete(h.r1)).toBe(true);

      expect(ledger.requireExactArtifact(pair, pair, 'bw07-recovery-pair-v1').sha256).toBe(pair.sha256);
      const altered = canonicalRecoveryArtifact({ ...pair.value, nonce: 'f'.repeat(64) });
      expect(() => ledger.requireExactArtifact(altered, pair, 'bw07-recovery-pair-v1')).toThrow(/differs from the exact locally retained artifact/);
      expect(ledger.storedArtifact(h.r1, 'sensor_recovery_pairs', 'pair_blob', 'node-1', 'bw07-recovery-pair-v1').sha256).toBe(pair.sha256);
      expect(() => ledger.storedArtifact(h.r1, 'sensor_recovery_pairs', 'pair_blob', 'absent', 'bw07-recovery-pair-v1')).toThrow(/prerequisite is missing/);
      const divergentPair = canonicalRecoveryArtifact({ ...pair.value, nonce: '1'.repeat(64) });
      expect(ledger.persistPair(h.r1, pair, 90)).toBeUndefined();
      expect(() => ledger.persistPair(h.r1, divergentPair, 90)).toThrow(/Pair retry diverges/);
      expect(ledger.canonicalEnvelopeText('raw')).toBe('raw');
      expect(ledger.canonicalEnvelopeText(Buffer.from('bytes'))).toBe('bytes');
      expect(ledger.canonicalEnvelopeText({ bytes: Buffer.from('buffer') })).toBe('buffer');
      expect(ledger.canonicalEnvelopeText({ text: 'text' })).toBe('text');
      expect(ledger.canonicalEnvelopeText({ artifact: 'a', sha256: 'b', signing_credential_id: 'c', signature: 'd' })).toBe('{"artifact":"a","sha256":"b","signing_credential_id":"c","signature":"d"}');

      const approved = unwrapAndValidateOwnerInput(h.owner);
      expect(ledger.persistOwnerInput(h.r1, approved, 50).owner_input_sha256).toBe(approved.sha256);
      const changedOwner = unwrapAndValidateOwnerInput({ ...h.owner, endpoint: 'https://changed.invalid' });
      expect(() => ledger.persistOwnerInput(h.r1, changedOwner, 50)).toThrow(/already pinned/);

      h.r1.exec('CREATE TABLE exact_retry (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
      const input = { sql: 'INSERT INTO exact_retry VALUES (?,?)', params: ['x','y'], selectSql: 'SELECT body FROM exact_retry WHERE id=?', selectParams: ['x'], fields: [{ name: 'body', value: 'y' }], message: 'retry differs' };
      expect(ledger.insertExactOrRequireSame(h.r1, input)).toBe(true);
      expect(ledger.insertExactOrRequireSame(h.r1, input)).toBe(false);
      expect(() => ledger.insertExactOrRequireSame(h.r1, { ...input, fields: [{ name: 'body', value: 'z' }] })).toThrow(/retry differs/);
    } finally { h.close(); }
  });
});
