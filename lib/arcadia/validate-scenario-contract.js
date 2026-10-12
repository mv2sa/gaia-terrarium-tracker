'use strict';

// Cross-file referential integrity and contract-minimum checks for an assembled Arcadia scenario.
// Used both internally by scenario-engine.js (thrown as a build-time self-check, so a regression
// in any generator module fails loudly instead of shipping a quietly-broken fixture) and directly
// by tests/arcadia/scenario-generator.test.js. Every check here reads `lib/arcadia-contract.json`
// rather than restating its numbers, so this file cannot silently drift from the machine contract
// it is meant to enforce.
//
// Contract-*minimum* checks are skipped when `options.partialHistory` is true: the
// `partial-history` profile exists specifically to exercise honest "not enough history yet"
// states (docs/projects/project-arcadia.md → "Named test profiles"), so it is expected — not a
// bug — to fall under most volume minimums. Referential-integrity and shape checks still always
// apply, because a dangling reference or a missing section is never acceptable at any profile.

const arcadiaContract = require('../arcadia-contract.json');
const { factById } = require('./content-species-facts');
const { zonedWallTimeToInstant } = require('../trend-window');

const ARCADIA_TIMEZONE = 'America/Los_Angeles';

function fail(errors, message) {
  errors.push(message);
}

function checkFixtureSections(scenario, errors) {
  for (const section of arcadiaContract.content.required_fixture_sections) {
    if (!(section in scenario)) fail(errors, `Missing required fixture section "${section}".`);
  }
}

function checkBaselineSections(baseline, errors) {
  for (const section of arcadiaContract.content.required_baseline_sections) {
    if (!(section in baseline)) fail(errors, `Missing required baseline section "${section}".`);
  }
  for (const section of arcadiaContract.content.required_schedule_sections) {
    if (!(section in (baseline.schedules || {}))) fail(errors, `Missing required schedule section "${section}".`);
  }
  for (const field of arcadiaContract.content.required_environment_targets) {
    if (!(field in (baseline.environment_targets || {}))) fail(errors, `Missing required environment_targets field "${field}".`);
  }
}

function toEntries(observations) {
  if (observations instanceof Map) return [...observations.entries()];
  if (observations && typeof observations === 'object') return Object.entries(observations);
  return [];
}

function checkAssetReferences(scenario, errors) {
  const assetIds = new Set((scenario.assets || []).map(asset => asset.id));
  for (const requiredId of arcadiaContract.content.required_asset_ids) {
    if (!assetIds.has(requiredId)) fail(errors, `Missing required asset id "${requiredId}".`);
  }
  for (const requiredField of arcadiaContract.provenance.required_asset_fields) {
    for (const asset of scenario.assets || []) {
      if (!(requiredField in asset)) fail(errors, `Asset "${asset.id}" is missing required field "${requiredField}".`);
    }
  }
  const dangling = [];
  for (const [, entries] of toEntries(scenario.observations)) {
    for (const entry of entries) {
      if (entry.asset_id && !assetIds.has(entry.asset_id)) dangling.push(entry.asset_id);
    }
  }
  for (const upload of scenario.uploads || []) {
    if (upload.asset_id && !assetIds.has(upload.asset_id)) dangling.push(upload.asset_id);
  }
  for (const badId of new Set(dangling)) fail(errors, `Observation/upload references unknown asset id "${badId}".`);
}

function checkSensorIdentity(sensorHistory, errors) {
  if (!sensorHistory) return;
  const [identityA, identityB] = arcadiaContract.content.sensor_identity;
  if (!Array.isArray(sensorHistory.probe_labels) || sensorHistory.probe_labels.length < arcadiaContract.content.minimum_sensor_probes) {
    fail(errors, `Expected at least ${arcadiaContract.content.minimum_sensor_probes} sensor probes, found ${sensorHistory?.probe_labels?.length || 0}.`);
  }
  for (const row of (sensorHistory.rows || []).slice(0, 5)) {
    if (!(identityA in row)) fail(errors, `Sensor row is missing identity field "${identityA}".`);
    if (row.probes && Object.keys(row.probes).some(label => !sensorHistory.probe_labels.includes(label))) {
      fail(errors, `Sensor row has a probe label outside probe_labels (identity must be keyed by "${identityB}", not channel).`);
    }
  }
}

function checkFactReferences(observations, errors) {
  const dangling = new Set();
  for (const [, entries] of toEntries(observations)) {
    for (const entry of entries) {
      for (const factId of entry.fact_ids || []) {
        if (!factById(factId)) dangling.add(factId);
      }
    }
  }
  for (const badId of dangling) fail(errors, `Observation references unknown species-fact id "${badId}".`);
}

function checkProvenance(provenance, errors) {
  for (const field of arcadiaContract.provenance.required_artifact_fields) {
    if (!(field in (provenance || {}))) fail(errors, `Provenance is missing required field "${field}".`);
  }
  const forbidden = arcadiaContract.provenance.forbidden_sources;
  const restated = new Set(provenance?.forbidden_sources || []);
  for (const source of forbidden) {
    if (!restated.has(source)) fail(errors, `Provenance does not restate forbidden source "${source}".`);
  }
}

