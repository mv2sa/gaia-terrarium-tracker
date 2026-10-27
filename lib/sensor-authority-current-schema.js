'use strict';
const TARGET_FINGERPRINT_SHA256 = '6e81fc1996e97c6d48e55705b157c40911c385f5f86730538ffea420f889145f';
const STATIC_OBJECT_ENTRIES = Object.freeze([
  [
    "sensor_producers",
    "CREATE TABLE sensor_producers (producer_id TEXT PRIMARY KEY,node_id TEXT NOT NULL CHECK(length(node_id) BETWEEN 1 AND 64 AND node_id NOT GLOB '*[^A-Za-z0-9_-]*'),terrarium_id TEXT NOT NULL,label TEXT NOT NULL,created_at_ms INTEGER NOT NULL CHECK(created_at_ms BETWEEN 0 AND 9007199254740991))"
  ],
  [
    "sensor_node_credentials",
    "CREATE TABLE sensor_node_credentials (credential_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','active','overlap','revoked')),created_at_ms INTEGER NOT NULL,revoked_at_ms INTEGER)"
  ],
  [
    "sensor_credential_terrariums",
    "CREATE TABLE sensor_credential_terrariums (credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE,terrarium_id TEXT NOT NULL,PRIMARY KEY(credential_id,terrarium_id))"
  ],
  [
    "sensor_credential_nonces",
    "CREATE TABLE sensor_credential_nonces (credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE,nonce TEXT NOT NULL,expires_at_ms INTEGER NOT NULL,PRIMARY KEY(credential_id,nonce))"
  ],
  [
    "sensor_credential_proofs",
    "CREATE TABLE sensor_credential_proofs (proof_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,active_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id),pending_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE,challenge TEXT NOT NULL UNIQUE,created_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,consumed_at_ms INTEGER)"
  ],
  [
    "sensor_config_revisions",
    "CREATE TABLE sensor_config_revisions (revision_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),created_at_ms INTEGER NOT NULL)"
  ],
  [
    "sensor_calibration_revisions",
    "CREATE TABLE sensor_calibration_revisions (revision_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),created_at_ms INTEGER NOT NULL)"
  ],
  [
    "sensor_generations",
    "CREATE TABLE sensor_generations (producer_id TEXT NOT NULL REFERENCES sensor_producers(producer_id),generation_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER,state TEXT NOT NULL CHECK(state IN ('active','staged','retired')),purpose TEXT NOT NULL CHECK(purpose IN ('capture','legacy_import')),created_at_ms INTEGER NOT NULL,CHECK((purpose='capture' AND fence IS NOT NULL AND fence>0) OR (purpose='legacy_import' AND fence IS NULL AND state='retired')),PRIMARY KEY(producer_id,generation_id),UNIQUE(producer_id,fence))"
  ],
  [
    "sensor_generation_revisions",
    "CREATE TABLE sensor_generation_revisions (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,config_revision_id TEXT NOT NULL REFERENCES sensor_config_revisions(revision_id),calibration_revision_id TEXT NOT NULL REFERENCES sensor_calibration_revisions(revision_id),created_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),UNIQUE(producer_id,generation_id,config_revision_id,calibration_revision_id),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id))"
  ],
  [
    "sensor_provisioning_acknowledgments",
    "CREATE TABLE sensor_provisioning_acknowledgments (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,node_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER NOT NULL,config_revision_id TEXT NOT NULL,calibration_revision_id TEXT NOT NULL,acknowledged_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id))"
  ],
  [
    "sensor_staged_acknowledgments",
    "CREATE TABLE sensor_staged_acknowledgments (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,node_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER NOT NULL,config_revision_id TEXT NOT NULL,calibration_revision_id TEXT NOT NULL,acknowledged_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id))"
  ],
  [
    "sensor_events",
    "CREATE TABLE sensor_events (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence>0),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker','gap_marker')),terrarium_id TEXT NOT NULL,label TEXT NOT NULL,config_revision_id TEXT NOT NULL REFERENCES sensor_config_revisions(revision_id),calibration_revision_id TEXT NOT NULL REFERENCES sensor_calibration_revisions(revision_id),observed_at_utc TEXT NOT NULL,original_timestamp TEXT NOT NULL,source_timezone TEXT NOT NULL,received_at_utc TEXT NOT NULL,raw_value REAL,raw_unit TEXT,calibrated_value REAL,calibrated_unit TEXT,heater_state TEXT,heater_reason TEXT,PRIMARY KEY(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id))"
  ],
  [
    "sensor_gap_markers",
    "CREATE TABLE sensor_gap_markers (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL,range_end INTEGER NOT NULL CHECK(range_end>=sequence),reason TEXT NOT NULL,PRIMARY KEY(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id,sequence) REFERENCES sensor_events(producer_id,generation_id,sequence))"
  ],
  [
    "sensor_activation_authorizations",
    "CREATE TABLE sensor_activation_authorizations (activation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,expires_at INTEGER NOT NULL,artifact TEXT NOT NULL,artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),signature TEXT NOT NULL CHECK(length(signature)=64),signing_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id),created_at_ms INTEGER NOT NULL,UNIQUE(node_id,artifact_sha256))"
  ],
  [
    "sensor_activation_transitions",
    "CREATE TABLE sensor_activation_transitions (activation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,authorization_sha256 TEXT NOT NULL CHECK(length(authorization_sha256)=64),final_sample_high_water INTEGER NOT NULL CHECK(final_sample_high_water>=0),committed_at INTEGER NOT NULL,receipt TEXT NOT NULL,receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64) UNIQUE,signature TEXT NOT NULL CHECK(length(signature)=64),signing_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id),server_transitioned_at_ms INTEGER NOT NULL,FOREIGN KEY(activation_id) REFERENCES sensor_activation_authorizations(activation_id))"
  ],
  [
    "sensor_activation_old_watermarks",
    "CREATE TABLE sensor_activation_old_watermarks (activation_id TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,final_sequence INTEGER NOT NULL CHECK(final_sequence>=0),PRIMARY KEY(activation_id,producer_id,generation_id),FOREIGN KEY(activation_id) REFERENCES sensor_activation_transitions(activation_id),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id))"
  ],
  [
    "sensor_activation_new_generations",
    "CREATE TABLE sensor_activation_new_generations (activation_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,fence INTEGER NOT NULL CHECK(fence>0),PRIMARY KEY(activation_id,terrarium_id,label),UNIQUE(activation_id,producer_id,generation_id),FOREIGN KEY(activation_id) REFERENCES sensor_activation_transitions(activation_id),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id))"
  ],
  [
    "sensor_migration_checkpoints",
    "CREATE TABLE sensor_migration_checkpoints (operation_id TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('premap-retired','epoch-transitioned','pre-apply','import-complete','gate3c-verified')),parent_phase TEXT,artifact_role TEXT NOT NULL CHECK(artifact_role IN ('prefence_rehearsal','postfence_final','gate3c_verification')),metadata_sha256 TEXT NOT NULL CHECK(length(metadata_sha256)=64 AND metadata_sha256 NOT GLOB '*[^0-9a-f]*'),snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),dry_run_id TEXT NOT NULL CHECK(length(dry_run_id)=64 AND dry_run_id NOT GLOB '*[^0-9a-f]*'),source_namespace TEXT NOT NULL,source_timezone TEXT NOT NULL,dst_policy TEXT NOT NULL CHECK(dst_policy IN ('ambiguous-reject_nonexistent-reject','ambiguous-earlier_nonexistent-reject','ambiguous-later_nonexistent-reject')),allocation_policy_sha256 TEXT NOT NULL CHECK(length(allocation_policy_sha256)=64 AND allocation_policy_sha256 NOT GLOB '*[^0-9a-f]*'),source_mapping_proof_sha256 TEXT NOT NULL CHECK(length(source_mapping_proof_sha256)=64 AND source_mapping_proof_sha256 NOT GLOB '*[^0-9a-f]*'),premap_evidence_manifest_sha256 TEXT NOT NULL CHECK(length(premap_evidence_manifest_sha256)=64 AND premap_evidence_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),mapping_manifest_sha256 TEXT NOT NULL CHECK(length(mapping_manifest_sha256)=64 AND mapping_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),expected_ledger_root_sha256 TEXT NOT NULL CHECK(length(expected_ledger_root_sha256)=64 AND expected_ledger_root_sha256 NOT GLOB '*[^0-9a-f]*'),report_sha256 TEXT NOT NULL CHECK(length(report_sha256)=64 AND report_sha256 NOT GLOB '*[^0-9a-f]*'),sensor_samples_high_water INTEGER NOT NULL CHECK(sensor_samples_high_water>=0),sensor_readings_row_count INTEGER NOT NULL CHECK(sensor_readings_row_count>=0),sensor_readings_sorted_key_sha256 TEXT NOT NULL CHECK(length(sensor_readings_sorted_key_sha256)=64 AND sensor_readings_sorted_key_sha256 NOT GLOB '*[^0-9a-f]*'),sensor_readings_secondary_row_count INTEGER NOT NULL CHECK(sensor_readings_secondary_row_count>=0),sensor_readings_secondary_sorted_key_sha256 TEXT NOT NULL CHECK(length(sensor_readings_secondary_sorted_key_sha256)=64 AND sensor_readings_secondary_sorted_key_sha256 NOT GLOB '*[^0-9a-f]*'),manifest_entry_count INTEGER NOT NULL CHECK(manifest_entry_count>=0),chunk_entry_limit INTEGER CHECK(chunk_entry_limit BETWEEN 1 AND 1000),activation_id TEXT NOT NULL,authorization_sha256 TEXT NOT NULL CHECK(length(authorization_sha256)=64 AND authorization_sha256 NOT GLOB '*[^0-9a-f]*'),receipt_sha256 TEXT CHECK(receipt_sha256 IS NULL OR (length(receipt_sha256)=64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*')),verification_root_sha256 TEXT CHECK(verification_root_sha256 IS NULL OR (length(verification_root_sha256)=64 AND verification_root_sha256 NOT GLOB '*[^0-9a-f]*')),committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),PRIMARY KEY(operation_id,phase),UNIQUE(phase),FOREIGN KEY(operation_id,parent_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),FOREIGN KEY(activation_id,authorization_sha256) REFERENCES sensor_activation_authorizations(activation_id,artifact_sha256),FOREIGN KEY(activation_id,receipt_sha256) REFERENCES sensor_activation_transitions(activation_id,receipt_sha256),CHECK((phase='premap-retired' AND parent_phase IS NULL AND artifact_role='prefence_rehearsal' AND receipt_sha256 IS NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NULL) OR (phase='epoch-transitioned' AND parent_phase='premap-retired' AND artifact_role='prefence_rehearsal' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NULL) OR (phase='pre-apply' AND parent_phase='epoch-transitioned' AND artifact_role='postfence_final' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NOT NULL) OR (phase='import-complete' AND parent_phase='pre-apply' AND artifact_role='postfence_final' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NOT NULL) OR (phase='gate3c-verified' AND parent_phase='import-complete' AND artifact_role='gate3c_verification' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NOT NULL AND chunk_entry_limit IS NOT NULL)))"
  ],
  [
    "sensor_migration_checkpoint_watermarks",
    "CREATE TABLE sensor_migration_checkpoint_watermarks (operation_id TEXT NOT NULL,phase TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,final_sequence INTEGER NOT NULL CHECK(final_sequence BETWEEN 0 AND 9007199254740991),PRIMARY KEY(operation_id,phase,producer_id,generation_id),FOREIGN KEY(operation_id,phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id),CHECK(phase!='premap-retired' OR final_sequence=62))"
  ],
  [
    "sensor_migration_premap_exclusions",
    "CREATE TABLE sensor_migration_premap_exclusions (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 62),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),event_type TEXT NOT NULL CHECK(event_type='reading'),operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='premap-retired'),premap_evidence_manifest_sha256 TEXT NOT NULL CHECK(length(premap_evidence_manifest_sha256)=64 AND premap_evidence_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),retired_at_ms INTEGER NOT NULL CHECK(retired_at_ms>=0),PRIMARY KEY(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase) DEFERRABLE INITIALLY DEFERRED)"
  ],
  [
    "sensor_migration_allocations",
    "CREATE TABLE sensor_migration_allocations (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),source_namespace TEXT NOT NULL,migration_principal_id TEXT NOT NULL,allocation_policy_sha256 TEXT NOT NULL CHECK(length(allocation_policy_sha256)=64 AND allocation_policy_sha256 NOT GLOB '*[^0-9a-f]*'),terrarium_id TEXT NOT NULL,label TEXT NOT NULL,producer_id TEXT NOT NULL,producer_allocation TEXT NOT NULL CHECK(producer_allocation IN ('existing_exact','reserve_missing_exact_scope')),producer_node_id TEXT NOT NULL,generation_id TEXT NOT NULL,generation_purpose TEXT NOT NULL CHECK(generation_purpose='legacy_import'),generation_state TEXT NOT NULL CHECK(generation_state='retired'),sequence_start INTEGER NOT NULL CHECK(sequence_start>=1),sequence_end INTEGER NOT NULL CHECK(sequence_end>=sequence_start),sentinel_config_revision_id TEXT NOT NULL,sentinel_config_revision_sha256 TEXT NOT NULL CHECK(length(sentinel_config_revision_sha256)=64 AND sentinel_config_revision_sha256 NOT GLOB '*[^0-9a-f]*'),sentinel_calibration_revision_id TEXT NOT NULL,sentinel_calibration_revision_sha256 TEXT NOT NULL CHECK(length(sentinel_calibration_revision_sha256)=64 AND sentinel_calibration_revision_sha256 NOT GLOB '*[^0-9a-f]*'),materialized_at_ms INTEGER NOT NULL CHECK(materialized_at_ms>=0),PRIMARY KEY(operation_id,terrarium_id,label),UNIQUE(terrarium_id,label),UNIQUE(producer_id,generation_id),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase) DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(producer_id,producer_node_id,terrarium_id,label) REFERENCES sensor_producers(producer_id,node_id,terrarium_id,label),FOREIGN KEY(producer_id,generation_id,terrarium_id,label,generation_purpose,generation_state) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose,state),FOREIGN KEY(sentinel_config_revision_id,terrarium_id,label,sentinel_config_revision_sha256) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(sentinel_calibration_revision_id,terrarium_id,label,sentinel_calibration_revision_sha256) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(producer_id,generation_id,sentinel_config_revision_id,sentinel_calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id))"
  ],
  [
    "sensor_migration_lineage",
    "CREATE TABLE sensor_migration_lineage (legacy_id TEXT PRIMARY KEY CHECK(length(legacy_id)=64 AND legacy_id NOT GLOB '*[^0-9a-f]*'),identity_domain TEXT NOT NULL CHECK(identity_domain='bw07-legacy-event-v2'),source_namespace TEXT NOT NULL,source_table TEXT NOT NULL CHECK(source_table IN ('sensor_samples','sensor_readings')),primary_key_kind TEXT NOT NULL CHECK(primary_key_kind IN ('sqlite-integer','sqlite-text')),primary_key_bytes BLOB NOT NULL CHECK(typeof(primary_key_bytes)='blob' AND length(primary_key_bytes)>0),projection_name TEXT NOT NULL,event_id TEXT NOT NULL UNIQUE CHECK(length(event_id)=64 AND event_id NOT GLOB '*[^0-9a-f]*'),producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker')),operation_id TEXT NOT NULL,allocation_terrarium_id TEXT NOT NULL,allocation_label TEXT NOT NULL,snapshot_sha256 TEXT NOT NULL,dry_run_id TEXT NOT NULL,allocation_policy_sha256 TEXT NOT NULL,premap_evidence_manifest_sha256 TEXT NOT NULL,mapping_manifest_sha256 TEXT NOT NULL,allocation_kind TEXT NOT NULL CHECK(allocation_kind IN ('legacy_import','mapped_capture')),raw_status TEXT NOT NULL CHECK(raw_status IN ('known','unknown')),revision_status TEXT NOT NULL CHECK(revision_status IN ('known','unknown')),imported_at_ms INTEGER NOT NULL CHECK(imported_at_ms>=0),UNIQUE(identity_domain,source_namespace,source_table,primary_key_kind,primary_key_bytes,projection_name),UNIQUE(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type),FOREIGN KEY(operation_id,allocation_terrarium_id,allocation_label) REFERENCES sensor_migration_allocations(operation_id,terrarium_id,label),CHECK((source_table='sensor_samples' AND primary_key_kind='sqlite-integer' AND projection_name IN ('temperature','humidity','heater-marker')) OR (source_table='sensor_readings' AND primary_key_kind='sqlite-text' AND projection_name IN ('upper-perch-temperature','upper-perch-humidity','shaded-canopy-temperature','shaded-canopy-humidity','mid-tier-temperature','mid-tier-humidity','forest-floor-temperature','forest-floor-humidity'))),CHECK((allocation_kind='legacy_import' AND raw_status='unknown' AND revision_status='unknown') OR (allocation_kind='mapped_capture' AND raw_status='known' AND revision_status='known')))"
  ],
  [
    "sensor_migration_chunk_checkpoints",
    "CREATE TABLE sensor_migration_chunk_checkpoints (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),chunk_ordinal INTEGER NOT NULL CHECK(chunk_ordinal>=1),first_manifest_ordinal INTEGER NOT NULL CHECK(first_manifest_ordinal>=0),last_manifest_ordinal INTEGER NOT NULL CHECK(last_manifest_ordinal>=first_manifest_ordinal),first_legacy_id TEXT NOT NULL,last_legacy_id TEXT NOT NULL,entry_count INTEGER NOT NULL CHECK(entry_count=last_manifest_ordinal-first_manifest_ordinal+1),legacy_entry_count INTEGER NOT NULL CHECK(legacy_entry_count>=0),mapped_entry_count INTEGER NOT NULL CHECK(mapped_entry_count>=0),inserted_event_count INTEGER NOT NULL,inserted_lineage_count INTEGER NOT NULL,chunk_root_sha256 TEXT NOT NULL CHECK(length(chunk_root_sha256)=64 AND chunk_root_sha256 NOT GLOB '*[^0-9a-f]*'),committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),PRIMARY KEY(operation_id,chunk_ordinal),UNIQUE(operation_id,first_manifest_ordinal),UNIQUE(operation_id,last_manifest_ordinal),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),CHECK(legacy_entry_count+mapped_entry_count=entry_count),CHECK(legacy_entry_count<=inserted_event_count AND inserted_event_count<=entry_count),CHECK(inserted_lineage_count=entry_count))"
  ],
  [
    "sensor_migration_mapped_baseline",
    "CREATE TABLE sensor_migration_mapped_baseline (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),legacy_id TEXT NOT NULL CHECK(length(legacy_id)=64 AND legacy_id NOT GLOB '*[^0-9a-f]*'),producer_id TEXT NOT NULL CHECK(length(producer_id)>0 AND producer_id NOT GLOB '*[^A-Za-z0-9_-]*'),generation_id TEXT NOT NULL CHECK(length(generation_id)>0 AND generation_id NOT GLOB '*[^A-Za-z0-9_-]*'),sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker')),action TEXT NOT NULL CHECK(action IN ('compare_existing','insert_missing')),snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),dry_run_id TEXT NOT NULL CHECK(length(dry_run_id)=64 AND dry_run_id NOT GLOB '*[^0-9a-f]*'),mapping_manifest_sha256 TEXT NOT NULL CHECK(length(mapping_manifest_sha256)=64 AND mapping_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),PRIMARY KEY(operation_id,legacy_id),UNIQUE(operation_id,producer_id,generation_id,sequence),FOREIGN KEY(operation_id,checkpoint_phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256) REFERENCES sensor_migration_checkpoints(operation_id,phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256))"
  ],
  [
    "sensor_writer_coordinator",
    "CREATE TABLE sensor_writer_coordinator (singleton INTEGER PRIMARY KEY CHECK(singleton=1),operation_id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,type TEXT NOT NULL CHECK(type IN ('ingest','import','config','restore','retention')),scope TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('draining','held','blocked')),started_at_ms INTEGER NOT NULL,heartbeat_at_ms INTEGER NOT NULL,recovery_metadata TEXT)"
  ],
  [
    "sensor_assignment_node_maps",
    "CREATE TABLE sensor_assignment_node_maps (node_id TEXT PRIMARY KEY CHECK(length(node_id) BETWEEN 1 AND 64 AND node_id NOT GLOB '*[^A-Za-z0-9_-]*'),map_blob BLOB NOT NULL CHECK(typeof(map_blob)='blob' AND length(map_blob) BETWEEN 1 AND 16384),map_hash TEXT NOT NULL CHECK(length(map_hash)=64 AND map_hash NOT GLOB '*[^0-9a-f]*'),node_version TEXT NOT NULL CHECK(length(node_version)=64 AND node_version NOT GLOB '*[^0-9a-f]*'),updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 9007199254740991),CHECK(map_hash=node_version))"
  ],
  [
    "sensor_assignment_operations",
    "CREATE TABLE sensor_assignment_operations (operation_id TEXT PRIMARY KEY CHECK(typeof(operation_id)='text' AND length(operation_id)=36 AND lower(operation_id)=operation_id AND substr(operation_id,9,1)='-' AND substr(operation_id,14,1)='-' AND substr(operation_id,19,1)='-' AND substr(operation_id,24,1)='-' AND length(replace(operation_id,'-',''))=32 AND operation_id NOT GLOB '*[^0-9a-f-]*' AND substr(operation_id,15,1)='4' AND substr(operation_id,20,1) IN ('8','9','a','b')),node_id TEXT NOT NULL CHECK(length(node_id) BETWEEN 1 AND 64 AND node_id NOT GLOB '*[^A-Za-z0-9_-]*'),desired_blob BLOB NOT NULL CHECK(typeof(desired_blob)='blob' AND length(desired_blob) BETWEEN 1 AND 16384),desired_hash TEXT NOT NULL CHECK(length(desired_hash)=64 AND desired_hash NOT GLOB '*[^0-9a-f]*'),operation_set_blob BLOB NOT NULL CHECK(typeof(operation_set_blob)='blob' AND length(operation_set_blob) BETWEEN 1 AND 16384),operation_set_hash TEXT NOT NULL CHECK(length(operation_set_hash)=64 AND operation_set_hash NOT GLOB '*[^0-9a-f]*'),phase TEXT NOT NULL CHECK(phase IN ('requested','published','acknowledged','switched','committed','cancelled')),blocked_code TEXT,blocked_from_phase TEXT CHECK(blocked_from_phase IS NULL OR blocked_from_phase IN ('requested','published','acknowledged','switched')),blocked_at_ms INTEGER CHECK(blocked_at_ms IS NULL OR blocked_at_ms BETWEEN 0 AND 9007199254740991),pinned_credential_id TEXT,requested_at_ms INTEGER NOT NULL CHECK(typeof(requested_at_ms)='integer' AND requested_at_ms BETWEEN 0 AND 9007199254740991),published_at_ms INTEGER CHECK(published_at_ms IS NULL OR published_at_ms BETWEEN 0 AND 9007199254740991),acknowledged_at_ms INTEGER CHECK(acknowledged_at_ms IS NULL OR acknowledged_at_ms BETWEEN 0 AND 9007199254740991),switched_at_ms INTEGER CHECK(switched_at_ms IS NULL OR switched_at_ms BETWEEN 0 AND 9007199254740991),committed_at_ms INTEGER CHECK(committed_at_ms IS NULL OR committed_at_ms BETWEEN 0 AND 9007199254740991),cancelled_at_ms INTEGER CHECK(cancelled_at_ms IS NULL OR cancelled_at_ms BETWEEN 0 AND 9007199254740991),state_changed_at_ms INTEGER NOT NULL CHECK(typeof(state_changed_at_ms)='integer' AND state_changed_at_ms BETWEEN 0 AND 9007199254740991),UNIQUE(operation_id,node_id),UNIQUE(operation_id,pinned_credential_id),FOREIGN KEY(operation_id,node_id) REFERENCES sensor_assignment_requests(operation_id,node_id),FOREIGN KEY(pinned_credential_id) REFERENCES sensor_node_credentials(credential_id),CHECK((blocked_code IS NULL AND blocked_from_phase IS NULL AND blocked_at_ms IS NULL) OR (blocked_code IS NOT NULL AND length(blocked_code) BETWEEN 1 AND 128 AND blocked_from_phase=phase AND blocked_at_ms IS NOT NULL AND phase NOT IN ('committed','cancelled'))),CHECK((phase='requested' AND pinned_credential_id IS NULL AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='published' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='acknowledged' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='switched' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NULL) OR (phase='committed' AND pinned_credential_id IS NOT NULL AND published_at_ms IS NOT NULL AND acknowledged_at_ms IS NOT NULL AND switched_at_ms IS NOT NULL AND committed_at_ms IS NOT NULL AND cancelled_at_ms IS NULL) OR (phase='cancelled' AND pinned_credential_id IS NULL AND published_at_ms IS NULL AND acknowledged_at_ms IS NULL AND switched_at_ms IS NULL AND committed_at_ms IS NULL AND cancelled_at_ms IS NOT NULL)))"
  ],
  [
    "sensor_assignment_requests",
    "CREATE TABLE sensor_assignment_requests (operation_id TEXT PRIMARY KEY CHECK(typeof(operation_id)='text' AND length(operation_id)=36 AND lower(operation_id)=operation_id AND substr(operation_id,9,1)='-' AND substr(operation_id,14,1)='-' AND substr(operation_id,19,1)='-' AND substr(operation_id,24,1)='-' AND length(replace(operation_id,'-',''))=32 AND operation_id NOT GLOB '*[^0-9a-f-]*' AND substr(operation_id,15,1)='4' AND substr(operation_id,20,1) IN ('8','9','a','b')),node_id TEXT NOT NULL CHECK(length(node_id) BETWEEN 1 AND 64 AND node_id NOT GLOB '*[^A-Za-z0-9_-]*'),base_version TEXT NOT NULL CHECK(length(base_version)=64 AND base_version NOT GLOB '*[^0-9a-f]*'),intent TEXT NOT NULL CHECK(intent IN ('save','start_fresh')),history_policy TEXT NOT NULL CHECK(history_policy='preserve'),confirm_remove_all INTEGER NOT NULL CHECK(typeof(confirm_remove_all)='integer' AND confirm_remove_all IN (0,1)),request_blob BLOB NOT NULL CHECK(typeof(request_blob)='blob' AND length(request_blob) BETWEEN 1 AND 16384),request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),result TEXT NOT NULL CHECK(result IN ('no_change','transition')),result_node_version TEXT CHECK(result_node_version IS NULL OR (length(result_node_version)=64 AND result_node_version NOT GLOB '*[^0-9a-f]*')),transition_operation_id TEXT,created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),UNIQUE(operation_id,node_id),FOREIGN KEY(transition_operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED,CHECK((result='no_change' AND result_node_version=base_version AND transition_operation_id IS NULL) OR (result='transition' AND result_node_version IS NULL AND transition_operation_id=operation_id)))"
  ],
  [
    "sensor_assignment_request_probes",
    "CREATE TABLE sensor_assignment_request_probes (operation_id TEXT NOT NULL,channel INTEGER NOT NULL CHECK(channel BETWEEN 0 AND 7),terrarium TEXT COLLATE BINARY NOT NULL,label TEXT COLLATE BINARY NOT NULL,PRIMARY KEY(operation_id,channel),UNIQUE(operation_id,terrarium,label),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id) ON DELETE RESTRICT)"
  ],
  [
    "sensor_assignment_request_resets",
    "CREATE TABLE sensor_assignment_request_resets (operation_id TEXT NOT NULL,terrarium TEXT COLLATE BINARY NOT NULL,label TEXT COLLATE BINARY NOT NULL,PRIMARY KEY(operation_id,terrarium,label),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id) ON DELETE RESTRICT)"
  ],
  [
    "sensor_assignment_entries",
    "CREATE TABLE sensor_assignment_entries (operation_id TEXT NOT NULL,ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 15),kind TEXT NOT NULL CHECK(kind IN ('retained','replaced','added','removed')),terrarium TEXT COLLATE BINARY NOT NULL,label TEXT COLLATE BINARY NOT NULL,old_producer_id TEXT,old_generation_id TEXT,old_fence INTEGER,old_purpose TEXT,old_config_revision_id TEXT,old_config_hash TEXT,old_calibration_revision_id TEXT,old_calibration_hash TEXT,new_producer_id TEXT,new_generation_id TEXT,new_fence INTEGER,new_purpose TEXT,new_config_revision_id TEXT,new_config_hash TEXT,new_calibration_revision_id TEXT,new_calibration_hash TEXT,PRIMARY KEY(operation_id,ordinal),UNIQUE(operation_id,terrarium,label),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(old_producer_id,old_generation_id,terrarium,label,old_purpose) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose),FOREIGN KEY(new_producer_id,new_generation_id,terrarium,label,new_purpose) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose),FOREIGN KEY(old_config_revision_id,terrarium,label,old_config_hash) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(old_calibration_revision_id,terrarium,label,old_calibration_hash) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(new_config_revision_id,terrarium,label,new_config_hash) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(new_calibration_revision_id,terrarium,label,new_calibration_hash) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),CHECK((old_producer_id IS NULL)=(old_generation_id IS NULL AND old_fence IS NULL AND old_purpose IS NULL AND old_config_revision_id IS NULL AND old_config_hash IS NULL AND old_calibration_revision_id IS NULL AND old_calibration_hash IS NULL)),CHECK((new_producer_id IS NULL)=(new_generation_id IS NULL AND new_fence IS NULL AND new_purpose IS NULL AND new_config_revision_id IS NULL AND new_config_hash IS NULL AND new_calibration_revision_id IS NULL AND new_calibration_hash IS NULL)),CHECK((kind='added' AND old_producer_id IS NULL AND new_producer_id IS NOT NULL) OR (kind='removed' AND old_producer_id IS NOT NULL AND new_producer_id IS NULL) OR (kind IN ('retained','replaced') AND old_producer_id IS NOT NULL AND new_producer_id IS NOT NULL)))"
  ],
  [
    "sensor_assignment_scope_reservations",
    "CREATE TABLE sensor_assignment_scope_reservations (terrarium TEXT COLLATE BINARY NOT NULL,label TEXT COLLATE BINARY NOT NULL,operation_id TEXT NOT NULL,reserved_at_ms INTEGER NOT NULL CHECK(typeof(reserved_at_ms)='integer' AND reserved_at_ms BETWEEN 0 AND 9007199254740991),PRIMARY KEY(terrarium,label),UNIQUE(operation_id,terrarium,label),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id) DEFERRABLE INITIALLY DEFERRED)"
  ],
  [
    "sensor_assignment_state_events",
    "CREATE TABLE sensor_assignment_state_events (operation_id TEXT NOT NULL,ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 9007199254740991),event_type TEXT NOT NULL CHECK(event_type IN ('requested','published','acknowledged','switched','committed','cancelled','blocked','cleared')),from_phase TEXT CHECK(from_phase IS NULL OR from_phase IN ('requested','published','acknowledged','switched','committed','cancelled')),to_phase TEXT NOT NULL CHECK(to_phase IN ('requested','published','acknowledged','switched','committed','cancelled')),blocked_code TEXT,blocked_from_phase TEXT,occurred_at_ms INTEGER NOT NULL CHECK(typeof(occurred_at_ms)='integer' AND occurred_at_ms BETWEEN 0 AND 9007199254740991),PRIMARY KEY(operation_id,ordinal),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id),CHECK((event_type IN ('requested','published','acknowledged','switched','committed','cancelled') AND blocked_code IS NULL AND blocked_from_phase IS NULL) OR (event_type IN ('blocked','cleared') AND blocked_code IS NOT NULL AND blocked_from_phase=to_phase AND from_phase=to_phase)))"
  ],
  [
    "sensor_assignment_publications",
    "CREATE TABLE sensor_assignment_publications (operation_id TEXT PRIMARY KEY,publication_blob BLOB NOT NULL CHECK(typeof(publication_blob)='blob' AND length(publication_blob) BETWEEN 1 AND 16384),publication_hash TEXT NOT NULL CHECK(length(publication_hash)=64 AND publication_hash NOT GLOB '*[^0-9a-f]*'),signature TEXT NOT NULL CHECK(length(signature)=64 AND signature NOT GLOB '*[^0-9a-f]*'),signing_credential_id TEXT NOT NULL,published_at_ms INTEGER NOT NULL CHECK(typeof(published_at_ms)='integer' AND published_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(operation_id,signing_credential_id) REFERENCES sensor_assignment_operations(operation_id,pinned_credential_id) DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(signing_credential_id) REFERENCES sensor_node_credentials(credential_id))"
  ],
  [
    "sensor_assignment_artifacts",
    "CREATE TABLE sensor_assignment_artifacts (operation_id TEXT PRIMARY KEY,authorization_blob BLOB NOT NULL CHECK(typeof(authorization_blob)='blob' AND length(authorization_blob) BETWEEN 1 AND 16384),authorization_hash TEXT NOT NULL CHECK(length(authorization_hash)=64 AND authorization_hash NOT GLOB '*[^0-9a-f]*'),authorization_signature TEXT NOT NULL CHECK(length(authorization_signature)=64 AND authorization_signature NOT GLOB '*[^0-9a-f]*'),authorization_expires_at INTEGER NOT NULL CHECK(authorization_expires_at=9007199254740991),grant_blob BLOB NOT NULL CHECK(typeof(grant_blob)='blob' AND length(grant_blob) BETWEEN 1 AND 16384),grant_hash TEXT NOT NULL CHECK(length(grant_hash)=64 AND grant_hash NOT GLOB '*[^0-9a-f]*'),grant_signature TEXT NOT NULL CHECK(length(grant_signature)=64 AND grant_signature NOT GLOB '*[^0-9a-f]*'),grant_expires_at INTEGER NOT NULL CHECK(grant_expires_at=9007199254740991),signing_credential_id TEXT NOT NULL,created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(operation_id,signing_credential_id) REFERENCES sensor_assignment_operations(operation_id,pinned_credential_id),FOREIGN KEY(signing_credential_id) REFERENCES sensor_node_credentials(credential_id))"
  ],
  [
    "sensor_assignment_receipts",
    "CREATE TABLE sensor_assignment_receipts (operation_id TEXT PRIMARY KEY,receipt_blob BLOB NOT NULL CHECK(typeof(receipt_blob)='blob' AND length(receipt_blob) BETWEEN 1 AND 32768),receipt_hash TEXT NOT NULL UNIQUE CHECK(length(receipt_hash)=64 AND receipt_hash NOT GLOB '*[^0-9a-f]*'),accepted_transport_signer TEXT NOT NULL,signature TEXT NOT NULL CHECK(length(signature)=64 AND signature NOT GLOB '*[^0-9a-f]*'),accepted_at_ms INTEGER NOT NULL CHECK(typeof(accepted_at_ms)='integer' AND accepted_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_operations(operation_id),FOREIGN KEY(accepted_transport_signer) REFERENCES sensor_node_credentials(credential_id))"
  ],
  [
    "sensor_assignment_closing_watermarks",
    "CREATE TABLE sensor_assignment_closing_watermarks (operation_id TEXT NOT NULL,entry_ordinal INTEGER NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,terrarium TEXT COLLATE BINARY NOT NULL,label TEXT COLLATE BINARY NOT NULL,fence INTEGER NOT NULL CHECK(fence BETWEEN 1 AND 9007199254740991),purpose TEXT NOT NULL CHECK(purpose='capture'),config_revision_id TEXT NOT NULL,config_hash TEXT NOT NULL CHECK(length(config_hash)=64 AND config_hash NOT GLOB '*[^0-9a-f]*'),calibration_revision_id TEXT NOT NULL,calibration_hash TEXT NOT NULL CHECK(length(calibration_hash)=64 AND calibration_hash NOT GLOB '*[^0-9a-f]*'),server_max_sequence INTEGER NOT NULL CHECK(server_max_sequence BETWEEN 0 AND 9007199254740991),final_sequence INTEGER NOT NULL CHECK(final_sequence BETWEEN 0 AND 9007199254740991),committed_at_ms INTEGER NOT NULL CHECK(typeof(committed_at_ms)='integer' AND committed_at_ms BETWEEN 0 AND 9007199254740991),PRIMARY KEY(producer_id,generation_id),UNIQUE(operation_id,entry_ordinal),CHECK(server_max_sequence<=final_sequence),FOREIGN KEY(operation_id,entry_ordinal) REFERENCES sensor_assignment_entries(operation_id,ordinal),FOREIGN KEY(producer_id,generation_id,terrarium,label,purpose) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose),FOREIGN KEY(config_revision_id,terrarium,label,config_hash) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(calibration_revision_id,terrarium,label,calibration_hash) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash))"
  ],
  [
    "sensor_assignment_credential_finalizations",
    "CREATE TABLE sensor_assignment_credential_finalizations (credential_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,finalized_at_ms INTEGER NOT NULL CHECK(typeof(finalized_at_ms)='integer' AND finalized_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(credential_id) REFERENCES sensor_node_credentials(credential_id))"
  ],
  [
    "sensor_logical_series",
    "CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,recorded_label TEXT NOT NULL,name TEXT NOT NULL,purpose TEXT NOT NULL,name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND 9007199254740991),status TEXT NOT NULL CHECK(status IN ('active','staged','retired','detached')),created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms)='integer' AND updated_at_ms BETWEEN 0 AND 9007199254740991), purpose_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND 9007199254740991))"
  ],
  [
    "sensor_logical_name_reservations",
    "CREATE TABLE sensor_logical_name_reservations (terrarium_id TEXT NOT NULL,name TEXT NOT NULL,series_id TEXT NOT NULL,reserved_at_ms INTEGER NOT NULL CHECK(typeof(reserved_at_ms)='integer' AND reserved_at_ms BETWEEN 0 AND 9007199254740991),PRIMARY KEY(terrarium_id,name),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))"
  ],
  [
    "sensor_logical_name_events",
    "CREATE TABLE sensor_logical_name_events (event_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL,series_id TEXT NOT NULL,prior_name TEXT NOT NULL,new_name TEXT NOT NULL,prior_version INTEGER NOT NULL CHECK(typeof(prior_version)='integer' AND prior_version BETWEEN 1 AND 9007199254740991),new_version INTEGER NOT NULL CHECK(typeof(new_version)='integer' AND new_version BETWEEN 1 AND 9007199254740991),request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),entry_sha256 TEXT NOT NULL CHECK(length(entry_sha256)=64 AND entry_sha256 NOT GLOB '*[^0-9a-f]*'),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))"
  ],
  [
    "sensor_logical_memberships",
    "CREATE TABLE sensor_logical_memberships (series_id TEXT NOT NULL,producer_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,recorded_label TEXT NOT NULL,reason TEXT NOT NULL CHECK(reason IN ('v9_seed','assignment','restore')),linked_at_ms INTEGER NOT NULL CHECK(typeof(linked_at_ms)='integer' AND linked_at_ms BETWEEN 0 AND 9007199254740991),PRIMARY KEY(series_id,producer_id),UNIQUE(producer_id),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))"
  ],
  [
    "sensor_logical_intents",
    "CREATE TABLE sensor_logical_intents (operation_id TEXT PRIMARY KEY,contract_version TEXT NOT NULL CHECK(contract_version IN ('sensor-logical-assignment-v1','sensor-logical-reassignment-v1','sensor-logical-move-destination-v1')),intent_blob BLOB NOT NULL CHECK(typeof(intent_blob)='blob' AND length(intent_blob) BETWEEN 1 AND 16384),intent_hash TEXT NOT NULL CHECK(length(intent_hash)=64 AND intent_hash NOT GLOB '*[^0-9a-f]*'),series_id TEXT NOT NULL,created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(operation_id) REFERENCES sensor_assignment_requests(operation_id))"
  ],
  [
    "sensor_logical_rename_requests",
    "CREATE TABLE sensor_logical_rename_requests (operation_id TEXT PRIMARY KEY,series_id TEXT NOT NULL,request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),result TEXT NOT NULL CHECK(result IN ('renamed','no_change')),name TEXT NOT NULL,name_version INTEGER NOT NULL CHECK(typeof(name_version)='integer' AND name_version BETWEEN 1 AND 9007199254740991),created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id))"
  ],
  [
    "sensor_logical_purpose_requests",
    "CREATE TABLE sensor_logical_purpose_requests (operation_id TEXT PRIMARY KEY,series_id TEXT NOT NULL,base_purpose_version INTEGER NOT NULL CHECK(typeof(base_purpose_version)='integer' AND base_purpose_version BETWEEN 1 AND 9007199254740991),purpose TEXT NOT NULL,request_blob BLOB NOT NULL CHECK(typeof(request_blob)='blob' AND length(request_blob) BETWEEN 1 AND 16384),request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),result TEXT NOT NULL CHECK(result IN ('updated','no_change')),purpose_version INTEGER NOT NULL CHECK(typeof(purpose_version)='integer' AND purpose_version BETWEEN 1 AND 9007199254740991),created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id),UNIQUE(operation_id, series_id, request_sha256, purpose, purpose_version),CHECK((result='updated' AND purpose_version=base_purpose_version+1) OR (result='no_change' AND purpose_version=base_purpose_version)))"
  ],
  [
    "sensor_logical_purpose_events",
    "CREATE TABLE sensor_logical_purpose_events (event_id TEXT PRIMARY KEY,operation_id TEXT NOT NULL UNIQUE,series_id TEXT NOT NULL,prior_purpose TEXT NOT NULL,new_purpose TEXT NOT NULL,prior_version INTEGER NOT NULL CHECK(typeof(prior_version)='integer' AND prior_version BETWEEN 1 AND 9007199254740991),new_version INTEGER NOT NULL CHECK(typeof(new_version)='integer' AND new_version BETWEEN 1 AND 9007199254740991),request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64 AND request_sha256 NOT GLOB '*[^0-9a-f]*'),created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms)='integer' AND created_at_ms BETWEEN 0 AND 9007199254740991),entry_sha256 TEXT NOT NULL CHECK(length(entry_sha256)=64 AND entry_sha256 NOT GLOB '*[^0-9a-f]*'),FOREIGN KEY(series_id) REFERENCES sensor_logical_series(series_id),FOREIGN KEY(operation_id, series_id, request_sha256, new_purpose, new_version) REFERENCES sensor_logical_purpose_requests(operation_id, series_id, request_sha256, purpose, purpose_version),UNIQUE(series_id, prior_version),UNIQUE(series_id, new_version),CHECK(new_version=prior_version+1 AND new_purpose<>prior_purpose))"
  ],
  [
    "sensor_logical_import_applications",
    "CREATE TABLE sensor_logical_import_applications (document_sha256 TEXT PRIMARY KEY CHECK(length(document_sha256)=64 AND document_sha256 NOT GLOB '*[^0-9a-f]*'),operation_id TEXT NOT NULL UNIQUE,archive_version INTEGER NOT NULL CHECK(typeof(archive_version)='integer' AND archive_version IN (1, 2)),result_blob BLOB NOT NULL CHECK(typeof(result_blob)='blob' AND length(result_blob) BETWEEN 1 AND 16384),result_hash TEXT NOT NULL CHECK(length(result_hash)=64 AND result_hash NOT GLOB '*[^0-9a-f]*'),applied_at_ms INTEGER NOT NULL CHECK(typeof(applied_at_ms)='integer' AND applied_at_ms BETWEEN 0 AND 9007199254740991))"
  ],
  [
    "sensor_canonical_events",
    "CREATE VIEW sensor_canonical_events AS SELECT e.rowid AS event_rowid,e.* FROM sensor_events e WHERE NOT EXISTS (SELECT 1 FROM sensor_migration_premap_exclusions x WHERE x.producer_id=e.producer_id AND x.generation_id=e.generation_id AND x.sequence=e.sequence)"
  ],
  [
    "sensor_one_active_generation",
    "CREATE UNIQUE INDEX sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE purpose='capture' AND state='active'"
  ],
  [
    "sensor_one_staged_generation",
    "CREATE UNIQUE INDEX sensor_one_staged_generation ON sensor_generations(terrarium_id,label) WHERE purpose='capture' AND state='staged'"
  ],
  [
    "sensor_one_active_credential",
    "CREATE UNIQUE INDEX sensor_one_active_credential ON sensor_node_credentials(node_id) WHERE state='active'"
  ],
  [
    "sensor_one_pending_credential",
    "CREATE UNIQUE INDEX sensor_one_pending_credential ON sensor_node_credentials(node_id) WHERE state='pending'"
  ],
  [
    "sensor_credential_nonces_expiry",
    "CREATE INDEX sensor_credential_nonces_expiry ON sensor_credential_nonces(expires_at_ms)"
  ],
  [
    "sensor_events_scope_time",
    "CREATE INDEX sensor_events_scope_time ON sensor_events(terrarium_id,label,observed_at_utc,sequence)"
  ],
  [
    "sensor_generation_scope_evidence",
    "CREATE UNIQUE INDEX sensor_generation_scope_evidence ON sensor_generations(producer_id,generation_id,terrarium_id,label,purpose,state)"
  ],
  [
    "sensor_config_revision_evidence",
    "CREATE UNIQUE INDEX sensor_config_revision_evidence ON sensor_config_revisions(revision_id,terrarium_id,label,payload_hash)"
  ],
  [
    "sensor_calibration_revision_evidence",
    "CREATE UNIQUE INDEX sensor_calibration_revision_evidence ON sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash)"
  ],
  [
    "sensor_event_evidence",
    "CREATE UNIQUE INDEX sensor_event_evidence ON sensor_events(producer_id,generation_id,sequence,payload_hash,event_type)"
  ],
  [
    "sensor_activation_authorization_evidence",
    "CREATE UNIQUE INDEX sensor_activation_authorization_evidence ON sensor_activation_authorizations(activation_id,artifact_sha256)"
  ],
  [
    "sensor_activation_transition_evidence",
    "CREATE UNIQUE INDEX sensor_activation_transition_evidence ON sensor_activation_transitions(activation_id,receipt_sha256)"
  ],
  [
    "sensor_migration_checkpoint_artifact_identity",
    "CREATE UNIQUE INDEX sensor_migration_checkpoint_artifact_identity ON sensor_migration_checkpoints(operation_id,phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256)"
  ],
  [
    "sensor_producer_scope_evidence",
    "CREATE UNIQUE INDEX sensor_producer_scope_evidence ON sensor_producers(producer_id,node_id,terrarium_id,label)"
  ],
  [
    "sensor_producer_scope_lookup",
    "CREATE INDEX sensor_producer_scope_lookup ON sensor_producers(node_id,terrarium_id,label)"
  ],
  [
    "sensor_generation_lineage",
    "CREATE UNIQUE INDEX sensor_generation_lineage ON sensor_generations(producer_id,generation_id,terrarium_id,label,purpose)"
  ],
  [
    "sensor_assignment_one_unresolved_node",
    "CREATE UNIQUE INDEX sensor_assignment_one_unresolved_node ON sensor_assignment_operations(node_id) WHERE phase IN ('requested','published','acknowledged','switched')"
  ],
  [
    "sensor_assignment_reservation_operation",
    "CREATE INDEX sensor_assignment_reservation_operation ON sensor_assignment_scope_reservations(operation_id)"
  ],
  [
    "sensor_assignment_operation_recovery",
    "CREATE INDEX sensor_assignment_operation_recovery ON sensor_assignment_operations(phase,node_id)"
  ],
  [
    "sensor_assignment_credential_pins",
    "CREATE INDEX sensor_assignment_credential_pins ON sensor_assignment_operations(pinned_credential_id,phase)"
  ],
  [
    "sensor_logical_series_scope",
    "CREATE UNIQUE INDEX sensor_logical_series_scope ON sensor_logical_series(terrarium_id,recorded_label)"
  ],
  [
    "sensor_logical_series_lookup",
    "CREATE INDEX sensor_logical_series_lookup ON sensor_logical_series(terrarium_id,name)"
  ],
  [
    "migration_checkpoints_append_only_update",
    "CREATE TRIGGER migration_checkpoints_append_only_update BEFORE UPDATE ON sensor_migration_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_checkpoints_append_only_delete",
    "CREATE TRIGGER migration_checkpoints_append_only_delete BEFORE DELETE ON sensor_migration_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_checkpoint_watermarks_append_only_update",
    "CREATE TRIGGER migration_checkpoint_watermarks_append_only_update BEFORE UPDATE ON sensor_migration_checkpoint_watermarks BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_checkpoint_watermarks_append_only_delete",
    "CREATE TRIGGER migration_checkpoint_watermarks_append_only_delete BEFORE DELETE ON sensor_migration_checkpoint_watermarks BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_premap_exclusions_append_only_update",
    "CREATE TRIGGER migration_premap_exclusions_append_only_update BEFORE UPDATE ON sensor_migration_premap_exclusions BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_premap_exclusions_append_only_delete",
    "CREATE TRIGGER migration_premap_exclusions_append_only_delete BEFORE DELETE ON sensor_migration_premap_exclusions BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_allocations_append_only_update",
    "CREATE TRIGGER migration_allocations_append_only_update BEFORE UPDATE ON sensor_migration_allocations BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_allocations_append_only_delete",
    "CREATE TRIGGER migration_allocations_append_only_delete BEFORE DELETE ON sensor_migration_allocations BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_lineage_append_only_update",
    "CREATE TRIGGER migration_lineage_append_only_update BEFORE UPDATE ON sensor_migration_lineage BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_lineage_append_only_delete",
    "CREATE TRIGGER migration_lineage_append_only_delete BEFORE DELETE ON sensor_migration_lineage BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_chunk_checkpoints_append_only_update",
    "CREATE TRIGGER migration_chunk_checkpoints_append_only_update BEFORE UPDATE ON sensor_migration_chunk_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_chunk_checkpoints_append_only_delete",
    "CREATE TRIGGER migration_chunk_checkpoints_append_only_delete BEFORE DELETE ON sensor_migration_chunk_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_mapped_baseline_append_only_update",
    "CREATE TRIGGER migration_mapped_baseline_append_only_update BEFORE UPDATE ON sensor_migration_mapped_baseline BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "migration_mapped_baseline_append_only_delete",
    "CREATE TRIGGER migration_mapped_baseline_append_only_delete BEFORE DELETE ON sensor_migration_mapped_baseline BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END"
  ],
  [
    "sensor_assignment_immutable_requests",
    "CREATE TRIGGER sensor_assignment_immutable_requests BEFORE UPDATE ON sensor_assignment_requests BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_request_probes",
    "CREATE TRIGGER sensor_assignment_immutable_request_probes BEFORE UPDATE ON sensor_assignment_request_probes BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_request_resets",
    "CREATE TRIGGER sensor_assignment_immutable_request_resets BEFORE UPDATE ON sensor_assignment_request_resets BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_entries",
    "CREATE TRIGGER sensor_assignment_immutable_entries BEFORE UPDATE ON sensor_assignment_entries BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_state_events",
    "CREATE TRIGGER sensor_assignment_immutable_state_events BEFORE UPDATE ON sensor_assignment_state_events BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_publications",
    "CREATE TRIGGER sensor_assignment_immutable_publications BEFORE UPDATE ON sensor_assignment_publications BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_artifacts",
    "CREATE TRIGGER sensor_assignment_immutable_artifacts BEFORE UPDATE ON sensor_assignment_artifacts BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_receipts",
    "CREATE TRIGGER sensor_assignment_immutable_receipts BEFORE UPDATE ON sensor_assignment_receipts BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_closing_watermarks",
    "CREATE TRIGGER sensor_assignment_immutable_closing_watermarks BEFORE UPDATE ON sensor_assignment_closing_watermarks BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_credential_finalizations",
    "CREATE TRIGGER sensor_assignment_immutable_credential_finalizations BEFORE UPDATE ON sensor_assignment_credential_finalizations BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_requests_delete",
    "CREATE TRIGGER sensor_assignment_immutable_requests_delete BEFORE DELETE ON sensor_assignment_requests BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_request_probes_delete",
    "CREATE TRIGGER sensor_assignment_immutable_request_probes_delete BEFORE DELETE ON sensor_assignment_request_probes BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_request_resets_delete",
    "CREATE TRIGGER sensor_assignment_immutable_request_resets_delete BEFORE DELETE ON sensor_assignment_request_resets BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_entries_delete",
    "CREATE TRIGGER sensor_assignment_immutable_entries_delete BEFORE DELETE ON sensor_assignment_entries BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_state_events_delete",
    "CREATE TRIGGER sensor_assignment_immutable_state_events_delete BEFORE DELETE ON sensor_assignment_state_events BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_publications_delete",
    "CREATE TRIGGER sensor_assignment_immutable_publications_delete BEFORE DELETE ON sensor_assignment_publications BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_artifacts_delete",
    "CREATE TRIGGER sensor_assignment_immutable_artifacts_delete BEFORE DELETE ON sensor_assignment_artifacts BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_receipts_delete",
    "CREATE TRIGGER sensor_assignment_immutable_receipts_delete BEFORE DELETE ON sensor_assignment_receipts BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_closing_watermarks_delete",
    "CREATE TRIGGER sensor_assignment_immutable_closing_watermarks_delete BEFORE DELETE ON sensor_assignment_closing_watermarks BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_immutable_credential_finalizations_delete",
    "CREATE TRIGGER sensor_assignment_immutable_credential_finalizations_delete BEFORE DELETE ON sensor_assignment_credential_finalizations BEGIN SELECT RAISE(ABORT,'assignment object is immutable'); END"
  ],
  [
    "sensor_assignment_request_probes_no_replace",
    "CREATE TRIGGER sensor_assignment_request_probes_no_replace BEFORE INSERT ON sensor_assignment_request_probes WHEN EXISTS(SELECT 1 FROM sensor_assignment_request_probes WHERE operation_id=NEW.operation_id AND channel=NEW.channel) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_request_resets_no_replace",
    "CREATE TRIGGER sensor_assignment_request_resets_no_replace BEFORE INSERT ON sensor_assignment_request_resets WHEN EXISTS(SELECT 1 FROM sensor_assignment_request_resets WHERE operation_id=NEW.operation_id AND terrarium=NEW.terrarium AND label=NEW.label) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_entries_no_replace",
    "CREATE TRIGGER sensor_assignment_entries_no_replace BEFORE INSERT ON sensor_assignment_entries WHEN EXISTS(SELECT 1 FROM sensor_assignment_entries WHERE operation_id=NEW.operation_id AND ordinal=NEW.ordinal) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_state_events_no_replace",
    "CREATE TRIGGER sensor_assignment_state_events_no_replace BEFORE INSERT ON sensor_assignment_state_events WHEN EXISTS(SELECT 1 FROM sensor_assignment_state_events WHERE operation_id=NEW.operation_id AND ordinal=NEW.ordinal) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_publications_no_replace",
    "CREATE TRIGGER sensor_assignment_publications_no_replace BEFORE INSERT ON sensor_assignment_publications WHEN EXISTS(SELECT 1 FROM sensor_assignment_publications WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_artifacts_no_replace",
    "CREATE TRIGGER sensor_assignment_artifacts_no_replace BEFORE INSERT ON sensor_assignment_artifacts WHEN EXISTS(SELECT 1 FROM sensor_assignment_artifacts WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_receipts_no_replace",
    "CREATE TRIGGER sensor_assignment_receipts_no_replace BEFORE INSERT ON sensor_assignment_receipts WHEN EXISTS(SELECT 1 FROM sensor_assignment_receipts WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_closing_watermarks_no_replace",
    "CREATE TRIGGER sensor_assignment_closing_watermarks_no_replace BEFORE INSERT ON sensor_assignment_closing_watermarks WHEN EXISTS(SELECT 1 FROM sensor_assignment_closing_watermarks WHERE producer_id=NEW.producer_id AND generation_id=NEW.generation_id) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_credential_finalizations_no_replace",
    "CREATE TRIGGER sensor_assignment_credential_finalizations_no_replace BEFORE INSERT ON sensor_assignment_credential_finalizations WHEN EXISTS(SELECT 1 FROM sensor_assignment_credential_finalizations WHERE credential_id=NEW.credential_id) BEGIN SELECT RAISE(ABORT,'assignment object already exists'); END"
  ],
  [
    "sensor_assignment_request_probe_integer_guard",
    "CREATE TRIGGER sensor_assignment_request_probe_integer_guard BEFORE INSERT ON sensor_assignment_request_probes WHEN typeof(NEW.channel)<>'integer' BEGIN SELECT RAISE(ABORT,'assignment channel must be integer'); END"
  ],
  [
    "sensor_assignment_operation_integer_insert_guard",
    "CREATE TRIGGER sensor_assignment_operation_integer_insert_guard BEFORE INSERT ON sensor_assignment_operations WHEN typeof(NEW.requested_at_ms)<>'integer' OR typeof(NEW.state_changed_at_ms)<>'integer' OR (NEW.blocked_at_ms IS NOT NULL AND typeof(NEW.blocked_at_ms)<>'integer') OR (NEW.published_at_ms IS NOT NULL AND typeof(NEW.published_at_ms)<>'integer') OR (NEW.acknowledged_at_ms IS NOT NULL AND typeof(NEW.acknowledged_at_ms)<>'integer') OR (NEW.switched_at_ms IS NOT NULL AND typeof(NEW.switched_at_ms)<>'integer') OR (NEW.committed_at_ms IS NOT NULL AND typeof(NEW.committed_at_ms)<>'integer') OR (NEW.cancelled_at_ms IS NOT NULL AND typeof(NEW.cancelled_at_ms)<>'integer') BEGIN SELECT RAISE(ABORT,'assignment timestamps must be integers'); END"
  ],
  [
    "sensor_assignment_operation_integer_update_guard",
    "CREATE TRIGGER sensor_assignment_operation_integer_update_guard BEFORE UPDATE ON sensor_assignment_operations WHEN typeof(NEW.requested_at_ms)<>'integer' OR typeof(NEW.state_changed_at_ms)<>'integer' OR (NEW.blocked_at_ms IS NOT NULL AND typeof(NEW.blocked_at_ms)<>'integer') OR (NEW.published_at_ms IS NOT NULL AND typeof(NEW.published_at_ms)<>'integer') OR (NEW.acknowledged_at_ms IS NOT NULL AND typeof(NEW.acknowledged_at_ms)<>'integer') OR (NEW.switched_at_ms IS NOT NULL AND typeof(NEW.switched_at_ms)<>'integer') OR (NEW.committed_at_ms IS NOT NULL AND typeof(NEW.committed_at_ms)<>'integer') OR (NEW.cancelled_at_ms IS NOT NULL AND typeof(NEW.cancelled_at_ms)<>'integer') BEGIN SELECT RAISE(ABORT,'assignment timestamps must be integers'); END"
  ],
  [
    "sensor_assignment_entry_integer_guard",
    "CREATE TRIGGER sensor_assignment_entry_integer_guard BEFORE INSERT ON sensor_assignment_entries WHEN typeof(NEW.ordinal)<>'integer' OR (NEW.old_fence IS NOT NULL AND typeof(NEW.old_fence)<>'integer') OR (NEW.new_fence IS NOT NULL AND typeof(NEW.new_fence)<>'integer') BEGIN SELECT RAISE(ABORT,'assignment entry integers are invalid'); END"
  ],
  [
    "sensor_assignment_watermark_integer_guard",
    "CREATE TRIGGER sensor_assignment_watermark_integer_guard BEFORE INSERT ON sensor_assignment_closing_watermarks WHEN typeof(NEW.entry_ordinal)<>'integer' OR typeof(NEW.fence)<>'integer' OR typeof(NEW.server_max_sequence)<>'integer' OR typeof(NEW.final_sequence)<>'integer' OR typeof(NEW.committed_at_ms)<>'integer' BEGIN SELECT RAISE(ABORT,'assignment watermark integers are invalid'); END"
  ],
  [
    "sensor_assignment_state_event_integer_guard",
    "CREATE TRIGGER sensor_assignment_state_event_integer_guard BEFORE INSERT ON sensor_assignment_state_events WHEN typeof(NEW.ordinal)<>'integer' OR typeof(NEW.occurred_at_ms)<>'integer' BEGIN SELECT RAISE(ABORT,'assignment state event integers are invalid'); END"
  ],
  [
    "sensor_assignment_artifact_integer_guard",
    "CREATE TRIGGER sensor_assignment_artifact_integer_guard BEFORE INSERT ON sensor_assignment_artifacts WHEN typeof(NEW.authorization_expires_at)<>'integer' OR typeof(NEW.grant_expires_at)<>'integer' OR typeof(NEW.created_at_ms)<>'integer' BEGIN SELECT RAISE(ABORT,'assignment artifact integers are invalid'); END"
  ],
  [
    "sensor_assignment_node_maps_no_replace",
    "CREATE TRIGGER sensor_assignment_node_maps_no_replace BEFORE INSERT ON sensor_assignment_node_maps WHEN EXISTS(SELECT 1 FROM sensor_assignment_node_maps WHERE node_id=NEW.node_id) BEGIN SELECT RAISE(ABORT,'assignment node map already exists'); END"
  ],
  [
    "sensor_assignment_requests_no_replace",
    "CREATE TRIGGER sensor_assignment_requests_no_replace BEFORE INSERT ON sensor_assignment_requests WHEN EXISTS(SELECT 1 FROM sensor_assignment_requests WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'assignment request already exists'); END"
  ],
  [
    "sensor_assignment_operations_no_replace",
    "CREATE TRIGGER sensor_assignment_operations_no_replace BEFORE INSERT ON sensor_assignment_operations WHEN EXISTS(SELECT 1 FROM sensor_assignment_operations WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'assignment operation already exists'); END"
  ],
  [
    "sensor_assignment_operation_immutable_fields",
    "CREATE TRIGGER sensor_assignment_operation_immutable_fields BEFORE UPDATE ON sensor_assignment_operations WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.node_id IS NOT OLD.node_id OR NEW.desired_blob IS NOT OLD.desired_blob OR NEW.desired_hash IS NOT OLD.desired_hash OR NEW.operation_set_blob IS NOT OLD.operation_set_blob OR NEW.operation_set_hash IS NOT OLD.operation_set_hash OR NEW.requested_at_ms IS NOT OLD.requested_at_ms BEGIN SELECT RAISE(ABORT,'assignment operation identity is immutable'); END"
  ],
  [
    "sensor_assignment_operation_projection_guard",
    "CREATE TRIGGER sensor_assignment_operation_projection_guard BEFORE UPDATE ON sensor_assignment_operations WHEN NEW.phase=OLD.phase AND ((NEW.pinned_credential_id IS NOT OLD.pinned_credential_id) OR (NEW.published_at_ms IS NOT OLD.published_at_ms) OR (NEW.acknowledged_at_ms IS NOT OLD.acknowledged_at_ms) OR (NEW.switched_at_ms IS NOT OLD.switched_at_ms) OR (NEW.committed_at_ms IS NOT OLD.committed_at_ms) OR (NEW.cancelled_at_ms IS NOT OLD.cancelled_at_ms) OR (NEW.state_changed_at_ms IS NOT OLD.state_changed_at_ms AND NEW.blocked_code IS OLD.blocked_code AND NEW.blocked_from_phase IS OLD.blocked_from_phase AND NEW.blocked_at_ms IS OLD.blocked_at_ms)) BEGIN SELECT RAISE(ABORT,'assignment operation projection drift'); END"
  ],
  [
    "sensor_assignment_operation_insert_guard",
    "CREATE TRIGGER sensor_assignment_operation_insert_guard BEFORE INSERT ON sensor_assignment_operations WHEN NEW.phase<>'requested' OR NEW.state_changed_at_ms<>NEW.requested_at_ms OR NOT EXISTS(SELECT 1 FROM sensor_assignment_requests r WHERE r.operation_id=NEW.operation_id AND r.node_id=NEW.node_id AND r.result='transition' AND r.transition_operation_id=NEW.operation_id) OR NOT EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.operation_id=NEW.operation_id) OR (SELECT COUNT(*) FROM sensor_assignment_scope_reservations s WHERE s.operation_id=NEW.operation_id)<>(SELECT COUNT(*) FROM sensor_assignment_entries e WHERE e.operation_id=NEW.operation_id AND e.kind='added') OR EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.operation_id=NEW.operation_id AND e.old_producer_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id WHERE p.producer_id=e.old_producer_id AND p.node_id=NEW.node_id AND p.terrarium_id=e.terrarium AND p.label=e.label AND g.generation_id=e.old_generation_id AND g.fence=e.old_fence AND g.purpose=e.old_purpose AND r.config_revision_id=e.old_config_revision_id AND r.calibration_revision_id=e.old_calibration_revision_id)) OR EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.operation_id=NEW.operation_id AND e.new_producer_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM sensor_producers p JOIN sensor_generations g ON g.producer_id=p.producer_id JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id WHERE p.producer_id=e.new_producer_id AND p.node_id=NEW.node_id AND p.terrarium_id=e.terrarium AND p.label=e.label AND g.generation_id=e.new_generation_id AND g.fence=e.new_fence AND g.purpose=e.new_purpose AND r.config_revision_id=e.new_config_revision_id AND r.calibration_revision_id=e.new_calibration_revision_id)) BEGIN SELECT RAISE(ABORT,'invalid sensor assignment operation'); END"
  ],
  [
    "sensor_assignment_operation_requested_event",
    "CREATE TRIGGER sensor_assignment_operation_requested_event AFTER INSERT ON sensor_assignment_operations BEGIN INSERT INTO sensor_assignment_state_events(operation_id,ordinal,event_type,from_phase,to_phase,blocked_code,blocked_from_phase,occurred_at_ms) VALUES(NEW.operation_id,1,'requested',NULL,'requested',NULL,NULL,NEW.requested_at_ms); END"
  ],
  [
    "sensor_assignment_operation_phase_guard",
    "CREATE TRIGGER sensor_assignment_operation_phase_guard BEFORE UPDATE OF phase,blocked_code,blocked_from_phase,blocked_at_ms ON sensor_assignment_operations WHEN OLD.phase IN ('committed','cancelled') OR NEW.operation_id IS NOT OLD.operation_id OR NEW.node_id IS NOT OLD.node_id OR NEW.desired_blob IS NOT OLD.desired_blob OR NEW.desired_hash IS NOT OLD.desired_hash OR NEW.operation_set_blob IS NOT OLD.operation_set_blob OR NEW.operation_set_hash IS NOT OLD.operation_set_hash OR NEW.requested_at_ms IS NOT OLD.requested_at_ms OR NEW.state_changed_at_ms<OLD.state_changed_at_ms OR NOT (((NEW.phase<>OLD.phase) AND OLD.blocked_code IS NULL AND NEW.blocked_code IS NULL AND ((OLD.phase='requested' AND NEW.phase IN ('published','cancelled')) OR (OLD.phase='published' AND NEW.phase='acknowledged') OR (OLD.phase='acknowledged' AND NEW.phase='switched') OR (OLD.phase='switched' AND NEW.phase='committed'))) OR (NEW.phase=OLD.phase AND ((OLD.blocked_code IS NULL AND NEW.blocked_code IS NOT NULL AND NEW.blocked_from_phase=OLD.phase AND NEW.blocked_at_ms=NEW.state_changed_at_ms) OR (OLD.blocked_code IS NOT NULL AND NEW.blocked_code IS NULL AND NEW.blocked_from_phase IS NULL AND NEW.blocked_at_ms IS NULL)))) BEGIN SELECT RAISE(ABORT,'illegal assignment phase'); END"
  ],
  [
    "sensor_assignment_operation_phase_prerequisites",
    "CREATE TRIGGER sensor_assignment_operation_phase_prerequisites BEFORE UPDATE OF phase ON sensor_assignment_operations WHEN (OLD.phase='requested' AND NEW.phase='published' AND NOT EXISTS(SELECT 1 FROM sensor_assignment_publications p WHERE p.operation_id=OLD.operation_id AND p.signing_credential_id=NEW.pinned_credential_id)) OR (OLD.phase='published' AND NEW.phase='acknowledged' AND NOT EXISTS(SELECT 1 FROM sensor_assignment_artifacts a WHERE a.operation_id=OLD.operation_id AND a.signing_credential_id=OLD.pinned_credential_id)) OR (OLD.phase='acknowledged' AND NEW.phase='switched' AND NOT EXISTS(SELECT 1 FROM sensor_assignment_receipts r WHERE r.operation_id=OLD.operation_id)) OR (OLD.phase='requested' AND NEW.phase='cancelled' AND EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_generations g ON g.producer_id=e.new_producer_id AND g.generation_id=e.new_generation_id WHERE e.operation_id=OLD.operation_id AND e.kind IN ('replaced','added') AND g.state<>'retired')) OR (OLD.phase='switched' AND NEW.phase='committed' AND (NOT EXISTS(SELECT 1 FROM sensor_assignment_node_maps m WHERE m.node_id=OLD.node_id AND m.node_version=OLD.desired_hash AND m.map_blob=OLD.desired_blob AND m.updated_at_ms=NEW.committed_at_ms) OR (SELECT COUNT(*) FROM sensor_assignment_closing_watermarks w WHERE w.operation_id=OLD.operation_id)<>(SELECT COUNT(*) FROM sensor_assignment_entries e WHERE e.operation_id=OLD.operation_id AND e.kind IN ('replaced','removed')) OR EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_generations g ON g.producer_id=e.old_producer_id AND g.generation_id=e.old_generation_id WHERE e.operation_id=OLD.operation_id AND ((e.kind='retained' AND g.state<>'active') OR (e.kind IN ('replaced','removed') AND g.state<>'retired'))) OR EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_generations g ON g.producer_id=e.new_producer_id AND g.generation_id=e.new_generation_id WHERE e.operation_id=OLD.operation_id AND e.kind IN ('replaced','added') AND g.state<>'active'))) BEGIN SELECT RAISE(ABORT,'assignment phase prerequisite failed'); END"
  ],
  [
    "sensor_assignment_operation_event",
    "CREATE TRIGGER sensor_assignment_operation_event AFTER UPDATE OF phase,blocked_code,blocked_from_phase,blocked_at_ms ON sensor_assignment_operations WHEN OLD.phase<>NEW.phase OR OLD.blocked_code IS NOT NEW.blocked_code BEGIN INSERT INTO sensor_assignment_state_events(operation_id,ordinal,event_type,from_phase,to_phase,blocked_code,blocked_from_phase,occurred_at_ms) SELECT NEW.operation_id,COALESCE(MAX(ordinal),0)+1,CASE WHEN NEW.phase<>OLD.phase THEN NEW.phase WHEN NEW.blocked_code IS NULL THEN 'cleared' ELSE 'blocked' END,OLD.phase,NEW.phase,CASE WHEN NEW.phase<>OLD.phase THEN NULL ELSE COALESCE(NEW.blocked_code,OLD.blocked_code) END,CASE WHEN NEW.phase<>OLD.phase THEN NULL ELSE NEW.phase END,NEW.state_changed_at_ms FROM sensor_assignment_state_events WHERE operation_id=NEW.operation_id; DELETE FROM sensor_assignment_scope_reservations WHERE operation_id=NEW.operation_id AND NEW.phase IN ('committed','cancelled'); END"
  ],
  [
    "sensor_assignment_reservation_guard",
    "CREATE TRIGGER sensor_assignment_reservation_guard BEFORE DELETE ON sensor_assignment_scope_reservations WHEN COALESCE((SELECT phase FROM sensor_assignment_operations WHERE operation_id=OLD.operation_id),'') NOT IN ('committed','cancelled') BEGIN SELECT RAISE(ABORT,'reservation is not terminal'); END"
  ],
  [
    "sensor_assignment_reservation_no_replace",
    "CREATE TRIGGER sensor_assignment_reservation_no_replace BEFORE INSERT ON sensor_assignment_scope_reservations WHEN EXISTS(SELECT 1 FROM sensor_assignment_scope_reservations WHERE terrarium=NEW.terrarium AND label=NEW.label) BEGIN SELECT RAISE(ABORT,'assignment scope is already reserved'); END"
  ],
  [
    "sensor_assignment_reservation_no_update",
    "CREATE TRIGGER sensor_assignment_reservation_no_update BEFORE UPDATE ON sensor_assignment_scope_reservations BEGIN SELECT RAISE(ABORT,'assignment reservation is immutable'); END"
  ],
  [
    "sensor_assignment_terminal_guard",
    "CREATE TRIGGER sensor_assignment_terminal_guard BEFORE UPDATE ON sensor_assignment_operations WHEN OLD.phase IN ('committed','cancelled') BEGIN SELECT RAISE(ABORT,'terminal operation is immutable'); END"
  ],
  [
    "sensor_assignment_operations_no_delete",
    "CREATE TRIGGER sensor_assignment_operations_no_delete BEFORE DELETE ON sensor_assignment_operations BEGIN SELECT RAISE(ABORT,'assignment operations are durable'); END"
  ],
  [
    "sensor_assignment_publication_validate",
    "CREATE TRIGGER sensor_assignment_publication_validate BEFORE INSERT ON sensor_assignment_publications WHEN NOT EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_node_credentials c ON c.credential_id=NEW.signing_credential_id AND c.node_id=o.node_id AND c.state='active' WHERE o.operation_id=NEW.operation_id AND o.phase='requested' AND o.blocked_code IS NULL) BEGIN SELECT RAISE(ABORT,'publication phase prerequisite'); END"
  ],
  [
    "sensor_assignment_publication_advance",
    "CREATE TRIGGER sensor_assignment_publication_advance AFTER INSERT ON sensor_assignment_publications BEGIN UPDATE sensor_assignment_operations SET phase='published',pinned_credential_id=NEW.signing_credential_id,published_at_ms=NEW.published_at_ms,state_changed_at_ms=NEW.published_at_ms WHERE operation_id=NEW.operation_id; END"
  ],
  [
    "sensor_assignment_artifact_validate",
    "CREATE TRIGGER sensor_assignment_artifact_validate BEFORE INSERT ON sensor_assignment_artifacts WHEN NOT EXISTS(SELECT 1 FROM sensor_assignment_operations o WHERE o.operation_id=NEW.operation_id AND o.phase='published' AND o.blocked_code IS NULL AND o.pinned_credential_id=NEW.signing_credential_id) BEGIN SELECT RAISE(ABORT,'artifact phase prerequisite'); END"
  ],
  [
    "sensor_assignment_artifact_advance",
    "CREATE TRIGGER sensor_assignment_artifact_advance AFTER INSERT ON sensor_assignment_artifacts BEGIN UPDATE sensor_assignment_operations SET phase='acknowledged',acknowledged_at_ms=NEW.created_at_ms,state_changed_at_ms=NEW.created_at_ms WHERE operation_id=NEW.operation_id; END"
  ],
  [
    "sensor_assignment_receipt_validate",
    "CREATE TRIGGER sensor_assignment_receipt_validate BEFORE INSERT ON sensor_assignment_receipts WHEN NOT EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_node_credentials c ON c.credential_id=NEW.accepted_transport_signer AND c.node_id=o.node_id AND c.state IN ('active','overlap') WHERE o.operation_id=NEW.operation_id AND o.phase='acknowledged' AND o.blocked_code IS NULL) BEGIN SELECT RAISE(ABORT,'receipt phase prerequisite'); END"
  ],
  [
    "sensor_assignment_receipt_advance",
    "CREATE TRIGGER sensor_assignment_receipt_advance AFTER INSERT ON sensor_assignment_receipts BEGIN UPDATE sensor_assignment_operations SET phase='switched',switched_at_ms=NEW.accepted_at_ms,state_changed_at_ms=NEW.accepted_at_ms WHERE operation_id=NEW.operation_id; END"
  ],
  [
    "sensor_assignment_watermark_lineage_guard",
    "CREATE TRIGGER sensor_assignment_watermark_lineage_guard BEFORE INSERT ON sensor_assignment_closing_watermarks WHEN NOT EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_assignment_entries e ON e.operation_id=o.operation_id AND e.ordinal=NEW.entry_ordinal WHERE o.operation_id=NEW.operation_id AND o.phase='switched' AND o.blocked_code IS NULL AND e.kind IN ('replaced','removed') AND e.old_producer_id=NEW.producer_id AND e.old_generation_id=NEW.generation_id AND e.terrarium=NEW.terrarium AND e.label=NEW.label AND e.old_fence=NEW.fence AND e.old_purpose=NEW.purpose AND e.old_config_revision_id=NEW.config_revision_id AND e.old_config_hash=NEW.config_hash AND e.old_calibration_revision_id=NEW.calibration_revision_id AND e.old_calibration_hash=NEW.calibration_hash) OR NEW.server_max_sequence<>MAX(COALESCE((SELECT MAX(sequence) FROM sensor_events WHERE producer_id=NEW.producer_id AND generation_id=NEW.generation_id),0),COALESCE((SELECT MAX(range_end) FROM sensor_gap_markers WHERE producer_id=NEW.producer_id AND generation_id=NEW.generation_id),0)) BEGIN SELECT RAISE(ABORT,'closing watermark lineage mismatch'); END"
  ],
  [
    "sensor_assignment_node_map_commit_guard",
    "CREATE TRIGGER sensor_assignment_node_map_commit_guard BEFORE UPDATE ON sensor_assignment_node_maps WHEN NEW.node_id IS NOT OLD.node_id OR NEW.updated_at_ms<OLD.updated_at_ms OR NOT EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_assignment_requests r ON r.operation_id=o.operation_id WHERE o.node_id=OLD.node_id AND o.phase='switched' AND o.blocked_code IS NULL AND r.base_version=OLD.node_version AND o.desired_hash=NEW.node_version AND o.desired_blob=NEW.map_blob AND NEW.map_hash=NEW.node_version) BEGIN SELECT RAISE(ABORT,'node map commit prerequisite'); END"
  ],
  [
    "sensor_assignment_node_map_commit",
    "CREATE TRIGGER sensor_assignment_node_map_commit AFTER UPDATE ON sensor_assignment_node_maps BEGIN UPDATE sensor_assignment_operations SET phase='committed',committed_at_ms=NEW.updated_at_ms,state_changed_at_ms=NEW.updated_at_ms WHERE node_id=NEW.node_id AND phase='switched' AND desired_hash=NEW.node_version AND desired_blob=NEW.map_blob; END"
  ],
  [
    "sensor_assignment_node_maps_no_delete",
    "CREATE TRIGGER sensor_assignment_node_maps_no_delete BEFORE DELETE ON sensor_assignment_node_maps BEGIN SELECT RAISE(ABORT,'assignment node maps are durable'); END"
  ],
  [
    "sensor_assignment_credential_guard",
    "CREATE TRIGGER sensor_assignment_credential_guard BEFORE UPDATE OF state ON sensor_node_credentials WHEN OLD.state<>NEW.state AND NOT (OLD.state='active' AND NEW.state='overlap') AND EXISTS(SELECT 1 FROM sensor_assignment_operations WHERE pinned_credential_id=OLD.credential_id AND phase IN ('published','acknowledged','switched')) BEGIN SELECT RAISE(ABORT,'credential is pinned by unresolved operation'); END"
  ],
  [
    "sensor_assignment_credential_delete_guard",
    "CREATE TRIGGER sensor_assignment_credential_delete_guard BEFORE DELETE ON sensor_node_credentials WHEN EXISTS(SELECT 1 FROM sensor_assignment_operations WHERE pinned_credential_id=OLD.credential_id AND phase IN ('published','acknowledged','switched')) BEGIN SELECT RAISE(ABORT,'credential is pinned by unresolved operation'); END"
  ],
  [
    "sensor_assignment_credential_finalization_guard",
    "CREATE TRIGGER sensor_assignment_credential_finalization_guard BEFORE INSERT ON sensor_assignment_credential_finalizations WHEN NOT EXISTS(SELECT 1 FROM sensor_node_credentials c WHERE c.credential_id=NEW.credential_id AND c.node_id=NEW.node_id AND c.state='revoked') OR EXISTS(SELECT 1 FROM sensor_assignment_operations o WHERE o.pinned_credential_id=NEW.credential_id AND o.phase IN ('published','acknowledged','switched')) BEGIN SELECT RAISE(ABORT,'credential finalization blocked'); END"
  ],
  [
    "sensor_logical_series_no_delete",
    "CREATE TRIGGER sensor_logical_series_no_delete BEFORE DELETE ON sensor_logical_series WHEN OLD.status <> 'staged' BEGIN SELECT RAISE(ABORT,'sensor logical series are immutable'); END"
  ],
  [
    "sensor_logical_series_immutable_fields",
    "CREATE TRIGGER sensor_logical_series_immutable_fields BEFORE UPDATE ON sensor_logical_series WHEN NEW.series_id IS NOT OLD.series_id OR NEW.terrarium_id IS NOT OLD.terrarium_id OR NEW.recorded_label IS NOT OLD.recorded_label OR NEW.created_at_ms IS NOT OLD.created_at_ms OR ((NEW.purpose IS NOT OLD.purpose OR NEW.purpose_version IS NOT OLD.purpose_version) AND (OLD.status='staged' OR NEW.purpose IS OLD.purpose OR NEW.purpose_version IS NOT (OLD.purpose_version+1) OR NEW.name IS NOT OLD.name OR NEW.name_version IS NOT OLD.name_version OR NEW.status IS NOT OLD.status OR NEW.updated_at_ms<OLD.updated_at_ms OR NOT EXISTS(SELECT 1 FROM sensor_logical_purpose_events e WHERE e.series_id=NEW.series_id AND e.prior_purpose=OLD.purpose AND e.new_purpose=NEW.purpose AND e.prior_version=OLD.purpose_version AND e.new_version=NEW.purpose_version AND e.created_at_ms=NEW.updated_at_ms))) BEGIN SELECT RAISE(ABORT,'sensor logical series scope and purpose are immutable'); END"
  ],
  [
    "sensor_logical_name_reservations_no_update",
    "CREATE TRIGGER sensor_logical_name_reservations_no_update BEFORE UPDATE ON sensor_logical_name_reservations BEGIN SELECT RAISE(ABORT,'sensor logical name reservations are immutable'); END"
  ],
  [
    "sensor_logical_name_reservations_no_delete",
    "CREATE TRIGGER sensor_logical_name_reservations_no_delete BEFORE DELETE ON sensor_logical_name_reservations WHEN EXISTS(SELECT 1 FROM sensor_logical_series s WHERE s.series_id=OLD.series_id AND s.status<>'staged') BEGIN SELECT RAISE(ABORT,'sensor logical name reservations are immutable'); END"
  ],
  [
    "sensor_logical_name_events_no_update",
    "CREATE TRIGGER sensor_logical_name_events_no_update BEFORE UPDATE ON sensor_logical_name_events BEGIN SELECT RAISE(ABORT,'sensor logical name events are immutable'); END"
  ],
  [
    "sensor_logical_name_events_no_delete",
    "CREATE TRIGGER sensor_logical_name_events_no_delete BEFORE DELETE ON sensor_logical_name_events BEGIN SELECT RAISE(ABORT,'sensor logical name events are immutable'); END"
  ],
  [
    "sensor_logical_memberships_no_update",
    "CREATE TRIGGER sensor_logical_memberships_no_update BEFORE UPDATE ON sensor_logical_memberships BEGIN SELECT RAISE(ABORT,'sensor logical memberships are immutable'); END"
  ],
  [
    "sensor_logical_memberships_no_delete",
    "CREATE TRIGGER sensor_logical_memberships_no_delete BEFORE DELETE ON sensor_logical_memberships WHEN OLD.reason='v9_seed' OR EXISTS(SELECT 1 FROM sensor_assignment_operations o JOIN sensor_assignment_entries e ON e.operation_id=o.operation_id WHERE e.new_producer_id=OLD.producer_id AND o.phase='committed') BEGIN SELECT RAISE(ABORT,'sensor logical memberships are immutable'); END"
  ],
  [
    "sensor_logical_intents_no_update",
    "CREATE TRIGGER sensor_logical_intents_no_update BEFORE UPDATE ON sensor_logical_intents BEGIN SELECT RAISE(ABORT,'sensor logical intents are immutable'); END"
  ],
  [
    "sensor_logical_intents_no_delete",
    "CREATE TRIGGER sensor_logical_intents_no_delete BEFORE DELETE ON sensor_logical_intents BEGIN SELECT RAISE(ABORT,'sensor logical intents are immutable'); END"
  ],
  [
    "sensor_logical_rename_requests_no_update",
    "CREATE TRIGGER sensor_logical_rename_requests_no_update BEFORE UPDATE ON sensor_logical_rename_requests BEGIN SELECT RAISE(ABORT,'sensor logical rename requests are immutable'); END"
  ],
  [
    "sensor_logical_rename_requests_no_delete",
    "CREATE TRIGGER sensor_logical_rename_requests_no_delete BEFORE DELETE ON sensor_logical_rename_requests BEGIN SELECT RAISE(ABORT,'sensor logical rename requests are immutable'); END"
  ],
  [
    "sensor_logical_purpose_requests_insert_guard",
    "CREATE TRIGGER sensor_logical_purpose_requests_insert_guard BEFORE INSERT ON sensor_logical_purpose_requests WHEN NOT EXISTS(SELECT 1 FROM sensor_logical_series s WHERE s.series_id=NEW.series_id AND s.status<>'staged' AND s.purpose_version=NEW.base_purpose_version AND ((NEW.result='no_change' AND NEW.purpose=s.purpose AND NEW.purpose_version=s.purpose_version) OR (NEW.result='updated' AND NEW.purpose<>s.purpose AND NEW.purpose_version=s.purpose_version+1))) BEGIN SELECT RAISE(ABORT,'invalid purpose request'); END"
  ],
  [
    "sensor_logical_purpose_requests_no_update",
    "CREATE TRIGGER sensor_logical_purpose_requests_no_update BEFORE UPDATE ON sensor_logical_purpose_requests BEGIN SELECT RAISE(ABORT,'sensor logical purpose requests are immutable'); END"
  ],
  [
    "sensor_logical_purpose_requests_no_delete",
    "CREATE TRIGGER sensor_logical_purpose_requests_no_delete BEFORE DELETE ON sensor_logical_purpose_requests BEGIN SELECT RAISE(ABORT,'sensor logical purpose requests are immutable'); END"
  ],
  [
    "sensor_logical_purpose_events_insert_guard",
    "CREATE TRIGGER sensor_logical_purpose_events_insert_guard BEFORE INSERT ON sensor_logical_purpose_events WHEN NOT EXISTS(SELECT 1 FROM sensor_logical_series s JOIN sensor_logical_purpose_requests r ON r.operation_id=NEW.operation_id AND r.series_id=NEW.series_id AND r.result='updated' AND r.request_sha256=NEW.request_sha256 AND r.base_purpose_version=NEW.prior_version AND r.purpose_version=NEW.new_version AND r.purpose=NEW.new_purpose AND r.created_at_ms=NEW.created_at_ms WHERE s.series_id=NEW.series_id AND s.status<>'staged' AND s.purpose_version=NEW.prior_version AND s.purpose=NEW.prior_purpose AND NEW.new_version=s.purpose_version+1 AND NEW.new_purpose<>s.purpose) BEGIN SELECT RAISE(ABORT,'invalid purpose event'); END"
  ],
  [
    "sensor_logical_purpose_events_no_update",
    "CREATE TRIGGER sensor_logical_purpose_events_no_update BEFORE UPDATE ON sensor_logical_purpose_events BEGIN SELECT RAISE(ABORT,'sensor logical purpose events are immutable'); END"
  ],
  [
    "sensor_logical_purpose_events_no_delete",
    "CREATE TRIGGER sensor_logical_purpose_events_no_delete BEFORE DELETE ON sensor_logical_purpose_events BEGIN SELECT RAISE(ABORT,'sensor logical purpose events are immutable'); END"
  ],
  [
    "sensor_logical_import_applications_no_update",
    "CREATE TRIGGER sensor_logical_import_applications_no_update BEFORE UPDATE ON sensor_logical_import_applications BEGIN SELECT RAISE(ABORT,'sensor logical import applications are immutable'); END"
  ],
  [
    "sensor_logical_import_applications_no_delete",
    "CREATE TRIGGER sensor_logical_import_applications_no_delete BEFORE DELETE ON sensor_logical_import_applications BEGIN SELECT RAISE(ABORT,'sensor logical import applications are immutable'); END"
  ]
]);
const CURRENT_V10_OBJECTS = Object.freeze(new Map(STATIC_OBJECT_ENTRIES));
const TABLE_NAMES = Object.freeze(["sensor_producers","sensor_node_credentials","sensor_credential_terrariums","sensor_credential_nonces","sensor_credential_proofs","sensor_config_revisions","sensor_calibration_revisions","sensor_generations","sensor_generation_revisions","sensor_provisioning_acknowledgments","sensor_staged_acknowledgments","sensor_events","sensor_gap_markers","sensor_activation_authorizations","sensor_activation_transitions","sensor_activation_old_watermarks","sensor_activation_new_generations","sensor_migration_checkpoints","sensor_migration_checkpoint_watermarks","sensor_migration_premap_exclusions","sensor_migration_allocations","sensor_migration_lineage","sensor_migration_chunk_checkpoints","sensor_migration_mapped_baseline","sensor_writer_coordinator","sensor_assignment_node_maps","sensor_assignment_operations","sensor_assignment_requests","sensor_assignment_request_probes","sensor_assignment_request_resets","sensor_assignment_entries","sensor_assignment_scope_reservations","sensor_assignment_state_events","sensor_assignment_publications","sensor_assignment_artifacts","sensor_assignment_receipts","sensor_assignment_closing_watermarks","sensor_assignment_credential_finalizations","sensor_logical_series","sensor_logical_name_reservations","sensor_logical_name_events","sensor_logical_memberships","sensor_logical_intents","sensor_logical_rename_requests","sensor_logical_purpose_requests","sensor_logical_purpose_events","sensor_logical_import_applications"]);
const VIEW_NAMES = Object.freeze(["sensor_canonical_events"]);
const INDEX_NAMES = Object.freeze(["sensor_one_active_generation","sensor_one_staged_generation","sensor_one_active_credential","sensor_one_pending_credential","sensor_credential_nonces_expiry","sensor_events_scope_time","sensor_generation_scope_evidence","sensor_config_revision_evidence","sensor_calibration_revision_evidence","sensor_event_evidence","sensor_activation_authorization_evidence","sensor_activation_transition_evidence","sensor_migration_checkpoint_artifact_identity","sensor_producer_scope_evidence","sensor_producer_scope_lookup","sensor_generation_lineage","sensor_assignment_one_unresolved_node","sensor_assignment_reservation_operation","sensor_assignment_operation_recovery","sensor_assignment_credential_pins","sensor_logical_series_scope","sensor_logical_series_lookup"]);
const TRIGGER_NAMES = Object.freeze(["migration_checkpoints_append_only_update","migration_checkpoints_append_only_delete","migration_checkpoint_watermarks_append_only_update","migration_checkpoint_watermarks_append_only_delete","migration_premap_exclusions_append_only_update","migration_premap_exclusions_append_only_delete","migration_allocations_append_only_update","migration_allocations_append_only_delete","migration_lineage_append_only_update","migration_lineage_append_only_delete","migration_chunk_checkpoints_append_only_update","migration_chunk_checkpoints_append_only_delete","migration_mapped_baseline_append_only_update","migration_mapped_baseline_append_only_delete","sensor_assignment_immutable_requests","sensor_assignment_immutable_request_probes","sensor_assignment_immutable_request_resets","sensor_assignment_immutable_entries","sensor_assignment_immutable_state_events","sensor_assignment_immutable_publications","sensor_assignment_immutable_artifacts","sensor_assignment_immutable_receipts","sensor_assignment_immutable_closing_watermarks","sensor_assignment_immutable_credential_finalizations","sensor_assignment_immutable_requests_delete","sensor_assignment_immutable_request_probes_delete","sensor_assignment_immutable_request_resets_delete","sensor_assignment_immutable_entries_delete","sensor_assignment_immutable_state_events_delete","sensor_assignment_immutable_publications_delete","sensor_assignment_immutable_artifacts_delete","sensor_assignment_immutable_receipts_delete","sensor_assignment_immutable_closing_watermarks_delete","sensor_assignment_immutable_credential_finalizations_delete","sensor_assignment_request_probes_no_replace","sensor_assignment_request_resets_no_replace","sensor_assignment_entries_no_replace","sensor_assignment_state_events_no_replace","sensor_assignment_publications_no_replace","sensor_assignment_artifacts_no_replace","sensor_assignment_receipts_no_replace","sensor_assignment_closing_watermarks_no_replace","sensor_assignment_credential_finalizations_no_replace","sensor_assignment_request_probe_integer_guard","sensor_assignment_operation_integer_insert_guard","sensor_assignment_operation_integer_update_guard","sensor_assignment_entry_integer_guard","sensor_assignment_watermark_integer_guard","sensor_assignment_state_event_integer_guard","sensor_assignment_artifact_integer_guard","sensor_assignment_node_maps_no_replace","sensor_assignment_requests_no_replace","sensor_assignment_operations_no_replace","sensor_assignment_operation_immutable_fields","sensor_assignment_operation_projection_guard","sensor_assignment_operation_insert_guard","sensor_assignment_operation_requested_event","sensor_assignment_operation_phase_guard","sensor_assignment_operation_phase_prerequisites","sensor_assignment_operation_event","sensor_assignment_reservation_guard","sensor_assignment_reservation_no_replace","sensor_assignment_reservation_no_update","sensor_assignment_terminal_guard","sensor_assignment_operations_no_delete","sensor_assignment_publication_validate","sensor_assignment_publication_advance","sensor_assignment_artifact_validate","sensor_assignment_artifact_advance","sensor_assignment_receipt_validate","sensor_assignment_receipt_advance","sensor_assignment_watermark_lineage_guard","sensor_assignment_node_map_commit_guard","sensor_assignment_node_map_commit","sensor_assignment_node_maps_no_delete","sensor_assignment_credential_guard","sensor_assignment_credential_delete_guard","sensor_assignment_credential_finalization_guard","sensor_logical_series_no_delete","sensor_logical_series_immutable_fields","sensor_logical_name_reservations_no_update","sensor_logical_name_reservations_no_delete","sensor_logical_name_events_no_update","sensor_logical_name_events_no_delete","sensor_logical_memberships_no_update","sensor_logical_memberships_no_delete","sensor_logical_intents_no_update","sensor_logical_intents_no_delete","sensor_logical_rename_requests_no_update","sensor_logical_rename_requests_no_delete","sensor_logical_purpose_requests_insert_guard","sensor_logical_purpose_requests_no_update","sensor_logical_purpose_requests_no_delete","sensor_logical_purpose_events_insert_guard","sensor_logical_purpose_events_no_update","sensor_logical_purpose_events_no_delete","sensor_logical_import_applications_no_update","sensor_logical_import_applications_no_delete"]);

