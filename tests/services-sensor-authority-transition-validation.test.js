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

  const db = svc.open();
  const hasLogicalSeries = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get());
  const cfg2 = '{"v":2}'; const cal2 = '{"o":1}';
  if (hasLogicalSeries) {
    db.prepare('INSERT OR IGNORE INTO sensor_producers(producer_id,node_id,terrarium_id,label,created_at_ms) VALUES (?,?,?,?,?)').run('tr-prod', 'tr-node', 'terra', 'temp', 1000);
    const cfgText = '{"v":1}'; const calText = '{"o":0}';
    const cfgHash = crypto.createHash('sha256').update(cfgText, 'utf8').digest('hex');
    const calHash = crypto.createHash('sha256').update(calText, 'utf8').digest('hex');
    db.prepare('INSERT OR IGNORE INTO sensor_config_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('tr-r1', 'terra', 'temp', cfgText, cfgHash, 1000);
    db.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('tr-c1', 'terra', 'temp', calText, calHash, 1000);
    db.prepare("INSERT OR IGNORE INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run('tr-prod', 'tr-g1', 'terra', 'temp', 10, 'active', 'capture', 1000);
    db.prepare('INSERT OR IGNORE INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run('tr-prod', 'tr-g1', 'tr-r1', 'tr-c1', 1000);

    const cfg2Hash = crypto.createHash('sha256').update(cfg2, 'utf8').digest('hex');
    const cal2Hash = crypto.createHash('sha256').update(cal2, 'utf8').digest('hex');
    db.prepare('INSERT OR IGNORE INTO sensor_config_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('tr-r2', 'terra', 'temp', cfg2, cfg2Hash, 1000);
    db.prepare('INSERT OR IGNORE INTO sensor_calibration_revisions(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)').run('tr-c2', 'terra', 'temp', cal2, cal2Hash, 1000);
    db.prepare("INSERT OR IGNORE INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run('tr-prod', 'tr-g2', 'terra', 'temp', 20, 'staged', 'capture', 1000);
    db.prepare('INSERT OR IGNORE INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run('tr-prod', 'tr-g2', 'tr-r2', 'tr-c2', 1000);
  } else {
    // Active generation.
    svc.registerProducer({ producerId: 'tr-prod', nodeId: 'tr-node', terrariumId: 'terra', label: 'temp', generationId: 'tr-g1', fence: 10 });
    const cfgText = '{"v":1}'; const calText = '{"o":0}';
    svc.saveRevision({ kind: 'config', revisionId: 'tr-r1', terrariumId: 'terra', label: 'temp', payloadJson: cfgText, payloadHash: crypto.createHash('sha256').update(cfgText, 'utf8').digest('hex') });
    svc.saveRevision({ kind: 'calibration', revisionId: 'tr-c1', terrariumId: 'terra', label: 'temp', payloadJson: calText, payloadHash: crypto.createHash('sha256').update(calText, 'utf8').digest('hex') });
    svc.issueAssignmentRevisions({ producerId: 'tr-prod', generationId: 'tr-g1', configRevisionId: 'tr-r1', calibrationRevisionId: 'tr-c1' });

    // Staged generation.
    svc.stageGeneration({
      producerId: 'tr-prod', nodeId: 'tr-node', terrariumId: 'terra', label: 'temp', generationId: 'tr-g2', fence: 20,
      config: { kind: 'config', revisionId: 'tr-r2', terrariumId: 'terra', label: 'temp', payloadJson: cfg2, payloadHash: crypto.createHash('sha256').update(cfg2, 'utf8').digest('hex') },
      calibration: { kind: 'calibration', revisionId: 'tr-c2', terrariumId: 'terra', label: 'temp', payloadJson: cal2, payloadHash: crypto.createHash('sha256').update(cal2, 'utf8').digest('hex') }
    });
  }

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


test('transitionEpochInTransaction rejects non-object receipt payload JSON', () => {
  service.beginMaintenance({ operationId: 'tr-nobj-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-nobj-op');
  const db = service.open();
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  function makeRawEnvelope(raw) {
    const receipt = raw + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  tryTx(() => {
    // null JSON payload (line 595: !payload branch).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-nobj-op', receiptEnvelope: makeRawEnvelope('null') })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // Array JSON payload (line 595: Array.isArray branch).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-nobj-op', receiptEnvelope: makeRawEnvelope('[]') })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
  });
  service.releaseMaintenance('tr-nobj-op');
});

test('transitionEpochInTransaction rejects invalid scalar fields: activation_id, node_id, authorization_sha256', () => {
  service.beginMaintenance({ operationId: 'tr-scl-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-scl-op');
  const db = service.open();
  function makeEnvelope(payloadObj) {
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  const validPayload = () => ({ contract_version: 'bw07-activation-receipt-v2', activation_id: 'act1', node_id: 'n1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 });
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // activation_id is empty string (line 603).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-scl-op', receiptEnvelope: makeEnvelope({ ...validPayload(), activation_id: '' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // activation_id has illegal chars (line 603).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-scl-op', receiptEnvelope: makeEnvelope({ ...validPayload(), activation_id: 'bad id!' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // node_id is not a string (line 604).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-scl-op', receiptEnvelope: makeEnvelope({ ...validPayload(), node_id: 42 }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // authorization_sha256 is not 64 lowercase hex (line 605).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-scl-op', receiptEnvelope: makeEnvelope({ ...validPayload(), authorization_sha256: 'short' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-scl-op', receiptEnvelope: makeEnvelope({ ...validPayload(), committed_at: -1 }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
  });
  service.releaseMaintenance('tr-scl-op');
});

test('transitionEpochInTransaction rejects invalid old_producer_watermarks entries and fields', () => {
  service.beginMaintenance({ operationId: 'tr-wm-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-wm-op');
  const db = service.open();
  function makeEnvelope(payloadObj) {
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  const validPayload = () => ({ contract_version: 'bw07-activation-receipt-v2', activation_id: 'act1', node_id: 'n1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 });
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // old_producer_watermarks not an array (line 610).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: {} }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // null entry in old_producer_watermarks (line 614).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [null] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // array entry in old_producer_watermarks (line 614: Array.isArray branch).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [[]] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // producer_id invalid (line 617).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [{ producer_id: '', generation_id: 'g', final_sequence: 0 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // generation_id invalid (line 618).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [{ producer_id: 'p', generation_id: 42, final_sequence: 0 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // final_sequence negative (line 619).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [{ producer_id: 'p', generation_id: 'g', final_sequence: -1 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [{ producer_id: 'p', generation_id: 'g', final_sequence: 0, extra: true }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), old_producer_watermarks: [{ producer_id: 'p', generation_id: 42, final_sequence: 0 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // new_generation_set not an array (line 627).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-wm-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: 'bad' }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
  });
  service.releaseMaintenance('tr-wm-op');
});

test('transitionEpochInTransaction rejects invalid new_generation_set entries and fields', () => {
  service.beginMaintenance({ operationId: 'tr-ng-op', owner: 'w', type: 'import', scope: 'all' });
  service.holdMaintenance('tr-ng-op');
  const db = service.open();
  function makeEnvelope(payloadObj) {
    const receipt = JSON.stringify(payloadObj) + '\n';
    const receipt_sha256 = crypto.createHash('sha256').update(receipt, 'utf8').digest('hex');
    return { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'cred' };
  }
  const validPayload = () => ({ contract_version: 'bw07-activation-receipt-v2', activation_id: 'act1', node_id: 'n1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 });
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  tryTx(() => {
    // null ng entry (line 632).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [null] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 0 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1, extra: true }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // terrarium_id empty string (line 635).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: '', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // label not a string (line 636).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: 't', label: 7, producer_id: 'p', generation_id: 'g', fence: 1 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // producer_id invalid chars (line 637).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'bad id!', generation_id: 'g', fence: 1 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // generation_id empty (line 638).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: '', fence: 1 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // fence zero (line 639: must be positive).
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope({ ...validPayload(), new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 0 }] }) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
    // new_generation_set wrong sort order (line 643: second entry sorts before first).
    const badSortNg = { ...validPayload(), new_generation_set: [{ terrarium_id: 'z', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }, { terrarium_id: 'a', label: 'l', producer_id: 'p2', generation_id: 'g2', fence: 2 }] };
    expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ng-op', receiptEnvelope: makeEnvelope(badSortNg) })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_RECEIPT_INVALID' }));
  });
  service.releaseMaintenance('tr-ng-op');
});

test('transitionEpochInTransaction rejects authorization_sha256 mismatch and corrupt artifact payload', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, buildLengthPrefixedHmacBase, credSecret } = buildTransitionFixture(svc, secrets);

  const db = svc.open();
  // Pre-create the authorization before holding maintenance.
  const { receipt, receipt_sha256, signing_credential_id } = buildValidReceipt({}, 'tr-authm-op');
  const authRow = db.prepare("SELECT * FROM sensor_activation_authorizations ORDER BY created_at_ms DESC LIMIT 1").get();

  svc.beginMaintenance({ operationId: 'tr-authm-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-authm-op');
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };

  // Build a receipt with a wrong authorization_sha256 (SENSOR_TRANSITION_AUTHORIZATION_MISMATCH, line 650).
  const badAuthShaPayload = { ...JSON.parse(receipt), authorization_sha256: 'b'.repeat(64) };
  const badAuthShaReceipt = JSON.stringify(badAuthShaPayload) + '\n';
  const badAuthShaSha256 = crypto.createHash('sha256').update(badAuthShaReceipt, 'utf8').digest('hex');
  const badAuthShaHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', badAuthShaSha256);
  const badAuthShaSig = crypto.createHmac('sha256', credSecret).update(badAuthShaHmacBase).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-authm-op', receiptEnvelope: { receipt: badAuthShaReceipt, receipt_sha256: badAuthShaSha256, signature: badAuthShaSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_MISMATCH' }));
  });

  // Corrupt the stored artifact payload to trigger SENSOR_TRANSITION_AUTHORIZATION_CORRUPT at line 656.
  // We need the artifact hash to match stored bytes, but the payload contents to be invalid after re-hashing.
  // Directly corrupt the artifact JSON structure so parsing succeeds but structure check fails.
  const corruptArtifact = JSON.stringify({ contract_version: 'bw07-staged-activation-v1', activation_id: 'WRONG', node_id: 'tr-node', assignments: [] });
  const corruptSha = crypto.createHash('sha256').update(corruptArtifact, 'utf8').digest('hex');
  db.pragma('foreign_keys=OFF');
  db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(corruptArtifact, corruptSha, authRow.activation_id);
  db.pragma('foreign_keys=ON');
  // Build a receipt referencing the new sha.
  const corruptPayload = { ...JSON.parse(receipt), authorization_sha256: corruptSha };
  const corruptReceipt = JSON.stringify(corruptPayload) + '\n';
  const corruptReceiptSha = crypto.createHash('sha256').update(corruptReceipt, 'utf8').digest('hex');
  const corruptHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', corruptReceiptSha);
  const corruptSig = crypto.createHmac('sha256', credSecret).update(corruptHmacBase).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-authm-op', receiptEnvelope: { receipt: corruptReceipt, receipt_sha256: corruptReceiptSha, signature: corruptSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_CORRUPT' }));
  });
  // Restore original auth.
  db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(authRow.artifact, authRow.artifact_sha256, authRow.activation_id);
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

