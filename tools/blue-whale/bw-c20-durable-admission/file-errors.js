'use strict';

class FilePublisherError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.details = details;
  }
}

class CapsExceededError extends FilePublisherError {
  constructor(message, details) {
    super('CAP_EXCEEDED', message, details);
  }
}

class UnsupportedWriterError extends FilePublisherError {
  constructor(message, details) {
    super('UNSUPPORTED_WRITER', message, details);
  }
}

class SecretExcludedError extends FilePublisherError {
  constructor(message, details) {
    super('SECRET_EXCLUDED', message, details);
  }
}

class InvalidPermissionsError extends FilePublisherError {
  constructor(message, details) {
    super('INVALID_PERMISSIONS', message, details);
  }
}

class SymlinkRejectedError extends FilePublisherError {
  constructor(message, details) {
    super('SYMLINK_REJECTED', message, details);
  }
}

class UnknownTerrariumError extends FilePublisherError {
  constructor(message, details) {
    super('UNKNOWN_TERRARIUM', message, details);
  }
}

class InvalidBasisError extends FilePublisherError {
  constructor(message, details) {
    super('INVALID_BASIS', message, details);
  }
}

class IncarnationMismatchError extends FilePublisherError {
  constructor(message, details) {
    super('INCARNATION_MISMATCH', message, details);
  }
}

class BlockedStateError extends FilePublisherError {
  constructor(message, details) {
    super('BLOCKED_STATE', message, details);
  }
}

class SealFailedError extends FilePublisherError {
  constructor(message, details) {
    super('SEAL_FAILED', message, details);
  }
}

class IntegrityViolationError extends FilePublisherError {
  constructor(message, details) {
    super('INTEGRITY_VIOLATION', message, details);
  }
}

class InvalidRangeError extends FilePublisherError {
  constructor(message, details) {
    super('INVALID_RANGE', message, details);
  }
}

class OversizedTailError extends FilePublisherError {
  constructor(message, details) {
    super('OVERSIZED_UNFINISHED_TAIL', message, details);
  }
}

class IntentNotFoundError extends FilePublisherError {
  constructor(message, details) {
    super('INTENT_NOT_FOUND', message, details);
  }
}

class TruncatedSourceError extends FilePublisherError {
  constructor(message, details) {
    super('TRUNCATED_SOURCE', message, details);
  }
}

module.exports = {
  FilePublisherError,
  CapsExceededError,
  UnsupportedWriterError,
  SecretExcludedError,
  InvalidPermissionsError,
  SymlinkRejectedError,
  UnknownTerrariumError,
  InvalidBasisError,
  IncarnationMismatchError,
  BlockedStateError,
  SealFailedError,
  IntegrityViolationError,
  InvalidRangeError,
  OversizedTailError,
  IntentNotFoundError,
  TruncatedSourceError
};
