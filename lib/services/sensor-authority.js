'use strict';

const { createHash } = require('crypto');
const { domainError, validateBatch, contiguousSequence } = require('../sensor-authority-domain');
const { createAuthRuntimeOwnership } = require('../auth-v2/runtime-ownership');
const { executeTransitionEpochInTransaction } = require('../sensor-authority-transition');

const HEX64 = /^[0-9a-f]{64}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NONCE = /^[0-9a-f]{64}$/;
const NONCE_RETENTION_MS = 30000;
const ROUTE_STATES = Object.freeze({ proof_prepare: ['active'], proof_prove: ['pending'], batch: ['active', 'overlap'], provisioning: ['active', 'overlap'] });
function isMachineId(value) { return typeof value === 'string' && MACHINE_ID.test(value); }
function isNonce(value) { return typeof value === 'string' && NONCE.test(value); }
function hashRevisionBytes(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function translatePinnedCredentialError(error) { if (error && /credential is pinned|credential finalization blocked/i.test(error.message)) throw Object.assign(domainError('SENSOR_CREDENTIAL_PINNED', 'Credential is pinned by an unresolved assignment.'), { cause: error }); throw error; }

function createSensorAuthorityService(deps) {
  const { config, openStore, hashPayload, hashRevisionPayload = hashRevisionBytes, randomBytes, deleteCredentialSecret, writeCredentialSecret, readCredentialSecret, signActivationAuthorization, validateTerrarium, authorizeAssignmentInTransaction, referenceZoneId = null, now = () => Date.now(), staleAfterMs = 60000 } = deps;
  let db;
  const ownership = createAuthRuntimeOwnership({ runtimeLifecycle: deps.runtimeLifecycle, label: 'sensor-authority-db',
    closeResource: () => db?.close() });
  // Admitted ingest work is counted in-process because that is exactly where it lives: the SQLite
  // transaction is synchronous, so the real hazard is a request admitted BEFORE maintenance began
  // that is still awaiting its body or signature check when the scope is taken. Maintenance must
  // therefore stop admission and then wait for these to finish before it may hold the scope. The
  // counter is deliberately not durable: in-flight requests cannot survive a process restart, so a
  // crash leaves zero admitted work rather than a phantom non-zero that would wedge maintenance.
  let admitted = 0;
  const leases = new Set();
  function open() {
    ownership.assertOpen();
    if (!config.enabled) return null;
    if (!db) db = openStore();
    return db;
  }
  function requireEnabled() {
    const database = open();
    if (!database) throw domainError('SENSOR_AUTHORITY_DISABLED', 'Sensor authority is disabled.');
    return database;
  }
  function tx(database, fn) {
    const transaction = database.transaction(fn);
    return transaction.immediate();
  }
  function coordinator(database) { return database.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get(); }
  function assertIngestAvailable(database) {
    const lock = coordinator(database);
    if (lock) throw domainError('SENSOR_AUTHORITY_MAINTENANCE', 'Sensor authority maintenance is active.', true);
  }
  function assertNodeAvailable(database, lease) {
    const lock = coordinator(database);
    if (!lock) return;
    if (lock.phase === 'draining' && lease && leases.has(lease)) return;
    throw domainError('SENSOR_AUTHORITY_MAINTENANCE', 'Sensor authority maintenance is active.', true);
  }
  // Admission gate for a whole ingest request. Callers hold the returned release until the request
  // finishes, including any asynchronous body reading or signature verification that happens before
  // the transaction runs. Release is idempotent so a double release cannot drive the count negative
  // and let maintenance proceed while work is still outstanding.
  function admitIngest() {
    const database = requireEnabled();
    assertIngestAvailable(database);
    const lease = { token: Symbol('sensor-admission') };
    leases.add(lease); admitted += 1;
    let released = false;
    const release = () => { if (!released) { released = true; leases.delete(lease); admitted -= 1; } };
    release.lease = lease;
    return release;
  }
  function verifyLease(lease) {
    if (!lease || !leases.has(lease)) throw domainError('SENSOR_AUTHORITY_LEASE_INVALID', 'Admission lease is invalid.');
    return true;
  }
  function admittedWrites() { return admitted; }
  function registerProducer({ producerId, nodeId, terrariumId, label, generationId, fence }) {
    const database = requireEnabled();
    if (config.runtimeSchema === 'v9' || database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get()) {
      throw domainError('SENSOR_V9_LEGACY_PRODUCER_FORBIDDEN', 'Legacy producer registration is disabled under V9.');
    }
    for (const [value, field] of [[producerId, 'producer_id'], [nodeId, 'node_id'], [generationId, 'generation_id']]) if (typeof value !== 'string' || !MACHINE_ID.test(value)) throw domainError('SENSOR_PRODUCER_INVALID', `${field} is invalid.`);
    for (const [value, field] of [[terrariumId, 'terrarium_id'], [label, 'label']]) if (typeof value !== 'string' || !value || [...value].length > 64) throw domainError('SENSOR_PRODUCER_INVALID', `${field} is invalid.`);
    if (typeof validateTerrarium !== 'function') throw domainError('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 'Terrarium validation is unavailable.');
    if (!validateTerrarium(terrariumId)) throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
    return tx(database, () => {
      const authorized = database.prepare("SELECT c.credential_id FROM sensor_node_credentials c JOIN sensor_credential_terrariums t ON t.credential_id=c.credential_id WHERE c.node_id=? AND c.state='active' AND t.terrarium_id=?").get(nodeId, terrariumId);
      if (!authorized) throw domainError('SENSOR_NODE_TERRARIUM_UNAUTHORIZED', 'Node is not enrolled for this terrarium.');
      const existingProducer = database.prepare('SELECT node_id,terrarium_id,label FROM sensor_producers WHERE producer_id=?').get(producerId);
      if (existingProducer && (existingProducer.node_id !== nodeId || existingProducer.terrarium_id !== terrariumId || existingProducer.label !== label)) throw domainError('SENSOR_PRODUCER_CONFLICT', 'Producer assignment conflicts.');
      const existingGeneration = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND purpose='capture'").get(terrariumId, label);
      if (existingGeneration) throw domainError('SENSOR_GENERATION_STAGING_REQUIRED', 'Existing assignments must create future generations through atomic staging.');
      database.prepare('INSERT OR IGNORE INTO sensor_producers(producer_id,node_id,terrarium_id,label,created_at_ms) VALUES (?,?,?,?,?)').run(producerId, nodeId, terrariumId, label, now());
      if (!Number.isSafeInteger(fence) || fence < 1) throw domainError('SENSOR_FENCE_STALE', 'Fence must be monotonic.');
       database.prepare("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,?,?,?)").run(producerId, generationId, terrariumId, label, fence, 'active', 'capture', now());
      return { producerId, generationId, fence };
    });
  }
  function stageGeneration({ producerId, nodeId, terrariumId, label, generationId, fence, config: configRevision, calibration }) {
    const database = requireEnabled();
    if (config.runtimeSchema === 'v9' || database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get()) {
      throw domainError('SENSOR_V9_LEGACY_STAGING_FORBIDDEN', 'Legacy generation staging is disabled under V9.');
    }
    for (const [value, field] of [[producerId, 'producer_id'], [nodeId, 'node_id'], [generationId, 'generation_id']]) if (!isMachineId(value)) throw domainError('SENSOR_STAGING_INVALID', `${field} is invalid.`);
    for (const [value, field] of [[terrariumId, 'terrarium_id'], [label, 'label']]) if (typeof value !== 'string' || !value || [...value].length > 64) throw domainError('SENSOR_STAGING_INVALID', `${field} is invalid.`);
    if (!configRevision || !calibration || !Number.isSafeInteger(fence) || fence < 1) throw domainError('SENSOR_STAGING_INVALID', 'Complete staging input is required.');
    if (typeof validateTerrarium !== 'function') throw domainError('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 'Terrarium validation is unavailable.');
    if (!validateTerrarium(terrariumId)) throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
    return tx(database, () => {
      assertIngestAvailable(database);
      const producer = database.prepare('SELECT node_id,terrarium_id,label FROM sensor_producers WHERE producer_id=?').get(producerId);
      if (!producer || producer.node_id !== nodeId || producer.terrarium_id !== terrariumId || producer.label !== label) throw domainError('SENSOR_STAGING_SCOPE_MISMATCH', 'Staged generation does not match its active producer scope.');
      const authorized = database.prepare("SELECT 1 FROM sensor_node_credentials c JOIN sensor_credential_terrariums t ON t.credential_id=c.credential_id WHERE c.node_id=? AND c.state='active' AND t.terrarium_id=?").get(nodeId, terrariumId);
      if (!authorized) throw domainError('SENSOR_NODE_TERRARIUM_UNAUTHORIZED', 'Node is not enrolled for this terrarium.');
      const active = database.prepare("SELECT generation_id,fence FROM sensor_generations WHERE producer_id=? AND terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(producerId, terrariumId, label);
      if (!active) throw domainError('SENSOR_ASSIGNMENT_UNAVAILABLE', 'Active assignment generation is unavailable.');
      const revisions = [['sensor_config_revisions', 'config', configRevision], ['sensor_calibration_revisions', 'calibration', calibration]];
      for (const [table, kind, revision] of revisions) {
        if (!isMachineId(revision.revisionId) || revision.terrariumId !== terrariumId || revision.label !== label || typeof revision.payloadJson !== 'string' || revision.payloadHash !== hashRevisionPayload(revision.payloadJson)) throw domainError('SENSOR_REVISION_INVALID', `${kind} revision payload is invalid.`);
        const prior = database.prepare(`SELECT payload_json,payload_hash,terrarium_id,label FROM ${table} WHERE revision_id=?`).get(revision.revisionId);
        if (prior && (prior.payload_json !== revision.payloadJson || prior.payload_hash !== revision.payloadHash || prior.terrarium_id !== terrariumId || prior.label !== label)) throw domainError('SENSOR_REVISION_CONFLICT', 'Immutable revision conflicts.');
      }
      const existing = database.prepare('SELECT state,fence,terrarium_id,label FROM sensor_generations WHERE producer_id=? AND generation_id=?').get(producerId, generationId);
      const binding = existing && database.prepare('SELECT config_revision_id,calibration_revision_id FROM sensor_generation_revisions WHERE producer_id=? AND generation_id=?').get(producerId, generationId);
      if (existing) {
        if (existing.state !== 'staged' || existing.fence !== fence || existing.terrarium_id !== terrariumId || existing.label !== label || !binding || binding.config_revision_id !== configRevision.revisionId || binding.calibration_revision_id !== calibration.revisionId) throw domainError('SENSOR_STAGING_CONFLICT', 'Staged generation conflicts with durable state.');
        return { producerId, generationId, fence, configRevisionId: configRevision.revisionId, calibrationRevisionId: calibration.revisionId, created: false };
      }
       const maximumFence = database.prepare("SELECT MAX(fence) fence FROM sensor_generations WHERE terrarium_id=? AND label=? AND purpose='capture'").get(terrariumId, label).fence;
      if (fence <= maximumFence) throw domainError('SENSOR_FENCE_STALE', 'Fence must be monotonic.');
       const staged = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='staged' AND purpose='capture'").get(terrariumId, label);
      if (staged) throw domainError('SENSOR_STAGING_CONFLICT', 'Scope already has a staged generation.');
      for (const [table, _kind, revision] of revisions) if (!database.prepare(`SELECT 1 FROM ${table} WHERE revision_id=?`).get(revision.revisionId)) database.prepare(`INSERT INTO ${table}(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)`).run(revision.revisionId, terrariumId, label, revision.payloadJson, revision.payloadHash, now());
       database.prepare("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,'staged','capture',?)").run(producerId, generationId, terrariumId, label, fence, now());
      database.prepare('INSERT INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run(producerId, generationId, configRevision.revisionId, calibration.revisionId, now());
      return { producerId, generationId, fence, configRevisionId: configRevision.revisionId, calibrationRevisionId: calibration.revisionId, created: true };
    });
  }
  function saveRevision({ kind, revisionId, terrariumId, label, payloadJson, payloadHash }) {
    const database = requireEnabled();
    const table = kind === 'config' ? 'sensor_config_revisions' : kind === 'calibration' ? 'sensor_calibration_revisions' : null;
    if (!table) throw domainError('SENSOR_REVISION_KIND_INVALID', 'Revision kind is invalid.');
    if (typeof revisionId !== 'string' || !MACHINE_ID.test(revisionId)) throw domainError('SENSOR_REVISION_INVALID', 'revision_id is invalid.');
    for (const [value, field] of [[terrariumId, 'terrarium_id'], [label, 'label']]) if (typeof value !== 'string' || !value || [...value].length > 64) throw domainError('SENSOR_REVISION_INVALID', `${field} is invalid.`);
    if (typeof payloadJson !== 'string' || typeof payloadHash !== 'string' || !/^[0-9a-f]{64}$/.test(payloadHash)) throw domainError('SENSOR_REVISION_INVALID', 'Revision payload is invalid.');
    const computedHash = hashRevisionPayload(payloadJson);
    if (payloadHash !== computedHash) throw domainError('SENSOR_REVISION_HASH_MISMATCH', 'Revision payload hash does not match stored bytes.');
    const existing = database.prepare(`SELECT payload_json,payload_hash,terrarium_id,label FROM ${table} WHERE revision_id=?`).get(revisionId);
    if (existing) {
      if (existing.payload_json !== payloadJson || existing.payload_hash !== computedHash || existing.terrarium_id !== terrariumId || existing.label !== label) throw domainError('SENSOR_REVISION_CONFLICT', 'Immutable revision conflicts.');
      return { created: false };
    }
    database.prepare(`INSERT INTO ${table}(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)`).run(revisionId, terrariumId, label, payloadJson, computedHash, now());
    return { created: true };
  }
  function issueAssignmentRevisions({ producerId, generationId, configRevisionId, calibrationRevisionId }) {
    const database = requireEnabled();
    if (![producerId, generationId, configRevisionId, calibrationRevisionId].every(isMachineId)) throw domainError('SENSOR_ASSIGNMENT_INVALID', 'Assignment revision identity is invalid.');
    return tx(database, () => {
      const generation = database.prepare("SELECT terrarium_id,label,state FROM sensor_generations WHERE producer_id=? AND generation_id=? AND state='active' AND purpose='capture'").get(producerId, generationId);
      if (!generation) throw domainError('SENSOR_ASSIGNMENT_UNAVAILABLE', 'Active assignment generation is unavailable.');
      for (const [table, revisionId] of [['sensor_config_revisions', configRevisionId], ['sensor_calibration_revisions', calibrationRevisionId]]) if (!database.prepare(`SELECT 1 FROM ${table} WHERE revision_id=? AND terrarium_id=? AND label=?`).get(revisionId, generation.terrarium_id, generation.label)) throw domainError('SENSOR_ASSIGNMENT_REVISION_SCOPE', 'Assignment revision does not belong to its series.');
      const existing = database.prepare('SELECT config_revision_id,calibration_revision_id FROM sensor_generation_revisions WHERE producer_id=? AND generation_id=?').get(producerId, generationId);
      if (existing) {
        if (existing.config_revision_id !== configRevisionId || existing.calibration_revision_id !== calibrationRevisionId) throw domainError('SENSOR_ASSIGNMENT_CONFLICT', 'Assignment revisions are immutable.');
        return { producerId, generationId, configRevisionId, calibrationRevisionId, created: false };
      }
      database.prepare('INSERT INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run(producerId, generationId, configRevisionId, calibrationRevisionId, now());
      return { producerId, generationId, configRevisionId, calibrationRevisionId, created: true };
    });
  }
  function saveAndIssueAssignmentRevisions({ producerId, generationId, config, calibration }) {
    const database = requireEnabled();
    if (!config || !calibration) throw domainError('SENSOR_REVISION_INVALID', 'Both revisions are required.');
    return tx(database, () => {
      const generation = database.prepare("SELECT terrarium_id,label,state FROM sensor_generations WHERE producer_id=? AND generation_id=? AND state='active' AND purpose='capture'").get(producerId, generationId);
      if (!generation) throw domainError('SENSOR_ASSIGNMENT_UNAVAILABLE', 'Active assignment generation is unavailable.');
      for (const revision of [config, calibration]) {
        const kind = revision.kind === 'config' ? 'sensor_config_revisions' : revision.kind === 'calibration' ? 'sensor_calibration_revisions' : null;
        if (!kind) throw domainError('SENSOR_REVISION_KIND_INVALID', 'Revision kind is invalid.');
        if (!isMachineId(revision.revisionId) || revision.terrariumId !== generation.terrarium_id || revision.label !== generation.label || typeof revision.payloadJson !== 'string' || revision.payloadHash !== hashRevisionPayload(revision.payloadJson)) throw domainError('SENSOR_REVISION_INVALID', 'Revision payload is invalid.');
        const existing = database.prepare(`SELECT payload_json,payload_hash,terrarium_id,label FROM ${kind} WHERE revision_id=?`).get(revision.revisionId);
        if (existing && (existing.payload_json !== revision.payloadJson || existing.payload_hash !== revision.payloadHash || existing.terrarium_id !== revision.terrariumId || existing.label !== revision.label)) throw domainError('SENSOR_REVISION_CONFLICT', 'Immutable revision conflicts.');
        if (!existing) database.prepare(`INSERT INTO ${kind}(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)`).run(revision.revisionId, revision.terrariumId, revision.label, revision.payloadJson, revision.payloadHash, now());
      }
      const existing = database.prepare('SELECT config_revision_id,calibration_revision_id FROM sensor_generation_revisions WHERE producer_id=? AND generation_id=?').get(producerId, generationId);
      if (existing && (existing.config_revision_id !== config.revisionId || existing.calibration_revision_id !== calibration.revisionId)) throw domainError('SENSOR_ASSIGNMENT_CONFLICT', 'Assignment revisions are immutable.');
      if (!existing) database.prepare('INSERT INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run(producerId, generationId, config.revisionId, calibration.revisionId, now());
      return { producerId, generationId, configRevisionId: config.revisionId, calibrationRevisionId: calibration.revisionId, created: !existing };
    });
  }
  function activeAssignments(database, nodeId) {
    const rows = database.prepare(`SELECT p.producer_id,p.terrarium_id,p.label,g.generation_id,g.fence,r.config_revision_id,r.calibration_revision_id,c.payload_hash AS config_revision_sha256,a.payload_hash AS calibration_revision_sha256 FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id AND g.state='active' AND g.purpose='capture' LEFT JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id LEFT JOIN sensor_config_revisions c ON c.revision_id=r.config_revision_id LEFT JOIN sensor_calibration_revisions a ON a.revision_id=r.calibration_revision_id WHERE p.node_id=? ORDER BY p.terrarium_id,p.label`).all(nodeId);
    if (rows.length > 16) throw domainError('SENSOR_ASSIGNMENT_LIMIT', 'Node has too many active assignments.');
    if (rows.some(row => !row.config_revision_id || !row.calibration_revision_id || !row.config_revision_sha256 || !row.calibration_revision_sha256)) throw domainError('SENSOR_ASSIGNMENT_INCOMPLETE', 'Node has an active assignment without complete revisions.');
    return rows;
  }
  function listNodeAssignments({ nodeId }) {
    const database = requireEnabled();
    if (!isMachineId(nodeId)) throw domainError('SENSOR_ASSIGNMENT_INVALID', 'Node assignment identity is invalid.');
    return tx(database, () => activeAssignments(database, nodeId));
  }
  function recordProvisioningAcknowledgment(input) {
    const database = requireEnabled();
    const { nodeId, producerId, terrariumId, label, generationId, fence, configRevisionId, configRevisionSha256, calibrationRevisionId, calibrationRevisionSha256 } = input;
    if (![nodeId, producerId, generationId, configRevisionId, calibrationRevisionId].every(isMachineId) || typeof terrariumId !== 'string' || !terrariumId || typeof label !== 'string' || !label || !Number.isSafeInteger(fence) || fence < 1 || !NONCE.test(configRevisionSha256) || !NONCE.test(calibrationRevisionSha256)) throw domainError('SENSOR_PROVISIONING_ACK_INVALID', 'Provisioning acknowledgment is invalid.');
    return tx(database, () => {
      const assignment = database.prepare(`SELECT p.node_id,p.terrarium_id,p.label,g.fence,r.config_revision_id,r.calibration_revision_id,c.payload_hash AS config_hash,a.payload_hash AS calibration_hash FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id AND g.state='active' AND g.purpose='capture' JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id JOIN sensor_config_revisions c ON c.revision_id=r.config_revision_id JOIN sensor_calibration_revisions a ON a.revision_id=r.calibration_revision_id WHERE g.producer_id=? AND g.generation_id=?`).get(producerId, generationId);
      if (!assignment || assignment.node_id !== nodeId || assignment.terrarium_id !== terrariumId || assignment.label !== label || assignment.fence !== fence || assignment.config_revision_id !== configRevisionId || assignment.calibration_revision_id !== calibrationRevisionId || assignment.config_hash !== configRevisionSha256 || assignment.calibration_hash !== calibrationRevisionSha256) throw domainError('SENSOR_PROVISIONING_ACK_MISMATCH', 'Provisioning acknowledgment does not match the active assignment.');
      const existing = database.prepare('SELECT * FROM sensor_provisioning_acknowledgments WHERE producer_id=? AND generation_id=?').get(producerId, generationId);
      if (existing) {
        if (existing.node_id !== nodeId || existing.terrarium_id !== terrariumId || existing.label !== label || existing.fence !== fence || existing.config_revision_id !== configRevisionId || existing.calibration_revision_id !== calibrationRevisionId) throw domainError('SENSOR_PROVISIONING_ACK_CONFLICT', 'Provisioning acknowledgment conflicts with durable state.');
        return { producerId, generationId, acknowledged: true, created: false };
      }
      database.prepare('INSERT INTO sensor_provisioning_acknowledgments(producer_id,generation_id,node_id,terrarium_id,label,fence,config_revision_id,calibration_revision_id,acknowledged_at_ms) VALUES (?,?,?,?,?,?,?,?,?)').run(producerId, generationId, nodeId, terrariumId, label, fence, configRevisionId, calibrationRevisionId, now());
      return { producerId, generationId, acknowledged: true, created: true };
    });
  }
  function stagedAssignments(database, nodeId) {
    return database.prepare(`SELECT p.producer_id,p.terrarium_id,p.label,g.generation_id,g.fence,r.config_revision_id,r.calibration_revision_id,c.payload_hash AS config_revision_sha256,a.payload_hash AS calibration_revision_sha256 FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id AND g.state='staged' AND g.purpose='capture' JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id JOIN sensor_config_revisions c ON c.revision_id=r.config_revision_id JOIN sensor_calibration_revisions a ON a.revision_id=r.calibration_revision_id WHERE p.node_id=? ORDER BY p.terrarium_id,p.label`).all(nodeId);
  }
  function recordStagedProvisioningAcknowledgment(input) {
    const database = requireEnabled(); const { nodeId, producerId, terrariumId, label, generationId, fence, configRevisionId, configRevisionSha256, calibrationRevisionId, calibrationRevisionSha256 } = input;
    if (![nodeId, producerId, generationId, configRevisionId, calibrationRevisionId].every(isMachineId) || !Number.isSafeInteger(fence) || fence < 1 || !NONCE.test(configRevisionSha256) || !NONCE.test(calibrationRevisionSha256)) throw domainError('SENSOR_STAGED_ACK_INVALID', 'Staged acknowledgment is invalid.');
    return tx(database, () => {
      assertIngestAvailable(database);
      const assignment = stagedAssignments(database, nodeId).find(row => row.producer_id === producerId && row.generation_id === generationId);
      if (!assignment || assignment.terrarium_id !== terrariumId || assignment.label !== label || assignment.fence !== fence || assignment.config_revision_id !== configRevisionId || assignment.calibration_revision_id !== calibrationRevisionId || assignment.config_revision_sha256 !== configRevisionSha256 || assignment.calibration_revision_sha256 !== calibrationRevisionSha256) throw domainError('SENSOR_STAGED_ACK_MISMATCH', 'Staged acknowledgment does not match durable state.');
      const prior = database.prepare('SELECT * FROM sensor_staged_acknowledgments WHERE producer_id=? AND generation_id=?').get(producerId, generationId);
      if (prior) {
        if (prior.node_id !== nodeId || prior.terrarium_id !== terrariumId || prior.label !== label || prior.fence !== fence || prior.config_revision_id !== configRevisionId || prior.calibration_revision_id !== calibrationRevisionId) throw domainError('SENSOR_STAGED_ACK_CONFLICT', 'Staged acknowledgment conflicts with durable state.');
        return { producerId, generationId, acknowledged: true, created: false };
      }
      database.prepare('INSERT INTO sensor_staged_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run(producerId, generationId, nodeId, terrariumId, label, fence, configRevisionId, calibrationRevisionId, now());
      return { producerId, generationId, acknowledged: true, created: true };
    });
  }
  function canonicalAuthorizationPayload(nodeId, active, staged, activationId, expiresAt) {
    const assignments = staged.map((next, index) => {
      const old = active[index];
      return { terrarium_id: next.terrarium_id, label: next.label, old_producer_id: old.producer_id, old_generation_id: old.generation_id, old_fence: old.fence, old_config_revision_id: old.config_revision_id, old_config_revision_sha256: old.config_revision_sha256, old_calibration_revision_id: old.calibration_revision_id, old_calibration_revision_sha256: old.calibration_revision_sha256, new_producer_id: next.producer_id, new_generation_id: next.generation_id, new_fence: next.fence, new_config_revision_id: next.config_revision_id, new_config_revision_sha256: next.config_revision_sha256, new_calibration_revision_id: next.calibration_revision_id, new_calibration_revision_sha256: next.calibration_revision_sha256 };
    });
    return `${JSON.stringify({ contract_version: 'bw07-staged-activation-v1', activation_id: activationId, node_id: nodeId, expires_at: expiresAt, assignments })}\n`;
  }
  function stagedProvisioning({ nodeId }) {
    const database = requireEnabled(); if (!isMachineId(nodeId)) throw domainError('SENSOR_STAGED_FETCH_INVALID', 'Node identity is invalid.');
    return tx(database, () => {
      assertIngestAvailable(database);
      const active = activeAssignments(database, nodeId); const staged = stagedAssignments(database, nodeId);
      const acks = database.prepare('SELECT producer_id,generation_id FROM sensor_staged_acknowledgments WHERE node_id=?').all(nodeId);
      let activationAuthorization = null;
      const completeScopes = staged.length > 0 && staged.length === active.length && staged.every((row, index) => row.terrarium_id === active[index].terrarium_id && row.label === active[index].label);
      if (completeScopes && staged.every(row => acks.some(ack => ack.producer_id === row.producer_id && ack.generation_id === row.generation_id))) {
        const existing = database.prepare('SELECT * FROM sensor_activation_authorizations WHERE node_id=? ORDER BY created_at_ms DESC LIMIT 1').get(nodeId);
        const currentSigner = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(nodeId);
        const existingPayload = existing && JSON.parse(existing.artifact);
        const currentSet = staged.map(row => [row.terrarium_id, row.label, row.producer_id, row.generation_id, row.fence]);
        const existingSet = existingPayload && existingPayload.assignments.map(row => [row.terrarium_id, row.label, row.new_producer_id, row.new_generation_id, row.new_fence]);
        if (existing && currentSigner && existing.signing_credential_id === currentSigner.credential_id && existing.expires_at > Math.floor(now() / 1000) && JSON.stringify(existingSet) === JSON.stringify(currentSet)) activationAuthorization = { artifact: existing.artifact, artifact_sha256: existing.artifact_sha256, signature: existing.signature, signing_credential_id: existing.signing_credential_id };
        else {
          if (typeof randomBytes !== 'function' || typeof signActivationAuthorization !== 'function') throw domainError('SENSOR_ACTIVATION_SIGNER_UNAVAILABLE', 'Activation authorization signer is unavailable.');
          const activationId = randomBytes(16).toString('hex'); const expiresAt = Math.floor(now() / 1000) + 900;
          const artifact = canonicalAuthorizationPayload(nodeId, active, staged, activationId, expiresAt); const artifactSha256 = hashRevisionPayload(artifact);
          const signed = signActivationAuthorization({ nodeId, contractVersion: 'bw07-staged-activation-v1', artifactSha256 });
          database.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)').run(activationId, nodeId, expiresAt, artifact, artifactSha256, signed.signature, signed.credentialId, now());
          activationAuthorization = { artifact, artifact_sha256: artifactSha256, signature: signed.signature, signing_credential_id: signed.credentialId };
        }
      }
      return { activeAssignments: active, stagedAssignments: staged, activationAuthorization };
    });
  }
  function assignmentProvisioned({ producerId, generationId }) {
    const database = requireEnabled();
    if (![producerId, generationId].every(isMachineId)) throw domainError('SENSOR_ASSIGNMENT_INVALID', 'Assignment identity is invalid.');
    return tx(database, () => Boolean(database.prepare(`SELECT 1 FROM sensor_provisioning_acknowledgments k JOIN sensor_producers p ON p.producer_id=k.producer_id JOIN sensor_generations g ON g.producer_id=k.producer_id AND g.generation_id=k.generation_id JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id WHERE k.producer_id=? AND k.generation_id=? AND g.state='active' AND g.purpose='capture' AND k.node_id=p.node_id AND k.terrarium_id=p.terrarium_id AND k.label=p.label AND k.fence=g.fence AND k.config_revision_id=r.config_revision_id AND k.calibration_revision_id=r.calibration_revision_id`).get(producerId, generationId)));
  }
  function registerCredentialMetadata({ credentialId, nodeId, state = 'pending', allowedTerrariumIds = [], rejectExisting = false }) {
    const database = requireEnabled();
    if (![credentialId, nodeId].every(value => typeof value === 'string' && MACHINE_ID.test(value)) || !['pending', 'active', 'overlap', 'revoked'].includes(state) || !Array.isArray(allowedTerrariumIds) || allowedTerrariumIds.some(value => typeof value !== 'string' || !value || [...value].length > 64) || new Set(allowedTerrariumIds).size !== allowedTerrariumIds.length) throw domainError('SENSOR_CREDENTIAL_INVALID', 'Credential metadata is invalid.');
    return tx(database, () => {
      const prior = database.prepare('SELECT node_id,state FROM sensor_node_credentials WHERE credential_id=?').get(credentialId);
      if (!rejectExisting && prior && prior.node_id === nodeId && prior.state === state) return { credentialId, nodeId, state, allowedTerrariumIds: [...allowedTerrariumIds] };
      try { database.prepare('INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms) VALUES (?,?,?,?)').run(credentialId, nodeId, state, now()); } catch (error) {
        if (error.code === 'SQLITE_CONSTRAINT_UNIQUE') throw domainError('SENSOR_CREDENTIAL_STATE_CONFLICT', 'Node already has a credential in this state.');
        throw error;
      }
      const insert = database.prepare('INSERT INTO sensor_credential_terrariums(credential_id,terrarium_id) VALUES (?,?)');
      for (const terrariumId of allowedTerrariumIds) insert.run(credentialId, terrariumId);
      return { credentialId, nodeId, state, allowedTerrariumIds: [...allowedTerrariumIds] };
    });
  }
  function enrollmentId() {
    if (typeof randomBytes !== 'function') throw domainError('SENSOR_CREDENTIAL_ENTROPY_UNAVAILABLE', 'Credential entropy is unavailable.');
    const id = randomBytes(16).toString('hex');
    if (!MACHINE_ID.test(id)) throw domainError('SENSOR_CREDENTIAL_ENTROPY_UNAVAILABLE', 'Credential entropy is unavailable.');
    return id;
  }
  function enrollNode({ allowedTerrariumIds = [] } = {}) {
    requireEnabled();
    const allowed = Array.isArray(allowedTerrariumIds) ? [...allowedTerrariumIds] : allowedTerrariumIds;
    if (!Array.isArray(allowed) || typeof validateTerrarium !== 'function' || allowed.some(id => !validateTerrarium(id))) throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
    if (typeof writeCredentialSecret !== 'function') throw domainError('SENSOR_CREDENTIAL_STORAGE_INSECURE', 'Credential storage is unavailable.');
    const nodeId = enrollmentId(); const credentialId = enrollmentId();
    const secret = randomBytes(32);
    if (!Buffer.isBuffer(secret) || secret.length !== 32) throw domainError('SENSOR_CREDENTIAL_ENTROPY_UNAVAILABLE', 'Credential entropy is unavailable.');
    writeCredentialSecret({ credentialId, secret });
    try {
      registerCredentialMetadata({ credentialId, nodeId, state: 'active', allowedTerrariumIds: allowed, rejectExisting: true });
    } catch (error) {
      if (typeof deleteCredentialSecret === 'function') { try { deleteCredentialSecret({ credentialId }); } catch (_cleanupError) { throw domainError('SENSOR_CREDENTIAL_CLEANUP_FAILED', 'Credential cleanup failed after enrollment failure.'); } }
      throw error;
    }
    return { nodeId, credentialId, allowedTerrariumIds: allowed, secret: secret.toString('base64url') };
  }
  function proof({ signed, body, lease }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    if (!signed || signed.generation_id !== 'proof' || signed.fence !== '0' || !isMachineId(signed.credential_id) || !isMachineId(signed.node_id) || !isMachineId(signed.batch_id) || typeof body !== 'object' || !body || !['prepare', 'prove'].includes(body.mode)) throw domainError('SENSOR_PROOF_INVALID', 'Credential proof is invalid.');
    if (body.mode === 'prepare') {
      if (typeof randomBytes !== 'function') throw domainError('SENSOR_PROOF_UNAVAILABLE', 'Credential proof entropy is unavailable.');
      return tx(database, () => {
        assertNodeAvailable(database, lease);
        const active = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='active'").get(signed.credential_id, signed.node_id);
        if (!active || typeof body.pending_credential_id !== 'string' || !MACHINE_ID.test(body.pending_credential_id)) throw domainError('SENSOR_PROOF_UNAUTHORIZED', 'Credential proof is unauthorized.');
        const pending = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='pending'").get(body.pending_credential_id, signed.node_id);
        if (!pending) throw domainError('SENSOR_PROOF_UNAUTHORIZED', 'Credential proof is unauthorized.');
        const challenge = randomBytes(32).toString('hex');
        if (!NONCE.test(challenge)) throw domainError('SENSOR_PROOF_UNAVAILABLE', 'Credential proof entropy is unavailable.');
        const createdAt = now(); const expiresAt = createdAt + 30000;
        database.prepare('INSERT INTO sensor_credential_proofs(proof_id,node_id,active_credential_id,pending_credential_id,challenge,created_at_ms,expires_at_ms) VALUES (?,?,?,?,?,?,?)').run(signed.batch_id, signed.node_id, active.credential_id, pending.credential_id, challenge, createdAt, expiresAt);
        return { challenge, expires_at: Math.floor(expiresAt / 1000), mode: 'prepare', pending_credential_id: pending.credential_id, proof_id: signed.batch_id };
      });
    }
    return tx(database, () => {
      assertNodeAvailable(database, lease);
      const row = database.prepare('SELECT * FROM sensor_credential_proofs WHERE proof_id=? AND node_id=? AND consumed_at_ms IS NULL').get(signed.batch_id, signed.node_id);
      const proofTime = now();
      const active = row && database.prepare("SELECT 1 FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='active'").get(row.active_credential_id, signed.node_id);
      const pending = row && database.prepare("SELECT 1 FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='pending'").get(signed.credential_id, signed.node_id);
      if (!row || !active || !pending || row.expires_at_ms < proofTime || !isNonce(body.challenge) || row.challenge !== body.challenge || body.proof_id !== signed.batch_id || row.pending_credential_id !== signed.credential_id) throw domainError('SENSOR_PROOF_INVALID', 'Credential proof is invalid.');
      const consumed = database.prepare('UPDATE sensor_credential_proofs SET consumed_at_ms=? WHERE proof_id=? AND consumed_at_ms IS NULL AND expires_at_ms>=?').run(proofTime, signed.batch_id, proofTime).changes;
      if (consumed !== 1) throw domainError('SENSOR_PROOF_INVALID', 'Credential proof is invalid.');
      return { mode: 'prove', pending_credential_id: signed.credential_id, proof_id: signed.batch_id, proven: true };
    });
  }
  function authorizeCredential({ credentialId, nodeId, route, terrariumId, lease }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    const states = ROUTE_STATES[route];
    if (!isMachineId(credentialId) || !isMachineId(nodeId) || !states || (terrariumId !== undefined && (typeof terrariumId !== 'string' || !terrariumId || [...terrariumId].length > 64))) throw domainError('SENSOR_CREDENTIAL_INVALID', 'Credential authorization input is invalid.');
    const row = database.prepare(`SELECT credential_id,node_id,state FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state IN (${states.map(() => '?').join(',')})`).get(credentialId, nodeId, ...states);
    if (!row) throw domainError('SENSOR_CREDENTIAL_UNAUTHORIZED', 'Credential is not authorized.');
    if (terrariumId !== undefined && !database.prepare('SELECT 1 FROM sensor_credential_terrariums WHERE credential_id=? AND terrarium_id=?').get(credentialId, terrariumId)) throw domainError('SENSOR_CREDENTIAL_TERRARIUM_UNAUTHORIZED', 'Credential is not authorized for this terrarium.');
    return { credentialId: row.credential_id, nodeId: row.node_id, state: row.state };
  }
  function validateNonceClaim({ credentialId, nodeId, nonce, expiresAtMs }, timestamp) {
    if (!isMachineId(credentialId) || !isMachineId(nodeId) || !isNonce(nonce) || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < timestamp) throw domainError('SENSOR_AUTH_NONCE_INVALID', 'Nonce claim is invalid.');
  }
  function insertNonceClaim(database, { credentialId, nonce, expiresAtMs }, timestamp) {
    database.prepare('DELETE FROM sensor_credential_nonces WHERE expires_at_ms<?').run(timestamp);
    try { database.prepare('INSERT INTO sensor_credential_nonces(credential_id,nonce,expires_at_ms) VALUES (?,?,?)').run(credentialId, nonce, expiresAtMs); } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE') throw domainError('SENSOR_AUTH_NONCE_REPLAY', 'Nonce has already been used.');
      throw error;
    }
    return { credentialId, nonce, expiresAtMs };
  }
  // Called immediately after a valid HMAC, before parsing proof semantics. Any credential state
  // accepted by a node route may consume its credential-scoped nonce; revoked and wrong-node
  // credentials still fail closed. Route-specific state checks remain in authorizeCredential/proof.
  function claimAuthenticatedNonce({ credentialId, nodeId, nonce, expiresAtMs, timestampSeconds, lease }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    const timestamp = now();
    const requestTimestamp = Number.isSafeInteger(timestampSeconds) ? timestampSeconds * 1000 : timestamp;
    validateNonceClaim({ credentialId, nodeId, nonce, expiresAtMs }, timestamp);
    if (requestTimestamp + NONCE_RETENTION_MS > expiresAtMs) throw domainError('SENSOR_AUTH_NONCE_INVALID', 'Nonce claim does not cover request freshness.');
    return tx(database, () => {
      assertNodeAvailable(database, lease);
      const credential = database.prepare("SELECT state FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state!='revoked'").get(credentialId, nodeId);
      if (!credential) throw domainError('SENSOR_CREDENTIAL_UNAUTHORIZED', 'Credential is not authorized.');
      return insertNonceClaim(database, { credentialId, nonce, expiresAtMs }, timestamp);
    });
  }
  function claimNonce({ credentialId, nodeId, nonce, expiresAtMs, timestampSeconds, route, terrariumId, lease }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    const timestamp = now();
    validateNonceClaim({ credentialId, nodeId, nonce, expiresAtMs }, timestamp);
    const requestTimestamp = Number.isSafeInteger(timestampSeconds) ? timestampSeconds * 1000 : timestamp;
    if (requestTimestamp + NONCE_RETENTION_MS > expiresAtMs) throw domainError('SENSOR_AUTH_NONCE_INVALID', 'Nonce claim does not cover request freshness.');
    if (!ROUTE_STATES[route]) throw domainError('SENSOR_AUTH_NONCE_INVALID', 'Nonce claim is invalid.');
    return tx(database, () => {
      authorizeCredential({ credentialId, nodeId, route, terrariumId, lease });
      return insertNonceClaim(database, { credentialId, nonce, expiresAtMs }, timestamp);
    });
  }
  function assertIssuedAcknowledgedLineage(database, valid) {
    for (const [table, key] of [['sensor_config_revisions', 'config_revision_id'], ['sensor_calibration_revisions', 'calibration_revision_id']]) for (const revisionId of new Set(valid.events.map(event => event[key]))) if (!database.prepare(`SELECT 1 FROM ${table} WHERE revision_id=? AND terrarium_id=? AND label=?`).get(revisionId, valid.terrariumId, valid.label)) throw domainError('SENSOR_BATCH_REVISION_SCOPE', 'Event revision does not belong to this series.');
    const lineage = database.prepare(`SELECT r.config_revision_id,r.calibration_revision_id FROM sensor_generation_revisions r JOIN sensor_provisioning_acknowledgments a ON a.producer_id=r.producer_id AND a.generation_id=r.generation_id AND a.config_revision_id=r.config_revision_id AND a.calibration_revision_id=r.calibration_revision_id WHERE r.producer_id=? AND r.generation_id=? AND a.node_id=? AND a.terrarium_id=? AND a.label=? AND a.fence=?`).get(valid.producerId, valid.generationId, valid.nodeId, valid.terrariumId, valid.label, valid.fence);
    if (!lineage || valid.events.some(event => event.config_revision_id !== lineage.config_revision_id || event.calibration_revision_id !== lineage.calibration_revision_id)) throw domainError('SENSOR_BATCH_REVISION_LINEAGE', 'Event revisions do not match acknowledged generation lineage.');
  }
  function assertStoredEventCompatibility(database, valid) {
    for (const event of valid.events) {
      const existing = database.prepare('SELECT /* physical-authority: ingest idempotence */ payload_hash FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence=?').get(valid.producerId, valid.generationId, event.sequence);
      if (existing) {
        if (existing.payload_hash !== event.payloadHash) throw domainError('SENSOR_BATCH_CONFLICT', 'Event identity conflicts with canonical history.');
        continue;
      }
      if (database.prepare('SELECT 1 FROM sensor_gap_markers WHERE producer_id=? AND generation_id=? AND sequence<=? AND range_end>=?').get(valid.producerId, valid.generationId, event.sequence, event.sequence)) throw domainError('SENSOR_BATCH_GAP_CONFLICT', 'Event overlaps a durable gap marker.');
      if (event.event_type === 'gap_marker' && database.prepare('SELECT /* physical-authority: ingest gap conflict */ 1 FROM sensor_events WHERE producer_id=? AND generation_id=? AND sequence BETWEEN ? AND ?').get(valid.producerId, valid.generationId, event.sequence, event.rangeEnd)) throw domainError('SENSOR_BATCH_GAP_CONFLICT', 'Gap marker overlaps durable telemetry.');
    }
  }
  function authorizeGeneration(database, valid, deferred = false) {
    if (typeof authorizeAssignmentInTransaction === 'function') return authorizeAssignmentInTransaction(database, valid);
    const generation = database.prepare(`SELECT g.fence,g.state,p.node_id,p.terrarium_id,p.label FROM sensor_generations g JOIN sensor_producers p ON p.producer_id=g.producer_id WHERE g.producer_id=? AND g.generation_id=? AND g.purpose='capture'`).get(valid.producerId, valid.generationId);
    if (!generation || generation.state !== 'active' || generation.fence !== valid.fence) throw domainError(deferred ? 'SENSOR_BATCH_UNAUTHORIZED' : 'SENSOR_FENCE_STALE', deferred ? 'Batch generation is not authorized.' : 'Producer generation is not active.');
    if (generation.node_id !== valid.nodeId || generation.terrarium_id !== valid.terrariumId || generation.label !== valid.label) throw domainError('SENSOR_BATCH_UNAUTHORIZED', 'Batch scope is not authorized.');
    return generation;
  }
  function validateDeferredBatch({ batch, credentialId, nodeId, lease, signed }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    // The caller's authenticated node and the signed envelope are the same identity, and the body
    // must restate it: binding all three here is what stops a valid credential from submitting a
    // batch attributed to another node, so a later re-check against `valid.nodeId` is redundant.
    if (!signed || signed.node_id !== nodeId || batch.batch_id !== signed.batch_id || batch.node_id !== signed.node_id || batch.generation_id !== signed.generation_id || String(batch.fence) !== signed.fence) throw domainError('SENSOR_BATCH_UNAUTHORIZED', 'Batch does not match its authenticated envelope.');
    const valid = validateBatch(batch, hashPayload);
    for (const value of [valid.batchId, valid.nodeId, valid.producerId, valid.generationId]) if (!MACHINE_ID.test(value)) throw domainError('SENSOR_BATCH_UNAUTHORIZED', 'Batch machine identifier is invalid.');
    const credential = authorizeCredential({ credentialId, nodeId, route: 'batch', terrariumId: valid.terrariumId, lease });
    authorizeGeneration(database, valid, true);
    if (typeof authorizeAssignmentInTransaction !== 'function') assertIssuedAcknowledgedLineage(database, valid);
    assertStoredEventCompatibility(database, valid);
    return { ...valid, credential, deferred: true };
  }
  function resolveProofSigningCredential({ proofId, nodeId, lease }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    if (!isMachineId(proofId) || !isMachineId(nodeId)) throw domainError('SENSOR_PROOF_SIGNER_INVALID', 'Proof signer lookup is invalid.');
    const row = database.prepare("SELECT p.active_credential_id FROM sensor_credential_proofs p JOIN sensor_node_credentials c ON c.credential_id=p.active_credential_id AND c.node_id=p.node_id AND c.state='active' WHERE p.proof_id=? AND p.node_id=?").get(proofId, nodeId);
    if (!row) throw domainError('SENSOR_PROOF_SIGNER_UNAVAILABLE', 'Proof response signer is unavailable.');
    return { proofId, nodeId, credentialId: row.active_credential_id };
  }
  function resolveProvisioningSigningCredential({ nodeId, lease }) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    if (!isMachineId(nodeId)) throw domainError('SENSOR_PROVISIONING_SIGNER_INVALID', 'Provisioning signer lookup is invalid.');
    const row = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(nodeId);
    if (!row) throw domainError('SENSOR_PROVISIONING_SIGNER_UNAVAILABLE', 'Provisioning response signer is unavailable.');
    return { nodeId, credentialId: row.credential_id };
  }
  function activatePendingCredential({ pendingCredentialId, nodeId }) {
    const database = requireEnabled();
    return tx(database, () => {
      const pending = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='pending'").get(pendingCredentialId, nodeId);
      if (!pending || !database.prepare('SELECT 1 FROM sensor_credential_proofs WHERE node_id=? AND pending_credential_id=? AND consumed_at_ms IS NOT NULL').get(nodeId, pendingCredentialId)) throw domainError('SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED', 'Credential has not completed proof.');
      const active = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE node_id=? AND state='active'").get(nodeId);
      if (!active) throw domainError('SENSOR_CREDENTIAL_ACTIVATION_UNAUTHORIZED', 'Current active credential is unavailable.');
      try { database.prepare("UPDATE sensor_node_credentials SET state='overlap' WHERE credential_id=? AND node_id=? AND state='active'").run(active.credential_id, nodeId); } catch (error) { translatePinnedCredentialError(error); }
      database.prepare("UPDATE sensor_node_credentials SET state='active' WHERE credential_id=? AND node_id=? AND state='pending'").run(pendingCredentialId, nodeId);
      return { nodeId, credentialId: pendingCredentialId, previousCredentialId: active.credential_id, state: 'active' };
    });
  }
  function revokeCredential({ credentialId, nodeId }) {
    const database = requireEnabled();
    return tx(database, () => {
      let changed; try { changed = database.prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id=? AND node_id=? AND state IN ('active','overlap','pending')").run(now(), credentialId, nodeId).changes; } catch (error) { translatePinnedCredentialError(error); }
      if (changed !== 1) throw domainError('SENSOR_CREDENTIAL_NOT_FOUND', 'Credential is unavailable.');
      return { credentialId, nodeId, state: 'revoked' };
    });
  }
  function finalizeCredential({ credentialId, nodeId }) {
    const database = requireEnabled();
    const hasV8Finalization = database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_assignment_credential_finalizations'").get();
    if (!hasV8Finalization) return revokeCredential({ credentialId, nodeId });
    const state = tx(database, () => {
      const row = database.prepare('SELECT state FROM sensor_node_credentials WHERE credential_id=? AND node_id=?').get(credentialId, nodeId);
      if (!row) throw domainError('SENSOR_CREDENTIAL_NOT_FOUND', 'Credential is unavailable.');
      if (database.prepare('SELECT 1 FROM sensor_assignment_credential_finalizations WHERE credential_id=? AND node_id=?').get(credentialId, nodeId)) return 'finalized';
      if (database.prepare("SELECT 1 FROM sensor_assignment_operations WHERE pinned_credential_id=? AND phase IN ('published','acknowledged','switched')").get(credentialId)) throw domainError('SENSOR_CREDENTIAL_PINNED', 'Credential is pinned by an unresolved assignment.');
      if (row.state !== 'revoked') {
        const changed = database.prepare("UPDATE sensor_node_credentials SET state='revoked',revoked_at_ms=? WHERE credential_id=? AND node_id=? AND state IN ('active','overlap','pending')").run(now(), credentialId, nodeId).changes;
        if (changed !== 1) throw domainError('SENSOR_CREDENTIAL_NOT_FOUND', 'Credential is unavailable.');
      }
      return 'revoked';
    });
    if (state === 'finalized') return { credentialId, nodeId, state };
    if (typeof deleteCredentialSecret !== 'function') throw domainError('SENSOR_CREDENTIAL_DELETE_INCOMPLETE', 'Credential was revoked but secret deletion is unavailable.');
    try { deleteCredentialSecret({ credentialId }); } catch (cause) { throw Object.assign(domainError('SENSOR_CREDENTIAL_DELETE_INCOMPLETE', 'Credential was revoked but its secret could not be deleted.'), { cause }); }
    tx(database, () => {
      const row = database.prepare("SELECT state FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='revoked'").get(credentialId, nodeId);
      if (!row) throw domainError('SENSOR_CREDENTIAL_NOT_FOUND', 'Credential is unavailable.');
      if (!database.prepare('SELECT 1 FROM sensor_assignment_credential_finalizations WHERE credential_id=?').get(credentialId)) database.prepare('INSERT INTO sensor_assignment_credential_finalizations(credential_id,node_id,finalized_at_ms) VALUES (?,?,?)').run(credentialId, nodeId, now());
    });
    return { credentialId, nodeId, state: 'finalized' };
  }
  function abortPendingCredential({ credentialId, nodeId }) {
    const database = requireEnabled();
    const result = tx(database, () => {
      const changed = database.prepare("DELETE FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='pending'").run(credentialId, nodeId).changes;
      if (changed !== 1) throw domainError('SENSOR_CREDENTIAL_ABORT_INVALID', 'Pending credential is unavailable.');
      return { credentialId, nodeId, aborted: true };
    });
    if (typeof deleteCredentialSecret === 'function') {
      try { deleteCredentialSecret({ credentialId }); } catch (error) { throw Object.assign(domainError('SENSOR_CREDENTIAL_ABORT_INCOMPLETE', 'Pending credential metadata was removed but its secret could not be deleted.'), { cause: error }); }
    }
    return result;
  }
  function ingest(batch, lease) {
    const database = requireEnabled();
    assertNodeAvailable(database, lease);
    const valid = validateBatch(batch, hashPayload);
    return tx(database, () => {
      assertNodeAvailable(database, lease);
      authorizeGeneration(database, valid);
      if (typeof authorizeAssignmentInTransaction !== 'function') assertIssuedAcknowledgedLineage(database, valid);
      assertStoredEventCompatibility(database, valid);
      for (const event of valid.events) {
        const result = database.prepare(`INSERT OR IGNORE INTO sensor_events(producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(valid.producerId, valid.generationId, event.sequence, event.payloadHash, event.event_type, valid.terrariumId, valid.label, event.config_revision_id, event.calibration_revision_id, event.observed_at_utc, event.original_timestamp, event.source_timezone, new Date(now()).toISOString(), event.raw_value ?? null, event.raw_unit ?? null, event.calibrated_value ?? null, event.calibrated_unit ?? null, event.heater_state ?? null, event.heater_reason ?? null);
        if (result.changes && event.event_type === 'gap_marker') database.prepare('INSERT INTO sensor_gap_markers(producer_id,generation_id,sequence,range_end,reason) VALUES (?,?,?,?,?)').run(valid.producerId, valid.generationId, event.sequence, event.rangeEnd, event.gap_reason);
      }
      const rows = database.prepare(`SELECT /* physical-authority: ingest acknowledgment */ e.sequence,e.event_type,COALESCE(g.range_end,e.sequence) AS range_end FROM sensor_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence) WHERE e.producer_id=? AND e.generation_id=? ORDER BY e.sequence`).all(valid.producerId, valid.generationId);
      return { acknowledged: true, committedThroughSequence: contiguousSequence(rows) };
    });
  }
  function beginMaintenance({ operationId, owner, type, scope, recoveryMetadata = null, includeStartIdentity = false }) {
    if (recoveryMetadata !== null && typeof recoveryMetadata !== 'string') {
      throw domainError('SENSOR_COORDINATOR_METADATA_INVALID', 'Recovery metadata must be a string or null.');
    }
    const database = requireEnabled();
    return tx(database, () => {
      const current = coordinator(database);
      if (current) throw domainError('SENSOR_COORDINATOR_BUSY', 'Writer coordinator is busy.', true);
      const timestamp = now();
      if (includeStartIdentity === true) {
        if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
          throw domainError('SENSOR_COORDINATOR_CLOCK_INVALID', 'Writer coordinator clock must be a non-negative safe integer.');
        }
      }
      database.prepare("INSERT INTO sensor_writer_coordinator(singleton,operation_id,owner,type,scope,phase,started_at_ms,heartbeat_at_ms,recovery_metadata) VALUES (1,?,?,?,?, 'draining',?,?,?)").run(operationId, owner, type, scope, timestamp, timestamp, recoveryMetadata);
      const result = { operationId, phase: 'draining' };
      if (includeStartIdentity === true) {
        result.startedAtMs = timestamp;
      }
      return result;
    });
  }
  function holdMaintenance(operationId) {
    const database = requireEnabled();
    // Admission is already closed by the coordinator row, but work admitted before that row existed
    // may still be running. Refuse to hold the scope until it has drained, so a restore or import
    // never mutates canonical history alongside an in-flight ingest.
    if (admitted > 0) throw domainError('SENSOR_COORDINATOR_DRAINING', 'Accepted writes have not drained.', true);
    const changed = database.prepare("UPDATE sensor_writer_coordinator SET phase='held',heartbeat_at_ms=? WHERE singleton=1 AND operation_id=?").run(now(), operationId).changes;
    if (changed !== 1) throw domainError('SENSOR_COORDINATOR_OWNERSHIP', 'Writer coordinator ownership mismatch.');
    return { operationId, phase: 'held' };
  }
  function heartbeat(operationId) {
    const database = requireEnabled();
    const changed = database.prepare('UPDATE sensor_writer_coordinator SET heartbeat_at_ms=? WHERE singleton=1 AND operation_id=?').run(now(), operationId).changes;
    if (changed !== 1) throw domainError('SENSOR_COORDINATOR_OWNERSHIP', 'Writer coordinator ownership mismatch.');
  }
  function releaseMaintenance(operationId) {
    const database = requireEnabled();
    const changed = database.prepare('DELETE FROM sensor_writer_coordinator WHERE singleton=1 AND operation_id=?').run(operationId).changes;
    if (changed !== 1) throw domainError('SENSOR_COORDINATOR_OWNERSHIP', 'Writer coordinator ownership mismatch.');
  }
  function recoverStale({ operationId, owner }) {
    const database = requireEnabled();
    const lock = coordinator(database);
    if (!lock || now() - lock.heartbeat_at_ms <= staleAfterMs) throw domainError('SENSOR_COORDINATOR_NOT_STALE', 'Writer coordinator is not stale.');
    const changed = database.prepare("UPDATE sensor_writer_coordinator SET operation_id=?,owner=?,phase='blocked',heartbeat_at_ms=?,recovery_metadata=? WHERE singleton=1 AND operation_id=? AND owner=? AND heartbeat_at_ms=?").run(operationId, owner, now(), JSON.stringify({ recoveredFrom: lock.operation_id, observedHeartbeat: lock.heartbeat_at_ms, reason: 'unknown_commit_state' }), lock.operation_id, lock.owner, lock.heartbeat_at_ms).changes;
    if (changed !== 1) throw domainError('SENSOR_COORDINATOR_RECOVERY_RACE', 'Writer coordinator changed during recovery.', true);
    return { operationId, recoveredFrom: lock.operation_id, phase: 'blocked' };
  }
  function historyNotReady(message) {
    const error = domainError('SENSOR_HISTORY_NOT_READY', message, true);
    error.statusCode = 503;
    return error;
  }
  function assertHistoryReadReady() {
    let database;
    try { database = requireEnabled(); } catch (error) {
      if (error && error.code === 'SENSOR_AUTHORITY_DISABLED') throw historyNotReady('Sensor authority is disabled.');
      throw error;
    }
    const lock = coordinator(database);
    if (lock) throw historyNotReady('Sensor history read authority is in maintenance.');
    const operations = database.prepare('SELECT DISTINCT operation_id FROM sensor_migration_checkpoints').all();
    if (operations.length !== 1) throw historyNotReady('A single completed migration operation is required.');
    const operationId = operations[0].operation_id;
    const phases = ['premap-retired', 'epoch-transitioned', 'pre-apply', 'import-complete', 'gate3c-verified'];
    const roles = [[null, 'prefence_rehearsal'], ['premap-retired', 'prefence_rehearsal'], ['epoch-transitioned', 'postfence_final'], ['pre-apply', 'postfence_final'], ['import-complete', 'gate3c_verification']];
    const checkpoints = database.prepare('SELECT * FROM sensor_migration_checkpoints WHERE operation_id=? ORDER BY rowid').all(operationId);
    if (checkpoints.length !== 5 || checkpoints.some((row, index) => row.phase !== phases[index] || row.parent_phase !== roles[index][0] || row.artifact_role !== roles[index][1])) throw historyNotReady('Migration checkpoints are not the exact completed five-phase graph.');
    const complete = checkpoints[3]; const verified = checkpoints[4];
    if (!HEX64.test(verified.verification_root_sha256 || '')) throw historyNotReady('Gate verification root is invalid.');
    const mutable = new Set(['rowid', 'phase', 'parent_phase', 'artifact_role', 'verification_root_sha256', 'committed_at_ms']);
    if (Object.keys(complete).some(column => !mutable.has(column) && complete[column] !== verified[column])) throw historyNotReady('Import and gate identities differ.');
    const activation = database.prepare('SELECT producer_id,generation_id,final_sequence FROM sensor_activation_old_watermarks WHERE activation_id=? ORDER BY producer_id,generation_id').all(complete.activation_id);
    const epoch = database.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='epoch-transitioned' ORDER BY producer_id,generation_id").all(operationId);
    const gate = database.prepare("SELECT producer_id,generation_id,final_sequence FROM sensor_migration_checkpoint_watermarks WHERE operation_id=? AND phase='gate3c-verified' ORDER BY producer_id,generation_id").all(operationId);
    if (activation.length !== 8 || epoch.length !== 8 || gate.length !== 8 || JSON.stringify(activation) !== JSON.stringify(epoch) || JSON.stringify(activation) !== JSON.stringify(gate)) throw historyNotReady('Migration watermarks are not the exact eight-row set.');
    return database;
  }
  function utcInstant(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return null;
    const date = new Date(value); return Number.isFinite(date.getTime()) && date.toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z')) ? date : null;
  }
  function listEvents({ terrariumId, from, to, limit = 1000, cursor = null }) {
    const database = assertHistoryReadReady();
    if (typeof terrariumId !== 'string' || !terrariumId) throw domainError('SENSOR_TERRARIUM_REQUIRED', 'Explicit terrarium id is required.');
    if (typeof validateTerrarium !== 'function' || !validateTerrarium(terrariumId)) throw domainError('SENSOR_TERRARIUM_UNKNOWN', 'Unknown terrarium id.');
    if (!database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=?').get(terrariumId)) return { rows: [], nextCursor: null };
    const start = utcInstant(from); const end = utcInstant(to);
    if (!start || !end || end <= start || end - start > 366 * 86400000) throw domainError('SENSOR_QUERY_RANGE_INVALID', 'Query range is invalid.');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query pagination is invalid.');
    let cursorAt = start.toISOString(); let cursorRowid = -1;
    if (cursor !== null) {
      if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor) || JSON.stringify(Object.keys(cursor)) !== JSON.stringify(['observedAtUtc', 'rowid'])) throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
      const observed = utcInstant(cursor.observedAtUtc);
      if (!observed || !Number.isSafeInteger(cursor.rowid) || cursor.rowid < 0) throw domainError('SENSOR_QUERY_PAGE_INVALID', 'Query cursor is invalid.');
      cursorAt = observed.toISOString(); cursorRowid = cursor.rowid;
    }
    const canonicalRows = database.prepare('SELECT e.event_rowid AS rowid,e.*,g.range_end AS gap_range_end,g.reason AS gap_reason FROM sensor_canonical_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence) WHERE e.terrarium_id=? AND e.observed_at_utc>=? AND e.observed_at_utc<? AND (e.observed_at_utc>? OR (e.observed_at_utc=? AND e.event_rowid>?)) ORDER BY e.observed_at_utc,e.event_rowid LIMIT ?').all(terrariumId, start.toISOString(), end.toISOString(), cursorAt, cursorAt, cursorRowid, limit + 1);
    const hasMore = canonicalRows.length > limit; const rows = canonicalRows.slice(0, limit).map(({ event_rowid: _eventRowid, ...row }) => row);
    const last = rows[rows.length - 1];
    return { rows, nextCursor: hasMore && last ? { observedAtUtc: last.observed_at_utc, rowid: last.rowid } : null };
  }
  function historyPresence({ probes }) {
    const database = assertHistoryReadReady();
    if (!Array.isArray(probes) || probes.length > 8) throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', 'At most eight probes are allowed.');
    const seenChannels = new Set(); const seenScopes = new Set();
    const normalized = probes.map((probe, index) => {
      if (!probe || typeof probe !== 'object' || Array.isArray(probe) || !Number.isSafeInteger(probe.channel) || probe.channel < 0 || probe.channel > 7) throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', `Probe ${index} is invalid.`);
      const terrarium = typeof probe.terrarium === 'string' ? probe.terrarium.trim() : '';
      const label = typeof probe.label === 'string' ? probe.label.trim() : '';
      if (!terrarium || !label || (terrarium !== referenceZoneId && (typeof validateTerrarium !== 'function' || !validateTerrarium(terrarium)))) throw domainError(terrarium ? 'SENSOR_TERRARIUM_UNKNOWN' : 'SENSOR_HISTORY_PRESENCE_INPUT_INVALID', `Probe ${index} has an invalid terrarium or label.`);
      const scope = `${terrarium}\u0000${label}`;
      if (seenChannels.has(probe.channel) || seenScopes.has(scope)) throw domainError('SENSOR_HISTORY_PRESENCE_INPUT_INVALID', 'Probe channels and scopes must be unique.');
      seenChannels.add(probe.channel); seenScopes.add(scope);
      // sequence is the deterministic, index-supported tie-break for a producer scope;
      // event_rowid would make SQLite sort the matching rows outside the scope-time index.
      const row = database.prepare('SELECT observed_at_utc FROM sensor_canonical_events WHERE terrarium_id=? AND label=? AND event_type=\'reading\' ORDER BY observed_at_utc DESC, sequence DESC LIMIT 1').get(terrarium, label);
      return { ...probe, terrarium, label, has_history: !!row, last: row ? row.observed_at_utc : null };
    });
    return { probes: normalized };
  }
  function deliveryProgress() {
    const database = requireEnabled();
    const physicalEventCount = database.prepare('SELECT /* physical-authority: progress count */ COUNT(*) AS count FROM sensor_events').get().count;
    const canonicalEventCount = database.prepare('SELECT COUNT(*) AS count FROM sensor_canonical_events').get().count;
    const excludedEventCount = database.prepare('SELECT COUNT(*) AS count FROM sensor_migration_premap_exclusions').get().count;
    const assignments = database.prepare("SELECT p.producer_id,p.node_id,p.terrarium_id,p.label,g.generation_id,g.fence FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id AND g.state='active' AND g.purpose='capture' ORDER BY p.terrarium_id,p.label").all();
    return { physical_event_count: physicalEventCount, canonical_event_count: canonicalEventCount, excluded_event_count: excludedEventCount, assignments: assignments.map(assignment => {
      const rows = database.prepare('SELECT /* physical-authority: delivery continuity */ e.sequence,e.event_type,COALESCE(g.range_end,e.sequence) AS range_end FROM sensor_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence) WHERE e.producer_id=? AND e.generation_id=? ORDER BY e.sequence').all(assignment.producer_id, assignment.generation_id);
      return { producer_id: assignment.producer_id, node_id: assignment.node_id, terrarium_id: assignment.terrarium_id, label: assignment.label, generation_id: assignment.generation_id, fence: assignment.fence, committed_through_sequence: contiguousSequence(rows), latest_sequence: rows.length ? rows[rows.length - 1].sequence : null, latest_event_type: rows.length ? rows[rows.length - 1].event_type : null };
    }) };
  }
  function health() {
    const database = open();
    if (!database) return { enabled: false };
    const counts = database.prepare(`SELECT /* physical-authority: health telemetry */ COUNT(*) AS events,SUM(event_type='gap_marker') AS gaps,MAX(received_at_utc) AS latest FROM sensor_events`).get();
    const canonical = database.prepare('SELECT COUNT(*) AS count FROM sensor_canonical_events').get().count;
    const excluded = database.prepare('SELECT COUNT(*) AS count FROM sensor_migration_premap_exclusions').get().count;
    const lock = coordinator(database);
    return { enabled: true, events: counts.events, gaps: counts.gaps || 0, physical_event_count: counts.events, canonical_event_count: canonical, excluded_event_count: excluded, latestReceivedAt: counts.latest, lagMs: counts.latest ? Math.max(0, now() - Date.parse(counts.latest)) : null, maintenance: lock ? { operationId: lock.operation_id, phase: lock.phase, scope: lock.scope } : null };
  }
  function promoteStagedProvisioningAcknowledgments(database, assignments, nodeId, fallbackAcknowledgedAtMs) {
    const pending = [];
    for (const assignment of assignments) {
      const staged = database.prepare('SELECT * FROM sensor_staged_acknowledgments WHERE producer_id=? AND generation_id=?').get(assignment.new_producer_id, assignment.new_generation_id);
      if (!staged) throw domainError('SENSOR_TRANSITION_PROVISIONING_ACK_MISSING', 'Every new generation must have a staged provisioning acknowledgment.');
      if (staged.node_id !== nodeId || staged.terrarium_id !== assignment.terrarium_id || staged.label !== assignment.label || staged.fence !== assignment.new_fence || staged.config_revision_id !== assignment.new_config_revision_id || staged.calibration_revision_id !== assignment.new_calibration_revision_id) throw domainError('SENSOR_TRANSITION_PROVISIONING_ACK_CONFLICT', 'Staged provisioning acknowledgment does not exactly match the authorized new generation.');
      const active = database.prepare('SELECT * FROM sensor_provisioning_acknowledgments WHERE producer_id=? AND generation_id=?').get(assignment.new_producer_id, assignment.new_generation_id);
      if (!Number.isSafeInteger(staged.acknowledged_at_ms)) throw domainError('SENSOR_TRANSITION_PROVISIONING_ACK_INVALID', 'Staged provisioning acknowledgment timestamp is not a safe integer.');
      if (active) throw domainError('SENSOR_TRANSITION_PROVISIONING_ACK_CONFLICT', 'An active provisioning acknowledgment already exists on the first transition.');
      pending.push({ assignment, staged });
    }
    for (const { assignment, staged } of pending) database.prepare('INSERT INTO sensor_provisioning_acknowledgments(producer_id,generation_id,node_id,terrarium_id,label,fence,config_revision_id,calibration_revision_id,acknowledged_at_ms) VALUES (?,?,?,?,?,?,?,?,?)').run(assignment.new_producer_id, assignment.new_generation_id, staged.node_id, staged.terrarium_id, staged.label, staged.fence, staged.config_revision_id, staged.calibration_revision_id, staged.acknowledged_at_ms);
  }
  // PR3-1e: Dormant epoch-transition capability. Must be called within a caller-owned transaction
  // (database.inTransaction must be true). Never begins, commits, or rolls back its own transaction.
  // Must be wired only through the reviewed migration operator path; no route/startup/scheduler.
  function transitionEpochInTransaction({ operationId, receiptEnvelope }) {
    const database = requireEnabled();
    return executeTransitionEpochInTransaction({
      database,
      now,
      coordinator,
      readCredentialSecret,
      promoteStagedProvisioningAcknowledgments,
      operationId,
      receiptEnvelope
    });
  }
  return { close: ownership.close, open, enrollNode, registerProducer, stageGeneration, saveRevision, issueAssignmentRevisions, saveAndIssueAssignmentRevisions, listNodeAssignments, recordProvisioningAcknowledgment, recordStagedProvisioningAcknowledgment, stagedProvisioning, assignmentProvisioned, registerCredentialMetadata, authorizeCredential, claimAuthenticatedNonce, claimNonce, validateDeferredBatch, resolveProofSigningCredential, resolveProvisioningSigningCredential, activatePendingCredential, revokeCredential, finalizeCredential, abortPendingCredential, proof, ingest, admitIngest, verifyLease, admittedWrites, beginMaintenance, holdMaintenance, heartbeat, releaseMaintenance, recoverStale, assertHistoryReadReady, listEvents, historyPresence, deliveryProgress, health, transitionEpochInTransaction };
}

module.exports = { createSensorAuthorityService };
