'use strict';

function normalizeSql(sql) {
  return String(sql || '').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
}

const SAFE = '9007199254740991';
const TIME = name => `INTEGER NOT NULL CHECK(typeof(${name})='integer' AND ${name} BETWEEN 0 AND ${SAFE})`;
const HEX = name => `CHECK(length(${name})=64 AND ${name} NOT GLOB '*[^0-9a-f]*')`;
const ID = name => `CHECK(length(${name}) BETWEEN 1 AND 64 AND ${name} NOT GLOB '*[^A-Za-z0-9_-]*')`;
const TEXT = 'TEXT COLLATE BINARY NOT NULL';
const UUID = "TEXT PRIMARY KEY CHECK(typeof(operation_id)='text' AND length(operation_id)=36 AND lower(operation_id)=operation_id AND substr(operation_id,9,1)='-' AND substr(operation_id,14,1)='-' AND substr(operation_id,19,1)='-' AND substr(operation_id,24,1)='-' AND length(replace(operation_id,'-',''))=32 AND operation_id NOT GLOB '*[^0-9a-f-]*' AND substr(operation_id,15,1)='4' AND substr(operation_id,20,1) IN ('8','9','a','b'))";

const DLA_TABLE_STATEMENTS = Object.freeze({
  sensor_producers: normalizeSql(`CREATE TABLE sensor_producers (
    producer_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL ${ID('node_id')},
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms BETWEEN 0 AND ${SAFE})
  )`),

  sensor_generations: normalizeSql(`CREATE TABLE sensor_generations (
    producer_id TEXT NOT NULL REFERENCES sensor_producers(producer_id),
    generation_id TEXT NOT NULL,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    fence INTEGER,
    state TEXT NOT NULL CHECK(state IN ('active','staged','retired')),
    purpose TEXT NOT NULL CHECK(purpose IN ('capture','legacy_import')),
    created_at_ms INTEGER NOT NULL,
    CHECK((purpose='capture' AND fence IS NOT NULL AND fence>0) OR (purpose='legacy_import' AND fence IS NULL AND state='retired')),
    PRIMARY KEY(producer_id,generation_id),
    UNIQUE(producer_id,fence)
  )`),

  sensor_config_revisions: normalizeSql(`CREATE TABLE sensor_config_revisions (
    revision_id TEXT PRIMARY KEY,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),
    created_at_ms INTEGER NOT NULL
  )`),

  sensor_calibration_revisions: normalizeSql(`CREATE TABLE sensor_calibration_revisions (
    revision_id TEXT PRIMARY KEY,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),
    created_at_ms INTEGER NOT NULL
  )`),

  sensor_generation_revisions: normalizeSql(`CREATE TABLE sensor_generation_revisions (
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    config_revision_id TEXT NOT NULL REFERENCES sensor_config_revisions(revision_id),
    calibration_revision_id TEXT NOT NULL REFERENCES sensor_calibration_revisions(revision_id),
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(producer_id,generation_id),
    UNIQUE(producer_id,generation_id,config_revision_id,calibration_revision_id),
    FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id)
  )`),

  sensor_provisioning_acknowledgments: normalizeSql(`CREATE TABLE sensor_provisioning_acknowledgments (
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    fence INTEGER NOT NULL,
    config_revision_id TEXT NOT NULL,
    calibration_revision_id TEXT NOT NULL,
    acknowledged_at_ms INTEGER NOT NULL,
    PRIMARY KEY(producer_id,generation_id),
    FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id)
  )`),

  sensor_staged_acknowledgments: normalizeSql(`CREATE TABLE sensor_staged_acknowledgments (
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    fence INTEGER NOT NULL,
    config_revision_id TEXT NOT NULL,
    calibration_revision_id TEXT NOT NULL,
    acknowledged_at_ms INTEGER NOT NULL,
    PRIMARY KEY(producer_id,generation_id),
    FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id)
  )`),

  sensor_events: normalizeSql(`CREATE TABLE sensor_events (
    event_rowid INTEGER NOT NULL,
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence>0),
    payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),
    event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker','gap_marker')),
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    config_revision_id TEXT NOT NULL REFERENCES sensor_config_revisions(revision_id),
    calibration_revision_id TEXT NOT NULL REFERENCES sensor_calibration_revisions(revision_id),
    observed_at_utc TEXT NOT NULL,
    original_timestamp TEXT NOT NULL,
    source_timezone TEXT NOT NULL,
    received_at_utc TEXT NOT NULL,
    raw_value REAL,
    raw_unit TEXT,
    calibrated_value REAL,
    calibrated_unit TEXT,
    heater_state TEXT,
    heater_reason TEXT,
    PRIMARY KEY(producer_id,generation_id,sequence),
    FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id)
  )`),

  sensor_gap_markers: normalizeSql(`CREATE TABLE sensor_gap_markers (
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    range_end INTEGER NOT NULL CHECK(range_end>=sequence),
    reason TEXT NOT NULL,
    PRIMARY KEY(producer_id,generation_id,sequence),
    FOREIGN KEY(producer_id,generation_id,sequence) REFERENCES sensor_events(producer_id,generation_id,sequence)
  )`),

  sensor_activation_authorizations: normalizeSql(`CREATE TABLE sensor_activation_authorizations (
    activation_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),
    created_at_ms INTEGER NOT NULL,
    UNIQUE(node_id,artifact_sha256)
  )`),

  sensor_activation_transitions: normalizeSql(`CREATE TABLE sensor_activation_transitions (
    activation_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL,
    authorization_sha256 TEXT NOT NULL CHECK(length(authorization_sha256)=64),
    final_sample_high_water INTEGER NOT NULL CHECK(final_sample_high_water>=0),
    committed_at INTEGER NOT NULL,
    receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64) UNIQUE,
    server_transitioned_at_ms INTEGER NOT NULL,
    FOREIGN KEY(activation_id) REFERENCES sensor_activation_authorizations(activation_id)
  )`),

  sensor_activation_old_watermarks: normalizeSql(`CREATE TABLE sensor_activation_old_watermarks (
    activation_id TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    final_sequence INTEGER NOT NULL CHECK(final_sequence>=0),
    PRIMARY KEY(activation_id,producer_id,generation_id),
    FOREIGN KEY(activation_id) REFERENCES sensor_activation_transitions(activation_id),
    FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id)
  )`),

  sensor_activation_new_generations: normalizeSql(`CREATE TABLE sensor_activation_new_generations (
    activation_id TEXT NOT NULL,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    fence INTEGER NOT NULL CHECK(fence>0),
    PRIMARY KEY(activation_id,terrarium_id,label),
    UNIQUE(activation_id,producer_id,generation_id),
    FOREIGN KEY(activation_id) REFERENCES sensor_activation_transitions(activation_id),
    FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id)
  )`),

  sensor_migration_checkpoints: normalizeSql(`CREATE TABLE sensor_migration_checkpoints (
    checkpoint_rowid INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK(phase IN ('premap-retired','epoch-transitioned','pre-apply','import-complete','gate3c-verified')),
    parent_phase TEXT,
    artifact_role TEXT NOT NULL CHECK(artifact_role IN ('prefence_rehearsal','postfence_final','gate3c_verification')),
    metadata_sha256 TEXT NOT NULL ${HEX('metadata_sha256')},
    snapshot_sha256 TEXT NOT NULL ${HEX('snapshot_sha256')},
    dry_run_id TEXT NOT NULL ${HEX('dry_run_id')},
    source_namespace TEXT NOT NULL,
    source_timezone TEXT NOT NULL,
    dst_policy TEXT NOT NULL CHECK(dst_policy IN ('ambiguous-reject_nonexistent-reject','ambiguous-earlier_nonexistent-reject','ambiguous-later_nonexistent-reject')),
    allocation_policy_sha256 TEXT NOT NULL ${HEX('allocation_policy_sha256')},
    source_mapping_proof_sha256 TEXT NOT NULL ${HEX('source_mapping_proof_sha256')},
    premap_evidence_manifest_sha256 TEXT NOT NULL ${HEX('premap_evidence_manifest_sha256')},
    mapping_manifest_sha256 TEXT NOT NULL ${HEX('mapping_manifest_sha256')},
    expected_ledger_root_sha256 TEXT NOT NULL ${HEX('expected_ledger_root_sha256')},
    report_sha256 TEXT NOT NULL ${HEX('report_sha256')},
    sensor_samples_high_water INTEGER NOT NULL CHECK(sensor_samples_high_water>=0),
    sensor_readings_row_count INTEGER NOT NULL CHECK(sensor_readings_row_count>=0),
    sensor_readings_sorted_key_sha256 TEXT NOT NULL ${HEX('sensor_readings_sorted_key_sha256')},
    sensor_readings_secondary_row_count INTEGER NOT NULL CHECK(sensor_readings_secondary_row_count>=0),
    sensor_readings_secondary_sorted_key_sha256 TEXT NOT NULL ${HEX('sensor_readings_secondary_sorted_key_sha256')},
    manifest_entry_count INTEGER NOT NULL CHECK(manifest_entry_count>=0),
    chunk_entry_limit INTEGER CHECK(chunk_entry_limit BETWEEN 1 AND 1000),
    activation_id TEXT NOT NULL,
    authorization_sha256 TEXT NOT NULL ${HEX('authorization_sha256')},
    receipt_sha256 TEXT CHECK(receipt_sha256 IS NULL OR (length(receipt_sha256)=64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*')),
    verification_root_sha256 TEXT CHECK(verification_root_sha256 IS NULL OR (length(verification_root_sha256)=64 AND verification_root_sha256 NOT GLOB '*[^0-9a-f]*')),
    committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),
    PRIMARY KEY(operation_id,phase),
    UNIQUE(phase),
    FOREIGN KEY(operation_id,parent_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),
    FOREIGN KEY(activation_id,authorization_sha256) REFERENCES sensor_activation_authorizations(activation_id,artifact_sha256),
    FOREIGN KEY(activation_id,receipt_sha256) REFERENCES sensor_activation_transitions(activation_id,receipt_sha256),
    CHECK((phase='premap-retired' AND parent_phase IS NULL AND artifact_role='prefence_rehearsal' AND receipt_sha256 IS NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NULL) OR (phase='epoch-transitioned' AND parent_phase='premap-retired' AND artifact_role='prefence_rehearsal' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NULL) OR (phase='pre-apply' AND parent_phase='epoch-transitioned' AND artifact_role='postfence_final' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NOT NULL) OR (phase='import-complete' AND parent_phase='pre-apply' AND artifact_role='postfence_final' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NOT NULL) OR (phase='gate3c-verified' AND parent_phase='import-complete' AND artifact_role='gate3c_verification' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NOT NULL AND chunk_entry_limit IS NOT NULL))
  )`),

  sensor_migration_checkpoint_watermarks: normalizeSql(`CREATE TABLE sensor_migration_checkpoint_watermarks (
    operation_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    final_sequence INTEGER NOT NULL CHECK(final_sequence BETWEEN 0 AND ${SAFE}),
    PRIMARY KEY(operation_id,phase,producer_id,generation_id),
    FOREIGN KEY(operation_id,phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),
    FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id),
    CHECK(phase!='premap-retired' OR final_sequence=62)
  )`),

  sensor_migration_premap_exclusions: normalizeSql(`CREATE TABLE sensor_migration_premap_exclusions (
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 62),
    payload_hash TEXT NOT NULL ${HEX('payload_hash')},
    event_type TEXT NOT NULL CHECK(event_type='reading'),
    operation_id TEXT NOT NULL,
    checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='premap-retired'),
    premap_evidence_manifest_sha256 TEXT NOT NULL ${HEX('premap_evidence_manifest_sha256')},
    retired_at_ms INTEGER NOT NULL CHECK(retired_at_ms>=0),
    PRIMARY KEY(producer_id,generation_id,sequence),
    FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type),
    FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase) DEFERRABLE INITIALLY DEFERRED
  )`),

  sensor_migration_allocations: normalizeSql(`CREATE TABLE sensor_migration_allocations (
    operation_id TEXT NOT NULL,
    checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),
    source_namespace TEXT NOT NULL,
    migration_principal_id TEXT NOT NULL,
    allocation_policy_sha256 TEXT NOT NULL ${HEX('allocation_policy_sha256')},
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    producer_allocation TEXT NOT NULL CHECK(producer_allocation IN ('existing_exact','reserve_missing_exact_scope')),
    producer_node_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    generation_purpose TEXT NOT NULL CHECK(generation_purpose='legacy_import'),
    generation_state TEXT NOT NULL CHECK(generation_state='retired'),
    sequence_start INTEGER NOT NULL CHECK(sequence_start>=1),
    sequence_end INTEGER NOT NULL CHECK(sequence_end>=sequence_start),
    sentinel_config_revision_id TEXT NOT NULL,
    sentinel_config_revision_sha256 TEXT NOT NULL ${HEX('sentinel_config_revision_sha256')},
    sentinel_calibration_revision_id TEXT NOT NULL,
    sentinel_calibration_revision_sha256 TEXT NOT NULL ${HEX('sentinel_calibration_revision_sha256')},
    materialized_at_ms INTEGER NOT NULL CHECK(materialized_at_ms>=0),
    PRIMARY KEY(operation_id,terrarium_id,label),
    UNIQUE(terrarium_id,label),
    UNIQUE(producer_id,generation_id),
    FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(producer_id,producer_node_id,terrarium_id,label) REFERENCES sensor_producers(producer_id,node_id,terrarium_id,label),
    FOREIGN KEY(producer_id,generation_id,terrarium_id,label,generation_purpose,generation_state) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose,state),
    FOREIGN KEY(sentinel_config_revision_id,terrarium_id,label,sentinel_config_revision_sha256) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),
    FOREIGN KEY(sentinel_calibration_revision_id,terrarium_id,label,sentinel_calibration_revision_sha256) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),
    FOREIGN KEY(producer_id,generation_id,sentinel_config_revision_id,sentinel_calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id)
  )`),

  sensor_migration_lineage: normalizeSql(`CREATE TABLE sensor_migration_lineage (
    legacy_id TEXT PRIMARY KEY ${HEX('legacy_id')},
    identity_domain TEXT NOT NULL CHECK(identity_domain='bw07-legacy-event-v2'),
    source_namespace TEXT NOT NULL,
    source_table TEXT NOT NULL CHECK(source_table IN ('sensor_samples','sensor_readings')),
    primary_key_kind TEXT NOT NULL CHECK(primary_key_kind IN ('sqlite-integer','sqlite-text')),
    primary_key_bytes BLOB NOT NULL CHECK(typeof(primary_key_bytes)='blob' AND length(primary_key_bytes)>0),
    projection_name TEXT NOT NULL,
    event_id TEXT NOT NULL UNIQUE ${HEX('event_id')},
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND ${SAFE}),
    payload_hash TEXT NOT NULL ${HEX('payload_hash')},
    event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker')),
    operation_id TEXT NOT NULL,
    allocation_terrarium_id TEXT NOT NULL,
    allocation_label TEXT NOT NULL,
    snapshot_sha256 TEXT NOT NULL,
    dry_run_id TEXT NOT NULL,
    allocation_policy_sha256 TEXT NOT NULL,
    premap_evidence_manifest_sha256 TEXT NOT NULL,
    mapping_manifest_sha256 TEXT NOT NULL,
    allocation_kind TEXT NOT NULL CHECK(allocation_kind IN ('legacy_import','mapped_capture')),
    raw_status TEXT NOT NULL CHECK(raw_status IN ('known','unknown')),
    revision_status TEXT NOT NULL CHECK(revision_status IN ('known','unknown')),
    imported_at_ms INTEGER NOT NULL CHECK(imported_at_ms>=0),
    UNIQUE(identity_domain,source_namespace,source_table,primary_key_kind,primary_key_bytes,projection_name),
    UNIQUE(producer_id,generation_id,sequence),
    FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type),
    FOREIGN KEY(operation_id,allocation_terrarium_id,allocation_label) REFERENCES sensor_migration_allocations(operation_id,terrarium_id,label),
    CHECK((source_table='sensor_samples' AND primary_key_kind='sqlite-integer' AND projection_name IN ('temperature','humidity','heater-marker')) OR (source_table='sensor_readings' AND primary_key_kind='sqlite-text' AND projection_name IN ('upper-perch-temperature','upper-perch-humidity','shaded-canopy-temperature','shaded-canopy-humidity','mid-tier-temperature','mid-tier-humidity','forest-floor-temperature','forest-floor-humidity'))),
    CHECK((allocation_kind='legacy_import' AND raw_status='unknown' AND revision_status='unknown') OR (allocation_kind='mapped_capture' AND raw_status='known' AND revision_status='known'))
  )`),

  sensor_migration_chunk_checkpoints: normalizeSql(`CREATE TABLE sensor_migration_chunk_checkpoints (
    operation_id TEXT NOT NULL,
    checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),
    chunk_ordinal INTEGER NOT NULL CHECK(chunk_ordinal>=1),
    first_manifest_ordinal INTEGER NOT NULL CHECK(first_manifest_ordinal>=0),
    last_manifest_ordinal INTEGER NOT NULL CHECK(last_manifest_ordinal>=first_manifest_ordinal),
    first_legacy_id TEXT NOT NULL,
    last_legacy_id TEXT NOT NULL,
    entry_count INTEGER NOT NULL CHECK(entry_count=last_manifest_ordinal-first_manifest_ordinal+1),
    legacy_entry_count INTEGER NOT NULL CHECK(legacy_entry_count>=0),
    mapped_entry_count INTEGER NOT NULL CHECK(mapped_entry_count>=0),
    inserted_event_count INTEGER NOT NULL,
    inserted_lineage_count INTEGER NOT NULL,
    chunk_root_sha256 TEXT NOT NULL ${HEX('chunk_root_sha256')},
    committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),
    PRIMARY KEY(operation_id,chunk_ordinal),
    UNIQUE(operation_id,first_manifest_ordinal),
    UNIQUE(operation_id,last_manifest_ordinal),
    FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),
    CHECK(legacy_entry_count+mapped_entry_count=entry_count),
    CHECK(legacy_entry_count<=inserted_event_count AND inserted_event_count<=entry_count),
    CHECK(inserted_lineage_count=entry_count)
  )`),

  sensor_migration_mapped_baseline: normalizeSql(`CREATE TABLE sensor_migration_mapped_baseline (
    operation_id TEXT NOT NULL,
    checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),
    legacy_id TEXT NOT NULL ${HEX('legacy_id')},
    producer_id TEXT NOT NULL CHECK(length(producer_id)>0 AND producer_id NOT GLOB '*[^A-Za-z0-9_-]*'),
    generation_id TEXT NOT NULL CHECK(length(generation_id)>0 AND generation_id NOT GLOB '*[^A-Za-z0-9_-]*'),
    sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND ${SAFE}),
    payload_hash TEXT NOT NULL ${HEX('payload_hash')},
    event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker')),
    action TEXT NOT NULL CHECK(action IN ('compare_existing','insert_missing')),
    snapshot_sha256 TEXT NOT NULL ${HEX('snapshot_sha256')},
    dry_run_id TEXT NOT NULL ${HEX('dry_run_id')},
    mapping_manifest_sha256 TEXT NOT NULL ${HEX('mapping_manifest_sha256')},
    PRIMARY KEY(operation_id,legacy_id),
    UNIQUE(operation_id,producer_id,generation_id,sequence),
    FOREIGN KEY(operation_id,checkpoint_phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256) REFERENCES sensor_migration_checkpoints(operation_id,phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256)
  )`),

  sensor_assignment_node_maps: normalizeSql(`CREATE TABLE sensor_assignment_node_maps (
    node_id TEXT PRIMARY KEY ${ID('node_id')},
    map_hash TEXT NOT NULL ${HEX('map_hash')},
    node_version TEXT NOT NULL ${HEX('node_version')},
    updated_at_ms ${TIME('updated_at_ms')},
    CHECK(map_hash=node_version)
  )`),

  sensor_assignment_requests: normalizeSql(`CREATE TABLE sensor_assignment_requests (
    operation_id ${UUID},
    node_id TEXT NOT NULL ${ID('node_id')},
    base_version TEXT NOT NULL ${HEX('base_version')},
    intent TEXT NOT NULL CHECK(intent IN ('save','start_fresh')),
    history_policy TEXT NOT NULL CHECK(history_policy='preserve'),
    confirm_remove_all INTEGER NOT NULL CHECK(typeof(confirm_remove_all)='integer' AND confirm_remove_all IN (0,1)),
    request_hash TEXT NOT NULL ${HEX('request_hash')},
    result TEXT NOT NULL CHECK(result IN ('no_change','transition')),
    result_node_version TEXT CHECK(result_node_version IS NULL OR (length(result_node_version)=64 AND result_node_version NOT GLOB '*[^0-9a-f]*')),
    transition_operation_id TEXT,
    created_at_ms ${TIME('created_at_ms')},
    UNIQUE(operation_id,node_id),
    FOREIGN KEY(transition_operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED,
    CHECK((result='no_change' AND result_node_version=base_version AND transition_operation_id IS NULL) OR (result='transition' AND result_node_version IS NULL AND transition_operation_id=operation_id))
  )`),

  sensor_assignment_request_probes: normalizeSql(`CREATE TABLE sensor_assignment_request_probes (
    operation_id TEXT NOT NULL,
    channel INTEGER NOT NULL CHECK(channel BETWEEN 0 AND 7),
    terrarium ${TEXT},
    label ${TEXT},
    PRIMARY KEY(operation_id,channel),
    UNIQUE(operation_id,terrarium,label),
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id) ON DELETE RESTRICT
  )`),

  sensor_assignment_request_resets: normalizeSql(`CREATE TABLE sensor_assignment_request_resets (
    operation_id TEXT NOT NULL,
    terrarium ${TEXT},
    label ${TEXT},
    PRIMARY KEY(operation_id,terrarium,label),
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id) ON DELETE RESTRICT
  )`),

  sensor_assignment_operations: normalizeSql(`CREATE TABLE sensor_assignment_operations (
    operation_id ${UUID},
    node_id TEXT NOT NULL ${ID('node_id')},
    desired_hash TEXT NOT NULL ${HEX('desired_hash')},
    operation_set_hash TEXT NOT NULL ${HEX('operation_set_hash')},
    phase TEXT NOT NULL CHECK(phase IN ('requested','published','acknowledged','switched','committed','cancelled')),
    blocked_code TEXT,
    blocked_from_phase TEXT CHECK(blocked_from_phase IS NULL OR blocked_from_phase IN ('requested','published','acknowledged','switched')),
    blocked_at_ms INTEGER CHECK(blocked_at_ms IS NULL OR blocked_at_ms BETWEEN 0 AND ${SAFE}),
    requested_at_ms ${TIME('requested_at_ms')},
    published_at_ms INTEGER CHECK(published_at_ms IS NULL OR published_at_ms BETWEEN 0 AND ${SAFE}),
    acknowledged_at_ms INTEGER CHECK(acknowledged_at_ms IS NULL OR acknowledged_at_ms BETWEEN 0 AND ${SAFE}),
    switched_at_ms INTEGER CHECK(switched_at_ms IS NULL OR switched_at_ms BETWEEN 0 AND ${SAFE}),
    committed_at_ms INTEGER CHECK(committed_at_ms IS NULL OR committed_at_ms BETWEEN 0 AND ${SAFE}),
    cancelled_at_ms INTEGER CHECK(cancelled_at_ms IS NULL OR cancelled_at_ms BETWEEN 0 AND ${SAFE}),
    state_changed_at_ms ${TIME('state_changed_at_ms')},
    UNIQUE(operation_id,node_id),
    FOREIGN KEY(operation_id,node_id) REFERENCES sensor_assignment_requests(operation_id,node_id),
    CHECK((blocked_code IS NULL AND blocked_from_phase IS NULL AND blocked_at_ms IS NULL) OR (blocked_code IS NOT NULL AND length(blocked_code) BETWEEN 1 AND 128 AND blocked_from_phase=phase AND blocked_at_ms IS NOT NULL AND phase NOT IN ('committed','cancelled'))),
    CHECK((phase='requested' AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='published' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='acknowledged' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='switched' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='committed' AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NOT NULL AND cancelled_at_ms IS NULL) OR (phase='cancelled' AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NOT NULL))
  )`),

  sensor_assignment_entries: normalizeSql(`CREATE TABLE sensor_assignment_entries (
    operation_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 15),
    kind TEXT NOT NULL CHECK(kind IN ('retained','replaced','added','removed')),
    terrarium ${TEXT},
    label ${TEXT},
    old_producer_id TEXT,
    old_generation_id TEXT,
    old_fence INTEGER,
    old_purpose TEXT,
    old_config_revision_id TEXT,
    old_config_hash TEXT,
    old_calibration_revision_id TEXT,
    old_calibration_hash TEXT,
    new_producer_id TEXT,
    new_generation_id TEXT,
    new_fence INTEGER,
    new_purpose TEXT,
    new_config_revision_id TEXT,
    new_config_hash TEXT,
    new_calibration_revision_id TEXT,
    new_calibration_hash TEXT,
    PRIMARY KEY(operation_id,ordinal),
    UNIQUE(operation_id,terrarium,label),
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(old_producer_id,old_generation_id,terrarium,label,old_purpose) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose),
    FOREIGN KEY(new_producer_id,new_generation_id,terrarium,label,new_purpose) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose),
    FOREIGN KEY(old_config_revision_id,terrarium,label,old_config_hash) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),
    FOREIGN KEY(old_calibration_revision_id,terrarium,label,old_calibration_hash) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),
    FOREIGN KEY(new_config_revision_id,terrarium,label,new_config_hash) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),
    FOREIGN KEY(new_calibration_revision_id,terrarium,label,new_calibration_hash) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),
    CHECK((old_producer_id IS NULL)=(old_generation_id IS NULL AND old_fence IS NULL AND old_purpose IS NULL AND old_config_revision_id IS NULL AND old_config_hash IS NULL AND old_calibration_revision_id IS NULL AND old_calibration_hash IS NULL)),
    CHECK((new_producer_id IS NULL)=(new_generation_id IS NULL AND new_fence IS NULL AND new_purpose IS NULL AND new_config_revision_id IS NULL AND new_config_hash IS NULL AND new_calibration_revision_id IS NULL AND new_calibration_hash IS NULL)),
    CHECK((kind='added' AND old_producer_id IS NULL AND new_producer_id IS NOT NULL) OR (kind='removed' AND old_producer_id IS NOT NULL AND new_producer_id IS NULL) OR (kind IN ('retained','replaced') AND old_producer_id IS NOT NULL AND new_producer_id IS NOT NULL))
  )`),

  sensor_assignment_scope_reservations: normalizeSql(`CREATE TABLE sensor_assignment_scope_reservations (
    terrarium ${TEXT},
    label ${TEXT},
    operation_id TEXT NOT NULL,
    reserved_at_ms ${TIME('reserved_at_ms')},
    PRIMARY KEY(terrarium,label),
    UNIQUE(operation_id,terrarium,label),
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED
  )`),

  sensor_assignment_state_events: normalizeSql(`CREATE TABLE sensor_assignment_state_events (
    operation_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND ${SAFE}),
    event_type TEXT NOT NULL CHECK(event_type IN ('requested','published','acknowledged','switched','committed','cancelled','blocked','cleared')),
    from_phase TEXT CHECK(from_phase IS NULL OR from_phase IN ('requested','published','acknowledged','switched','committed','cancelled')),
    to_phase TEXT NOT NULL CHECK(to_phase IN ('requested','published','acknowledged','switched','committed','cancelled')),
    blocked_code TEXT,
    blocked_from_phase TEXT,
    occurred_at_ms ${TIME('occurred_at_ms')},
    PRIMARY KEY(operation_id,ordinal),
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id),
    CHECK((event_type IN ('requested','published','acknowledged','switched','committed','cancelled') AND blocked_code IS NULL AND blocked_from_phase IS NULL) OR (event_type IN ('blocked','cleared') AND blocked_code IS NOT NULL AND blocked_from_phase=to_phase AND from_phase=to_phase))
  )`),

  sensor_assignment_publications: normalizeSql(`CREATE TABLE sensor_assignment_publications (
    operation_id TEXT PRIMARY KEY,
    publication_hash TEXT NOT NULL ${HEX('publication_hash')},
    published_at_ms ${TIME('published_at_ms')},
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id)
  )`),

  sensor_assignment_artifacts: normalizeSql(`CREATE TABLE sensor_assignment_artifacts (
    operation_id TEXT PRIMARY KEY,
    authorization_hash TEXT NOT NULL ${HEX('authorization_hash')},
    authorization_expires_at INTEGER NOT NULL CHECK(authorization_expires_at=${SAFE}),
    grant_hash TEXT NOT NULL ${HEX('grant_hash')},
    grant_expires_at INTEGER NOT NULL CHECK(grant_expires_at=${SAFE}),
    created_at_ms ${TIME('created_at_ms')},
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id)
  )`),

  sensor_assignment_receipts: normalizeSql(`CREATE TABLE sensor_assignment_receipts (
    operation_id TEXT PRIMARY KEY,
    receipt_hash TEXT NOT NULL UNIQUE ${HEX('receipt_hash')},
    accepted_at_ms ${TIME('accepted_at_ms')},
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id)
  )`),

  sensor_assignment_closing_watermarks: normalizeSql(`CREATE TABLE sensor_assignment_closing_watermarks (
    operation_id TEXT NOT NULL,
    entry_ordinal INTEGER NOT NULL,
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    terrarium ${TEXT},
    label ${TEXT},
    fence INTEGER NOT NULL CHECK(fence BETWEEN 1 AND ${SAFE}),
    purpose TEXT NOT NULL CHECK(purpose='capture'),
    config_revision_id TEXT NOT NULL,
    config_hash TEXT NOT NULL ${HEX('config_hash')},
    calibration_revision_id TEXT NOT NULL,
    calibration_hash TEXT NOT NULL ${HEX('calibration_hash')},
    server_max_sequence INTEGER NOT NULL CHECK(server_max_sequence BETWEEN 0 AND ${SAFE}),
    final_sequence INTEGER NOT NULL CHECK(final_sequence BETWEEN 0 AND ${SAFE}),
    committed_at_ms ${TIME('committed_at_ms')},
    PRIMARY KEY(producer_id,generation_id),
    UNIQUE(operation_id,entry_ordinal),
    CHECK(server_max_sequence<=final_sequence),
    FOREIGN KEY(operation_id,entry_ordinal) REFERENCES sensor_assignment_entries(operation_id,ordinal),
    FOREIGN KEY(producer_id,generation_id,terrarium,label,purpose) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose),
    FOREIGN KEY(config_revision_id,terrarium,label,config_hash) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),
    FOREIGN KEY(calibration_revision_id,terrarium,label,calibration_hash) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash)
  )`),

  sensor_logical_series: normalizeSql(`CREATE TABLE sensor_logical_series (
    series_id TEXT PRIMARY KEY,
    terrarium_id TEXT NOT NULL,
    recorded_label TEXT NOT NULL,
    name TEXT NOT NULL,
    purpose TEXT NOT NULL,
    name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND ${SAFE}),
    status TEXT NOT NULL CHECK(status IN ('active','staged','retired','detached')),
    created_at_ms ${TIME('created_at_ms')},
    updated_at_ms ${TIME('updated_at_ms')},
    purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${SAFE})
  )`),

  sensor_logical_name_reservations: normalizeSql(`CREATE TABLE sensor_logical_name_reservations (
    terrarium_id TEXT NOT NULL,
    name TEXT NOT NULL,
    series_id TEXT NOT NULL,
    reserved_at_ms ${TIME('reserved_at_ms')},
    PRIMARY KEY(terrarium_id,name),
    FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id)
  )`),

  sensor_logical_name_events: normalizeSql(`CREATE TABLE sensor_logical_name_events (
    event_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL,
    series_id TEXT NOT NULL,
    prior_name TEXT NOT NULL,
    new_name TEXT NOT NULL,
    prior_version INTEGER NOT NULL CHECK(typeof(prior_version)='integer' AND prior_version BETWEEN 1 AND ${SAFE}),
    new_version INTEGER NOT NULL CHECK(typeof(new_version)='integer' AND new_version BETWEEN 1 AND ${SAFE}),
    request_sha256 TEXT NOT NULL ${HEX('request_sha256')},
    created_at_ms ${TIME('created_at_ms')},
    entry_sha256 TEXT NOT NULL ${HEX('entry_sha256')},
    FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id)
  )`),

  sensor_logical_memberships: normalizeSql(`CREATE TABLE sensor_logical_memberships (
    series_id TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    terrarium_id TEXT NOT NULL,
    recorded_label TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('v9_seed','assignment','restore')),
    linked_at_ms ${TIME('linked_at_ms')},
    PRIMARY KEY(series_id,producer_id),
    UNIQUE(producer_id),
    FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id)
  )`),

  sensor_logical_intents: normalizeSql(`CREATE TABLE sensor_logical_intents (
    operation_id TEXT PRIMARY KEY,
    contract_version TEXT NOT NULL CHECK(contract_version IN ('sensor-logical-assignment-v1','sensor-logical-reassignment-v1','sensor-logical-move-destination-v1')),
    intent_blob BLOB NOT NULL CHECK(typeof(intent_blob)='blob' AND length(intent_blob) BETWEEN 1 AND 16384),
    intent_hash TEXT NOT NULL ${HEX('intent_hash')},
    series_id TEXT NOT NULL,
    created_at_ms ${TIME('created_at_ms')},
    FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id)
  )`),

  sensor_logical_rename_requests: normalizeSql(`CREATE TABLE sensor_logical_rename_requests (
    operation_id TEXT PRIMARY KEY,
    series_id TEXT NOT NULL,
    request_sha256 TEXT NOT NULL ${HEX('request_sha256')},
    result TEXT NOT NULL CHECK(result IN ('renamed','no_change')),
    name TEXT NOT NULL,
    name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND ${SAFE}),
    created_at_ms ${TIME('created_at_ms')},
    FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id)
  )`),

  sensor_logical_purpose_requests: normalizeSql(`CREATE TABLE sensor_logical_purpose_requests (
    operation_id TEXT PRIMARY KEY,
    series_id TEXT NOT NULL,
    base_purpose_version INTEGER NOT NULL CHECK(typeof(base_purpose_version)='integer' AND base_purpose_version BETWEEN 1 AND ${SAFE}),
    purpose TEXT NOT NULL,
    request_blob BLOB NOT NULL CHECK(typeof(request_blob)='blob' AND length(request_blob) BETWEEN 1 AND 16384),
    request_sha256 TEXT NOT NULL ${HEX('request_sha256')},
    result TEXT NOT NULL CHECK(result IN ('updated','no_change')),
    purpose_version INTEGER NOT NULL CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND ${SAFE}),
    created_at_ms ${TIME('created_at_ms')},
    FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id),
    UNIQUE(operation_id, series_id, request_sha256, purpose, purpose_version),
    CHECK((result='updated' AND purpose_version=base_purpose_version+1) OR (result='no_change' AND purpose_version=base_purpose_version))
  )`),

  sensor_logical_purpose_events: normalizeSql(`CREATE TABLE sensor_logical_purpose_events (
    event_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL UNIQUE,
    series_id TEXT NOT NULL,
    prior_purpose TEXT NOT NULL,
    new_purpose TEXT NOT NULL,
    prior_version INTEGER NOT NULL CHECK(typeof(prior_version)='integer' AND prior_version BETWEEN 1 AND ${SAFE}),
    new_version INTEGER NOT NULL CHECK(typeof(new_version)='integer' AND new_version BETWEEN 1 AND ${SAFE}),
    request_sha256 TEXT NOT NULL ${HEX('request_sha256')},
    created_at_ms ${TIME('created_at_ms')},
    entry_sha256 TEXT NOT NULL ${HEX('entry_sha256')},
    FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id),
    FOREIGN KEY(operation_id, series_id, request_sha256, new_purpose, new_version) REFERENCES sensor_logical_purpose_requests(operation_id, series_id, request_sha256, purpose, purpose_version),
    UNIQUE(series_id, prior_version),
    UNIQUE(series_id, new_version),
    CHECK(new_version=prior_version+1 AND new_purpose<>prior_purpose)
  )`),

  sensor_logical_import_applications: normalizeSql(`CREATE TABLE sensor_logical_import_applications (
    document_sha256 TEXT PRIMARY KEY ${HEX('document_sha256')},
    operation_id TEXT NOT NULL UNIQUE,
    archive_version INTEGER NOT NULL CHECK(typeof(archive_version)='integer' AND archive_version IN (1, 2)),
    result_blob BLOB NOT NULL CHECK(typeof(result_blob)='blob' AND length(result_blob) BETWEEN 1 AND 16384),
    result_hash TEXT NOT NULL ${HEX('result_hash')},
    applied_at_ms ${TIME('applied_at_ms')}
  )`)
});

module.exports = {
  normalizeSql,
  DLA_TABLE_STATEMENTS
};
