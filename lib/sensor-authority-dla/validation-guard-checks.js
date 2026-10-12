'use strict';

const { createGenericValidationError } = require('./errors');
const { checkPointerBindings } = require('./validation-guard-state');

function checkDdlPk(db, table, cols) {
  const colList = cols.join(', ');
  const sql = `SELECT ${colList}, COUNT(*) AS cnt FROM ${table} GROUP BY ${colList} HAVING cnt > 1 LIMIT 1`;
  const dup = db.prepare(sql).safeIntegers(true).get();
  if (dup) {
    throw createGenericValidationError({
      check: `${table}_pk_unique`,
      table,
      message: `Duplicate primary key found in ${table}`
    });
  }
}

function checkDdlCheck(db, table, whereClause, checkName) {
  const sql = `SELECT 1 FROM ${table} WHERE (${whereClause}) IS NOT TRUE LIMIT 1`;
  const violation = db.prepare(sql).safeIntegers(true).get();
  if (violation) {
    throw createGenericValidationError({
      check: checkName,
      table,
      message: `CHECK constraint violation in ${table}: ${checkName}`
    });
  }
}

function checkOperationInsertGuard(db) {
  const stmt = db.prepare(
    "SELECT o.operation_id, o.node_id, o.phase, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_requests r WHERE r.operation_id=o.operation_id AND r.node_id=o.node_id) AS has_req, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.operation_id=o.operation_id) AS has_entries " +
    "FROM sensor_assignment_operations o"
  ).safeIntegers(true);

  for (const op of stmt.iterate()) {
    if (!op.has_req || !op.has_entries) {
      throw createGenericValidationError({
        check: 'sensor_assignment_operation_insert_guard',
        table: 'sensor_assignment_operations',
        message: 'Assignment operation missing required request or entries',
        ids: { operationId: op.operation_id }
      });
    }
  }
  checkPointerBindings(db);
}

function checkCommittedOperationPrerequisites(db) {
  const stmt = db.prepare(
    "SELECT o.operation_id, o.node_id, o.desired_hash, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_publications p WHERE p.operation_id=o.operation_id) AS has_pub, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_artifacts a WHERE a.operation_id=o.operation_id) AS has_art, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_receipts r WHERE r.operation_id=o.operation_id) AS has_rec, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_node_maps m WHERE m.node_id=o.node_id) AS has_map " +
    "FROM sensor_assignment_operations o WHERE o.phase='committed'"
  ).safeIntegers(true);

  for (const op of stmt.iterate()) {
    if (!op.has_pub || !op.has_art || !op.has_rec || !op.has_map) {
      throw createGenericValidationError({
        check: 'sensor_assignment_operation_phase_prerequisites',
        table: 'sensor_assignment_operations',
        message: 'Committed assignment operation missing required transition prerequisites',
        ids: { operationId: op.operation_id }
      });
    }
  }
}

function checkArtifactValidateGuard(db) {
  const stmt = db.prepare(
    "SELECT a.operation_id, o.phase FROM sensor_assignment_artifacts a " +
    "LEFT JOIN sensor_assignment_operations o ON o.operation_id = a.operation_id"
  ).safeIntegers(true);

  for (const art of stmt.iterate()) {
    if (!art.phase || art.phase === 'cancelled') {
      throw createGenericValidationError({
        check: 'sensor_assignment_artifact_validate',
        table: 'sensor_assignment_artifacts',
        message: 'Artifact references missing or cancelled operation',
        ids: { operationId: art.operation_id }
      });
    }
  }
}

function checkNodeMapCommitGuard(db) {
  const stmt = db.prepare(
    "SELECT m.node_id, m.node_version, m.map_hash, " +
    "EXISTS(SELECT 1 FROM sensor_assignment_operations o WHERE o.node_id=m.node_id AND o.desired_hash=m.node_version AND o.committed_at_ms=m.updated_at_ms AND o.phase='committed') AS op_committed " +
    "FROM sensor_assignment_node_maps m"
  ).safeIntegers(true);

  for (const map of stmt.iterate()) {
    if (!map.op_committed || map.map_hash !== map.node_version) {
      // If node map was seeded at initial migration (user_version 7/8), check if it matches initial state
      const hasAnyOp = db.prepare("SELECT 1 FROM sensor_assignment_operations WHERE node_id=? AND phase='committed' LIMIT 1").get(map.node_id);
      if (hasAnyOp || map.map_hash !== map.node_version) {
        throw createGenericValidationError({
          check: 'sensor_assignment_node_map_commit_guard',
          table: 'sensor_assignment_node_maps',
          message: 'Node map commit prerequisite not satisfied by committed operation'
        });
      }
    }
  }
}

function checkPurposeRequestsInsertGuard(db) {
  const stmt = db.prepare(
    "SELECT r.operation_id, r.series_id, s.status, s.purpose_version AS cur_ver " +
    "FROM sensor_logical_purpose_requests r " +
    "LEFT JOIN sensor_logical_series s ON s.series_id = r.series_id"
  ).safeIntegers(true);

  for (const r of stmt.iterate()) {
    if (!r.status || r.status === 'staged') {
      throw createGenericValidationError({
        check: 'sensor_logical_purpose_requests_insert_guard',
        table: 'sensor_logical_purpose_requests',
        message: 'Purpose request references missing or staged series',
        ids: { operationId: r.operation_id, seriesId: r.series_id }
      });
    }
  }
}

function checkPurposeEventsInsertGuard(db) {
  const stmt = db.prepare(
    "SELECT e.event_id, e.operation_id, e.series_id, " +
    "EXISTS(SELECT 1 FROM sensor_logical_purpose_requests r WHERE r.operation_id=e.operation_id AND r.series_id=e.series_id AND r.result='updated') AS has_req " +
    "FROM sensor_logical_purpose_events e"
  ).safeIntegers(true);

  for (const evt of stmt.iterate()) {
    if (!evt.has_req) {
      throw createGenericValidationError({
        check: 'sensor_logical_purpose_events_insert_guard',
        table: 'sensor_logical_purpose_events',
        message: 'Purpose event missing matching updated purpose request',
        ids: { eventId: evt.event_id, operationId: evt.operation_id }
      });
    }
  }
}

module.exports = {
  checkDdlPk,
  checkDdlCheck,
  checkOperationInsertGuard,
  checkCommittedOperationPrerequisites,
  checkArtifactValidateGuard,
  checkNodeMapCommitGuard,
  checkPurposeRequestsInsertGuard,
  checkPurposeEventsInsertGuard
};
