'use strict';

const { expectedV10Objects } = require('../sensor-authority-schema-v10');

// SQLite application_id and user_version for Recovery Runtime R1
// Note: blue-whale-bw07-recovery.md and recovery-protocol.md mandate unique values
// distinct from production V10 (appId 0, userVer 10) and DLA (0x47444c41, userVer 1),
// but did not freeze numeric literals. We define standard distinct constants:
const RECOVERY_R1_APPLICATION_ID = 0x47523031; // 'GR01' (1196570673)
const RECOVERY_R1_USER_VERSION = 1;

const RECOVERY_EPOCH_PHASES = Object.freeze([
  'materialized',
  'prepared',
  'staged',
  'activated',
  'ready'
]);

const R1_CANONICAL_VIEW_SQL =
  'CREATE VIEW sensor_canonical_events AS SELECT e.rowid AS event_rowid,e.* FROM sensor_events e ' +
  'WHERE NOT EXISTS (SELECT 1 FROM sensor_migration_premap_exclusions x WHERE x.producer_id=e.producer_id AND x.generation_id=e.generation_id AND x.sequence=e.sequence) ' +
  'AND NOT EXISTS (SELECT 1 FROM sensor_recovery_event_exclusions rx WHERE rx.producer_id=e.producer_id AND rx.generation_id=e.generation_id AND rx.sequence=e.sequence)';

