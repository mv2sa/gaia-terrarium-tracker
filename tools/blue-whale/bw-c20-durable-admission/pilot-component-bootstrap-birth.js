'use strict';

const path = require('path');
const { withObservationLocksCadence } = require('./pilot-file-observation-cadence');
const { getVerifiedCutSourceBinding } = require('./pilot-component-verify');

function refuse(message, code = 'UNSUPPORTED_NATIVE_SOURCE', reason = 'FORGED_SOURCE_CONTEXT') {
  const err = new Error(message);
  err.code = code;
  err.reason = reason;
  throw err;
}

function signedBirthDeclared(payload) {
  return Boolean(
    payload && (
      (Array.isArray(payload.enabledCohorts) && payload.enabledCohorts.includes('observation_birth'))
    )
  );
}

function collectObservationPaths(authority, enrollmentOrState, { terrariumId = null, fileContext = null } = {}) {
  const auth = require('./pilot-component-authority');
  return auth.getGuardedObservationPaths({ authority, enrollmentOrState, terrariumId, fileContext });
}

async function lockedBirthOperation({ authority, enrollmentOrState, roots, terrariumId, fileContext = null, source = null, continuity = null }, operation) {
  const auth = require('./pilot-component-authority');
  const relPaths = enrollmentOrState ? collectObservationPaths(authority, enrollmentOrState) :
    auth.getCohortObservationPaths(source?.fileCohort || require('./pilot-context').validatePilotContext(fileContext, 'file', source?.fileCohort).cohort);

  async function runWithObsLocks() {
    return withObservationLocksCadence({
      roots,
      terrariumId,
      observationRelPaths: relPaths,
      fn: (obsCadence) => operation({ obsCadence, continuity })
    });
  }

  if (continuity && typeof continuity === 'object') {
    require('./pilot-component-bootstrap-continuity').assertContinuityCadence(continuity, roots);
    // If continuity cadence was already passed in, run inside obs locks
    return runWithObsLocks();
  }

  const enrollmentPayload = enrollmentOrState?.payload || enrollmentOrState;
  const cohort = source?.fileCohort || fileContext?.cohort;
  const continuityDeclared = Boolean(
    (enrollmentPayload?.enabledCohorts &&
      Array.isArray(enrollmentPayload.enabledCohorts) &&
      enrollmentPayload.enabledCohorts.includes('continuity_merge')) ||
    fileContext?.continuityEnabled ||
    cohort?.contextEvidence?.supportedPositiveCohorts?.includes('continuity_merge') ||
    Boolean(continuity)
  );

  if (continuityDeclared) {
    const { lockedOperation: lockedContinuityOperation } = require('./pilot-component-bootstrap-continuity');
    return lockedContinuityOperation(roots, (contCadence) => {
      continuity = contCadence;
      return runWithObsLocks();
    });
  }

  return runWithObsLocks();
}

async function bootstrapBirthComponent({ authorityRoot, trustedPin, expectedTerrariumId, continuity = null } = {}) {
  const {
    openPinnedFixtureAuthority,
    readAuthenticatedComponentState,
    readAuthenticatedProof
  } = require('./pilot-component-authority');
  const authority = openPinnedFixtureAuthority({ authorityRoot, trustedPin });
  try {
    const state = readAuthenticatedComponentState({ authority, expectedTerrariumId });
    require('./pilot-component-authority').validateSourceAllocations({ authority, enrollmentOrState: state });
    const proof = readAuthenticatedProof({ authority, expectedTerrariumId });
    if (!signedBirthDeclared(proof.signedEnrollment.payload)) {
      refuse('Signed enrollment does not declare birth; ordinary bootstrap is not birth-qualified');
    }
    const continuityDeclared = require('./pilot-component-bootstrap-continuity').signedContinuityDeclared(proof.signedEnrollment.payload);

    return await lockedBirthOperation(
      {
        authority,
        enrollmentOrState: state,
        roots: state.roots,
        terrariumId: expectedTerrariumId,
        continuity: continuity || (continuityDeclared ? true : null)
      },
      ({ continuity: effContinuity, obsCadence }) => {
        const { bootstrapColdComponent } = require('./pilot-component-bootstrap');
        return bootstrapColdComponent({
          authorityRoot,
          trustedPin,
          expectedTerrariumId,
          continuity: effContinuity,
          observationCadence: obsCadence
        });
      }
    );
  } finally {
    try { authority.close(); } catch (_) {}
  }
}

