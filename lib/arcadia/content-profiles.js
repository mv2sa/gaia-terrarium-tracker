'use strict';

// Named test profiles (docs/projects/project-arcadia.md → "Named test profiles"; frozen list in
// lib/arcadia-contract.json → test_profiles). Each profile is a *declarative* options patch
// validated by validate-scenario-options.js — never a bespoke code branch — layered on top of the
// same base generator that produces `showcase`. `overrides` passed to `buildArcadiaScenario`
// layer on top of the chosen profile using the identical validated-patch mechanism.

const PROFILE_PATCHES = {
  // Pristine populated Arcadia; the default evaluator journey. No overrides needed — this *is*
  // the base scenario.
  showcase: {},

  // Adds extra, explicitly labeled sensor telemetry gaps near the recent high-resolution window
  // (beyond the one gap every profile already carries) so gap/chart handling has more than one
  // example to exercise.
  'sensor-gap': { extraSensorGapOffsetDays: [-6, -13] },

  // Marks every external integration (Pi, camera, Oracle provider) as unavailable in the
  // provenance/integration-status metadata while Arcadia's own local simulators stay safe.
  'offline-integrations': { offlineIntegrations: true },

  // A newly/partially provisioned workspace: a much shorter rolling window so empty and
  // insufficient-data states are honest rather than backfilled to look complete.
  'partial-history': { rollingDays: 14, highResolutionDays: 14, partialHistory: true },

  // Keeper edits, notes, and corrections layered on the pristine scenario, used to verify
  // sandbox persistence and then reset back to the canonical showcase state.
  mutated: { mutationNote: 'Keeper note: mist reservoir topped off and cork branch re-secured after routine cleaning.' }
};

function knownProfileNames() {
  return Object.keys(PROFILE_PATCHES);
}

function profilePatch(name) {
  if (name === undefined || name === null) return {};
  const patch = PROFILE_PATCHES[name];
  if (!patch) {
    throw new Error(`Unknown Arcadia scenario profile "${name}". Known profiles: ${knownProfileNames().join(', ')}.`);
  }
  // Defensive copy (and a fresh array copy for any array-valued key) so callers can never mutate
  // the shared named-profile source of truth.
  const copy = { ...patch };
  if (Array.isArray(patch.extraSensorGapOffsetDays)) copy.extraSensorGapOffsetDays = [...patch.extraSensorGapOffsetDays];
  return copy;
}

module.exports = { knownProfileNames, profilePatch };
