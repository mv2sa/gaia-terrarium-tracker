'use strict';

class DlaError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DlaError';
    this.code = code;
    this.details = details;
    if (details && typeof details === 'object') {
      if (details.check !== undefined && this.check === undefined) {
        this.check = details.check;
      }
      if (details.table !== undefined && this.table === undefined) {
        this.table = details.table;
      }
    }
  }
}

const ERROR_CODES = Object.freeze({
  DLA_SPEC_INVALID: 'DLA_SPEC_INVALID',
  DLA_SOURCE_UNKNOWN_TABLE: 'DLA_SOURCE_UNKNOWN_TABLE',
  DLA_SOURCE_UNKNOWN_COLUMN: 'DLA_SOURCE_UNKNOWN_COLUMN',
  DLA_SOURCE_MISSING_TABLE: 'DLA_SOURCE_MISSING_TABLE',
  DLA_SOURCE_MISSING_COLUMN: 'DLA_SOURCE_MISSING_COLUMN',
  DLA_CODEC_INVALID: 'DLA_CODEC_INVALID',
  DLA_CODEC_INVALID_TYPE: 'DLA_CODEC_INVALID_TYPE',
  DLA_CODEC_INVALID_VALUE: 'DLA_CODEC_INVALID_VALUE',
  DLA_CODEC_NON_CANONICAL: 'DLA_CODEC_NON_CANONICAL',
  DLA_CODEC_OUT_OF_BOUNDS: 'DLA_CODEC_OUT_OF_BOUNDS',
  DLA_CODEC_WRONG_CELL: 'DLA_CODEC_WRONG_CELL',
  DLA_SCHEMA_INVALID: 'DLA_SCHEMA_INVALID',
  DLA_EVIDENCE_MISMATCH: 'DLA_EVIDENCE_MISMATCH',
  DLA_VALIDATION_FAILED: 'DLA_VALIDATION_FAILED'
});

function createDlaError(code, message, details = {}) {
  return new DlaError(code, message, details);
}

function createGenericValidationError({ check, table = null, message = 'DLA closure validation failed', ids = {} }) {
  const details = { check, table };
  for (const [key, val] of Object.entries(ids)) {
    if (val !== undefined) {
      Object.defineProperty(details, key, {
        value: val,
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
  }
  const err = new DlaError(ERROR_CODES.DLA_VALIDATION_FAILED, message, details);
  err.check = check;
  err.table = table;
  for (const [key, val] of Object.entries(ids)) {
    if (val !== undefined) {
      Object.defineProperty(err, key, {
        value: val,
        enumerable: false,
        writable: true,
        configurable: true
      });
    }
  }
  return err;
}

function dlaSpecError(message, details = {}) {
  return new DlaError(ERROR_CODES.DLA_SPEC_INVALID, message, details);
}

function dlaCodecError(message, details = {}) {
  return new DlaError(ERROR_CODES.DLA_CODEC_INVALID, message, details);
}

function dlaSchemaError(message, details = {}) {
  return new DlaError(ERROR_CODES.DLA_SCHEMA_INVALID, message, details);
}

function dlaEvidenceError(message, details = {}) {
  return new DlaError(ERROR_CODES.DLA_EVIDENCE_MISMATCH, message, details);
}

function dlaValidationError(message, details = {}) {
  return new DlaError(ERROR_CODES.DLA_VALIDATION_FAILED, message, details);
}

function isDlaError(error, expectedCode = null) {
  if (!error || !(error instanceof DlaError)) return false;
  if (expectedCode && error.code !== expectedCode) return false;
  return true;
}

module.exports = {
  DlaError,
  ERROR_CODES,
  createDlaError,
  createGenericValidationError,
  dlaSpecError,
  dlaCodecError,
  dlaSchemaError,
  dlaEvidenceError,
  dlaValidationError,
  isDlaError
};
