'use strict';

// Test-only helpers for building deterministic Arcadia scenarios (lib/arcadia/scenario-engine.js)
// across the frozen named profiles (lib/arcadia-contract.json -> test_profiles). Reads the same
// contract every production module reads instead of re-declaring the profile list, so this file
// can never drift from the canonical set. Production code must never import from tests/ -- this
// module only ever flows the other way (test -> lib).
//
// Per docs/projects/project-arcadia.md -> "Reusable scenario API": "The runtime default uses a
// rolling anchor date; tests always pass a fixed anchor date." Every helper here defaults to a
// fixed anchor/seed pair so repeated calls in the same test run are byte-for-byte reproducible.

const contract = require('../../../lib/arcadia-contract.json');
const { buildArcadiaScenario } = require('../../../lib/arcadia/scenario-engine');

// Deliberately distinct from other Arcadia suites' fixed anchors (e.g. scenario-generator.test.js
// and arcadia-materialize-workspace.test.js both anchor elsewhere) so a shared require cache or
// accidental cross-file state never masks a real bug with an accidental date collision.
const FIXED_ANCHOR_DATE = '2026-05-18';
const FIXED_SEED = 'arcadia-testkit-fixed-seed';

const ALL_PROFILES = Object.freeze([...contract.test_profiles]);

function buildFixedScenario({ profile, seed = FIXED_SEED, anchorDate = FIXED_ANCHOR_DATE, overrides } = {}) {
  return buildArcadiaScenario({ anchorDate, seed, profile, overrides });
}

module.exports = {
  FIXED_ANCHOR_DATE,
  ALL_PROFILES,
  buildFixedScenario
};
