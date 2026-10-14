'use strict';

const V10_COHORTS = Object.freeze([
  'observation_append', 'profile_put', 'profile_delete', 'care_append',
  'care_length_append', 'care_preference_replace', 'continuity_merge'
]);
const V10_WORKFLOWS = Object.freeze(['weight_record', 'length_record', 'length_preference']);
const REQUIRED_FLAGS = Object.freeze([
  'careEnabled', 'lengthEnabled', 'lengthPreferenceEnabled', 'continuityEnabled'
]);
const FORBIDDEN_FLAGS = Object.freeze([
  'birthEnabled', 'reservedPublication', 'recoveryEnabled', 'authOutboxEnabled'
]);

function mismatch(message) {
  return Object.assign(new Error(message), { code: 'SOURCE_CONTRACT_MISMATCH' });
}

function ownPlainOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)) {
    throw mismatch('Care continuity options must be plain data');
  }
  let keys;
  try { keys = Reflect.ownKeys(options); }
  catch (_) { throw mismatch('Care continuity options are not inspectable data'); }
  if (keys.some(key => typeof key !== 'string')) throw mismatch('Care continuity options contain unsupported keys');
  const values = Object.create(null);
  for (const key of keys) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(options, key); }
    catch (_) { throw mismatch('Care continuity options are not inspectable data'); }
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw mismatch(`Care continuity option ${key} must be a data property`);
    values[key] = descriptor.value;
  }
  return values;
}

function assertCareContinuityOptions(options) {
  const values = ownPlainOptions(options);
  if (values.careContinuityEnabled === false) return false;
  if (values.careContinuityEnabled !== true) {
    throw mismatch('careContinuityEnabled must be explicitly true when supplied');
  }
  if (REQUIRED_FLAGS.some(flag => values[flag] !== true)) {
    throw mismatch('careContinuityEnabled requires care, length, length preference and continuity');
  }
  if (FORBIDDEN_FLAGS.some(flag => values[flag] === true)) {
    throw mismatch('careContinuityEnabled cannot combine with birth, reserved, recovery or auth outbox');
  }
  return true;
}

function isCareContinuityEnrollment(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.contractVersion !== 10 ||
      payload.careContinuityEnabled !== true || !Array.isArray(payload.enabledCohorts) ||
      !Array.isArray(payload.careWorkflows)) return false;
  return payload.enabledCohorts.length === V10_COHORTS.length &&
    payload.enabledCohorts.every((name, index) => name === V10_COHORTS[index]) &&
    payload.careWorkflows.length === V10_WORKFLOWS.length &&
    payload.careWorkflows.every((name, index) => name === V10_WORKFLOWS[index]) &&
    !FORBIDDEN_FLAGS.some(flag => payload[flag] === true);
}

function assertCareContinuityEnrollment(payload) {
  if (!isCareContinuityEnrollment(payload)) throw mismatch('Signed care continuity enrollment is not the exact v10 tuple');
  return true;
}

module.exports = {
  V10_COHORTS,
  V10_WORKFLOWS,
  REQUIRED_FLAGS,
  FORBIDDEN_FLAGS,
  readCareContinuityFlag: require('./pilot-component-authority-contract').readCareContinuityFlag,
  assertCareContinuityOptions,
  isCareContinuityEnrollment,
  assertCareContinuityEnrollment
};
