'use strict';

const fs = require('fs');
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
