'use strict';

const { canonicalBytes, exactKeys, sha256 } = require('../sensor-recovery-canonical-types');
const { canonicalOwnerInput, unwrapAndValidateArtifact } = require('../sensor-recovery-canonical-context');
const { ERROR_CODES, createR1Error } = require('./errors');

const PROOF_VERSION = 'bw07-r1-materialization-proof-v1';
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fail(message, status = 409) {
  throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, message, status);
}

function exactBytes(value, name) {
  if (!Buffer.isBuffer(value) || value.length === 0) fail(`${name} must be non-empty canonical bytes.`, 400);
  return value;
}

function identityCell(value) {
  if (value === null) return ['N'];
  if (Buffer.isBuffer(value)) return ['B', value.toString('hex')];
  if (typeof value === 'bigint') return ['I', value.toString(10)];
  if (typeof value === 'number' && Number.isInteger(value) && Number.isSafeInteger(value)) return ['I', String(value)];
  if (typeof value === 'number' && Number.isFinite(value)) {
    const bytes = Buffer.allocUnsafe(8);
    bytes.writeDoubleBE(value);
    return ['R', bytes.toString('hex')];
  }
  if (typeof value === 'string') return ['T', value];
  fail('R1 identity contains an unsupported SQLite value.');
}

function dataIdentitySha256(r1) {
  const tables = [
    ['sensor_producers', 'producer_id,node_id,terrarium_id,label,created_at_ms'],
    ['sensor_generations', 'producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms'],
    ['sensor_generation_revisions', 'producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms'],
    ['sensor_events', 'rowid,producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit,heater_state,heater_reason'],
    ['sensor_gap_markers', 'producer_id,generation_id,sequence,range_end,reason'],
    ['sensor_config_revisions', 'revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms'],
    ['sensor_calibration_revisions', 'revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms'],
    ['sensor_logical_series', 'series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version'],
    ['sensor_logical_memberships', 'series_id,producer_id,terrarium_id,recorded_label,reason,linked_at_ms'],
    ['sensor_logical_name_reservations', 'terrarium_id,name,series_id,reserved_at_ms'],
    ['sensor_logical_name_events', 'event_id,operation_id,series_id,prior_name,new_name,prior_version,new_version,request_sha256,created_at_ms,entry_sha256'],
    ['sensor_logical_purpose_requests', 'operation_id,series_id,base_purpose_version,purpose,request_blob,request_sha256,result,purpose_version,created_at_ms'],
    ['sensor_logical_purpose_events', 'event_id,operation_id,series_id,prior_purpose,new_purpose,prior_version,new_version,request_sha256,created_at_ms,entry_sha256'],
    ['sensor_logical_import_applications', 'document_sha256,operation_id,archive_version,result_blob,result_hash,applied_at_ms'],
    ['sensor_logical_rename_requests', 'operation_id,series_id,request_sha256,result,name,name_version,created_at_ms']
  ];
  const frame = [];
  for (const [table, fields] of tables) {
    const available = r1.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (!available) continue;
    const columns = fields.split(',');
    if (columns[0] === 'rowid') {
      frame.push([table, r1.prepare(`SELECT ${fields} FROM ${table} ORDER BY rowid`).all()
        .map(row => Object.entries(row).map(([column, value]) => [column, identityCell(value)]) )]);
    } else {
      frame.push([table, r1.prepare(`SELECT ${fields} FROM ${table} ORDER BY ${columns[0]}`).all()
        .map(row => Object.entries(row).map(([column, value]) => [column, identityCell(value)]) )]);
    }
  }
  return sha256(canonicalBytes(frame));
}

function validateSourceIdentity(sourceIdentity) {
  exactKeys(sourceIdentity, ['recoveryId', 'archiveSha256', 'dlaRootSha256', 'jobId'], 'verified_dla_source_identity');
  if (typeof sourceIdentity.recoveryId !== 'string' || !HEX32.test(sourceIdentity.recoveryId) ||
      typeof sourceIdentity.archiveSha256 !== 'string' || !HEX64.test(sourceIdentity.archiveSha256) ||
      typeof sourceIdentity.dlaRootSha256 !== 'string' || !HEX64.test(sourceIdentity.dlaRootSha256) ||
      typeof sourceIdentity.jobId !== 'string' || !UUID4.test(sourceIdentity.jobId)) {
    fail('Verified DLA source identity has invalid recovery, archive, DLA-root, or job identity.', 400);
  }
  return Object.freeze({
    recoveryId: sourceIdentity.recoveryId,
    archiveSha256: sourceIdentity.archiveSha256,
    dlaRootSha256: sourceIdentity.dlaRootSha256,
    jobId: sourceIdentity.jobId
  });
}