function checkObservationStates(includedStates, options, errors) {
  if (options.partialHistory) return;
  for (const state of arcadiaContract.content.required_observation_states) {
    if (!includedStates.has(state)) fail(errors, `Missing required observation state "${state}" in the generated window.`);
  }
}

function validatedSensorOmissionCount(sensorHistory, errors) {
  const omissions = sensorHistory?.omissions;
  if (omissions === undefined) return 0;
  if (!Array.isArray(omissions)) {
    fail(errors, 'Sensor omissions must be an array.');
    return 0;
  }
  const rowTimestamps = new Set((sensorHistory.rows || []).map(row => row?.timestamp).filter(Boolean));
  const seen = new Set();
  let valid = 0;
  for (const omission of omissions) {
    const keys = omission && typeof omission === 'object' && !Array.isArray(omission)
      ? Object.keys(omission).sort().join(',') : '';
    if (keys !== 'reason,timestamp,timezone') {
      fail(errors, 'Sensor omission has an invalid shape.');
      continue;
    }
    const { timestamp, reason, timezone } = omission;
    if (typeof timestamp !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(timestamp) ||
        reason !== 'nonexistent_civil_time' || timezone !== ARCADIA_TIMEZONE || seen.has(timestamp) || rowTimestamps.has(timestamp)) {
      fail(errors, `Sensor omission is invalid or duplicated: ${String(timestamp)}.`);
      continue;
    }
    const [date, time] = timestamp.split('T');
    if (Number.isFinite(zonedWallTimeToInstant(date, time, ARCADIA_TIMEZONE))) {
      fail(errors, `Sensor omission does not name a nonexistent civil time: ${timestamp}.`);
      continue;
    }
    seen.add(timestamp);
    valid += 1;
  }
  return valid;
}

function checkVolumeMinimums(scenario, meta, options, errors, validSensorOmissions) {
  if (options.partialHistory) return;
  const history = arcadiaContract.history;
  if (meta.observationCount < history.minimum_observation_entries) {
    fail(errors, `Expected at least ${history.minimum_observation_entries} observations, found ${meta.observationCount}.`);
  }
  const sensorRowCount = scenario.sensor_history?.rows?.length || 0;
  if (sensorRowCount + validSensorOmissions < history.minimum_sensor_rows) {
    fail(errors, `Expected at least ${history.minimum_sensor_rows} sensor rows or documented nonexistent-time omissions, found ${sensorRowCount + validSensorOmissions}.`);
  }
  if (meta.recentObservationCount < history.minimum_recent_observation_entries) {
    fail(errors, `Expected at least ${history.minimum_recent_observation_entries} recent observations, found ${meta.recentObservationCount}.`);
  }
  if (meta.recentObservationDays < history.minimum_recent_observation_days) {
    fail(errors, `Expected at least ${history.minimum_recent_observation_days} distinct recent observation days, found ${meta.recentObservationDays}.`);
  }
  if (meta.showcaseDayCount < history.minimum_showcase_day_observations) {
    fail(errors, `Expected at least ${history.minimum_showcase_day_observations} showcase-day observations, found ${meta.showcaseDayCount}.`);
  }
  if ((scenario.assets || []).length < arcadiaContract.content.minimum_assets) {
    fail(errors, `Expected at least ${arcadiaContract.content.minimum_assets} assets, found ${(scenario.assets || []).length}.`);
  }
}

// `scenario` is the fully assembled object from scenario-engine.js; `meta` carries a few plain
// counts the engine already computed while assembling (observationCount, recentObservationCount,
// recentObservationDays, showcaseDayCount, includedStates) so this file never has to re-derive
// them from raw offsets and risk a second, divergent counting rule.
function validateScenarioContract(scenario, meta, options) {
  const errors = [];
  checkFixtureSections(scenario, errors);
  checkBaselineSections(scenario.baseline || {}, errors);
  checkAssetReferences(scenario, errors);
  checkFactReferences(scenario.observations, errors);
  checkSensorIdentity(scenario.sensor_history, errors);
  const validSensorOmissions = validatedSensorOmissionCount(scenario.sensor_history, errors);
  checkProvenance(scenario.provenance, errors);
  checkObservationStates(meta.includedStates, options, errors);
  checkVolumeMinimums(scenario, meta, options, errors, validSensorOmissions);
  return { valid: errors.length === 0, errors };
}

function assertScenarioContract(scenario, meta, options) {
  const result = validateScenarioContract(scenario, meta, options);
  if (!result.valid) {
    throw new Error(`Arcadia scenario failed contract validation:\n- ${result.errors.join('\n- ')}`);
  }
  return result;
}

module.exports = { validateScenarioContract, assertScenarioContract };