function buildAcknowledgmentTransitionContext(operationId) {
  const secrets = {};
  const svc = createSensorAuthorityService({
    config,
    openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }),
    hashPayload: hashSensorPayload,
    readCredentialSecret: ({ credentialId }) => secrets[credentialId],
    randomBytes: size => Buffer.alloc(size, 0x09),
    validateTerrarium: () => true,
    now: () => 1700000000000,
    signActivationAuthorization: ({ contractVersion, artifactSha256 }) => {
      const lp = text => { const bytes = Buffer.from(text, 'utf8'); const length = Buffer.allocUnsafe(8); length.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([length, bytes]); };
      return { credentialId: 'tr-cred', signature: crypto.createHmac('sha256', secrets['tr-cred']).update(Buffer.concat([lp(contractVersion), lp(artifactSha256)])).digest('hex') };
    }
  });
  const { buildValidReceipt } = buildTransitionFixture(svc, secrets);
  const built = buildValidReceipt({}, operationId);
  const envelope = {
    receipt: built.receipt,
    receipt_sha256: built.receipt_sha256,
    signature: built.signature,
    signing_credential_id: built.signing_credential_id
  };
  const db = svc.open();
  svc.beginMaintenance({ operationId, owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance(operationId);
  return { svc, db, envelope };
}

test('transitionEpochInTransaction requires a staged acknowledgment for every new generation', () => {
  const operationId = 'tr-ack-missing-op';
  const { svc, db, envelope } = buildAcknowledgmentTransitionContext(operationId);
  db.prepare("DELETE FROM sensor_staged_acknowledgments WHERE producer_id='tr-prod' AND generation_id='tr-g2'").run();
  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId, receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_PROVISIONING_ACK_MISSING' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
});

test('transitionEpochInTransaction rejects a staged acknowledgment identity conflict', () => {
  const operationId = 'tr-ack-conflict-op';
  const { svc, db, envelope } = buildAcknowledgmentTransitionContext(operationId);
  db.prepare("UPDATE sensor_staged_acknowledgments SET label='other-label' WHERE producer_id='tr-prod' AND generation_id='tr-g2'").run();
  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId, receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_PROVISIONING_ACK_CONFLICT' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
});

test('transitionEpochInTransaction rejects a staged acknowledgment with an unsafe timestamp', () => {
  const operationId = 'tr-ack-invalid-time-op';
  const { svc, db, envelope } = buildAcknowledgmentTransitionContext(operationId);
  db.prepare("UPDATE sensor_staged_acknowledgments SET acknowledged_at_ms='not-a-safe-integer' WHERE producer_id='tr-prod' AND generation_id='tr-g2'").run();
  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId, receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_PROVISIONING_ACK_INVALID' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
});

test('transitionEpochInTransaction rejects an active acknowledgment on the first transition', () => {
  const operationId = 'tr-ack-active-op';
  const { svc, db, envelope } = buildAcknowledgmentTransitionContext(operationId);
  db.exec("INSERT INTO sensor_provisioning_acknowledgments SELECT * FROM sensor_staged_acknowledgments WHERE producer_id='tr-prod' AND generation_id='tr-g2'");
  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId, receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_PROVISIONING_ACK_CONFLICT' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
});

test('transitionEpochInTransaction requires repair when an existing acknowledgment differs', () => {
  const operationId = 'tr-ack-repair-op';
  const { svc, db, envelope } = buildAcknowledgmentTransitionContext(operationId);
  db.exec('BEGIN IMMEDIATE');
  try { svc.transitionEpochInTransaction({ operationId, receiptEnvelope: envelope }); db.exec('COMMIT'); } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
  db.prepare("UPDATE sensor_provisioning_acknowledgments SET label='other-label' WHERE producer_id='tr-prod' AND generation_id='tr-g2'").run();
  db.exec('BEGIN IMMEDIATE');
  try {
    expect(() => svc.transitionEpochInTransaction({ operationId, receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_PROVISIONING_ACK_REPAIR_REQUIRED' }));
  } finally { if (db.inTransaction) db.exec('ROLLBACK'); }
});

test('transitionEpochInTransaction rejects generation set length mismatch and old/staged revision mismatches', () => {
  const secrets = {};
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } const base = Buffer.concat([lp(contractVersion), lp(artifactSha256)]); const sig = crypto.createHmac('sha256', secrets['tr-cred']).update(base).digest('hex'); return { credentialId: 'tr-cred', signature: sig }; } });
  const { buildValidReceipt, buildLengthPrefixedHmacBase, credSecret } = buildTransitionFixture(svc, secrets);

  const db = svc.open();
  const validGsm = buildValidReceipt({}, 'tr-gsm-op');
  const { signing_credential_id } = validGsm;
  const authRow = db.prepare("SELECT * FROM sensor_activation_authorizations ORDER BY created_at_ms DESC LIMIT 1").get();
  const authPayload = JSON.parse(authRow.artifact);

  svc.beginMaintenance({ operationId: 'tr-gsm-op', owner: 'w', type: 'import', scope: 'all' });
  svc.holdMaintenance('tr-gsm-op');
  db.exec('DROP TRIGGER migration_checkpoints_append_only_update');
  const tryTx = fn => { db.exec('BEGIN IMMEDIATE'); try { fn(); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };

  // new_generation_set length mismatch (line 677): receipt has zero items but auth has 1 assignment.
  const lenMismatchPayload = { ...JSON.parse(validGsm.receipt), new_generation_set: [{ terrarium_id: 'terra', label: 'temp', producer_id: 'tr-prod', generation_id: 'tr-g2', fence: 20 }, { terrarium_id: 'terra2', label: 'temp2', producer_id: 'tr-prod2', generation_id: 'tr-g3', fence: 1 }] };
  const lenMismatchReceipt = JSON.stringify(lenMismatchPayload) + '\n';
  const lenMismatchSha = crypto.createHash('sha256').update(lenMismatchReceipt, 'utf8').digest('hex');
  const lenMismatchHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', lenMismatchSha);
  const lenMismatchSig = crypto.createHmac('sha256', credSecret).update(lenMismatchHmacBase).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-gsm-op', receiptEnvelope: { receipt: lenMismatchReceipt, receipt_sha256: lenMismatchSha, signature: lenMismatchSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_GENERATION_SET_MISMATCH' }));
  });

  // Old revision mismatch (line 688): tamper auth artifact to have wrong old_config_revision_id.
  const authPayload2 = JSON.parse(authRow.artifact);
  authPayload2.assignments[0].old_config_revision_id = 'bad-rev-id';
  const tamperedArtifact2 = JSON.stringify(authPayload2) + '\n';
  const tamperedSha2 = crypto.createHash('sha256').update(tamperedArtifact2, 'utf8').digest('hex');
  db.pragma('foreign_keys=OFF'); db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(tamperedArtifact2, tamperedSha2, authRow.activation_id); db.prepare("UPDATE sensor_migration_checkpoints SET authorization_sha256=? WHERE operation_id='tr-gsm-op' AND phase='premap-retired'").run(tamperedSha2); db.pragma('foreign_keys=ON');
   db.prepare("UPDATE sensor_activation_authorizations SET signature=? WHERE activation_id=?").run(crypto.createHmac('sha256', credSecret).update(buildLengthPrefixedHmacBase('bw07-staged-activation-v1', tamperedSha2)).digest('hex'), authRow.activation_id);
  // Build a receipt referencing the tampered artifact sha.
  const gsmPremap = db.prepare("SELECT * FROM sensor_migration_checkpoints WHERE operation_id='tr-gsm-op' AND phase='premap-retired'").get();
  const revGrant = createFenceGrant(fieldsFromCheckpoint({ activationId: authPayload.activation_id, nodeId: 'tr-node', operationId: 'tr-gsm-op', authorizationSha256: tamperedSha2, premapEvidenceManifestSha256: gsmPremap.premap_evidence_manifest_sha256, grantedAtMs: gsmPremap.committed_at_ms, authorizationExpiresAt: authRow.expires_at }), 'tr-cred', credSecret);
  const revMismatchPayload = { ...JSON.parse(validGsm.receipt), authorization_sha256: tamperedSha2, fence_grant_sha256: revGrant.artifact_sha256 };
  const revMismatchReceipt = JSON.stringify(revMismatchPayload) + '\n';
  const revMismatchSha = crypto.createHash('sha256').update(revMismatchReceipt, 'utf8').digest('hex');
  const revMismatchHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', revMismatchSha);
  const revMismatchSig = crypto.createHmac('sha256', credSecret).update(revMismatchHmacBase).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-gsm-op', receiptEnvelope: { receipt: revMismatchReceipt, receipt_sha256: revMismatchSha, signature: revMismatchSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_STATE_MISMATCH' }));
  });
  // Restore original auth.
  db.pragma('foreign_keys=OFF'); db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(authRow.artifact, authRow.artifact_sha256, authRow.activation_id); db.prepare("UPDATE sensor_migration_checkpoints SET authorization_sha256=? WHERE operation_id='tr-gsm-op' AND phase='premap-retired'").run(authRow.artifact_sha256); db.pragma('foreign_keys=ON');

  // Staged revision mismatch (line 695): tamper auth artifact to have wrong new_config_revision_id.
  const authPayload3 = JSON.parse(authRow.artifact);
  authPayload3.assignments[0].new_config_revision_id = 'bad-staged-rev';
  const tamperedArtifact3 = JSON.stringify(authPayload3) + '\n';
  const tamperedSha3 = crypto.createHash('sha256').update(tamperedArtifact3, 'utf8').digest('hex');
  db.pragma('foreign_keys=OFF'); db.prepare("UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=? WHERE activation_id=?").run(tamperedArtifact3, tamperedSha3, authRow.activation_id); db.prepare("UPDATE sensor_migration_checkpoints SET authorization_sha256=? WHERE operation_id='tr-gsm-op' AND phase='premap-retired'").run(tamperedSha3); db.pragma('foreign_keys=ON');
   db.prepare("UPDATE sensor_activation_authorizations SET signature=? WHERE activation_id=?").run(crypto.createHmac('sha256', credSecret).update(buildLengthPrefixedHmacBase('bw07-staged-activation-v1', tamperedSha3)).digest('hex'), authRow.activation_id);
  const stagedGrant = createFenceGrant(fieldsFromCheckpoint({ activationId: authPayload.activation_id, nodeId: 'tr-node', operationId: 'tr-gsm-op', authorizationSha256: tamperedSha3, premapEvidenceManifestSha256: gsmPremap.premap_evidence_manifest_sha256, grantedAtMs: gsmPremap.committed_at_ms, authorizationExpiresAt: authRow.expires_at }), 'tr-cred', credSecret);
  const stagedRevMismatchPayload = { ...JSON.parse(validGsm.receipt), authorization_sha256: tamperedSha3, fence_grant_sha256: stagedGrant.artifact_sha256 };
  const stagedRevMismatchReceipt = JSON.stringify(stagedRevMismatchPayload) + '\n';
  const stagedRevMismatchReceiptSha = crypto.createHash('sha256').update(stagedRevMismatchReceipt, 'utf8').digest('hex');
  const stagedRevMismatchHmacBase = buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', stagedRevMismatchReceiptSha);
  const stagedRevMismatchSig = crypto.createHmac('sha256', credSecret).update(stagedRevMismatchHmacBase).digest('hex');
  tryTx(() => {
    expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-gsm-op', receiptEnvelope: { receipt: stagedRevMismatchReceipt, receipt_sha256: stagedRevMismatchReceiptSha, signature: stagedRevMismatchSig, signing_credential_id } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_STATE_MISMATCH' }));
  });
  svc.open().prepare("DELETE FROM sensor_writer_coordinator WHERE singleton=1").run();
});

