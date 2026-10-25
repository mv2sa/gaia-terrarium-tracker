'use strict';

function checkpointFor({ operationId, phase, parentPhase, role, artifacts, activationId, authorizationSha256, receiptSha256 = null, chunkEntryLimit = null, committedAtMs }) {
  const metadata = artifacts.metadata;
  return { operation_id: operationId, phase, parent_phase: parentPhase, artifact_role: role,
    metadata_sha256: artifacts.metadataSha256, snapshot_sha256: metadata.snapshot_sha256,
    dry_run_id: metadata.dry_run_id, source_namespace: metadata.source_namespace, source_timezone: metadata.source_timezone,
    dst_policy: metadata.dst_policy, allocation_policy_sha256: metadata.allocation_policy_sha256,
    source_mapping_proof_sha256: metadata.source_mapping_proof_sha256, premap_evidence_manifest_sha256: metadata.premap_evidence_manifest_sha256,
    mapping_manifest_sha256: metadata.mapping_manifest_sha256, expected_ledger_root_sha256: metadata.expected_ledger_root_sha256,
    report_sha256: metadata.report_sha256, sensor_samples_high_water: metadata.sensor_samples_high_water,
    sensor_readings_row_count: metadata.sensor_readings_coverage.row_count, sensor_readings_sorted_key_sha256: metadata.sensor_readings_coverage.sorted_key_sha256,
    sensor_readings_secondary_row_count: metadata.sensor_readings_secondary_coverage.row_count, sensor_readings_secondary_sorted_key_sha256: metadata.sensor_readings_secondary_coverage.sorted_key_sha256,
    manifest_entry_count: artifacts.manifest.entries.length, chunk_entry_limit: chunkEntryLimit, activation_id: activationId,
    authorization_sha256: authorizationSha256, receipt_sha256: receiptSha256, verification_root_sha256: null, committed_at_ms: committedAtMs };
}

function insertCheckpoint(database, value) {
  const columns = ['operation_id', 'phase', 'parent_phase', 'artifact_role', 'metadata_sha256', 'snapshot_sha256', 'dry_run_id', 'source_namespace', 'source_timezone', 'dst_policy', 'allocation_policy_sha256', 'source_mapping_proof_sha256', 'premap_evidence_manifest_sha256', 'mapping_manifest_sha256', 'expected_ledger_root_sha256', 'report_sha256', 'sensor_samples_high_water', 'sensor_readings_row_count', 'sensor_readings_sorted_key_sha256', 'sensor_readings_secondary_row_count', 'sensor_readings_secondary_sorted_key_sha256', 'manifest_entry_count', 'chunk_entry_limit', 'activation_id', 'authorization_sha256', 'receipt_sha256', 'verification_root_sha256', 'committed_at_ms'];
  database.prepare(`INSERT INTO sensor_migration_checkpoints(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map(column => value[column] ?? null));
}

function seedReleasedHistoryReadiness(target, options = {}) {
  const db = target.open();
  const operationId = options.operationId || 'history-operation';
  const activationId = options.activationId || `history-activation-${operationId}`;
  const metadata = {
    snapshot_sha256: '1'.repeat(64), dry_run_id: '2'.repeat(64), source_namespace: 'terra-pi',
    source_timezone: 'Etc/UTC', dst_policy: 'ambiguous-reject_nonexistent-reject',
    allocation_policy_sha256: '3'.repeat(64), source_mapping_proof_sha256: '4'.repeat(64),
    premap_evidence_manifest_sha256: '5'.repeat(64), mapping_manifest_sha256: '6'.repeat(64),
    expected_ledger_root_sha256: '7'.repeat(64), report_sha256: '8'.repeat(64), sensor_samples_high_water: 1,
    sensor_readings_coverage: { row_count: 0, sorted_key_sha256: '9'.repeat(64) },
    sensor_readings_secondary_coverage: { row_count: 0, sorted_key_sha256: 'a'.repeat(64) },
    activation_boundary: { activation_id: activationId, receipt_sha256: 'b'.repeat(64) }
  };
  const artifacts = { metadata, metadataSha256: 'c'.repeat(64), manifest: { entries: [{}] } };
  const phases = [
    ['premap-retired', null, 'prefence_rehearsal'],
    ['epoch-transitioned', 'premap-retired', 'prefence_rehearsal'],
    ['pre-apply', 'epoch-transitioned', 'postfence_final'],
    ['import-complete', 'pre-apply', 'postfence_final'],
    ['gate3c-verified', 'import-complete', 'gate3c_verification']
  ];
  if (options.setupProducers) for (let index = 0; index < 8; index += 1) {
    const producerId = `history-${operationId}-${index}`;
    const nodeId = `history-node-${operationId}-${index}`;
    const terrariumId = `history-terra-${operationId}-${index}`;
    target.registerCredentialMetadata({ credentialId: `history-credential-${operationId}-${index}`, nodeId, state: 'active', allowedTerrariumIds: [terrariumId] });
    target.registerProducer({ producerId, nodeId, terrariumId, label: 'temp', generationId: 'gen-1', fence: 1 });
  }
  if (options.setupProducers) {
    db.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)').run(activationId, 'n1', 999999, '{}', 'd'.repeat(64), 's'.repeat(64), 'active', 1);
    db.prepare('INSERT INTO sensor_activation_transitions VALUES (?,?,?,?,?,?,?,?,?,?)').run(activationId, 'n1', 'd'.repeat(64), 1, 1, '{}', 'b'.repeat(64), 's'.repeat(64), 'active', 1);
  }
  db.pragma('foreign_keys=OFF');
  for (const [phase, parentPhase, role] of options.phaseOrder || phases) {
    const row = checkpointFor({ operationId, phase, parentPhase, role: options.phaseRole && phase === 'premap-retired' ? options.phaseRole : role, artifacts,
      activationId, authorizationSha256: 'd'.repeat(64),
      receiptSha256: phase === 'premap-retired' ? null : 'b'.repeat(64),
      chunkEntryLimit: ['pre-apply', 'import-complete', 'gate3c-verified'].includes(phase) ? 500 : null,
      committedAtMs: 1 });
    if (phase === 'gate3c-verified') row.verification_root_sha256 = options.corruptVerificationRoot ? '' : 'e'.repeat(64);
    if (options.verifiedSnapshot && phase === 'gate3c-verified') row.snapshot_sha256 = options.verifiedSnapshot;
    if (options.corruptVerificationRoot && phase === 'gate3c-verified') db.pragma('ignore_check_constraints=ON');
    insertCheckpoint(db, row);
    if (options.corruptVerificationRoot && phase === 'gate3c-verified') db.pragma('ignore_check_constraints=OFF');
  }
  for (let index = 0; index < 8; index += 1) {
    const producer = options.setupProducers ? `history-${operationId}-${index}` : `history-${index}`;
    db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?,?,?,?)').run(activationId, producer, 'gen-1', 1);
    db.prepare('INSERT INTO sensor_migration_checkpoint_watermarks VALUES (?,?,?,?,?)').run(operationId, 'epoch-transitioned', producer, 'gen-1', 1);
    if ((options.phaseOrder || phases).some(([phase]) => phase === 'gate3c-verified')) db.prepare('INSERT INTO sensor_migration_checkpoint_watermarks VALUES (?,?,?,?,?)').run(operationId, 'gate3c-verified', producer, 'gen-1', options.watermarkMismatch && index === 0 ? 2 : 1);
  }
  db.pragma('foreign_keys=ON');
  if (!options.keepOpen) db.close();
  return db;
}

module.exports = { seedReleasedHistoryReadiness, checkpointFor, insertCheckpoint };
