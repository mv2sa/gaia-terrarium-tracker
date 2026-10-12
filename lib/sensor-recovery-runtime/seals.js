'use strict';

const {
  ERROR_CODES,
  createR1Error
} = require('./errors');

function unwrapDb(dbOrHandle) {
  if (!dbOrHandle) return null;
  if (typeof dbOrHandle.prepare === 'function') return dbOrHandle;
  if (dbOrHandle.r1 && typeof dbOrHandle.r1.prepare === 'function') return dbOrHandle.r1;
  if (dbOrHandle.dla && typeof dbOrHandle.dla.prepare === 'function') return dbOrHandle.dla;
  if (dbOrHandle.db && typeof dbOrHandle.db.prepare === 'function') return dbOrHandle.db;
  return null;
}

function tableExists(db, tableName) {
  const row = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(tableName);
  return Boolean(row);
}

function checkWatermark(targetDb, tableName, producerId, generationId) {
  if (targetDb && tableExists(targetDb, tableName)) {
    const row = targetDb.prepare(
      `SELECT final_sequence FROM ${tableName} WHERE producer_id = ? AND generation_id = ?`
    ).get(producerId, generationId);
    if (row && typeof row.final_sequence === 'number') {
      return row.final_sequence;
    }
  }
  return undefined;
}

function resolveHistoricalSeal(dbOrR1, coords) {
  const db = unwrapDb(dbOrR1);
  if (!db) {
    throw createR1Error(ERROR_CODES.R1_SEAL_NOT_FOUND, 'Database handle must be provided to resolveHistoricalSeal.', 400);
  }

  const producerId = coords?.producer_id ?? coords?.producerId;
  const generationId = coords?.generation_id ?? coords?.generationId;

  if (typeof producerId !== 'string' || !producerId || typeof generationId !== 'string' || !generationId) {
    throw createR1Error(ERROR_CODES.R1_SEAL_NOT_FOUND, 'producer_id and generation_id must be non-empty strings.', 400);
  }

  let oldWatermark = checkWatermark(db, 'sensor_activation_old_watermarks', producerId, generationId);
  if (oldWatermark === undefined && db.dla) {
    oldWatermark = checkWatermark(db.dla, 'sensor_activation_old_watermarks', producerId, generationId);
  }

  let closingWatermark = checkWatermark(db, 'sensor_assignment_closing_watermarks', producerId, generationId);
  if (closingWatermark === undefined && db.dla) {
    closingWatermark = checkWatermark(db.dla, 'sensor_assignment_closing_watermarks', producerId, generationId);
  }

  if (oldWatermark !== undefined && closingWatermark !== undefined) {
    if (oldWatermark !== closingWatermark) {
      throw createR1Error(
        ERROR_CODES.R1_SEAL_MISMATCH,
        `Historical seal mismatch for ${producerId}/${generationId}: activation watermark (${oldWatermark}) !== assignment closing watermark (${closingWatermark})`,
        409
      );
    }
    return Object.freeze({
      producer_id: producerId,
      generation_id: generationId,
      final_sequence: oldWatermark,
      source: 'both',
      valueOf() {
        return this.final_sequence;
      }
    });
  }

  if (oldWatermark !== undefined) {
    return Object.freeze({
      producer_id: producerId,
      generation_id: generationId,
      final_sequence: oldWatermark,
      source: 'sensor_activation_old_watermarks',
      valueOf() {
        return this.final_sequence;
      }
    });
  }

  if (closingWatermark !== undefined) {
    return Object.freeze({
      producer_id: producerId,
      generation_id: generationId,
      final_sequence: closingWatermark,
      source: 'sensor_assignment_closing_watermarks',
      valueOf() {
        return this.final_sequence;
      }
    });
  }

  throw createR1Error(
    ERROR_CODES.R1_SEAL_NOT_FOUND,
    `Historical seal not found for ${producerId}/${generationId}`,
    404
  );
}

function mergeIntervals(covered, finalSeq) {
  if (finalSeq === 0) return { merged: [], missing: [] };

  const valid = [];
  for (const [start, end] of covered) {
    if (end < 1 || start > finalSeq) continue;
    valid.push([Math.max(1, start), Math.min(finalSeq, end)]);
  }

  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged = [];
  for (const [start, end] of valid) {
    if (!merged.length) {
      merged.push([start, end]);
    } else {
      const prev = merged[merged.length - 1];
      if (start <= prev[1] + 1) {
        prev[1] = Math.max(prev[1], end);
      } else {
        merged.push([start, end]);
      }
    }
  }

  const missing = [];
  let cursor = 1;
  for (const [start, end] of merged) {
    if (cursor < start) {
      missing.push(Object.freeze({
        start: cursor,
        end: start - 1,
        length: start - cursor,
        start_sequence: cursor,
        end_sequence: start - 1
      }));
    }
    cursor = end + 1;
  }
  if (cursor <= finalSeq) {
    missing.push(Object.freeze({
      start: cursor,
      end: finalSeq,
      length: finalSeq - cursor + 1,
      start_sequence: cursor,
      end_sequence: finalSeq
    }));
  }

  return { merged, missing };
}

