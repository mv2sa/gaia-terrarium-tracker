'use strict';

// Comparison phase for the existing component process worker. This preserves
// its pinned-engine selection, denial paths, and result receipt unchanged.

const path = require('path');
const { runPilotControlComparison } = require('./pilot-control-runner');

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
}

function assertFreshPhase3Base(bootstrap, config, careContinuityEnabled = false) {
  if (config.expectedBaseSha256 && bootstrap.base.sha256 !== config.expectedBaseSha256) {
    throw new Error(`Phase 3 expected base ${config.expectedBaseSha256}, got ${bootstrap.base.sha256}`);
  }
  if (careContinuityEnabled && config.expectedHeadSha256 && bootstrap.state.headSha256 !== config.expectedHeadSha256) {
    bootstrap.close();
    throw new Error('Fresh v10 P3 head differs from the expected C2 handoff');
  }
}

function preparePilotControlArchivePair(options) {
  return require('./pilot-control-offline-comparison').preparePilotControlArchivePair(options);
}

function runPreparedPilotControlComparison(options) {
  return require('./pilot-control-offline-comparison').runPreparedPilotControlComparison(options);
}

module.exports = { compareCuts, assertFreshPhase2Base, assertFreshPhase3Base,
  preparePilotControlArchivePair, runPreparedPilotControlComparison };