function normalizeSql(sql) {
  return sql.replace(/\s+/g, " ").trim();
}

function objectType(sql) {
  return /^CREATE(?: UNIQUE)? (TABLE|INDEX|TRIGGER|VIEW)\b/.exec(sql)[1].toLowerCase();
}

function actualObjects(db) {
  return db.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").all();
}

function schemaFingerprint(db) {
  return actualObjects(db)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(row => `${row.type}:${row.name}:${normalizeSql(row.sql)}`);
}

function expectedV10Fingerprint() {
  return [...CURRENT_V10_OBJECTS.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, sql]) => `${objectType(sql)}:${name}:${normalizeSql(sql)}`);
}

function verifyEmptyDatabase(database) {
  if (!database || typeof database.prepare !== "function" || typeof database.pragma !== "function") {
    throw new TypeError("SCHEMA_INITIALIZATION_REFUSED: valid database handle required");
  }

  const userVersion = database.pragma("user_version", { simple: true });
  if (userVersion !== 0) {
    throw new Error(`SCHEMA_INITIALIZATION_REFUSED: target database user_version must be 0 (found ${userVersion})`);
  }

  const appId = database.pragma("application_id", { simple: true });
  if (appId !== 0) {
    throw new Error(`SCHEMA_INITIALIZATION_REFUSED: target database application_id must be 0 (found ${appId})`);
  }

  const existingObjects = database.prepare("SELECT count(*) as count FROM sqlite_master WHERE name NOT LIKE 'sqlite@_%' ESCAPE '@'").get().count;
  if (existingObjects !== 0) {
    throw new Error(`SCHEMA_INITIALIZATION_REFUSED: target database is not empty (found ${existingObjects} existing objects)`);
  }
}

