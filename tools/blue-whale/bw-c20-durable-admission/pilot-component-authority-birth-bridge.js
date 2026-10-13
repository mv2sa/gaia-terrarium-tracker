'use strict';

const path = require('path');
const {
  initializeBirthCustody,
  validateBirthCustody,
  validateCompletedBornAllocations,
  beginBirthCustody,
  createBornEmptyFileAndAnchor,
  completeBirthCustody,
  finishBirthCustody,
  readBornAllocation,
  getPendingBirth
} = require('./pilot-component-authority-birth');

function createBirthAuthorityBridge({
  assertAuthority,
  assertSession,
  createOperationCap,
  assertOperationCap
}) {
  const owners = new WeakMap();
  const sourcePaths = new Map();
  const observationsDirs = new Map();
  const activeOperations = new WeakMap();
  const nativeCaps = new WeakMap();

  function bind(cohort, owner) {
    owners.set(cohort, owner);
    const binding = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort);
    if (binding) {
      if (binding.journalRoot) sourcePaths.set(path.resolve(binding.journalRoot), owner);
      if (binding.roots && binding.roots.N && binding.terrariumId) {
        observationsDirs.set(path.resolve(path.join(binding.roots.N, binding.terrariumId, 'observations')), owner);
      }
    }
  }

  function getGuardedCohortPolicy(cohort) {
    if (!cohort) return { isAuthenticated: false, isBirthEnabled: false, terrariumId: null };
    const binding = require('./pilot-component-bootstrap').getAuthenticatedBindingForCohort(cohort);
    const owner = owners.get(cohort);
    const auth = binding?.authority || owner?.authority;
    const state = binding?.state || owner?.enrollment;
    if (!auth || !state) {
      const enrolled = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort);
      if (enrolled) {
        if (enrolled.journalRoot && sourcePaths.has(path.resolve(enrolled.journalRoot))) {
          throw new Error('Unregistered observation cohort cannot borrow protected birth custody');
        }
        if (enrolled.roots && enrolled.roots.N && enrolled.terrariumId &&
            observationsDirs.has(path.resolve(path.join(enrolled.roots.N, enrolled.terrariumId, 'observations')))) {
          throw new Error('Unregistered observation cohort cannot borrow protected birth custody');
        }
      }
      return { isAuthenticated: false, isBirthEnabled: false, terrariumId: null };
    }

    const inst = assertAuthority(auth);
    const terrariumId = state.terrariumId || binding?.source?.fileCohort?.contextEvidence?.terrariumId ||
      owner?.source?.fileCohort?.contextEvidence?.terrariumId || cohort.contextEvidence?.terrariumId;
    const enrollRow = inst.db.prepare('SELECT signed_enrollment_json FROM authority_enrollments WHERE terrarium_id=?').get(terrariumId);
    if (!enrollRow) {
      return { isAuthenticated: false, isBirthEnabled: false, terrariumId: null };
    }

    const payload = require('./core-artifacts').parseStrict(Buffer.from(enrollRow.signed_enrollment_json)).payload;
    const isBirthEnabled = Boolean(
      Array.isArray(payload.enabledCohorts) &&
      payload.enabledCohorts.includes('observation_birth')
    );

    const roots = binding?.source?.fileCohort?.roots || owner?.source?.fileCohort?.roots || cohort.roots;
    return Object.freeze({
      isAuthenticated: true,
      isBirthEnabled,
      terrariumId,
      roots: { ...roots },
      epoch: payload.epoch
    });
  }

  function isAllocatedObservationFile(cohort, filePath) {
    const binding = require('./pilot-component-bootstrap').getAuthenticatedBindingForCohort(cohort);
    const owner = owners.get(cohort);
    const auth = binding?.authority || owner?.authority;
    const state = binding?.state || owner?.enrollment;
    const session = binding?.session || owner?.session;
    if (!auth || !state) return false;

    const inst = assertAuthority(auth);
    const resolved = path.resolve(filePath);

    // 1. Check completed born allocations
    try {
      const born = readBornAllocation(inst, resolved);
      if (born) return true;
    } catch (_) {}

    // 2. Check enrolled allocations
    try {
      if (session) require('./pilot-component-authority').assertAuthenticatedSessionAllocationFile({
        authority: auth, session, filePath: resolved
      });
      else require('./pilot-component-authority').assertAuthenticatedAllocationFile({
        authority: auth, enrollmentOrState: state, filePath: resolved
      });
      return true;
    } catch (err) {
      if (err.code === 'STALE_SESSION_FENCE' || err.code === 'AUTHORITY_MISMATCH') throw err;
      if (err.code === 'ENOENT' || err.reason === 'OBSERVATION_FILE_REPLACED') {
        return true; // Was enrolled, but missing from disk
      }
      return false;
    }
  }

  function observationPaths(cohort) {
    const owner = owners.get(cohort);
    if (!owner) return null;
    return require('./pilot-component-authority').getGuardedObservationPaths({
      authority: owner.authority, enrollmentOrState: owner.enrollment
    });
  }

  function mintObservationOperation(cohort, { transactionId, record, day, relPath, fullPath }) {
    const owner = owners.get(cohort);
    if (!owner) {
      throw new Error('Cohort has no protected authority owner to mint observation operation');
    }
    const inst = assertAuthority(owner.authority);
    const policy = getGuardedCohortPolicy(cohort);
    if (!policy.isBirthEnabled) {
      throw Object.assign(new Error('Observation birth is not permitted by source contract'), {
        code: 'SOURCE_CONTRACT_MISMATCH'
      });
    }

    // Verify session if cold continuation
    if (owner.session) {
      assertSession(owner);
    } else if (owner.authority.readHead() !== null || inst.db.prepare('SELECT 1 FROM authority_fences LIMIT 1').get()) {
      throw Object.assign(new Error('Genesis birth custody was superseded by a sealed head or session'), {
        code: 'STALE_SESSION_FENCE'
      });
    }

    const currentHead = owner.authority.readHead();
    const resolvedFull = path.resolve(fullPath);
    const expectedPath = path.resolve(path.join(policy.roots.N, policy.terrariumId, 'observations', `${day}-observations.jsonl`));
    if (resolvedFull !== expectedPath) {
      throw new Error(`Observation birth path violates fixed root hierarchy: ${resolvedFull}`);
    }

    const opRecord = {
      authority: owner.authority,
      inst,
      cohort,
      transactionId,
      record,
      day,
      relPath,
      fullPath: resolvedFull,
      terrariumId: policy.terrariumId,
      epoch: policy.epoch,
      head: currentHead?.headSha256 || null,
      session: owner.session || null,
      alloc: null,
      plannedRawFirstAppendHash: null,
      birthCommitmentHash: null
    };

    const opCap = createOperationCap({
      format: 'bw-c20-observation-operation',
      version: 1,
      operationId: transactionId,
      terrariumId: policy.terrariumId,
      relPath,
      day
    }, opRecord);

    activeOperations.set(opCap, opRecord);
    return opCap;
  }

  function executeObservationBirthPhase(opCap, phase, details = {}) {
    const op = assertOperationCap(opCap);
    const active = activeOperations.get(opCap);
    if (!active) throw new Error('Observation operation capability is not active');
    const inst = op.inst;
    const owner = owners.get(op.cohort);
    assertAuthority(owner.authority);
    require('./pilot-component-authority').validateSourceAllocations({ authority: owner.authority, enrollmentOrState: owner.enrollment });
    if (owner.session) assertSession(owner);
    else if (owner.authority.readHead() !== null) throw new Error('Genesis birth operation is stale');

    if (phase === 'BEFORE_BIRTH') {
      const lineBytes = details.lineBytes;
      if (!lineBytes || !Buffer.isBuffer(lineBytes)) throw new Error('lineBytes required for BEFORE_BIRTH');
      const plannedHash = require('./pilot-file-journal').sha256(lineBytes);
      active.plannedRawFirstAppendHash = plannedHash;

      const reqHash = details.requestDigest || require('./pilot-file-journal').sha256(
        require('./pilot-file-journal').canonicalJson({ kind: 'observation_append', path: op.relPath, record: op.record })
      );

      const enrollRow = inst.db.prepare('SELECT enrollment_sha256 FROM authority_enrollments WHERE terrarium_id=?').get(op.terrariumId);
      const enrollmentSha256 = enrollRow?.enrollment_sha256 || null;

      if (typeof details.fault === 'function') {
        details.fault('before-pending', { transactionId: op.transactionId, relPath: op.relPath });
        details.fault('pending', { transactionId: op.transactionId, relPath: op.relPath });
      }

      beginBirthCustody(inst, {
        operationId: op.transactionId,
        requestDigest: reqHash,
        relPath: op.relPath,
        sourcePath: op.fullPath,
        terrariumId: op.terrariumId,
        enrollmentSha256,
        predecessorHead: op.head,
        fileCursor: op.cohort.cursor(),
        absence: true,
        plannedRawFirstAppendHash: plannedHash
      });

      if (typeof details.fault === 'function') {
        details.fault('after-pending-before-create', { transactionId: op.transactionId, relPath: op.relPath });
      }

      const alloc = createBornEmptyFileAndAnchor(inst, {
        operationId: op.transactionId,
        sourcePath: op.fullPath,
        relPath: op.relPath,
        terrariumId: op.terrariumId,
        plannedRawFirstAppendHash: plannedHash,
        fault: details.fault
      });
      active.alloc = alloc;

      const { computeBirthCommitmentHash } = require('./pilot-component-authority-birth');
      const birthCommitmentHash = computeBirthCommitmentHash({
        terrariumId: op.terrariumId,
        relPath: op.relPath,
        enrollmentSha256,
        predecessorHead: op.head,
        fileCursorSequence: op.cohort.cursor().sequence,
        rawFirstAppendHash: plannedHash
      });
      active.birthCommitmentHash = birthCommitmentHash;
      return { alloc, birthCommitmentHash };
    }

    if (phase === 'NATIVE_VERIFIED') {
      if (!active.alloc) throw new Error('NATIVE_VERIFIED phase called before BEFORE_BIRTH');
      return true;
    }

    if (phase === 'PUBLICATION') {
      if (!details.publication) throw new Error('Publication record required for PUBLICATION phase');
      const { birthCommitmentHash } = completeBirthCustody(inst, {
        operationId: op.transactionId,
        requestDigest: details.publication.requestDigest,
        relPath: op.relPath,
        sourcePath: op.fullPath,
        linkPath: active.alloc.linkPath,
        dev: active.alloc.dev,
        ino: active.alloc.ino,
        bornSize: details.bornSize,
        firstAppendHash: active.plannedRawFirstAppendHash,
        publication: details.publication
      });
      active.birthCommitmentHash = birthCommitmentHash;
      return {
        birthCommitmentHash,
        birthCommitment: Object.freeze({
          presence: true,
          commitmentHash: birthCommitmentHash
        })
      };
    }

    if (phase === 'CHECKPOINT_VERIFIED') {
      finishBirthCustody(inst, {
        operationId: op.transactionId,
        relPath: op.relPath,
        sourcePath: op.fullPath,
        birthCommitmentHash: active.birthCommitmentHash,
        publication: details.publication
      }, details.cohortState);
      activeOperations.delete(opCap);
      return true;
    }

    throw new Error(`Unknown observation birth phase: ${phase}`);
  }

  function isOperationScopeFile(opCap, filePath) {
    require('./pilot-file-cohort').getActiveObservationOperation(opCap);
    opCap = nativeCaps.get(opCap);
    if (!opCap) return false;
    const op = activeOperations.get(opCap);
    if (!op || !op.alloc) return false;
    if (path.resolve(filePath) !== op.fullPath) return false;
    const { checkRegularPrivateFile } = require('./pilot-source-allocation');
    const source = checkRegularPrivateFile(op.fullPath, 2);
    const link = checkRegularPrivateFile(op.alloc.linkPath, 2);
    if (String(source.dev) !== op.alloc.dev || String(source.ino) !== op.alloc.ino ||
        source.dev !== link.dev || source.ino !== link.ino) throw new Error('Pending observation allocation pair changed');
    return true;
  }

  function advanceNativeOperation(operation) {
    const proof = require('./pilot-file-observation-birth').getObservationBirthPhase(operation);
    let cap = nativeCaps.get(operation);
    if (proof.phase === 'BEFORE_BIRTH') {
      if (cap) throw new Error('Observation birth was already prepared');
      cap = mintObservationOperation(proof.cohort, { transactionId: proof.transactionId, record: proof.record,
        day: proof.day, relPath: proof.relPath, fullPath: proof.fullPath });
      nativeCaps.set(operation, cap);
    }
    if (!cap) throw new Error('Observation birth lacks native preparation custody');
    return executeObservationBirthPhase(cap, proof.phase, proof);
  }

  return Object.freeze({
    bind,
    getGuardedCohortPolicy,
    isAllocatedObservationFile,
    observationPaths,
    advanceNativeOperation,
    isOperationScopeFile,
    readBornAllocation: (authority, filePath) => {
      const inst = assertAuthority(authority);
      return readBornAllocation(inst, filePath);
    },
    validateBirthCustody: (authority, expectedDigest = null) => {
      const inst = assertAuthority(authority);
      return validateBirthCustody(inst, expectedDigest);
    },
    initializeBirthCustody: (authority) => {
      const inst = assertAuthority(authority);
      return initializeBirthCustody(inst);
    },
    getPendingBirth: (authority) => {
      const inst = assertAuthority(authority);
      return getPendingBirth(inst);
    }
  });
}

module.exports = { createBirthAuthorityBridge };
