'use strict';

const path = require('path');
const { canonicalJson } = require('./db-projection');
const { validateRecoverySource, snapshotFiles } = require('./pilot-recovery-source');
const { reopenPilotFileCohort } = require('./pilot-file-cohort');
const { mintPilotDbContext, mintPilotFileContext } = require('./pilot-context');
const { createPilotLedger } = require('./pilot-ledger');
const { stageContinuityDelta, commitContinuityHandoff } = require('./pilot-component-bootstrap-continuity');
const { verifyComponentDelta } = require('./pilot-component-verify');

// Main-registry issuance and scope authorization stay in the caller's private
// protocol instance. Independent callers of this executor cannot grant admission.
async function executeRecoverySeal({ ctx, ownedStagingRoot, createAuthenticatedStateCap,
  acquireComponentSession, rebindComponentEnrollment, releaseComponentSession, authorize, fault }) {
  const { basis, authority, inst, check, cadence, observationCadence, publisher } = ctx;
  if (typeof ownedStagingRoot !== 'string' || !path.isAbsolute(ownedStagingRoot)) throw new Error('Absolute owned staging root is required');
  if (!basis.completion?.recoveryPlan || basis.pending || basis.ticket) throw new Error('Recovery sealing requires its protected complete plan');
  const plan = basis.completion.recoveryPlan;
  validateRecoverySource(basis, plan);
  require('./pilot-reserved-completion').verifyReservedCompletion(inst, basis.enrollment, plan);
  fault('recovery-before-seal');
  check();
  // Transfer the journal claim to the genuine cohort while the installation
  // and exact observation locks still serialize every participating mutation.
  publisher.release();
  const isEnrolledRecovery = basis.enrollment.contractVersion === 5 ||
    (typeof basis.enrollment.writerEnvelope === 'string' && basis.enrollment.writerEnvelope.includes('-recovery-v5'));
  const cohort = reopenPilotFileCohort({ roots: basis.enrollment.roots, journalRoot: basis.enrollment.journalRoot,
    terrariumId: basis.enrollment.terrariumId, registry: basis.enrollment.registry, incarnations: basis.enrollment.rootIncarnations,
    continuityEnabled: true, reservedPublication: true, recoveryEnabled: isEnrolledRecovery,
    authOutboxEnabled: basis.enrollment.enabledCohorts.includes('auth_outbox'),
    birthEnabled: basis.enrollment.enabledCohorts.includes('observation_birth') });
  let db, session, admission, authorization;
  try {
    db = require('./pilot-schema').openPilotDatabase({ dbPath: basis.enrollment.dbPath });
    const ledger = createPilotLedger({ db, epoch: basis.enrollment.epoch, writers: basis.enrollment.allowedWriters });
    const source = { dbLedger: ledger, fileCohort: cohort };
    const dbContext = mintPilotDbContext({ ledger, dbPath: basis.enrollment.dbPath, epoch: basis.enrollment.epoch, registry: basis.enrollment.registry });
    const fileContext = mintPilotFileContext({ cohort, roots: basis.enrollment.roots, registry: basis.enrollment.registry,
      journalRoot: basis.enrollment.journalRoot, incarnations: basis.enrollment.rootIncarnations });
    const state = createAuthenticatedStateCap({ format: 'bw-c20-authenticated-state', version: 1,
      authorityId: inst.authorityId, terrariumId: basis.enrollment.terrariumId, headSha256: basis.headRow.head_sha256,
      cutSha256: basis.c1.sha256, ordinal: basis.headRow.ordinal, dbPath: basis.enrollment.dbPath, roots: basis.enrollment.roots,
      journalRoot: basis.enrollment.journalRoot, epoch: basis.enrollment.epoch },
    { authorityId: inst.authorityId, headRow: basis.headRow, enrollRow: basis.enrollRow,
      allocationRecord: basis.allocationRecord, candidateChain: [basis.c1] });
    session = acquireComponentSession({ authority, state });
    authorization = authorize({ authority, state, session, source, authorityRoot: basis.resolved });
    admission = require('./pilot-component-bootstrap').consumeRecoveryBootstrapAdmission({ recoveryScope: authorization.scope,
      authority, session, source, dbContext, fileContext, state, authorityRoot: basis.resolved, enrollment: basis.enrollment });
    const enrollment = rebindComponentEnrollment({ authority, session, state, dbContext, fileContext, seedRef: admission.seedRef, source });
    const candidate = await stageContinuityDelta({ authority, session, dbContext, fileContext, source,
      parentVerifiedCut: admission.parentVerifiedCut, ownedStagingRoot, continuity: cadence, observationCadence });
    if (canonicalJson(candidate.authority.after) !== canonicalJson(candidate.authority.through) ||
        candidate.files.after.sequence !== plan.fileFloor.sequence || candidate.files.after.digest !== plan.fileFloor.digest ||
        candidate.files.through.sequence !== plan.immutablePublication.sequence || candidate.files.through.digest !== plan.immutablePublication.digest) {
      throw new Error('Recovery candidate contains an unauthorized extra source tail');
    }
    snapshotFiles(basis.enrollment, basis.c1Head.sealedFileState, { pending: true });
    check();
    const verifiedCut = verifyComponentDelta({ candidate, parentVerifiedCut: admission.parentVerifiedCut, stagingRoot: ownedStagingRoot });
    const head = await commitContinuityHandoff({ authority, session, enrollment, source, verifiedCut,
      stagingRoot: ownedStagingRoot, expectedHead: basis.headRow.head_sha256, continuity: cadence, observationCadence });
    fault('recovery-after-seal');
    return { head, ordinal: '2' };
  } finally {
    if (session) releaseComponentSession({ authority, session });
    admission?.release();
    authorization?.release();
    cohort.close();
    db?.close();
  }
}

module.exports = { executeRecoverySeal };
