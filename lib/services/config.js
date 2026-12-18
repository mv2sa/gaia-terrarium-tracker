'use strict';

const { resolveScopedTerrariumPaths } = require('../resolve-scoped-terrarium-paths');
const { validateOverviewSensor } = require('../overview-sensor-selection');
const { createDurableAtomicWriter } = require('../occupancy-persistence');

function validateConfigUpdates(updates, terrariumId) {
  if (!Object.hasOwn(updates, 'overviewSensor')) return updates;
  return { ...updates, overviewSensor: validateOverviewSensor(updates.overviewSensor, terrariumId) };
}

function createConfigService(deps) {
  const {
    fs,
    getTerrariumPaths,
    withConfigDefaults,
    logger,
    writeDurably = createDurableAtomicWriter({ fs })
  } = deps;

  // Accepts either a bare terrarium id (re-derived through the real registry, for legacy/
  // non-request-scoped callers) or an already-resolved tPaths object -- e.g. req.tPaths, which
  // may be a demo-scoped session workspace tPaths. Passing the resolved object through instead
  // of re-deriving from `.terrariumId` is what keeps demo config reads/writes inside the demo
  // workspace instead of silently falling back to the real default terrarium's config.
  function loadConfig(terrariumIdOrTPaths, { strict = false } = {}) {
    const tPaths = resolveScopedTerrariumPaths(terrariumIdOrTPaths, getTerrariumPaths);
    if (strict) {
      let config;
      try { config = JSON.parse(fs.readFileSync(tPaths.configFile, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return withConfigDefaults({}); throw error; }
      if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid config object');
      return withConfigDefaults(config);
    }
    if (fs.existsSync(tPaths.configFile)) {
      try {
        const config = JSON.parse(fs.readFileSync(tPaths.configFile, 'utf8'));
        return withConfigDefaults(config);
      } catch (e) {
        logger.error('Error parsing config:', e);
      }
    }
    return withConfigDefaults({});
  }

  function saveConfig(config, terrariumIdOrTPaths) {
    const tPaths = resolveScopedTerrariumPaths(terrariumIdOrTPaths, getTerrariumPaths);
    if (!fs.existsSync(tPaths.notesDir)) {
      fs.mkdirSync(tPaths.notesDir, { recursive: true });
    }
    writeDurably(tPaths.configFile, JSON.stringify(withConfigDefaults(config), null, 2));
  }

  return { loadConfig, saveConfig };
}

module.exports = { createConfigService, validateConfigUpdates };
