'use strict';

// Builds the Arcadia terrarium-registry fixture section. This mirrors the shape of a real
// registry entry (lib/services/registry.js / lib/services/terrariums.js) but is never written
// into the real registry — Arcadia stays intercepted before `resolveTerrarium()`'s real-registry
// fallback (docs/projects/project-arcadia.md → "Demo-aware request scope").

const arcadiaContract = require('../arcadia-contract.json');

function buildRegistry() {
  const { identity } = arcadiaContract;
  return {
    default_terrarium: identity.terrarium_id,
    terrariums: [{
      id: identity.terrarium_id,
      name: identity.terrarium_name,
      resident: identity.resident_name,
      species: identity.species_common_name,
      theme: 'tropical',
      has_camera: true,
      has_sensors: true,
      demo: true,
      synthetic: identity.synthetic === true
    }]
  };
}

module.exports = { buildRegistry };
