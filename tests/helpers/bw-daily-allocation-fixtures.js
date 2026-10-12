'use strict';

const fs = require('fs');
const path = require('path');

const {
  createPilotFileFixture
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createPilotDbFixture
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  mintPilotDbContext,
  mintPilotFileContext
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-context');
const {
  provisionFixtureAuthority
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');
const {
  admitAuthorityAllocationScope
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
const {
  captureBirthSeed,
  enrollBirthSources,
  stageBirthDelta,
  commitBirthHandoff
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth');
const {
  verifyComponentDelta
} = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-verify');
const auth = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority');

async function createEnrolledAllocationFixture({
  tmpDir,
  terrariumId = 'forest-1',
  historyRows = 5,
  birthEnabled = true,
  continuityEnabled = false,
  reservedPublication = false,
  recoveryEnabled = false,
  authOutboxEnabled = false,
  truncateOct1 = false,
  scale = 8,
  fault = () => {},
  subName = null,
  beforeCapture = null
} = {}) {
  const authorityRoot = path.join(tmpDir, subName ? `auth-${subName}` : 'authority');
  const filesRoot = path.join(tmpDir, subName ? `files-${subName}` : 'files');
  const dbRoot = path.join(tmpDir, subName ? `db-${subName}` : 'db');
  const seedRoot = path.join(tmpDir, subName ? `seed-${subName}` : 'seed-c1');

  const dbFixture = createPilotDbFixture({
    scratchRoot: dbRoot,
    scale,
    terrariumId
  });

  const fileFixture = createPilotFileFixture({
    root: filesRoot,
    terrariumId,
    historyRows,
    birthEnabled,
    continuityEnabled,
    reservedPublication,
    recoveryEnabled,
    authOutboxEnabled,
    fault
  });

  if (truncateOct1) {
    const oct1Path = path.join(fileFixture.roots.N, terrariumId, 'observations', '2026-10-01-observations.jsonl');
    fs.truncateSync(oct1Path, 0);
  }

  const dbContext = mintPilotDbContext({
    ledger: dbFixture.ledger,
    dbPath: dbFixture.dbPath,
    epoch: dbFixture.epoch,
    registry: dbFixture.registry
  });

  const fileContext = mintPilotFileContext({
    cohort: fileFixture.cohort,
    roots: fileFixture.roots,
    registry: fileFixture.registry,
    journalRoot: fileFixture.journalRoot,
    incarnations: fileFixture.incarnations
  });

  const source = {
    dbLedger: dbFixture.ledger,
    fileCohort: fileFixture.cohort
  };

  const prov = provisionFixtureAuthority({ authorityRoot });
  const authority = prov.authority;
  const trustedPin = prov.trustedPin;

  if (typeof beforeCapture === 'function') {
    await beforeCapture({
      fileFixture,
      roots: fileFixture.roots,
      dbFixture,
      dbContext,
      fileContext,
      source,
      authority,
      trustedPin
    });
  }

  const captureSeed = birthEnabled
    ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth').captureBirthSeed
    : (continuityEnabled
      ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity').captureContinuitySeed
      : require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-seed').captureTrustedSeed);

  const { seedRef } = await captureSeed({
    authority,
    enrollment: null,
    db: dbFixture.db,
    dbContext,
    fileContext,
    source,
    stagingRoot: seedRoot
  });

  const enrollSources = birthEnabled
    ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth').enrollBirthSources
    : (continuityEnabled
      ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity').enrollContinuitySources
      : require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority').enrollComponentSources);

  const enrollment = await enrollSources({
    authority,
    dbContext,
    fileContext,
    seedRef,
    source
  });

  const allocScopeHandle = admitAuthorityAllocationScope({
    authority,
    enrollmentOrState: enrollment
  });

  function cleanup() {
    if (allocScopeHandle) {
      try { allocScopeHandle.release(); } catch (_) {}
    }
    if (fileFixture) {
      try { fileFixture.cleanup(); } catch (_) {}
    }
    if (dbFixture) {
      try { dbFixture.close(); } catch (_) {}
    }
    if (authority) {
      try { authority.close(); } catch (_) {}
    }
  }

  return {
    authorityRoot,
    dbFixture,
    fileFixture,
    dbContext,
    fileContext,
    source,
    prov,
    authority,
    trustedPin,
    seedRef,
    enrollment,
    allocScopeHandle,
    cleanup
  };
}

async function createPostC1FaultFixture({
  tmpDir,
  subName,
  birthEnabled = true,
  continuityEnabled = false,
  reservedPublication = false,
  recoveryEnabled = false,
  getArmedFault
}) {
  const fix = await createEnrolledAllocationFixture({
    tmpDir,
    subName,
    birthEnabled,
    continuityEnabled,
    reservedPublication,
    recoveryEnabled,
    historyRows: 5,
    fault: (point) => {
      const armed = getArmedFault();
      if (armed && armed === point) throw new Error(`INJECTED_FAULT_${point}`);
    }
  });

  const stageDelta = birthEnabled
    ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth').stageBirthDelta
    : (continuityEnabled
      ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity').stageContinuityDelta
      : require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-stage').stageComponentDelta);

  const commitHandoff = birthEnabled
    ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-birth').commitBirthHandoff
    : (continuityEnabled
      ? require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-continuity').commitContinuityHandoff
      : require('../../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority').commitComponentHandoff);

  const cut1Staging = path.join(tmpDir, `staging-cut1-${subName}`);
  const candidate1 = await stageDelta({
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
  const head1 = await commitHandoff({
    authority: fix.authority,
    enrollment: fix.enrollment,
    verifiedCut: verifiedCut1,
    source: fix.source,
    stagingRoot: cut1Staging,
    expectedHead: null
  });

  const state1 = auth.readAuthenticatedComponentState({
    authority: fix.authority,
    expectedTerrariumId: 'forest-1'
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

  const cut2PreStaging = path.join(tmpDir, `staging-cut2-idle-${subName}`);
  const candidate2 = await stageDelta({
    dbContext: fix.dbContext,
    fileContext: fix.fileContext,
    source: fix.source,
    parentVerifiedCut: verifiedCut1,
    ownedStagingRoot: cut2PreStaging,
    session: session1,
    authority: fix.authority
  });
  const verifiedCut2 = verifyComponentDelta({
    candidate: candidate2,
    parentVerifiedCut: verifiedCut1,
    stagingRoot: cut2PreStaging
  });

  const { admitAuthorityAllocationScope } = require('../../tools/blue-whale/bw-c20-durable-admission/pilot-file-security');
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
    verifiedCut2,
    cut2PreStaging,
    cleanup
  };
}

module.exports = {
  createEnrolledAllocationFixture,
  createPostC1FaultFixture
};
