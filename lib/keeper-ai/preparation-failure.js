'use strict';

const PREPARATION_REASONS = Object.freeze([
  'saved_report_changed',
  'saved_report_missing',
  'saved_report_unavailable',
  'settings_changed',
  'restore_changed',
  'workspace_changed'
]);

const PREPARATION_REASON_SET = Object.freeze(new Set(PREPARATION_REASONS));

function createPreparationFailure(reason) {
  if (typeof reason !== 'string' || !PREPARATION_REASON_SET.has(reason)) {
    return null;
  }
  return Object.freeze({ reason });
}

function attachPreparation(error, reason) {
  const prep = createPreparationFailure(reason);
  if (prep && error && typeof error === 'object' && !Array.isArray(error)) {
    error.preparation = prep;
  }
  return error;
}

function serializePreparation(error, status, code) {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const resolvedStatus = Number.isInteger(status) ? status : error.status;
  if (resolvedStatus !== 409) return null;
  const resolvedCode = typeof code === 'string' ? code : error.code;
  if (resolvedCode !== 'SNAPSHOT_MISMATCH') return null;

  const explicit = error.preparation;
  if (!explicit || typeof explicit !== 'object' || Array.isArray(explicit)) return null;

  const reason = explicit.reason;
  if (typeof reason !== 'string' || !PREPARATION_REASON_SET.has(reason)) {
    return null;
  }

  return { reason };
}

module.exports = {
  PREPARATION_REASONS,
  PREPARATION_REASON_SET,
  createPreparationFailure,
  attachPreparation,
  serializePreparation
};
