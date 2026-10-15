'use strict';

// Pure typed full-version-replace conversion for a native length-preference
// publication. Parameterized for length preference replacements with category
// care_preference. Re-exports policy helpers and delegates to the generic
// preference wire core.

const { LENGTH_DESCRIPTOR } = require('./pilot-preference-family');
const {
  LENGTH_PREFERENCE_KIND,
  LENGTH_PREFERENCE_OPERATION,
  LENGTH_PREFERENCE_VERSION,
  LENGTH_PREFERENCE_WORKFLOW,
  isLengthPreferencePath,
  validateLengthPreferenceRequest,
  canonicalLengthPreferenceRequestDigest,
  validateLengthPreferencePublication,
  validateLengthPreferenceIdentity
} = require('./pilot-length-preference-policy');
const { convertPreferenceNative } = require('./pilot-preference-wire-core');

function convertLengthPreferenceNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  return convertPreferenceNative(
    LENGTH_DESCRIPTOR,
    nativePub,
    fileState,
    sealSha256,
    key,
    normalized,
    prior,
    afterVersion
  );
}

module.exports = {
  LENGTH_PREFERENCE_KIND,
  LENGTH_PREFERENCE_OPERATION,
  LENGTH_PREFERENCE_VERSION,
  LENGTH_PREFERENCE_WORKFLOW,
  isLengthPreferencePath,
  validateLengthPreferenceRequest,
  canonicalLengthPreferenceRequestDigest,
  validateLengthPreferencePublication,
  validateLengthPreferenceIdentity,
  convertLengthPreferenceNative
};
