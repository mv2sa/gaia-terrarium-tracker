'use strict';

const { createHash, createHmac, timingSafeEqual } = require('crypto');
const { domainError } = require('./sensor-authority-domain');
const { createFenceGrant, fieldsFromCheckpoint } = require('./sensor-fence-grant');

const RECEIPT_CONTRACT_VERSION = 'bw07-activation-receipt-v2';
const AUTH_CONTRACT_VERSION = 'bw07-staged-activation-v1';
const HEX64 = /^[0-9a-f]{64}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isMachineId(value) { return typeof value === 'string' && MACHINE_ID.test(value); }

// Length-prefixed HMAC signing base: u64 big-endian byte-length prefix for each component.
function lengthPrefixedComponent(text) {
  const bytes = Buffer.from(text, 'utf8');
  const prefix = Buffer.allocUnsafe(8);
  prefix.writeBigUInt64BE(BigInt(bytes.length));
  return Buffer.concat([prefix, bytes]);
}

function receiptHmacBase(contractVersion, sha256Hex) {
  return Buffer.concat([lengthPrefixedComponent(contractVersion), lengthPrefixedComponent(sha256Hex)]);
}

function verifyReceiptHmac(secret, receiptSha256, signature) {
  const expected = createHmac('sha256', secret).update(receiptHmacBase(RECEIPT_CONTRACT_VERSION, receiptSha256)).digest('hex');
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'));
}

function hashBytes(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function transitionInvalid(message) { return domainError('SENSOR_TRANSITION_RECEIPT_INVALID', message); }
function compareUtf8(left, right) { return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')); }
function compareScope(left, right) { return compareUtf8(left.terrarium_id, right.terrarium_id) || compareUtf8(left.label, right.label); }

function exactKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function validateOldWatermarks(values) {
  if (!Array.isArray(values)) throw transitionInvalid('old_producer_watermarks must be an array.');
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw transitionInvalid(`old_producer_watermarks[${index}] is invalid.`);
    if (!exactKeys(value, ['producer_id', 'generation_id', 'final_sequence'])) throw transitionInvalid(`old_producer_watermarks[${index}] key order is invalid.`);
    if (!isMachineId(value.producer_id)) throw transitionInvalid(`old_producer_watermarks[${index}].producer_id is invalid.`);
    if (!isMachineId(value.generation_id)) throw transitionInvalid(`old_producer_watermarks[${index}].generation_id is invalid.`);
    if (!Number.isSafeInteger(value.final_sequence) || value.final_sequence < 0) throw transitionInvalid(`old_producer_watermarks[${index}].final_sequence must be a nonnegative integer.`);
    if (index > 0) {
      const prior = values[index - 1];
      if (compareUtf8(value.producer_id, prior.producer_id) < 0 || (value.producer_id === prior.producer_id && compareUtf8(value.generation_id, prior.generation_id) <= 0)) throw transitionInvalid('old_producer_watermarks must be sorted ascending by producer_id then generation_id with no duplicates.');
    }
  }
}

function validateNewGenerationSet(values) {
  if (!Array.isArray(values) || values.length === 0) throw transitionInvalid('new_generation_set must be a nonempty array.');
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw transitionInvalid(`new_generation_set[${index}] is invalid.`);
    if (!exactKeys(value, ['terrarium_id', 'label', 'producer_id', 'generation_id', 'fence'])) throw transitionInvalid(`new_generation_set[${index}] key order is invalid.`);
    if (typeof value.terrarium_id !== 'string' || !value.terrarium_id || [...value.terrarium_id].length > 64) throw transitionInvalid(`new_generation_set[${index}].terrarium_id is invalid.`);
    if (typeof value.label !== 'string' || !value.label || [...value.label].length > 64) throw transitionInvalid(`new_generation_set[${index}].label is invalid.`);
    if (!isMachineId(value.producer_id)) throw transitionInvalid(`new_generation_set[${index}].producer_id is invalid.`);
    if (!isMachineId(value.generation_id)) throw transitionInvalid(`new_generation_set[${index}].generation_id is invalid.`);
    if (!Number.isSafeInteger(value.fence) || value.fence < 1) throw transitionInvalid(`new_generation_set[${index}].fence must be a positive integer.`);
    if (index > 0) {
      const prior = values[index - 1];
      if (compareScope(value, prior) <= 0) throw transitionInvalid('new_generation_set must be sorted ascending by terrarium_id then label with no duplicates.');
    }
  }
}

