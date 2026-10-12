'use strict';

const { createGenericValidationError } = require('./errors');

function checkUnresolvedOperations(db) {
  const stmt = db.prepare(
    "SELECT operation_id, phase, blocked_code FROM sensor_assignment_operations " +
    "WHERE phase IN ('requested','published','acknowledged','switched') OR blocked_code IS NOT NULL"
  ).safeIntegers(true);

  for (const op of stmt.iterate()) {
    throw createGenericValidationError({
      check: 'unresolved_operations',
      table: 'sensor_assignment_operations',
      message: 'Unresolved or blocked assignment operation found',
      ids: { operationId: op.operation_id }
    });
  }
}

function checkStagedGenerationsAndSeries(db) {
  const stagedGen = db.prepare(
    "SELECT generation_id FROM sensor_generations WHERE purpose='capture' AND state='staged' LIMIT 1"
  ).safeIntegers(true).get();
  if (stagedGen) {
    throw createGenericValidationError({
      check: 'staged_generations',
      table: 'sensor_generations',
      message: 'Staged capture generation found',
      ids: { generationId: stagedGen.generation_id }
    });
  }

  const stagedSeries = db.prepare(
    "SELECT series_id FROM sensor_logical_series WHERE status='staged' LIMIT 1"
  ).safeIntegers(true).get();
  if (stagedSeries) {
    throw createGenericValidationError({
      check: 'staged_series',
      table: 'sensor_logical_series',
      message: 'Staged series found',
      ids: { seriesId: stagedSeries.series_id }
    });
  }
}

function checkSingleActiveGenerationsAndSeries(db) {
  const activeGen = db.prepare(
    "SELECT terrarium_id, label, COUNT(*) as cnt FROM sensor_generations " +
    "WHERE purpose='capture' AND state='active' GROUP BY terrarium_id, label HAVING cnt > 1 LIMIT 1"
  ).safeIntegers(true).get();
  if (activeGen) {
    throw createGenericValidationError({
      check: 'single_active_generations',
      table: 'sensor_generations',
      message: 'Multiple active capture generations for scope',
      ids: { terrariumId: activeGen.terrarium_id }
    });
  }

  const activeSeries = db.prepare(
    "SELECT terrarium_id, recorded_label, COUNT(*) as cnt FROM sensor_logical_series " +
    "WHERE status='active' GROUP BY terrarium_id, recorded_label HAVING cnt > 1 LIMIT 1"
  ).safeIntegers(true).get();
  if (activeSeries) {
    throw createGenericValidationError({
      check: 'single_active_series',
      table: 'sensor_logical_series',
      message: 'Multiple active series for scope',
      ids: { terrariumId: activeSeries.terrarium_id }
    });
  }
}

