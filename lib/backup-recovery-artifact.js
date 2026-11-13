'use strict';

const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { types } = require('node:util');

const MAX_ARTIFACT_BYTES = 8 * 1024;
const PURPOSE = 'portable-backup';
const ENCODING = 'base64url-256';
const PROTECTED_FORMAT = 'gaia-backup-protected-key-candidate';
const RECOVERY_FORMAT = 'gaia-backup-recovery-key-candidate';
const IDENTITY_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint'];
const DESCRIPTION_FIELDS = [...IDENTITY_FIELDS, 'keyGeneration', 'exportId', 'exportGeneration', 'descriptorVersion'];
const BINDING_FIELDS = [...DESCRIPTION_FIELDS, 'descriptorSha256'];
const PROTECTED_FIELDS = ['format', 'version', ...IDENTITY_FIELDS, 'encoding', 'material'];
const RECOVERY_FIELDS = ['format', 'version', ...IDENTITY_FIELDS, 'keyGeneration', 'exportId',
  'exportGeneration', 'encoding', 'material'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_256 = /^[0-9a-f]{64}$/;
const PURPOSE_LABEL = /^[a-z][a-z0-9-]{0,63}$/;
const BASE64URL_256 = /^[A-Za-z0-9_-]{43}$/;
const typedArrayLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length').get;
const failures = new WeakMap();

function artifactError(code) {
  const error = new Error(code);
  error.code = code;
  failures.set(error, Object.freeze({ code }));
  return error;
}

function fail(code) { throw artifactError(code); }
function getArtifactFailure(error) { return failures.get(error); }

function readDataRecord(value, fields, code) {
  if (types.isProxy(value) || value === null || typeof value !== 'object') fail(code);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(code);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length) fail(code);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || !fields.includes(key)) fail(code);
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail(code);
    copy[key] = descriptor.value;
  }
  return copy;
}

function isUuid(value) { return typeof value === 'string' && value.length === 36 && UUID.test(value); }
function isFingerprint(value) { return typeof value === 'string' && value.length === 64 && HEX_256.test(value); }
function isGeneration(value) { return Number.isSafeInteger(value) && value > 0; }
function isPurposeLabel(value) { return typeof value === 'string' && value.length <= 64 && PURPOSE_LABEL.test(value); }

function validateIdentity(value, code = 'C07B_INVALID_INPUT') {
  const identity = readDataRecord(value, IDENTITY_FIELDS, code);
  if (!isUuid(identity.modelId) || !isPurposeLabel(identity.purpose) || !isUuid(identity.keyId) ||
      !isFingerprint(identity.fingerprint)) fail(code);
  return { modelId: identity.modelId, purpose: identity.purpose, keyId: identity.keyId, fingerprint: identity.fingerprint };
}

function validateDescription(value, code = 'C07B_INVALID_INPUT') {
  const request = readDataRecord(value, DESCRIPTION_FIELDS, code);
  const identity = validateIdentity({ modelId: request.modelId, purpose: request.purpose,
    keyId: request.keyId, fingerprint: request.fingerprint }, code);
  if (!isGeneration(request.keyGeneration) || !isUuid(request.exportId) ||
      !isGeneration(request.exportGeneration) || !isGeneration(request.descriptorVersion)) fail(code);
  return { ...identity, keyGeneration: request.keyGeneration, exportId: request.exportId,
    exportGeneration: request.exportGeneration, descriptorVersion: request.descriptorVersion };
}

function validateBinding(value, code = 'C07B_INVALID_INPUT') {
  const binding = readDataRecord(value, BINDING_FIELDS, code);
  const request = validateDescription({ modelId: binding.modelId, purpose: binding.purpose,
    keyId: binding.keyId, fingerprint: binding.fingerprint, keyGeneration: binding.keyGeneration,
    exportId: binding.exportId, exportGeneration: binding.exportGeneration,
    descriptorVersion: binding.descriptorVersion }, code);
  if (!isFingerprint(binding.descriptorSha256)) fail(code);
  return { ...request, descriptorSha256: binding.descriptorSha256 };
}

function validateMaterialText(material, code, cryptoImpl) {
  if (typeof material !== 'string' || material.length !== 43 || !BASE64URL_256.test(material)) fail(code);
  const raw = Buffer.from(material, 'base64url');
  if (raw.length !== 32 || raw.toString('base64url') !== material) {
    raw.fill(0);
    fail(code);
  }
  const passphrase = Buffer.from(material, 'utf8');
  const fingerprint = cryptoImpl.createHash('sha256').update(passphrase).digest('hex');
  raw.fill(0);
  passphrase.fill(0);
  return fingerprint;
}

