'use strict';

const path = require('path');
const { exerciseRealNativeCutRefusal } = require('./native-cut-refusal');

const {
  UnsupportedNativeSourceError,
  createNativeSourceContext,
  assertSourceContextEligible,
  getSupportedModelMatrix
} = require('./native-source-support');
const { runAllFileCohorts } = require('./native-file-cohorts');
const {
  createPristineNativeDbFixture,
  seedNativeAuthorityEvents,
  validateCompleteSeed,
  testOpenerFingerprintIncompatibility,
  exerciseNativeIngestWorkflows,
  exerciseNativeAssignmentWorkflows,
  exerciseNativeProcessConcurrency,
  exerciseNativeProcessSigkill,
  BASE_ROWID,
  sha256Hex
} = require('./native-qualification-db');

function exerciseNegativeCuts({ dbFixture, roots = null }) {
  const cutOrdinal = 1;
  const writerId = 'sensor-authority';

  // 1. Pristine native DB directly fails candidate eligibility
  let pristineRejected = false;
  try {
    assertSourceContextEligible({
      sourceContext: dbFixture.sourceContext,
      cutOrdinal,
      writerId
    });
  } catch (err) {
    if (err instanceof UnsupportedNativeSourceError && err.reason === 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE') {
      pristineRejected = true;
    }
  }
  if (!pristineRejected) throw new Error('Pristine native DB was not rejected by assertSourceContextEligible');

  // 2. Borrowed recorder with mismatched DB path rejected
  const fakeForeignDb = { name: path.join(dbFixture.scratchRoot, 'foreign.db') };
  const borrowedRecorder = {
    db: fakeForeignDb,
    cursor: () => ({ sequence: '1', digest: '0'.repeat(64), incarnation: 'borrowed-inc' })
  };
  let borrowedRecorderRejected = false;
  try {
    assertSourceContextEligible({
      sourceContext: dbFixture.sourceContext,
      dbRecorder: borrowedRecorder,
      cutOrdinal,
      writerId
    });
  } catch (err) {
    if (err instanceof UnsupportedNativeSourceError && err.reason === 'BORROWED_RECORDER_BINDING_MISMATCH') {
      borrowedRecorderRejected = true;
    }
  }
  if (!borrowedRecorderRejected) throw new Error('Borrowed recorder was not rejected with BORROWED_RECORDER_BINDING_MISMATCH');

  // 3. Forged / cloned context rejected
  let forgedRejected = false;
  try {
    const forgedContext = { ...dbFixture.sourceContext, realDbPath: '/tmp/forged.db' };
    assertSourceContextEligible({
      sourceContext: forgedContext,
      cutOrdinal,
      writerId
    });
  } catch (err) {
    if (err instanceof UnsupportedNativeSourceError && err.reason === 'FORGED_SOURCE_CONTEXT') {
      forgedRejected = true;
    }
  }
  if (!forgedRejected) throw new Error('Forged context was not rejected with FORGED_SOURCE_CONTEXT');

  // 4. Reopened pristine DB retains pristine context and remains BLOCKED
  dbFixture.reopen();
  let reopenRejected = false;
  try {
    assertSourceContextEligible({
      sourceContext: dbFixture.sourceContext,
      cutOrdinal,
      writerId
    });
  } catch (err) {
    if (err instanceof UnsupportedNativeSourceError && err.reason === 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE') {
      reopenRejected = true;
    }
  }
  if (!reopenRejected) throw new Error('Reopened pristine DB was not rejected');

  // 5. Explicit unsupported file categories rejected
  const blockedCategories = ['nonfsync', 'external', 'unclassified', 'safe-unclassified', 'temporary', 'ephemeral', 'arbitrary'];
  for (const cat of blockedCategories) {
    let catRejected = false;
    try {
      const fileCtx = createNativeSourceContext({
        root: 'N',
        category: cat,
        nature: 'unsupported-file',
        roots
      });
      assertSourceContextEligible({
        sourceContext: fileCtx,
        cutOrdinal,
        writerId: 'file-writer'
      });
    } catch (err) {
      if (err instanceof UnsupportedNativeSourceError && err.reason === 'UNSUPPORTED_FILE_CATEGORY') {
        catRejected = true;
      }
    }
    if (!catRejected) throw new Error(`Unsupported category "${cat}" was not rejected`);
  }

  return {
    workflow: 'negative-cuts-enforced',
    executed: [
      'pristine-db-blocked',
      'borrowed-recorder-mismatch-blocked',
      'forged-context-blocked',
      'reopen-blocked',
      ...blockedCategories.map(c => `category-${c}-blocked`)
    ],
    status: 'PASSED'
  };
}