const R1_ADDITIVE_OBJECTS = Object.freeze({
  sensor_recovery_epoch:
    'CREATE TABLE sensor_recovery_epoch (' +
    'epoch_id INTEGER PRIMARY KEY CHECK(epoch_id = 1), ' +
    "phase TEXT NOT NULL CHECK(phase IN ('materialized','prepared','staged','activated','ready')), " +
    'updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)' +
    ')',

  sensor_recovery_epoch_forward_only:
    'CREATE TRIGGER sensor_recovery_epoch_forward_only ' +
    'BEFORE UPDATE OF phase ON sensor_recovery_epoch ' +
    'BEGIN ' +
    'SELECT CASE ' +
    'WHEN NOT ( ' +
    "(OLD.phase = 'materialized' AND NEW.phase = 'prepared') OR " +
    "(OLD.phase = 'prepared' AND NEW.phase = 'staged') OR " +
    "(OLD.phase = 'staged' AND NEW.phase = 'activated') OR " +
    "(OLD.phase = 'activated' AND NEW.phase = 'ready') " +
    ') ' +
    "THEN RAISE(ABORT, 'sensor_recovery_epoch phase transition must be forward-only') " +
    'END; ' +
    'END',

  sensor_recovery_epoch_no_delete:
    'CREATE TRIGGER sensor_recovery_epoch_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_epoch ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_epoch cannot be deleted'); " +
    'END',

  sensor_recovery_epoch_immutable_id:
    'CREATE TRIGGER sensor_recovery_epoch_immutable_id ' +
    'BEFORE UPDATE OF epoch_id ON sensor_recovery_epoch ' +
    'WHEN NEW.epoch_id IS NOT OLD.epoch_id ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_epoch id is immutable'); " +
    'END',

  sensor_recovery_epoch_ready_proofs:
    'CREATE TRIGGER sensor_recovery_epoch_ready_proofs BEFORE UPDATE OF phase ON sensor_recovery_epoch ' +
    "WHEN NEW.phase = 'ready' AND ( " +
    'NOT EXISTS (SELECT 1 FROM sensor_recovery_owner_input WHERE singleton=1 AND owner_input_blob <> \'\') OR ' +
    '(SELECT count(*) FROM sensor_recovery_nodes) = 0 OR ' +
    '(SELECT count(*) FROM sensor_recovery_activations) <> (SELECT count(*) FROM sensor_recovery_nodes) OR ' +
    '(SELECT count(*) FROM sensor_recovery_acks) <> (SELECT count(*) FROM sensor_recovery_nodes) OR ' +
    '(SELECT count(*) FROM sensor_recovery_prefix_expected) <> (SELECT count(*) FROM sensor_recovery_prefix_evidence) OR ' +
    'EXISTS (SELECT 1 FROM sensor_recovery_prefix_expected e LEFT JOIN sensor_recovery_prefix_evidence p ON p.producer_id=e.producer_id AND p.generation_id=e.generation_id AND p.sequence=e.sequence AND p.payload_hash=e.payload_hash AND p.event_type=e.event_type WHERE p.sequence IS NULL) OR ' +
    'NOT EXISTS (SELECT 1 FROM sensor_recovery_logical_evidence WHERE singleton=1 AND dla_sha256=r1_sha256) ' +
    ') BEGIN SELECT RAISE(ABORT, \'sensor_recovery_epoch READY proofs are incomplete\'); END',

  sensor_recovery_nodes:
    'CREATE TABLE sensor_recovery_nodes (' +
    'node_id TEXT NOT NULL PRIMARY KEY, ' +
    'fresh_credential_id TEXT, ' +
    'operation_id TEXT NOT NULL, ' +
    'scopes_json TEXT, ' +
    'created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',

  sensor_recovery_nodes_no_delete:
    'CREATE TRIGGER sensor_recovery_nodes_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_nodes ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_nodes cannot be deleted'); " +
    'END',

  sensor_recovery_nodes_immutable:
    'CREATE TRIGGER sensor_recovery_nodes_immutable ' +
    'BEFORE UPDATE ON sensor_recovery_nodes ' +
    'WHEN NEW.node_id IS NOT OLD.node_id OR NEW.fresh_credential_id IS NOT OLD.fresh_credential_id OR NEW.operation_id IS NOT OLD.operation_id OR NEW.scopes_json IS NOT OLD.scopes_json OR NEW.created_at_ms IS NOT OLD.created_at_ms ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_nodes fields are immutable'); " +
    'END',

  sensor_recovery_attestations:
    'CREATE TABLE sensor_recovery_attestations (' +
    'attestation_id TEXT NOT NULL PRIMARY KEY, ' +
    'node_id TEXT NOT NULL, ' +
    'operation_id TEXT NOT NULL, ' +
    'nonce TEXT NOT NULL, ' +
    "pair_sha256 TEXT NOT NULL CHECK(length(pair_sha256) = 64 AND pair_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'attestation_blob TEXT NOT NULL, ' +
    "attestation_sha256 TEXT NOT NULL CHECK(length(attestation_sha256) = 64 AND attestation_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',

  sensor_recovery_attestations_no_update:
    'CREATE TRIGGER sensor_recovery_attestations_no_update ' +
    'BEFORE UPDATE ON sensor_recovery_attestations ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_attestations is append-only'); " +
    'END',

  sensor_recovery_attestations_no_delete:
    'CREATE TRIGGER sensor_recovery_attestations_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_attestations ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_attestations cannot be deleted'); " +
    'END',

  sensor_recovery_authorizations:
    'CREATE TABLE sensor_recovery_authorizations (' +
    'authorization_id TEXT NOT NULL PRIMARY KEY, ' +
    'node_id TEXT NOT NULL, ' +
    'operation_id TEXT NOT NULL, ' +
    'nonce TEXT NOT NULL, ' +
    "pair_sha256 TEXT NOT NULL CHECK(length(pair_sha256) = 64 AND pair_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "attestation_sha256 TEXT NOT NULL CHECK(length(attestation_sha256) = 64 AND attestation_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'authorization_blob TEXT NOT NULL, ' +
    "authorization_sha256 TEXT NOT NULL CHECK(length(authorization_sha256) = 64 AND authorization_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'issued_at_ms INTEGER NOT NULL CHECK(issued_at_ms >= 0), ' +
    'expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms >= issued_at_ms), ' +
    'created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',

  sensor_recovery_authorizations_no_update:
    'CREATE TRIGGER sensor_recovery_authorizations_no_update ' +
    'BEFORE UPDATE ON sensor_recovery_authorizations ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_authorizations is append-only'); " +
    'END',

  sensor_recovery_authorizations_no_delete:
    'CREATE TRIGGER sensor_recovery_authorizations_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_authorizations ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_authorizations cannot be deleted'); " +
    'END',

  sensor_recovery_activations:
    'CREATE TABLE sensor_recovery_activations (' +
    'activation_id TEXT NOT NULL PRIMARY KEY, ' +
    'node_id TEXT NOT NULL, ' +
    'operation_id TEXT NOT NULL, ' +
    "receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'receipt_blob TEXT NOT NULL, ' +
    "active_map_sha256 TEXT NOT NULL CHECK(length(active_map_sha256) = 64 AND active_map_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "transport_binding_sha256 TEXT NOT NULL CHECK(length(transport_binding_sha256) = 64 AND transport_binding_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',

  sensor_recovery_activations_no_update:
    'CREATE TRIGGER sensor_recovery_activations_no_update ' +
    'BEFORE UPDATE ON sensor_recovery_activations ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_activations is append-only'); " +
    'END',

  sensor_recovery_activations_no_delete:
    'CREATE TRIGGER sensor_recovery_activations_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_activations ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_activations cannot be deleted'); " +
    'END',

  sensor_recovery_tail_seals:
    'CREATE TABLE sensor_recovery_tail_seals (' +
    'producer_id TEXT NOT NULL, ' +
    'generation_id TEXT NOT NULL, ' +
    'terrarium_id TEXT NOT NULL, ' +
    'label TEXT NOT NULL, ' +
    'final_sequence INTEGER NOT NULL CHECK(final_sequence >= 0), ' +
    'sealed_at_ms INTEGER NOT NULL CHECK(sealed_at_ms >= 0), ' +
    'PRIMARY KEY(producer_id, generation_id), ' +
    'FOREIGN KEY(producer_id, generation_id) REFERENCES sensor_generations(producer_id, generation_id)' +
    ')',

  sensor_recovery_tail_seals_no_update:
    'CREATE TRIGGER sensor_recovery_tail_seals_no_update ' +
    'BEFORE UPDATE ON sensor_recovery_tail_seals ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_tail_seals is append-only'); " +
    'END',

  sensor_recovery_tail_seals_no_delete:
    'CREATE TRIGGER sensor_recovery_tail_seals_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_tail_seals ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_tail_seals cannot be deleted'); " +
    'END',

  sensor_recovery_event_exclusions:
    'CREATE TABLE sensor_recovery_event_exclusions (' +
    'producer_id TEXT NOT NULL, ' +
    'generation_id TEXT NOT NULL, ' +
    'sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 62), ' +
    "payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'), " +
    "event_type TEXT NOT NULL CHECK(event_type = 'reading'), " +
    'PRIMARY KEY(producer_id, generation_id, sequence), ' +
    'FOREIGN KEY(producer_id, generation_id, sequence, payload_hash, event_type) REFERENCES sensor_events(producer_id, generation_id, sequence, payload_hash, event_type)' +
    ')',

  sensor_recovery_event_exclusions_phase_guard:
    'CREATE TRIGGER sensor_recovery_event_exclusions_phase_guard ' +
    'BEFORE INSERT ON sensor_recovery_event_exclusions ' +
    'WHEN NOT EXISTS ( ' +
    "SELECT 1 FROM sensor_recovery_epoch WHERE epoch_id = 1 AND phase = 'materialized' " +
    ') ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_event_exclusions is insertable only during materialized phase'); " +
    'END',

  sensor_recovery_event_exclusions_no_update:
    'CREATE TRIGGER sensor_recovery_event_exclusions_no_update ' +
    'BEFORE UPDATE ON sensor_recovery_event_exclusions ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_event_exclusions is append-only'); " +
    'END',

  sensor_recovery_event_exclusions_no_delete:
    'CREATE TRIGGER sensor_recovery_event_exclusions_no_delete ' +
    'BEFORE DELETE ON sensor_recovery_event_exclusions ' +
    'BEGIN ' +
    "SELECT RAISE(ABORT, 'sensor_recovery_event_exclusions cannot be deleted'); " +
    'END'
  ,

  sensor_recovery_provenance:
    'CREATE TABLE sensor_recovery_provenance (' +
    'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), ' +
    'provenance_blob TEXT NOT NULL, ' +
    "provenance_sha256 TEXT NOT NULL CHECK(length(provenance_sha256) = 64 AND provenance_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "recovery_id TEXT NOT NULL CHECK(length(recovery_id) = 32 AND recovery_id NOT GLOB '*[^0-9a-f]*'), " +
    "archive_sha256 TEXT NOT NULL CHECK(length(archive_sha256) = 64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "dla_root_sha256 TEXT NOT NULL CHECK(length(dla_root_sha256) = 64 AND dla_root_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'job_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',
  sensor_recovery_provenance_no_update:
    'CREATE TRIGGER sensor_recovery_provenance_no_update BEFORE UPDATE ON sensor_recovery_provenance BEGIN SELECT RAISE(ABORT, \'sensor_recovery_provenance is append-only\'); END',
  sensor_recovery_provenance_no_delete:
    'CREATE TRIGGER sensor_recovery_provenance_no_delete BEFORE DELETE ON sensor_recovery_provenance BEGIN SELECT RAISE(ABORT, \'sensor_recovery_provenance cannot be deleted\'); END',

  sensor_recovery_owner_input:
    'CREATE TABLE sensor_recovery_owner_input (' +
    'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), ' +
    'owner_input_blob TEXT NOT NULL, ' +
    "owner_input_sha256 TEXT NOT NULL CHECK(length(owner_input_sha256) = 64 AND owner_input_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "recovery_id TEXT NOT NULL CHECK(length(recovery_id) = 32 AND recovery_id NOT GLOB '*[^0-9a-f]*'), " +
    "archive_sha256 TEXT NOT NULL CHECK(length(archive_sha256) = 64 AND archive_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "dla_root_sha256 TEXT NOT NULL CHECK(length(dla_root_sha256) = 64 AND dla_root_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'materialization_proof_blob TEXT NOT NULL, ' +
    "materialization_proof_sha256 TEXT NOT NULL CHECK(length(materialization_proof_sha256) = 64 AND materialization_proof_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',
  sensor_recovery_owner_input_no_update:
    'CREATE TRIGGER sensor_recovery_owner_input_no_update BEFORE UPDATE ON sensor_recovery_owner_input ' +
    "WHEN OLD.owner_input_blob <> '' OR NEW.owner_input_blob = '' OR NEW.owner_input_sha256 = '0000000000000000000000000000000000000000000000000000000000000000' OR " +
    'NEW.recovery_id IS NOT OLD.recovery_id OR NEW.archive_sha256 IS NOT OLD.archive_sha256 OR NEW.dla_root_sha256 IS NOT OLD.dla_root_sha256 OR NEW.materialization_proof_blob IS NOT OLD.materialization_proof_blob OR NEW.materialization_proof_sha256 IS NOT OLD.materialization_proof_sha256 OR NEW.created_at_ms IS NOT OLD.created_at_ms ' +
    "BEGIN SELECT RAISE(ABORT, 'sensor_recovery_owner_input is append-only'); END",
  sensor_recovery_owner_input_no_delete:
    'CREATE TRIGGER sensor_recovery_owner_input_no_delete BEFORE DELETE ON sensor_recovery_owner_input BEGIN SELECT RAISE(ABORT, \'sensor_recovery_owner_input cannot be deleted\'); END',

  sensor_recovery_pairs:
    'CREATE TABLE sensor_recovery_pairs (' +
    'node_id TEXT NOT NULL PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, ' +
    "pair_blob TEXT NOT NULL, pair_sha256 TEXT NOT NULL CHECK(length(pair_sha256) = 64 AND pair_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms >= 0), created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)' +
    ')',
  sensor_recovery_pairs_no_update:
    'CREATE TRIGGER sensor_recovery_pairs_no_update BEFORE UPDATE ON sensor_recovery_pairs BEGIN SELECT RAISE(ABORT, \'sensor_recovery_pairs is append-only\'); END',
  sensor_recovery_pairs_no_delete:
    'CREATE TRIGGER sensor_recovery_pairs_no_delete BEFORE DELETE ON sensor_recovery_pairs BEGIN SELECT RAISE(ABORT, \'sensor_recovery_pairs cannot be deleted\'); END',

  sensor_recovery_acks:
    'CREATE TABLE sensor_recovery_acks (' +
    'node_id TEXT NOT NULL PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, ack_blob TEXT NOT NULL, ' +
    "ack_sha256 TEXT NOT NULL CHECK(length(ack_sha256) = 64 AND ack_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0), FOREIGN KEY(node_id) REFERENCES sensor_recovery_nodes(node_id)' +
    ')',
  sensor_recovery_acks_no_update:
    'CREATE TRIGGER sensor_recovery_acks_no_update BEFORE UPDATE ON sensor_recovery_acks BEGIN SELECT RAISE(ABORT, \'sensor_recovery_acks is append-only\'); END',
  sensor_recovery_acks_no_delete:
    'CREATE TRIGGER sensor_recovery_acks_no_delete BEFORE DELETE ON sensor_recovery_acks BEGIN SELECT RAISE(ABORT, \'sensor_recovery_acks cannot be deleted\'); END',

  sensor_recovery_prefix_evidence:
    'CREATE TABLE sensor_recovery_prefix_evidence (' +
    'producer_id TEXT NOT NULL, generation_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence >= 1), ' +
    "payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'), event_type TEXT NOT NULL, " +
    'proof_generation_id TEXT NOT NULL, PRIMARY KEY(producer_id, generation_id, sequence), ' +
    'FOREIGN KEY(producer_id, generation_id, sequence, payload_hash, event_type) REFERENCES sensor_events(producer_id, generation_id, sequence, payload_hash, event_type)' +
    ')',
  sensor_recovery_prefix_evidence_no_update:
    'CREATE TRIGGER sensor_recovery_prefix_evidence_no_update BEFORE UPDATE ON sensor_recovery_prefix_evidence BEGIN SELECT RAISE(ABORT, \'sensor_recovery_prefix_evidence is append-only\'); END',
  sensor_recovery_prefix_evidence_no_delete:
    'CREATE TRIGGER sensor_recovery_prefix_evidence_no_delete BEFORE DELETE ON sensor_recovery_prefix_evidence BEGIN SELECT RAISE(ABORT, \'sensor_recovery_prefix_evidence cannot be deleted\'); END',

  sensor_recovery_prefix_expected:
    'CREATE TABLE sensor_recovery_prefix_expected (' +
    'producer_id TEXT NOT NULL, generation_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence >= 1), ' +
    "payload_hash TEXT NOT NULL CHECK(length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'), event_type TEXT NOT NULL, event_rowid INTEGER NOT NULL, " +
    'PRIMARY KEY(producer_id, generation_id, sequence), ' +
    'FOREIGN KEY(producer_id, generation_id, sequence, payload_hash, event_type) REFERENCES sensor_events(producer_id, generation_id, sequence, payload_hash, event_type)' +
    ')',
  sensor_recovery_prefix_expected_no_update:
    'CREATE TRIGGER sensor_recovery_prefix_expected_no_update BEFORE UPDATE ON sensor_recovery_prefix_expected BEGIN SELECT RAISE(ABORT, \'sensor_recovery_prefix_expected is append-only\'); END',
  sensor_recovery_prefix_expected_no_delete:
    'CREATE TRIGGER sensor_recovery_prefix_expected_no_delete BEFORE DELETE ON sensor_recovery_prefix_expected BEGIN SELECT RAISE(ABORT, \'sensor_recovery_prefix_expected cannot be deleted\'); END',

  sensor_recovery_logical_evidence:
    'CREATE TABLE sensor_recovery_logical_evidence (' +
    'singleton INTEGER PRIMARY KEY CHECK(singleton = 1), ' +
    "dla_sha256 TEXT NOT NULL CHECK(length(dla_sha256) = 64 AND dla_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    "r1_sha256 TEXT NOT NULL CHECK(length(r1_sha256) = 64 AND r1_sha256 NOT GLOB '*[^0-9a-f]*'), " +
    'verified_at_ms INTEGER NOT NULL CHECK(verified_at_ms >= 0)' +
    ')',
  sensor_recovery_logical_evidence_no_update:
    'CREATE TRIGGER sensor_recovery_logical_evidence_no_update BEFORE UPDATE ON sensor_recovery_logical_evidence BEGIN SELECT RAISE(ABORT, \'sensor_recovery_logical_evidence is append-only\'); END',
  sensor_recovery_logical_evidence_no_delete:
    'CREATE TRIGGER sensor_recovery_logical_evidence_no_delete BEFORE DELETE ON sensor_recovery_logical_evidence BEGIN SELECT RAISE(ABORT, \'sensor_recovery_logical_evidence cannot be deleted\'); END'
});

