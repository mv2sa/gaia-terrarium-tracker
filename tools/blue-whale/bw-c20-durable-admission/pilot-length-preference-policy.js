'use strict';

// Pure typed policy wrapper for the v9 length-preference full-version replacement.
// Uses the frozen LENGTH_DESCRIPTOR and delegates to the generic preference policy core.

const {
  LENGTH_DESCRIPTOR,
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

const LENGTH_PREFERENCE_KIND = LENGTH_DESCRIPTOR.kind;
const LENGTH_PREFERENCE_VERSION = LENGTH_DESCRIPTOR.version;
const LENGTH_PREFERENCE_WORKFLOW = LENGTH_DESCRIPTOR.workflow;
const LENGTH_PREFERENCE_OPERATION = LENGTH_DESCRIPTOR.operation;
const LENGTH_PREFERENCE_MAX_BYTES = LENGTH_DESCRIPTOR.maxBytes;
const LENGTH_PREFERENCE_UNITS = LENGTH_DESCRIPTOR.units;
const LENGTH_PREFERENCE_PATH_PATTERN = LENGTH_DESCRIPTOR.pathPattern;
const LENGTH_PREFERENCE_REQUEST_FIELDS = PREFERENCE_REQUEST_FIELDS;
const LENGTH_PREFERENCE_BODY_FIELDS = PREFERENCE_BODY_FIELDS;
const LENGTH_PREFERENCE_OPERATION_FIELDS = PREFERENCE_OPERATION_FIELDS;
const LENGTH_PREFERENCE_PUBLICATION_FIELDS = PREFERENCE_PUBLICATION_FIELDS;

function isLengthPreferencePath(value) {
  return isPreferencePath(LENGTH_DESCRIPTOR, value);
}

function validateLengthPreferenceRequest(request) {
  return validatePreferenceRequest(LENGTH_DESCRIPTOR, request);
}

function canonicalLengthPreferenceRequestDigest(request) {
  return canonicalPreferenceRequestDigest(LENGTH_DESCRIPTOR, request);
}

function assertNativeLengthPreferenceBytes(bytes) {
  return assertNativePreferenceBytes(LENGTH_DESCRIPTOR, bytes);
}

function validateLengthPreferencePublication(pub) {
  return validatePreferencePublication(LENGTH_DESCRIPTOR, pub);
}

function validateLengthPreferenceIdentity(pub, key, normalized, prior) {
  return validatePreferenceIdentity(LENGTH_DESCRIPTOR, pub, key, normalized, prior);
}

module.exports = {
  LENGTH_PREFERENCE_KIND,
  LENGTH_PREFERENCE_VERSION,
  LENGTH_PREFERENCE_WORKFLOW,
  LENGTH_PREFERENCE_OPERATION,
  LENGTH_PREFERENCE_MAX_BYTES,
  LENGTH_PREFERENCE_UNITS,
  LENGTH_PREFERENCE_PATH_PATTERN,
  LENGTH_PREFERENCE_REQUEST_FIELDS,
  LENGTH_PREFERENCE_BODY_FIELDS,
  LENGTH_PREFERENCE_OPERATION_FIELDS,
  LENGTH_PREFERENCE_PUBLICATION_FIELDS,
  readPlain,
  isLengthPreferencePath,
  validateLengthPreferenceRequest,
  canonicalLengthPreferenceRequestDigest,
  assertNativePreferenceBytes: assertNativeLengthPreferenceBytes,
  validateLengthPreferencePublication,
  validateLengthPreferenceIdentity
};
