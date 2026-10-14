'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Existing component-worker composition for the v10 unreserved care/continuity
// lane. It contains no executable entry point, capability issuer or store.

function c2ContinuityRequest() {
  return {
    transactionId: 'tx-cont-c2-1',
    events: [{ event_id: '00000000-0000-4000-8000-000000000103',
      timestamp: '2026-10-01T09:02:00.000Z', transition: 'owner_demoted',
      actor_label: 'system_bootstrap', subject_label: 'keeper_c2' }]
  };
}

function c2ContinuityNoopRequest() {
  return {
    transactionId: 'tx-cont-c2-noop-1',
    events: [{ event_id: '00000000-0000-4000-8000-000000000101',
      timestamp: '2026-10-01T09:00:00.000Z', transition: 'owner_promoted',
      actor_label: 'system_bootstrap', subject_label: 'keeper_c1' }]
  };
}

function armC2UnreservedFault({ cohort, point, onFault } = {}) {
  return require('./pilot-file-continuity').createNativeUnreservedContinuityTestInvocation({
    cohort, request: c2ContinuityRequest(), point, onFault
  });
}

function phase2EngineToolsDir(config) {
  const declared = process.env.BW_C20_TEST_ENGINE_DIR;
  if (declared === undefined) {
    if (config.toolsDir) throw new Error('V10 native comparison requires the declared BW_C20_TEST_ENGINE_DIR opt-in');
    return null;
  }
  if (config.simulated === true) throw new Error('V10 care-continuity comparison refuses simulated archive mode');
  if (!declared || !path.isAbsolute(declared) || path.resolve(declared) !== declared ||
      config.toolsDir && path.resolve(config.toolsDir) !== declared) {
    throw new Error('V10 native engine directory does not match the declared opt-in');
  }
  if (typeof config.comparisonRoot !== 'string') throw new Error('V10 native comparison requires comparisonRoot');
  try { if (fs.realpathSync(declared) !== declared) throw new Error(); }
  catch (_) { throw new Error('V10 native engine directory is not an existing canonical path'); }
  require('./pilot-control-runner').validateRunnerTools(declared, false);
  return path.resolve(declared);
}

function assertFreshC1Head(bootstrap, config) {
  if (config.expectedHeadSha256 && bootstrap.state.headSha256 !== config.expectedHeadSha256) {
    bootstrap.close();
    throw new Error('Fresh v10 process head differs from the expected preceding head');
  }
}

function armConfiguredC2Fault(bootstrap, config) {
  if (!config.careContinuityFaultPoint) return;
  const careWorker = require('./pilot-care-worker');
  const onFault = ['hold-and-throw', 'hold-after-throw'].includes(config.careContinuityFaultMode)
    ? careWorker.awaitContinuityFaultRelease : careWorker.crashAtCarePoint;
  armC2UnreservedFault({ cohort: bootstrap.source.fileCohort, point: config.careContinuityFaultPoint,
    onFault: (point, info) => onFault(point, { phase: 'p2', ...info }) });
}

async function mergeC2UnreservedContinuity(cohort, installationContext) {
  const request = c2ContinuityRequest();
  const committed = await cohort.mergeContinuity({ installationContext, ...request });
  if (committed.status !== 'COMMITTED' || committed.replayed) throw new Error('V10 C2 unreserved merge did not commit');
  const beforeReplay = cohort.cursor();
  const replay = await cohort.mergeContinuity({ installationContext, ...request });
  if (replay.status !== 'COMMITTED' || !replay.replayed ||
      JSON.stringify(cohort.cursor()) !== JSON.stringify(beforeReplay)) {
    throw new Error('V10 C2 exact unreserved replay changed the source cursor');
  }
  const noopRequest = c2ContinuityNoopRequest();
  const beforeNoop = cohort.cursor();
  const noop = await cohort.mergeContinuity({ installationContext, ...noopRequest });
  const noopReplay = await cohort.mergeContinuity({ installationContext, ...noopRequest });
  if (noop.status !== 'NOOP' || noop.replayed || noopReplay.status !== 'NOOP' || !noopReplay.replayed ||
      JSON.stringify(cohort.cursor()) !== JSON.stringify(beforeNoop)) {
    throw new Error('V10 C2 NOOP and exact replay must not advance the source cursor');
  }
  return Object.freeze({ committed, replay, noop, noopReplay });
}

async function mergeC2ContinuityInPhase2({ bootstrap, config, careWorker, parentControlView } = {}) {
  try {
    return await mergeC2UnreservedContinuity(bootstrap.source.fileCohort, bootstrap.installationContext);
  } catch (error) {
    if (config.careContinuityFaultMode === 'hold-after-throw') {
      const probes = await runLiveContinuityPendingProbes({ bootstrap, config, careWorker, parentControlView });
      await careWorker.awaitContinuityPostThrowRelease(config.careContinuityFaultPoint, error, probes);
    }
    throw error;
  }
}

