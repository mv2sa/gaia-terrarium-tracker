'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const {
  freezeSourceOracle,
  verifyRestorationAgainstOracle,
  isOracleVerificationProven,
  isTransportReadbackProven,
  isVerifiedOracleResult,
  getVerifiedOracleProvenance,
  computeTableRootFromRestoredRows,
  SECRET_CANARY
} = require('./oracle');
const { IntegrationContractError } = require('./contracts');

function assertCareInstallationLockExemption({ roots, terrariumId, relativePath, fullPath, entry,
  careReadAdmission, careFileCohort } = {}) {
  const installation = relativePath === 'keeper-continuity/events.json.mutation-lock';
  const baselineLock = relativePath === `${terrariumId}/enclosure_baseline.json.mutation-lock`;
  if (!installation && !baselineLock) return false;
  if (!careReadAdmission && !careFileCohort) {
    if (installation) return false;
    throw new Error('Unproven care baseline mutation lock blocks source-oracle capture');
  }
  const binding = careFileCohort
    ? require('./pilot-file-cohort').validateEnrolledPilotCohort(careFileCohort) : null;
  if (installation && !binding?.careContinuityEnabled) {
    if (binding?.careEnabled || careReadAdmission) {
      throw new Error('Care installation mutation lock requires the exact v10 continuity cohort');
    }
    return false;
  }
  if (!entry.isDirectory() || !careReadAdmission || !binding) {
    throw new Error('Unproven care installation/baseline lock blocks source-oracle capture');
  }
  const baseline = installation
    ? path.join(roots.N, terrariumId, 'enclosure_baseline.json.mutation-lock') : fullPath;
  require('./pilot-component-authority').assertCareReadLockEntry(careReadAdmission, careFileCohort, baseline);
  if (installation) require('./pilot-component-bootstrap-continuity').assertContinuityLockHeld(roots);
  return true;
}