function checkWatermarksAndEntries(db) {
  const committedOpsStmt = db.prepare(
    "SELECT operation_id, node_id, desired_hash, committed_at_ms FROM sensor_assignment_operations WHERE phase='committed'"
  ).safeIntegers(true);

  const entryCountStmt = db.prepare(
    "SELECT COUNT(*) as cnt FROM sensor_assignment_entries WHERE operation_id=? AND kind IN ('replaced','removed')"
  ).safeIntegers(true);

  const watermarkCountStmt = db.prepare(
    'SELECT COUNT(*) as cnt FROM sensor_assignment_closing_watermarks WHERE operation_id=?'
  ).safeIntegers(true);

  for (const op of committedOpsStmt.iterate()) {
    const entryCount = Number(entryCountStmt.get(op.operation_id).cnt);
    const watermarkCount = Number(watermarkCountStmt.get(op.operation_id).cnt);

    if (entryCount !== watermarkCount) {
      throw createGenericValidationError({
        check: 'watermark_count',
        table: 'sensor_assignment_closing_watermarks',
        message: `Committed operation watermark count (${watermarkCount}) does not match replaced/removed entries (${entryCount})`,
        ids: { operationId: op.operation_id }
      });
    }
  }

  const watermarkStmt = db.prepare(
    'SELECT w.operation_id, w.entry_ordinal, w.producer_id, w.generation_id, w.terrarium, w.label, ' +
    'w.fence, w.purpose, w.config_revision_id, w.config_hash, w.calibration_revision_id, w.calibration_hash, ' +
    'w.server_max_sequence, w.final_sequence, ' +
    'o.phase AS op_phase, o.blocked_code AS op_blocked_code, ' +
    'e.kind AS entry_kind, e.old_producer_id, e.old_generation_id, e.terrarium AS entry_terrarium, e.label AS entry_label, ' +
    'e.old_fence, e.old_purpose, e.old_config_revision_id, e.old_config_hash, e.old_calibration_revision_id, e.old_calibration_hash ' +
    'FROM sensor_assignment_closing_watermarks w ' +
    'LEFT JOIN sensor_assignment_operations o ON o.operation_id = w.operation_id ' +
    'LEFT JOIN sensor_assignment_entries e ON e.operation_id = w.operation_id AND e.ordinal = w.entry_ordinal'
  ).safeIntegers(true);

  const maxEventSeqStmt = db.prepare(
    'SELECT MAX(sequence) AS max_seq FROM sensor_events WHERE producer_id=? AND generation_id=?'
  ).safeIntegers(true);

  const maxGapSeqStmt = db.prepare(
    'SELECT MAX(range_end) AS max_seq FROM sensor_gap_markers WHERE producer_id=? AND generation_id=?'
  ).safeIntegers(true);

  for (const w of watermarkStmt.iterate()) {
    if (w.op_phase !== 'committed' || w.op_blocked_code !== null) {
      throw createGenericValidationError({
        check: 'watermark_operation_state',
        table: 'sensor_assignment_closing_watermarks',
        message: 'Closing watermark must reference unblocked committed operation',
        ids: { operationId: w.operation_id }
      });
    }

    if (!w.entry_kind || (w.entry_kind !== 'replaced' && w.entry_kind !== 'removed')) {
      throw createGenericValidationError({
        check: 'watermark_entry_kind',
        table: 'sensor_assignment_closing_watermarks',
        message: 'Closing watermark must match replaced or removed entry',
        ids: { operationId: w.operation_id }
      });
    }

    if (
      w.producer_id !== w.old_producer_id ||
      w.generation_id !== w.old_generation_id ||
      w.terrarium !== w.entry_terrarium ||
      w.label !== w.entry_label ||
      Number(w.fence) !== Number(w.old_fence) ||
      w.purpose !== w.old_purpose ||
      w.config_revision_id !== w.old_config_revision_id ||
      w.config_hash !== w.old_config_hash ||
      w.calibration_revision_id !== w.old_calibration_revision_id ||
      w.calibration_hash !== w.old_calibration_hash
    ) {
      throw createGenericValidationError({
        check: 'watermark_lineage_bindings',
        table: 'sensor_assignment_closing_watermarks',
        message: 'Closing watermark lineage bindings mismatch with entry',
        ids: { operationId: w.operation_id, producerId: w.producer_id, generationId: w.generation_id }
      });
    }

    const expectedMax = presentMaximum(maxEventSeqStmt, maxGapSeqStmt, w);

    const serverMax = Number(w.server_max_sequence);
    const finalSeal = Number(w.final_sequence);

    if (serverMax > finalSeal) {
      throw createGenericValidationError({
        check: 'watermark_sequence_bounds',
        table: 'sensor_assignment_closing_watermarks',
        message: 'Watermark sequence mismatch: server_max_sequence exceeds final_sequence',
        ids: { producerId: w.producer_id, generationId: w.generation_id }
      });
    }

    if (expectedMax < serverMax) {
      throw createGenericValidationError({
        check: 'watermark_coverage_incomplete',
        table: 'sensor_assignment_closing_watermarks',
        message: 'Present telemetry coverage is less than watermark recorded server_max_sequence',
        ids: { producerId: w.producer_id, generationId: w.generation_id }
      });
    }

    if (expectedMax > finalSeal) {
      throw createGenericValidationError({
        check: 'watermark_sequence_seal_exceeded',
        table: 'sensor_assignment_closing_watermarks',
        message: 'Present telemetry coverage exceeds watermark final_sequence seal',
        ids: { producerId: w.producer_id, generationId: w.generation_id }
      });
    }
  }
}

function presentMaximum(events, gaps, watermark) {
  const event = events.get(watermark.producer_id, watermark.generation_id);
  const gap = gaps.get(watermark.producer_id, watermark.generation_id);
  return Math.max(Number(event.max_seq || 0), Number(gap.max_seq || 0));
}