async function runLiveContinuityPendingProbes({ bootstrap, config, careWorker, parentControlView } = {}) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Live continuity probes are test-only');
  const cohort = bootstrap.source.fileCohort, source = bootstrap.source;
  const residentId = careWorker.residentFor(bootstrap.state.roots, config.terrariumId);
  const epoch = cohort.contextEvidence.contextEpoch;
  const requests = [
    ['care-write', () => cohort.appendCare({ workflow: 'weight_record', terrariumId: config.terrariumId,
      residentId, recordId: null, body: { operation_id: crypto.randomUUID(), context_epoch: epoch,
        source_value: '530', source_unit: 'g', measured_date: '2026-10-03' } })],
    ['length-write', () => cohort.appendCare({ workflow: 'length_record', terrariumId: config.terrariumId,
      residentId, recordId: null, body: { operation_id: crypto.randomUUID(), context_epoch: epoch,
        measurement_type: 'other', measurement_label: 'Probe', source_value: '1.2', source_unit: 'in',
        measured_date: '2026-10-03' } })],
    ['preference-write', () => cohort.replaceLengthPreference({ workflow: 'length_preference',
      operationId: crypto.randomUUID(), terrariumId: config.terrariumId, residentId,
      body: { context_epoch: epoch, unit: 'cm' } })],
    ['continuity-write', () => cohort.mergeContinuity({ installationContext: bootstrap.installationContext,
      transactionId: crypto.randomUUID(), events: [{ event_id: crypto.randomUUID(), timestamp: new Date().toISOString(),
        transition: 'owner_promoted', actor_label: 'system_bootstrap', subject_label: 'probe' }] })],
    ['bridge', () => cohort.bridgeCareCut({ verifiedCut: bootstrap.base, source, dbContext: bootstrap.dbContext,
      fileContext: bootstrap.fileContext, seedData: bootstrap.seedData, seedRef: bootstrap.seedRef,
      controlRoot: path.join(config.controlRoot, 'cut-1'), parentControlView })],
    ['enroll', () => cohort.enrollCareSources({ authority: bootstrap.authority,
      dbContext: bootstrap.dbContext, fileContext: bootstrap.fileContext,
      seedRef: bootstrap.seedRef, source })],
    ['stage', () => cohort.stageCareDelta({ dbContext: bootstrap.dbContext, fileContext: bootstrap.fileContext,
      source, parentVerifiedCut: bootstrap.base, ownedStagingRoot: path.join(config.stagingRoot, 'cut-1'),
      session: bootstrap.session, authority: bootstrap.authority })],
    ['handoff', () => cohort.commitCareHandoff({ authority: bootstrap.authority, enrollment: bootstrap.enrollment,
      verifiedCut: bootstrap.base, source, stagingRoot: path.join(config.stagingRoot, 'cut-1'),
      expectedHead: bootstrap.state.headSha256, session: bootstrap.session })]
  ];
  const results = [];
  for (const [operation, run] of requests) {
    let error = null;
    try { await run(); } catch (caught) { error = caught; }
    const normalized = careWorker.normalizeProtectedContinuityPending(error);
    if (normalized === error || !['CARE_AUTHORITY_REFUSED', 'CARE_CUSTODY_REFUSED'].includes(normalized?.code) ||
        normalized.reason !== 'PENDING_UNCERTAIN_APPEND') {
      throw new Error(`Live ${operation} did not refuse the protected continuity pending state: ${error?.message || 'operation succeeded'}`);
    }
    results.push({ operation, code: normalized.code, reason: normalized.reason });
  }
  return Object.freeze(results.map(result => Object.freeze(result)));
}

function armC2CareFault(config, careWorker) {
  if (config.careFaultPoint && config.careFaultPoint !== 'pre_seal') careWorker.armCareProcessFault(config.careFaultPoint);
}

function captureRawExpectations(view, config, toolsDir, ordinal) {
  if (!view?.oracleSnapshot?.isMaterialized) throw new Error(`V10 C${ordinal} raw source oracle was not materialized`);
  assertStableControlViewDoesNotRehashOracle(view);
  if (!toolsDir) require('./oracle').assertRegisteredMaterializedSourceOracle(view.oracleSnapshot);
  if (!toolsDir) return null;
  return require('./pilot-control-offline-comparison').captureRegisteredControlExpectations({
    view, outputRoot: config.comparisonRoot, ordinal
  });
}

