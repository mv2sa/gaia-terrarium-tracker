'use strict';

const {
  RECOVERY_EPOCH_PHASES
} = require('./schema');
const {
  ERROR_CODES,
  createR1Error
} = require('./errors');
const {
  assertTailReadiness
} = require('./seals');

const FORWARD_TRANSITIONS = Object.freeze({
  materialized: 'prepared',
  prepared: 'staged',
  staged: 'activated',
  activated: 'ready'
});

function unwrapDb(dbOrHandle) {
  if (!dbOrHandle) return null;
  if (typeof dbOrHandle.prepare === 'function') return dbOrHandle;
  if (dbOrHandle.r1 && typeof dbOrHandle.r1.prepare === 'function') return dbOrHandle.r1;
  if (dbOrHandle.db && typeof dbOrHandle.db.prepare === 'function') return dbOrHandle.db;
  return null;
}

function getRecoveryEpoch(dbOrR1) {
  const db = unwrapDb(dbOrR1);
  if (!db) {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to getRecoveryEpoch.', 400);
  }

  const row = db.prepare('SELECT epoch_id, phase, updated_at_ms FROM sensor_recovery_epoch WHERE epoch_id = 1').get();
  return row ? Object.freeze({ ...row }) : null;
}

function initRecoveryEpoch(dbOrR1, { phase = 'materialized', now = Date.now } = {}) {
  const db = unwrapDb(dbOrR1);
  if (!db) {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to initRecoveryEpoch.', 400);
  }

  if (phase !== 'materialized') {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Initial recovery epoch phase must be materialized, got: ${phase}`,
      400
    );
  }

  const current = getRecoveryEpoch(db);
  if (current) {
    return current;
  }

  const ts = typeof now === 'function' ? now() : Number(now);
  db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run(phase, ts);
  return getRecoveryEpoch(db);
}

function transitionRecoveryEpoch(dbOrR1, targetPhase, options = {}) {
  const db = unwrapDb(dbOrR1);
  if (!db) {
    throw createR1Error(ERROR_CODES.R1_EPOCH_INVALID, 'Database handle must be provided to transitionRecoveryEpoch.', 400);
  }

  if (!RECOVERY_EPOCH_PHASES.includes(targetPhase)) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Invalid recovery epoch target phase: ${targetPhase}`,
      400
    );
  }

  const current = getRecoveryEpoch(db);
  if (!current) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      'Recovery epoch is not initialized.',
      400
    );
  }

  if (current.phase === targetPhase) {
    return current;
  }

  const allowedNext = FORWARD_TRANSITIONS[current.phase];
  if (allowedNext !== targetPhase) {
    throw createR1Error(
      ERROR_CODES.R1_EPOCH_INVALID,
      `Invalid forward transition from ${current.phase} to ${targetPhase}; expected ${allowedNext || 'none (terminal)'}`,
      409
    );
  }

  if (targetPhase === 'ready') {
    assertTailReadiness(db, options);
  }

  const ts = typeof options.now === 'function' ? options.now() : (options.now !== undefined ? Number(options.now) : Date.now());

  db.prepare('UPDATE sensor_recovery_epoch SET phase = ?, updated_at_ms = ? WHERE epoch_id = 1').run(targetPhase, ts);

  return getRecoveryEpoch(db);
}

module.exports = {
  FORWARD_TRANSITIONS,
  getRecoveryEpoch,
  initRecoveryEpoch,
  transitionRecoveryEpoch
};
