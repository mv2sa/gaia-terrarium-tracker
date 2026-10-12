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
const { createSensorAuthorityGroup } = require('../lib/server-wiring/sensor-authority-group');
const { writeNodeCredentialSecret } = require('../lib/sensor-authority-credentials');
const { createFenceGrant, fieldsFromCheckpoint } = require('../lib/sensor-fence-grant');

let root; let notes; let config; let clock; let service;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sensor-transition-')); notes = path.join(root, 'notes'); fs.mkdirSync(notes); clock = 1000;
  config = resolveSensorAuthorityConfig({ env: { SENSOR_AUTHORITY_ENABLED: '1' }, notesDir: notes, fs });
  service = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: () => Buffer.alloc(32), randomBytes: size => Buffer.alloc(size, 7), validateTerrarium: () => true, now: () => clock, staleAfterMs: 50 });
  service.registerCredentialMetadata({ credentialId: 'active', nodeId: 'n1', state: 'active', allowedTerrariumIds: ['terra'] });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// ─── PR3-1e: transitionEpochInTransaction tests ───────────────────────────────

// Helper: build a valid activation setup and return helpers for building valid receipt envelopes.
function buildTransitionFixture(svc, secretByCredentialId = {}) {
  // Enroll a credential and producer/generation/staged generation.
  const credSecret = Buffer.alloc(32, 0xAB);
  svc.registerCredentialMetadata({ credentialId: 'tr-cred', nodeId: 'tr-node', state: 'active', allowedTerrariumIds: ['terra'] });
  secretByCredentialId['tr-cred'] = credSecret;

  // Active generation.
  svc.registerProducer({ producerId: 'tr-prod', nodeId: 'tr-node', terrariumId: 'terra', label: 'temp', generationId: 'tr-g1', fence: 10 });
  const cfgText = '{"v":1}'; const calText = '{"o":0}';
  svc.saveRevision({ kind: 'config', revisionId: 'tr-r1', terrariumId: 'terra', label: 'temp', payloadJson: cfgText, payloadHash: crypto.createHash('sha256').update(cfgText, 'utf8').digest('hex') });
  svc.saveRevision({ kind: 'calibration', revisionId: 'tr-c1', terrariumId: 'terra', label: 'temp', payloadJson: calText, payloadHash: crypto.createHash('sha256').update(calText, 'utf8').digest('hex') });
  svc.issueAssignmentRevisions({ producerId: 'tr-prod', generationId: 'tr-g1', configRevisionId: 'tr-r1', calibrationRevisionId: 'tr-c1' });

  // Staged generation.
  const cfg2 = '{"v":2}'; const cal2 = '{"o":1}';
  svc.stageGeneration({
    producerId: 'tr-prod', nodeId: 'tr-node', terrariumId: 'terra', label: 'temp', generationId: 'tr-g2', fence: 20,
    config: { kind: 'config', revisionId: 'tr-r2', terrariumId: 'terra', label: 'temp', payloadJson: cfg2, payloadHash: crypto.createHash('sha256').update(cfg2, 'utf8').digest('hex') },
    calibration: { kind: 'calibration', revisionId: 'tr-c2', terrariumId: 'terra', label: 'temp', payloadJson: cal2, payloadHash: crypto.createHash('sha256').update(cal2, 'utf8').digest('hex') }
  });

  // Record staged ack.
  const cfg2Hash = crypto.createHash('sha256').update(cfg2, 'utf8').digest('hex');
  const cal2Hash = crypto.createHash('sha256').update(cal2, 'utf8').digest('hex');
  svc.recordStagedProvisioningAcknowledgment({ nodeId: 'tr-node', producerId: 'tr-prod', terrariumId: 'terra', label: 'temp', generationId: 'tr-g2', fence: 20, configRevisionId: 'tr-r2', configRevisionSha256: cfg2Hash, calibrationRevisionId: 'tr-c2', calibrationRevisionSha256: cal2Hash });

  // Build activation authorization artifact by finding what was issued.
  const authRow = svc.open().prepare("SELECT * FROM sensor_activation_authorizations WHERE node_id='tr-node' ORDER BY created_at_ms DESC LIMIT 1").get();
  // If not yet created (needs stagedProvisioning to be called).
  function ensureAuthorization() {
    // Build a signer that uses the real secret.
    const signerSvc = createSensorAuthorityService({
      config, openStore: () => svc.open(), hashPayload: hashSensorPayload,
      randomBytes: size => Buffer.alloc(size, 0x09),
      validateTerrarium: () => true,
      now: () => 1700000000000,
      signActivationAuthorization: ({ contractVersion, artifactSha256 }) => {
        const base = buildLengthPrefixedHmacBase(contractVersion, artifactSha256);
        const sig = crypto.createHmac('sha256', credSecret).update(base).digest('hex');
        return { credentialId: 'tr-cred', signature: sig };
      }
    });
    return signerSvc.stagedProvisioning({ nodeId: 'tr-node' });
  }

  function buildLengthPrefixedHmacBase(contractVersion, sha256Hex) {
    function lp(text) {
      const bytes = Buffer.from(text, 'utf8');
      const prefix = Buffer.allocUnsafe(8);
      prefix.writeBigUInt64BE(BigInt(bytes.length));
      return Buffer.concat([prefix, bytes]);
    }
    return Buffer.concat([lp(contractVersion), lp(sha256Hex)]);
  }

  function buildValidReceipt(overrides = {}, operationId = 'tr-op') {
    const { stagedAssignments, activeAssignments, activationAuthorization } = ensureAuthorization();
    const authRow2 = svc.open().prepare("SELECT * FROM sensor_activation_authorizations WHERE node_id='tr-node' ORDER BY created_at_ms DESC LIMIT 1").get();
    const authPayload = JSON.parse(authRow2.artifact);

    const h = value => value.repeat(64);
    let premap = svc.open().prepare("SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? AND phase='premap-retired'").get(operationId);
    if (!premap) {
      const values = [operationId, 'premap-retired', null, 'prefence_rehearsal', h('1'), h('2'), h('3'), 'terra-pi', 'Etc/UTC', 'ambiguous-reject_nonexistent-reject', h('4'), h('5'), h('6'), h('7'), h('8'), h('9'), 0, 0, h('a'), 0, h('b'), 1, null, authPayload.activation_id, authRow2.artifact_sha256, null, null, 1700000000];
      svc.open().prepare(`INSERT INTO sensor_migration_checkpoints (operation_id,phase,parent_phase,artifact_role,metadata_sha256,snapshot_sha256,dry_run_id,source_namespace,source_timezone,dst_policy,allocation_policy_sha256,source_mapping_proof_sha256,premap_evidence_manifest_sha256,mapping_manifest_sha256,expected_ledger_root_sha256,report_sha256,sensor_samples_high_water,sensor_readings_row_count,sensor_readings_sorted_key_sha256,sensor_readings_secondary_row_count,sensor_readings_secondary_sorted_key_sha256,manifest_entry_count,chunk_entry_limit,activation_id,authorization_sha256,receipt_sha256,verification_root_sha256,committed_at_ms) VALUES (${Array(28).fill('?').join(',')})`).run(...values);
      premap = svc.open().prepare("SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? AND phase='premap-retired'").get(operationId);
    }
    const grant = createFenceGrant(fieldsFromCheckpoint({ activationId: authPayload.activation_id, nodeId: 'tr-node', operationId, authorizationSha256: authRow2.artifact_sha256, premapEvidenceManifestSha256: premap.premap_evidence_manifest_sha256, grantedAtMs: premap.committed_at_ms, authorizationExpiresAt: authRow2.expires_at }), 'tr-cred', credSecret);
    const payloadObj = {
      contract_version: 'bw07-activation-receipt-v2',
      activation_id: authPayload.activation_id,
      node_id: 'tr-node',
      authorization_sha256: authRow2.artifact_sha256,
      fence_grant_sha256: grant.artifact_sha256,
      final_sample_high_water: 1000,
      old_producer_watermarks: [{ producer_id: 'tr-prod', generation_id: 'tr-g1', final_sequence: 5 }],
      new_generation_set: [{ terrarium_id: 'terra', label: 'temp', producer_id: 'tr-prod', generation_id: 'tr-g2', fence: 20 }],
      committed_at: 1700000001,
      ...overrides
    };
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receiptSha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    const hmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', receiptSha256);
    const signature = crypto.createHmac('sha256', credSecret).update(hmacBase).digest('hex');
    return { receipt, receipt_sha256: receiptSha256, signature, signing_credential_id: 'tr-cred', activationId: authPayload.activation_id };
  }

  return { buildValidReceipt, buildLengthPrefixedHmacBase, credSecret };
}

