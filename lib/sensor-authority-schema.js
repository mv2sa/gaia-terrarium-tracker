'use strict';

const GENERATIONS_V1 = "CREATE TABLE IF NOT EXISTS sensor_generations (producer_id TEXT NOT NULL REFERENCES sensor_producers(producer_id),generation_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER NOT NULL CHECK(fence>0),active INTEGER NOT NULL CHECK(active IN (0,1)),created_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),UNIQUE(producer_id,fence))";
const GENERATIONS_V2 = "CREATE TABLE IF NOT EXISTS sensor_generations (producer_id TEXT NOT NULL REFERENCES sensor_producers(producer_id),generation_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER NOT NULL CHECK(fence>0),state TEXT NOT NULL CHECK(state IN ('active','staged','retired')),created_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),UNIQUE(producer_id,fence))";

const V1_SCHEMA = `
CREATE TABLE IF NOT EXISTS sensor_producers (producer_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,created_at_ms INTEGER NOT NULL,UNIQUE(node_id,terrarium_id,label));
${GENERATIONS_V1};
CREATE UNIQUE INDEX IF NOT EXISTS sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE active=1;
CREATE TABLE IF NOT EXISTS sensor_config_revisions (revision_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sensor_calibration_revisions (revision_id TEXT PRIMARY KEY,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),created_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sensor_generation_revisions (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,config_revision_id TEXT NOT NULL REFERENCES sensor_config_revisions(revision_id),calibration_revision_id TEXT NOT NULL REFERENCES sensor_calibration_revisions(revision_id),created_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),UNIQUE(producer_id,generation_id,config_revision_id,calibration_revision_id),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id));
CREATE TABLE IF NOT EXISTS sensor_provisioning_acknowledgments (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,node_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER NOT NULL,config_revision_id TEXT NOT NULL,calibration_revision_id TEXT NOT NULL,acknowledged_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id));
CREATE TABLE IF NOT EXISTS sensor_events (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence>0),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64),event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker','gap_marker')),terrarium_id TEXT NOT NULL,label TEXT NOT NULL,config_revision_id TEXT NOT NULL REFERENCES sensor_config_revisions(revision_id),calibration_revision_id TEXT NOT NULL REFERENCES sensor_calibration_revisions(revision_id),observed_at_utc TEXT NOT NULL,original_timestamp TEXT NOT NULL,source_timezone TEXT NOT NULL,received_at_utc TEXT NOT NULL,raw_value REAL,raw_unit TEXT,calibrated_value REAL,calibrated_unit TEXT,heater_state TEXT,heater_reason TEXT,PRIMARY KEY(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id));
CREATE TABLE IF NOT EXISTS sensor_gap_markers (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL,range_end INTEGER NOT NULL CHECK(range_end>=sequence),reason TEXT NOT NULL,PRIMARY KEY(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id,sequence) REFERENCES sensor_events(producer_id,generation_id,sequence));
CREATE TABLE IF NOT EXISTS sensor_node_credentials (credential_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','active','overlap','revoked')),created_at_ms INTEGER NOT NULL,revoked_at_ms INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS sensor_one_active_credential ON sensor_node_credentials(node_id) WHERE state='active';
CREATE UNIQUE INDEX IF NOT EXISTS sensor_one_pending_credential ON sensor_node_credentials(node_id) WHERE state='pending';
CREATE TABLE IF NOT EXISTS sensor_credential_terrariums (credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE,terrarium_id TEXT NOT NULL,PRIMARY KEY(credential_id,terrarium_id));
CREATE TABLE IF NOT EXISTS sensor_credential_nonces (credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE,nonce TEXT NOT NULL,expires_at_ms INTEGER NOT NULL,PRIMARY KEY(credential_id,nonce));
CREATE INDEX IF NOT EXISTS sensor_credential_nonces_expiry ON sensor_credential_nonces(expires_at_ms);
CREATE TABLE IF NOT EXISTS sensor_credential_proofs (proof_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,active_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id),pending_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id) ON DELETE CASCADE,challenge TEXT NOT NULL UNIQUE,created_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,consumed_at_ms INTEGER);
CREATE TABLE IF NOT EXISTS sensor_writer_coordinator (singleton INTEGER PRIMARY KEY CHECK(singleton=1),operation_id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,type TEXT NOT NULL CHECK(type IN ('ingest','import','config','restore','retention')),scope TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('draining','held','blocked')),started_at_ms INTEGER NOT NULL,heartbeat_at_ms INTEGER NOT NULL,recovery_metadata TEXT);
CREATE INDEX IF NOT EXISTS sensor_events_scope_time ON sensor_events(terrarium_id,label,observed_at_utc,sequence);`;

const V2_SCHEMA = V1_SCHEMA
  .replace(GENERATIONS_V1, GENERATIONS_V2)
  .replace("CREATE UNIQUE INDEX IF NOT EXISTS sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE active=1;", "CREATE UNIQUE INDEX IF NOT EXISTS sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE state='active';\nCREATE UNIQUE INDEX IF NOT EXISTS sensor_one_staged_generation ON sensor_generations(terrarium_id,label) WHERE state='staged';");