function collectSourceFilePins({ roots, terrariumId = null, careReadAdmission = null, careFileCohort = null,
  observationCadence = null, isSecretOrOperational = null } = {}) {
  const secretChecker = isSecretOrOperational || require('./oracle').isSecretOrOperational;
  const filePins = [];

  function collectPins(rootKey, dir, baseRel = '') {
    if (!fs.existsSync(dir)) throw new Error('Required independent source root is missing');
    const entries = fs.readdirSync(dir, { withFileTypes: true });

    for (const ent of entries) {
      const rel = baseRel ? path.posix.join(baseRel, ent.name) : ent.name;
      const fullPath = path.join(dir, ent.name);
      if (rootKey === 'N' && assertCareInstallationLockExemption({
        roots, terrariumId, relativePath: rel, fullPath, entry: ent, careReadAdmission, careFileCohort
      })) continue;
      if (rel.includes('.mutation-lock')) {
        if (careReadAdmission) {
          throw new Error(`Unproven mutation-lock debris blocks source-oracle capture: ${rel}`);
        }
        continue;
      }
      if (rootKey === 'N' && ent.name === '.locks') {
        const cadence = require('./pilot-file-observation-cadence');
        if (!cadence.isObservationCadenceActive(observationCadence)) {
          require('./pilot-file-security').privateDirectory(fullPath);
          if (fs.readdirSync(fullPath).length) throw new Error('Observation lock inventory requires an active native cadence');
          continue;
        }
        cadence.assertProvenActiveObservationLocks(roots, observationCadence.terrariumId, fullPath);
        continue;
      }

      if (ent.isDirectory()) {
        collectPins(rootKey, fullPath, rel);
      } else if (ent.isFile()) {
        if (secretChecker(rel)) {
          continue;
        }

        try {
          const fd = fs.openSync(fullPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
          const st = fs.fstatSync(fd);
          filePins.push({
            rootKey,
            relPath: rel,
            fullPath,
            fd,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ino: st.ino,
            dev: st.dev
          });
        } catch (err) {
          if (err && err.code === 'ELOOP') {
            throw new IntegrationContractError('UNSAFE_SYMLINK_SOURCE', `Forbidden symlink in source root: ${fullPath}`);
          }
          throw err;
        }
      } else {
        throw new Error('Unsupported or symlink source entry cannot be treated as empty');
      }
    }
  }

  try {
    if (!roots || ['N', 'T', 'R'].some(root => !roots[root])) throw new Error('All independent source roots are required');
    collectPins('N', roots.N); collectPins('R', roots.R); collectPins('T', roots.T);
  } catch (error) {
    for (const pin of filePins) if (pin.fd !== undefined) fs.closeSync(pin.fd);
    throw error;
  }

  return filePins;
}

function closeSourceFilePins(filePins) {
  if (Array.isArray(filePins)) {
    for (const pin of filePins) {
      if (pin && pin.fd !== undefined && pin.fd !== null) {
        try {
          const current = fs.fstatSync(pin.fd);
          if ((pin.dev === undefined || current.dev === pin.dev) && (pin.ino === undefined || current.ino === pin.ino)) fs.closeSync(pin.fd);
        } catch (_) {}
        pin.fd = undefined;
      }
    }
  }
}

function assertCareOracleAdmission({ careReadAdmission, careFileCohort, terrariumId, roots, journalRoot, db, dbPath } = {}) {
  let careContinuityEnabled = false;
  let weightPreferenceEnabled = false;
  let v11CareBinding = null;

  if (careFileCohort) {
    const cohortBinding = require('./pilot-file-cohort').validateEnrolledPilotCohort(careFileCohort);
    if (cohortBinding.careContinuityEnabled === true) {
      careContinuityEnabled = Boolean(careReadAdmission);
    } else if (cohortBinding.careEnabled === true && cohortBinding.weightPreferenceEnabled === true) {
      if (cohortBinding.lengthEnabled || cohortBinding.lengthPreferenceEnabled || cohortBinding.careContinuityEnabled ||
          cohortBinding.continuityEnabled || cohortBinding.birthEnabled || cohortBinding.reservedPublication ||
          cohortBinding.recoveryEnabled || cohortBinding.authOutboxEnabled) {
        throw new IntegrationContractError('INVALID_CARE_COHORT', 'INVALID_CARE_COHORT: V11 raw oracle requires the exact care+weight-only cohort');
      }
      if (!require('./pilot-component-authority').isCareCohortBound(careFileCohort)) {
        throw new IntegrationContractError('CARE_COHORT_NOT_BOUND', 'CARE_COHORT_NOT_BOUND: V11 raw oracle requires an authenticated bound care cohort');
      }
      if (!db || !dbPath || typeof dbPath !== 'string') {
        throw new IntegrationContractError('ORACLE_DB_REQUIRED', 'ORACLE_DB_REQUIRED: V11 raw oracle requires a mandatory genuine DB handle and path');
      }
      if (!terrariumId || typeof terrariumId !== 'string' || terrariumId !== cohortBinding.terrariumId) {
        throw new IntegrationContractError('TERRARIUM_ID_MISMATCH', 'TERRARIUM_ID_MISMATCH: V11 raw oracle terrariumId must match the enrolled cohort');
      }
      if (!roots || !roots.N || !roots.T || !roots.R ||
          path.resolve(roots.N) !== path.resolve(cohortBinding.roots.N) ||
          path.resolve(roots.T) !== path.resolve(cohortBinding.roots.T) ||
          path.resolve(roots.R) !== path.resolve(cohortBinding.roots.R)) {
        throw new IntegrationContractError('ROOT_PATH_MISMATCH', 'ROOT_PATH_MISMATCH: V11 raw oracle roots must match the enrolled cohort');
      }
      if (!journalRoot || path.resolve(journalRoot) !== path.resolve(cohortBinding.journalRoot)) {
        throw new IntegrationContractError('JOURNAL_ROOT_MISMATCH', 'JOURNAL_ROOT_MISMATCH: V11 raw oracle journalRoot must match the enrolled cohort');
      }
      if (!careReadAdmission) {
        throw new IntegrationContractError('CARE_READ_ADMISSION_REQUIRED', 'CARE_READ_ADMISSION_REQUIRED: V11 raw oracle requires private care read admission');
      }
      const baselineLockPath = path.join(roots.N, terrariumId, 'enclosure_baseline.json.mutation-lock');
      require('./pilot-component-authority').assertCareReadLockEntry(careReadAdmission, careFileCohort, baselineLockPath);
      const enrolledLedger = require('./pilot-ledger').getEnrolledLedgerForDb(db);
      if (!enrolledLedger) throw new IntegrationContractError('UNENROLLED_LEDGER', 'UNENROLLED_LEDGER: Live DB handle is not enrolled in a pilot ledger');
      require('./pilot-ledger').validateEnrolledPilotLedger(enrolledLedger, { expectedPath: dbPath });
      require('./pilot-component-authority').assertCareInventoryAdmission(careReadAdmission, careFileCohort, enrolledLedger, cohortBinding);
      require('./pilot-component-authority').assertCareReadRequestTransactionsClear({
        cohort: careFileCohort,
        source: { fileCohort: careFileCohort, dbLedger: enrolledLedger }
      });
      weightPreferenceEnabled = true;
      v11CareBinding = { careReadAdmission, careFileCohort, baselineLockPath, enrolledLedger, db, dbPath,
        terrariumId, roots: { ...roots }, journalRoot };
    }
  }

  return { careContinuityEnabled, weightPreferenceEnabled, v11CareBinding };
}

function freezePilotSourceOracle({
  db = null,
  dbPath = null,
  roots,
  registry,
  cutoffUtc = new Date().toISOString(),
  seal = null,
  journalRoot = null,
  writerGate = null,
  accounting = null,
  materialize = false,
  observationCadence = null,
  careReadAdmission = null,
  careFileCohort = null,
  terrariumId = null
}) {
  if (seal && seal.authority && dbPath && fs.existsSync(dbPath)) {
    const readerDb = new Database(dbPath, { readonly: true });
    readerDb.pragma('mmap_size = 0');
    readerDb.pragma('busy_timeout = 5000');
    try {
      const rows = readerDb.prepare('SELECT key, value FROM _bw_meta').all();
      const meta = Object.fromEntries(rows.map(r => [r.key, r.value]));
      if (meta.last_sequence !== seal.authority.sequence ||
          meta.last_digest !== seal.authority.digest ||
          meta.incarnation !== seal.authority.incarnation) {
        throw new IntegrationContractError(
          'SEAL_CURSOR_MISMATCH',
          `SEAL_CURSOR_MISMATCH: DB reader state (${meta.last_sequence}) does not match sealed authority cursor (${seal.authority.sequence})`
        );
      }
    } finally {
      readerDb.close();
    }
  }

  let snapshot;
  const pinParams = {
    db, dbPath, roots, registry, cutoffUtc, seal, journalRoot, observationCadence,
    careReadAdmission, careFileCohort, terrariumId
  };

  if (typeof writerGate === 'function') {
    snapshot = writerGate(() => freezeSourceOracle(pinParams));
  } else if (writerGate && typeof writerGate.enter === 'function' && typeof writerGate.release === 'function') {
    const lease = writerGate.enter('pilot-control-oracle');
    try {
      snapshot = freezeSourceOracle(pinParams);
    } finally {
      writerGate.release(lease);
    }
  } else {
    snapshot = freezeSourceOracle(pinParams);
  }

  // Freeze/pin only by default for the metered control lane: the full SQL/FILE
  // materialization happens later inside the explicit source-oracle-materialization
  // phase so it is actually measured, not an accidental no-op.
  if (materialize && snapshot && !snapshot.isMaterialized && typeof snapshot.materialize === 'function') {
    snapshot.materialize(accounting);
  }

  return snapshot;
}

function verifyPilotRestorationAgainstOracle({
  oracleSnapshot,
  restoredTarget,
  accounting = null,
  sourceDbPath = null,
  engine = null,
  capture = null,
  childReconstruction = null
}) {
  if (!oracleSnapshot || typeof oracleSnapshot !== 'object') {
    throw new IntegrationContractError('ORACLE_SNAPSHOT_REQUIRED', 'oracleSnapshot is required for verification');
  }

  const verifResult = verifyRestorationAgainstOracle({
    oracleSnapshot,
    restoredTarget,
    accounting,
    sourceDbPath,
    engine,
    capture,
    childReconstruction
  });

  if (!verifResult.matched || verifResult.tablesChecked !== 41 || !verifResult.classA || !verifResult.classB) {
    throw new IntegrationContractError(
      'ORACLE_VERIFICATION_FAILED',
      'Pilot oracle verification failed: table framing, count or byte match incomplete'
    );
  }

  return verifResult;
}

function materializeSourceOracle(oracleSnapshot, accounting = null) {
  if (oracleSnapshot && !oracleSnapshot.isMaterialized && typeof oracleSnapshot.materialize === 'function') {
    oracleSnapshot.materialize(accounting);
  }
  return oracleSnapshot;
}

module.exports = {
  assertCareInstallationLockExemption,
  assertCareOracleAdmission,
  collectSourceFilePins,
  closeSourceFilePins,
  freezePilotSourceOracle,
  freezePilotControlSourceOracle: freezePilotSourceOracle,
  verifyPilotRestorationAgainstOracle,
  verifyPilotControlRestoration: verifyPilotRestorationAgainstOracle,
  materializeSourceOracle,
  isOracleVerificationProven,
  isTransportReadbackProven,
  isVerifiedOracleResult,
  getVerifiedOracleProvenance,
  computeTableRootFromRestoredRows,
  SECRET_CANARY
};
