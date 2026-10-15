'use strict';

// Pure typed full-version-replace conversion for a native weight-unit preference
// publication. Parameterized for weight-unit preference replacements with
// category care_weight_unit_preference. Re-exports policy helpers and delegates
// to the generic preference wire core.

const { WEIGHT_UNIT_DESCRIPTOR } = require('./pilot-preference-family');
const {
  WEIGHT_UNIT_PREFERENCE_KIND,
  WEIGHT_UNIT_PREFERENCE_OPERATION,
  WEIGHT_UNIT_PREFERENCE_VERSION,
  WEIGHT_UNIT_PREFERENCE_WORKFLOW,
  WEIGHT_PREFERENCE_KIND,
  WEIGHT_PREFERENCE_OPERATION,
  WEIGHT_PREFERENCE_VERSION,
  WEIGHT_PREFERENCE_WORKFLOW,
  isWeightPreferencePath,
  validateWeightPreferenceRequest,
  canonicalWeightPreferenceRequestDigest,
  validateWeightPreferencePublication,
  validateWeightPreferenceIdentity
} = require('./pilot-weight-preference-policy');
const { convertPreferenceNative } = require('./pilot-preference-wire-core');

function convertWeightPreferenceNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  return convertPreferenceNative(
    WEIGHT_UNIT_DESCRIPTOR,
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
  WEIGHT_UNIT_PREFERENCE_KIND,
  WEIGHT_UNIT_PREFERENCE_OPERATION,
  WEIGHT_UNIT_PREFERENCE_VERSION,
  WEIGHT_UNIT_PREFERENCE_WORKFLOW,
  WEIGHT_PREFERENCE_KIND,
  WEIGHT_PREFERENCE_OPERATION,
  WEIGHT_PREFERENCE_VERSION,
  WEIGHT_PREFERENCE_WORKFLOW,
  isWeightPreferencePath,
  isWeightUnitPreferencePath: isWeightPreferencePath,
  validateWeightPreferenceRequest,
  validateWeightUnitPreferenceRequest: validateWeightPreferenceRequest,
  canonicalWeightPreferenceRequestDigest,
  canonicalWeightUnitPreferenceRequestDigest: canonicalWeightPreferenceRequestDigest,
  validateWeightPreferencePublication,
  validateWeightUnitPreferencePublication: validateWeightPreferencePublication,
  validateWeightPreferenceIdentity,
  validateWeightUnitPreferenceIdentity: validateWeightPreferenceIdentity,
  convertWeightPreferenceNative,
  convertWeightUnitPreferenceNative: convertWeightPreferenceNative
};