// sourceInput must be the verifier result after target-binding checks and streamed DLA-root
// recomputation; a root digest copied from Owner input is not a provenance source.
function recordRecoveryProvenance(r1, sourceInput) {
  if (!r1 || typeof r1.prepare !== 'function') fail('R1 database handle is required.', 400);
  const sourceIdentity = validateSourceIdentity(sourceInput);
  const encoded = canonicalBytes(sourceIdentity).toString('utf8');
  const sha = sha256(Buffer.from(encoded, 'utf8'));
  const ts = Date.now();
  if (!Number.isSafeInteger(ts) || ts < 0) fail('Source provenance timestamp is invalid.', 400);
  const existing = r1.prepare('SELECT provenance_blob,provenance_sha256 FROM sensor_recovery_provenance WHERE singleton=1').get();
  if (existing) {
    if (existing.provenance_blob !== encoded || existing.provenance_sha256 !== sha) fail('Validated source provenance is already pinned and cannot be changed.');
    return readRecoveryProvenance(r1);
  }
  r1.prepare('INSERT INTO sensor_recovery_provenance (singleton,provenance_blob,provenance_sha256,recovery_id,archive_sha256,dla_root_sha256,job_id,created_at_ms) VALUES (1,?,?,?,?,?,?,?)')
    .run(encoded, sha, sourceIdentity.recoveryId, sourceIdentity.archiveSha256, sourceIdentity.dlaRootSha256, sourceIdentity.jobId, ts);
  return readRecoveryProvenance(r1);
}

function readRecoveryProvenance(r1) {
  if (!r1 || typeof r1.prepare !== 'function') fail('R1 database handle is required.', 400);
  const row = r1.prepare('SELECT provenance_blob,provenance_sha256,recovery_id,archive_sha256,dla_root_sha256,job_id FROM sensor_recovery_provenance WHERE singleton=1').get();
  if (!row) fail('Validated source provenance is missing.', 409);
  const bytes = Buffer.from(row.provenance_blob, 'utf8');
  if (sha256(bytes) !== row.provenance_sha256) fail('Pinned source identity digest mismatch.');
  let raw;
  try { raw = JSON.parse(row.provenance_blob); } catch (_) { fail('Pinned source identity is malformed.'); }
  const sourceIdentity = validateSourceIdentity(raw);
  if (!canonicalBytes(sourceIdentity).equals(bytes) || sourceIdentity.recoveryId !== row.recovery_id ||
      sourceIdentity.archiveSha256 !== row.archive_sha256 || sourceIdentity.dlaRootSha256 !== row.dla_root_sha256 ||
      sourceIdentity.jobId !== row.job_id) fail('Pinned source identity differs from its immutable columns.');
  return sourceIdentity;
}

function assertRecoveryProvenance(r1, expected) {
  const actual = readRecoveryProvenance(r1);
  const wanted = validateSourceIdentity(expected);
  if (!canonicalBytes(actual).equals(canonicalBytes(wanted))) {
    fail('Expected recovery provenance does not match the persisted source identity.');
  }
  return actual;
}