function checkPublicationsArtifactsReceipts(db) {
  // Publications
  const pubStmt = db.prepare(
    'SELECT p.operation_id, p.published_at_ms, o.phase, o.published_at_ms AS op_published_at_ms ' +
    'FROM sensor_assignment_publications p ' +
    'LEFT JOIN sensor_assignment_operations o ON o.operation_id = p.operation_id'
  ).safeIntegers(true);

  for (const pub of pubStmt.iterate()) {
    if (!pub.phase || pub.phase === 'cancelled') {
      throw createGenericValidationError({
        check: 'publication_cancelled',
        table: 'sensor_assignment_publications',
        message: 'Publication cannot belong to cancelled operation',
        ids: { operationId: pub.operation_id }
      });
    }
    if (pub.published_at_ms === null || pub.op_published_at_ms === null) {
      throw createGenericValidationError({
        check: 'publication_timestamp',
        table: 'sensor_assignment_publications',
        message: 'Publication requires non-null published timestamp',
        ids: { operationId: pub.operation_id }
      });
    }
  }

  // Receipts
  const recStmt = db.prepare(
    'SELECT r.operation_id, r.accepted_at_ms, o.phase, o.acknowledged_at_ms, o.switched_at_ms ' +
    'FROM sensor_assignment_receipts r ' +
    'LEFT JOIN sensor_assignment_operations o ON o.operation_id = r.operation_id'
  ).safeIntegers(true);

  for (const rec of recStmt.iterate()) {
    if (!rec.phase || rec.phase === 'cancelled') {
      throw createGenericValidationError({
        check: 'receipt_cancelled',
        table: 'sensor_assignment_receipts',
        message: 'Receipt cannot belong to cancelled operation',
        ids: { operationId: rec.operation_id }
      });
    }
    if (rec.acknowledged_at_ms === null) {
      throw createGenericValidationError({
        check: 'receipt_null_acknowledged_at',
        table: 'sensor_assignment_receipts',
        message: 'Receipt operation requires non-null acknowledgedAt timestamp',
        ids: { operationId: rec.operation_id }
      });
    }
    if (rec.switched_at_ms === null || rec.accepted_at_ms === null) {
      throw createGenericValidationError({
        check: 'receipt_timestamp',
        table: 'sensor_assignment_receipts',
        message: 'Receipt requires non-null switched and accepted timestamps',
        ids: { operationId: rec.operation_id }
      });
    }
  }

  // Artifacts
  const artStmt = db.prepare(
    'SELECT a.operation_id, a.created_at_ms, o.phase, o.acknowledged_at_ms AS op_acknowledged_at_ms ' +
    'FROM sensor_assignment_artifacts a ' +
    'LEFT JOIN sensor_assignment_operations o ON o.operation_id = a.operation_id'
  ).safeIntegers(true);

  for (const art of artStmt.iterate()) {
    if (!art.phase || art.phase === 'cancelled') {
      throw createGenericValidationError({
        check: 'artifact_cancelled',
        table: 'sensor_assignment_artifacts',
        message: 'Artifact cannot belong to cancelled operation',
        ids: { operationId: art.operation_id }
      });
    }
    if (art.created_at_ms === null || art.op_acknowledged_at_ms === null) {
      throw createGenericValidationError({
        check: 'artifact_timestamp',
        table: 'sensor_assignment_artifacts',
        message: 'Artifact requires non-null acknowledged timestamp',
        ids: { operationId: art.operation_id }
      });
    }
  }
}

function checkAssignmentScopeReservations(db) {
  const stmt = db.prepare(
    'SELECT r.operation_id, r.terrarium, r.label, o.phase ' +
    'FROM sensor_assignment_scope_reservations r ' +
    'LEFT JOIN sensor_assignment_operations o ON o.operation_id = r.operation_id'
  ).safeIntegers(true);

  const entryCheckStmt = db.prepare(
    "SELECT 1 FROM sensor_assignment_entries WHERE operation_id=? AND terrarium=? AND label=? AND kind='added' LIMIT 1"
  );

  for (const res of stmt.iterate()) {
    if (!res.phase) {
      throw createGenericValidationError({
        check: 'reservation_operation',
        table: 'sensor_assignment_scope_reservations',
        message: 'Scope reservation references missing operation',
        ids: { operationId: res.operation_id }
      });
    }
    const matchingEntry = entryCheckStmt.get(res.operation_id, res.terrarium, res.label);
    if (!matchingEntry) {
      throw createGenericValidationError({
        check: 'reservation_scope_mismatch',
        table: 'sensor_assignment_scope_reservations',
        message: 'Scope reservation does not match added assignment entries',
        ids: { operationId: res.operation_id }
      });
    }
  }
}

function checkAssignmentValidation(db) {
  checkUnresolvedOperations(db);
  checkStagedGenerationsAndSeries(db);
  checkSingleActiveGenerationsAndSeries(db);
  checkWatermarksAndEntries(db);
  checkPublicationsArtifactsReceipts(db);
  checkAssignmentScopeReservations(db);
}

module.exports = {
  checkUnresolvedOperations,
  checkStagedGenerationsAndSeries,
  checkSingleActiveGenerationsAndSeries,
  checkWatermarksAndEntries,
  checkPublicationsArtifactsReceipts,
  checkAssignmentScopeReservations,
  checkAssignmentValidation
};
