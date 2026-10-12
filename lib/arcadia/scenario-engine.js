'use strict';

// Top-level orchestrator: `buildArcadiaScenario({ anchorDate, seed, profile, overrides })`.
// Wires validated input → merged declarative options (profile patch + overrides patch, both
// validated against the same schema) → every scenario-*/content-* builder → one assembled fixture
// object matching `lib/arcadia-contract.json` → content.required_fixture_sections, then
// self-checks the result with validate-scenario-contract.js before returning it. Per
// docs/projects/project-arcadia.md → "Reusable scenario API": "The runtime default uses a rolling
// anchor date; tests always pass a fixed anchor date" — so an omitted `anchorDate` here resolves
// to the real current local date (the one intentionally non-deterministic input), while every other
// input is pure/seeded and produces byte-for-byte identical output for the same arguments.

const { validateScenarioInput } = require('./validate-scenario-input');
const { profilePatch } = require('./content-profiles');
const { validateOptionsPatch, mergeOptions, defaultOptions } = require('./validate-scenario-options');
const { formatLocalDateStr, addDays, isoTimestamp } = require('./scenario-clock');
const { buildSourceLedger } = require('./content-species-facts');
const { buildRegistry } = require('./scenario-registry');
const { buildConfig } = require('./scenario-config');
const { buildBaseline } = require('./scenario-baseline');
const { buildSensorHistory } = require('./scenario-sensors');
const { buildObservations } = require('./scenario-observations');
const { buildCaretakerNotes } = require('./scenario-caretaker-notes');
const { buildUploads, buildUploadObservation } = require('./scenario-uploads');
const { buildAssets } = require('./scenario-assets');
const { buildProvenance } = require('./scenario-provenance');
const { assertScenarioContract } = require('./validate-scenario-contract');

function resolveAnchorDate(anchorDate) {
  return anchorDate || formatLocalDateStr(new Date());
}

function resolveOptions(profile, overrides) {
  const profilePatchValidated = validateOptionsPatch(profilePatch(profile), { sourceLabel: `profile "${profile || 'showcase'}"` });
  const overridesValidated = validateOptionsPatch(overrides, { sourceLabel: 'overrides' });
  return mergeOptions(defaultOptions(), profilePatchValidated, overridesValidated);
}

function toPlainObservations(observationsByDate) {
  return Object.fromEntries([...observationsByDate.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function computeObservationMeta(observationsByDate, anchorDate, highResolutionDays) {
  let observationCount = 0;
  let recentObservationCount = 0;
  let recentObservationDays = 0;
  let showcaseDayCount = 0;
  const recentFloor = addDays(anchorDate, -(highResolutionDays - 1));
  for (const [dateStr, entries] of observationsByDate.entries()) {
    const captureCount = entries.filter(entry => entry.type === 'observation').length;
    observationCount += captureCount;
    if (dateStr >= recentFloor && dateStr <= anchorDate) {
      recentObservationCount += captureCount;
      recentObservationDays += Number(captureCount > 0);
    }
    if (dateStr === anchorDate) showcaseDayCount = captureCount;
  }
  return { observationCount, recentObservationCount, recentObservationDays, showcaseDayCount };
}

function buildCaretakerNotesList(anchorDate, mutationNote) {
  return [...buildCaretakerNotes(anchorDate, { mutationNote }).entries()]
    .map(([date, entry]) => ({ date, ...entry }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

function foldUploadsIntoObservations(observationsByDate, uploads) {
  for (const upload of uploads) {
    const entries = observationsByDate.get(upload.date) || [];
    entries.push(buildUploadObservation(upload));
    observationsByDate.set(upload.date, entries);
  }
}

function buildArcadiaScenario(input = {}) {
  const { anchorDate: rawAnchorDate, seed, profile, overrides } = validateScenarioInput(input);
  const anchorDate = resolveAnchorDate(rawAnchorDate);
  const options = resolveOptions(profile, overrides);

  const { observationsByDate, includedStates, historyGap } = buildObservations(anchorDate, seed, options);
  const uploads = buildUploads(anchorDate, seed, options);
  const sensorHistory = buildSensorHistory(anchorDate, seed, options);
  foldUploadsIntoObservations(observationsByDate, uploads);
  const observationMeta = computeObservationMeta(observationsByDate, anchorDate, options.highResolutionDays);

  const scenario = {
    meta: {
      anchorDate,
      seed,
      profile: profile || 'showcase',
      options,
      generated_at: isoTimestamp(anchorDate, '00:00:00')
    },
    registry: buildRegistry(),
    baseline: buildBaseline(anchorDate),
    config: buildConfig(),
    observations: toPlainObservations(observationsByDate),
    sensor_history: sensorHistory,
    caretaker_notes: buildCaretakerNotesList(anchorDate, options.mutationNote),
    uploads,
    assets: buildAssets(),
    provenance: buildProvenance(anchorDate, options),
    source_ledger: buildSourceLedger(),
    history_gap: historyGap
  };

  const meta = { ...observationMeta, includedStates };
  assertScenarioContract(scenario, meta, options);

  return scenario;
}

module.exports = { buildArcadiaScenario };