const R1_ADDITIVE_TABLE_NAMES = Object.freeze([
  'sensor_recovery_epoch',
  'sensor_recovery_nodes',
  'sensor_recovery_attestations',
  'sensor_recovery_authorizations',
  'sensor_recovery_activations',
  'sensor_recovery_tail_seals',
  'sensor_recovery_event_exclusions',
  'sensor_recovery_provenance',
  'sensor_recovery_owner_input', 'sensor_recovery_pairs', 'sensor_recovery_acks',
  'sensor_recovery_prefix_evidence', 'sensor_recovery_logical_evidence',
  'sensor_recovery_prefix_expected'
]);

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').trim();
}

function expectedRecoveryRuntimeObjects() {
  const map = expectedV10Objects();
  map.set('sensor_canonical_events', normalizeSql(R1_CANONICAL_VIEW_SQL));
  for (const [name, sql] of Object.entries(R1_ADDITIVE_OBJECTS)) {
    map.set(name, normalizeSql(sql));
  }
  return map;
}

function createRecoveryRuntimeSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw new TypeError('Database handle must be provided to createRecoveryRuntimeSchema.');
  }

  db.pragma('foreign_keys = OFF');
  const expected = expectedRecoveryRuntimeObjects();
  for (const [name, sql] of expected) {
    try {
      db.exec(sql);
    } catch (err) {
      throw Object.assign(
        new Error(`Failed to create Recovery Runtime object ${name}: ${err.message}`),
        { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
      );
    }
  }

  db.pragma('foreign_keys = ON');
  db.pragma(`application_id = ${RECOVERY_R1_APPLICATION_ID}`);
  db.pragma(`user_version = ${RECOVERY_R1_USER_VERSION}`);

  return db;
}