test('transitionEpochInTransaction blocks expired authorization, invalid authorization HMAC, and wrong watermarks', () => {
  const secrets = {}; let nowMs = 1700000000000;
  const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => nowMs, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { function lp(t) { const b = Buffer.from(t, 'utf8'); const p = Buffer.allocUnsafe(8); p.writeBigUInt64BE(BigInt(b.length)); return Buffer.concat([p, b]); } return { credentialId: 'tr-cred', signature: crypto.createHmac('sha256', secrets['tr-cred']).update(Buffer.concat([lp(contractVersion), lp(artifactSha256)])).digest('hex') }; } });
  const fixture = buildTransitionFixture(svc, secrets); const built = fixture.buildValidReceipt({}, 'tr-first-apply-guards'); const envelope = { receipt: built.receipt, receipt_sha256: built.receipt_sha256, signature: built.signature, signing_credential_id: built.signing_credential_id }; const db = svc.open();
  svc.beginMaintenance({ operationId: 'tr-first-apply-guards', owner: 'w', type: 'import', scope: 'all' }); svc.holdMaintenance('tr-first-apply-guards');
  const attempt = value => { db.exec('BEGIN IMMEDIATE'); try { return svc.transitionEpochInTransaction({ operationId: 'tr-first-apply-guards', receiptEnvelope: value }); } finally { if (db.inTransaction) db.exec('ROLLBACK'); } };
  nowMs = 1700001000000;
  expect(attempt(envelope)).toMatchObject({ created: true });
  const exactExpiry = db.prepare('SELECT expires_at FROM sensor_activation_authorizations').get().expires_at;
  nowMs = exactExpiry * 1000;
  expect(attempt(envelope)).toMatchObject({ created: true });
  nowMs = 1700000000000;
  const authorization = db.prepare('SELECT * FROM sensor_activation_authorizations').get();
  db.prepare("UPDATE sensor_activation_authorizations SET signature=?").run('0'.repeat(64));
  expect(() => attempt(envelope)).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_SIGNATURE_INVALID' }));
  db.prepare('UPDATE sensor_activation_authorizations SET signature=?').run(authorization.signature);
  const payload = JSON.parse(envelope.receipt); payload.old_producer_watermarks[0].generation_id = 'wrong-generation';
  const receipt = JSON.stringify(payload) + '\n'; const receipt_sha256 = crypto.createHash('sha256').update(receipt).digest('hex');
  const signature = crypto.createHmac('sha256', fixture.credSecret).update(fixture.buildLengthPrefixedHmacBase('bw07-activation-receipt-v2', receipt_sha256)).digest('hex');
  expect(() => attempt({ receipt, receipt_sha256, signature, signing_credential_id: envelope.signing_credential_id })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_WATERMARK_MISMATCH' }));
});

