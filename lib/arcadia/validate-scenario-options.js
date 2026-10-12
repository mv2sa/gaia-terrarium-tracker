'use strict';

// Declarative "generation options" schema shared by named profiles (content-profiles.js) and the
// caller-supplied `overrides` argument to `buildArcadiaScenario`. Both are validated *patches*
// over the exact same option shape — never a second branch of generator logic — per
// docs/projects/project-arcadia.md → "Reusable scenario API": "Profiles and overrides are
// declarative data patches validated before generation, not branches copied across endpoints."

const arcadiaContract = require('../arcadia-contract.json');

const OBSERVATION_STATES = arcadiaContract.content.required_observation_states;

// Every key a profile/override patch may set, with a validator for its value. Unknown keys are a
// hard error (fail closed) so a typo in a profile/override can never silently no-op.
const OPTION_SCHEMA = {
  rollingDays: value => Number.isInteger(value) && value > 0,
  highResolutionDays: value => Number.isInteger(value) && value > 0,
  forceShowcaseState: value => value === null || OBSERVATION_STATES.includes(value),
  extraSensorGapOffsetDays: value => Array.isArray(value) && value.every(item => Number.isInteger(item) && item <= 0),
  offlineIntegrations: value => typeof value === 'boolean',
  partialHistory: value => typeof value === 'boolean',
  mutationNote: value => value === null || (typeof value === 'string' && value.trim().length > 0)
};

function defaultOptions() {
  return {
    rollingDays: arcadiaContract.history.rolling_days,
    highResolutionDays: arcadiaContract.history.high_resolution_days,
    forceShowcaseState: null,
    extraSensorGapOffsetDays: [],
    offlineIntegrations: false,
    partialHistory: false,
    mutationNote: null
  };
}

// Validates a raw patch object against OPTION_SCHEMA. Returns a shallow-copied, safe patch on
// success; throws a descriptive Error on any unknown key or invalid value (deterministic
// validation errors, never a silent fallback — Project Arcadia fail-closed convention).
function validateOptionsPatch(patch, { sourceLabel = 'options' } = {}) {
  if (patch === undefined || patch === null) return {};
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error(`Arcadia scenario ${sourceLabel} must be a plain object.`);
  }
  const sanitized = {};
  for (const [key, value] of Object.entries(patch)) {
    const validator = OPTION_SCHEMA[key];
    if (!validator) {
      throw new Error(`Arcadia scenario ${sourceLabel} has an unknown key "${key}".`);
    }
    if (!validator(value)) {
      throw new Error(`Arcadia scenario ${sourceLabel} has an invalid value for "${key}".`);
    }
    sanitized[key] = Array.isArray(value) ? [...value] : value;
  }
  return sanitized;
}

// Declarative merge: later patches win per-key over earlier ones; no deep merging of nested
// objects is needed because every option value above is a scalar, a flat array, or null.
function mergeOptions(...layers) {
  return Object.assign(defaultOptions(), ...layers);
}

module.exports = { defaultOptions, validateOptionsPatch, mergeOptions };