function checkRecoveryRuntimeSchemaObjects(db) {
  const actualObjects = db.prepare(
    "SELECT name, type, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@' ORDER BY name"
  ).all();

  const actualMap = new Map();
  for (const obj of actualObjects) {
    actualMap.set(obj.name, normalizeSql(obj.sql));
  }

  const expected = expectedRecoveryRuntimeObjects();

  for (const [expectedName, expectedSql] of expected) {
    if (!actualMap.has(expectedName)) {
      throw Object.assign(
        new Error(`Recovery Runtime missing expected object: ${expectedName}`),
        { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
      );
    }
    const actualSql = actualMap.get(expectedName);
    if (actualSql !== expectedSql) {
      throw Object.assign(
        new Error(`Recovery Runtime object ${expectedName} definition does not match code-owned SQL.`),
        { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
      );
    }
  }

  for (const actualName of actualMap.keys()) {
    if (!expected.has(actualName)) {
      throw Object.assign(
        new Error(`Recovery Runtime contains unexpected object: ${actualName}`),
        { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
      );
    }
  }
}

function validateRecoveryRuntimeSchema(db, { checkIntegrity = true, checkForeignKeys = true } = {}) {
  if (!db || typeof db.pragma !== 'function') {
    throw new TypeError('Database handle must be provided to validateRecoveryRuntimeSchema.');
  }

  const appId = db.pragma('application_id', { simple: true });
  if (appId !== RECOVERY_R1_APPLICATION_ID) {
    throw Object.assign(
      new Error(`Invalid Recovery Runtime application_id: expected ${RECOVERY_R1_APPLICATION_ID}, got ${appId}`),
      { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
    );
  }

  const userVer = db.pragma('user_version', { simple: true });
  if (userVer !== RECOVERY_R1_USER_VERSION) {
    throw Object.assign(
      new Error(`Invalid Recovery Runtime user_version: expected ${RECOVERY_R1_USER_VERSION}, got ${userVer}`),
      { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
    );
  }

  checkRecoveryRuntimeSchemaObjects(db);

  if (checkIntegrity) {
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (!rows.length || rows[0].integrity_check !== 'ok') {
      throw Object.assign(
        new Error(`Recovery Runtime integrity check failed: ${JSON.stringify(rows)}`),
        { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
      );
    }
  }

  if (checkForeignKeys) {
    const fkErrors = db.prepare('PRAGMA foreign_key_check').all();
    if (fkErrors.length > 0) {
      throw Object.assign(
        new Error(`Recovery Runtime foreign key check failed: ${JSON.stringify(fkErrors)}`),
        { code: 'SENSOR_RECOVERY_RUNTIME_SCHEMA_INVALID' }
      );
    }
  }

  return true;
}

function isRecoveryRuntime(db) {
  if (!db || typeof db.pragma !== 'function') return false;
  try {
    const appId = db.pragma('application_id', { simple: true });
    const userVer = db.pragma('user_version', { simple: true });
    return appId === RECOVERY_R1_APPLICATION_ID && userVer === RECOVERY_R1_USER_VERSION;
  } catch (_err) {
    return false;
  }
}

module.exports = {
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  RECOVERY_EPOCH_PHASES,
  R1_ADDITIVE_OBJECTS,
  R1_ADDITIVE_TABLE_NAMES,
  normalizeSql,
  expectedRecoveryRuntimeObjects,
  createRecoveryRuntimeSchema,
  validateRecoveryRuntimeSchema,
  isRecoveryRuntime
};