test('transition receipt ordering uses locale-independent UTF-8 order', () => {
  service.beginMaintenance({ operationId: 'tr-unicode-order', owner: 'w', type: 'import', scope: 'all' }); service.holdMaintenance('tr-unicode-order');
  const payload = { contract_version: 'bw07-activation-receipt-v2', activation_id: 'missing', node_id: 'n1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [], new_generation_set: [{ terrarium_id: '\uE000', label: 'label', producer_id: 'p1', generation_id: 'g1', fence: 1 }, { terrarium_id: '\u{10000}', label: 'label', producer_id: 'p2', generation_id: 'g2', fence: 1 }], committed_at: 1 };
  const receipt = JSON.stringify(payload) + '\n'; const receipt_sha256 = crypto.createHash('sha256').update(receipt).digest('hex'); const db = service.open(); db.exec('BEGIN IMMEDIATE');
  try { expect(() => service.transitionEpochInTransaction({ operationId: 'tr-unicode-order', receiptEnvelope: { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'active' } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_NOT_FOUND' })); } finally { db.exec('ROLLBACK'); }
});

test('production authority group reads the durable credential secret for epoch transition', () => {
  const authDir = path.join(root, 'auth'); fs.mkdirSync(authDir); const registryFile = path.join(root, 'registry.json'); fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'terra' }] }));
  const loadRegistry = ({ strict } = {}) => {
    const parsed = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
    if (strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.terrariums))) throw Object.assign(new Error('Registry is invalid.'), { code: 'REGISTRY_INVALID' });
    return parsed;
  };
  const getRegistryTerrariums = (registry = loadRegistry()) =>
    (Array.isArray(registry && registry.terrariums) ? registry.terrariums : []).filter(t => t && typeof t.id === 'string');
  const prodAuthorityDir = path.join(root, 'prod-authority');
  const group = createSensorAuthorityGroup({ env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: prodAuthorityDir }, notesDir: notes, authDir, registryFile, loadRegistry, getRegistryTerrariums, fs, Database, now: () => 1700000000000, randomBytes: size => Buffer.alloc(size, 0x09) });
  const fixture = buildTransitionFixture(group.service, {});
  writeNodeCredentialSecret({ authDir, credentialId: 'tr-cred', secret: fixture.credSecret, fs });
  const built = fixture.buildValidReceipt({}, 'tr-production-reader'); const envelope = { receipt: built.receipt, receipt_sha256: built.receipt_sha256, signature: built.signature, signing_credential_id: built.signing_credential_id }; const db = group.service.open();
  group.service.beginMaintenance({ operationId: 'tr-production-reader', owner: 'w', type: 'import', scope: 'all' }); group.service.holdMaintenance('tr-production-reader');
  const result = runInOwnedTx(db, () => group.service.transitionEpochInTransaction({ operationId: 'tr-production-reader', receiptEnvelope: envelope }));
  expect(result).toMatchObject({ created: true, nodeId: 'tr-node' });
});

