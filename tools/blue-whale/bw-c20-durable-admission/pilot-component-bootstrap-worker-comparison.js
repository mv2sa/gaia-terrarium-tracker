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

module.exports = { compareCuts };