const V3_ADDITIONS = `
CREATE TABLE IF NOT EXISTS sensor_staged_acknowledgments (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,node_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER NOT NULL,config_revision_id TEXT NOT NULL,calibration_revision_id TEXT NOT NULL,acknowledged_at_ms INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id),FOREIGN KEY(producer_id,generation_id,config_revision_id,calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id));
CREATE TABLE IF NOT EXISTS sensor_activation_authorizations (activation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,expires_at INTEGER NOT NULL,artifact TEXT NOT NULL,artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),signature TEXT NOT NULL CHECK(length(signature)=64),signing_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id),created_at_ms INTEGER NOT NULL,UNIQUE(node_id,artifact_sha256));`;
const V3_SCHEMA = `${V2_SCHEMA}\n${V3_ADDITIONS}`;

const V4_ADDITIONS = `
CREATE TABLE IF NOT EXISTS sensor_activation_transitions (activation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,authorization_sha256 TEXT NOT NULL CHECK(length(authorization_sha256)=64),final_sample_high_water INTEGER NOT NULL CHECK(final_sample_high_water>=0),committed_at INTEGER NOT NULL,receipt TEXT NOT NULL,receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64) UNIQUE,signature TEXT NOT NULL CHECK(length(signature)=64),signing_credential_id TEXT NOT NULL REFERENCES sensor_node_credentials(credential_id),server_transitioned_at_ms INTEGER NOT NULL,FOREIGN KEY(activation_id) REFERENCES sensor_activation_authorizations(activation_id));
CREATE TABLE IF NOT EXISTS sensor_activation_old_watermarks (activation_id TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,final_sequence INTEGER NOT NULL CHECK(final_sequence>=0),PRIMARY KEY(activation_id,producer_id,generation_id),FOREIGN KEY(activation_id) REFERENCES sensor_activation_transitions(activation_id),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id));
CREATE TABLE IF NOT EXISTS sensor_activation_new_generations (activation_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,fence INTEGER NOT NULL CHECK(fence>0),PRIMARY KEY(activation_id,terrarium_id,label),UNIQUE(activation_id,producer_id,generation_id),FOREIGN KEY(activation_id) REFERENCES sensor_activation_transitions(activation_id),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id));`;
const V4_SCHEMA = `${V3_SCHEMA}\n${V4_ADDITIONS}`;

// V4 is deliberately immutable.  V5 adds provenance to generations by rebuilding only that
// table; legacy-import rows are retired and can never participate in live capture selection.
const GENERATIONS_V5 = "CREATE TABLE sensor_generations (producer_id TEXT NOT NULL REFERENCES sensor_producers(producer_id),generation_id TEXT NOT NULL,terrarium_id TEXT NOT NULL,label TEXT NOT NULL,fence INTEGER,state TEXT NOT NULL CHECK(state IN ('active','staged','retired')),purpose TEXT NOT NULL CHECK(purpose IN ('capture','legacy_import')),created_at_ms INTEGER NOT NULL,CHECK((purpose='capture' AND fence IS NOT NULL AND fence>0) OR (purpose='legacy_import' AND fence IS NULL AND state='retired')),PRIMARY KEY(producer_id,generation_id),UNIQUE(producer_id,fence))";
const V5_SCHEMA = V4_SCHEMA
  .replace(GENERATIONS_V2, GENERATIONS_V5)
  .replace("CREATE UNIQUE INDEX IF NOT EXISTS sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE state='active';\nCREATE UNIQUE INDEX IF NOT EXISTS sensor_one_staged_generation ON sensor_generations(terrarium_id,label) WHERE state='staged';", "CREATE UNIQUE INDEX sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE purpose='capture' AND state='active';\nCREATE UNIQUE INDEX sensor_one_staged_generation ON sensor_generations(terrarium_id,label) WHERE purpose='capture' AND state='staged';");