function parseReceiptEnvelope(receiptEnvelope) {
  if (!receiptEnvelope || typeof receiptEnvelope !== 'object' || !exactKeys(receiptEnvelope, ['receipt', 'receipt_sha256', 'signature', 'signing_credential_id'])) throw domainError('SENSOR_TRANSITION_ENVELOPE_INVALID', 'Receipt envelope key order or count is invalid.');
  const { receipt, receipt_sha256: receiptSha256, signature, signing_credential_id: signingCredentialId } = receiptEnvelope;
  if (typeof receipt !== 'string' || !receipt.endsWith('\n') || receipt.endsWith('\n\n')) throw transitionInvalid('Receipt string must be canonical UTF-8 with exactly one trailing LF.');
  if (!HEX64.test(receiptSha256) || !HEX64.test(signature) || !isMachineId(signingCredentialId)) throw transitionInvalid('Receipt hash, signature, or signer is invalid.');
  if (receiptSha256 !== hashBytes(receipt)) throw domainError('SENSOR_TRANSITION_RECEIPT_HASH_MISMATCH', 'receipt_sha256 does not match receipt bytes.');
  let payload;
  try { payload = JSON.parse(receipt); } catch (_) { throw transitionInvalid('Receipt payload is not valid JSON.'); }
  const keys = ['contract_version', 'activation_id', 'node_id', 'authorization_sha256', 'fence_grant_sha256', 'final_sample_high_water', 'old_producer_watermarks', 'new_generation_set', 'committed_at'];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !exactKeys(payload, keys) || JSON.stringify(payload) + '\n' !== receipt) throw transitionInvalid('Receipt payload bytes or key order are invalid.');
  if (payload.contract_version !== RECEIPT_CONTRACT_VERSION || !isMachineId(payload.activation_id) || !isMachineId(payload.node_id) || !HEX64.test(payload.authorization_sha256) || !HEX64.test(payload.fence_grant_sha256)) throw transitionInvalid('Receipt identity fields are invalid.');
  if (!Number.isSafeInteger(payload.final_sample_high_water) || payload.final_sample_high_water < 0 || !Number.isSafeInteger(payload.committed_at) || payload.committed_at < 0) throw transitionInvalid('Receipt timestamps and watermarks must be safe nonnegative integers.');
  validateOldWatermarks(payload.old_producer_watermarks);
  validateNewGenerationSet(payload.new_generation_set);
  return { ...payload, receipt, receiptSha256, signature, signingCredentialId };
}

function canonicalAuthorizationAssignment(value) {
  return { terrarium_id: value.terrarium_id, label: value.label, old_producer_id: value.old_producer_id, old_generation_id: value.old_generation_id, old_fence: value.old_fence, old_config_revision_id: value.old_config_revision_id, old_config_revision_sha256: value.old_config_revision_sha256, old_calibration_revision_id: value.old_calibration_revision_id, old_calibration_revision_sha256: value.old_calibration_revision_sha256, new_producer_id: value.new_producer_id, new_generation_id: value.new_generation_id, new_fence: value.new_fence, new_config_revision_id: value.new_config_revision_id, new_config_revision_sha256: value.new_config_revision_sha256, new_calibration_revision_id: value.new_calibration_revision_id, new_calibration_revision_sha256: value.new_calibration_revision_sha256 };
}

