'use strict';

// Validates the raw arguments to `buildArcadiaScenario({ anchorDate, seed, profile, overrides })`
// before any generation work runs. Every failure here throws a synchronous, descriptive Error —
// deterministic validation errors rather than a silent fallback or a random failure (Project
// Arcadia fake-integration convention applied to the generator's own public API).

const { isValidDateStr } = require('./scenario-clock');
const { knownProfileNames } = require('./content-profiles');

const DEFAULT_SEED = 'arcadia-scenario-seed-v1';

function validateAnchorDate(anchorDate) {
  if (anchorDate === undefined || anchorDate === null) return null;
  if (!isValidDateStr(anchorDate)) {
    throw new Error(`Arcadia scenario anchorDate must be a valid "YYYY-MM-DD" string; received ${JSON.stringify(anchorDate)}.`);
  }
  return anchorDate;
}

function validateSeed(seed) {
  if (seed === undefined || seed === null) return DEFAULT_SEED;
  if (typeof seed !== 'string' || seed.trim().length === 0) {
    throw new Error(`Arcadia scenario seed must be a non-empty string; received ${JSON.stringify(seed)}.`);
  }
  return seed;
}

function validateProfileName(profile) {
  if (profile === undefined || profile === null) return null;
  const known = knownProfileNames();
  if (typeof profile !== 'string' || !known.includes(profile)) {
    throw new Error(`Arcadia scenario profile must be one of: ${known.join(', ')}; received ${JSON.stringify(profile)}.`);
  }
  return profile;
}

function validateOverridesShape(overrides) {
  if (overrides === undefined || overrides === null) return {};
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('Arcadia scenario overrides must be a plain object.');
  }
  return overrides;
}

// Returns a normalized `{ anchorDate, seed, profile, overrides }` (anchorDate may be null,
// meaning "use the rolling default"). Detailed override *key* validation is delegated to
// validate-scenario-options.js so both profiles and overrides share one schema.
function validateScenarioInput(input = {}) {
  if (input === undefined || input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('buildArcadiaScenario() expects an options object.');
  }
  return {
    anchorDate: validateAnchorDate(input.anchorDate),
    seed: validateSeed(input.seed),
    profile: validateProfileName(input.profile),
    overrides: validateOverridesShape(input.overrides)
  };
}

module.exports = { validateScenarioInput };
