'use strict';

// Pure closed descriptor registry for durable care preference families.
// Strictly limits families to 'length' and 'weight-unit'. Unknown, missing,
// non-string or caller-forged descriptors throw immediately and never default
// to real length code or paths.

const { IntegrationContractError } = require('./contracts');
const { validateResidentLengthPreferences } = require('../../../lib/resident-length-values');
const { validateResidentWeightPreferences } = require('../../../lib/resident-weight-values');

const PREFERENCE_FAMILIES = Object.freeze(['length', 'weight-unit']);
const PREFERENCE_LIMIT = 1024 * 1024;

const PREFERENCE_REQUEST_FIELDS = Object.freeze(['workflow', 'operationId', 'terrariumId', 'residentId', 'body']);
const PREFERENCE_BODY_FIELDS = Object.freeze(['context_epoch', 'unit']);
const PREFERENCE_OPERATION_FIELDS = Object.freeze([
  'kind', 'workflow', 'fromVersion', 'toVersion', 'preimagePresent',
  'preimageSize', 'preimageHash', 'postimageSize', 'postimageHash'
]);
const PREFERENCE_PUBLICATION_FIELDS = Object.freeze([
  'version', 'sequence', 'parentDigest', 'transactionId', 'kind', 'root', 'path', 'relativePath',
  'sourceIncarnation', 'sourceRange', 'projectedOperation', 'requestDigest', 'projectedBytes', 'hash',
  'postimage', 'tombstone', 'timestamp', 'digest'
]);

// M1: Closed, private, immutable matchers and implementation-owned driver.
// Detached from any public or exported RegExp property to prevent mutation escapes.
const CLOSED_LENGTH_PATH_REGEX = Object.freeze(/^[A-Za-z0-9_-]+\/care\/resident-length-preferences\.json$/);
const CLOSED_WEIGHT_PATH_REGEX = Object.freeze(/^[A-Za-z0-9_-]+\/care\/resident-weight-preferences\.json$/);

function matchPreferencePath(familyKey, value) {
  if (typeof value !== 'string') return false;
  if (familyKey === 'length') {
    return RegExp.prototype.test.call(CLOSED_LENGTH_PATH_REGEX, value);
  }
  if (familyKey === 'weight-unit') {
    return RegExp.prototype.test.call(CLOSED_WEIGHT_PATH_REGEX, value);
  }
  return false;
}

const LENGTH_DESCRIPTOR = Object.freeze({
  family: 'length',
  label: 'Length preference',
  workflow: 'length_preference',
  kind: 'care_preference_replace',
  portableCategory: 'care_preference',
  nativeFilename: 'resident-length-preferences.json',
  ledgerFilename: 'resident-lengths.jsonl',
  units: Object.freeze(['mm', 'cm', 'in']),
  errorPrefix: 'LENGTH_PREFERENCE',
  validator: validateResidentLengthPreferences,
  pathPattern: Object.freeze(/^[A-Za-z0-9_-]+\/care\/resident-length-preferences\.json$/),
  version: 1,
  operation: 'full-version-replace',
  maxBytes: PREFERENCE_LIMIT,
  requestKind: 'bw-c20-length-preference-request'
});

const WEIGHT_UNIT_DESCRIPTOR = Object.freeze({
  family: 'weight-unit',
  label: 'Weight unit preference',
  workflow: 'weight_unit_preference',
  kind: 'care_weight_unit_preference_replace',
  portableCategory: 'care_weight_unit_preference',
  nativeFilename: 'resident-weight-preferences.json',
  ledgerFilename: 'resident-weights.jsonl',
  units: Object.freeze(['g', 'kg', 'oz', 'lb']),
  errorPrefix: 'WEIGHT_UNIT_PREFERENCE',
  validator: validateResidentWeightPreferences,
  pathPattern: Object.freeze(/^[A-Za-z0-9_-]+\/care\/resident-weight-preferences\.json$/),
  version: 1,
  operation: 'full-version-replace',
  maxBytes: PREFERENCE_LIMIT,
  requestKind: 'bw-c20-weight-unit-preference-request'
});

const FAMILY_MAP = new Map([
  ['length', LENGTH_DESCRIPTOR],
  ['weight-unit', WEIGHT_UNIT_DESCRIPTOR]
]);

function getPreferenceFamilyDescriptor(familyKey) {
  if (typeof familyKey !== 'string') {
    throw new IntegrationContractError(
      'PREFERENCE_FAMILY_INVALID',
      `Preference family key must be a non-empty string, got ${familyKey === null ? 'null' : typeof familyKey}`
    );
  }
  const descriptor = FAMILY_MAP.get(familyKey);
  if (!descriptor) {
    throw new IntegrationContractError(
      'PREFERENCE_FAMILY_UNKNOWN',
      `Unknown preference family "${familyKey}"; expected one of: length, weight-unit`
    );
  }
  return descriptor;
}

function isPreferenceFamilyDescriptor(value) {
  return value === LENGTH_DESCRIPTOR || value === WEIGHT_UNIT_DESCRIPTOR;
}

function resolveFamilyDescriptor(familyOrDescriptor) {
  if (typeof familyOrDescriptor === 'string') {
    return getPreferenceFamilyDescriptor(familyOrDescriptor);
  }
  if (isPreferenceFamilyDescriptor(familyOrDescriptor)) {
    return familyOrDescriptor;
  }
  throw new IntegrationContractError(
    'PREFERENCE_FAMILY_INVALID',
    'Invalid preference family descriptor: caller-forged descriptor objects are prohibited'
  );
}

module.exports = {
  PREFERENCE_FAMILIES,
  PREFERENCE_LIMIT,
  PREFERENCE_REQUEST_FIELDS,
  PREFERENCE_BODY_FIELDS,
  PREFERENCE_OPERATION_FIELDS,
  PREFERENCE_PUBLICATION_FIELDS,
  LENGTH_DESCRIPTOR,
  WEIGHT_UNIT_DESCRIPTOR,
  matchPreferencePath,
  getPreferenceFamilyDescriptor,
  isPreferenceFamilyDescriptor,
  resolveFamilyDescriptor
};
