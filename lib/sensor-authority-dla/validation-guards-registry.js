'use strict';

const { checkOperationState } = require('./validation-guard-state');
const { checkSeriesChains } = require('./validation-chains');
const { checkPublicationsArtifactsReceipts } = require('./validation-assignment');

const {
  checkDdlPk,
  checkDdlCheck,
  checkOperationInsertGuard,
  checkCommittedOperationPrerequisites,
  checkArtifactValidateGuard,
  checkNodeMapCommitGuard,
  checkPurposeRequestsInsertGuard,
  checkPurposeEventsInsertGuard
} = require('./validation-guard-checks');

const V8_V10_GUARDS_REGISTRY = Object.freeze({
  migration_checkpoints_append_only_update: Object.freeze({
    triggerKey: 'migration_checkpoints_append_only_update',
    table: 'sensor_migration_checkpoints',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  migration_checkpoint_watermarks_append_only_update: Object.freeze({
    triggerKey: 'migration_checkpoint_watermarks_append_only_update',
    table: 'sensor_migration_checkpoint_watermarks',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  migration_premap_exclusions_append_only_update: Object.freeze({
    triggerKey: 'migration_premap_exclusions_append_only_update',
    table: 'sensor_migration_premap_exclusions',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  migration_allocations_append_only_update: Object.freeze({
    triggerKey: 'migration_allocations_append_only_update',
    table: 'sensor_migration_allocations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  migration_lineage_append_only_update: Object.freeze({
    triggerKey: 'migration_lineage_append_only_update',
    table: 'sensor_migration_lineage',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  migration_chunk_checkpoints_append_only_update: Object.freeze({
    triggerKey: 'migration_chunk_checkpoints_append_only_update',
    table: 'sensor_migration_chunk_checkpoints',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  migration_mapped_baseline_append_only_update: Object.freeze({
    triggerKey: 'migration_mapped_baseline_append_only_update',
    table: 'sensor_migration_mapped_baseline',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_requests: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_requests',
    table: 'sensor_assignment_requests',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_request_probes: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_request_probes',
    table: 'sensor_assignment_request_probes',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_request_resets: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_request_resets',
    table: 'sensor_assignment_request_resets',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_entries: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_entries',
    table: 'sensor_assignment_entries',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_state_events: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_state_events',
    table: 'sensor_assignment_state_events',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_publications: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_publications',
    table: 'sensor_assignment_publications',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_artifacts: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_artifacts',
    table: 'sensor_assignment_artifacts',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_receipts: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_receipts',
    table: 'sensor_assignment_receipts',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_closing_watermarks: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_closing_watermarks',
    table: 'sensor_assignment_closing_watermarks',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_immutable_credential_finalizations: Object.freeze({
    triggerKey: 'sensor_assignment_immutable_credential_finalizations',
    table: 'sensor_assignment_credential_finalizations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'auth-dropped',
    bindingType: 'not_applicable',
    checkName: 'table_dropped',
    checkFn: null
  }),
  sensor_assignment_request_probes_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_request_probes_no_replace',
    table: 'sensor_assignment_request_probes',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id, channel)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_request_probes', ['operation_id', 'channel'])
  }),
  sensor_assignment_request_resets_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_request_resets_no_replace',
    table: 'sensor_assignment_request_resets',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id, terrarium, label)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_request_resets', ['operation_id', 'terrarium', 'label'])
  }),
  sensor_assignment_entries_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_entries_no_replace',
    table: 'sensor_assignment_entries',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id, ordinal)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_entries', ['operation_id', 'ordinal'])
  }),
  sensor_assignment_state_events_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_state_events_no_replace',
    table: 'sensor_assignment_state_events',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id, ordinal)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_state_events', ['operation_id', 'ordinal'])
  }),
  sensor_assignment_publications_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_publications_no_replace',
    table: 'sensor_assignment_publications',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_publications', ['operation_id'])
  }),
  sensor_assignment_artifacts_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_artifacts_no_replace',
    table: 'sensor_assignment_artifacts',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_artifacts', ['operation_id'])
  }),
  sensor_assignment_receipts_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_receipts_no_replace',
    table: 'sensor_assignment_receipts',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_receipts', ['operation_id'])
  }),
  sensor_assignment_closing_watermarks_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_closing_watermarks_no_replace',
    table: 'sensor_assignment_closing_watermarks',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(producer_id, generation_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_closing_watermarks', ['producer_id', 'generation_id'])
  }),
  sensor_assignment_credential_finalizations_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_credential_finalizations_no_replace',
    table: 'sensor_assignment_credential_finalizations',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'not_applicable',
    reason: 'auth-dropped',
    bindingType: 'not_applicable',
    checkName: 'table_dropped',
    checkFn: null
  }),
  sensor_assignment_request_probe_integer_guard: Object.freeze({
    triggerKey: 'sensor_assignment_request_probe_integer_guard',
    table: 'sensor_assignment_request_probes',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_check',
    checkName: "typeof(channel)='integer' AND channel BETWEEN 0 AND 7",
    checkFn: db => checkDdlCheck(db, 'sensor_assignment_request_probes', "typeof(channel)='integer' AND channel BETWEEN 0 AND 7", 'probe_channel_integer')
  }),
  sensor_assignment_operation_integer_insert_guard: Object.freeze({
    triggerKey: 'sensor_assignment_operation_integer_insert_guard',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_check',
    checkName: 'operation_timestamps_integer',
    checkFn: db => checkDdlCheck(db, 'sensor_assignment_operations', "typeof(requested_at_ms)='integer' AND typeof(state_changed_at_ms)='integer' AND (blocked_at_ms IS NULL OR typeof(blocked_at_ms)='integer') AND (published_at_ms IS NULL OR typeof(published_at_ms)='integer') AND (acknowledged_at_ms IS NULL OR typeof(acknowledged_at_ms)='integer') AND (switched_at_ms IS NULL OR typeof(switched_at_ms)='integer') AND (committed_at_ms IS NULL OR typeof(committed_at_ms)='integer') AND (cancelled_at_ms IS NULL OR typeof(cancelled_at_ms)='integer')", 'operation_timestamps_integer')
  }),
  sensor_assignment_operation_integer_update_guard: Object.freeze({
    triggerKey: 'sensor_assignment_operation_integer_update_guard',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'final_state_sql',
    reason: 'Same retained timestamp types as the INSERT guard; no old row is needed.',
    bindingType: 'closure_check',
    checkName: 'sensor_assignment_operation_integer_insert_guard',
    checkFn: db => V8_V10_GUARDS_REGISTRY.sensor_assignment_operation_integer_insert_guard.checkFn(db)
  }),
  sensor_assignment_entry_integer_guard: Object.freeze({
    triggerKey: 'sensor_assignment_entry_integer_guard',
    table: 'sensor_assignment_entries',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_check',
    checkName: 'entry_ordinal_fences_integer',
    checkFn: db => checkDdlCheck(db, 'sensor_assignment_entries', "typeof(ordinal)='integer' AND (old_fence IS NULL OR typeof(old_fence)='integer') AND (new_fence IS NULL OR typeof(new_fence)='integer')", 'entry_ordinal_fences_integer')
  }),
  sensor_assignment_watermark_integer_guard: Object.freeze({
    triggerKey: 'sensor_assignment_watermark_integer_guard',
    table: 'sensor_assignment_closing_watermarks',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_check',
    checkName: 'watermark_integers',
    checkFn: db => checkDdlCheck(db, 'sensor_assignment_closing_watermarks', "typeof(entry_ordinal)='integer' AND typeof(fence)='integer' AND typeof(server_max_sequence)='integer' AND typeof(final_sequence)='integer' AND typeof(committed_at_ms)='integer'", 'watermark_integers')
  }),
  sensor_assignment_state_event_integer_guard: Object.freeze({
    triggerKey: 'sensor_assignment_state_event_integer_guard',
    table: 'sensor_assignment_state_events',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_check',
    checkName: 'state_event_integers',
    checkFn: db => checkDdlCheck(db, 'sensor_assignment_state_events', "typeof(ordinal)='integer' AND typeof(occurred_at_ms)='integer'", 'state_event_integers')
  }),
  sensor_assignment_artifact_integer_guard: Object.freeze({
    triggerKey: 'sensor_assignment_artifact_integer_guard',
    table: 'sensor_assignment_artifacts',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_check',
    checkName: 'artifact_integer_timestamps',
    checkFn: db => checkDdlCheck(db, 'sensor_assignment_artifacts', "typeof(authorization_expires_at)='integer' AND typeof(grant_expires_at)='integer' AND typeof(created_at_ms)='integer'", 'artifact_integer_timestamps')
  }),
  sensor_assignment_node_maps_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_node_maps_no_replace',
    table: 'sensor_assignment_node_maps',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(node_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_node_maps', ['node_id'])
  }),
  sensor_assignment_requests_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_requests_no_replace',
    table: 'sensor_assignment_requests',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_requests', ['operation_id'])
  }),
  sensor_assignment_operations_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_operations_no_replace',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(operation_id)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_operations', ['operation_id'])
  }),
  sensor_assignment_operation_immutable_fields: Object.freeze({
    triggerKey: 'sensor_assignment_operation_immutable_fields',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'Old-versus-new identity comparison has no prior row in a final snapshot; DLA append-only UPDATE guard forbids subsequent mutation. Pointer bindings are checked by the operation INSERT binding.',
    bindingType: 'not_applicable',
    checkName: 'transition_only',
    checkFn: null
  }),
  sensor_assignment_operation_projection_guard: Object.freeze({
    triggerKey: 'sensor_assignment_operation_projection_guard',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'final_state_sql',
    reason: 'Retained state event ledger binds phase timestamps and terminal projection; pinned credential is dropped.',
    bindingType: 'closure_check',
    checkName: 'checkOperationState',
    checkFn: checkOperationState
  }),
  sensor_assignment_operation_insert_guard: Object.freeze({
    triggerKey: 'sensor_assignment_operation_insert_guard',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkOperationInsertGuard + checkPointerBindings',
    checkFn: db => checkOperationInsertGuard(db)
  }),
  sensor_assignment_operation_phase_guard: Object.freeze({
    triggerKey: 'sensor_assignment_operation_phase_guard',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'final_state_sql',
    reason: 'Final ledger transitions retain the phase, block/clear, ordering, timestamp and terminal immutability predicates.',
    bindingType: 'closure_check',
    checkName: 'checkOperationState',
    checkFn: checkOperationState
  }),
  sensor_assignment_operation_phase_prerequisites: Object.freeze({
    triggerKey: 'sensor_assignment_operation_phase_prerequisites',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkCommittedOperationPrerequisites',
    checkFn: db => checkCommittedOperationPrerequisites(db)
  }),
  sensor_assignment_reservation_no_replace: Object.freeze({
    triggerKey: 'sensor_assignment_reservation_no_replace',
    table: 'sensor_assignment_scope_reservations',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'ddl_pk',
    checkName: 'PK(terrarium, label)',
    checkFn: db => checkDdlPk(db, 'sensor_assignment_scope_reservations', ['terrarium', 'label'])
  }),
  sensor_assignment_reservation_no_update: Object.freeze({
    triggerKey: 'sensor_assignment_reservation_no_update',
    table: 'sensor_assignment_scope_reservations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_assignment_terminal_guard: Object.freeze({
    triggerKey: 'sensor_assignment_terminal_guard',
    table: 'sensor_assignment_operations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'DLA append-only UPDATE prevents mutation of terminal rows; checkOperationState rejects ledger events after a terminal phase.',
    bindingType: 'not_applicable',
    checkName: 'terminal_immutable',
    checkFn: null
  }),
  sensor_assignment_publication_validate: Object.freeze({
    triggerKey: 'sensor_assignment_publication_validate',
    table: 'sensor_assignment_publications',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: 'Credential parent and signer are intentionally dropped; retained operation and publication timestamps are checked, not original signer authenticity.',
    bindingType: 'closure_check',
    checkName: 'checkPublicationsArtifactsReceipts',
    checkFn: checkPublicationsArtifactsReceipts
  }),
  sensor_assignment_artifact_validate: Object.freeze({
    triggerKey: 'sensor_assignment_artifact_validate',
    table: 'sensor_assignment_artifacts',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkArtifactValidateGuard',
    checkFn: db => checkArtifactValidateGuard(db)
  }),
  sensor_assignment_receipt_validate: Object.freeze({
    triggerKey: 'sensor_assignment_receipt_validate',
    table: 'sensor_assignment_receipts',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: 'Transport credential and signature are dropped; retained phase and acknowledgment/acceptance timestamps remain checked.',
    bindingType: 'closure_check',
    checkName: 'checkPublicationsArtifactsReceipts',
    checkFn: checkPublicationsArtifactsReceipts
  }),
  sensor_assignment_watermark_lineage_guard: Object.freeze({
    triggerKey: 'sensor_assignment_watermark_lineage_guard',
    table: 'sensor_assignment_closing_watermarks',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkWatermarksAndEntries',
    checkFn: db => {
      const { checkWatermarksAndEntries } = require('./validation-assignment');
      return checkWatermarksAndEntries(db);
    }
  }),
  sensor_assignment_node_map_commit_guard: Object.freeze({
    triggerKey: 'sensor_assignment_node_map_commit_guard',
    table: 'sensor_assignment_node_maps',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkNodeMapCommitGuard',
    checkFn: db => checkNodeMapCommitGuard(db)
  }),
  sensor_assignment_credential_guard: Object.freeze({
    triggerKey: 'sensor_assignment_credential_guard',
    table: 'sensor_node_credentials',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'auth-dropped',
    bindingType: 'not_applicable',
    checkName: 'table_dropped',
    checkFn: null
  }),
  sensor_assignment_credential_finalization_guard: Object.freeze({
    triggerKey: 'sensor_assignment_credential_finalization_guard',
    table: 'sensor_assignment_credential_finalizations',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'not_applicable',
    reason: 'auth-dropped',
    bindingType: 'not_applicable',
    checkName: 'table_dropped',
    checkFn: null
  }),
  sensor_logical_series_immutable_fields: Object.freeze({
    triggerKey: 'sensor_logical_series_immutable_fields',
    table: 'sensor_logical_series',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'final_state_sql',
    reason: 'DLA UPDATE guard preserves immutable scope; retained Purpose event chain and series tip are checked instead of comparing OLD/NEW rows.',
    bindingType: 'closure_check',
    checkName: 'checkSeriesChains',
    checkFn: checkSeriesChains
  }),
  sensor_logical_name_reservations_no_update: Object.freeze({
    triggerKey: 'sensor_logical_name_reservations_no_update',
    table: 'sensor_logical_name_reservations',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_name_events_no_update: Object.freeze({
    triggerKey: 'sensor_logical_name_events_no_update',
    table: 'sensor_logical_name_events',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_memberships_no_update: Object.freeze({
    triggerKey: 'sensor_logical_memberships_no_update',
    table: 'sensor_logical_memberships',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_intents_no_update: Object.freeze({
    triggerKey: 'sensor_logical_intents_no_update',
    table: 'sensor_logical_intents',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_rename_requests_no_update: Object.freeze({
    triggerKey: 'sensor_logical_rename_requests_no_update',
    table: 'sensor_logical_rename_requests',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_purpose_requests_insert_guard: Object.freeze({
    triggerKey: 'sensor_logical_purpose_requests_insert_guard',
    table: 'sensor_logical_purpose_requests',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkPurposeRequestsInsertGuard',
    checkFn: db => checkPurposeRequestsInsertGuard(db)
  }),
  sensor_logical_purpose_requests_no_update: Object.freeze({
    triggerKey: 'sensor_logical_purpose_requests_no_update',
    table: 'sensor_logical_purpose_requests',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_purpose_events_insert_guard: Object.freeze({
    triggerKey: 'sensor_logical_purpose_events_insert_guard',
    table: 'sensor_logical_purpose_events',
    timing: 'BEFORE',
    operation: 'INSERT',
    status: 'final_state_sql',
    reason: null,
    bindingType: 'closure_check',
    checkName: 'checkPurposeEventsInsertGuard',
    checkFn: db => checkPurposeEventsInsertGuard(db)
  }),
  sensor_logical_purpose_events_no_update: Object.freeze({
    triggerKey: 'sensor_logical_purpose_events_no_update',
    table: 'sensor_logical_purpose_events',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  }),
  sensor_logical_import_applications_no_update: Object.freeze({
    triggerKey: 'sensor_logical_import_applications_no_update',
    table: 'sensor_logical_import_applications',
    timing: 'BEFORE',
    operation: 'UPDATE',
    status: 'not_applicable',
    reason: 'append-only',
    bindingType: 'not_applicable',
    checkName: 'immutable',
    checkFn: null
  })
});

function verifyGuardsInventory(triggersList) {
  const recognizedKeys = new Set(Object.keys(V8_V10_GUARDS_REGISTRY));
  const missingKeys = [];
  const unexpectedKeys = [];

  for (const item of triggersList) {
    const key = typeof item === 'string' ? item : item.name;
    if (!recognizedKeys.has(key)) {
      unexpectedKeys.push(key);
    }
  }

  for (const key of recognizedKeys) {
    const present = triggersList.some(item => (typeof item === 'string' ? item : item.name) === key);
    if (!present) {
      missingKeys.push(key);
    }
  }

  return {
    valid: missingKeys.length === 0 && unexpectedKeys.length === 0,
    missingKeys,
    unexpectedKeys,
    totalRegistered: recognizedKeys.size
  };
}

function auditGuardsRegistry(db) {
  const executed = new Set();
  for (const entry of Object.values(V8_V10_GUARDS_REGISTRY)) {
    if (entry.status === 'final_state_sql' && !executed.has(entry.checkFn)) {
      entry.checkFn(db);
      executed.add(entry.checkFn);
    }
  }
}

module.exports = {
  V8_V10_GUARDS_REGISTRY,
  verifyGuardsInventory,
  auditGuardsRegistry,
  checkDdlPk,
  checkDdlCheck,
  checkOperationInsertGuard,
  checkCommittedOperationPrerequisites,
  checkArtifactValidateGuard,
  checkNodeMapCommitGuard,
  checkPurposeRequestsInsertGuard,
  checkPurposeEventsInsertGuard
};
