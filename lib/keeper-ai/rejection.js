'use strict';

const { ERROR_CODES } = require('./constants');

const REJECTION_STAGES = Object.freeze([
  'provider_output',
  'schema',
  'citation',
  'quantity',
  'policy'
]);

const REJECTION_REASONS = Object.freeze([
  'OUTPUT_TRUNCATED',
  'INVALID_OUTPUT_JSON',
  'INVALID_OUTPUT_PARTS',
  'INVALID_OUTPUT_USAGE',
  'INVALID_SCHEMA',
  'UNKNOWN_CITATION',
  'UNSUPPORTED_QUANTITY',
  'POLICY_BOUNDARY'
]);

const ALLOWED_REJECTIONS = Object.freeze(new Set([
  'provider_output:OUTPUT_TRUNCATED',
  'provider_output:INVALID_OUTPUT_JSON',
  'provider_output:INVALID_OUTPUT_PARTS',
  'provider_output:INVALID_OUTPUT_USAGE',
  'schema:INVALID_SCHEMA',
  'citation:UNKNOWN_CITATION',
  'quantity:UNSUPPORTED_QUANTITY',
  'policy:POLICY_BOUNDARY'
]));

const AUTH_CODES = Object.freeze(new Set([
  ERROR_CODES.AUTH_REQUIRED,
  ERROR_CODES.FORBIDDEN,
  ERROR_CODES.TERRARIUM_REQUIRED,
  'RESTORE_BLOCKED',
  ERROR_CODES.SNAPSHOT_MISMATCH
]));

// Only 3 legacy response validation error codes may ever serialize a rejection tag:
const REJECTION_ALLOWED_CODES = Object.freeze(new Set([
  ERROR_CODES.INVALID_RESPONSE,
  ERROR_CODES.INVALID_EVIDENCE_CITATION,
  ERROR_CODES.SAFETY_POLICY_VIOLATION
]));

function createRejection(stage, reason) {
  if (typeof stage !== 'string' || typeof reason !== 'string') return null;
  const key = `${stage}:${reason}`;
  if (!ALLOWED_REJECTIONS.has(key)) return null;
  return Object.freeze({ stage, reason });
}

function attachRejection(error, stage, reason) {
  const rejection = createRejection(stage, reason);
  if (rejection && error && typeof error === 'object' && !Array.isArray(error)) {
    error.rejection = rejection;
  }
  return error;
}

function isAuthError(code, status) {
  return status === 401 || status === 403 || AUTH_CODES.has(code);
}

function defaultRejectionForCode(code) {
  if (code === ERROR_CODES.INVALID_EVIDENCE_CITATION) {
    return { stage: 'citation', reason: 'UNKNOWN_CITATION' };
  }
  if (code === ERROR_CODES.SAFETY_POLICY_VIOLATION) {
    return { stage: 'policy', reason: 'POLICY_BOUNDARY' };
  }
  if (code === ERROR_CODES.INVALID_RESPONSE) {
    return { stage: 'schema', reason: 'INVALID_SCHEMA' };
  }
  return null;
}

function serializeRejection(error) {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  if (typeof error.code !== 'string' || !REJECTION_ALLOWED_CODES.has(error.code)) return null;
  if (error.status === 401 || error.status === 403 || error.status === 409) return null;

  const explicit = error.rejection;
  if (explicit && typeof explicit === 'object' && !Array.isArray(explicit)) {
    const s = explicit.stage;
    const r = explicit.reason;
    if (typeof s === 'string' && typeof r === 'string') {
      const key = `${s}:${r}`;
      if (ALLOWED_REJECTIONS.has(key)) {
        return { stage: s, reason: r };
      }
    }
  }

  return defaultRejectionForCode(error.code);
}

module.exports = {
  REJECTION_STAGES,
  REJECTION_REASONS,
  ALLOWED_REJECTIONS,
  createRejection,
  attachRejection,
  isAuthError,
  serializeRejection,
  defaultRejectionForCode
};
