'use strict';

const { createCareService } = require('../services/care');
const { createBaselineService } = require('../services/baseline');
const { createConfigService } = require('../services/config');
const { createAtomicBaselinePersistence } = require('../occupancy-persistence');

function createCareBaselineConfigGroup(deps) {
  const careService = createCareService();
  const persistBaseline = createAtomicBaselinePersistence({ fs: deps.fs });
  const baselineService = createBaselineService({
    ...deps,
    sanitizeEnvironmentTargets: careService.sanitizeEnvironmentTargets,
    persistBaseline,
    residentContextEnabled: deps.residentContextReader?.enabled === true
  });
  baselineService.persistBaseline = persistBaseline;
  const configService = createConfigService({
    fs: deps.fs, getTerrariumPaths: deps.getTerrariumPaths,
    withConfigDefaults: careService.withConfigDefaults, logger: console
  });
  return { ...careService, ...baselineService, ...configService,
    careService, baselineService, persistBaseline };
}

module.exports = { createCareBaselineConfigGroup };