function recordVerifiedMaterialization(r1, proof) {
  if (!r1 || typeof r1.prepare !== 'function') fail('R1 database handle is required.', 400);
  exactKeys(proof, ['sourceIdentity', 'now'], 'verified_materialization_proof');
  const sourceIdentity = validateSourceIdentity(proof.sourceIdentity);
  assertRecoveryProvenance(r1, sourceIdentity);
  const ts = typeof proof.now === 'function' ? proof.now() : Number(proof.now);
  if (!Number.isSafeInteger(ts) || ts < 0) fail('Materialization proof timestamp is invalid.', 400);
  const existing = r1.prepare('SELECT 1 FROM sensor_recovery_owner_input WHERE singleton=1').get();
  if (existing) {
    const prior = getVerifiedMaterializationIdentity(r1);
    return prior;
  }
  const materializationProof = {
    contract_version: PROOF_VERSION,
    recovery_id: sourceIdentity.recoveryId,
    archive_sha256: sourceIdentity.archiveSha256,
    dla_root_sha256: sourceIdentity.dlaRootSha256,
    job_id: sourceIdentity.jobId,
    r1_identity_sha256: dataIdentitySha256(r1)
  };
  const encoded = canonicalBytes(materializationProof).toString('utf8');
  const sha = sha256(Buffer.from(encoded, 'utf8'));
  r1.prepare(
    'INSERT INTO sensor_recovery_owner_input (singleton, owner_input_blob, owner_input_sha256, recovery_id, archive_sha256, dla_root_sha256, materialization_proof_blob, materialization_proof_sha256, created_at_ms) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('', '0'.repeat(64), sourceIdentity.recoveryId, sourceIdentity.archiveSha256, sourceIdentity.dlaRootSha256, encoded, sha, ts);
  return sourceIdentity;
}

function getVerifiedMaterializationIdentity(r1) {
  const sourceIdentity = readRecoveryProvenance(r1);
  const row = r1.prepare('SELECT owner_input_blob, recovery_id, archive_sha256, dla_root_sha256, materialization_proof_blob, materialization_proof_sha256 FROM sensor_recovery_owner_input WHERE singleton=1').get();
  if (!row) fail('Verified R1 materialization provenance is missing.', 409);
  const proofBytes = Buffer.from(row.materialization_proof_blob, 'utf8');
  if (sha256(proofBytes) !== row.materialization_proof_sha256) fail('Pinned materialization provenance digest mismatch.');
  let proof;
  try { proof = JSON.parse(row.materialization_proof_blob); } catch (_) { fail('Pinned materialization provenance is malformed.'); }
  exactKeys(proof, ['contract_version', 'recovery_id', 'archive_sha256', 'dla_root_sha256', 'job_id', 'r1_identity_sha256'], 'materialization_proof');
  if (proof.contract_version !== PROOF_VERSION || proof.recovery_id !== sourceIdentity.recoveryId ||
      proof.archive_sha256 !== sourceIdentity.archiveSha256 || proof.dla_root_sha256 !== sourceIdentity.dlaRootSha256 ||
      proof.job_id !== sourceIdentity.jobId ||
      sourceIdentity.recoveryId !== row.recovery_id ||
      sourceIdentity.archiveSha256 !== row.archive_sha256 || sourceIdentity.dlaRootSha256 !== row.dla_root_sha256 ||
      !HEX64.test(proof.r1_identity_sha256) || (!row.owner_input_blob && proof.r1_identity_sha256 !== dataIdentitySha256(r1))) {
    fail('Pinned materialization identity differs from its source proof or materialized R1 rows.');
  }
  return sourceIdentity;
}

function persistOwnerInput(r1, approved, ts) {
  const sourceIdentity = getVerifiedMaterializationIdentity(r1);
  const row = r1.prepare('SELECT owner_input_blob, owner_input_sha256 FROM sensor_recovery_owner_input WHERE singleton=1').get();
  if (sourceIdentity.recoveryId !== approved.value.recovery_id || sourceIdentity.archiveSha256 !== approved.value.archive_sha256 ||
      sourceIdentity.dlaRootSha256 !== approved.value.dla_root_sha256) {
    fail('Owner input roots or R1 data identity do not match verified materialization provenance.');
  }
  const ownerBytes = exactBytes(approved.bytes, 'Owner input');
  if (row.owner_input_blob && row.owner_input_blob !== ownerBytes.toString('utf8')) {
    fail('Owner input is already pinned and cannot be changed.');
  }
  if (row.owner_input_sha256 !== '0'.repeat(64) && row.owner_input_sha256 !== approved.sha256) fail('Pinned Owner input digest mismatch.');
  if (!row.owner_input_blob) {
    r1.prepare('UPDATE sensor_recovery_owner_input SET owner_input_blob=?, owner_input_sha256=? WHERE singleton=1')
      .run(ownerBytes.toString('utf8'), approved.sha256);
  }
  return row;
}

function recordExpectedPrefix(r1, dla) {
  if (!dla || typeof dla.prepare !== 'function') fail('Validated DLA handle is required to bind expected physical prefix identities.', 400);
  const rowid = 'event_rowid';
  const expected = dla.prepare(`SELECT ${rowid} AS event_rowid, producer_id, generation_id, sequence, payload_hash, event_type FROM sensor_events ORDER BY ${rowid}`).all();
  const actual = r1.prepare('SELECT rowid AS event_rowid, producer_id, generation_id, sequence, payload_hash, event_type FROM sensor_events ORDER BY rowid').all();
  if (expected.length !== actual.length) fail('Materialized R1 physical event count differs from validated DLA.');
  const insert = r1.prepare('INSERT INTO sensor_recovery_prefix_expected (producer_id,generation_id,sequence,payload_hash,event_type,event_rowid) VALUES (?,?,?,?,?,?)');
  for (let i = 0; i < expected.length; i += 1) {
    const source = expected[i];
    const target = actual[i];
    for (const key of ['event_rowid', 'producer_id', 'generation_id', 'sequence', 'payload_hash', 'event_type']) {
      if (source[key] !== target[key]) fail(`Materialized R1 event identity differs from validated DLA at ${key}.`);
    }
    const prior = r1.prepare('SELECT payload_hash,event_type,event_rowid FROM sensor_recovery_prefix_expected WHERE producer_id=? AND generation_id=? AND sequence=?')
      .get(source.producer_id, source.generation_id, source.sequence);
    if (prior) {
      if (prior.payload_hash !== source.payload_hash || prior.event_type !== source.event_type || prior.event_rowid !== source.event_rowid) fail('Expected prefix identity retry diverged.');
    } else {
      insert.run(source.producer_id, source.generation_id, source.sequence, source.payload_hash, source.event_type, source.event_rowid);
    }
  }
  return expected.length;
}

const LOGICAL_TABLES = Object.freeze([
  ['sensor_logical_series', 'series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms,purpose_version'],
  ['sensor_logical_memberships', 'series_id,producer_id,terrarium_id,recorded_label,reason,linked_at_ms'],
  ['sensor_logical_name_reservations', 'terrarium_id,name,series_id,reserved_at_ms'],
  ['sensor_logical_name_events', 'event_id,operation_id,series_id,prior_name,new_name,prior_version,new_version,request_sha256,created_at_ms,entry_sha256'],
  ['sensor_logical_purpose_requests', 'operation_id,series_id,base_purpose_version,purpose,request_blob,request_sha256,result,purpose_version,created_at_ms'],
  ['sensor_logical_purpose_events', 'event_id,operation_id,series_id,prior_purpose,new_purpose,prior_version,new_version,request_sha256,created_at_ms,entry_sha256'],
  ['sensor_logical_import_applications', 'document_sha256,operation_id,archive_version,result_blob,result_hash,applied_at_ms'],
  ['sensor_logical_rename_requests', 'operation_id,series_id,request_sha256,result,name,name_version,created_at_ms']
]);

function logicalRows(db, table, columns) {
  const first = columns.split(',')[0];
  return db.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${first}`).all();
}

function verifyLogicalMetadataParity(r1, dla) {
  if (!r1 || typeof r1.prepare !== 'function' || !dla || typeof dla.prepare !== 'function') {
    fail('Both R1 and validated DLA handles are required for logical metadata verification.', 400);
  }
  const r1Material = [];
  const dlaMaterial = [];
  for (const [table, columns] of LOGICAL_TABLES) {
    const r1Rows = logicalRows(r1, table, columns);
    const dlaRows = logicalRows(dla, table, columns);
    if (!canonicalBytes(r1Rows).equals(canonicalBytes(dlaRows))) {
      fail(`Logical companion metadata parity failed for ${table}.`);
    }
    r1Material.push([table, r1Rows]);
    dlaMaterial.push([table, dlaRows]);
  }
  const r1Sha256 = sha256(canonicalBytes(r1Material));
  const dlaSha256 = sha256(canonicalBytes(dlaMaterial));
  return Object.freeze({ r1Sha256, dlaSha256 });
}

function assertPrefixEvidenceComplete(r1) {
  const counts = r1.prepare(
    'SELECT (SELECT count(*) FROM sensor_recovery_prefix_expected) AS expected, (SELECT count(*) FROM sensor_recovery_prefix_evidence) AS proven'
  ).get();
  const missing = r1.prepare(
    'SELECT e.producer_id,e.generation_id,e.sequence,e.payload_hash,e.event_type FROM sensor_recovery_prefix_expected e LEFT JOIN sensor_recovery_prefix_evidence p ON p.producer_id=e.producer_id AND p.generation_id=e.generation_id AND p.sequence=e.sequence AND p.payload_hash=e.payload_hash AND p.event_type=e.event_type WHERE p.sequence IS NULL ORDER BY e.producer_id,e.generation_id,e.sequence'
  ).all();
  if (counts.expected !== counts.proven || missing.length) {
    fail(`Retained prefix replay evidence incomplete: expected ${counts.expected} identities, verified ${counts.proven}; missing ${missing.slice(0, 50).map(x => `${x.producer_id}/${x.generation_id}#${x.sequence}`).join(', ') || 'expected identities not verified'}.`);
  }
  return true;
}

function assertActivationComplete(r1, { isolatedLoopback = false } = {}) {
  const owner = loadPinnedOwnerInput(r1, { isolatedLoopback });
  const failures = [];
  for (const node of owner.value.nodes) {
    const storedNode = r1.prepare('SELECT fresh_credential_id,operation_id,scopes_json FROM sensor_recovery_nodes WHERE node_id=?').get(node.node_id);
    const pair = r1.prepare('SELECT pair_sha256 FROM sensor_recovery_pairs WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
    const att = r1.prepare('SELECT attestation_sha256 FROM sensor_recovery_attestations WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
    const auth = r1.prepare('SELECT authorization_sha256 FROM sensor_recovery_authorizations WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
    const receipt = r1.prepare('SELECT receipt_sha256,receipt_blob FROM sensor_recovery_activations WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
    const ack = r1.prepare('SELECT ack_sha256 FROM sensor_recovery_acks WHERE node_id=? AND operation_id=?').get(node.node_id, node.operation_id);
    if (!storedNode || storedNode.fresh_credential_id !== node.fresh_credential_id || storedNode.operation_id !== node.operation_id ||
        !canonicalBytes(JSON.parse(storedNode.scopes_json)).equals(canonicalBytes(node.scopes)) ||
        !pair || !att || !auth || !receipt || !ack) {
      failures.push(node.node_id);
      continue;
    }
    const artifact = unwrapAndValidateArtifact(JSON.parse(receipt.receipt_blob), 'bw07-recovery-activation-receipt-v1', { isolatedLoopback });
    if (artifact.sha256 !== receipt.receipt_sha256 || artifact.value.owner_input_sha256 !== owner.sha256 ||
        artifact.value.fresh_credential_id !== node.fresh_credential_id || artifact.value.operation_id !== node.operation_id ||
        artifact.value.new_assignments.length !== node.scopes.length) {
      failures.push(node.node_id);
      continue;
    }
    for (let index = 0; index < node.scopes.length; index += 1) {
      const expected = node.scopes[index];
      const actual = artifact.value.new_assignments[index];
      if (!actual || actual.terrarium_id !== expected.terrarium_id || actual.label !== expected.label) failures.push(`${node.node_id}:${expected.terrarium_id}/${expected.label}`);
    }
  }
  if (failures.length) fail(`Expected-node activation is incomplete or inconsistent: ${failures.join(', ')}.`);
  return true;
}

function recordPrefixEvidence(r1, batch) {
  const insert = r1.prepare('INSERT INTO sensor_recovery_prefix_evidence (producer_id,generation_id,sequence,payload_hash,event_type,proof_generation_id) VALUES (?,?,?,?,?,?)');
  for (const event of batch.events) {
    const identity = r1.prepare('SELECT payload_hash,event_type FROM sensor_recovery_prefix_expected WHERE producer_id=? AND generation_id=? AND sequence=?')
      .get(batch.producer_id, batch.generation_id, event.sequence);
    if (!identity) continue;
    const type = event.event_type || 'reading';
    if (identity.payload_hash !== event.payload_hash || identity.event_type !== type) fail(`Replay does not match retained prefix identity ${batch.producer_id}/${batch.generation_id}#${event.sequence}.`);
    const current = r1.prepare('SELECT payload_hash,event_type FROM sensor_recovery_prefix_evidence WHERE producer_id=? AND generation_id=? AND sequence=?')
      .get(batch.producer_id, batch.generation_id, event.sequence);
    if (current) {
      if (current.payload_hash !== identity.payload_hash || current.event_type !== identity.event_type) fail('Persisted prefix evidence diverges.');
    } else {
      insert.run(batch.producer_id, batch.generation_id, event.sequence, identity.payload_hash, identity.event_type, batch.generation_id);
    }
  }
}

