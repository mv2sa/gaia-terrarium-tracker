'use strict';

const { reconstructWeightPreferenceFromArtifacts } = require('./reconstruct');

function reconstructFromArtifacts(options) {
  return reconstructWeightPreferenceFromArtifacts(options);
}

module.exports = { reconstructFromArtifacts };
