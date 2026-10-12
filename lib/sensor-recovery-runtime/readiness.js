'use strict';

const { getRecoveryEpoch } = require('./epoch');
const { computeTailCoverage } = require('./seals');
const { ERROR_CODES, createR1Error } = require('./errors');
const { assertPrefixEvidenceComplete, assertActivationComplete } = require('./ledger');

function recoveryReadiness(dbOrR1, { isolatedLoopback = false } = {}) {
  if (!dbOrR1 || typeof dbOrR1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to recoveryReadiness.', 400);
  }

  const epoch = getRecoveryEpoch(dbOrR1);
  if (!epoch) {
    return Object.freeze({
      ready: false,
      phase: 'uninitialized',
      status: 503,
      message: 'Service Unavailable: Recovery Runtime uninitialized.'
    });
  }

  if (epoch.phase === 'ready') {
    try {
      assertActivationComplete(dbOrR1, { isolatedLoopback });
      assertPrefixEvidenceComplete(dbOrR1);
      const logical = dbOrR1.prepare('SELECT dla_sha256,r1_sha256 FROM sensor_recovery_logical_evidence WHERE singleton=1').get();
      if (!logical || logical.dla_sha256 !== logical.r1_sha256) throw new Error('durable logical metadata parity evidence missing or invalid');
      const tail = recoveryTailReport(dbOrR1, { isolatedLoopback });
      if (!tail.complete) throw new Error('tail or retained-prefix evidence incomplete');
    } catch (error) {
      return Object.freeze({
        ready: false,
        phase: 'ready',
        status: 503,
        message: `Service Unavailable: Recovery Runtime READY proof invalid: ${error.message}`
      });
    }
    return Object.freeze({
      ready: true,
      phase: 'ready',
      status: 200,
      message: 'Recovery Runtime ready.'
    });
  }

  return Object.freeze({
    ready: false,
    phase: epoch.phase,
    status: 503,
    message: `Service Unavailable: Recovery Runtime in phase '${epoch.phase}'.`
  });
}

function tableExists(db, tableName) {
  const row = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(tableName);
  return Boolean(row);
}

// Itemizes, per attested tail seal, the exact missing sequence intervals and any excess rows beyond
// the seal. Used by the CLI and admission plane to explain why readiness is blocked; it never
// mutates state and never synthesizes coverage.
function recoveryTailReport(dbOrR1, { isolatedLoopback = false } = {}) {
  if (!dbOrR1 || typeof dbOrR1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to recoveryTailReport.', 400);
  }
  if (!tableExists(dbOrR1, 'sensor_recovery_tail_seals')) {
    return Object.freeze({ complete: false, seals: Object.freeze([]) });
  }

  const seals = dbOrR1.prepare(
    'SELECT producer_id, generation_id, terrarium_id, label, final_sequence FROM sensor_recovery_tail_seals ORDER BY producer_id, generation_id'
  ).all();

  let complete = seals.length > 0;
  const reports = seals.map(seal => {
    const coverage = computeTailCoverage(dbOrR1, seal, seal.final_sequence);
    if (!coverage.complete) complete = false;
    return Object.freeze({
      producer_id: seal.producer_id,
      generation_id: seal.generation_id,
      final_sequence: seal.final_sequence,
      complete: coverage.complete,
      missing_intervals: coverage.missing_intervals,
      missing_count: coverage.missing_count,
      excess_count: coverage.excess_count
    });
  });

  const missingPrefix = dbOrR1.prepare(
    'SELECT e.producer_id,e.generation_id,e.sequence FROM sensor_recovery_prefix_expected e LEFT JOIN sensor_recovery_prefix_evidence p ON p.producer_id=e.producer_id AND p.generation_id=e.generation_id AND p.sequence=e.sequence AND p.payload_hash=e.payload_hash AND p.event_type=e.event_type WHERE p.sequence IS NULL ORDER BY e.producer_id,e.generation_id,e.sequence'
  ).all();
  const prefixExpected = dbOrR1.prepare('SELECT count(*) c FROM sensor_recovery_prefix_expected').get().c;
  const prefixProven = dbOrR1.prepare('SELECT count(*) c FROM sensor_recovery_prefix_evidence').get().c;
  const prefixComplete = prefixExpected === prefixProven && missingPrefix.length === 0;
  let activationComplete = false;
  try { assertActivationComplete(dbOrR1, { isolatedLoopback }); activationComplete = true; } catch (_) { activationComplete = false; }
  const logical = dbOrR1.prepare('SELECT dla_sha256,r1_sha256 FROM sensor_recovery_logical_evidence WHERE singleton=1').get();
  const logicalMetadataVerified = Boolean(logical && logical.dla_sha256 === logical.r1_sha256);
  complete = complete && prefixComplete && activationComplete && logicalMetadataVerified;
  return Object.freeze({
    complete,
    seals: Object.freeze(reports),
    prefix: Object.freeze({ expected: prefixExpected, verified: prefixProven, complete: prefixComplete, missing: Object.freeze(missingPrefix.slice(0, 100)) }),
    activation_complete: activationComplete,
    logical_metadata_verified: logicalMetadataVerified
  });
}

module.exports = {
  recoveryReadiness,
  recoveryTailReport
};