// V5 is immutable. V6 is the exact append-only storage boundary for the dormant importer.
const V6_ADDITIONS = `
CREATE UNIQUE INDEX sensor_producer_scope_evidence ON sensor_producers(producer_id,node_id,terrarium_id,label);
CREATE UNIQUE INDEX sensor_generation_scope_evidence ON sensor_generations(producer_id,generation_id,terrarium_id,label,purpose,state);
CREATE UNIQUE INDEX sensor_config_revision_evidence ON sensor_config_revisions(revision_id,terrarium_id,label,payload_hash);
CREATE UNIQUE INDEX sensor_calibration_revision_evidence ON sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash);
CREATE UNIQUE INDEX sensor_event_evidence ON sensor_events(producer_id,generation_id,sequence,payload_hash,event_type);
CREATE UNIQUE INDEX sensor_activation_authorization_evidence ON sensor_activation_authorizations(activation_id,artifact_sha256);
CREATE UNIQUE INDEX sensor_activation_transition_evidence ON sensor_activation_transitions(activation_id,receipt_sha256);
CREATE TABLE sensor_migration_checkpoints (operation_id TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('premap-retired','epoch-transitioned','pre-apply','import-complete','gate3c-verified')),parent_phase TEXT,artifact_role TEXT NOT NULL CHECK(artifact_role IN ('prefence_rehearsal','postfence_final','gate3c_verification')),metadata_sha256 TEXT NOT NULL CHECK(length(metadata_sha256)=64 AND metadata_sha256 NOT GLOB '*[^0-9a-f]*'),snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),dry_run_id TEXT NOT NULL CHECK(length(dry_run_id)=64 AND dry_run_id NOT GLOB '*[^0-9a-f]*'),source_namespace TEXT NOT NULL,source_timezone TEXT NOT NULL,dst_policy TEXT NOT NULL CHECK(dst_policy IN ('ambiguous-reject_nonexistent-reject','ambiguous-earlier_nonexistent-reject','ambiguous-later_nonexistent-reject')),allocation_policy_sha256 TEXT NOT NULL CHECK(length(allocation_policy_sha256)=64 AND allocation_policy_sha256 NOT GLOB '*[^0-9a-f]*'),source_mapping_proof_sha256 TEXT NOT NULL CHECK(length(source_mapping_proof_sha256)=64 AND source_mapping_proof_sha256 NOT GLOB '*[^0-9a-f]*'),premap_evidence_manifest_sha256 TEXT NOT NULL CHECK(length(premap_evidence_manifest_sha256)=64 AND premap_evidence_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),mapping_manifest_sha256 TEXT NOT NULL CHECK(length(mapping_manifest_sha256)=64 AND mapping_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),expected_ledger_root_sha256 TEXT NOT NULL CHECK(length(expected_ledger_root_sha256)=64 AND expected_ledger_root_sha256 NOT GLOB '*[^0-9a-f]*'),report_sha256 TEXT NOT NULL CHECK(length(report_sha256)=64 AND report_sha256 NOT GLOB '*[^0-9a-f]*'),sensor_samples_high_water INTEGER NOT NULL CHECK(sensor_samples_high_water>=0),sensor_readings_row_count INTEGER NOT NULL CHECK(sensor_readings_row_count>=0),sensor_readings_sorted_key_sha256 TEXT NOT NULL CHECK(length(sensor_readings_sorted_key_sha256)=64 AND sensor_readings_sorted_key_sha256 NOT GLOB '*[^0-9a-f]*'),sensor_readings_secondary_row_count INTEGER NOT NULL CHECK(sensor_readings_secondary_row_count>=0),sensor_readings_secondary_sorted_key_sha256 TEXT NOT NULL CHECK(length(sensor_readings_secondary_sorted_key_sha256)=64 AND sensor_readings_secondary_sorted_key_sha256 NOT GLOB '*[^0-9a-f]*'),manifest_entry_count INTEGER NOT NULL CHECK(manifest_entry_count>=0),chunk_entry_limit INTEGER CHECK(chunk_entry_limit BETWEEN 1 AND 1000),activation_id TEXT NOT NULL,authorization_sha256 TEXT NOT NULL CHECK(length(authorization_sha256)=64 AND authorization_sha256 NOT GLOB '*[^0-9a-f]*'),receipt_sha256 TEXT CHECK(receipt_sha256 IS NULL OR (length(receipt_sha256)=64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*')),verification_root_sha256 TEXT CHECK(verification_root_sha256 IS NULL OR (length(verification_root_sha256)=64 AND verification_root_sha256 NOT GLOB '*[^0-9a-f]*')),committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),PRIMARY KEY(operation_id,phase),UNIQUE(phase),FOREIGN KEY(operation_id,parent_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),FOREIGN KEY(activation_id,authorization_sha256) REFERENCES sensor_activation_authorizations(activation_id,artifact_sha256),FOREIGN KEY(activation_id,receipt_sha256) REFERENCES sensor_activation_transitions(activation_id,receipt_sha256),CHECK((phase='premap-retired' AND parent_phase IS NULL AND artifact_role='prefence_rehearsal' AND receipt_sha256 IS NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NULL) OR (phase='epoch-transitioned' AND parent_phase='premap-retired' AND artifact_role='prefence_rehearsal' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NULL) OR (phase='pre-apply' AND parent_phase='epoch-transitioned' AND artifact_role='postfence_final' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NOT NULL) OR (phase='import-complete' AND parent_phase='pre-apply' AND artifact_role='postfence_final' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NULL AND chunk_entry_limit IS NOT NULL) OR (phase='gate3c-verified' AND parent_phase='import-complete' AND artifact_role='gate3c_verification' AND receipt_sha256 IS NOT NULL AND verification_root_sha256 IS NOT NULL AND chunk_entry_limit IS NOT NULL)));
CREATE TABLE sensor_migration_checkpoint_watermarks (operation_id TEXT NOT NULL,phase TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,final_sequence INTEGER NOT NULL CHECK(final_sequence BETWEEN 0 AND 9007199254740991),PRIMARY KEY(operation_id,phase,producer_id,generation_id),FOREIGN KEY(operation_id,phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),FOREIGN KEY(producer_id,generation_id) REFERENCES sensor_generations(producer_id,generation_id),CHECK(phase!='premap-retired' OR final_sequence=62));
CREATE TABLE sensor_migration_premap_exclusions (producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 62),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),event_type TEXT NOT NULL CHECK(event_type='reading'),operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='premap-retired'),premap_evidence_manifest_sha256 TEXT NOT NULL CHECK(length(premap_evidence_manifest_sha256)=64 AND premap_evidence_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),retired_at_ms INTEGER NOT NULL CHECK(retired_at_ms>=0),PRIMARY KEY(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE sensor_migration_allocations (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),source_namespace TEXT NOT NULL,migration_principal_id TEXT NOT NULL,allocation_policy_sha256 TEXT NOT NULL CHECK(length(allocation_policy_sha256)=64 AND allocation_policy_sha256 NOT GLOB '*[^0-9a-f]*'),terrarium_id TEXT NOT NULL,label TEXT NOT NULL,producer_id TEXT NOT NULL,producer_allocation TEXT NOT NULL CHECK(producer_allocation IN ('existing_exact','reserve_missing_exact_scope')),producer_node_id TEXT NOT NULL,generation_id TEXT NOT NULL,generation_purpose TEXT NOT NULL CHECK(generation_purpose='legacy_import'),generation_state TEXT NOT NULL CHECK(generation_state='retired'),sequence_start INTEGER NOT NULL CHECK(sequence_start>=1),sequence_end INTEGER NOT NULL CHECK(sequence_end>=sequence_start),sentinel_config_revision_id TEXT NOT NULL,sentinel_config_revision_sha256 TEXT NOT NULL CHECK(length(sentinel_config_revision_sha256)=64 AND sentinel_config_revision_sha256 NOT GLOB '*[^0-9a-f]*'),sentinel_calibration_revision_id TEXT NOT NULL,sentinel_calibration_revision_sha256 TEXT NOT NULL CHECK(length(sentinel_calibration_revision_sha256)=64 AND sentinel_calibration_revision_sha256 NOT GLOB '*[^0-9a-f]*'),materialized_at_ms INTEGER NOT NULL CHECK(materialized_at_ms>=0),PRIMARY KEY(operation_id,terrarium_id,label),UNIQUE(terrarium_id,label),UNIQUE(producer_id,generation_id),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase) DEFERRABLE INITIALLY DEFERRED,FOREIGN KEY(producer_id,producer_node_id,terrarium_id,label) REFERENCES sensor_producers(producer_id,node_id,terrarium_id,label),FOREIGN KEY(producer_id,generation_id,terrarium_id,label,generation_purpose,generation_state) REFERENCES sensor_generations(producer_id,generation_id,terrarium_id,label,purpose,state),FOREIGN KEY(sentinel_config_revision_id,terrarium_id,label,sentinel_config_revision_sha256) REFERENCES sensor_config_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(sentinel_calibration_revision_id,terrarium_id,label,sentinel_calibration_revision_sha256) REFERENCES sensor_calibration_revisions(revision_id,terrarium_id,label,payload_hash),FOREIGN KEY(producer_id,generation_id,sentinel_config_revision_id,sentinel_calibration_revision_id) REFERENCES sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id));
CREATE TABLE sensor_migration_lineage (legacy_id TEXT PRIMARY KEY CHECK(length(legacy_id)=64 AND legacy_id NOT GLOB '*[^0-9a-f]*'),identity_domain TEXT NOT NULL CHECK(identity_domain='bw07-legacy-event-v2'),source_namespace TEXT NOT NULL,source_table TEXT NOT NULL CHECK(source_table IN ('sensor_samples','sensor_readings')),primary_key_kind TEXT NOT NULL CHECK(primary_key_kind IN ('sqlite-integer','sqlite-text')),primary_key_bytes BLOB NOT NULL CHECK(typeof(primary_key_bytes)='blob' AND length(primary_key_bytes)>0),projection_name TEXT NOT NULL,event_id TEXT NOT NULL UNIQUE CHECK(length(event_id)=64 AND event_id NOT GLOB '*[^0-9a-f]*'),producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker')),operation_id TEXT NOT NULL,allocation_terrarium_id TEXT NOT NULL,allocation_label TEXT NOT NULL,snapshot_sha256 TEXT NOT NULL,dry_run_id TEXT NOT NULL,allocation_policy_sha256 TEXT NOT NULL,premap_evidence_manifest_sha256 TEXT NOT NULL,mapping_manifest_sha256 TEXT NOT NULL,allocation_kind TEXT NOT NULL CHECK(allocation_kind IN ('legacy_import','mapped_capture')),raw_status TEXT NOT NULL CHECK(raw_status IN ('known','unknown')),revision_status TEXT NOT NULL CHECK(revision_status IN ('known','unknown')),imported_at_ms INTEGER NOT NULL CHECK(imported_at_ms>=0),UNIQUE(identity_domain,source_namespace,source_table,primary_key_kind,primary_key_bytes,projection_name),UNIQUE(producer_id,generation_id,sequence),FOREIGN KEY(producer_id,generation_id,sequence,payload_hash,event_type) REFERENCES sensor_events(producer_id,generation_id,sequence,payload_hash,event_type),FOREIGN KEY(operation_id,allocation_terrarium_id,allocation_label) REFERENCES sensor_migration_allocations(operation_id,terrarium_id,label),CHECK((source_table='sensor_samples' AND primary_key_kind='sqlite-integer' AND projection_name IN ('temperature','humidity','heater-marker')) OR (source_table='sensor_readings' AND primary_key_kind='sqlite-text' AND projection_name IN ('upper-perch-temperature','upper-perch-humidity','shaded-canopy-temperature','shaded-canopy-humidity','mid-tier-temperature','mid-tier-humidity','forest-floor-temperature','forest-floor-humidity'))),CHECK((allocation_kind='legacy_import' AND raw_status='unknown' AND revision_status='unknown') OR (allocation_kind='mapped_capture' AND raw_status='known' AND revision_status='known')));
CREATE TABLE sensor_migration_chunk_checkpoints (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),chunk_ordinal INTEGER NOT NULL CHECK(chunk_ordinal>=1),first_manifest_ordinal INTEGER NOT NULL CHECK(first_manifest_ordinal>=0),last_manifest_ordinal INTEGER NOT NULL CHECK(last_manifest_ordinal>=first_manifest_ordinal),first_legacy_id TEXT NOT NULL,last_legacy_id TEXT NOT NULL,entry_count INTEGER NOT NULL CHECK(entry_count=last_manifest_ordinal-first_manifest_ordinal+1),legacy_entry_count INTEGER NOT NULL CHECK(legacy_entry_count>=0),mapped_entry_count INTEGER NOT NULL CHECK(mapped_entry_count>=0),inserted_event_count INTEGER NOT NULL,inserted_lineage_count INTEGER NOT NULL,chunk_root_sha256 TEXT NOT NULL CHECK(length(chunk_root_sha256)=64 AND chunk_root_sha256 NOT GLOB '*[^0-9a-f]*'),committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),PRIMARY KEY(operation_id,chunk_ordinal),UNIQUE(operation_id,first_manifest_ordinal),UNIQUE(operation_id,last_manifest_ordinal),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),CHECK(legacy_entry_count+mapped_entry_count=entry_count),CHECK(inserted_event_count=legacy_entry_count),CHECK(inserted_lineage_count=entry_count));
CREATE VIEW sensor_canonical_events AS SELECT e.rowid AS event_rowid,e.* FROM sensor_events e WHERE NOT EXISTS (SELECT 1 FROM sensor_migration_premap_exclusions x WHERE x.producer_id=e.producer_id AND x.generation_id=e.generation_id AND x.sequence=e.sequence);
CREATE TRIGGER migration_checkpoints_append_only_update BEFORE UPDATE ON sensor_migration_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_checkpoints_append_only_delete BEFORE DELETE ON sensor_migration_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_checkpoint_watermarks_append_only_update BEFORE UPDATE ON sensor_migration_checkpoint_watermarks BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_checkpoint_watermarks_append_only_delete BEFORE DELETE ON sensor_migration_checkpoint_watermarks BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_premap_exclusions_append_only_update BEFORE UPDATE ON sensor_migration_premap_exclusions BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_premap_exclusions_append_only_delete BEFORE DELETE ON sensor_migration_premap_exclusions BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_allocations_append_only_update BEFORE UPDATE ON sensor_migration_allocations BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_allocations_append_only_delete BEFORE DELETE ON sensor_migration_allocations BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_lineage_append_only_update BEFORE UPDATE ON sensor_migration_lineage BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_lineage_append_only_delete BEFORE DELETE ON sensor_migration_lineage BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_chunk_checkpoints_append_only_update BEFORE UPDATE ON sensor_migration_chunk_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_chunk_checkpoints_append_only_delete BEFORE DELETE ON sensor_migration_chunk_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;`;
const V6_SCHEMA = `${V5_SCHEMA}\n${V6_ADDITIONS}`;

