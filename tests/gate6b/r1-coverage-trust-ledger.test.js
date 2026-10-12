'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  activateRecovery,
  createRecoveryRuntimeSchema,
  intakeAttestation,
  markReady,
  materializeR1,
  prepareRecovery,
  stageRecovery
} = require('../../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('../helpers/bw07-two-server-dla');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { canonicalRecoveryArtifact, recoverySwitchDigests } = require('../../lib/sensor-recovery-canonical-artifacts');
const { signRecoveryEnvelope } = require('../../lib/sensor-recovery-canonical-transport');
const { signSignedRequest, RECOVERY_REPLAY_PATH } = require('../../lib/sensor-authority-auth');
const { recoveryReadiness } = require('../../lib/sensor-recovery-runtime/readiness');
const { admitRecoveryReplay } = require('../../lib/sensor-recovery-runtime/replay');
const { recordTailSeals } = require('../../lib/sensor-recovery-runtime/activate');
const { verifyAttestationAgainstR1Maps } = require('../../lib/sensor-recovery-runtime/attest');
const { recordRecoveryProvenance, readRecoveryProvenance, persistOwnerInput, assertActivationComplete } = require('../../lib/sensor-recovery-runtime/ledger');
const { unwrapAndValidateOwnerInput } = require('../../lib/sensor-recovery-canonical-context');

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const configText = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
const calibrationText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const config = { id: 'cfg-1', sha256: sha(Buffer.from(configText)), payload_hex: Buffer.from(configText).toString('hex') };
const calibration = { id: 'cal-1', sha256: sha(Buffer.from(calibrationText)), payload_hex: Buffer.from(calibrationText).toString('hex') };

function fixtureEvent() {
  const event = {
    producer_id: 'p1', generation_id: 'gen-1', sequence: 1, event_type: 'reading',
    terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1',
    observed_at_utc: '2026-10-01T00:00:00.000Z', original_timestamp: '2026-10-01T00:00:00.000Z',
    source_timezone: 'UTC', raw_value: 20, raw_unit: 'C', calibrated_value: 20, calibrated_unit: 'C'
  };
  return { ...event, payload_hash: hashSensorPayload(event) };
}

function createHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-cov-trust-'));
  fs.chmodSync(root, 0o700);
  const authDir = path.join(root, 'auth');
  fs.mkdirSync(authDir, { mode: 0o700 });
  const source = new Database(':memory:');
  createDlaSchema(source);
  source.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
  source.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', configText, config.sha256, 1);
  source.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', calibrationText, calibration.sha256, 1);
  source.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 1);
  source.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 1);
  const e = fixtureEvent();
  source.prepare(`INSERT INTO sensor_events (
    event_rowid,producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,
    config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,
    received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    1, e.producer_id, e.generation_id, e.sequence, e.payload_hash, e.event_type, e.terrarium_id, e.label,
    e.config_revision_id, e.calibration_revision_id, e.observed_at_utc, e.original_timestamp, e.source_timezone,
    e.observed_at_utc, e.raw_value, e.raw_unit, e.calibrated_value, e.calibrated_unit, null, null
  );
  const bound = createBoundDlaFixture(source, root);
  const r1 = new Database(':memory:');
  materializeR1({ dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity, target: r1, Database, fs });
  const secret = Buffer.alloc(32, 0x39);
  const ownerInput = {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: bound.sourceIdentity.recoveryId,
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: bound.sourceIdentity.archiveSha256,
    dla_root_sha256: bound.sourceIdentity.dlaRootSha256,
    endpoint: 'https://recovery.invalid',
    nodes: [{ node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
      operation_id: '33333333-3333-4333-8333-333333333333',
      scopes: [{ terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 7,
        config_revision: config, calibration_revision: calibration }] }]
  };
  const prepared = prepareRecovery({ r1, dla: bound.dla, ownerInput, authDir, fs,
    randomBytes: () => secret, now: 10 });
  return {
    root, source, bound, r1, authDir, secret, ownerInput,
    pair: prepared.pairArtifacts['node-1'],
    close() { r1.close(); bound.close(); source.close(); fs.rmSync(root, { recursive: true, force: true }); }
  };
}

function makePointer(scope, generationId = 'gen-1', producerId = 'p1', fence = 7) {
  return { terrarium_id: scope.terrarium_id, label: scope.label, producer_id: producerId,
    generation_id: generationId, fence, config_revision: scope.config_revision,
    calibration_revision: scope.calibration_revision };
}

function makeAttestation(h) {
  const p = h.pair.value;
  const doc = {
    contract_version: 'bw07-recovery-attestation-v1',
    recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id, installation_id: p.installation_id,
    archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256,
    owner_input_sha256: p.owner_input_sha256, endpoint: p.endpoint, node_id: p.node_id,
    fresh_credential_id: p.fresh_credential_id, operation_id: p.operation_id,
    state: 'attested', nonce: 'c'.repeat(64), pair_sha256: h.pair.sha256, challenge_nonce: p.nonce,
    active_assignments: [{ pointer: makePointer(p.scopes[0]), counter_at_attestation: 1 }],
    historical_seals: [], max_known_fences: [{ terrarium_id: 'terra-1', label: 'temp', max_known_fence: 7 }],
    local_sample_high_water: 1
  };
  const artifact = canonicalRecoveryArtifact(doc);
  return { artifact, envelope: signRecoveryEnvelope({ artifact, signingCredentialId: p.fresh_credential_id, secretKey: h.secret }) };
}

function makeReceipt(h, attestation, authorization) {
  const p = h.pair.value;
  const next = authorization.value.new_assignments[0];
  const oldSeals = [{ pointer: makePointer(p.scopes[0]), final_sequence: 1 }];
  const B = Object.fromEntries(['recovery_id','recovery_root_id','installation_id','archive_sha256','dla_root_sha256',
    'owner_input_sha256','endpoint','node_id','fresh_credential_id','operation_id'].map(key => [key, p[key]]));
  const digests = recoverySwitchDigests({ B, node_id: p.node_id, assignments: [next], new_assignments: [next],
    pair_sha256: h.pair.sha256, authorization_sha256: authorization.sha256, old_seals: oldSeals, local_sample_high_water: 1 });
  const artifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-activation-receipt-v1',
    recovery_id: p.recovery_id, recovery_root_id: p.recovery_root_id, installation_id: p.installation_id,
    archive_sha256: p.archive_sha256, dla_root_sha256: p.dla_root_sha256, owner_input_sha256: p.owner_input_sha256,
    endpoint: p.endpoint, node_id: p.node_id, fresh_credential_id: p.fresh_credential_id,
    operation_id: p.operation_id, state: 'switched', nonce: 'd'.repeat(64), pair_sha256: h.pair.sha256,
    attestation_sha256: attestation.sha256, authorization_sha256: authorization.sha256, old_seals: oldSeals,
    new_assignments: [next], active_map_sha256: digests.active_map.sha256,
    transport_binding_sha256: digests.transport_binding.sha256, local_sample_high_water: 1,
    switch_record_sha256: digests.switch_record.sha256
  });
  return signRecoveryEnvelope({ artifact, signingCredentialId: p.fresh_credential_id, secretKey: h.secret });
}

describe('R1 coverage: durable attestation, stage, and activation defenses', () => {
  test('attestation owner mismatch and divergent durable retry fail closed', () => {
    const h = createHarness();
    try {
      const initial = makeAttestation(h);
      const wrongOwnerNode = canonicalRecoveryArtifact({ ...initial.artifact.value, fresh_credential_id: 'cred-other' });
      const wrongOwnerEnvelope = signRecoveryEnvelope({ artifact: wrongOwnerNode,
        signingCredentialId: 'cred-other', secretKey: h.secret });
      expect(() => intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir,
        pairArtifact: h.pair, attestationEnvelope: wrongOwnerEnvelope, fs, now: 10 }))
        .toThrow(/does not match the pinned Owner node/);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, pairArtifact: h.pair,
        attestationEnvelope: initial.envelope, fs, now: 11 });
      const repeatedPrepare = prepareRecovery({ r1: h.r1, ownerInput: h.ownerInput,
        authDir: h.authDir, dla: h.bound.dla, fs });
      expect(repeatedPrepare.pairArtifacts['node-1'].bytes).toEqual(h.pair.bytes);
      const originalRows = h.r1.prepare('SELECT count(*) c FROM sensor_recovery_attestations').get().c;
      const changed = canonicalRecoveryArtifact({ ...initial.artifact.value, nonce: 'e'.repeat(64) });
      const changedEnvelope = signRecoveryEnvelope({ artifact: changed, signingCredentialId: 'cred-fresh-1', secretKey: h.secret });
      expect(() => intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir,
        pairArtifact: h.pair, attestationEnvelope: changedEnvelope, fs, now: 12 }))
        .toThrow(/retry diverges from the immutable first accepted artifact/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_attestations').get().c).toBe(originalRows);
    } finally { h.close(); }
  });

  test('staged grant is byte-stable and expired first publication rejects without changing its ledger', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, pairArtifact: h.pair,
        attestationEnvelope: att.envelope, fs, now: 11 });
      const first = stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs,
        randomBytes: () => Buffer.alloc(32, 0x41), now: 12 });
      const prior = h.r1.prepare('SELECT authorization_blob,authorization_sha256 FROM sensor_recovery_authorizations').get();
      const retry = stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs,
        now: 13 });
      expect(retry.authorizations['node-1'].bytes).toEqual(first.authorizations['node-1'].bytes);
      expect(h.r1.prepare('SELECT authorization_blob,authorization_sha256 FROM sensor_recovery_authorizations').get()).toEqual(prior);
      expect(first.authorizationEnvelopes['node-1'].artifact).toBeDefined();

      const fresh = createHarness();
      try {
        const nextAtt = makeAttestation(fresh);
        intakeAttestation({ r1: fresh.r1, dla: fresh.bound.dla, authDir: fresh.authDir,
          pairArtifact: fresh.pair, attestationEnvelope: nextAtt.envelope, fs, now: 11 });
        expect(() => stageRecovery({ r1: fresh.r1, authDir: fresh.authDir,
          pairArtifacts: { 'node-1': fresh.pair }, attestations: { 'node-1': nextAtt.artifact },
          fs, now: () => fresh.pair.value.expires_at_ms })).toThrow(/before expiry|expired|deadline/i);
        expect(fresh.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c).toBe(0);
      } finally { fresh.close(); }
    } finally { h.close(); }
  });

  test('stage rejects a persisted pair deadline that diverges from its exact Owner artifact', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir,
        pairArtifact: h.pair, attestationEnvelope: att.envelope, fs, now: 11 });
      h.r1.exec('DROP TRIGGER sensor_recovery_pairs_no_update');
      h.r1.prepare('UPDATE sensor_recovery_pairs SET expires_at_ms=expires_at_ms-1').run();
      const before = h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c;
      expect(() => stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 }))
        .toThrow(/Stored node\/pair binding differs from pinned Owner input/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c).toBe(before);
    } finally { h.close(); }
  });

  test('a divergent first-grant retry after an interrupted phase change rolls back staged generations', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir,
        pairArtifact: h.pair, attestationEnvelope: att.envelope, fs, now: 11 });
      stageRecovery({ r1: h.r1, authDir: h.authDir, pairArtifacts: { 'node-1': h.pair },
        attestations: { 'node-1': att.artifact }, fs, randomBytes: () => Buffer.alloc(32, 0x44), now: 12 });
      const stageTriggers = h.r1.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('sensor_generations','sensor_generation_revisions')").all();
      for (const trigger of stageTriggers) h.r1.exec(`DROP TRIGGER "${trigger.name}"`);
      h.r1.prepare("DELETE FROM sensor_generation_revisions WHERE generation_id<>'gen-1'").run();
      h.r1.prepare("DELETE FROM sensor_generations WHERE generation_id<>'gen-1'").run();
      const priorRows = h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c;
      h.r1.exec('DROP TRIGGER sensor_recovery_epoch_forward_only');
      h.r1.prepare("UPDATE sensor_recovery_epoch SET phase='prepared' WHERE epoch_id=1").run();
      expect(() => stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact },
        fs, randomBytes: () => Buffer.alloc(32, 0x45), now: 13 }))
        .toThrow(/Prepared epoch already contains an issued authorization/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_generations').get().c).toBe(priorRows);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_authorizations').get().c).toBe(1);
    } finally { h.close(); }
  });

  test('activation refuses a stored grant whose digest no longer matches the issued authorization', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, pairArtifact: h.pair,
        attestationEnvelope: att.envelope, fs, now: 11 });
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 });
      const receipt = makeReceipt(h, att.artifact, staged.authorizations['node-1']);
      h.r1.exec('DROP TRIGGER sensor_recovery_authorizations_no_update');
      h.r1.prepare('UPDATE sensor_recovery_authorizations SET expires_at_ms=expires_at_ms-1').run();
      expect(() => activateRecovery({
        r1: h.r1, dla: h.bound.dla, authDir: h.authDir, pairArtifacts: { 'node-1': h.pair },
        attestations: { 'node-1': att.artifact }, authorizations: { 'node-1': staged.authorizations['node-1'] },
        receiptEnvelopes: { 'node-1': receipt }, fs
      })).toThrow(/locally issued grant/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c).toBe(0);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_acks').get().c).toBe(0);
    } finally { h.close(); }
  });

  test('activation exact retry verifies the persisted ACK digest before returning its bytes', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, pairArtifact: h.pair,
        attestationEnvelope: att.envelope, fs, now: 11 });
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 });
      const auth = staged.authorizations['node-1'];
      const receipt = makeReceipt(h, att.artifact, auth);
      const inputs = { r1: h.r1, dla: h.bound.dla, authDir: h.authDir, fs,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact },
        authorizations: { 'node-1': auth }, receiptEnvelopes: { 'node-1': receipt } };
      const first = activateRecovery(inputs);
      expect(first.epoch.phase).toBe('activated');
      const originalAck = first.activationAcks['node-1'];
      h.r1.exec('DROP TRIGGER sensor_recovery_acks_no_update');
      h.r1.prepare('UPDATE sensor_recovery_acks SET ack_sha256=?').run('0'.repeat(64));
      expect(() => activateRecovery(inputs)).toThrow(/Stored activation ACK digest mismatch/);
      expect(h.r1.prepare('SELECT count(*) c FROM sensor_recovery_activations').get().c).toBe(1);
      expect(originalAck).toBeDefined();
    } finally { h.close(); }
  });

  test('activation completeness rejects a receipt whose archived new-scope slot was altered', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir,
        pairArtifact: h.pair, attestationEnvelope: att.envelope, fs, now: 11 });
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 });
      const authorization = staged.authorizations['node-1'];
      const receipt = makeReceipt(h, att.artifact, authorization);
      activateRecovery({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, fs,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact },
        authorizations: { 'node-1': authorization }, receiptEnvelopes: { 'node-1': receipt } });
      const row = h.r1.prepare('SELECT receipt_sha256,receipt_blob FROM sensor_recovery_activations WHERE node_id=?').get('node-1');
      const envelope = JSON.parse(row.receipt_blob);
      const receiptDoc = JSON.parse(envelope.artifact);
      const cfgText = '{"channel":1,"terrarium":"terra-2","label":"humidity"}';
      const calText = '{"temp_offset_c":0,"humidity_offset_pct":0}';
      receiptDoc.new_assignments[0] = { ...receiptDoc.new_assignments[0], terrarium_id: 'terra-2', label: 'humidity',
        config_revision: { id: 'cfg-2', sha256: sha(Buffer.from(cfgText)), payload_hex: Buffer.from(cfgText).toString('hex') },
        calibration_revision: { id: 'cal-2', sha256: sha(Buffer.from(calText)), payload_hex: Buffer.from(calText).toString('hex') } };
      const altered = canonicalRecoveryArtifact(receiptDoc);
      envelope.artifact = altered.bytes.toString('utf8');
      envelope.sha256 = altered.sha256;
      const triggers = h.r1.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sensor_recovery_activations'").all();
      for (const trigger of triggers) h.r1.exec(`DROP TRIGGER "${trigger.name}"`);
      h.r1.prepare('UPDATE sensor_recovery_activations SET receipt_sha256=?,receipt_blob=? WHERE node_id=?')
        .run(altered.sha256, JSON.stringify(envelope), 'node-1');
      expect(() => assertActivationComplete(h.r1)).toThrow(/incomplete or inconsistent/);
    } finally { h.close(); }
  });

  test('READY reports missing durable metadata and tail proof as unavailable', () => {
    const h = createHarness();
    try {
      const att = makeAttestation(h);
      intakeAttestation({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, pairArtifact: h.pair,
        attestationEnvelope: att.envelope, fs, now: 11 });
      const staged = stageRecovery({ r1: h.r1, authDir: h.authDir,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact }, fs, now: 12 });
      const receipt = makeReceipt(h, att.artifact, staged.authorizations['node-1']);
      activateRecovery({ r1: h.r1, dla: h.bound.dla, authDir: h.authDir, fs,
        pairArtifacts: { 'node-1': h.pair }, attestations: { 'node-1': att.artifact },
        authorizations: { 'node-1': staged.authorizations['node-1'] }, receiptEnvelopes: { 'node-1': receipt } });

      const batch = { batch_id: 'coverage-ready', node_id: 'node-1', producer_id: 'p1', generation_id: 'gen-1',
        fence: 7, terrarium_id: 'terra-1', label: 'temp', events: [fixtureEvent()] };
      const receiptText = receipt.value.artifact;
      const receiptSha = sha(Buffer.from(receiptText));
      const pairValue = h.pair.value;
      const replay = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-request-v1',
        recovery_id: pairValue.recovery_id, recovery_root_id: pairValue.recovery_root_id,
        installation_id: pairValue.installation_id, archive_sha256: pairValue.archive_sha256,
        dla_root_sha256: pairValue.dla_root_sha256, owner_input_sha256: pairValue.owner_input_sha256,
        endpoint: pairValue.endpoint, node_id: 'node-1', fresh_credential_id: 'cred-fresh-1',
        operation_id: pairValue.operation_id, state: 'replay', nonce: 'a'.repeat(64), sent_at_ms: 1000,
        receipt_sha256: receiptSha, cursor_before: 0, cursor_after: 1,
        batch_hex: Buffer.from(JSON.stringify(batch)).toString('hex')
      });
      const envelope = signRecoveryEnvelope({ artifact: replay, signingCredentialId: 'cred-fresh-1', secretKey: h.secret });
      const fields = { protocol_version: 'v1', method: 'POST', path: RECOVERY_REPLAY_PATH,
        credential_id: 'cred-fresh-1', node_id: 'node-1', batch_id: batch.batch_id,
        generation_id: batch.generation_id, fence: '7', body_sha256: sha(envelope.bytes), timestamp: '1', nonce: 'a'.repeat(64) };
      const headers = {
        'x-tt-protocol-version': fields.protocol_version, 'x-tt-method': fields.method,
        'x-tt-path': fields.path, 'x-tt-credential-id': fields.credential_id,
        'x-tt-node-id': fields.node_id, 'x-tt-batch-id': fields.batch_id,
        'x-tt-generation-id': fields.generation_id, 'x-tt-fence': fields.fence,
        'x-tt-body-sha256': fields.body_sha256, 'x-tt-timestamp': fields.timestamp,
        'x-tt-nonce': fields.nonce, 'x-tt-signature': signSignedRequest(h.secret, fields)
      };
      admitRecoveryReplay({ r1: h.r1, authDir: h.authDir, replayEnvelope: envelope,
        requestHeaders: headers, now: () => 1000, fs });

      expect(() => markReady({ r1: h.r1, dla: h.bound.dla, now: () => -1 }))
        .toThrow(/Readiness clock is invalid/);
      expect(h.r1.prepare('SELECT phase FROM sensor_recovery_epoch WHERE epoch_id=1').get().phase).toBe('activated');
      expect(markReady({ r1: h.r1, dla: h.bound.dla, now: 20 }).ready).toBe(true);
      expect(markReady({ r1: h.r1, dla: h.bound.dla, now: 21 }).ready).toBe(true);
      expect(recoveryReadiness(h.r1).ready).toBe(true);

      h.r1.exec('DROP TRIGGER sensor_recovery_logical_evidence_no_delete');
      h.r1.prepare('DELETE FROM sensor_recovery_logical_evidence').run();
      const missingMetadata = recoveryReadiness(h.r1);
      expect(missingMetadata.ready).toBe(false);
      expect(missingMetadata.status).toBe(503);
      expect(missingMetadata.message).toMatch(/durable logical metadata parity evidence missing/);

      h.r1.prepare('INSERT INTO sensor_recovery_logical_evidence (singleton,dla_sha256,r1_sha256,verified_at_ms) VALUES (1,?,?,?)')
        .run('b'.repeat(64), 'b'.repeat(64), 20);
      expect(() => markReady({ r1: h.r1, dla: h.bound.dla }))
        .toThrow(/Logical metadata retry diverges from durable parity evidence/);
      h.r1.exec('DROP TRIGGER sensor_recovery_tail_seals_no_update');
      h.r1.prepare('UPDATE sensor_recovery_tail_seals SET final_sequence=2').run();
      const missingTail = recoveryReadiness(h.r1);
      expect(missingTail.ready).toBe(false);
      expect(missingTail.status).toBe(503);
      expect(missingTail.message).toMatch(/tail or retained-prefix evidence incomplete/);
    } finally { h.close(); }
  });

  test('matching historical seal retries do not write a second seal; changed ones reject', () => {
    const r1 = new Database(':memory:');
    createRecoveryRuntimeSchema(r1);
    r1.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    r1.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'retired', 'capture', 1);
    const seal = { pointer: makePointer({ terrarium_id: 'terra-1', label: 'temp', config_revision: config, calibration_revision: calibration }), final_sequence: 1 };
    const attestation = { historical_seals: [] };
    try {
      recordTailSeals(r1, [seal], attestation, 10);
      recordTailSeals(r1, [seal], attestation, 11);
      expect(r1.prepare('SELECT count(*) c FROM sensor_recovery_tail_seals').get().c).toBe(1);
      expect(() => recordTailSeals(r1, [{ ...seal, final_sequence: 2 }], attestation, 12))
        .toThrow(/replace a retained tail seal/);
      expect(() => recordTailSeals(r1, [{ ...seal, pointer: { ...seal.pointer, terrarium_id: 'terra-2' } }], attestation, 12))
        .toThrow(/seal scope does not match the archived generation/);
    } finally { r1.close(); }
  });

  test('attestation map validation rejects absent generations and accepts empty maps', () => {
    const h = createHarness();
    try {
      expect(() => verifyAttestationAgainstR1Maps(h.r1, {
        node_id: 'node-1', historical_seals: [], active_assignments: [{ pointer: { producer_id: 'p1', generation_id: 'missing',
          terrarium_id: 'terra-1', label: 'temp', fence: 7 } }]
      })).toThrow(/was not found in R1 historical generations/);
      expect(() => verifyAttestationAgainstR1Maps(h.r1, { node_id: 'node-1', historical_seals: [], active_assignments: [] })).not.toThrow();
      expect(() => verifyAttestationAgainstR1Maps(h.r1, { node_id: 'node-1', historical_seals: [],
        active_assignments: [{ pointer: { ...makePointer(h.pair.value.scopes[0]), terrarium_id: 'terra-2' } }] }))
        .toThrow(/does not match the archived producer scope/);
      expect(() => verifyAttestationAgainstR1Maps(h.r1, { node_id: 'node-1', historical_seals: [],
        active_assignments: [{ pointer: { ...makePointer(h.pair.value.scopes[0]), fence: 8 } }] }))
        .toThrow(/does not match the archived generation scope and fence/);
      expect(() => verifyAttestationAgainstR1Maps(h.r1, { node_id: 'node-1', historical_seals: [],
        active_assignments: [{ pointer: { ...makePointer(h.pair.value.scopes[0]),
          config_revision: { ...config, id: 'wrong-config' } } }] }))
        .toThrow(/does not match the archived revision identities/);
    } finally { h.close(); }
  });

  test('source provenance rejects an invalid clock, corrupt immutable columns, and owner-root drift', () => {
    const h = createHarness();
    try {
      const identity = h.bound.sourceIdentity;
      const fresh = new Database(':memory:');
      createRecoveryRuntimeSchema(fresh);
      const clock = jest.spyOn(Date, 'now').mockReturnValue(-1);
      try { expect(() => recordRecoveryProvenance(fresh, identity)).toThrow(/timestamp is invalid/); }
      finally { clock.mockRestore(); }
      recordRecoveryProvenance(fresh, identity);
      fresh.exec('DROP TRIGGER sensor_recovery_provenance_no_update');
      fresh.prepare('UPDATE sensor_recovery_provenance SET recovery_id=?').run('f'.repeat(32));
      expect(() => readRecoveryProvenance(fresh)).toThrow(/differs from its immutable columns/);
      fresh.close();

      const owner = unwrapAndValidateOwnerInput({ ...h.ownerInput, archive_sha256: 'e'.repeat(64) });
      expect(() => persistOwnerInput(h.r1, owner, 20)).toThrow(/roots or R1 data identity/);
    } finally { h.close(); }
  });
});
