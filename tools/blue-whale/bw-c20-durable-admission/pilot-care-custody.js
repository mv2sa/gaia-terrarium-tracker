'use strict';

// Private care custody state. This is a pure, serializable state machine: the
// protocol persists these records in the protected authority ledger and this
// module decides legal transitions and pending refusals. It holds no authority
// and performs no I/O.
//
// Phases for one native care append:
//   PREPARED         - the complete native append buffer, prestate and planned
//                      cumulative chain hash are known BEFORE the first byte.
//   COMMITTED        - the native writer reported the full byte count and BOTH the
//                      file and its parent directory were fsync'd.
//   NATIVE_COMMITTED - the source and immutable history chain were re-verified to
//                      agree after the write. This is NOT a durable cohort
//                      publication: no cohort journal publication, cursor,
//                      checkpoint or processedTransactions entry is written. That
//                      publication/cold consumption is a separate phase-2B claim.
// A failure at any point after PREPARED leaves the operation uncertain: the bytes
// stay on disk and no truncation, compensating write or blind retry is allowed.

const PHASES = Object.freeze(['PREPARED', 'COMMITTED', 'NATIVE_PREPUBLISHED', 'NATIVE_COMMITTED']);
const PHASE_ORDER = Object.freeze({ PREPARED: 0, COMMITTED: 1, NATIVE_PREPUBLISHED: 2, NATIVE_COMMITTED: 3 });
const SETTLED_PHASE = 'NATIVE_COMMITTED';

function refusal(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`CARE_CUSTODY: ${reason}${suffix}`);
  err.code = 'CARE_CUSTODY_REFUSED';
  err.reason = reason;
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertPhase(phase) {
  if (!PHASES.includes(phase)) throw refusal('PHASE_INVALID', String(phase));
  return phase;
}

function assertHex(value, label) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw refusal('HASH_INVALID', label);
  return value;
}

function assertIndex(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw refusal('SUFFIX_INDEX_INVALID', String(value));
  return value;
}

// Build a PREPARED record for one frozen native operation. `plannedBytesHash` is
// the hash of the complete native append buffer and `plannedChainHash` the
// cumulative chain hash the append is expected to produce.
function prepareRecord({ operationId, requestHash, terrariumId, residentId, correction, preState, plannedBytesHash, predecessorHash, suffixIndex, plannedChainHash }) {
  if (typeof operationId !== 'string' || !operationId) throw refusal('OPERATION_ID_REQUIRED');
  assertHex(requestHash, 'requestHash');
  assertHex(plannedBytesHash, 'plannedBytesHash');
  assertHex(plannedChainHash, 'plannedChainHash');
  assertIndex(suffixIndex);
  if (!isPlainObject(preState) || !Number.isSafeInteger(preState.size) || preState.size < 0) {
    throw refusal('PRESTATE_INVALID');
  }
  return Object.freeze({
    phase: 'PREPARED',
    operationId,
    requestHash,
    terrariumId,
    residentId,
    correction: correction ?? null,
    preState: Object.freeze({ size: preState.size, path: preState.path ?? null }),
    plannedBytesHash,
    predecessorHash: predecessorHash || null,
    suffixIndex,
    plannedChainHash
  });
}

function commitRecord(prepared, { bytesWritten, plannedLength }) {
  assertPhase(prepared.phase);
  if (!Number.isSafeInteger(bytesWritten) || !Number.isSafeInteger(plannedLength) || bytesWritten !== plannedLength) {
    throw refusal('COMMIT_INCOMPLETE_PROGRESS', `${bytesWritten}/${plannedLength}`);
  }
  return Object.freeze({
    ...prepared, phase: 'COMMITTED',
    committedBytes: bytesWritten, plannedLength
  });
}

function nativeCommitRecord(committed, { tipHash, suffixIndex }) {
  assertPhase(committed.phase);
  if (committed.phase !== 'COMMITTED') throw refusal('NATIVE_COMMIT_BEFORE_COMMIT');
  assertHex(tipHash, 'tipHash');
  assertIndex(suffixIndex);
  return Object.freeze({
    ...committed, phase: 'NATIVE_PREPUBLISHED', tipHash, suffixIndex
  });
}

// Only a durable, read-back cohort publication promotes the pre-publication state
// to NATIVE_COMMITTED. `publicationSequence`/`publicationDigest` bind that claim.
function publishedCommitRecord(prepublished, { publicationSequence, publicationDigest }) {
  assertPhase(prepublished.phase);
  if (prepublished.phase !== 'NATIVE_PREPUBLISHED') throw refusal('PUBLISH_BEFORE_PREPUBLISH');
  if (typeof publicationSequence !== 'string' || !/^(0|[1-9]\d*)$/.test(publicationSequence) || publicationSequence === '0') {
    throw refusal('PUBLICATION_SEQUENCE_INVALID');
  }
  assertHex(publicationDigest, 'publicationDigest');
  return Object.freeze({
    ...prepublished, phase: SETTLED_PHASE, publicationSequence, publicationDigest
  });
}

function assertTransition(from, to) {
  assertPhase(from);
  assertPhase(to);
  if (PHASE_ORDER[to] !== PHASE_ORDER[from] + 1) throw refusal('ILLEGAL_TRANSITION', `${from}->${to}`);
  return true;
}

// A pending or non-settled custody record must refuse before any new effect, so a
// partial or uncertain append can never be silently continued or overwritten.
function assertSettled(current, { operationId = null } = {}) {
  if (!current) return true;
  assertPhase(current.phase);
  if (current.phase !== SETTLED_PHASE) {
    throw refusal('PENDING_UNCERTAIN_APPEND', `${current.operationId}:${current.phase}`);
  }
  if (operationId && current.operationId === operationId) {
    throw refusal('OPERATION_ALREADY_SETTLED', operationId);
  }
  return true;
}

function validateCustodyRecord(record) {
  if (!isPlainObject(record)) throw refusal('CUSTODY_RECORD_INVALID');
  assertPhase(record.phase);
  if (typeof record.operationId !== 'string' || !record.operationId) throw refusal('CUSTODY_OPERATION_MISSING');
  assertHex(record.requestHash, 'requestHash');
  if (record.phase !== 'PREPARED') assertHex(record.plannedBytesHash, 'plannedBytesHash');
  if (PHASE_ORDER[record.phase] >= 1) {
    if (record.committedBytes !== record.plannedLength) throw refusal('CUSTODY_PROGRESS_MISMATCH');
  }
  if (record.phase === 'NATIVE_PREPUBLISHED' || record.phase === SETTLED_PHASE) {
    assertHex(record.tipHash, 'tipHash');
    assertIndex(record.suffixIndex);
  }
  if (record.phase === SETTLED_PHASE) {
    if (typeof record.publicationSequence !== 'string' || !/^(0|[1-9]\d*)$/.test(record.publicationSequence)) {
      throw refusal('PUBLICATION_SEQUENCE_INVALID');
    }
    assertHex(record.publicationDigest, 'publicationDigest');
  }
  return true;
}

module.exports = {
  PHASES,
  SETTLED_PHASE,
  refusal,
  assertPhase,
  prepareRecord,
  commitRecord,
  nativeCommitRecord,
  publishedCommitRecord,
  assertTransition,
  assertSettled,
  validateCustodyRecord
};