// V7 widens the chunk accounting for idempotent "already present" mappings and records the
// immutable decision made for every legacy manifest entry.
const V7_CHUNK_CHECK = 'CHECK(legacy_entry_count<=inserted_event_count AND inserted_event_count<=entry_count)';
const V7_BASELINE_ADDITIONS = `
CREATE UNIQUE INDEX sensor_migration_checkpoint_artifact_identity ON sensor_migration_checkpoints(operation_id,phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256);
CREATE TABLE sensor_migration_mapped_baseline (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),legacy_id TEXT NOT NULL CHECK(length(legacy_id)=64 AND legacy_id NOT GLOB '*[^0-9a-f]*'),producer_id TEXT NOT NULL CHECK(length(producer_id)>0 AND producer_id NOT GLOB '*[^A-Za-z0-9_-]*'),generation_id TEXT NOT NULL CHECK(length(generation_id)>0 AND generation_id NOT GLOB '*[^A-Za-z0-9_-]*'),sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 9007199254740991),payload_hash TEXT NOT NULL CHECK(length(payload_hash)=64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),event_type TEXT NOT NULL CHECK(event_type IN ('reading','heater_marker')),action TEXT NOT NULL CHECK(action IN ('compare_existing','insert_missing')),snapshot_sha256 TEXT NOT NULL CHECK(length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'),dry_run_id TEXT NOT NULL CHECK(length(dry_run_id)=64 AND dry_run_id NOT GLOB '*[^0-9a-f]*'),mapping_manifest_sha256 TEXT NOT NULL CHECK(length(mapping_manifest_sha256)=64 AND mapping_manifest_sha256 NOT GLOB '*[^0-9a-f]*'),PRIMARY KEY(operation_id,legacy_id),UNIQUE(operation_id,producer_id,generation_id,sequence),FOREIGN KEY(operation_id,checkpoint_phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256) REFERENCES sensor_migration_checkpoints(operation_id,phase,snapshot_sha256,dry_run_id,mapping_manifest_sha256));
CREATE TRIGGER migration_mapped_baseline_append_only_update BEFORE UPDATE ON sensor_migration_mapped_baseline BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;
CREATE TRIGGER migration_mapped_baseline_append_only_delete BEFORE DELETE ON sensor_migration_mapped_baseline BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END;`;
const V7_SCHEMA = `${V6_SCHEMA.replace('CHECK(inserted_event_count=legacy_entry_count)', V7_CHUNK_CHECK)}\n${V7_BASELINE_ADDITIONS}`;