function encodeCanonical(record) { return Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'); }

function encodeProtectedCandidate(identityInput, material, cryptoImpl = crypto) {
  const identity = validateIdentity(identityInput);
  if (identity.purpose !== PURPOSE) fail('C07B_BINDING_MISMATCH');
  const fingerprint = validateMaterialText(material, 'C07B_INVALID_INPUT', cryptoImpl);
  if (fingerprint !== identity.fingerprint) fail('C07B_BINDING_MISMATCH');
  return encodeCanonical({ format: PROTECTED_FORMAT, version: 1, modelId: identity.modelId,
    purpose: PURPOSE, keyId: identity.keyId, fingerprint: identity.fingerprint,
    encoding: ENCODING, material });
}

function encodeRecoveryCandidate(bindingInput, material, cryptoImpl = crypto) {
  const binding = validateDescription(bindingInput);
  if (binding.purpose !== PURPOSE || binding.descriptorVersion !== 1) fail('C07B_BINDING_MISMATCH');
  const fingerprint = validateMaterialText(material, 'C07B_INVALID_INPUT', cryptoImpl);
  if (fingerprint !== binding.fingerprint) fail('C07B_BINDING_MISMATCH');
  return encodeCanonical({ format: RECOVERY_FORMAT, version: 1, modelId: binding.modelId,
    purpose: PURPOSE, keyId: binding.keyId, fingerprint: binding.fingerprint,
    keyGeneration: binding.keyGeneration, exportId: binding.exportId,
    exportGeneration: binding.exportGeneration, encoding: ENCODING, material });
}

function ownedBytes(value) {
  if (types.isProxy(value) || !Buffer.isBuffer(value) || Object.getPrototypeOf(value) !== Buffer.prototype) {
    fail('C07B_INVALID_ARTIFACT');
  }
  let length;
  try { length = typedArrayLength.call(value); }
  catch (_) { fail('C07B_INVALID_ARTIFACT'); }
  if (length > MAX_ARTIFACT_BYTES) fail('C07B_INVALID_ARTIFACT');
  const copy = Buffer.alloc(length);
  try { Uint8Array.prototype.set.call(copy, value); }
  catch (_) { copy.fill(0); fail('C07B_INVALID_ARTIFACT'); }
  return copy;
}

function parseCanonical(value, fields, format, cryptoImpl) {
  const bytes = ownedBytes(value);
  try {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch (_) { fail('C07B_INVALID_ARTIFACT'); }
    if (!text.endsWith('\n') || text.endsWith('\n\n')) fail('C07B_INVALID_ARTIFACT');
    let record;
    try { record = JSON.parse(text.slice(0, -1)); }
    catch (_) { fail('C07B_INVALID_ARTIFACT'); }
    const parsed = readDataRecord(record, fields, 'C07B_INVALID_ARTIFACT');
    const canonical = Object.create(null);
    for (const field of fields) canonical[field] = parsed[field];
    if (`${JSON.stringify(canonical)}\n` !== text || parsed.format !== format) fail('C07B_INVALID_ARTIFACT');
    if (!Number.isSafeInteger(parsed.version)) fail('C07B_INVALID_ARTIFACT');
    if (parsed.version !== 1) fail('C07B_VERSION_UNSUPPORTED');
    if (parsed.encoding !== ENCODING || typeof parsed.material !== 'string' ||
        parsed.material.length !== 43 || !BASE64URL_256.test(parsed.material)) fail('C07B_INVALID_ARTIFACT');
    const material = Buffer.from(parsed.material, 'base64url');
    if (material.length !== 32 || material.toString('base64url') !== parsed.material) {
      material.fill(0);
      fail('C07B_INVALID_ARTIFACT');
    }
    const passphrase = Buffer.from(parsed.material, 'utf8');
    const fingerprint = cryptoImpl.createHash('sha256').update(passphrase).digest('hex');
    passphrase.fill(0);
    if (!isUuid(parsed.modelId) || !isPurposeLabel(parsed.purpose) || !isUuid(parsed.keyId) ||
        !isFingerprint(parsed.fingerprint) ||
        fingerprint !== parsed.fingerprint) {
      material.fill(0);
      fail('C07B_INVALID_ARTIFACT');
    }
    const descriptorSha256 = cryptoImpl.createHash('sha256').update(bytes).digest('hex');
    return { parsed, material, descriptorSha256 };
  } finally { bytes.fill(0); }
}

function makeDecodedHandle(parsed, rawMaterial, extra = {}) {
  const passphrase = Buffer.from(parsed.material, 'utf8');
  let released = false;
  const wipe = value => { try { Uint8Array.prototype.fill.call(value, 0); } catch (_) {} };
  const metadata = { ...extra };
  for (const field of Object.keys(parsed)) if (field !== 'material') metadata[field] = parsed[field];
  Object.defineProperty(metadata, 'material', { value: passphrase, enumerable: false });
  Object.defineProperty(metadata, 'rawMaterial', { value: rawMaterial, enumerable: false });
  Object.defineProperty(metadata, 'release', { enumerable: false, value() {
    if (!released) {
      released = true;
      wipe(passphrase);
      wipe(rawMaterial);
    }
  } });
  return Object.freeze(metadata);
}

function compareIdentity(record, expected) {
  if (record.modelId !== expected.modelId || record.purpose !== expected.purpose ||
      record.keyId !== expected.keyId || record.fingerprint !== expected.fingerprint) {
    fail('C07B_BINDING_MISMATCH');
  }
}

function decodeProtectedCandidate(bytes, expectedIdentity, cryptoImpl = crypto) {
  const expected = validateIdentity(expectedIdentity);
  const decoded = parseCanonical(bytes, PROTECTED_FIELDS, PROTECTED_FORMAT, cryptoImpl);
  try {
    compareIdentity(decoded.parsed, expected);
    return makeDecodedHandle(decoded.parsed, decoded.material);
  } catch (error) {
    decoded.material.fill(0);
    throw error;
  }
}

function decodeRecoveryCandidate(bytes, expectedBinding, cryptoImpl = crypto) {
  const expected = validateBinding(expectedBinding);
  const decoded = parseCanonical(bytes, RECOVERY_FIELDS, RECOVERY_FORMAT, cryptoImpl);
  try {
    const record = decoded.parsed;
    if (record.purpose !== PURPOSE || !isGeneration(record.keyGeneration) || !isUuid(record.exportId) ||
        !isGeneration(record.exportGeneration)) {
      fail('C07B_INVALID_ARTIFACT');
    }
    const actual = { modelId: record.modelId, purpose: record.purpose, keyId: record.keyId,
      fingerprint: record.fingerprint, keyGeneration: record.keyGeneration, exportId: record.exportId,
      exportGeneration: record.exportGeneration, descriptorVersion: 1, descriptorSha256: decoded.descriptorSha256 };
    for (const field of BINDING_FIELDS) if (actual[field] !== expected[field]) fail('C07B_BINDING_MISMATCH');
    return makeDecodedHandle(record, decoded.material);
  } catch (error) {
    decoded.material.fill(0);
    throw error;
  }
}

function decodeRecoveryCandidateSource(bytes, cryptoImpl = crypto) {
  const decoded = parseCanonical(bytes, RECOVERY_FIELDS, RECOVERY_FORMAT, cryptoImpl);
  try {
    const record = decoded.parsed;
    if (record.purpose !== PURPOSE || !isGeneration(record.keyGeneration) || !isUuid(record.exportId) ||
        !isGeneration(record.exportGeneration)) {
      fail('C07B_INVALID_ARTIFACT');
    }
    const binding = Object.freeze({ modelId: record.modelId, purpose: record.purpose, keyId: record.keyId,
      fingerprint: record.fingerprint, keyGeneration: record.keyGeneration, exportId: record.exportId,
      exportGeneration: record.exportGeneration, descriptorVersion: 1, descriptorSha256: decoded.descriptorSha256 });
    return makeDecodedHandle(record, decoded.material, { binding });
  } catch (error) {
    decoded.material.fill(0);
    throw error;
  }
}

function descriptorSha256(bytes, cryptoImpl = crypto) {
  const copy = ownedBytes(bytes);
  try { return cryptoImpl.createHash('sha256').update(copy).digest('hex'); }
  finally { copy.fill(0); }
}

module.exports = {
  validateIdentity,
  validateDescription,
  validateBinding,
  encodeProtectedCandidate,
  encodeRecoveryCandidate,
  decodeProtectedCandidate,
  decodeRecoveryCandidate,
  decodeRecoveryCandidateSource,
  descriptorSha256,
  getArtifactFailure,
  MAX_ARTIFACT_BYTES
};