function loadPinnedOwnerInput(r1, { isolatedLoopback = false } = {}) {
  const row = r1.prepare('SELECT owner_input_blob, owner_input_sha256 FROM sensor_recovery_owner_input WHERE singleton=1').get();
  if (!row || !row.owner_input_blob || !row.owner_input_sha256) fail('Pinned Owner input is missing.');
  const bytes = Buffer.from(row.owner_input_blob, 'utf8');
  if (sha256(bytes) !== row.owner_input_sha256) fail('Pinned Owner input digest mismatch.');
  const doc = canonicalOwnerInput(JSON.parse(row.owner_input_blob), { isolatedLoopback }).value;
  if (!canonicalBytes(doc).equals(bytes)) fail('Pinned Owner input is not canonical.');
  return { value: doc, bytes, sha256: row.owner_input_sha256 };
}

function persistPair(r1, pair, ts) {
  const text = pair.bytes.toString('utf8');
  const old = r1.prepare('SELECT pair_blob, pair_sha256, expires_at_ms FROM sensor_recovery_pairs WHERE node_id=?').get(pair.value.node_id);
  if (old) {
    if (old.pair_blob !== text || old.pair_sha256 !== pair.sha256 || old.expires_at_ms !== pair.value.expires_at_ms) fail('Pair retry diverges from the immutable locally issued pair.');
    return;
  }
  r1.prepare('INSERT INTO sensor_recovery_pairs (node_id, operation_id, pair_blob, pair_sha256, expires_at_ms, created_at_ms) VALUES (?, ?, ?, ?, ?, ?)')
    .run(pair.value.node_id, pair.value.operation_id, text, pair.sha256, pair.value.expires_at_ms, ts);
}

