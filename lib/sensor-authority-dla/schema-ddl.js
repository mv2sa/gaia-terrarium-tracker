'use strict';

const { normalizeSql, DLA_TABLE_STATEMENTS } = require('./schema-tables');

const DLA_PK_MAP = Object.freeze({
  sensor_producers: [['producer_id', 'TEXT']],
  sensor_generations: [['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_config_revisions: [['revision_id', 'TEXT']],
  sensor_calibration_revisions: [['revision_id', 'TEXT']],
  sensor_generation_revisions: [['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_provisioning_acknowledgments: [['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_staged_acknowledgments: [['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_events: [['producer_id', 'TEXT'], ['generation_id', 'TEXT'], ['sequence', 'INTEGER']],
  sensor_gap_markers: [['producer_id', 'TEXT'], ['generation_id', 'TEXT'], ['sequence', 'INTEGER']],
  sensor_activation_authorizations: [['activation_id', 'TEXT']],
  sensor_activation_transitions: [['activation_id', 'TEXT']],
  sensor_activation_old_watermarks: [['activation_id', 'TEXT'], ['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_activation_new_generations: [['activation_id', 'TEXT'], ['terrarium_id', 'TEXT'], ['label', 'TEXT']],
  sensor_migration_checkpoints: [['operation_id', 'TEXT'], ['phase', 'TEXT']],
  sensor_migration_checkpoint_watermarks: [['operation_id', 'TEXT'], ['phase', 'TEXT'], ['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_migration_premap_exclusions: [['producer_id', 'TEXT'], ['generation_id', 'TEXT'], ['sequence', 'INTEGER']],
  sensor_migration_allocations: [['operation_id', 'TEXT'], ['terrarium_id', 'TEXT'], ['label', 'TEXT']],
  sensor_migration_lineage: [['legacy_id', 'TEXT']],
  sensor_migration_chunk_checkpoints: [['operation_id', 'TEXT'], ['chunk_ordinal', 'INTEGER']],
  sensor_migration_mapped_baseline: [['operation_id', 'TEXT'], ['legacy_id', 'TEXT']],
  sensor_assignment_node_maps: [['node_id', 'TEXT']],
  sensor_assignment_requests: [['operation_id', 'TEXT']],
  sensor_assignment_request_probes: [['operation_id', 'TEXT'], ['channel', 'INTEGER']],
  sensor_assignment_request_resets: [['operation_id', 'TEXT'], ['terrarium', 'TEXT'], ['label', 'TEXT']],
  sensor_assignment_operations: [['operation_id', 'TEXT']],
  sensor_assignment_entries: [['operation_id', 'TEXT'], ['ordinal', 'INTEGER']],
  sensor_assignment_scope_reservations: [['terrarium', 'TEXT'], ['label', 'TEXT']],
  sensor_assignment_state_events: [['operation_id', 'TEXT'], ['ordinal', 'INTEGER']],
  sensor_assignment_publications: [['operation_id', 'TEXT']],
  sensor_assignment_artifacts: [['operation_id', 'TEXT']],
  sensor_assignment_receipts: [['operation_id', 'TEXT']],
  sensor_assignment_closing_watermarks: [['producer_id', 'TEXT'], ['generation_id', 'TEXT']],
  sensor_logical_series: [['series_id', 'TEXT']],
  sensor_logical_name_reservations: [['terrarium_id', 'TEXT'], ['name', 'TEXT']],
  sensor_logical_name_events: [['event_id', 'TEXT']],
  sensor_logical_memberships: [['series_id', 'TEXT'], ['producer_id', 'TEXT']],
  sensor_logical_intents: [['operation_id', 'TEXT']],
  sensor_logical_rename_requests: [['operation_id', 'TEXT']],
  sensor_logical_purpose_requests: [['operation_id', 'TEXT']],
  sensor_logical_purpose_events: [['event_id', 'TEXT']],
  sensor_logical_import_applications: [['document_sha256', 'TEXT']]
});

function buildTriggerStatements(tableNames) {
  const triggers = {};
  for (const tableName of tableNames) {
    const updateName = `${tableName}_append_only_update`;
    const deleteName = `${tableName}_append_only_delete`;
    triggers[updateName] = normalizeSql(
      `CREATE TRIGGER ${updateName} BEFORE UPDATE ON ${tableName} BEGIN SELECT RAISE(ABORT, '${tableName} is append-only'); END;`
    );
    triggers[deleteName] = normalizeSql(
      `CREATE TRIGGER ${deleteName} BEFORE DELETE ON ${tableName} BEGIN SELECT RAISE(ABORT, '${tableName} is append-only'); END;`
    );

    const pkDefs = DLA_PK_MAP[tableName];
    const checks = [];
    for (const [col, colType] of pkDefs) {
      if (colType === 'TEXT') {
        checks.push(`NEW.${col} IS NULL OR NEW.${col} = ''`);
      } else {
        checks.push(`NEW.${col} IS NULL OR typeof(NEW.${col}) <> 'integer'`);
      }
    }
    const matchExpr = pkDefs.map(([col]) => `${col}=NEW.${col}`).join(' AND ');
    checks.push(`EXISTS(SELECT 1 FROM ${tableName} WHERE ${matchExpr})`);

    const noReplaceName = `${tableName}_no_replace`;
    triggers[noReplaceName] = normalizeSql(
      `CREATE TRIGGER ${noReplaceName} BEFORE INSERT ON ${tableName} WHEN ${checks.join(' OR ')} BEGIN SELECT RAISE(ABORT, '${tableName} already exists or invalid PK'); END;`
    );
  }

  triggers.sensor_events_event_rowid_no_replace = normalizeSql(
    `CREATE TRIGGER sensor_events_event_rowid_no_replace BEFORE INSERT ON sensor_events WHEN NEW.event_rowid IS NULL OR typeof(NEW.event_rowid) <> 'integer' OR EXISTS(SELECT 1 FROM sensor_events WHERE event_rowid=NEW.event_rowid) BEGIN SELECT RAISE(ABORT, 'sensor_events event_rowid already exists or invalid'); END;`
  );
  triggers.sensor_migration_checkpoints_checkpoint_rowid_no_replace = normalizeSql(
    `CREATE TRIGGER sensor_migration_checkpoints_checkpoint_rowid_no_replace BEFORE INSERT ON sensor_migration_checkpoints WHEN NEW.checkpoint_rowid IS NULL OR typeof(NEW.checkpoint_rowid) <> 'integer' OR EXISTS(SELECT 1 FROM sensor_migration_checkpoints WHERE checkpoint_rowid=NEW.checkpoint_rowid) BEGIN SELECT RAISE(ABORT, 'sensor_migration_checkpoints checkpoint_rowid already exists or invalid'); END;`
  );

  return Object.freeze(triggers);
}

const DLA_TRIGGER_STATEMENTS = buildTriggerStatements(Object.keys(DLA_TABLE_STATEMENTS));

const DLA_INDEX_STATEMENTS = Object.freeze({
  sensor_producer_scope_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_producer_scope_evidence ON sensor_producers(producer_id, node_id, terrarium_id, label)'
  ),
  sensor_producer_scope_lookup: normalizeSql(
    'CREATE INDEX sensor_producer_scope_lookup ON sensor_producers(node_id, terrarium_id, label)'
  ),
  sensor_generation_lineage: normalizeSql(
    'CREATE UNIQUE INDEX sensor_generation_lineage ON sensor_generations(producer_id, generation_id, terrarium_id, label, purpose)'
  ),
  sensor_generation_scope_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_generation_scope_evidence ON sensor_generations(producer_id, generation_id, terrarium_id, label, purpose, state)'
  ),
  sensor_one_active_generation: normalizeSql(
    "CREATE UNIQUE INDEX sensor_one_active_generation ON sensor_generations(terrarium_id, label) WHERE purpose='capture' AND state='active'"
  ),
  sensor_one_staged_generation: normalizeSql(
    "CREATE UNIQUE INDEX sensor_one_staged_generation ON sensor_generations(terrarium_id, label) WHERE purpose='capture' AND state='staged'"
  ),
  sensor_config_revision_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_config_revision_evidence ON sensor_config_revisions(revision_id, terrarium_id, label, payload_hash)'
  ),
  sensor_calibration_revision_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_calibration_revision_evidence ON sensor_calibration_revisions(revision_id, terrarium_id, label, payload_hash)'
  ),
  sensor_event_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_event_evidence ON sensor_events(producer_id, generation_id, sequence, payload_hash, event_type)'
  ),
  sensor_events_event_rowid: normalizeSql(
    'CREATE UNIQUE INDEX sensor_events_event_rowid ON sensor_events(event_rowid)'
  ),
  sensor_activation_authorization_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_activation_authorization_evidence ON sensor_activation_authorizations(activation_id, artifact_sha256)'
  ),
  sensor_activation_transition_evidence: normalizeSql(
    'CREATE UNIQUE INDEX sensor_activation_transition_evidence ON sensor_activation_transitions(activation_id, receipt_sha256)'
  ),
  sensor_migration_checkpoint_artifact_identity: normalizeSql(
    'CREATE UNIQUE INDEX sensor_migration_checkpoint_artifact_identity ON sensor_migration_checkpoints(operation_id, phase, snapshot_sha256, dry_run_id, mapping_manifest_sha256)'
  ),
  sensor_migration_checkpoints_checkpoint_rowid: normalizeSql(
    'CREATE UNIQUE INDEX sensor_migration_checkpoints_checkpoint_rowid ON sensor_migration_checkpoints(checkpoint_rowid)'
  ),
  sensor_assignment_one_unresolved_node: normalizeSql(
    "CREATE UNIQUE INDEX sensor_assignment_one_unresolved_node ON sensor_assignment_operations(node_id) WHERE phase IN ('requested','published','acknowledged','switched')"
  ),
  sensor_assignment_scope_reservation_operation: normalizeSql(
    'CREATE INDEX sensor_assignment_scope_reservation_operation ON sensor_assignment_scope_reservations(operation_id)'
  ),
  sensor_logical_series_scope: normalizeSql(
    'CREATE UNIQUE INDEX sensor_logical_series_scope ON sensor_logical_series(terrarium_id, recorded_label)'
  ),
  sensor_logical_series_lookup: normalizeSql(
    'CREATE INDEX sensor_logical_series_lookup ON sensor_logical_series(terrarium_id, name)'
  )
});

const EXPECTED_DLA_OBJECTS = (() => {
  const map = new Map();
  for (const [name, sql] of Object.entries(DLA_TABLE_STATEMENTS)) {
    map.set(name, sql);
  }
  for (const [name, sql] of Object.entries(DLA_TRIGGER_STATEMENTS)) {
    map.set(name, sql);
  }
  for (const [name, sql] of Object.entries(DLA_INDEX_STATEMENTS)) {
    map.set(name, sql);
  }
  return map;
})();

module.exports = {
  normalizeSql,
  DLA_TABLE_STATEMENTS,
  DLA_TRIGGER_STATEMENTS,
  DLA_INDEX_STATEMENTS,
  EXPECTED_DLA_OBJECTS
};