function assertStableControlViewDoesNotRehashOracle(view) {
  if (process.env.NODE_ENV !== 'test') return true;
  const binding = require('./pilot-control-binding');
  const assessed = binding.assessControlViewBinding(view);
  if (!assessed.genuine) throw new Error('Oracle rehash observation requires the genuine registered control view');
  const exec = binding.captureControlViewExecution(view, assessed);
  const crypto = require('crypto'), original = crypto.createHash;
  let snapshotHashCount = 0;
  crypto.createHash = (...args) => {
    const digest = original(...args), update = digest.update;
    digest.update = function(data, ...rest) {
      if (typeof data === 'string' && data.startsWith('{"dbState":') && data.includes('"filesState":')) {
        snapshotHashCount += 1;
      }
      return update.call(this, data, ...rest);
    };
    return digest;
  };
  try {
    binding.assertControlViewUnchanged(view, exec);
    binding.assertControlViewUnchanged(view, exec);
  } finally { crypto.createHash = original; }
  if (snapshotHashCount) throw new Error('Stable control-view assertions rehashed the full source oracle');
  return true;
}

async function prepareComparison({ bootstrap, config, toolsDir, c1Control, c2Control, c1Expectations,
  c2Expectations, c1Head, c2Cut, c2Head } = {}) {
  const proof = require('./pilot-component-authority').readAuthenticatedProof({
    authority: bootstrap.authority, expectedTerrariumId: config.terrariumId
  });
  const enrollment = proof.signedEnrollment.payload;
  const expectedCuts = [
    { ordinal: '1', cutSha256: bootstrap.base.sha256, headSha256: c1Head },
    { ordinal: '2', cutSha256: c2Cut, headSha256: c2Head }
  ];
  const binding = require('./pilot-control-comparison-binding');
  const controlBindingReceipt = binding.captureGenuineControlBinding({
    cuts: [c1Control.controlView, c2Control.controlView], expectedCuts,
    candidates: proof.candidateChain, enrollment
  });
  if (!toolsDir) return Object.freeze({
    comparisonResult: Object.freeze({ archiveStatus: 'NOT_RUN_ENGINE_OPT_IN_ABSENT',
      nativeAdmissionStatus: 'BLOCKED', fullPointAdmission: false, controlBindingReceipt }),
    preparationRef: null
  });
  const expectedDirectories = Object.freeze({
    controlRoot: path.resolve(config.controlRoot), stagingRoot: path.resolve(config.stagingRoot),
    sourceCacheRoot: path.resolve(config.sourceCacheRoot), sourceCacheSentinel: path.resolve(config.sourceCacheSentinel)
  });
  const requiredSourcePaths = binding.deriveRequiredSourcePaths({
    enrollment, trustedPin: config.trustedPin, expectedDirectories
  });
  const compute = require('./pilot-component-authority-crypto').computeAttestationSha256;
  const domain = require('./pilot-component-authority-crypto').DOMAIN_ENROLLMENT;
  const prepared = await require('./pilot-component-bootstrap-worker-comparison').preparePilotControlArchivePair({
    cuts: [c1Control.controlView, c2Control.controlView], expectedCuts, enrollment,
    candidates: proof.candidateChain,
    trustedPin: config.trustedPin, expectedDirectories, requiredSourcePaths,
    component: { authorityId: proof.authorityId, keyId: enrollment.keyId, terrariumId: enrollment.terrariumId,
      epoch: enrollment.epoch, enrollmentSha256: compute(domain, enrollment), seedSha256: enrollment.seed.sha256 },
    p1ProcessIdentity: config.phase1ProcessIdentity, outputRoot: config.comparisonRoot, toolsDir,
    controlRoot: config.controlRoot, stagingRoot: config.stagingRoot,
    denyPaths: config.denyPaths || [bootstrap.state.dbPath, bootstrap.state.roots.N, bootstrap.state.roots.T,
      bootstrap.state.roots.R, bootstrap.state.journalRoot, config.authorityRoot, config.stagingRoot, config.controlRoot],
    rawExpectations: [c1Expectations, c2Expectations]
  });
  return Object.freeze({
    comparisonResult: Object.freeze({ archiveStatus: prepared.status, nativeAdmissionStatus: 'BLOCKED',
      fullPointAdmission: false, controlBindingReceipt }),
    preparationRef: prepared.recordRef
  });
}

function processIdentity() { return require('./pilot-component-authority-process').currentProcessIdentity(); }

module.exports = { c2ContinuityRequest, armC2UnreservedFault, phase2EngineToolsDir,
  assertFreshC1Head, armConfiguredC2Fault, armC2CareFault, mergeC2UnreservedContinuity,
  mergeC2ContinuityInPhase2, runLiveContinuityPendingProbes, captureRawExpectations,
  assertStableControlViewDoesNotRehashOracle, prepareComparison,
  normalizeProtectedContinuityPending: require('./pilot-care-worker').normalizeProtectedContinuityPending,
  processIdentity };
