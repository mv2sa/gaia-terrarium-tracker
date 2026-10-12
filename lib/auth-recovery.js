'use strict';

// Crash-safe two-file transaction mechanics for the interim Local Auth break-glass recovery
// (Amora 2.0 A2-04 — see docs/projects/project-amora-2.md "Interim setup-token recovery
// contract"). This module knows nothing about passwords, sessions, or users: it durably records
// a marker describing the *outcome* a recovery request already decided to apply, then drives two
// injected phase callbacks (`applyAuthState`, `rotateToken`) in a fixed order so a process crash
// between local-auth.js's auth-state write and its setup-token rotation can never strand the
// install half-migrated. lib/local-auth.js supplies the callbacks as closures over its own
// `read`/`write`/`setupTokenFile`, which keeps this module free of any circular dependency on
// local-auth.js.
//
// Transaction phases:
//   A. writeRecoveryMarker  — durably record the exact new password record + new token before
//      touching either target file. The marker is the single source of truth for "what was this
//      request trying to do", so recovery from any later interruption never has to guess.
//   B. applyAuthState(marker) — caller-supplied: rewrite local-auth.json with the new password
//      record and no sessions for that user.
//   C. rotateToken(marker) — caller-supplied: atomically rewrite setup-token.txt with the new
//      token.
//   D. clearRecoveryMarker — remove the marker; the transaction is now complete.
//
// Phases B and C MUST be idempotent (safe to re-run with the same marker) — that contract lives
// with the caller, not this module — because resumeRecoveryTransaction() below always replays
// B → C → D in full on any pending marker, regardless of which phase a previous process reached
// before it crashed.

const fs = require('fs');
const path = require('path');
const { authStoragePaths } = require('./auth-bootstrap');
const { writeFileAndSync, fsyncDirectory } = require('./atomic-write');

const RECOVERY_TRANSACTION_FILE = 'recovery-transaction.json';
const RECOVERY_MARKER_INVALID = 'RECOVERY_TRANSACTION_INVALID';
const RECOVERY_MARKER_CLEANUP_FAILED = 'RECOVERY_MARKER_CLEANUP_FAILED';
const SETUP_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const PASSWORD_SALT_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const PASSWORD_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SCRYPT_KEYLEN = 32;

class RecoveryCleanupError extends Error {
  constructor(cause) {
    super(`Recovery committed, but transaction-marker cleanup failed: ${cause.message}`, { cause });
    this.name = 'RecoveryCleanupError';
    this.code = RECOVERY_MARKER_CLEANUP_FAILED;
    this.recoveryCommitted = true;
  }
}

function recoveryTransactionPath(notesDir) {
  return path.join(authStoragePaths(notesDir).authDir, RECOVERY_TRANSACTION_FILE);
}

function isValidMarker(candidate) {
  const passwordRecord = candidate && candidate.passwordRecord;
  return !!candidate &&
    typeof candidate === 'object' &&
    typeof candidate.userId === 'string' &&
    candidate.userId.length > 0 &&
    !!passwordRecord &&
    passwordRecord.algorithm === 'scrypt' &&
    typeof passwordRecord.salt === 'string' &&
    PASSWORD_SALT_PATTERN.test(passwordRecord.salt) &&
    typeof passwordRecord.hash === 'string' &&
    PASSWORD_HASH_PATTERN.test(passwordRecord.hash) &&
    passwordRecord.keylen === SCRYPT_KEYLEN &&
    typeof candidate.newToken === 'string' &&
    SETUP_TOKEN_PATTERN.test(candidate.newToken) &&
    typeof candidate.startedAt === 'string' &&
    !Number.isNaN(Date.parse(candidate.startedAt));
}

function invalidMarkerError(cause) {
  const error = new Error('The pending auth-recovery transaction marker is invalid.', { cause });
  error.code = RECOVERY_MARKER_INVALID;
  return error;
}

// Only an absent marker means "no transaction pending." A present but malformed marker could
// represent disk corruption or tampering after one target file changed, so startup/recovery must
// fail closed rather than rotate credentials from an untrusted shape or silently ignore it.
function readRecoveryMarker(markerPath) {
  let raw;
  try {
    raw = fs.readFileSync(markerPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw invalidMarkerError(err);
  }
  if (!isValidMarker(parsed)) throw invalidMarkerError();
  return parsed;
}

function rethrowAfterTempCleanup(tmp, originalError) {
  try {
    fs.unlinkSync(tmp);
  } catch (cleanupError) {
    if (!cleanupError || cleanupError.code !== 'ENOENT') {
      throw new AggregateError(
        [originalError, cleanupError],
        'Auth-recovery write and temporary-file cleanup both failed.',
        { cause: originalError }
      );
    }
  }
  throw originalError;
}

function writeRecoveryMarker(markerPath, marker) {
  if (!isValidMarker(marker)) throw invalidMarkerError();
  fs.mkdirSync(path.dirname(markerPath), { recursive: true, mode: 0o700 });
  const tmp = `${markerPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileAndSync(fs, tmp, JSON.stringify(marker), 0o600);
    fs.renameSync(tmp, markerPath);
    fsyncDirectory(fs, path.dirname(markerPath));
  } catch (err) {
    rethrowAfterTempCleanup(tmp, err);
  }
}

function clearRecoveryMarker(markerPath) {
  try {
    fs.unlinkSync(markerPath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
}

// Runs phases A-D for a brand-new recovery request. Substantive failures propagate with the marker
// left for replay. A cleanup-only failure is wrapped as RecoveryCleanupError so callers can report
// that credentials committed while retaining the marker for a later cleanup retry.
function runRecoveryTransaction(marker, { markerPath, applyAuthState, rotateToken }) {
  writeRecoveryMarker(markerPath, marker);
  applyAuthState(marker);
  rotateToken(marker);
  try {
    clearRecoveryMarker(markerPath);
  } catch (err) {
    throw new RecoveryCleanupError(err);
  }
}

// Self-healing entry point: call once per createLocalAuthService() construction, before the
// service is used, so a crash between phases A-D during a *previous* process's recovery request
// cannot strand the install half-migrated. No-ops only when no marker exists; malformed markers
// fail closed. Returns
// whether a transaction was resumed (useful for tests/diagnostics; local-auth.js does not need
// the return value for correctness).
function resumeRecoveryTransaction({ markerPath, applyAuthState, rotateToken }) {
  const marker = readRecoveryMarker(markerPath);
  if (!marker) return false;
  applyAuthState(marker);
  rotateToken(marker);
  try {
    clearRecoveryMarker(markerPath);
  } catch (err) {
    throw new RecoveryCleanupError(err);
  }
  return true;
}

module.exports = {
  RECOVERY_TRANSACTION_FILE,
  RECOVERY_MARKER_INVALID,
  RECOVERY_MARKER_CLEANUP_FAILED,
  recoveryTransactionPath,
  readRecoveryMarker,
  writeRecoveryMarker,
  clearRecoveryMarker,
  runRecoveryTransaction,
  resumeRecoveryTransaction
};
