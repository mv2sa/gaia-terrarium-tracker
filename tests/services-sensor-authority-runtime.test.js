'use strict';

const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { resolveSensorAuthorityConfig } = require('../lib/sensor-authority-config');
const { openSensorAuthorityStore } = require('../lib/sensor-authority-store');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { validateBatch, contiguousSequence } = require('../lib/sensor-authority-domain');
const { writeNodeCredentialSecret, deleteNodeCredentialSecret } = require('../lib/sensor-authority-credentials');
const { seedReleasedHistoryReadiness } = require('./helpers/sensor-history-readiness');

let root; let notes; let config; let clock; let service;
const revisionHash = value => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
function event(sequence, extra = {}) {
  const value = { producer_id: 'p1', generation_id: 'g1', sequence, event_type: 'reading', terrarium_id: 'terra', label: 'temp', config_revision_id: 'r1', calibration_revision_id: 'c1', observed_at_utc: '2026-01-01T00:00:00.000Z', original_timestamp: '2026-01-01 00:00', source_timezone: 'Etc/UTC', raw_value: 1.5, raw_unit: 'C', calibrated_value: 1.5, calibrated_unit: 'C', ...extra };
  if (value.event_type !== 'reading') for (const key of ['raw_value', 'raw_unit', 'calibrated_value', 'calibrated_unit']) delete value[key];
  if (value.event_type === 'heater_marker') Object.assign(value, { heater_state: extra.heater_state || 'active', heater_reason: extra.heater_reason || 'dry_down' });
  return { ...value, payload_hash: hashSensorPayload(value) };
}
function batch(events) { return { batch_id: 'b1', node_id: 'n1', producer_id: 'p1', generation_id: 'g1', fence: 1, terrarium_id: 'terra', label: 'temp', events }; }
function signedFor(value) { return { batch_id: value.batch_id, node_id: value.node_id, generation_id: value.generation_id, fence: String(value.fence) }; }
function saveRequiredRevisions(target = service) {
  target.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  target.saveRevision({ kind: 'calibration', revisionId: 'c1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
}
function acknowledgeRequiredRevisions(target = service) {
  target.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  target.recordProvisioningAcknowledgment({ nodeId: 'n1', producerId: 'p1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1, configRevisionId: 'r1', configRevisionSha256: revisionHash('{}'), calibrationRevisionId: 'c1', calibrationRevisionSha256: revisionHash('{}') });
}
function stagingInput(overrides = {}) {
  const configText = '{"config":2}', calibrationText = '{"offset":1}';
  return { producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2,
    config: { kind: 'config', revisionId: 'r2', terrariumId: 'terra', label: 'temp', payloadJson: configText, payloadHash: revisionHash(configText) },
    calibration: { kind: 'calibration', revisionId: 'c2', terrariumId: 'terra', label: 'temp', payloadJson: calibrationText, payloadHash: revisionHash(calibrationText) }, ...overrides };
}
function enrollProducer(target, input) {
  if (typeof input.nodeId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.nodeId) && typeof input.terrariumId === 'string' && input.terrariumId && !target.open().prepare("SELECT 1 FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(input.nodeId)) {
    target.registerCredentialMetadata({ credentialId: `fixture-${input.nodeId}`, nodeId: input.nodeId, state: 'active', allowedTerrariumIds: [input.terrariumId] });
  }
  return target.registerProducer(input);
}
function seedHistoryReadiness(target = service, options = {}) { return seedReleasedHistoryReadiness(target, { ...options, setupProducers: true, keepOpen: true }); }
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-service-')); notes = path.join(root, 'notes'); fs.mkdirSync(notes); clock = 1000;
  config = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: notes, fs });
  service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: () => Buffer.alloc(32), randomBytes: size => Buffer.alloc(size, 7), validateTerrarium: () => true, now: () => clock, staleAfterMs: 50 });
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra', ...Array.from({ length: 20 }, (_, index) => `terra-${String(index).padStart(2, '0')}`)] });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));