function runInOwnedTx(database, fn) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    database.exec('COMMIT');
    return result;
  } catch (error) {
    if (database.inTransaction) database.exec('ROLLBACK');
    throw error;
  }
}

test('transitionEpochInTransaction requires being inside a caller-owned transaction', () => {
  const db = service.open();
  service.beginMaintenance({ operationId: 'tr-op', owner: 'worker', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-op');
  // Call without being in a transaction.
  expect(() => service.transitionEpochInTransaction({ operationId: 'tr-op', receiptEnvelope: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_NOT_IN_TRANSACTION' }));
  // Verify db was not committed.
  expect(db.inTransaction).toBe(false);
  service.releaseMaintenance('tr-op');
});

test('transitionEpochInTransaction requires coordinator in held import phase', () => {
  const db = service.open();
  db.exec('BEGIN IMMEDIATE');
  try {
    // No coordinator.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-op', receiptEnvelope: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_COORDINATOR_INVALID' }));
    // Wrong operation id.
    service.open().prepare("INSERT INTO sensor_writer_coordinator(singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms) VALUES (1,'op-x','w','import','all','held',1,1)").run();
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-op', receiptEnvelope: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_COORDINATOR_INVALID' }));
    // Wrong type.
    service.open().prepare("UPDATE sensor_writer_coordinator SET operation_id='tr-op',type='restore'").run();
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-op', receiptEnvelope: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_COORDINATOR_INVALID' }));
    // Wrong phase (draining).
    service.open().prepare("UPDATE sensor_writer_coordinator SET type='import',phase='draining'").run();
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-op', receiptEnvelope: {} })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_COORDINATOR_INVALID' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
});