function computeTailCoverage(dbOrR1, target, sealFinal) {
  const db = unwrapDb(dbOrR1);
  if (!db) {
    throw createR1Error(ERROR_CODES.R1_TAIL_INCOMPLETE, 'Database handle must be provided to computeTailCoverage.', 400);
  }

  let finalSeq;
  if (typeof sealFinal === 'number') {
    finalSeq = sealFinal;
  } else if (sealFinal && typeof sealFinal === 'object') {
    finalSeq = sealFinal.final_sequence ?? sealFinal.finalSequence;
  }

  if (typeof finalSeq !== 'number' || !Number.isSafeInteger(finalSeq) || finalSeq < 0) {
    throw createR1Error(ERROR_CODES.R1_TAIL_INCOMPLETE, 'sealFinal must be a non-negative safe integer.', 400);
  }

  let producerId = target?.producer_id ?? target?.producerId;
  let generationId = target?.generation_id ?? target?.generationId;
  if (typeof target === 'string') {
    generationId = target;
  }

  if (!producerId && generationId) {
    const row = db.prepare('SELECT producer_id FROM sensor_generations WHERE generation_id = ?').get(generationId);
    if (row) producerId = row.producer_id;
  }

  if (typeof producerId !== 'string' || !producerId || typeof generationId !== 'string' || !generationId) {
    throw createR1Error(
      ERROR_CODES.R1_TAIL_INCOMPLETE,
      'producer_id and generation_id are required to compute tail coverage.',
      400
    );
  }

  const eventRows = db.prepare(
    'SELECT sequence FROM sensor_events WHERE producer_id = ? AND generation_id = ? AND sequence >= 1 AND sequence <= ? ORDER BY sequence'
  ).all(producerId, generationId, finalSeq);

  const gapRows = db.prepare(
    'SELECT sequence, range_end FROM sensor_gap_markers WHERE producer_id = ? AND generation_id = ? ORDER BY sequence'
  ).all(producerId, generationId);

  const excessRow = db.prepare(
    'SELECT count(*) AS c FROM sensor_events WHERE producer_id = ? AND generation_id = ? AND sequence > ?'
  ).get(producerId, generationId, finalSeq);
  const excessCount = excessRow.c;

  const covered = [];
  for (const e of eventRows) {
    covered.push([e.sequence, e.sequence]);
  }
  for (const g of gapRows) {
    covered.push([g.sequence, g.range_end]);
  }

  const { merged, missing } = mergeIntervals(covered, finalSeq);

  let coveredCount = 0;
  for (const [start, end] of merged) {
    coveredCount += (end - start + 1);
  }

  let missingCount = 0;
  for (const m of missing) {
    missingCount += m.length;
  }

  const complete = missing.length === 0 && excessCount === 0;

  return Object.freeze({
    complete,
    producer_id: producerId,
    generation_id: generationId,
    final_sequence: finalSeq,
    event_count: eventRows.length,
    gap_marker_count: gapRows.length,
    covered_count: coveredCount,
    missing_count: missingCount,
    excess_count: excessCount,
    missing_intervals: Object.freeze(missing)
  });
}

function assertTailReadiness(dbOrR1, options = {}) {
  const db = unwrapDb(dbOrR1);
  if (!db) {
    throw createR1Error(ERROR_CODES.R1_TAIL_INCOMPLETE, 'Database handle must be provided to assertTailReadiness.', 400);
  }

  const seals = [];
  if (tableExists(db, 'sensor_recovery_tail_seals')) {
    const rows = db.prepare(
      'SELECT producer_id, generation_id, terrarium_id, label, final_sequence FROM sensor_recovery_tail_seals'
    ).all();
    seals.push(...rows);
  }

  if (Array.isArray(options.seals)) {
    seals.push(...options.seals);
  } else if (Array.isArray(options.tailSeals)) {
    seals.push(...options.tailSeals);
  }

  if (seals.length === 0 && options.requireSeals) {
    throw createR1Error(ERROR_CODES.R1_TAIL_INCOMPLETE, 'No tail seals found to verify readiness.', 400);
  }

  const failures = [];
  for (const seal of seals) {
    const coverage = computeTailCoverage(db, seal, seal.final_sequence);
    if (!coverage.complete) {
      failures.push(coverage);
    }
  }

  if (failures.length > 0) {
    const msg = failures
      .map(f => `${f.producer_id}/${f.generation_id}: missing [${f.missing_intervals.map(i => `${i.start}-${i.end}`).join(', ')}]${f.excess_count ? ` (excess ${f.excess_count})` : ''}`)
      .join('; ');
    const err = createR1Error(
      ERROR_CODES.R1_TAIL_INCOMPLETE,
      `Refusing transition to ready: incomplete tail coverage for ${msg}`,
      409
    );
    err.failures = failures;
    throw err;
  }

  return true;
}

module.exports = {
  resolveHistoricalSeal,
  computeTailCoverage,
  assertTailReadiness
};
