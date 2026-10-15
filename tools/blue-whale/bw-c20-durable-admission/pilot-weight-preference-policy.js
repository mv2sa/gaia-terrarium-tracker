'use strict';

// Pure typed policy wrapper for the weight-unit preference replacement.
// Uses the frozen WEIGHT_UNIT_DESCRIPTOR and delegates to the generic policy core.

const {
  WEIGHT_UNIT_DESCRIPTOR,
  PREFERENCE_REQUEST_FIELDS,
  PREFERENCE_BODY_FIELDS,
  PREFERENCE_OPERATION_FIELDS,
  PREFERENCE_PUBLICATION_FIELDS
} = require('./pilot-preference-family');
const {
  readPlain,
  isPreferencePath,
  validatePreferenceRequest,
  canonicalPreferenceRequestDigest,
  assertNativePreferenceBytes,
  validatePreferencePublication,
  validatePreferenceIdentity
} = require('./pilot-preference-policy-core');

const WEIGHT_UNIT_PREFERENCE_KIND = WEIGHT_UNIT_DESCRIPTOR.kind;
const WEIGHT_UNIT_PREFERENCE_VERSION = WEIGHT_UNIT_DESCRIPTOR.version;
const WEIGHT_UNIT_PREFERENCE_WORKFLOW = WEIGHT_UNIT_DESCRIPTOR.workflow;
const WEIGHT_UNIT_PREFERENCE_OPERATION = WEIGHT_UNIT_DESCRIPTOR.operation;
const WEIGHT_UNIT_PREFERENCE_MAX_BYTES = WEIGHT_UNIT_DESCRIPTOR.maxBytes;
const WEIGHT_UNIT_PREFERENCE_UNITS = WEIGHT_UNIT_DESCRIPTOR.units;
const WEIGHT_UNIT_PREFERENCE_PATH_PATTERN = WEIGHT_UNIT_DESCRIPTOR.pathPattern;
const WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS = PREFERENCE_REQUEST_FIELDS;
const WEIGHT_UNIT_PREFERENCE_BODY_FIELDS = PREFERENCE_BODY_FIELDS;
const WEIGHT_UNIT_PREFERENCE_OPERATION_FIELDS = PREFERENCE_OPERATION_FIELDS;
const WEIGHT_UNIT_PREFERENCE_PUBLICATION_FIELDS = PREFERENCE_PUBLICATION_FIELDS;

function isWeightPreferencePath(value) {
  return isPreferencePath(WEIGHT_UNIT_DESCRIPTOR, value);
}

function validateWeightPreferenceRequest(request) {
  return validatePreferenceRequest(WEIGHT_UNIT_DESCRIPTOR, request);
}

function canonicalWeightPreferenceRequestDigest(request) {
  return canonicalPreferenceRequestDigest(WEIGHT_UNIT_DESCRIPTOR, request);
}

function assertNativeWeightPreferenceBytes(bytes) {
  return assertNativePreferenceBytes(WEIGHT_UNIT_DESCRIPTOR, bytes);
}

function validateWeightPreferencePublication(pub) {
  return validatePreferencePublication(WEIGHT_UNIT_DESCRIPTOR, pub);
}

function validateWeightPreferenceIdentity(pub, key, normalized, prior) {
  return validatePreferenceIdentity(WEIGHT_UNIT_DESCRIPTOR, pub, key, normalized, prior);
}

module.exports = {
  WEIGHT_UNIT_PREFERENCE_KIND,
  WEIGHT_UNIT_PREFERENCE_VERSION,
  WEIGHT_UNIT_PREFERENCE_WORKFLOW,
  WEIGHT_UNIT_PREFERENCE_OPERATION,
  WEIGHT_UNIT_PREFERENCE_MAX_BYTES,
  WEIGHT_UNIT_PREFERENCE_UNITS,
  WEIGHT_UNIT_PREFERENCE_PATH_PATTERN,
  WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS,
  WEIGHT_UNIT_PREFERENCE_BODY_FIELDS,
  WEIGHT_UNIT_PREFERENCE_OPERATION_FIELDS,
  WEIGHT_UNIT_PREFERENCE_PUBLICATION_FIELDS,

  WEIGHT_PREFERENCE_KIND: WEIGHT_UNIT_PREFERENCE_KIND,
  WEIGHT_PREFERENCE_VERSION: WEIGHT_UNIT_PREFERENCE_VERSION,
  WEIGHT_PREFERENCE_WORKFLOW: WEIGHT_UNIT_PREFERENCE_WORKFLOW,
  WEIGHT_PREFERENCE_OPERATION: WEIGHT_UNIT_PREFERENCE_OPERATION,
  WEIGHT_PREFERENCE_MAX_BYTES: WEIGHT_UNIT_PREFERENCE_MAX_BYTES,
  WEIGHT_PREFERENCE_UNITS: WEIGHT_UNIT_PREFERENCE_UNITS,
  WEIGHT_PREFERENCE_PATH_PATTERN: WEIGHT_UNIT_PREFERENCE_PATH_PATTERN,
  WEIGHT_PREFERENCE_REQUEST_FIELDS: WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS,
  WEIGHT_PREFERENCE_BODY_FIELDS: WEIGHT_UNIT_PREFERENCE_BODY_FIELDS,
  WEIGHT_PREFERENCE_OPERATION_FIELDS: WEIGHT_UNIT_PREFERENCE_OPERATION_FIELDS,
  WEIGHT_PREFERENCE_PUBLICATION_FIELDS: WEIGHT_UNIT_PREFERENCE_PUBLICATION_FIELDS,

  readPlain,
  isWeightPreferencePath,
  isWeightUnitPreferencePath: isWeightPreferencePath,
  validateWeightPreferenceRequest,
  validateWeightUnitPreferenceRequest: validateWeightPreferenceRequest,
  canonicalWeightPreferenceRequestDigest,
  canonicalWeightUnitPreferenceRequestDigest: canonicalWeightPreferenceRequestDigest,
  assertNativeWeightPreferenceBytes,
  assertNativeWeightUnitPreferenceBytes: assertNativeWeightPreferenceBytes,
  validateWeightPreferencePublication,
  validateWeightUnitPreferencePublication: validateWeightPreferencePublication,
  validateWeightPreferenceIdentity,
  validateWeightUnitPreferenceIdentity: validateWeightPreferenceIdentity
};