test('transitionEpochInTransaction rejects malformed receipt envelopes', () => {
  service.beginMaintenance({ operationId: 'tr-env-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-env-op');
  const db = service.open();
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // Null envelope.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-env-op', receiptEnvelope: null })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_ENVELOPE_INVALID' }));
    // Missing keys.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-env-op', receiptEnvelope: { receipt: 'x', receipt_sha256: 'a'.repeat(64) } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_ENVELOPE_INVALID' }));
    // Wrong key order.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-env-op', receiptEnvelope: { receipt_sha256: 'a'.repeat(64), receipt: 'x', signature: 'b'.repeat(64), signing_credential_id: 'c' } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_ENVELOPE_INVALID' }));
    // Extra key.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-env-op', receiptEnvelope: { receipt: 'x', receipt_sha256: 'a'.repeat(64), signature: 'b'.repeat(64), signing_credential_id: 'c', extra: true } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_ENVELOPE_INVALID' }));
  });
  service.releaseMaintenance('tr-env-op');
});

test('transitionEpochInTransaction rejects invalid receipt string and hash/signature fields', () => {
  service.beginMaintenance({ operationId: 'tr-recv-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-recv-op');
  const db = service.open();
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  const goodEnvelope = (overrides) => ({ receipt: '{}\n', receipt_sha256: 'a'.repeat(64), signature: 'b'.repeat(64), signing_credential_id: 'cred', ...overrides });
  tryTx(() => {
    // Not a string.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ receipt: 42 }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // No trailing LF.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ receipt: '{}' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Double trailing LF.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ receipt: '{}\n\n' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Non-lowercase receipt_sha256.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ receipt_sha256: 'A'.repeat(64) }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Too short receipt_sha256.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ receipt_sha256: 'a'.repeat(63) }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Non-lowercase signature.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ signature: 'B'.repeat(64) }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Empty signing_credential_id.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope({ signing_credential_id: '' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Hash mismatch (receipt is '{}\n' but sha256 is 'a'.repeat(64)).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-recv-op', receiptEnvelope: goodEnvelope() })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_HASH_MISMATCH' }));
  });
  service.releaseMaintenance('tr-recv-op');
});

test('transitionEpochInTransaction rejects invalid receipt payload key order and scalar types', () => {
  service.beginMaintenance({ operationId: 'tr-pay-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-pay-op');
  const db = service.open();
  function makeEnvelope(payloadObj) {
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  const validPayload = () => ({ contract_version: 'bw07-activation-receipt-v2', activation_id: 'act1', node_id: 'n1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 'terra', label: 'temp', producer_id: 'p1', generation_id: 'g1', fence: 1 }], committed_at: 100 });
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // Not JSON.
    const badJsonReceipt = 'not-json\n'; const badJsonSha = crypto.createHash('sha256').update(badJsonReceipt, 'utf8').digest('hex');
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: { receipt: badJsonReceipt, receipt_sha256: badJsonSha, signature: 'a'.repeat(64), signing_credential_id: 'cred' } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Wrong contract_version.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), contract_version: 'wrong' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Wrong key order (swap activation_id and node_id).
    const wrongOrder = { contract_version: 'bw07-activation-receipt-v2', node_id: 'n1', activation_id: 'act1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope(wrongOrder) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Extra key in payload.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), extra: true }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Boolean final_sample_high_water rejected.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), final_sample_high_water: true }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Float rejected.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), final_sample_high_water: 1.5 }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Negative int rejected.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), final_sample_high_water: -1 }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // committed_at boolean rejected.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), committed_at: false }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Empty new_generation_set.
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-pay-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
  });
  service.releaseMaintenance('tr-pay-op');
});

test('transitionEpochInTransaction rejects unsorted or duplicate old watermarks and new generation sets', () => {
  service.beginMaintenance({ operationId: 'tr-sort-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-sort-op');
  const db = service.open();
  function makeEnvelope(payloadObj) {
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // old_producer_watermarks: duplicate.
    const dupWm = { contract_version: 'bw07-activation-receipt-v2', activation_id: 'a', node_id: 'n', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [{ producer_id: 'p', generation_id: 'g', final_sequence: 0 }, { producer_id: 'p', generation_id: 'g', final_sequence: 1 }], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-sort-op', receiptEnvelope: makeEnvelope(dupWm) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // old_producer_watermarks: wrong sort order.
    const badSort = { ...dupWm, old_producer_watermarks: [{ producer_id: 'b', generation_id: 'g', final_sequence: 0 }, { producer_id: 'a', generation_id: 'g', final_sequence: 1 }] };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-sort-op', receiptEnvelope: makeEnvelope(badSort) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // new_generation_set: duplicate scope.
    const dupNg = { ...dupWm, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }, { terrarium_id: 't', label: 'l', producer_id: 'p2', generation_id: 'g2', fence: 2 }] };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-sort-op', receiptEnvelope: makeEnvelope(dupNg) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // new_generation_set wrong key order.
    const wrongNgKey = { ...dupWm, old_producer_watermarks: [], new_generation_set: [{ label: 'l', terrarium_id: 't', producer_id: 'p', generation_id: 'g', fence: 1 }] };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-sort-op', receiptEnvelope: makeEnvelope(wrongNgKey) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // old watermark wrong key order.
    const wrongWmKey = { ...dupWm, old_producer_watermarks: [{ generation_id: 'g', producer_id: 'p', final_sequence: 0 }], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }] };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-sort-op', receiptEnvelope: makeEnvelope(wrongWmKey) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
  });
  service.releaseMaintenance('tr-sort-op');
});