function validateAuthorizationAssignments(assignments) {
  const canonical = assignments.map(canonicalAuthorizationAssignment);
  if (JSON.stringify(assignments) !== JSON.stringify(canonical)) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_CORRUPT', 'Authorization assignment keys are not canonical.');
  const sorted = [...canonical].sort(compareScope);
  if (JSON.stringify(canonical) !== JSON.stringify(sorted)) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_CORRUPT', 'Authorization assignments are not canonically sorted.');
}

function verifyExistingTransitionAcknowledgments(database, assignments, nodeId) {
  for (const assignment of assignments) {
    const staged = database.prepare('SELECT * FROM sensor_staged_acknowledgments WHERE producer_id=? AND generation_id=?').get(assignment.new_producer_id, assignment.new_generation_id);
    const active = database.prepare('SELECT * FROM sensor_provisioning_acknowledgments WHERE producer_id=? AND generation_id=?').get(assignment.new_producer_id, assignment.new_generation_id);
    const generation = database.prepare('SELECT state,purpose,fence FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(assignment.new_producer_id, assignment.new_generation_id);
    const revision = database.prepare('SELECT config_revision_id,calibration_revision_id FROM sensor_generation_revisions WHERE producer_id=? AND generation_id=?').get(assignment.new_producer_id, assignment.new_generation_id);
    if (!staged || !Number.isSafeInteger(staged.acknowledged_at_ms) || staged.node_id !== nodeId || staged.terrarium_id !== assignment.terrarium_id || staged.label !== assignment.label || staged.fence !== assignment.new_fence || staged.config_revision_id !== assignment.new_config_revision_id || staged.calibration_revision_id !== assignment.new_calibration_revision_id || !active || active.node_id !== staged.node_id || active.terrarium_id !== staged.terrarium_id || active.label !== staged.label || active.fence !== staged.fence || active.config_revision_id !== staged.config_revision_id || active.calibration_revision_id !== staged.calibration_revision_id || active.acknowledged_at_ms !== staged.acknowledged_at_ms || !generation || generation.state !== 'active' || generation.purpose !== 'capture' || generation.fence !== assignment.new_fence || !revision || revision.config_revision_id !== assignment.new_config_revision_id || revision.calibration_revision_id !== assignment.new_calibration_revision_id) throw domainError('SENSOR_TRANSITION_PROVISIONING_ACK_REPAIR_REQUIRED', 'Active provisioning acknowledgments require offline repair.');
  }
}

function executeTransitionEpochInTransaction({
  database,
  now,
  coordinator,
  readCredentialSecret,
  promoteStagedProvisioningAcknowledgments,
  operationId,
  receiptEnvelope
}) {
  // 1. Require the caller to own an active outer transaction.
  if (!database.inTransaction) throw domainError('SENSOR_TRANSITION_NOT_IN_TRANSACTION', 'Epoch transition must run inside a caller-owned transaction.');
  // 2. Require coordinator: operation_id matches, type='import', phase='held'.
  const lock = coordinator(database);
  if (!lock || lock.operation_id !== operationId || lock.type !== 'import' || lock.phase !== 'held') throw domainError('SENSOR_TRANSITION_COORDINATOR_INVALID', 'Epoch transition requires an import coordinator in held phase.');
  const parsed = parseReceiptEnvelope(receiptEnvelope);
  const { activation_id: activationId, node_id: nodeId, authorization_sha256: authorizationSha256,
    fence_grant_sha256: fenceGrantSha256,
    final_sample_high_water: finalSampleHighWater, old_producer_watermarks: oldProducerWatermarks,
    new_generation_set: newGenerationSet, committed_at: committedAt,
    receipt, receiptSha256, signature, signingCredentialId } = parsed;
  // 12. Look up the issued activation authorization by activation_id and node_id.
  const auth = database.prepare('SELECT * FROM sensor_activation_authorizations WHERE activation_id=? AND node_id=?').get(activationId, nodeId);
  if (!auth) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_NOT_FOUND', 'Activation authorization not found for this activation_id and node_id.');
  // 13. Verify authorization artifact hash matches receipt.
  if (auth.artifact_sha256 !== authorizationSha256) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_MISMATCH', 'authorization_sha256 does not match the issued authorization artifact.');
  // 14. Re-verify the authorization artifact hash against its stored bytes.
  if (hashBytes(auth.artifact) !== auth.artifact_sha256) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_CORRUPT', 'Authorization artifact hash does not match stored bytes.');
  // 15. Parse and verify the authorization payload structure.
  let authPayload;
  try { authPayload = JSON.parse(auth.artifact); } catch (_) { throw domainError('SENSOR_TRANSITION_AUTHORIZATION_CORRUPT', 'Authorization artifact is not valid JSON.'); }
  const authKeys = ['contract_version', 'activation_id', 'node_id', 'expires_at', 'assignments'];
  if (!authPayload || typeof authPayload !== 'object' || Array.isArray(authPayload) || Object.keys(authPayload).some((key, index) => key !== authKeys[index]) || authPayload.contract_version !== AUTH_CONTRACT_VERSION || authPayload.activation_id !== activationId || authPayload.node_id !== nodeId || !Number.isSafeInteger(authPayload.expires_at) || authPayload.expires_at < 0 || !Array.isArray(authPayload.assignments) || !auth.artifact.endsWith('\n') || auth.artifact.endsWith('\n\n') || JSON.stringify(authPayload) + '\n' !== auth.artifact) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_CORRUPT', 'Authorization artifact payload is invalid.');
  // 16. Verify signer equals authorization signer.
  if (signingCredentialId !== auth.signing_credential_id) throw domainError('SENSOR_TRANSITION_SIGNER_MISMATCH', 'Receipt signing_credential_id does not match the authorization signer.');
  // 17. Check for existing transition (idempotent retry / conflict path) — before active-signer and state checks
  //     so that exact retries succeed even after credential rotation.
  const existingTransition = database.prepare('SELECT receipt,receipt_sha256,signature,signing_credential_id,server_transitioned_at_ms FROM sensor_activation_transitions WHERE activation_id=?').get(activationId);
  if (existingTransition) {
    // Exact envelope equality check (no rechecking credential activity or authorization expiry).
    if (existingTransition.receipt !== receipt || existingTransition.receipt_sha256 !== receiptSha256 || existingTransition.signature !== signature || existingTransition.signing_credential_id !== signingCredentialId) throw domainError('SENSOR_TRANSITION_CONFLICT', 'A transition already exists for this activation_id with different receipt data.');
    verifyExistingTransitionAcknowledgments(database, authPayload.assignments, nodeId);
    return { created: false, activationId, nodeId };
  }
  const premap = database.prepare("SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? AND phase='premap-retired'").get(operationId);
  if (!premap) throw domainError('SENSOR_TRANSITION_GRANT_MISMATCH', 'Receipt fence grant requires durable premap state.');
  // 18. Verify HMAC and grant using the persisted authorization signer. Credential rotation after
  // a durable grant must not strand recovery.
  if (typeof readCredentialSecret !== 'function') throw domainError('SENSOR_TRANSITION_SECRET_UNAVAILABLE', 'Credential secret reader is unavailable.');
  const secret = readCredentialSecret({ credentialId: signingCredentialId });
  if (!Buffer.isBuffer(secret)) throw domainError('SENSOR_TRANSITION_SECRET_UNAVAILABLE', 'Credential secret is unavailable.');
  if (!verifyReceiptHmac(secret, receiptSha256, signature)) throw domainError('SENSOR_TRANSITION_SIGNATURE_INVALID', 'Receipt HMAC signature is invalid.');
  const authSignature = createHmac('sha256', secret).update(receiptHmacBase(AUTH_CONTRACT_VERSION, auth.artifact_sha256)).digest('hex');
  if (auth.signature !== authSignature) throw domainError('SENSOR_TRANSITION_AUTHORIZATION_SIGNATURE_INVALID', 'Authorization signature is invalid.');
  const expectedGrant = createFenceGrant(fieldsFromCheckpoint({ activationId, nodeId, operationId, authorizationSha256: auth.artifact_sha256, premapEvidenceManifestSha256: premap.premap_evidence_manifest_sha256, grantedAtMs: premap.committed_at_ms, authorizationExpiresAt: auth.expires_at }), auth.signing_credential_id, secret);
  if (fenceGrantSha256 !== expectedGrant.artifact_sha256) throw domainError('SENSOR_TRANSITION_GRANT_MISMATCH', 'Receipt fence grant does not match durable premap state.');
  // 20. Verify authorization assignments are canonical and match new_generation_set.
  const authAssignments = authPayload.assignments;
  validateAuthorizationAssignments(authAssignments);
  if (authAssignments.length !== newGenerationSet.length) throw domainError('SENSOR_TRANSITION_GENERATION_SET_MISMATCH', 'new_generation_set length does not match authorization assignments.');
  for (let i = 0; i < authAssignments.length; i++) {
    const a = authAssignments[i];
    const ng = newGenerationSet[i];
    if (a.terrarium_id !== ng.terrarium_id || a.label !== ng.label || a.new_producer_id !== ng.producer_id || a.new_generation_id !== ng.generation_id || a.new_fence !== ng.fence) throw domainError('SENSOR_TRANSITION_GENERATION_SET_MISMATCH', `new_generation_set[${i}] does not match authorization assignment.`);
  }
  const expectedScopes = new Set(authAssignments.map(a => `${a.terrarium_id}\u0000${a.label}`));
  const currentScopes = database.prepare("SELECT terrarium_id,label,state FROM sensor_generations WHERE producer_id IN (SELECT producer_id FROM sensor_producers WHERE node_id=?) AND state IN ('active','staged') AND purpose='capture'").all(nodeId);
  if (currentScopes.length !== authAssignments.length * 2 || currentScopes.some(row => !expectedScopes.has(`${row.terrarium_id}\u0000${row.label}`)) || new Set(currentScopes.map(row => `${row.terrarium_id}\u0000${row.label}\u0000${row.state}`)).size !== currentScopes.length) throw domainError('SENSOR_TRANSITION_STATE_MISMATCH', 'Current node assignment scopes are incomplete or contain extras.');
  // 21. Verify current node state: old active generations exist and match authorization old_* fields.
  for (const a of authAssignments) {
    const activeGen = database.prepare("SELECT producer_id,generation_id,fence FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(a.terrarium_id, a.label);
    if (!activeGen || activeGen.producer_id !== a.old_producer_id || activeGen.generation_id !== a.old_generation_id || activeGen.fence !== a.old_fence) throw domainError('SENSOR_TRANSITION_STATE_MISMATCH', `Active generation for (${a.terrarium_id}, ${a.label}) does not match authorization old identity.`);
    // Also verify old revision bindings.
    const revisions = database.prepare('SELECT r.config_revision_id,r.calibration_revision_id,c.payload_hash AS config_hash,a.payload_hash AS calibration_hash FROM sensor_generation_revisions r JOIN sensor_config_revisions c ON c.revision_id=r.config_revision_id JOIN sensor_calibration_revisions a ON a.revision_id=r.calibration_revision_id WHERE r.producer_id=? AND r.generation_id=?').get(a.old_producer_id, a.old_generation_id);
    if (!revisions || revisions.config_revision_id !== a.old_config_revision_id || revisions.calibration_revision_id !== a.old_calibration_revision_id || revisions.config_hash !== a.old_config_revision_sha256 || revisions.calibration_hash !== a.old_calibration_revision_sha256) throw domainError('SENSOR_TRANSITION_STATE_MISMATCH', `Active generation revision binding for (${a.terrarium_id}, ${a.label}) does not match authorization.`);
  }
  // Verify new staged generations exist and match authorization new_* fields.
  for (const a of authAssignments) {
    const stagedGen = database.prepare("SELECT producer_id,generation_id,fence FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='staged' AND purpose='capture'").get(a.terrarium_id, a.label);
    if (!stagedGen || stagedGen.producer_id !== a.new_producer_id || stagedGen.generation_id !== a.new_generation_id || stagedGen.fence !== a.new_fence) throw domainError('SENSOR_TRANSITION_STATE_MISMATCH', `Staged generation for (${a.terrarium_id}, ${a.label}) does not match authorization new identity.`);
    const revisions = database.prepare('SELECT r.config_revision_id,r.calibration_revision_id,c.payload_hash AS config_hash,a.payload_hash AS calibration_hash FROM sensor_generation_revisions r JOIN sensor_config_revisions c ON c.revision_id=r.config_revision_id JOIN sensor_calibration_revisions a ON a.revision_id=r.calibration_revision_id WHERE r.producer_id=? AND r.generation_id=?').get(a.new_producer_id, a.new_generation_id);
    if (!revisions || revisions.config_revision_id !== a.new_config_revision_id || revisions.calibration_revision_id !== a.new_calibration_revision_id || revisions.config_hash !== a.new_config_revision_sha256 || revisions.calibration_hash !== a.new_calibration_revision_sha256) throw domainError('SENSOR_TRANSITION_STATE_MISMATCH', `Staged generation revision binding for (${a.terrarium_id}, ${a.label}) does not match authorization.`);
  }
  const oldSet = new Set(authAssignments.map(a => `${a.old_producer_id}\u0000${a.old_generation_id}`));
  if (oldProducerWatermarks.length !== oldSet.size || oldProducerWatermarks.some(wm => !oldSet.has(`${wm.producer_id}\u0000${wm.generation_id}`))) throw domainError('SENSOR_TRANSITION_WATERMARK_MISMATCH', 'Old watermarks must exactly match authorized old generations.');
  const serverTransitionedAtMs = now();
  promoteStagedProvisioningAcknowledgments(database, authAssignments, nodeId, serverTransitionedAtMs);
  // 22. Apply: retire old active generations and activate staged generations, insert rows.
  for (const a of authAssignments) {
    database.prepare("UPDATE sensor_generations SET state='retired' WHERE purpose='capture' AND producer_id=? AND generation_id=? AND state='active'").run(a.old_producer_id, a.old_generation_id);
    database.prepare("UPDATE sensor_generations SET state='active' WHERE purpose='capture' AND producer_id=? AND generation_id=? AND state='staged'").run(a.new_producer_id, a.new_generation_id);
  }
  // 23. Insert transition record.
  database.prepare('INSERT INTO sensor_activation_transitions(activation_id,node_id,authorization_sha256,final_sample_high_water,committed_at,receipt,receipt_sha256,signature,signing_credential_id,server_transitioned_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)').run(activationId, nodeId, authorizationSha256, finalSampleHighWater, committedAt, receipt, receiptSha256, signature, signingCredentialId, serverTransitionedAtMs);
  // 24. Insert normalized old watermark rows.
  for (const wm of oldProducerWatermarks) {
    database.prepare('INSERT INTO sensor_activation_old_watermarks(activation_id,producer_id,generation_id,final_sequence) VALUES (?,?,?,?)').run(activationId, wm.producer_id, wm.generation_id, wm.final_sequence);
  }
  // 25. Insert normalized new generation rows.
  for (const ng of newGenerationSet) {
    database.prepare('INSERT INTO sensor_activation_new_generations(activation_id,terrarium_id,label,producer_id,generation_id,fence) VALUES (?,?,?,?,?,?)').run(activationId, ng.terrarium_id, ng.label, ng.producer_id, ng.generation_id, ng.fence);
  }
  return { created: true, activationId, nodeId, receiptSha256, serverTransitionedAtMs };
}

module.exports = {
  executeTransitionEpochInTransaction
};