async function runNativeQualification({
  scratchRoot,
  scale = 16,
  roots = null,
  terrariumId = 'terra',
  meter = null
} = {}) {
  const phase = async (name, callback) => meter
    ? (await meter.measurePhase(name, { metadata: { scale, writerModel: 'PRISTINE_NATIVE_WITHOUT_WITNESS' } }, callback)).result
    : callback();
  const dbFixture = await phase('native-authority-seed', () => createPristineNativeDbFixture({
    scratchRoot: path.join(scratchRoot, 'authority'),
    scale,
    terrariumId
  }));

  try {
    // 1. Ingest workflows
    const ingestResults = await phase('native-ingest-maintenance', () => exerciseNativeIngestWorkflows({
      dbPath: dbFixture.dbPath,
      scale,
      terrariumId
    }));

    // 2. Assignment machine transitions workflows
    const assignmentResults = await phase('native-assignment-commit-cancel', () => exerciseNativeAssignmentWorkflows({
      dbFixture,
      terrariumId
    }));

    // 3. Separate process concurrency & crash tests
    const concurrencyResults = await phase('native-concurrent-publishers', () => exerciseNativeProcessConcurrency({
      dbPath: dbFixture.dbPath,
      scale
    }));
    const sigkillResults = await phase('native-postcommit-sigkill', () => exerciseNativeProcessSigkill({
      dbPath: dbFixture.dbPath,
      scale
    }));

    // 4. True opener fingerprint incompatibility check
    const incompatibilityResults = testOpenerFingerprintIncompatibility({
      scratchRoot: path.join(scratchRoot, 'incompat')
    });

    // 5. Negative cuts and eligibility enforcement
    const actualCutRefusal = await exerciseRealNativeCutRefusal({ dbFixture, roots });
    const negativeCutsResults = exerciseNegativeCuts({
      dbFixture,
      roots
    });

    // 6. File cohorts
    let fileCohortResults = null;
    if (roots) {
      fileCohortResults = await phase('native-file-services', () => runAllFileCohorts({
        roots,
        terrariumId
      }));
    }

    // 7. Supported model matrix (47 tables: 34 active, 7 blocked, 6 dropped)
    const modelMatrix = getSupportedModelMatrix();

    return {
      success: true,
      dbFixture: {
        dbPath: dbFixture.dbPath,
        seedRows: dbFixture.seedRows
      },
      workflows: {
        ingest: ingestResults,
        assignment: assignmentResults,
        concurrency: concurrencyResults,
        sigkill: sigkillResults,
        incompatibility: incompatibilityResults,
        negativeCuts: { ...negativeCutsResults, actualCoordinatorRefusal: actualCutRefusal },
        fileCohorts: fileCohortResults
      },
      disposition: {
        rootA: 'BLOCKED',
        reason: 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE',
        positiveAdmittedCut: 'UNMET/HELD',
        negativeBlockedCut: 'ENFORCED'
      },
      supportedModelMatrix: {
        total: modelMatrix.total,
        active: modelMatrix.active,
        blocked: modelMatrix.blocked,
        dropped: modelMatrix.dropped
      }
    };
  } finally {
    await phase('native-authority-close', () => dbFixture.close());
  }
}

module.exports = {
  createPristineNativeDbFixture,
  seedNativeAuthorityEvents,
  validateCompleteSeed,
  testOpenerFingerprintIncompatibility,
  exerciseNativeIngestWorkflows,
  exerciseNativeAssignmentWorkflows,
  exerciseNativeProcessConcurrency,
  exerciseNativeProcessSigkill,
  exerciseNegativeCuts,
  runNativeQualification,
  BASE_ROWID,
  sha256Hex
};
