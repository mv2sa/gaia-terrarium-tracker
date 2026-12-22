'use strict';

const { createRegistryService } = require('../services/registry');
const { createBaselineResidentHelpers } = require('../baseline-residents');
const { normalizeResidentReferenceScores } = require('../resident-reference-score');
const { writeFileAtomicDurable } = require('../atomic-write');
const { createCameraRetirement } = require('../camera-retirement');
const { stageCameraRemoval } = require('../camera-retirement-store');

function createRegistryGroup(deps) {
  const { fs, path, notesDir, registryFile, writeFileAtomicDurable: write = writeFileAtomicDurable } = deps;
  const cameraRetirement = createCameraRetirement({
    loadRegistry: options => service.loadRegistry(options),
    stageConfig: (terrariumId, cleanupOnly) => stageCameraRemoval({
      fs, path, authDir: path.join(notesDir, 'auth'), terrariumId, cleanupOnly
    })
  });
  const service = createRegistryService({
    ...deps,
    // Older journals bypass the restore-plan callback on replay. Both normal
    // startup and typed resume reach this write under the registry lock, after
    // journal validation and before journal removal or receipt publication.
    writeFileAtomicDurable(io, file, bytes, options) {
      if (file === registryFile) {
        const current = service.readRestoreRegistrySnapshot().registry;
        const present = new Set(current.terrariums.map(item => item.id));
        cameraRetirement.retireNewIds(present, JSON.parse(bytes.toString('utf8')));
      }
      return write(io, file, bytes, options);
    },
    terrariumScopeExemptApiPaths: ['/api/demo', '/api/overview', '/api/sensors/map', '/api/sensors/scan', '/api/sensors/history/exists'],
    logger: console
  });
  return { ...service, cameraRetirement };
}

function createBaselineResidentGroup(deps) {
  return createBaselineResidentHelpers({ ...deps, normalizeResidentReferenceScores });
}

module.exports = { createRegistryGroup, createBaselineResidentGroup };