function storedArtifact(r1, table, column, nodeId, version, isolatedLoopback = false) {
  const row = r1.prepare(`SELECT ${column}, ${table === 'sensor_recovery_pairs' ? 'pair_sha256' : table === 'sensor_recovery_attestations' ? 'attestation_sha256' : 'authorization_sha256'} AS sha FROM ${table} WHERE node_id=?`).get(nodeId);
  if (!row) fail(`Locally issued ${version} prerequisite is missing for node '${nodeId}'.`);
  let input = row[column];
  if (typeof input === 'string' && input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed.artifact === 'string' && typeof parsed.signature === 'string') input = parsed;
    } catch (_) { /* canonical artifact parser returns the diagnostic below */ }
  }
  const art = unwrapAndValidateArtifact(input, version, { isolatedLoopback });
  if (art.sha256 !== row.sha) fail(`Locally stored ${version} digest mismatch for node '${nodeId}'.`);
  return art;
}

function requireExactArtifact(input, expected, version, isolatedLoopback = false) {
  const actual = unwrapAndValidateArtifact(input, version, { isolatedLoopback });
  if (actual.sha256 !== expected.sha256 || !actual.bytes.equals(expected.bytes)) fail(`Caller ${version} differs from the exact locally retained artifact.`);
  return expected;
}

