'use strict';

const { createGenericValidationError } = require('./errors');

// These are final-state predicates, not a replay of INSERT triggers against an
// already-terminal operation. In particular, later operations may retire a new
// generation and replace the node map without invalidating earlier evidence.
function checkPointerBindings(db) {
  for (const prefix of ['old', 'new']) {
    const bad = db.prepare(`SELECT e.operation_id FROM sensor_assignment_entries e
      JOIN sensor_assignment_operations o USING(operation_id)
      WHERE e.${prefix}_producer_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM sensor_producers p
        JOIN sensor_generations g ON g.producer_id=p.producer_id
        JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id
        JOIN sensor_config_revisions c ON c.revision_id=r.config_revision_id
        JOIN sensor_calibration_revisions a ON a.revision_id=r.calibration_revision_id
        WHERE p.producer_id=e.${prefix}_producer_id AND p.node_id=o.node_id
          AND p.terrarium_id=e.terrarium AND p.label=e.label
          AND g.generation_id=e.${prefix}_generation_id AND g.terrarium_id=e.terrarium AND g.label=e.label
          AND g.fence=e.${prefix}_fence AND g.purpose=e.${prefix}_purpose
          AND r.config_revision_id=e.${prefix}_config_revision_id AND c.payload_hash=e.${prefix}_config_hash
          AND c.terrarium_id=e.terrarium AND c.label=e.label
          AND r.calibration_revision_id=e.${prefix}_calibration_revision_id AND a.payload_hash=e.${prefix}_calibration_hash
          AND a.terrarium_id=e.terrarium AND a.label=e.label
      ) LIMIT 1`).safeIntegers(true).get();
    if (bad) {
      throw createGenericValidationError({ check: 'assignment_pointer_bindings', table: 'sensor_assignment_entries' });
    }
  }
}

const STATE_PREDICATES = Object.freeze([
  `SELECT 1 FROM sensor_assignment_operations o WHERE NOT EXISTS (
    SELECT 1 FROM sensor_assignment_requests r WHERE r.operation_id=o.operation_id AND r.node_id=o.node_id
    AND r.result='transition' AND r.transition_operation_id=o.operation_id) LIMIT 1`,
  `SELECT 1 FROM sensor_assignment_operations o WHERE NOT EXISTS (
    SELECT 1 FROM sensor_assignment_state_events e WHERE e.operation_id=o.operation_id AND e.ordinal=1
    AND e.event_type='requested' AND e.from_phase IS NULL AND e.to_phase='requested' AND e.occurred_at_ms=o.requested_at_ms)
    OR NOT EXISTS (SELECT 1 FROM sensor_assignment_state_events e WHERE e.operation_id=o.operation_id
    AND e.ordinal=(SELECT MAX(ordinal) FROM sensor_assignment_state_events WHERE operation_id=o.operation_id)
    AND e.to_phase=o.phase AND e.occurred_at_ms=o.state_changed_at_ms)
    OR o.state_changed_at_ms IS NOT CASE o.phase WHEN 'committed' THEN o.committed_at_ms WHEN 'cancelled' THEN o.cancelled_at_ms END
    LIMIT 1`,
  `WITH history AS (SELECT e.*, LAG(to_phase) OVER w AS previous_phase,
    LAG(ordinal) OVER w AS previous_ordinal, LAG(occurred_at_ms) OVER w AS previous_time,
    LAG(event_type) OVER w AS previous_type, LAG(blocked_code) OVER w AS previous_block
    FROM sensor_assignment_state_events e WINDOW w AS (PARTITION BY operation_id ORDER BY ordinal))
    SELECT 1 FROM history WHERE ordinal>1 AND (ordinal<>previous_ordinal+1 OR from_phase IS NOT previous_phase
    OR occurred_at_ms<previous_time OR previous_phase IN ('committed','cancelled')
    OR CASE event_type
      WHEN 'blocked' THEN NOT (to_phase=from_phase AND previous_type<>'blocked')
      WHEN 'cleared' THEN NOT (to_phase=from_phase AND previous_type='blocked' AND blocked_code=previous_block)
      ELSE NOT (previous_type<>'blocked' AND event_type=to_phase AND
        ((from_phase='requested' AND to_phase IN ('published','cancelled')) OR
        (from_phase='published' AND to_phase='acknowledged') OR (from_phase='acknowledged' AND to_phase='switched') OR
        (from_phase='switched' AND to_phase='committed'))) END) LIMIT 1`,
  `SELECT 1 FROM sensor_assignment_state_events e JOIN sensor_assignment_operations o USING(operation_id)
    WHERE e.event_type NOT IN ('blocked','cleared') AND e.occurred_at_ms IS NOT
    CASE e.event_type WHEN 'requested' THEN o.requested_at_ms WHEN 'published' THEN o.published_at_ms
    WHEN 'acknowledged' THEN o.acknowledged_at_ms WHEN 'switched' THEN o.switched_at_ms
    WHEN 'committed' THEN o.committed_at_ms WHEN 'cancelled' THEN o.cancelled_at_ms END LIMIT 1`,
  `SELECT 1 FROM sensor_assignment_scope_reservations LIMIT 1`,
  `SELECT 1 FROM sensor_assignment_entries e JOIN sensor_assignment_operations o USING(operation_id)
    JOIN sensor_generations g ON (o.phase='cancelled' AND e.kind IN ('added','replaced')
      AND g.producer_id=e.new_producer_id AND g.generation_id=e.new_generation_id)
      OR (o.phase='committed' AND e.kind IN ('removed','replaced')
      AND g.producer_id=e.old_producer_id AND g.generation_id=e.old_generation_id)
    WHERE g.state<>'retired' LIMIT 1`
]);

function checkOperationState(db) {
  for (const sql of STATE_PREDICATES) {
    if (db.prepare(sql).safeIntegers(true).get()) {
      throw createGenericValidationError({ check: 'assignment_state_projection', table: 'sensor_assignment_operations' });
    }
  }
}

module.exports = { checkPointerBindings, checkOperationState };