function normalizeSql(sql) { return sql.replace(/\s+/g, ' ').trim(); }
function expectedObjects(schema) {
  const objects = new Map();
  const parts = schema.split(';');
  for (let index = 0; index < parts.length; index++) {
    let statement = parts[index];
    if (/CREATE TRIGGER\b/i.test(statement) && !/\bEND$/i.test(statement.trim())) statement += `;${parts[++index]}`;
    const normalized = normalizeSql(statement);
    if (!normalized) continue;
    const canonical = normalized.replace(/^CREATE (TABLE|UNIQUE INDEX|INDEX|VIEW|TRIGGER) IF NOT EXISTS /, 'CREATE $1 ');
    const match = canonical.match(/^CREATE (?:TABLE|UNIQUE INDEX|INDEX|VIEW|TRIGGER) ([a-z_]+)/);
    objects.set(match[1], canonical);
  }
  return objects;
}
function actualObjects(db) {
  return db.prepare("SELECT name,sql,type FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite@_%' ESCAPE '@'").all();
}
function schemaMatches(db, schema) {
  const expected = expectedObjects(schema); const actual = actualObjects(db);
  return actual.length === expected.size && actual.every(row => expected.get(row.name) === normalizeSql(row.sql));
}
function classifySchemaState(db, reject) {
  const version = db.pragma('user_version', { simple: true }); const actual = actualObjects(db);
  if (actual.length === 0 && version === 0) return 'empty';
  if (version === 0 && schemaMatches(db, V1_SCHEMA)) return 'v1';
  if (version === 2 && schemaMatches(db, V2_SCHEMA)) return 'v2';
  if (version === 3 && schemaMatches(db, V3_SCHEMA)) return 'v3';
  if (version === 4 && schemaMatches(db, V4_SCHEMA)) return 'v4';
  if (version === 5 && schemaMatches(db, V5_SCHEMA)) return 'v5';
  if (version === 6 && schemaMatches(db, V6_SCHEMA)) return 'v6';
  if (version === 7 && schemaMatches(db, V7_SCHEMA)) return 'v7';
  reject('Sensor authority schema/version is not an approved state.');
}
function validateSchema(db, schema, reject) {
  const expected = expectedObjects(schema); const actual = actualObjects(db);
  for (const row of actual) if (!expected.has(row.name)) reject(`Unexpected sensor authority ${row.type}: ${row.name}.`);
  for (const [name, definition] of expected) {
    const row = actual.find(item => item.name === name);
    if (!row) reject(`Missing sensor authority object: ${name}.`);
    if (normalizeSql(row.sql) !== definition) reject(`Invalid sensor authority definition: ${name}.`);
  }
}

