'use strict';

const { types } = require('util');

// Pure closed contract and options classifier for v11 weight-unit preference custody.
// This is pure classification and validation; no authority state or issuer capabilities are granted.

const V11_COHORTS = Object.freeze([
  'observation_append', 'profile_put', 'profile_delete', 'care_append',
  'care_weight_unit_preference_replace'
]);
const V11_WORKFLOWS = Object.freeze(['weight_record', 'weight_unit_preference']);
const REQUIRED_FLAGS = Object.freeze(['careEnabled', 'weightPreferenceEnabled']);
const FORBIDDEN_FLAGS = Object.freeze([
  'lengthEnabled', 'lengthPreferenceEnabled', 'careContinuityEnabled', 'continuityEnabled',
  'birthEnabled', 'reservedPublication', 'recoveryEnabled', 'authOutboxEnabled'
]);

function mismatch(message) {
  return Object.assign(new Error(message), { code: 'SOURCE_CONTRACT_MISMATCH' });
}

function ownPlainOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || types.isProxy(options) ||
      (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null)) {
    throw mismatch('Weight preference options must be plain data');
  }
  let keys;
  try { keys = Reflect.ownKeys(options); }
  catch (_) { throw mismatch('Weight preference options are not inspectable data'); }
  if (keys.some(key => typeof key !== 'string')) throw mismatch('Weight preference options contain unsupported keys');
  const values = Object.create(null);
  for (const key of keys) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(options, key); }
    catch (_) { throw mismatch('Weight preference options are not inspectable data'); }
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw mismatch(`Weight preference option ${key} must be a data property`);
    values[key] = descriptor.value;
  }
  return values;
}

function assertWeightPreferenceOptions(options) {
  const values = ownPlainOptions(options);
  if (values.weightPreferenceEnabled === false) return false;
  if (values.weightPreferenceEnabled !== true) {
    throw mismatch('weightPreferenceEnabled must be explicitly true when supplied');
  }
  if (REQUIRED_FLAGS.some(flag => values[flag] !== true)) {
    throw mismatch('weightPreferenceEnabled requires careEnabled and weightPreferenceEnabled');
  }
  if (FORBIDDEN_FLAGS.some(flag => values[flag] === true)) {
    throw mismatch('weightPreferenceEnabled cannot combine with length, continuity, birth, reserved, recovery or auth outbox');
  }
  return true;
}

function isWeightPreferenceEnrollment(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.contractVersion !== 11 ||
      payload.weightPreferenceEnabled !== true || !Array.isArray(payload.enabledCohorts) ||
      !Array.isArray(payload.careWorkflows)) return false;
  return payload.enabledCohorts.length === V11_COHORTS.length &&
    payload.enabledCohorts.every((name, index) => name === V11_COHORTS[index]) &&
    payload.careWorkflows.length === V11_WORKFLOWS.length &&
    payload.careWorkflows.every((name, index) => name === V11_WORKFLOWS[index]) &&
    !FORBIDDEN_FLAGS.some(flag => payload[flag] === true);
}

function assertWeightPreferenceEnrollment(payload) {
  if (!isWeightPreferenceEnrollment(payload)) {
    throw mismatch('Signed weight preference enrollment is not the exact v11 tuple');
  }
  return true;
}

function readWeightPreferenceFlag(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || types.isProxy(options)) {
    throw Object.assign(new Error('Weight preference options must be inspectable own data'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  const proto = Object.getPrototypeOf(options);
  if (proto !== Object.prototype && proto !== null) {
    throw Object.assign(new Error('Weight preference options must have a plain prototype'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(options, 'weightPreferenceEnabled'); }
  catch (_) { throw Object.assign(new Error('Weight preference opt-in is not inspectable'), { code: 'SOURCE_CONTRACT_MISMATCH' }); }
  if (!descriptor) return false;
  if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'boolean') {
    throw Object.assign(new Error('weightPreferenceEnabled must be an explicit boolean data property'), { code: 'SOURCE_CONTRACT_MISMATCH' });
  }
  return descriptor.value;
}

module.exports = {
  V11_COHORTS,
  V11_WORKFLOWS,
  REQUIRED_FLAGS,
  FORBIDDEN_FLAGS,
  readWeightPreferenceFlag,
  assertWeightPreferenceOptions,
  isWeightPreferenceEnrollment,
  assertWeightPreferenceEnrollment
};