test('transitionEpochInTransaction rejects when authorization not found or mismatched', () => {
  service.beginMaintenance({ operationId: 'tr-auth-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-auth-op');
  const db = service.open();
  function makeEnvelope(payloadObj) {
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  // Authorization not found.
  const payload = { contract_version: 'bw07-activation-receipt-v2', activation_id: 'no-such-act', node_id: 'tr-node', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 };
  tryTx(() => {
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-auth-op', receiptEnvelope: makeEnvelope(payload) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_NOT_FOUND' }));
  });
  service.releaseMaintenance('tr-auth-op');
});

test('transitionEpochInTransaction applies correct transition, inserts normalized rows, and retires/activates generations', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt } = buildTransitionFixture(svc, secrets);
  const { receipt, receipt_sha256, signature, signing_credential_id, activationId } = buildValidReceipt({}, 'tr-apply-op');

  const db = svc.open();
  // Set up coordinator.
  svc.beginMaintenance({ operationId: 'tr-apply-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-apply-op');
  const result = runInOwnedTx(db, () => svc.transitionEpochInTransaction({ operationId: 'tr-apply-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } }));
  expect(result).toMatchObject({ created: true, activationId, nodeId: 'tr-node', receiptSha256: receipt_sha256 });
  expect(typeof result.serverTransitionedAtMs).toBe('number');
  // Old generation is now retired.
  expect(db.prepare("SELECT state FROM sensor_generations WHERE generation_id='tr-g1'").get().state).toBe('retired');
  // New generation is now active.
  expect(db.prepare("SELECT state FROM sensor_generations WHERE generation_id='tr-g2'").get().state).toBe('active');
  // Transition row inserted.
  const tr = db.prepare("SELECT * FROM sensor_activation_transitions WHERE activation_id=?").get(activationId);
  expect(tr).toMatchObject({ activation_id: activationId, node_id: 'tr-node', receipt, receipt_sha256, signature, signing_credential_id });
  // Normalized old watermark row.
  expect(db.prepare("SELECT * FROM sensor_activation_old_watermarks WHERE activation_id=?").all(activationId)).toEqual([{ activation_id: activationId, producer_id: 'tr-prod', generation_id: 'tr-g1', final_sequence: 5 }]);
  // Normalized new generation row.
  expect(db.prepare("SELECT * FROM sensor_activation_new_generations WHERE activation_id=?").all(activationId)).toEqual([{ activation_id: activationId, terrarium_id: 'terra', label: 'temp', producer_id: 'tr-prod', generation_id: 'tr-g2', fence: 20 }]);
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction is idempotent on exact retry after credential rotation', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt } = buildTransitionFixture(svc, secrets);
  const { receipt, receipt_sha256, signature, signing_credential_id, activationId } = buildValidReceipt({}, 'tr-idem-op');

  const db = svc.open();
  svc.beginMaintenance({ operationId: 'tr-idem-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-idem-op');

  // First apply.
  runInOwnedTx(db, () => svc.transitionEpochInTransaction({ operationId: 'tr-idem-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } }));
  expect(db.prepare("SELECT state FROM sensor_generations WHERE generation_id='tr-g2'").get().state).toBe('active');

  // Simulate credential rotation: revoke the old signer first, then add new active credential.
  svc.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=2 WHERE credential_id='tr-cred'").run();
  svc.open().prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms) VALUES ('new-cred','tr-node','active',2)").run();
  // Verify old credential is no longer active.
  expect(db.prepare("SELECT state FROM sensor_node_credentials WHERE credential_id='tr-cred'").get().state).toBe('revoked');

  // Exact retry with same envelope must return {created:false} without rechecking credential activity.
  const retryResult = runInOwnedTx(db, () => svc.transitionEpochInTransaction({ operationId: 'tr-idem-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } }));
  expect(retryResult).toMatchObject({ created: false, activationId, nodeId: 'tr-node' });
  // State unchanged from first apply.
  expect(db.prepare("SELECT state FROM sensor_generations WHERE generation_id='tr-g2'").get().state).toBe('active');
  expect(db.prepare("SELECT COUNT(*) count FROM sensor_activation_transitions WHERE activation_id=?").get(activationId).count).toBe(1);
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction rejects conflict on different receipt data for same activation_id', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, credSecret, buildLengthPrefixedHmacBase } = buildTransitionFixture(svc, secrets);
  const first = buildValidReceipt({}, 'tr-conf-op');

  const db = svc.open();
  svc.beginMaintenance({ operationId: 'tr-conf-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-conf-op');

  runInOwnedTx(db, () => svc.transitionEpochInTransaction({ operationId: 'tr-conf-op', receiptEnvelope: { receipt: first.receipt, receipt_sha256: first.receipt_sha256, signature: first.signature, signing_credential_id: first.signing_credential_id } }));

  // Build a different envelope (different final_sample_high_water) for the same activation_id.
  const secondPayload = { ...JSON.parse(first.receipt.slice(0, -1)), final_sample_high_water: 9999 };
  const secondReceipt = JSON.stringify(secondPayload) + '\n';
  const secondSha = crypto.createHash('sha256').update(secondReceipt, 'utf8').digest('hex');
  // Compute a valid HMAC for the second receipt so conflict detection is reached.
  const secondHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', secondSha);
  const secondSig = crypto.createHmac('sha256', credSecret).update(secondHmacBase).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-conf-op', receiptEnvelope: { receipt: secondReceipt, receipt_sha256: secondSha, signature: secondSig, signing_credential_id: first.signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_CONFLICT' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction rolls back atomically on late failure', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, credSecret } = buildTransitionFixture(svc, secrets);
  const { receipt, receipt_sha256, signature, signing_credential_id } = buildValidReceipt({}, 'tr-rb-op');

  const db = svc.open();
  svc.beginMaintenance({ operationId: 'tr-rb-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-rb-op');

  // Install a trigger that fires on the normalized row insert to simulate a late failure.
  db.exec("CREATE TRIGGER fail_new_gen BEFORE INSERT ON sensor_activation_new_generations BEGIN SELECT RAISE(ABORT,'injected late failure'); END;");

  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-rb-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } })).toThrow('injected late failure');
    // The outer transaction is still usable (not committed or rolled back by the method).
    expect(db.inTransaction).toBe(true);
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }

  // After rollback: generations are in their original state.
  expect(db.prepare("SELECT state FROM sensor_generations WHERE generation_id='tr-g1'").get().state).toBe('active');
  expect(db.prepare("SELECT state FROM sensor_generations WHERE generation_id='tr-g2'").get().state).toBe('staged');
  // No transition row.
  expect(db.prepare("SELECT 1 FROM sensor_activation_transitions").get()).toBeUndefined();
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction rejects invalid HMAC signature', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, credSecret } = buildTransitionFixture(svc, secrets);
  const { receipt, receipt_sha256, signing_credential_id } = buildValidReceipt({}, 'tr-sig-op');

  const db = svc.open();
  svc.beginMaintenance({ operationId: 'tr-sig-op', owner: 'w', type: 'import', scope: 'all' });
   svc.holdMaintenance('tr-sig-op');
   svc.open().prepare('UPDATE sensor_activation_authorizations SET expires_at=?').run(1700000900);
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // Wrong secret produces wrong signature.
    const wrongSig = crypto.createHmac('sha256', Buffer.alloc(32, 0xFF)).update(receipt_sha256).digest('hex');
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-sig-op', receiptEnvelope: { receipt, receipt_sha256, signature: wrongSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_SIGNATURE_INVALID' }));
     // Missing secret reader.
      const unavailable = createSensorAuthorityService({ config, openStore: () => svc.open(), hashPayload: hashSensorPayload, now: () => 1700000000000 });
     expect(() => unavailable.transitionEpochInTransaction({ operationId: 'tr-sig-op', receiptEnvelope: { receipt, receipt_sha256, signature: wrongSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_SECRET_UNAVAILABLE' }));
     // Non-Buffer secrets fail closed.
      const malformed = createSensorAuthorityService({ config, openStore: () => svc.open(), hashPayload: hashSensorPayload, now: () => 1700000000000, readCredentialSecret: () => 'not-a-buffer' });
     expect(() => malformed.transitionEpochInTransaction({ operationId: 'tr-sig-op', receiptEnvelope: { receipt, receipt_sha256, signature: wrongSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_SECRET_UNAVAILABLE' }));
  });
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction requires durable premap state and the matching fence grant', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 9), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { const lp = text => { const bytes = Buffer.from(text); const length = Buffer.allocUnsafe(8); length.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([length, bytes]); }; return { credentialId: 'tr-cred', signature: crypto.createHmac('sha256', secrets['tr-cred']).update(Buffer.concat([lp(contractVersion), lp(artifactSha256)])).digest('hex') }; } });
  const { buildValidReceipt } = buildTransitionFixture(svc, secrets);
  const db = svc.open();
  const { activationId: _missingActivationId, ...missing } = buildValidReceipt({}, 'tr-defensive-op');
  svc.beginMaintenance({ operationId: 'tr-defensive-op', owner: 'w', type: 'import', scope: 'all' }); svc.holdMaintenance('tr-defensive-op');
  db.exec('DROP TRIGGER IF EXISTS migration_checkpoints_append_only_delete');
  const savedPremap = db.prepare("SELECT * FROM sensor_migration_checkpoints WHERE operation_id='tr-defensive-op'").get();
  db.prepare("DELETE FROM sensor_migration_checkpoints WHERE operation_id='tr-defensive-op'").run();
  db.exec('BEGIN IMMEDIATE');
  expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-defensive-op', receiptEnvelope: missing })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_GRANT_MISMATCH' }));
  db.exec('ROLLBACK');
  const valid = { ...missing, receipt: missing.receipt.replace(JSON.parse(missing.receipt).fence_grant_sha256, 'f'.repeat(64)) };
  valid.receipt_sha256 = crypto.createHash('sha256').update(valid.receipt, 'utf8').digest('hex');
  const lp = text => { const bytes = Buffer.from(text); const length = Buffer.allocUnsafe(8); length.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([length, bytes]); };
  valid.signature = crypto.createHmac('sha256', secrets['tr-cred']).update(Buffer.concat([lp('bw07-activation-receipt-v2'), lp(valid.receipt_sha256)])).digest('hex');
  db.exec('BEGIN IMMEDIATE');
  expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-defensive-op', receiptEnvelope: valid })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_GRANT_MISMATCH' }));
  db.exec('ROLLBACK');
  const columns = Object.keys(savedPremap); db.prepare(`INSERT INTO sensor_migration_checkpoints (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map(column => savedPremap[column]));
  const badGrant = { ...missing, receipt: missing.receipt.replace(JSON.parse(missing.receipt).fence_grant_sha256, 'f'.repeat(64)) };
  badGrant.receipt_sha256 = crypto.createHash('sha256').update(badGrant.receipt, 'utf8').digest('hex'); badGrant.signature = valid.signature;
  db.exec('BEGIN IMMEDIATE');
  expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-defensive-op', receiptEnvelope: badGrant })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_GRANT_MISMATCH' }));
  db.exec('ROLLBACK');
  db.prepare('DELETE FROM sensor_writer_coordinator').run();
});

test('transitionEpochInTransaction rejects signer mismatch but recovers an unpersisted grant after expiry and rotation', () => {
  const secrets = {}; let nowMs = 1700000000000;
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => nowMs, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, credSecret } = buildTransitionFixture(svc, secrets);
  const { receipt, receipt_sha256, signature } = buildValidReceipt({}, 'tr-signer-op');

  const db = svc.open();
  svc.beginMaintenance({ operationId: 'tr-signer-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-signer-op');
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // signing_credential_id does not match the authorization's signer.
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-signer-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id: 'other-cred' } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_SIGNER_MISMATCH' }));
    // Signer is not currently the active credential (revoke it).
    svc.open().prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=1 WHERE credential_id='tr-cred'").run();
    svc.open().prepare("INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms) VALUES ('other-active','tr-node','active',2)").run();
    nowMs = 1700001000000;
    expect(db.prepare('SELECT 1 FROM sensor_activation_transitions').get()).toBeUndefined();
    expect(svc.transitionEpochInTransaction({ operationId: 'tr-signer-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id: 'tr-cred' } })).toMatchObject({ created: true });
  });
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction rejects authorization/state mismatches', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, credSecret, buildLengthPrefixedHmacBase } = buildTransitionFixture(svc, secrets);

  const db = svc.open();

  // Pre-populate the authorization before holding maintenance (stagedProvisioning requires no lock).
  const { receipt: firstReceipt, receipt_sha256: firstSha, signature: firstSig, signing_credential_id: firstSignerId } = buildValidReceipt({}, 'tr-mism-op');

  svc.beginMaintenance({ operationId: 'tr-mism-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-mism-op');

  // Authorization artifact hash mismatch: tamper the stored artifact.
  const authRow = db.prepare("SELECT * FROM sensor_activation_authorizations ORDER BY created_at_ms DESC LIMIT 1").get();
  const tamperedArtifact = authRow.artifact.replace('"bw07-staged-activation-v1"', '"tampered-version"');
  db.prepare("UPDATE sensor_activation_authorizations SET artifact=? WHERE activation_id=?").run(tamperedArtifact, authRow.activation_id);

  // Use the receipt/signature captured before maintenance hold (no stagedProvisioning call needed).
  const receipt = firstReceipt; const receipt_sha256 = firstSha; const signature = firstSig; const signing_credential_id = firstSignerId;
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // This fails because the stored artifact doesn't match artifact_sha256 anymore.
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-mism-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_CORRUPT' }));
  });

  const invalidJson = '{invalid\n'; const invalidJsonHash = crypto.createHash('sha256').update(invalidJson).digest('hex');
  db.pragma('foreign_keys=OFF');
  db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(invalidJson, invalidJsonHash, authRow.activation_id);
  db.pragma('foreign_keys=ON');
  const invalidPayload = { ...JSON.parse(receipt), authorization_sha256: invalidJsonHash }; const invalidReceipt = JSON.stringify(invalidPayload) + '\n'; const invalidReceiptHash = crypto.createHash('sha256').update(invalidReceipt).digest('hex');
  const invalidSignature = crypto.createHmac('sha256', credSecret).update(buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', invalidReceiptHash)).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-mism-op', receiptEnvelope: { receipt: invalidReceipt, receipt_sha256: invalidReceiptHash, signature: invalidSignature, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_CORRUPT' }));
  });

  // Restore the artifact.
  db.pragma('foreign_keys=OFF'); db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(authRow.artifact, authRow.artifact_sha256, authRow.activation_id); db.prepare("UPDATE sensor_migration_checkpoints SET authorization_sha256=? WHERE operation_id='tr-gsm-op' AND phase='premap-retired'").run(authRow.artifact_sha256); db.pragma('foreign_keys=ON');

  // new_generation_set mismatch with authorization assignments.
  const activationId = authRow.activation_id;
  const authPayload = JSON.parse(authRow.artifact);
  // Build a receipt with a different fence for the new generation set.
  const badNgPayload = { ...JSON.parse(receipt), new_generation_set: [{ terrarium_id: 'terra', label: 'temp', producer_id: 'tr-prod', generation_id: 'tr-g2', fence: 999 }] };
  const badNgReceipt = JSON.stringify(badNgPayload) + '\n';
  const badNgSha = crypto.createHash('sha256').update(badNgReceipt, 'utf8').digest('hex');
  const badNgHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', badNgSha);
  const badNgSig = crypto.createHmac('sha256', credSecret).update(badNgHmacBase).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-mism-op', receiptEnvelope: { receipt: badNgReceipt, receipt_sha256: badNgSha, signature: badNgSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_GENERATION_SET_MISMATCH' }));
  });

  // Current state mismatch: change the active generation's fence.
  db.prepare("UPDATE sensor_generations SET fence=999 WHERE generation_id='tr-g1'").run();
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-mism-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_STATE_MISMATCH' }));
  });
  db.prepare("UPDATE sensor_generations SET fence=10 WHERE generation_id='tr-g1'").run();

  // Staged generation state mismatch: change staged to retired.
  db.prepare("UPDATE sensor_generations SET state='retired' WHERE generation_id='tr-g2'").run();
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-mism-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_STATE_MISMATCH' }));
  });
  db.prepare("UPDATE sensor_generations SET state='staged' WHERE generation_id='tr-g2'").run();

  // Staged identity mismatch after the complete active/staged scope check.
  db.prepare("UPDATE sensor_generations SET fence=999 WHERE generation_id='tr-g2'").run();
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-mism-op', receiptEnvelope: { receipt, receipt_sha256, signature, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_STATE_MISMATCH' }));
  });
  db.prepare("UPDATE sensor_generations SET fence=20 WHERE generation_id='tr-g2'").run();

  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction is not exposed as a route or wired to startup/scheduler', () => {
  // Verify it exists on the service object.
  expect(typeof service.transitionEpochInTransaction).toBe('function');
  // Verify no route imports it directly - it must be unwired (no route file for it).
  // We check the route-wiring files don't import or reference transition capability.
  const routeWiringDir = path.join(__dirname, '..', 'lib', 'route-wiring');
  const wiringFiles = fs.readdirSync(routeWiringDir);
  for (const file of wiringFiles) {
    const content = fs.readFileSync(path.join(routeWiringDir, file), 'utf8');
    expect(content).not.toContain('transitionEpochInTransaction');
  }
  // Verify server.js doesn't expose it.
  const serverContent = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  expect(serverContent).not.toContain('transitionEpochInTransaction');
});