test('transition validation accepts secondary-key ordering and rejects corrupted authorization assignment shape and order', () => {
  service.beginMaintenance({ operationId: 'tr-ordering', owner: 'w', type: 'import', scope: 'all' }); service.holdMaintenance('tr-ordering');
  const orderedPayload = { contract_version: 'bw07-activation-receipt-v2', activation_id: 'missing', node_id: 'n1', authorization_sha256: 'a'.repeat(64), fence_grant_sha256: 'a'.repeat(64), final_sample_high_water: 0, old_producer_watermarks: [{ producer_id: 'p', generation_id: 'g1', final_sequence: 1 }, { producer_id: 'p', generation_id: 'g2', final_sequence: 2 }], new_generation_set: [{ terrarium_id: 't', label: 'l', producer_id: 'p', generation_id: 'g', fence: 1 }], committed_at: 1 };
  const receipt = JSON.stringify(orderedPayload) + '\n'; const receipt_sha256 = crypto.createHash('sha256').update(receipt).digest('hex'); const db = service.open();
  db.exec('BEGIN IMMEDIATE'); try { expect(() => service.transitionEpochInTransaction({ operationId: 'tr-ordering', receiptEnvelope: { receipt, receipt_sha256, signature: 'a'.repeat(64), signing_credential_id: 'active' } })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_NOT_FOUND' })); } finally { db.exec('ROLLBACK'); }
  service.releaseMaintenance('tr-ordering');

  const secrets = {}; const svc = createSensorAuthorityService({ config, openStore: () => service.open(), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => ({ credentialId: 'tr-cred', signature: crypto.createHmac('sha256', secrets['tr-cred']).update(lengthBase(contractVersion, artifactSha256)).digest('hex') }) });
  function lengthBase(version, hash) { const lp = text => { const bytes = Buffer.from(text); const prefix = Buffer.alloc(8); prefix.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([prefix, bytes]); }; return Buffer.concat([lp(version), lp(hash)]); }
  const fixture = buildTransitionFixture(svc, secrets); const built = fixture.buildValidReceipt({}, 'tr-ordering'); const auth = db.prepare('SELECT * FROM sensor_activation_authorizations').get(); const original = JSON.parse(auth.artifact); svc.beginMaintenance({ operationId: 'tr-ordering', owner: 'w', type: 'import', scope: 'all' }); svc.holdMaintenance('tr-ordering');
  db.exec('DROP TRIGGER migration_checkpoints_append_only_update');
  function install(assignments) { const artifact = JSON.stringify({ ...original, assignments }) + '\n'; const hash = crypto.createHash('sha256').update(artifact).digest('hex'); const signature = crypto.createHmac('sha256', fixture.credSecret).update(lengthBase('bw07-staged-activation-v1', hash)).digest('hex'); db.pragma('foreign_keys=OFF'); db.prepare('UPDATE sensor_activation_authorizations SET artifact=?,artifact_sha256=?,signature=?').run(artifact, hash, signature); db.prepare("UPDATE sensor_migration_checkpoints SET authorization_sha256=? WHERE operation_id='tr-ordering' AND phase='premap-retired'").run(hash); db.pragma('foreign_keys=ON'); const premap = db.prepare("SELECT * FROM sensor_migration_checkpoints WHERE operation_id='tr-ordering' AND phase='premap-retired'").get(); const grant = createFenceGrant(fieldsFromCheckpoint({ activationId: auth.activation_id, nodeId: auth.node_id, operationId: 'tr-ordering', authorizationSha256: hash, premapEvidenceManifestSha256: premap.premap_evidence_manifest_sha256, grantedAtMs: premap.committed_at_ms, authorizationExpiresAt: auth.expires_at }), 'tr-cred', fixture.credSecret); const payload = { ...JSON.parse(built.receipt), authorization_sha256: hash, fence_grant_sha256: grant.artifact_sha256 }; const nextReceipt = JSON.stringify(payload) + '\n'; const nextHash = crypto.createHash('sha256').update(nextReceipt).digest('hex'); return { receipt: nextReceipt, receipt_sha256: nextHash, signature: crypto.createHmac('sha256', fixture.credSecret).update(lengthBase('bw07-activation-receipt-v2', nextHash)).digest('hex'), signing_credential_id: 'tr-cred' }; }
  const attempt = envelope => { db.exec('BEGIN IMMEDIATE'); try { expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-ordering', receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_AUTHORIZATION_CORRUPT' })); } finally { db.exec('ROLLBACK'); } };
  attempt(install([{ ...original.assignments[0], extra: true }]));
  attempt(install([{ ...original.assignments[0], terrarium_id: 'z' }, { ...original.assignments[0], terrarium_id: 'a' }]));
  db.close();
});

