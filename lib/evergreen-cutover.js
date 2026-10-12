'use strict';

const CAPABILITIES = Object.freeze([
  'baseline_migration',
  'nullable_wire_contract',
  'resident_context_runtime',
  'residentless_creation',
  'residentless_ui',
  'identity_shadow_runtime'
]);

class EvergreenCutoverError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EvergreenCutoverError';
    this.code = code;
  }
}

function cutoverEnabled(value) {
  if (value === undefined || value === null || value === '') return true;
  if (value === true || value === '1') return true;
  if (value === false || value === '0') return false;
  throw new EvergreenCutoverError('EVERGREEN_CUTOVER_INVALID', 'EVERGREEN_CUTOVER must be unset, 0, or 1.');
}

function evergreenCutover(value) {
  const enabled = cutoverEnabled(value);
  return Object.freeze(CAPABILITIES.reduce((state, capability) => {
    state[capability] = enabled;
    return state;
  }, { enabled }));
}

module.exports = { evergreenCutover };
