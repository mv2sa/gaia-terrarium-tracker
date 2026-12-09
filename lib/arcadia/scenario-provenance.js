'use strict';

// Builds the top-level Arcadia fixture provenance object (lib/arcadia-contract.json →
// provenance.required_artifact_fields: `demo`, `generation_source`). Integration status fields
// describe only deterministic local adapters. The offline-integrations profile explicitly marks
// every adapter unavailable; the showcase profile names the simulator without implying live
// hardware, network, SMTP, or provider access.

const arcadiaContract = require('../arcadia-contract.json');
const { isoTimestamp } = require('./scenario-clock');
const { RESIDENT_PROFILE, ARCHIVED_RESIDENT_PROFILE } = require('./content-baseline');

const FIXTURE_VERSION = 3;

function buildIntegrationStatus(offlineIntegrations) {
  if (offlineIntegrations) {
    const status = 'explicitly_unavailable_offline_profile';
    return { pi: status, camera: status, oracle_provider: status, smtp: status };
  }
  return {
    pi: 'demo_simulator',
    camera: 'demo_simulator',
    oracle_provider: 'not_available_in_demo',
    smtp: 'not_available_in_demo'
  };
}

function buildProvenance(anchorDate, { offlineIntegrations }) {
  return {
    demo: true,
    generation_source: arcadiaContract.provenance.generation_source,
    fixture_version: FIXTURE_VERSION,
    generated_at: isoTimestamp(anchorDate, '00:00:00'),
    contains_real_photos: true,
    contains_unredacted_private_photos: false,
    contains_real_animal_records: false,
    contains_live_pi_data: false,
    contains_live_ai_output: false,
    forbidden_sources: [...arcadiaContract.provenance.forbidden_sources],
    resident_names: [RESIDENT_PROFILE.name, ARCHIVED_RESIDENT_PROFILE.name],
    integrations: buildIntegrationStatus(offlineIntegrations)
  };
}

module.exports = { buildProvenance };