test('credential finalization is idempotent, reports races, and preserves pinned credentials', () => {
  service.registerCredentialMetadata({ credentialId: 'final', nodeId: 'n4', state: 'active' });
  expect(service.finalizeCredential({ credentialId: 'final', nodeId: 'n4' })).toMatchObject({ state: 'revoked' });
  expect(() => service.finalizeCredential({ credentialId: 'final', nodeId: 'n4' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));
  expect(() => service.finalizeCredential({ credentialId: 'missing', nodeId: 'n4' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));

  service.registerCredentialMetadata({ credentialId: 'race', nodeId: 'n2', state: 'active' });
  service.open().exec("CREATE TRIGGER finalize_race BEFORE UPDATE ON sensor_node_credentials WHEN NEW.credential_id='race' BEGIN SELECT RAISE(IGNORE); END;");
  expect(() => service.finalizeCredential({ credentialId: 'race', nodeId: 'n2' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));
  service.open().exec('DROP TRIGGER finalize_race');
  service.open().exec("CREATE TABLE sensor_assignment_credential_finalizations(credential_id TEXT NOT NULL,node_id TEXT NOT NULL,finalized_at_ms INTEGER NOT NULL,PRIMARY KEY(credential_id,node_id)); CREATE TABLE sensor_assignment_operations(operation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,phase TEXT NOT NULL,pinned_credential_id TEXT)");
  service.registerCredentialMetadata({ credentialId: 'pinned', nodeId: 'n3', state: 'active' });
  service.open().prepare("INSERT INTO sensor_assignment_operations(operation_id,node_id,phase,pinned_credential_id) VALUES ('pinned-op','n3','published','pinned')").run();
  expect(() => service.finalizeCredential({ credentialId: 'pinned', nodeId: 'n3' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_PINNED' }));
});

test('credential finalization translates pinned update failures and handles post-delete races', () => {
  service.registerCredentialMetadata({ credentialId: 'translate', nodeId: 'n4', state: 'active' });
  service.open().exec("CREATE TRIGGER translate_pin BEFORE UPDATE ON sensor_node_credentials WHEN NEW.credential_id='translate' BEGIN SELECT RAISE(ABORT,'credential is pinned by an unresolved assignment'); END;");
  expect(() => service.finalizeCredential({ credentialId: 'translate', nodeId: 'n4' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_PINNED' }));
  service.open().exec('DROP TRIGGER translate_pin');

  service.open().exec('CREATE TABLE sensor_assignment_credential_finalizations(credential_id TEXT NOT NULL,node_id TEXT NOT NULL,finalized_at_ms INTEGER NOT NULL,PRIMARY KEY(credential_id,node_id)); CREATE TABLE sensor_assignment_operations(operation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,phase TEXT NOT NULL,pinned_credential_id TEXT)');
  service.registerCredentialMetadata({ credentialId: 'delete-race', nodeId: 'n5', state: 'active' });
  const deleteRace = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, now: () => clock,
    deleteCredentialSecret: () => service.open().prepare("DELETE FROM sensor_node_credentials WHERE credential_id='delete-race'").run() });
  expect(() => deleteRace.finalizeCredential({ credentialId: 'delete-race', nodeId: 'n5' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));

  service.registerCredentialMetadata({ credentialId: 'insert-race', nodeId: 'n6', state: 'active' });
  const insertRace = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, now: () => clock,
    deleteCredentialSecret: () => service.open().prepare("INSERT INTO sensor_assignment_credential_finalizations(credential_id,node_id,finalized_at_ms) VALUES ('insert-race','n6',1)").run() });
  expect(insertRace.finalizeCredential({ credentialId: 'insert-race', nodeId: 'n6' })).toMatchObject({ state: 'finalized' });
});

test('credential rotation translates pinned and rethrows unrelated update failures', () => {
  service.registerCredentialMetadata({ credentialId: 'rotation-pending', nodeId: 'n7' });
  service.registerCredentialMetadata({ credentialId: 'rotation-active', nodeId: 'n7', state: 'active' });
  const prepared = service.proof({ signed: { generation_id: 'proof', fence: '0', credential_id: 'rotation-active', node_id: 'n7', batch_id: 'rotation-proof' }, body: { mode: 'prepare', pending_credential_id: 'rotation-pending' } });
  service.proof({ signed: { generation_id: 'proof', fence: '0', credential_id: 'rotation-pending', node_id: 'n7', batch_id: 'rotation-proof' }, body: { mode: 'prove', proof_id: 'rotation-proof', challenge: prepared.challenge } });
  service.open().exec("CREATE TRIGGER rotation_pinned BEFORE UPDATE ON sensor_node_credentials WHEN NEW.credential_id='rotation-active' BEGIN SELECT RAISE(ABORT,'credential finalization blocked by assignment'); END;");
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'rotation-pending', nodeId: 'n7' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_PINNED' }));
  service.open().exec('DROP TRIGGER rotation_pinned');
  service.open().exec("CREATE TRIGGER rotation_unrelated BEFORE UPDATE ON sensor_node_credentials WHEN NEW.credential_id='rotation-active' BEGIN SELECT RAISE(ABORT,'database is unavailable'); END;");
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'rotation-pending', nodeId: 'n7' })).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_TRIGGER', message: expect.stringContaining('database is unavailable') }));
});

test('finalization reports a guarded update race after reading the credential', () => {
  service.open().exec('CREATE TABLE sensor_assignment_credential_finalizations(credential_id TEXT NOT NULL,node_id TEXT NOT NULL,finalized_at_ms INTEGER NOT NULL,PRIMARY KEY(credential_id,node_id)); CREATE TABLE sensor_assignment_operations(operation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,phase TEXT NOT NULL,pinned_credential_id TEXT)');
  service.registerCredentialMetadata({ credentialId: 'guarded-race', nodeId: 'n8', state: 'active' });
  service.open().exec("CREATE TRIGGER guarded_race BEFORE UPDATE ON sensor_node_credentials WHEN NEW.credential_id='guarded-race' BEGIN SELECT RAISE(IGNORE); END;");
  expect(() => service.finalizeCredential({ credentialId: 'guarded-race', nodeId: 'n8' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_NOT_FOUND' }));
});

test('neutral nonce claims obey maintenance while a pre-drain lease may finish', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  const release = service.admitIngest(); const lease = release.lease;
  service.beginMaintenance({ operationId: 'nonce-op', owner: 'worker', type: 'restore', scope: 'all' });
  expect(() => service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: 'f'.repeat(64), expiresAtMs: clock + 30000 })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE' }));
  expect(service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: 'f'.repeat(64), expiresAtMs: clock + 30000, lease })).toMatchObject({ credentialId: 'active' });
  release(); service.holdMaintenance('nonce-op');
  expect(() => service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: '1'.repeat(64), expiresAtMs: clock + 30000, lease })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE' }));
  service.releaseMaintenance('nonce-op');
});

test('future generations cannot bypass staging or retire the active generation', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions();
  expect(() => enrollProducer(service, { producerId: 'p2', nodeId: 'n2', terrariumId: 'terra', label: 'temp', generationId: 'g2', fence: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_GENERATION_STAGING_REQUIRED' }));
  expect(service.open().prepare("SELECT producer_id FROM sensor_generations WHERE state='active'").all()).toEqual([{ producer_id: 'p1' }]);
  expect(service.open().prepare("SELECT producer_id FROM sensor_generations WHERE state='retired'").all()).toEqual([]);
  expect(() => enrollProducer(service, { producerId: 'p1', nodeId: 'other', terrariumId: 'terra', label: 'temp', generationId: 'g3', fence: 3 })).toThrow(expect.objectContaining({ code: 'SENSOR_PRODUCER_CONFLICT' }));
});

test('prepares and proves credential possession without activating the pending credential', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'proof-1' };
  const prepared = service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  expect(prepared.challenge).toBe('07'.repeat(32));
  const proven = service.proof({ signed: { ...signed, credential_id: 'pending' }, body: { mode: 'prove', proof_id: 'proof-1', challenge: prepared.challenge } });
  expect(proven).toMatchObject({ proven: true, pending_credential_id: 'pending' });
  expect(service.resolveProofSigningCredential({ proofId: 'proof-1', nodeId: 'n1' })).toEqual({ proofId: 'proof-1', nodeId: 'n1', credentialId: 'active' });
  expect(service.open().prepare('SELECT state FROM sensor_node_credentials WHERE credential_id=?').get('pending').state).toBe('pending');
  expect(() => service.proof({ signed: { ...signed, credential_id: 'pending' }, body: { mode: 'prove', proof_id: 'proof-1', challenge: prepared.challenge } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
});

test('proof signer lookup validates identity and fails closed when signer is unavailable or revoked', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'proof-signer' };
  service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  expect(() => service.resolveProofSigningCredential({ proofId: 'bad id', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_INVALID' }));
  expect(() => service.resolveProofSigningCredential({ proofId: 'missing', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_UNAVAILABLE' }));
  expect(() => service.resolveProofSigningCredential({ proofId: 'proof-signer', nodeId: 'other' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_UNAVAILABLE' }));
  service.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id='active'").run(clock);
  expect(() => service.resolveProofSigningCredential({ proofId: 'proof-signer', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_UNAVAILABLE' }));
});

test('provisioning signer lookup returns only the current active credential', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  expect(service.resolveProvisioningSigningCredential({ nodeId: 'n1' })).toEqual({ nodeId: 'n1', credentialId: 'active' });
  expect(() => service.resolveProvisioningSigningCredential({ nodeId: 'bad id' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROVISIONING_SIGNER_INVALID' }));
  expect(() => service.resolveProvisioningSigningCredential({ nodeId: 'missing' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROVISIONING_SIGNER_UNAVAILABLE' }));
});

test('rejects unavailable, unauthorized, malformed, mismatched and expired credential proofs', () => {
  expect(() => service.proof({ signed: { generation_id: 'bad', fence: '0' }, body: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'proof-2' };
  expect(() => service.proof({ signed: { ...signed, credential_id: 'missing' }, body: { mode: 'prepare', pending_credential_id: 'pending' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_UNAUTHORIZED' }));
  expect(() => service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 5 } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_UNAUTHORIZED' }));
  expect(() => service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'missing' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_UNAUTHORIZED' }));
  const noEntropy = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, now: () => clock });
  expect(() => noEntropy.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_UNAVAILABLE' }));
  const prepared = service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } }); clock += 30001;
  expect(() => service.proof({ signed: { ...signed, credential_id: 'pending' }, body: { mode: 'prove', proof_id: 'proof-2', challenge: prepared.challenge } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
});

test('credential proof consume is atomic when the durable row changes concurrently', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'proof-race' };
  const prepared = service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  service.open().exec("CREATE TRIGGER proof_consume_race BEFORE UPDATE ON sensor_credential_proofs WHEN NEW.proof_id='proof-race' BEGIN SELECT RAISE(IGNORE); END;");
  expect(() => service.proof({ signed: { ...signed, credential_id: 'pending' }, body: { mode: 'prove', proof_id: 'proof-race', challenge: prepared.challenge } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
});

test('proof prepare rejects overlap and prove revalidates the original active credential atomically', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  service.registerCredentialMetadata({ credentialId: 'overlap', nodeId: 'n1', state: 'overlap' });
  const envelope = { generation_id: 'proof', fence: '0', node_id: 'n1', batch_id: 'proof-revoke' };
  expect(() => service.proof({ signed: { ...envelope, credential_id: 'overlap' }, body: { mode: 'prepare', pending_credential_id: 'pending' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_UNAUTHORIZED' }));
  const prepared = service.proof({ signed: { ...envelope, credential_id: 'active' }, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  service.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id='active'").run(clock);
  expect(() => service.proof({ signed: { ...envelope, credential_id: 'pending' }, body: { mode: 'prove', proof_id: envelope.batch_id, challenge: prepared.challenge } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  expect(service.open().prepare('SELECT consumed_at_ms FROM sensor_credential_proofs WHERE proof_id=?').get(envelope.batch_id).consumed_at_ms).toBeNull();
});

test('ingests atomically, handles gaps, exact duplicates, conflicts and authorization', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions();
  acknowledgeRequiredRevisions();
  const gap = event(2, { event_type: 'gap_marker', gap_range_end: 4, gap_reason: 'outbox_quota' });
  expect(service.ingest(batch([event(1), gap, event(5)]))).toEqual({ acknowledged: true, committedThroughSequence: 5 });
  expect(service.ingest(batch([event(1)]))).toEqual({ acknowledged: true, committedThroughSequence: 5 });
  expect(() => service.ingest(batch([event(1, { raw_value: 9 })]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_CONFLICT' }));
  const db = service.open(); expect(db.prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(3);
  expect(() => service.ingest({ ...batch([event(6)]), node_id: 'wrong' })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  expect(() => service.ingest({ ...batch([event(6)]), fence: 2 })).toThrow(expect.objectContaining({ code: 'SENSOR_FENCE_STALE' }));
  const heater = event(6, { event_type: 'heater_marker', heater_state: 'active', heater_reason: 'dry_down' });
  expect(service.ingest(batch([heater]))).toMatchObject({ committedThroughSequence: 6 });
});

test('ingest requires issued and node-acknowledged immutable revision lineage', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions();
  expect(() => service.ingest(batch([event(1)]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_REVISION_LINEAGE' }));
  service.issueAssignmentRevisions({ producerId: 'p1', generationId: 'g1', configRevisionId: 'r1', calibrationRevisionId: 'c1' });
  expect(() => service.ingest(batch([event(1)]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_REVISION_LINEAGE' }));
  acknowledgeRequiredRevisions();
  service.saveRevision({ kind: 'config', revisionId: 'r2', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  expect(() => service.ingest(batch([event(1, { config_revision_id: 'r2' })]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_REVISION_LINEAGE' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(0);
});

test('rejects overlap between new telemetry and durable gap ranges in either direction', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions(); acknowledgeRequiredRevisions();
  service.ingest(batch([event(2, { event_type: 'gap_marker', gap_range_end: 4, gap_reason: 'outbox_quota' })]));
  expect(() => service.ingest(batch([event(3)]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_GAP_CONFLICT' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(1);
  service.open().prepare('DELETE FROM sensor_gap_markers').run();
  service.open().prepare('DELETE FROM sensor_events').run();
  service.ingest(batch([event(3)]));
  expect(() => service.ingest(batch([event(2, { event_type: 'gap_marker', gap_range_end: 4, gap_reason: 'outbox_quota' })]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_GAP_CONFLICT' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(1);
});

test('rejects events citing a revision that belongs to another enclosure series', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  service.saveRevision({ kind: 'config', revisionId: 'r1', terrariumId: 'other', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  service.saveRevision({ kind: 'calibration', revisionId: 'c1', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  expect(() => service.ingest(batch([event(1)]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_REVISION_SCOPE' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events').get().n).toBe(0);
  const scoped = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, now: () => clock });
  scoped.saveRevision({ kind: 'config', revisionId: 'r2', terrariumId: 'terra', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  scoped.saveRevision({ kind: 'calibration', revisionId: 'c2', terrariumId: 'other', label: 'temp', payloadJson: '{}', payloadHash: revisionHash('{}') });
  expect(() => scoped.ingest(batch([event(1, { config_revision_id: 'r2', calibration_revision_id: 'c2' })]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_REVISION_SCOPE' }));
});

test('a later conflict rolls back an earlier new event in the same batch', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions(); acknowledgeRequiredRevisions(); service.ingest(batch([event(1), event(3)]));
  const conflicting = event(3, { raw_value: 9 });
  expect(() => service.ingest(batch([event(2), conflicting]))).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_CONFLICT' }));
  expect(service.open().prepare('SELECT COUNT(*) AS n FROM sensor_events WHERE sequence=2').get().n).toBe(0);
});

test('validates all batch boundaries and canonical hash claims', () => {
  const bad = value => expect(() => validateBatch(value, hashSensorPayload)).toThrow();
  bad(null); bad(batch([])); bad(batch(Array.from({ length: 257 }, (_, i) => event(i + 1))));
  bad({ ...batch([event(1)]), node_id: '' }); bad({ ...batch([event(1)]), fence: 0 });
  bad(batch([null])); bad(batch([event(1, { event_type: 'bad' })])); bad(batch([event(1, { producer_id: 'x' })]));
  bad(batch([event(2), event(1)])); bad(batch([event(1, { event_type: 'gap_marker', gap_range_end: 0, gap_reason: 'x' })]));
  bad(batch([event(1, { event_type: 'gap_marker', gap_range_end: 2, gap_reason: '' })]));
  bad(batch([{ ...event(1), payload_hash: '0'.repeat(64) }]));
  bad(batch([{ ...event(1), unknown: true }]));
  bad(batch([{ ...event(1), payload_hash: 'bad' }]));
  for (const key of ['config_revision_id', 'calibration_revision_id', 'original_timestamp']) bad(batch([event(1, { [key]: '' })]));
  bad(batch([event(1, { observed_at_utc: 'not-an-instant' })]));
  bad(batch([event(1, { source_timezone: 'Not/AZone' })]));
  bad(batch([{ ...event(1), raw_value: Infinity }]));
  bad(batch([{ ...event(1, { event_type: 'heater_marker' }), heater_state: '' }]));
  bad(batch([event(2, { event_type: 'gap_marker', gap_range_end: 1, gap_reason: 'outbox_quota' })]));
  expect(contiguousSequence([{ sequence: 2, event_type: 'reading', range_end: 2 }])).toBe(0);
  expect(contiguousSequence([{ sequence: 1, event_type: 'reading', range_end: 1 }, { sequence: 3, event_type: 'reading', range_end: 3 }])).toBe(1);
});

test('coordinates maintenance, stale recovery and retryable ingest rejection', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  expect(service.beginMaintenance({ operationId: 'op1', owner: 'worker', type: 'restore', scope: 'all' })).toMatchObject({ phase: 'draining' });
  expect(service.health()).toMatchObject({ maintenance: { operationId: 'op1', phase: 'draining', scope: 'all' } });
  expect(() => service.beginMaintenance({ operationId: 'op2', owner: 'x', type: 'import', scope: 'all' })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_BUSY', retryable: true }));
  expect(() => service.ingest(batch([event(1)]))).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }));
  expect(service.holdMaintenance('op1')).toMatchObject({ phase: 'held' }); service.heartbeat('op1');
  expect(() => service.releaseMaintenance('bad')).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_OWNERSHIP' }));
  expect(() => service.recoverStale({ operationId: 'op2', owner: 'recovery' })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_NOT_STALE' }));
  clock += 51; expect(service.recoverStale({ operationId: 'op2', owner: 'recovery' })).toMatchObject({ recoveredFrom: 'op1', phase: 'blocked' });
  expect(() => service.heartbeat('bad')).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_OWNERSHIP' }));
  expect(() => service.holdMaintenance('bad')).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_OWNERSHIP' }));
  service.releaseMaintenance('op2');
});

test('stale coordinator recovery fails closed when ownership changes during compare-and-swap', () => {
  service.beginMaintenance({ operationId: 'op1', owner: 'worker', type: 'restore', scope: 'all' }); clock += 51;
  service.open().exec("CREATE TRIGGER coordinator_recovery_race BEFORE UPDATE ON sensor_writer_coordinator WHEN NEW.operation_id='op-race' BEGIN SELECT RAISE(IGNORE); END;");
  expect(() => service.recoverStale({ operationId: 'op-race', owner: 'recovery' })).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_RECOVERY_RACE', retryable: true }));
});

test('reads bounded pages, fails closed for terrariums, and reports health', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions(); acknowledgeRequiredRevisions(); service.ingest(batch([event(1), event(2)]));
  seedHistoryReadiness();
  expect(() => service.listEvents({})).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_REQUIRED' }));
  const scoped=createSensorAuthorityService({config,openStore:()=>service.open(),hashPayload:hashSensorPayload,validateTerrarium:id=>id==='terra'});expect(()=>scoped.listEvents({ terrariumId: 'unknown', from: '2025-01-01T00:00:00.000Z', to: '2025-01-02T00:00:00.000Z' })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
  expect(() => service.listEvents({ terrariumId: 'terra', from: 'bad', to: '2025-01-02T00:00:00.000Z' })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
  expect(() => service.listEvents({ terrariumId: 'terra', from: '2024-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
  expect(() => service.listEvents({ terrariumId: 'terra', from: '2025-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 1001 })).toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
  const firstPage = service.listEvents({ terrariumId: 'terra', from: '2025-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 1 });
  expect(firstPage).toMatchObject({ rows: [expect.any(Object)], nextCursor: { observedAtUtc: '2026-01-01T00:00:00.000Z', rowid: expect.any(Number) } });
  expect(firstPage.rows[0]).not.toHaveProperty('event_rowid');
  const secondPage = service.listEvents({ terrariumId: 'terra', from: '2025-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z', limit: 1, cursor: firstPage.nextCursor });
  expect(secondPage.rows).toHaveLength(1); expect(secondPage.rows[0].rowid).not.toBe(firstPage.rows[0].rowid); expect(secondPage.nextCursor).toBeNull();
  expect(service.health()).toMatchObject({ enabled: true, events: 2, gaps: 0, maintenance: null });
  const emptyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-empty-')); const emptyNotes = path.join(emptyRoot, 'notes'); fs.mkdirSync(emptyNotes);
  const emptyConfig = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: emptyNotes, fs });
  const empty = createSensorAuthorityService({ config: emptyConfig, openStore: () => openSensorAuthorityStore({ config: emptyConfig, fs, Database, notesDir: emptyNotes }), hashPayload: hashSensorPayload });
  empty.registerCredentialMetadata({ credentialId: 'empty-credential', nodeId: 'empty-node' });
  expect(empty.health()).toMatchObject({ enabled: true, events: 0, gaps: 0, latestReceivedAt: null, lagMs: null });
  fs.rmSync(emptyRoot, { recursive: true, force: true });
});

test('history queries accept canonical millisecond UTC and return valid unknown scopes without producers', () => {
  seedHistoryReadiness();
  const scoped = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, validateTerrarium: () => true });
  expect(scoped.listEvents({ terrariumId: 'valid-but-unassigned', from: '2026-01-01T00:00:00.001Z', to: '2026-01-01T00:00:01.001Z' })).toEqual({ rows: [], nextCursor: null });
  expect(scoped.listEvents({ terrariumId: 'valid-but-unassigned', from: '2026-01-01T00:00:00Z', to: '2026-01-01T00:00:01Z' })).toEqual({ rows: [], nextCursor: null });
});

test('history query canonicalizes a valid second-precision UTC bound', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions(); acknowledgeRequiredRevisions(); service.ingest(batch([event(1)])); seedHistoryReadiness();
  expect(service.listEvents({ terrariumId: 'terra', from: '2026-01-01T00:00:00Z', to: '2026-01-01T00:00:01Z' }).rows).toHaveLength(1);
});

test('listEvents successfully normalizes exact canonical UTC bounds without milliseconds', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions();
  acknowledgeRequiredRevisions();
  service.ingest(batch([event(1)]));
  seedHistoryReadiness();
  const result = service.listEvents({
    terrariumId: 'terra',
    from: '2026-01-01T00:00:00Z',
    to: '2026-01-02T00:00:00Z',
    limit: 10
  });
  expect(result).toEqual({ rows: [expect.objectContaining({ observed_at_utc: '2026-01-01T00:00:00.000Z' })], nextCursor: null });
  expect(() => service.listEvents({ terrariumId: 'terra', from: '2026-02-31T00:00:00Z', to: '2026-03-02T00:00:00Z' }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
});

test('history reads reject maintenance, malformed cursors, and invalid UTC bounds', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  saveRequiredRevisions(); acknowledgeRequiredRevisions(); service.ingest(batch([event(1)])); seedHistoryReadiness();
  service.beginMaintenance({ operationId: 'read-lock', owner: 'worker', type: 'restore', scope: 'all' });
  expect(() => service.listEvents({ terrariumId: 'terra', from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_NOT_READY', retryable: true }));
  service.releaseMaintenance('read-lock');
  for (const cursor of [[], { rowid: 1, observedAtUtc: '2026-01-01T00:00:00Z' }, { observedAtUtc: 'bad', rowid: 1 }, { observedAtUtc: '2026-01-01T00:00:00Z', rowid: -1 }]) {
    expect(() => service.listEvents({ terrariumId: 'terra', from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z', cursor }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_PAGE_INVALID' }));
  }
  expect(() => service.listEvents({ terrariumId: 'terra', from: '2024-01-01T00:00:00.001Z', to: '2026-01-02T00:00:00.001Z' }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_QUERY_RANGE_INVALID' }));
});

test.each([
  ['wrong phase', { phaseOrder: [['premap-retired', null, 'prefence_rehearsal'], ['epoch-transitioned', 'premap-retired', 'prefence_rehearsal'], ['pre-apply', 'epoch-transitioned', 'postfence_final'], ['import-complete', 'pre-apply', 'postfence_final']] }],
  ['bad verification root', { corruptVerificationRoot: true }],
  ['identity mismatch', { verifiedSnapshot: 'f'.repeat(64) }],
  ['watermark mismatch', { watermarkMismatch: true }]
])('history readiness rejects %s', (_label, options) => {
  seedHistoryReadiness(service, options);
  expect(() => service.listEvents({ terrariumId: 'terra', from: '2026-01-01T00:00:00Z', to: '2026-01-02T00:00:00Z' }))
    .toThrow(expect.objectContaining({ code: 'SENSOR_HISTORY_NOT_READY', statusCode: 503 }));
});

test('historyPresence reports canonical history, ignores excluded physical events, and returns no counts', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions(); acknowledgeRequiredRevisions();
  service.ingest(batch([event(1, { observed_at_utc: '2024-01-01T00:00:00.000Z' }), event(2, { observed_at_utc: '2025-02-01T00:00:00.000Z' })]));
  seedHistoryReadiness();
  const db = service.open();
  db.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?,?,?,?,?,?,?,?,?)').run('p1', 'g1', 1, event(1, { observed_at_utc: '2024-01-01T00:00:00.000Z' }).payload_hash, 'reading', 'history-operation', 'premap-retired', '5'.repeat(64), 1);
  const result = service.historyPresence({ probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }] });
  expect(result.probes[0]).toMatchObject({ has_history: true, last: '2025-02-01T00:00:00.000Z' });
  expect(result.probes[0]).not.toHaveProperty('count');
});

test('historyPresence accepts reserved ambient and rejects unknown or malformed scopes', () => {
  const scoped = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, validateTerrarium: id => id === 'terra' || id === 'ambient', referenceZoneId: 'ambient' });
  seedHistoryReadiness(service);
  expect(scoped.historyPresence({ probes: [{ channel: 0, terrarium: 'ambient', label: 'Room' }] }).probes[0]).toMatchObject({ has_history: false, last: null });
  for (const probes of [
    [{ channel: 0, terrarium: 'unknown', label: 'temp' }],
    [{ channel: 0, terrarium: 'terra', label: '' }],
    [{ channel: '0', terrarium: 'terra', label: 'temp' }],
    [{ channel: 0, terrarium: 'terra', label: 'temp' }, { channel: 1, terrarium: 'terra', label: 'temp' }],
    [{ channel: 0, terrarium: 'terra', label: 'temp' }, { channel: 0, terrarium: 'terra', label: 'other' }],
    Array.from({ length: 9 }, (_, channel) => ({ channel, terrarium: 'terra', label: `p${channel}` }))
  ]) expect(() => scoped.historyPresence({ probes })).toThrow(expect.objectContaining({ code: expect.stringMatching(/SENSOR_(TERRARIUM_UNKNOWN|HISTORY_PRESENCE_INPUT_INVALID)/) }));
});

test('historyPresence rejects non-string probe scopes while retaining the reserved reference scope', () => {
  const scoped = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, validateTerrarium: id => id === 'terra', referenceZoneId: 'ambient' });
  seedHistoryReadiness(service);
  expect(scoped.historyPresence({ probes: [{ channel: 0, terrarium: ' ambient ', label: ' Room ' }] }).probes[0]).toMatchObject({ terrarium: 'ambient', label: 'Room', has_history: false });
  for (const probe of [{ channel: 0, terrarium: 7, label: 'temp' }, { channel: 0, terrarium: 'terra', label: 7 }, { channel: 0, terrarium: null, label: 'temp' }]) expect(() => scoped.historyPresence({ probes: [probe] })).toThrow(expect.objectContaining({ code: expect.stringMatching(/SENSOR_(TERRARIUM_UNKNOWN|HISTORY_PRESENCE_INPUT_INVALID)/) }));
});

test('historyPresence fails closed when history readiness is unavailable', () => {
  expect(() => service.historyPresence({ probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }] })).toThrow(expect.objectContaining({ code: expect.stringMatching(/HISTORY_NOT_READY|HISTORY/) }));
});

test('maintenance waits for admitted writes to drain before it may hold the scope', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 });
  const release = service.admitIngest();
  expect(service.admittedWrites()).toBe(1);
  service.beginMaintenance({ operationId: 'op1', owner: 'worker', type: 'restore', scope: 'all' });
  // Admission is closed, but the request admitted beforehand is still outstanding.
  expect(() => service.admitIngest()).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }));
  expect(() => service.holdMaintenance('op1')).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_DRAINING', retryable: true }));
  release();
  expect(service.admittedWrites()).toBe(0);
  expect(service.holdMaintenance('op1')).toMatchObject({ phase: 'held' });
  service.releaseMaintenance('op1');
});

test('an opaque live lease admits pre-drain node completion but cannot be forged or reused', () => {
  service.registerProducer({ producerId: 'p1', nodeId: 'n1', terrariumId: 'terra', label: 'temp', generationId: 'g1', fence: 1 }); saveRequiredRevisions(); acknowledgeRequiredRevisions();
  const release = service.admitIngest(); const lease = release.lease;
  expect(service.verifyLease(lease)).toBe(true);
  service.beginMaintenance({ operationId: 'lease-op', owner: 'worker', type: 'restore', scope: 'all' });
  expect(service.ingest(batch([event(1)]), lease)).toMatchObject({ committedThroughSequence: 1 });
  expect(() => service.ingest(batch([event(2)]), {})).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE' }));
  expect(() => service.verifyLease({})).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_LEASE_INVALID' }));
  release();
  expect(() => service.verifyLease(lease)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_LEASE_INVALID' }));
  expect(service.holdMaintenance('lease-op')).toMatchObject({ phase: 'held' });
  expect(() => service.ingest(batch([event(2)]), lease)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE' }));
  service.releaseMaintenance('lease-op');
});

test('releasing an admission twice cannot drive the drain count negative', () => {
  const release = service.admitIngest();
  release(); release();
  expect(service.admittedWrites()).toBe(0);
  const second = service.admitIngest();
  expect(service.admittedWrites()).toBe(1);
  service.beginMaintenance({ operationId: 'op2', owner: 'worker', type: 'import', scope: 'all' });
  expect(() => service.holdMaintenance('op2')).toThrow(expect.objectContaining({ code: 'SENSOR_COORDINATOR_DRAINING' }));
  second();
  expect(service.holdMaintenance('op2')).toMatchObject({ phase: 'held' });
  service.releaseMaintenance('op2');
});

test('admission requires the feature to be enabled', () => {
  const off = createSensorAuthorityService({ config: { enabled: false }, openStore: jest.fn(), hashPayload: hashSensorPayload });
  expect(() => off.admitIngest()).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_DISABLED' }));
  expect(off.admittedWrites()).toBe(0);
});

test('deferred validation and nonce claims recheck the maintenance lifecycle at transaction time', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
  const release = service.admitIngest(); const lease = release.lease;
  service.beginMaintenance({ operationId: 'deferred-op', owner: 'worker', type: 'restore', scope: 'all' });
  const validBatch = batch([event(1)]);
  expect(() => service.validateDeferredBatch({ batch: validBatch, credentialId: 'active', nodeId: 'n1', signed: signedFor(validBatch) })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE' }));
  expect(service.claimAuthenticatedNonce({ credentialId: 'active', nodeId: 'n1', nonce: 'a'.repeat(64), expiresAtMs: clock + 30000, lease })).toMatchObject({ nonce: 'a'.repeat(64) });
  release(); service.holdMaintenance('deferred-op');
  expect(() => service.claimNonce({ credentialId: 'active', nodeId: 'n1', nonce: 'b'.repeat(64), expiresAtMs: clock + 30000, route: 'batch', lease })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_MAINTENANCE' }));
  service.releaseMaintenance('deferred-op');
});

test('credential registration preserves unexpected database constraint failures', () => {
  service.open().exec("CREATE TRIGGER reject_credential BEFORE INSERT ON sensor_node_credentials BEGIN SELECT RAISE(ABORT,'rejected'); END;");
  expect(() => service.registerCredentialMetadata({ credentialId: 'cred', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_TRIGGER' }));
});

test('defensive service input branches reject malformed proof, authorization, nonce and deferred ids', () => {
  expect(() => service.proof({ signed: null, body: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  expect(() => service.proof({ signed: { generation_id: 'proof', fence: '0', node_id: 'n1', batch_id: 'proof' }, body: { mode: 'prepare' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  for (const input of [
    { credentialId: undefined, nodeId: 'n1', route: 'batch' },
    { credentialId: 'bad.id', nodeId: 'n1', route: 'batch' },
    { credentialId: 'active', nodeId: undefined, route: 'batch' },
    { credentialId: 'active', nodeId: 'bad.id', route: 'batch' },
    { credentialId: 'active', nodeId: 'n1', route: 'batch', terrariumId: '' },
    { credentialId: 'active', nodeId: 'n1', route: 'batch', terrariumId: 'x'.repeat(65) }
  ]) expect(() => service.authorizeCredential(input)).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_INVALID' }));
  const expiry = clock + 30000;
  for (const input of [
    { credentialId: undefined, nodeId: 'n1', nonce: 'a'.repeat(64), expiresAtMs: expiry },
    { credentialId: 'bad.id', nodeId: 'n1', nonce: 'a'.repeat(64), expiresAtMs: expiry },
    { credentialId: 'active', nodeId: undefined, nonce: 'a'.repeat(64), expiresAtMs: expiry },
    { credentialId: 'active', nodeId: 'bad.id', nonce: 'a'.repeat(64), expiresAtMs: expiry },
    { credentialId: 'active', nodeId: 'n1', nonce: undefined, expiresAtMs: expiry },
    { credentialId: 'active', nodeId: 'n1', nonce: 'a'.repeat(64), expiresAtMs: 1.5 }
  ]) expect(() => service.claimAuthenticatedNonce(input)).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_INVALID' }));
  const badBatch = { ...batch([event(1)]), batch_id: 'bad.id' };
  expect(() => service.validateDeferredBatch({ batch: badBatch, credentialId: 'active', nodeId: 'n1', signed: signedFor(badBatch) })).toThrow(expect.objectContaining({ code: 'SENSOR_BATCH_UNAUTHORIZED' }));
  expect(() => service.resolveProofSigningCredential({ proofId: 'proof', nodeId: 'bad.id' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_INVALID' }));
  expect(() => service.resolveProofSigningCredential({ proofId: undefined, nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_INVALID' }));
  expect(() => service.resolveProofSigningCredential({ proofId: 'proof', nodeId: undefined })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_SIGNER_INVALID' }));
});

test('proof verification rejects malformed challenge and mismatched proof semantics', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'proof-defence' };
  const prepared = service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  const proving = { ...signed, credential_id: 'pending' };
  expect(() => service.proof({ signed: proving, body: { mode: 'prove', proof_id: signed.batch_id, challenge: 'bad' } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  expect(() => service.proof({ signed: proving, body: { mode: 'prove', proof_id: 'other-proof', challenge: prepared.challenge } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
  service.open().prepare('UPDATE sensor_credential_proofs SET pending_credential_id=? WHERE proof_id=?').run('active', signed.batch_id);
  expect(() => service.proof({ signed: proving, body: { mode: 'prove', proof_id: signed.batch_id, challenge: prepared.challenge } })).toThrow(expect.objectContaining({ code: 'SENSOR_PROOF_INVALID' }));
});

test('nonce claims cover explicit timestamps and unique-index replay classification', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'other', nodeId: 'n2', state: 'active' });
  service.open().exec('CREATE UNIQUE INDEX test_nonce_global_unique ON sensor_credential_nonces(nonce)');
  const nonce = '9'.repeat(64); const expiresAtMs = clock + 30000;
  service.claimNonce({ credentialId: 'active', nodeId: 'n1', nonce, expiresAtMs, timestampSeconds: 1, route: 'batch' });
  expect(() => service.claimNonce({ credentialId: 'other', nodeId: 'n2', nonce, expiresAtMs, timestampSeconds: 1, route: 'batch' })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTH_NONCE_REPLAY' }));
});

test('nonce insert propagates an unrelated database failure unchanged', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.open().exec("CREATE TRIGGER reject_nonce BEFORE INSERT ON sensor_credential_nonces BEGIN SELECT RAISE(ABORT,'nonce storage unavailable'); END;");
  const expiry = clock + 30000;
  expect(() => service.claimNonce({ credentialId: 'active', nodeId: 'n1', nonce: '8'.repeat(64), expiresAtMs: expiry, route: 'batch' })).toThrow(expect.objectContaining({ code: 'SQLITE_CONSTRAINT_TRIGGER', message: expect.stringContaining('nonce storage unavailable') }));
});

test('activation rejects a proven pending credential when its active predecessor is unavailable', () => {
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active' });
  service.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  const signed = { generation_id: 'proof', fence: '0', credential_id: 'active', node_id: 'n1', batch_id: 'activation-proof' };
  const prepared = service.proof({ signed, body: { mode: 'prepare', pending_credential_id: 'pending' } });
  service.proof({ signed: { ...signed, credential_id: 'pending' }, body: { mode: 'prove', proof_id: signed.batch_id, challenge: prepared.challenge } });
  service.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id='active'").run(clock);
  expect(() => service.activatePendingCredential({ pendingCredentialId: 'pending', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED' }));
});

test('aborting a pending credential deletes its secret and accepts an already absent secret', () => {
  const authDir = path.join(root, 'auth'); fs.mkdirSync(authDir);
  const deleting = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, now: () => clock, deleteCredentialSecret: ({ credentialId }) => deleteNodeCredentialSecret({ authDir, credentialId, fs }) });
  deleting.registerCredentialMetadata({ credentialId: 'pending-secret', nodeId: 'n1' });
  const written = writeNodeCredentialSecret({ authDir, credentialId: 'pending-secret', secret: Buffer.alloc(32, 5), fs });
  expect(deleting.abortPendingCredential({ credentialId: 'pending-secret', nodeId: 'n1' })).toMatchObject({ aborted: true });
  expect(fs.existsSync(written.path)).toBe(false);
  deleting.registerCredentialMetadata({ credentialId: 'pending-absent', nodeId: 'n1' });
  expect(deleting.abortPendingCredential({ credentialId: 'pending-absent', nodeId: 'n1' })).toMatchObject({ aborted: true });
});

test('abort reports incomplete cleanup after committed metadata deletion', () => {
  const cleanupError = new Error('disk denied');
  const incomplete = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, deleteCredentialSecret: () => { throw cleanupError; } });
  incomplete.registerCredentialMetadata({ credentialId: 'pending', nodeId: 'n1' });
  expect(() => incomplete.abortPendingCredential({ credentialId: 'pending', nodeId: 'n1' })).toThrow(expect.objectContaining({ code: 'SENSOR_CREDENTIAL_ABORT_INCOMPLETE', cause: cleanupError }));
  expect(service.open().prepare('SELECT 1 FROM sensor_node_credentials WHERE credential_id=?').get('pending')).toBeUndefined();
});