function executeDdlSequence(database) {
  database.pragma("foreign_keys = OFF");
  for (const name of TABLE_NAMES) {
    database.exec(CURRENT_V10_OBJECTS.get(name));
  }
  for (const name of VIEW_NAMES) {
    database.exec(CURRENT_V10_OBJECTS.get(name));
  }
  for (const name of INDEX_NAMES) {
    database.exec(CURRENT_V10_OBJECTS.get(name));
  }
  for (const name of TRIGGER_NAMES) {
    database.exec(CURRENT_V10_OBJECTS.get(name));
  }
  database.pragma("user_version = 10");
}

function createCurrentSensorAuthoritySchema(database, options = {}) {
  verifyEmptyDatabase(database);

  const priorFk = database.pragma("foreign_keys", { simple: true });
  database.exec("BEGIN IMMEDIATE");
  try {
    executeDdlSequence(database);
    database.exec("COMMIT");
  } catch (error) {
    if (database.inTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  } finally {
    database.pragma(`foreign_keys = ${priorFk ? "ON" : "OFF"}`);
  }

  if (typeof options.validate === "function") {
    options.validate(database);
  }

  return database;
}

function isCurrentSchema(db) {
  if (!db || typeof db.pragma !== "function") return false;
  return db.pragma("user_version", { simple: true }) === 10;
}

module.exports = {
  createCurrentSensorAuthoritySchema,
  CURRENT_V10_OBJECTS,
  TABLE_NAMES,
  VIEW_NAMES,
  INDEX_NAMES,
  TRIGGER_NAMES,
  schemaFingerprint,
  expectedV10Fingerprint,
  isCurrentSchema,
  TARGET_FINGERPRINT_SHA256
};
