'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  createEnrolledAllocationFixture
} = require('./bw-daily-allocation-fixtures');
const {
  createInstallationContext,
  readReservationsStrict,
  readAuthorityPresence,
  continuityAuthorityPath
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-continuity');
const {
  admitAuthorityAllocationScope
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const auth = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  stageContinuityDelta,
  commitContinuityHandoff
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity');
const {
  verifyComponentDelta
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');

/**
 * Mint a canonical 5-field continuity event for security test suites.
 */
function makeContinuityTestEvent(id = 1, extra = {}) {
  return {
    event_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    timestamp: '2026-10-01T12:00:00.000Z',
    transition: 'owner_promoted',
    actor_label: 'system_bootstrap',
    subject_label: 'keeper_alpha',
    ...extra
  };
}

/**
 * Returns path to reservations sidecar file.
 */
function getReservationsSidecarPath(roots) {
  return path.join(path.resolve(roots.N), 'keeper-continuity', 'reservations.json');
}

/**
 * Returns canonical path to continuity authority events file (events.json).
 */
function getContinuityAuthorityPath(roots) {
  return continuityAuthorityPath(roots);
}

/**
 * Create an enrolled reserved publication fixture with installation context.
 */
async function createReservedPublicationFixture({
  tmpDir,
  subName = 'res-sec',
  terrariumId = 'forest-1',
  fault = () => {},
  recoveryEnabled = false
} = {}) {
  const fix = await createEnrolledAllocationFixture({
    tmpDir,
    subName,
    terrariumId,
    birthEnabled: false,
    continuityEnabled: true,
    reservedPublication: true,
    recoveryEnabled,
    historyRows: 5,
    fault
  });

  const installCtx = createInstallationContext({
    fileContext: fix.fileContext,
    cohort: fix.fileFixture.cohort,
    roots: fix.fileFixture.roots,
    registry: fix.fileFixture.registry,
    terrariumId,
    incarnation: fix.fileFixture.incarnations.N
  });

  return {
    fix,
    installCtx,
    roots: fix.fileFixture.roots,
    cohort: fix.fileFixture.cohort,
    authority: fix.authority,
    cleanup: () => fix.cleanup()
  };
}

/**
 * Create a Post-C1 fixture with active session for reserved publication testing.
 * Supports custom fault callback hook (e.g. for altering on-disk artifacts).
 */
async function createPostC1ReservedFixture({
  tmpDir,
  subName = 'post-c1-sec',
  terrariumId = 'forest-1',
  getArmedFault = () => null,
  faultCallback = null
} = {}) {
  const fix = await createEnrolledAllocationFixture({
    tmpDir,
    subName,
    terrariumId,
    birthEnabled: false,
    continuityEnabled: true,
    reservedPublication: true,
    historyRows: 5,
    fault: (point, data) => {
      if (typeof faultCallback === 'function') {
        faultCallback(point, data);
      }
      const armed = getArmedFault();
      if (armed && armed === point) {
        throw new Error(`INJECTED_FAULT_${point}`);
      }
    }
  });

  const cut1Staging = path.join(tmpDir, `staging-cut1-${subName}`);
  const candidate1 = await stageContinuityDelta({
    dbContext: fix.dbContext,
    fileContext: fix.fileContext,
    source: fix.source,
    parentVerifiedCut: null,
    ownedStagingRoot: cut1Staging,
    verifiedSeed: fix.seedRef,
    authority: fix.authority
  });

  const verifiedCut1 = verifyComponentDelta({
    candidate: candidate1,
    parentVerifiedCut: null,
    stagingRoot: cut1Staging
  });

  const head1 = await commitContinuityHandoff({
    authority: fix.authority,
    enrollment: fix.enrollment,
    verifiedCut: verifiedCut1,
    source: fix.source,
    stagingRoot: cut1Staging,
    expectedHead: null
  });

  // Clean up cut1Staging directory so hard links (nlink=2) are released
  try {
    fs.rmSync(cut1Staging, { recursive: true, force: true });
  } catch (_) {}

  const state1 = auth.readAuthenticatedComponentState({
    authority: fix.authority,
    expectedTerrariumId: terrariumId
  });

  const session1 = auth.acquireComponentSession({
    authority: fix.authority,
    state: state1
  });

  const reboundEnrollment = auth.rebindComponentEnrollment({
    authority: fix.authority,
    session: session1,
    state: state1,
    dbContext: fix.dbContext,
    fileContext: fix.fileContext,
    seedRef: fix.seedRef,
    source: fix.source
  });

  const installCtx = createInstallationContext({
    fileContext: fix.fileContext,
    cohort: fix.fileFixture.cohort,
    roots: fix.fileFixture.roots,
    registry: fix.fileFixture.registry,
    terrariumId,
    incarnation: fix.fileFixture.incarnations.N
  });

  const allocScope2 = admitAuthorityAllocationScope({
    authority: fix.authority,
    enrollmentOrState: reboundEnrollment,
    session: session1
  });

  function cleanup() {
    try {
      allocScope2.release();
    } catch (_) {}
    try {
      auth.releaseComponentSession({ authority: fix.authority, session: session1 });
    } catch (_) {}
    fix.cleanup();
  }

  return {
    fix,
    head1,
    state1,
    session1,
    reboundEnrollment,
    verifiedCut1,
    installCtx,
    roots: fix.fileFixture.roots,
    cohort: fix.fileFixture.cohort,
    authority: fix.authority,
    cleanup
  };
}

module.exports = {
  makeContinuityTestEvent,
  getReservationsSidecarPath,
  getContinuityAuthorityPath,
  continuityAuthorityPath,
  createReservedPublicationFixture,
  createPostC1ReservedFixture,
  readReservationsStrict,
  readAuthorityPresence
};