function canonicalEnvelopeText(input) {
  if (typeof input === 'string') return input;
  if (Buffer.isBuffer(input)) return input.toString('utf8');
  if (input && Buffer.isBuffer(input.bytes)) return input.bytes.toString('utf8');
  if (input && typeof input.text === 'string') return input.text;
  const env = input && input.value && typeof input.value.artifact === 'string' ? input.value : input;
  return canonicalBytes(env).toString('utf8');
}

function insertExactOrRequireSame(r1, { sql, params, selectSql, selectParams, fields, message }) {
  const existing = r1.prepare(selectSql).get(...selectParams);
  if (existing) {
    if (!fields.every(field => existing[field.name] === field.value)) fail(message);
    return false;
  }
  r1.prepare(sql).run(...params);
  return true;
}

module.exports = {
  PROOF_VERSION,
  dataIdentitySha256,
  recordRecoveryProvenance,
  readRecoveryProvenance,
  assertRecoveryProvenance,
  recordVerifiedMaterialization,
  getVerifiedMaterializationIdentity,
  persistOwnerInput,
  loadPinnedOwnerInput,
  persistPair,
  storedArtifact,
  requireExactArtifact,
  recordExpectedPrefix,
  verifyLogicalMetadataParity,
  assertPrefixEvidenceComplete,
  assertActivationComplete,
  recordPrefixEvidence,
  canonicalEnvelopeText,
  insertExactOrRequireSame
};
