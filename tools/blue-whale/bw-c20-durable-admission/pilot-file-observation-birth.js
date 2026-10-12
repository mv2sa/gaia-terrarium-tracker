'use strict';

const fs = require('fs');
const path = require('path');
const { BlockedStateError } = require('./file-errors');
const { checkDirectoryIdentity } = require('./pilot-source-allocation');
const { sha256, canonicalJson } = require('./pilot-file-journal');
const PHASES = new WeakMap();

function deepCloneAndFreeze(value) {
  return require('./pilot-file-observation-operation').captureObservationRequest(value);
}

function validateCalendarUtcDate(timestamp) {
  if (typeof timestamp !== 'string') {
    throw new TypeError('Valid ISO timestamp format for record required');
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(timestamp);
  if (!m) {
    throw new TypeError('Invalid ISO timestamp format for record');
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const min = Number(m[5]);
  const s = Number(m[6]);

  if (mo < 1 || mo > 12) {
    throw new TypeError('Invalid calendar month in record timestamp');
  }
  const isLeap = (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0));
  const maxDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (d < 1 || d > maxDays) {
    throw new TypeError('Invalid calendar day in record timestamp');
  }
  if (h < 0 || h > 23 || min < 0 || min > 59 || s < 0 || s > 59) {
    throw new TypeError('Invalid UTC time component in record timestamp');
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function freezeAndValidateObservationRequest({
  cohort,
  terrariumId: tid,
  record,
  transactionId,
  registry
}) {
  if (!record || typeof record !== 'object') {
    throw new TypeError('Valid record object with ISO timestamp required');
  }
  // Deep clone and freeze before any async wait to preserve unknown fields/bytes
  const frozenRecord = deepCloneAndFreeze(record);
  const dateStr = validateCalendarUtcDate(frozenRecord.timestamp);
  const fileName = `${dateStr}-observations.jsonl`;
  const relPath = `${tid}/observations/${fileName}`;
  const obsDir = path.join(cohort.roots.N, tid, 'observations');

  if (!fs.existsSync(obsDir)) {
    throw new BlockedStateError(`Observations directory does not exist: ${obsDir}`);
  }
  checkDirectoryIdentity(obsDir);

  const fullPath = path.join(obsDir, fileName);
  return {
    frozenRecord,
    dateStr,
    fileName,
    relPath,
    obsDir,
    fullPath
  };
}

function determineObservationAllocationStatus({
  cohort,
  relPath,
  fullPath,
  authenticatedSession
}) {
  const auth = require('./pilot-component-authority');
  const policy = auth.getGuardedCohortPolicy(cohort);

  const existsOnDisk = fs.existsSync(fullPath);

  // UNBOUND default old cohort: normal create without protected birth authority claim
  if (!policy.isAuthenticated && !authenticatedSession) {
    return { isBirth: false, eligible: true, isUnbound: true };
  }

  // AUTHENTICATED cohort: strict allocation validation
  const isAllocated = auth.isAllocatedObservationFile(cohort, fullPath);

  if (existsOnDisk) {
    if (isAllocated) {
      return { isBirth: false, eligible: true, isUnbound: false };
    }
    // "UNKNOWN PRESENT incl EMPTY refuse"
    throw Object.assign(new BlockedStateError(`Unknown present observation file rejected: ${relPath}`), {
      code: 'UNENROLLED_ALLOCATION_FILE'
    });
  }

  // Not on disk (ENOENT)
  if (isAllocated) {
    // "missing allocated refuse NEVER rebirth"
    throw new BlockedStateError(`Missing allocated observation file cannot be reborn: ${relPath}`);
  }

  // Unknown positive ENOENT
  if (!policy.isBirthEnabled) {
    throw new BlockedStateError(`Creation of unallocated new observation file is unsupported in first slice: ${relPath}`);
  }

  return { isBirth: true, eligible: true, isUnbound: false };
}

function prepareObservationAppendContext({
  cohort,
  tid,
  record,
  transactionId,
  registry,
  authenticatedSession,
  roots
}) {
  const {
    frozenRecord,
    dateStr,
    fileName,
    relPath,
    obsDir,
    fullPath
  } = freezeAndValidateObservationRequest({
    cohort, terrariumId: tid, record, transactionId, registry
  });

  const status = determineObservationAllocationStatus({
    cohort,
    relPath,
    fullPath,
    authenticatedSession
  });

  const { payloadPath } = require('./pilot-file-security');
  payloadPath(roots.N, relPath, true);

  const auth = require('./pilot-component-authority');
  let activeOpCap = null;
  let birthCommitmentHash = null;

  let executeBirthPreparation = null;
  let completeBirth = null;
  let finishBirth = null;

  if (status.isBirth) {
    executeBirthPreparation = ({ operation, processedTransactions, assertWriterReady, cohortState, fault = () => {} }) => {
      const active = require('./pilot-file-cohort').getActiveObservationOperation(operation);
      if (active.cohort !== cohort || active.transactionId !== transactionId || canonicalJson(active.events) !== canonicalJson(frozenRecord)) {
        throw new BlockedStateError('Observation request differs from genuine native-lock operation');
      }
      // Replay and conflict checks BEFORE file create / PENDING (Point 2)
      const reqHash = sha256(canonicalJson({ kind: 'observation_append', path: relPath, record: frozenRecord }));
      if (processedTransactions && processedTransactions.has(transactionId)) {
        const existing = processedTransactions.get(transactionId);
        if (existing.kind === 'observation_append' && existing.path === relPath &&
            (existing.requestDigest || existing.hash) === reqHash) {
          // Exact completed birth same ID input: returns prior result without mutations
          return {
            replayed: true,
            result: {
              transactionId,
              sequence: existing.sequence,
              digest: existing.digest,
              status: 'COMMITTED',
              replayed: true
            }
          };
        }
        // Conflict on same ID (different day, different path, different record, or cross-writer)
        throw new BlockedStateError(`Transaction ID "${transactionId}" conflict: duplicate ID with conflicting input`);
      }

      if (assertWriterReady) {
        assertWriterReady();
      }

      activeOpCap = operation;

      const lineBytes = Buffer.from(JSON.stringify(frozenRecord) + '\n', 'utf8');
      PHASES.set(operation, Object.freeze({ phase: 'BEFORE_BIRTH', cohort, transactionId,
        record: active.events, day: dateStr, relPath, fullPath, lineBytes, requestDigest: reqHash, fault }));
      const { birthCommitmentHash: bch } = auth.executeObservationBirthPhase(operation);
      birthCommitmentHash = bch;

      completeBirth = (pubRecord) => {
        PHASES.set(operation, Object.freeze({ ...PHASES.get(operation), phase: 'PUBLICATION',
          publication: pubRecord, bornSize: lineBytes.length }));
        auth.executeObservationBirthPhase(operation);
      };

      finishBirth = (pubRecord) => {
        PHASES.set(operation, Object.freeze({ ...PHASES.get(operation), phase: 'CHECKPOINT_VERIFIED', publication: pubRecord }));
        auth.executeObservationBirthPhase(operation);
      };

      return { replayed: false, opCap: activeOpCap };
    };
  }

  const callCtx = Object.freeze({
    transactionId,
    terrariumId: tid,
    fileName,
    relPath,
    record: frozenRecord,
    cohort,
    isBirth: status.isBirth,
    get opCap() { return activeOpCap; },
    get birthCommitmentHash() { return birthCommitmentHash; },
    get executeBirthPreparation() { return executeBirthPreparation; },
    get completeBirth() { return completeBirth; },
    get finishBirth() { return finishBirth; }
  });

  return {
    callCtx,
    obsDir,
    fileName,
    relPath,
    frozenRecord
  };
}

function getObservationBirthPhase(operation) {
  const active = require('./pilot-file-cohort').getActiveObservationOperation(operation);
  const phase = PHASES.get(operation);
  if (!phase || phase.cohort !== active.cohort || phase.transactionId !== active.transactionId) {
    throw new BlockedStateError('Observation native phase has not been established');
  }
  return phase;
}

function revokeObservationBirthPhase(operation) { PHASES.delete(operation); }

module.exports = {
  getObservationBirthPhase,
  revokeObservationBirthPhase,
  validateCalendarUtcDate,
  freezeAndValidateObservationRequest,
  determineObservationAllocationStatus,
  prepareObservationAppendContext
};
