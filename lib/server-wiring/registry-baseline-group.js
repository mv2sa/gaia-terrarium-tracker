'use strict';

const { createRegistryService } = require('../services/registry');
const { createBaselineResidentHelpers } = require('../baseline-residents');
const { normalizeResidentReferenceScores } = require('../resident-reference-score');

function createRegistryGroup(deps) {
  return createRegistryService({
    ...deps,
    terrariumScopeExemptApiPaths: ['/api/demo', '/api/overview', '/api/sensors/map', '/api/sensors/scan', '/api/sensors/history/exists'],
    logger: console
  });
}

function createBaselineResidentGroup(deps) {
  return createBaselineResidentHelpers({ ...deps, normalizeResidentReferenceScores });
}

module.exports = { createRegistryGroup, createBaselineResidentGroup };
