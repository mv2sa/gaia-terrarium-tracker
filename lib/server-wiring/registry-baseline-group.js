'use strict';

const { createRegistryService } = require('../services/registry');
const { createBaselineResidentHelpers } = require('../baseline-residents');
const { normalizeResidentReferenceScores } = require('../resident-reference-score');
const { createCameraPublication } = require('../camera-registry-publication');

function createRegistryGroup(deps) {
  const cameras = createCameraPublication(deps, () => service);
  const service = createRegistryService({
    ...deps,
    fs: cameras.registryFs,
    withFileMutationLockSync: cameras.lockRegistry,
    writeFileAtomicDurable: cameras.writeDurably,
    fsyncDirectory: cameras.syncPublicationDirectory,
    terrariumScopeExemptApiPaths: ['/api/demo', '/api/overview', '/api/sensors/map', '/api/sensors/scan', '/api/sensors/history/exists'],
    logger: console
  });
  return { ...service, ...cameras.operations };
}

function createBaselineResidentGroup(deps) {
  return createBaselineResidentHelpers({ ...deps, normalizeResidentReferenceScores });
}

module.exports = { createRegistryGroup, createBaselineResidentGroup };
