'use strict';

// Generic pure typed full-version-replace converter for native preference publications.
// Parameterized only by frozen closed family descriptors. Authenticates the exact
// prior bytes, hash and preference version before any file-state Map mutation.
// All refusals preserve Map and predecessor state intact.

const { sha256Hex, IntegrationContractError } = require('./contracts');
const { resolveFamilyDescriptor } = require('./pilot-preference-family');
const {
  readPlain,
  assertNativePreferenceBytes,
  validatePreferencePublication,
  validatePreferenceIdentity
} = require('./pilot-preference-policy-core');

const DECIMAL = /^(0|[1-9]\d*)$/;
const SHA256 = /^[0-9a-f]{64}$/;

function refuse(code, message) {
  throw new IntegrationContractError(code, message);
}

function validatePrior(descriptor, prior, normalized, operation) {
  const d = resolveFamilyDescriptor(descriptor);
  const bytes = prior.bytes;
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > d.maxBytes ||
      typeof prior.rawSize !== 'string' || prior.rawSize !== String(bytes.length) ||
      prior.root !== 'N' || prior.path !== normalized || (prior.media !== null && prior.media !== undefined)) {
    refuse(`${d.errorPrefix}_PREDECESSOR_STATE`, `${d.label} predecessor bytes/raw-size/root/path state is inconsistent`);
  }
  if (typeof prior.preferenceVersion !== 'string' || !DECIMAL.test(prior.preferenceVersion) ||
      prior.preferenceVersion === '0' || prior.preferenceVersion !== operation.fromVersion) {
    refuse(`${d.errorPrefix}_PREDECESSOR_VERSION`, `${d.label} predecessor version does not match the operation fromVersion`);
  }
  if (operation.preimageSize !== prior.rawSize || operation.preimageHash !== sha256Hex(bytes)) {
    refuse(`${d.errorPrefix}_PREDECESSOR_HASH`, `${d.label} preimage size or hash does not match the predecessor bytes`);
  }
  assertNativePreferenceBytes(d, bytes);
}

function validateAfterVersion(descriptor, afterVersion) {
  const d = resolveFamilyDescriptor(descriptor);
  const ok = typeof afterVersion === 'string' ? DECIMAL.test(afterVersion) && afterVersion !== '0'
    : Number.isSafeInteger(afterVersion) && afterVersion > 0;
  if (!ok) {
    refuse(`${d.errorPrefix}_AFTER_VERSION`, `${d.label} portable afterVersion must be a positive canonical ordinal`);
  }
}

// Converts one native preference replacement publication to a portable full
// `replace` of descriptor.portableCategory with exactly one postimage payload.
// The caller publication and the predecessor are each read exactly once as plain
// data; every later value comes from those validated detached snapshots, never a
// re-read of caller-owned objects. The file-state Map is mutated only after every
// check and payload is built; the predecessor bytes and the Map are untouched by
// any refusal. preferenceTransition carries the preference-version ordinal pair
// for the fold branch; `afterVersion` stays the separate portable file version.
function convertPreferenceNative(descriptor, nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  const d = resolveFamilyDescriptor(descriptor);
  if (!(fileState instanceof Map)) {
    refuse(`${d.errorPrefix}_STATE`, `${d.label} conversion requires the file-state Map`);
  }
  if (typeof sealSha256 !== 'string' || !SHA256.test(sealSha256)) {
    refuse(`${d.errorPrefix}_SEAL`, `${d.label} conversion requires a lowercase SHA-256 seal identity`);
  }
  const { postimageBytes, operation, publication } = validatePreferencePublication(d, nativePub);
  validatePreferenceIdentity(d, publication, key, normalized, prior);
  if (fileState.get(key) !== prior) {
    refuse(`${d.errorPrefix}_PREDECESSOR_STATE`, `${d.label} predecessor is not the current file-state entry`);
  }
  const predecessor = readPlain(prior, `${d.errorPrefix}_PREDECESSOR_STATE`, `${d.label} predecessor`);
  validatePrior(d, predecessor, normalized, operation);
  validateAfterVersion(d, afterVersion);

  const payloadPath = `file-payloads/${sealSha256}/${publication.sequence}-postimage.bin`;
  const payloads = [{ path: payloadPath, size: postimageBytes.length, sha256: sha256Hex(postimageBytes), role: 'postimage' }];
  const payloadBuffers = [{ path: payloadPath, bytes: Buffer.from(postimageBytes), root: publication.root }];
  const nextState = {
    root: publication.root,
    path: normalized,
    version: afterVersion,
    preferenceVersion: operation.toVersion,
    rawSize: String(postimageBytes.length),
    bytes: Buffer.from(postimageBytes),
    media: null
  };

  fileState.set(key, nextState);
  return {
    operation: 'replace',
    category: d.portableCategory,
    payloads,
    payloadBuffers,
    range: null,
    media: null,
    preferenceTransition: { fromVersion: operation.fromVersion, toVersion: operation.toVersion }
  };
}

module.exports = {
  validatePrior,
  validateAfterVersion,
  convertPreferenceNative
};