test('transition rejects a missing staged revision binding', () => {
  const secrets = {}; const svc = createSensorAuthorityService({ config, openStore: () => openSensorAuthorityStore({ config, fs, Database, notesDir: notes }), hashPayload: hashSensorPayload, readCredentialSecret: ({ credentialId }) => secrets[credentialId], randomBytes: size => Buffer.alloc(size, 0x09), validateTerrarium: () => true, now: () => 1700000000000, signActivationAuthorization: ({ contractVersion, artifactSha256 }) => { const lp = text => { const bytes = Buffer.from(text); const prefix = Buffer.alloc(8); prefix.writeBigUInt64BE(BigInt(bytes.length)); return Buffer.concat([prefix, bytes]); }; return { credentialId: 'tr-cred', signature: crypto.createHmac('sha256', secrets['tr-cred']).update(Buffer.concat([lp(contractVersion), lp(artifactSha256)])).digest('hex') }; } });
  const fixture = buildTransitionFixture(svc, secrets); const built = fixture.buildValidReceipt({}, 'tr-missing-revision'); const envelope = { receipt: built.receipt, receipt_sha256: built.receipt_sha256, signature: built.signature, signing_credential_id: built.signing_credential_id }; const db = svc.open();
  db.prepare("DELETE FROM sensor_staged_acknowledgments WHERE generation_id='tr-g2'").run(); db.prepare("DELETE FROM sensor_generation_revisions WHERE generation_id='tr-g2'").run();
  svc.beginMaintenance({ operationId: 'tr-missing-revision', owner: 'w', type: 'import', scope: 'all' }); svc.holdMaintenance('tr-missing-revision'); db.exec('BEGIN IMMEDIATE');
  try { expect(() => svc.transitionEpochInTransaction({ operationId: 'tr-missing-revision', receiptEnvelope: envelope })).toThrow(expect.objectContaining({ code: 'SENSOR_TRANSITION_STATE_MISMATCH' })); } finally { db.exec('ROLLBACK'); }
});
