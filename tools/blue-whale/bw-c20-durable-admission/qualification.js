'use strict';

function qualifiesResearchScope(options, result) {
  if (options.simulated || !result.success || options.traceMode !== 'classic' || options.cuts !== 2 ||
      [...options.engines].sort().join(',') !== 'borg,restic' || [...options.scales].sort((a, b) => a - b).join(',') !== '128,512,2048' ||
      result.scaleResults.length !== 3) return false;
  return result.scaleResults.every(scale => scale.publishedRecords.length === 3 && scale.multiCutRetentions.length === 2 &&
    scale.multiCutRetentions.every(check => check.oracleVerification.matched && ['restic', 'borg'].includes(check.engine) && check.reconstruction?.namespaceType === 'bwrap'));
}

module.exports = { qualifiesResearchScope };