async function commitBirthHandoff(args = {}) {
  const binding = getVerifiedCutSourceBinding(args.verifiedCut);
  if (!binding || !binding.roots) {
    refuse('Birth handoff requires a verified cut with a source binding');
  }
  if (args.authority) {
    require('./pilot-component-authority').validateBirthCustody(args.authority);
  }
  return lockedBirthOperation(
    {
      authority: args.authority,
      enrollmentOrState: args.enrollment,
      roots: binding.roots,
      terrariumId: binding.terrariumId,
      source: args.source || { fileCohort: binding.fileCohort },
      continuity: args.continuity
    },
    ({ continuity, obsCadence }) => {
      const { commitComponentHandoff } = require('./pilot-component-authority');
      return commitComponentHandoff({ ...args, continuity, observationCadence: obsCadence });
    }
  );
}

async function captureBirthSeed(args) {
  require('./pilot-context').validatePilotContext(args.fileContext, 'file', args.source?.fileCohort);
  if (args.authority) {
    require('./pilot-component-authority').validateBirthCustody(args.authority);
  }
  return lockedBirthOperation(
    {
      authority: args.authority,
      enrollmentOrState: args.enrollment,
      roots: args.fileContext.roots,
      terrariumId: args.fileContext.terrariumId,
      fileContext: args.fileContext,
      source: args.source,
      continuity: args.continuity
    },
    ({ continuity, obsCadence }) => require('./pilot-component-seed').captureTrustedSeed({ ...args, continuity, observationCadence: obsCadence })
  );
}

async function enrollBirthSources(args) {
  require('./pilot-context').validatePilotContext(args.fileContext, 'file', args.source?.fileCohort);
  return lockedBirthOperation(
    {
      authority: args.authority,
      enrollmentOrState: null,
      roots: args.fileContext.roots,
      terrariumId: args.fileContext.terrariumId,
      fileContext: args.fileContext,
      source: args.source,
      continuity: args.continuity
    },
    ({ continuity, obsCadence }) => require('./pilot-component-authority').enrollComponentSources({ ...args, continuity, observationCadence: obsCadence })
  );
}

async function stageBirthDelta(args) {
  require('./pilot-context').validatePilotContext(args.fileContext, 'file', args.source?.fileCohort);
  if (args.authority) {
    require('./pilot-component-authority').validateBirthCustody(args.authority);
  }
  return lockedBirthOperation(
    {
      authority: args.authority,
      enrollmentOrState: null,
      roots: args.fileContext.roots,
      terrariumId: args.fileContext.terrariumId,
      fileContext: args.fileContext,
      source: args.source,
      continuity: args.continuity
    },
    ({ continuity, obsCadence }) => require('./pilot-component-stage').stageComponentDelta({ ...args, continuity, observationCadence: obsCadence })
  );
}

async function bridgeBirthCut(args) {
  require('./pilot-component-authority').assertReservedWriterReady(args.source?.fileCohort);
  const binding = getVerifiedCutSourceBinding(args.verifiedCut);
  if (!binding || binding.fileCohort !== args.source?.fileCohort || binding.dbLedger !== args.source?.dbLedger) {
    refuse('Birth oracle requires genuine captured source instances');
  }
  return lockedBirthOperation(
    {
      authority: args.authority,
      enrollmentOrState: null,
      roots: binding.roots,
      terrariumId: binding.terrariumId,
      source: args.source,
      continuity: null
    },
    ({ obsCadence }) => {
      const result = require('./pilot-comparison-bridge').bridgeCutDeltaToControl(args);
      result.controlView.oracleSnapshot = require('./pilot-control-oracle').freezePilotControlSourceOracle({
        db: binding.dbLedger.db,
        dbPath: binding.dbPath,
        roots: binding.roots,
        registry: binding.fileCohort.registry,
        journalRoot: binding.journalRoot,
        observationCadence: obsCadence,
        seal: result.controlView.seal,
        materialize: false
      });
      result.controlView.cutOrdinal = Number(args.verifiedCut.ordinal);
      return result;
    }
  );
}

module.exports = {
  bootstrapBirthComponent,
  commitBirthHandoff,
  captureBirthSeed,
  enrollBirthSources,
  stageBirthDelta,
  bridgeBirthCut,
  signedBirthDeclared,
  collectObservationPaths
};