function assertHealthy(db, reject) {
  const integrity = db.pragma('integrity_check');
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') reject('Sensor authority integrity check failed.');
  if (db.pragma('foreign_key_check').length) reject('Sensor authority foreign key check failed.');
}
function migrateV1ToV2(db, reject, step) {
  db.pragma('foreign_keys = OFF'); db.pragma('legacy_alter_table = ON');
  try {
    db.exec('BEGIN IMMEDIATE');
    step('locked', db);
    validateSchema(db, V1_SCHEMA, reject); assertHealthy(db, reject);
    const before = db.prepare('SELECT producer_id,generation_id,terrarium_id,label,fence,active,created_at_ms FROM sensor_generations ORDER BY producer_id,generation_id').all();
    db.exec(`DROP INDEX sensor_one_active_generation; ALTER TABLE sensor_generations RENAME TO sensor_generations_v1; ${GENERATIONS_V2}; INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,created_at_ms) SELECT producer_id,generation_id,terrarium_id,label,fence,CASE active WHEN 1 THEN 'active' ELSE 'retired' END,created_at_ms FROM sensor_generations_v1; DROP TABLE sensor_generations_v1; CREATE UNIQUE INDEX sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE state='active'; CREATE UNIQUE INDEX sensor_one_staged_generation ON sensor_generations(terrarium_id,label) WHERE state='staged';`);
    step('rebuilt', db);
    const after = db.prepare('SELECT producer_id,generation_id,terrarium_id,label,fence,state,created_at_ms FROM sensor_generations ORDER BY producer_id,generation_id').all();
    const mapped = before.map(row => ({ producer_id: row.producer_id, generation_id: row.generation_id, terrarium_id: row.terrarium_id, label: row.label, fence: row.fence, state: row.active === 1 ? 'active' : 'retired', created_at_ms: row.created_at_ms }));
    if (JSON.stringify(after) !== JSON.stringify(mapped)) reject('Sensor authority generation migration mismatch.');
    assertHealthy(db, reject); db.pragma('user_version = 2'); validateSchema(db, V2_SCHEMA, reject); db.exec('COMMIT'); step('after-commit', db);
  } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
  finally { db.pragma('legacy_alter_table = OFF'); db.pragma('foreign_keys = ON'); }
}
function migrateV2ToV3(db, reject, step) {
  try {
    db.exec('BEGIN IMMEDIATE'); step('v3-locked', db); validateSchema(db, V2_SCHEMA, reject); assertHealthy(db, reject);
    db.exec(V3_ADDITIONS); step('v3-created', db); db.pragma('user_version = 3'); validateSchema(db, V3_SCHEMA, reject); assertHealthy(db, reject); db.exec('COMMIT'); step('v3-after-commit', db);
  } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
}
function migrateV3ToV4(db, reject, step) {
  try {
    db.exec('BEGIN IMMEDIATE'); step('v4-locked', db); validateSchema(db, V3_SCHEMA, reject); assertHealthy(db, reject);
    db.exec(V4_ADDITIONS); step('v4-created', db); db.pragma('user_version = 4'); validateSchema(db, V4_SCHEMA, reject); assertHealthy(db, reject); db.exec('COMMIT'); step('v4-after-commit', db);
  } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
}
function migrateV4ToV5(db, reject, step) {
  db.pragma('foreign_keys = OFF'); db.pragma('legacy_alter_table = ON');
  try {
    db.exec('BEGIN IMMEDIATE'); step('v5-locked', db);
    validateSchema(db, V4_SCHEMA, reject); assertHealthy(db, reject);
    const before = db.prepare('SELECT producer_id,generation_id,terrarium_id,label,fence,state,created_at_ms FROM sensor_generations ORDER BY producer_id,generation_id').all();
    db.exec('DROP INDEX sensor_one_active_generation'); step('v5-index-active-dropped', db);
    db.exec('DROP INDEX sensor_one_staged_generation'); step('v5-index-staged-dropped', db);
    db.exec('ALTER TABLE sensor_generations RENAME TO sensor_generations_v4'); step('v5-table-renamed', db);
    db.exec(GENERATIONS_V5); step('v5-table-created', db);
    db.exec("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) SELECT producer_id,generation_id,terrarium_id,label,fence,state,'capture',created_at_ms FROM sensor_generations_v4"); step('v5-rows-copied', db);
    const after = db.prepare('SELECT producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms FROM sensor_generations ORDER BY producer_id,generation_id').all();
    const mapped = before.map(row => ({ producer_id: row.producer_id, generation_id: row.generation_id, terrarium_id: row.terrarium_id, label: row.label, fence: row.fence, state: row.state, purpose: 'capture', created_at_ms: row.created_at_ms }));
    if (JSON.stringify(after) !== JSON.stringify(mapped)) reject('Sensor authority generation v4-to-v5 migration mismatch.');
    const oldRows = db.prepare('SELECT producer_id,generation_id,terrarium_id,label,fence,state,created_at_ms FROM sensor_generations_v4 ORDER BY producer_id,generation_id').all();
    if (JSON.stringify(oldRows) !== JSON.stringify(before)) reject('Sensor authority old generation table changed during migration.');
    step('v5-equivalence-checked', db);
    db.exec('DROP TABLE sensor_generations_v4'); step('v5-old-table-dropped', db);
    db.exec("CREATE UNIQUE INDEX sensor_one_active_generation ON sensor_generations(terrarium_id,label) WHERE purpose='capture' AND state='active'"); step('v5-active-index-created', db);
    db.exec("CREATE UNIQUE INDEX sensor_one_staged_generation ON sensor_generations(terrarium_id,label) WHERE purpose='capture' AND state='staged'"); step('v5-staged-index-created', db);
    if (db.prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%sensor_generations_v4%'").get()) reject('Sensor authority migration left a temporary foreign-key reference.');
    step('v5-temp-fk-checked', db); assertHealthy(db, reject); db.pragma('user_version = 5'); step('v5-version-set', db); validateSchema(db, V5_SCHEMA, reject); assertHealthy(db, reject); step('v5-before-commit', db); db.exec('COMMIT'); step('v5-after-commit', db);
  } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
  finally { db.pragma('legacy_alter_table = OFF'); db.pragma('foreign_keys = ON'); }
}
function ensureCurrentSchema(db, reject, step = () => {}, classified = classifySchemaState(db, reject)) {
  if (classified === 'empty') {
    try { db.exec('BEGIN IMMEDIATE'); step('fresh-locked', db); db.exec(V7_SCHEMA); db.pragma('user_version = 7'); validateSchema(db, V7_SCHEMA, reject); db.exec('COMMIT'); }
    catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
  } else if (classified === 'v1') { migrateV1ToV2(db, reject, step); migrateV2ToV3(db, reject, step); migrateV3ToV4(db, reject, step); migrateV4ToV5(db, reject, step); migrateV5ToV6(db, reject, step); migrateV6ToV7(db, reject, step); }
  else if (classified === 'v2') { migrateV2ToV3(db, reject, step); migrateV3ToV4(db, reject, step); migrateV4ToV5(db, reject, step); migrateV5ToV6(db, reject, step); migrateV6ToV7(db, reject, step); }
   else if (classified === 'v3') { migrateV3ToV4(db, reject, step); migrateV4ToV5(db, reject, step); migrateV5ToV6(db, reject, step); migrateV6ToV7(db, reject, step); }
  else if (classified === 'v4') { migrateV4ToV5(db, reject, step); migrateV5ToV6(db, reject, step); migrateV6ToV7(db, reject, step); }
  else if (classified === 'v5') { migrateV5ToV6(db, reject, step); migrateV6ToV7(db, reject, step); }
  else if (classified === 'v6') migrateV6ToV7(db, reject, step);
  else validateSchema(db, V7_SCHEMA, reject);
  db.pragma('foreign_keys = ON');
}

function migrateV5ToV6(db, reject, step) {
  try { db.exec('BEGIN IMMEDIATE'); step('v6-locked', db); validateSchema(db, V5_SCHEMA, reject); assertHealthy(db, reject); db.exec(V6_ADDITIONS); step('v6-created', db); db.pragma('user_version = 6'); validateSchema(db, V6_SCHEMA, reject); assertHealthy(db, reject); step('v6-before-commit', db); db.exec('COMMIT'); step('v6-after-commit', db); }
  catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
}

function migrateV6ToV7(db, reject, step) {
  db.pragma('foreign_keys = OFF'); db.pragma('legacy_alter_table = ON');
  try {
    db.exec('BEGIN IMMEDIATE'); step('v7-locked', db);
    validateSchema(db, V6_SCHEMA, reject); assertHealthy(db, reject);
    db.exec('DROP TRIGGER migration_chunk_checkpoints_append_only_update; DROP TRIGGER migration_chunk_checkpoints_append_only_delete; ALTER TABLE sensor_migration_chunk_checkpoints RENAME TO sensor_migration_chunk_checkpoints_v6');
    db.exec("CREATE TABLE sensor_migration_chunk_checkpoints (operation_id TEXT NOT NULL,checkpoint_phase TEXT NOT NULL CHECK(checkpoint_phase='pre-apply'),chunk_ordinal INTEGER NOT NULL CHECK(chunk_ordinal>=1),first_manifest_ordinal INTEGER NOT NULL CHECK(first_manifest_ordinal>=0),last_manifest_ordinal INTEGER NOT NULL CHECK(last_manifest_ordinal>=first_manifest_ordinal),first_legacy_id TEXT NOT NULL,last_legacy_id TEXT NOT NULL,entry_count INTEGER NOT NULL CHECK(entry_count=last_manifest_ordinal-first_manifest_ordinal+1),legacy_entry_count INTEGER NOT NULL CHECK(legacy_entry_count>=0),mapped_entry_count INTEGER NOT NULL CHECK(mapped_entry_count>=0),inserted_event_count INTEGER NOT NULL,inserted_lineage_count INTEGER NOT NULL,chunk_root_sha256 TEXT NOT NULL CHECK(length(chunk_root_sha256)=64 AND chunk_root_sha256 NOT GLOB '*[^0-9a-f]*'),committed_at_ms INTEGER NOT NULL CHECK(committed_at_ms>=0),PRIMARY KEY(operation_id,chunk_ordinal),UNIQUE(operation_id,first_manifest_ordinal),UNIQUE(operation_id,last_manifest_ordinal),FOREIGN KEY(operation_id,checkpoint_phase) REFERENCES sensor_migration_checkpoints(operation_id,phase),CHECK(legacy_entry_count+mapped_entry_count=entry_count),CHECK(legacy_entry_count<=inserted_event_count AND inserted_event_count<=entry_count),CHECK(inserted_lineage_count=entry_count));"); db.exec("CREATE TRIGGER migration_chunk_checkpoints_append_only_update BEFORE UPDATE ON sensor_migration_chunk_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END; CREATE TRIGGER migration_chunk_checkpoints_append_only_delete BEFORE DELETE ON sensor_migration_chunk_checkpoints BEGIN SELECT RAISE(ABORT,'sensor migration tables are append-only'); END");
    db.exec('INSERT INTO sensor_migration_chunk_checkpoints SELECT * FROM sensor_migration_chunk_checkpoints_v6; DROP TABLE sensor_migration_chunk_checkpoints_v6;');
    db.exec(V7_BASELINE_ADDITIONS); step('v7-created', db);
    db.pragma('user_version = 7'); validateSchema(db, V7_SCHEMA, reject); assertHealthy(db, reject); step('v7-before-commit', db); db.exec('COMMIT'); step('v7-after-commit', db);
  } catch (error) { if (db.inTransaction) db.exec('ROLLBACK'); throw error; }
  finally { db.pragma('legacy_alter_table = OFF'); db.pragma('foreign_keys = ON'); }
}

module.exports = { V1_SCHEMA, V2_SCHEMA, V3_SCHEMA, V4_SCHEMA, V5_SCHEMA, V6_SCHEMA, V7_SCHEMA, classifySchemaState, ensureCurrentSchema, validateSchema, expectedObjects };
