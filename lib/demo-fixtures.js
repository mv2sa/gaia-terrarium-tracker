'use strict';

// Compatibility facade over the single source of scenario truth: `buildArcadiaScenario()`
// (lib/arcadia/scenario-engine.js), driven by `lib/arcadia-contract.json`'s canonical identity.
// This module intentionally no longer contains any hand-written demo content of its own -- the
// old `demo-tropical` / "Fern" thin fixture is gone. Anything that used to import a fixed,
// hard-coded fixture from here now gets the full deterministic rolling `demo-arcadia` scenario
// instead, so there is exactly one place (`lib/arcadia/scenario-engine.js`) that defines what
// Demo Mode contains.
const contract = require('./arcadia-contract.json');
const { buildArcadiaScenario } = require('./arcadia/scenario-engine');
const { formatLocalDateStr } = require('./arcadia/scenario-clock');
const { buildSetupChecks } = require('./setup-checks');

const DEMO_FIXTURE_VERSION = contract.contract_version;
const DEMO_TERRARIUM_ID = contract.identity.terrarium_id;
const DEMO_RESIDENT_ID = contract.identity.resident_id;

// `buildDemoFixtures(options)` builds the full rolling scenario (see
// `lib/arcadia/scenario-engine.js` for `{ anchorDate, seed, profile, overrides }`). Omitting
// `anchorDate` rolls forward with the current local date, which is the desired live-provisioning
// behavior; tests should always pass a fixed `anchorDate` for deterministic assertions.
function buildDemoFixtures(options = {}) {
  return buildArcadiaScenario(options);
}

// A cheap, bounded description of the Demo Mode fixture contract for introspection endpoints
// (e.g. `GET /api/demo/fixtures`). Deliberately reads only the small, static
// `lib/arcadia-contract.json` -- it never builds the full scenario, so it stays useful without
// ever risking a multi-megabyte response for what is meant to be a lightweight capability check.
function describeArcadiaFixtures() {
  return {
    contract_version: contract.contract_version,
    identity: contract.identity,
    anchor_date: formatLocalDateStr(new Date()),
    anchor_strategy: contract.history.anchor_strategy,
    history: contract.history,
    required_fixture_sections: contract.content.required_fixture_sections,
    test_profiles: contract.test_profiles,
    budgets: contract.budgets,
    // These booleans are a permanent contract guarantee of Demo Mode (see
    // `contract.provenance.forbidden_sources`), not a property of any one generated scenario --
    // stating them here costs nothing and lets a caller confirm the guarantee without ever
    // building a scenario.
    provenance: {
      generation_source: contract.provenance.generation_source,
      contains_real_photos: true,
      contains_unredacted_private_photos: false,
      contains_real_animal_records: false,
      contains_live_pi_data: false,
      contains_live_ai_output: false,
      forbidden_sources: contract.provenance.forbidden_sources
    }
  };
}

// A deterministic setup-validation snapshot for a demo-scoped `tPaths` (as produced by
// `lib/services/demo-scope.js`'s `buildDemoTPaths()`), reusing `lib/setup-checks.js`'s
// `buildSetupChecks()` exactly the way `lib/services/demo.js`'s `getDemoSetupChecks()` already
// does for the legacy fixture-read route. `buildSetupChecks()` defaults to
// `source: 'passive_setup_validation'` / `live_checks_performed: false` and never reaches out to
// Pi/camera/SMTP, so a demo session's onboarding checklist reflects the materialized workspace
// on disk instead of ever performing a live check against hardware that doesn't exist for it.
function demoSetupValidationSnapshot(tPaths) {
  const terrarium = (tPaths && tPaths.terrarium) || { id: DEMO_TERRARIUM_ID, demo: true };
  return buildSetupChecks({
    notesDir: tPaths && tPaths.notesDir,
    timelapseDir: tPaths && tPaths.notesDir,
    registryFileExists: true,
    terrariums: [terrarium],
    piApiUrl: 'demo-fixture',
    smtpCheck: { severity: 'info', summary: 'SMTP is not used in Demo Mode.', missing: [] }
  });
}

module.exports = {
  DEMO_FIXTURE_VERSION,
  DEMO_TERRARIUM_ID,
  DEMO_RESIDENT_ID,
  buildDemoFixtures,
  describeArcadiaFixtures,
  demoSetupValidationSnapshot
};
