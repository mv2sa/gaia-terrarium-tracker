'use strict';

// Pure typed full-version-replace conversion for a native length-preference
// publication. This is portability only: it does not claim source admission,
// native publication, fold consumption or cold-bootstrap qualification, and a
// publication can never mint its own predecessor (the exact prior bytes, hash and
// preference version are authenticated here before any state mutation).

const { sha256Hex, IntegrationContractError } = require('./contracts');
const {
  LENGTH_PREFERENCE_KIND,
  LENGTH_PREFERENCE_OPERATION,
  LENGTH_PREFERENCE_VERSION,
  LENGTH_PREFERENCE_WORKFLOW,
  LENGTH_PREFERENCE_MAX_BYTES,
  assertNativePreferenceBytes,
  isLengthPreferencePath,
  readPlain,
  validateLengthPreferenceIdentity,
  validateLengthPreferencePublication,
  validateLengthPreferenceRequest,
  canonicalLengthPreferenceRequestDigest
} = require('./pilot-length-preference-policy');

const DECIMAL = /^(0|[1-9]\d*)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PORTABLE_CATEGORY = 'care_preference';

function refuse(code, message) {
  throw new IntegrationContractError(code, message);
}

function validatePrior(prior, normalized, operation) {
  const bytes = prior.bytes;
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > LENGTH_PREFERENCE_MAX_BYTES ||
      typeof prior.rawSize !== 'string' || prior.rawSize !== String(bytes.length) ||
      prior.root !== 'N' || prior.path !== normalized || (prior.media !== null && prior.media !== undefined)) {
    refuse('LENGTH_PREFERENCE_PREDECESSOR_STATE', 'Length preference predecessor bytes/raw-size/root/path state is inconsistent');
  }
  if (typeof prior.preferenceVersion !== 'string' || !DECIMAL.test(prior.preferenceVersion) ||
      prior.preferenceVersion === '0' || prior.preferenceVersion !== operation.fromVersion) {
    refuse('LENGTH_PREFERENCE_PREDECESSOR_VERSION', 'Length preference predecessor version does not match the operation fromVersion');
  }
  if (operation.preimageSize !== prior.rawSize || operation.preimageHash !== sha256Hex(bytes)) {
    refuse('LENGTH_PREFERENCE_PREDECESSOR_HASH', 'Length preference preimage size or hash does not match the predecessor bytes');
  }
  assertNativePreferenceBytes(bytes);
}

function validateAfterVersion(afterVersion) {
  const ok = typeof afterVersion === 'string' ? DECIMAL.test(afterVersion) && afterVersion !== '0'
    : Number.isSafeInteger(afterVersion) && afterVersion > 0;
  if (!ok) refuse('LENGTH_PREFERENCE_AFTER_VERSION', 'Length preference portable afterVersion must be a positive canonical ordinal');
}

// Converts one native care_preference_replace publication to a portable full
// `replace` of category care_preference with exactly one postimage payload. The
// caller publication and the predecessor are each read exactly once as plain
// data; every later value comes from those validated detached snapshots, never a
// re-read of caller-owned objects. The file-state Map is mutated only after every
// check and payload is built; the predecessor bytes and the Map are untouched by
// any refusal. preferenceTransition carries the preference-version ordinal pair
// for the fold branch; `afterVersion` stays the separate portable file version.
function convertLengthPreferenceNative(nativePub, fileState, sealSha256, key, normalized, prior, afterVersion) {
  if (!(fileState instanceof Map)) refuse('LENGTH_PREFERENCE_STATE', 'Length preference conversion requires the file-state Map');
  if (typeof sealSha256 !== 'string' || !SHA256.test(sealSha256)) {
    refuse('LENGTH_PREFERENCE_SEAL', 'Length preference conversion requires a lowercase SHA-256 seal identity');
  }
  const { postimageBytes, operation, publication } = validateLengthPreferencePublication(nativePub);
  validateLengthPreferenceIdentity(publication, key, normalized, prior);
  if (fileState.get(key) !== prior) {
    refuse('LENGTH_PREFERENCE_PREDECESSOR_STATE', 'Length preference predecessor is not the current file-state entry');
  }
  const predecessor = readPlain(prior, 'LENGTH_PREFERENCE_PREDECESSOR_STATE', 'Length preference predecessor');
  validatePrior(predecessor, normalized, operation);
  validateAfterVersion(afterVersion);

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
    category: PORTABLE_CATEGORY,
    payloads,
    payloadBuffers,
    range: null,
    media: null,
    preferenceTransition: { fromVersion: operation.fromVersion, toVersion: operation.toVersion }
  };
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
