'use strict';

// Comparison phase for the existing component process worker. This preserves
// its pinned-engine selection, denial paths, and result receipt unchanged.

const path = require('path');
const { runPilotControlComparison } = require('./pilot-control-runner');

function phaseMode(config, phase = null, careContinuityEnabled = undefined) {
  const careWorker = require('./pilot-care-worker');
  const careEnabled = careContinuityEnabled === undefined
    ? careWorker.assertCareLengthMode(config, phase) : careContinuityEnabled;
  const weightPreferenceEnabled = careWorker.assertWeightPreferenceMode(config, phase);
  const preferenceWorker = weightPreferenceEnabled
    ? require('./pilot-weight-preference-worker')
    : config.lengthPreference === true ? require('./pilot-length-preference-worker') : null;
  if (weightPreferenceEnabled && ['p2', 'p3'].includes(phase)) {
    preferenceWorker.assertExpectedPhaseProof(config, phase);
  }
  if (weightPreferenceEnabled && ['p2', 'p3'].includes(phase)) {
    preferenceWorker.assertNoPendingPreference(config.authorityRoot);
  }
  return Object.freeze({
    careContinuityEnabled: careEnabled,
    preferenceWorker
  });
}

async function compareCuts(config, c1Control, c2Control) {
  const comparisonOutput = path.join(config.comparisonRoot, 'comparison');
  const comparisonResult = await runPilotControlComparison({
    cuts: [c1Control.controlView, c2Control.controlView],
    outputRoot: comparisonOutput,
    simulated: Boolean(config.simulated),
    toolsDir: config.toolsDir || undefined,
    denyPaths: config.denyPaths || []
  });
  return {
    tablesChecked41: comparisonResult.tablesChecked41,
    typedBytesMatched: comparisonResult.typedBytesMatched,
    legacyClassARootsMatched: comparisonResult.legacyClassARootsMatched,
    earlierCutVerifiedAfterLaterCut: comparisonResult.earlierCutVerifiedAfterLaterCut,
    engine: comparisonResult.engine
  };
}

function assertFreshPhase2Base(bootstrap, config, careContinuityEnabled = false) {
  if (config.expectedBaseSha256 && bootstrap.base.sha256 !== config.expectedBaseSha256) {
    bootstrap.close();
    throw new Error('Fresh process base differs from the expected preceding cut');
  }
  if (careContinuityEnabled) require('./pilot-care-continuity-worker').assertFreshC1Head(bootstrap, config);
  if (config.weightPreference === true && config.expectedHeadSha256 &&
      bootstrap.state.headSha256 !== config.expectedHeadSha256) {
    bootstrap.close();
    throw new Error('Fresh v11 P2 head differs from the expected preceding C1 handoff');
  }
}

function assertFreshPhase3Base(bootstrap, config, careContinuityEnabled = false) {
  if (config.expectedBaseSha256 && bootstrap.base.sha256 !== config.expectedBaseSha256) {
    throw new Error(`Phase 3 expected base ${config.expectedBaseSha256}, got ${bootstrap.base.sha256}`);
  }
  if (careContinuityEnabled && config.expectedHeadSha256 && bootstrap.state.headSha256 !== config.expectedHeadSha256) {
    bootstrap.close();
    throw new Error('Fresh v10 P3 head differs from the expected C2 handoff');
  }
  if (config.weightPreference === true && config.expectedHeadSha256 &&
      bootstrap.state.headSha256 !== config.expectedHeadSha256) {
    bootstrap.close();
    throw new Error('Fresh v11 P3 head differs from the expected C2 handoff');
  }
}

async function finishPhase2Comparison({ config, careContinuityEnabled, continuityWorker,
  preferenceWorker, engineToolsDir, bootstrap, c1Control, c2Control, c1Expectations,
  c2Expectations, c1Head, c2Cut, c2Head } = {}) {
  if (careContinuityEnabled) {
    const prepared = await continuityWorker.prepareComparison({ bootstrap, config, toolsDir: engineToolsDir,
      c1Control, c2Control, c1Expectations, c2Expectations, c1Head, c2Cut, c2Head });
    return { comparisonResult: prepared.comparisonResult, comparisonPreparationRef: prepared.preparationRef };
  }
  if (config.weightPreference === true) {
    const prepared = await preferenceWorker.prepareComparison({ bootstrap, config, toolsDir: engineToolsDir,
      c1Control, c2Control, c1Expectations, c2Expectations, c1Head, c2Cut, c2Head });
    return { comparisonResult: prepared.comparisonResult, comparisonPreparationRef: prepared.preparationRef };
  }
  return { comparisonResult: await compareCuts(config, c1Control, c2Control), comparisonPreparationRef: null };
}

function preparePilotControlArchivePair(options) {
  return require('./pilot-control-offline-comparison').preparePilotControlArchivePair(options);
}

function runPreparedPilotControlComparison(options) {
  return require('./pilot-control-offline-comparison').runPreparedPilotControlComparison(options);
}

module.exports = { compareCuts, assertFreshPhase2Base, assertFreshPhase3Base,
  phaseMode, finishPhase2Comparison,
  preparePilotControlArchivePair, runPreparedPilotControlComparison };
