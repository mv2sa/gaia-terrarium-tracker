'use strict';

// Generic pure typed policy core for durable preference replacements.
// Parameterized only by frozen closed family descriptors. Reads caller inputs
// once as plain data without invoking getters or proxy traps.

const { types } = require('util');
const { sha256Hex, IntegrationContractError } = require('./contracts');
const { canonicalJson } = require('./db-projection');
const {
  resolveFamilyDescriptor,
  matchPreferencePath,
  PREFERENCE_REQUEST_FIELDS,
  PREFERENCE_BODY_FIELDS,
  PREFERENCE_OPERATION_FIELDS,
  PREFERENCE_PUBLICATION_FIELDS
} = require('./pilot-preference-family');

const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TERRARIUM_ID = /^[A-Za-z0-9_-]+$/;
const RESIDENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9]\d*)$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const own = (value, field) => Object.prototype.hasOwnProperty.call(value, field);
const isSha256 = value => typeof value === 'string' && SHA256.test(value);

function invalid(code, message) {
  throw new IntegrationContractError(code, message);
}

function formatUnitsList(units) {
  if (!Array.isArray(units) || !units.length) return '';
  if (units.length === 1) return units[0];
  return `${units.slice(0, -1).join(', ')} or ${units[units.length - 1]}`;
}

// Plain-data snapshot: no proxy (checked before any reflection), no accessor, no
// symbol, no inherited or non-enumerable member, only the plain prototype. Values
// are read from descriptors, so no caller getter or trap ever executes. The copy
// has a null prototype so a hostile "__proto__" key is an ordinary property.
function readPlain(value, code, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) {
    invalid(code, `${label} must be a plain data object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(code, `${label} must have a plain prototype`);
  }
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !own(descriptor, 'value') || descriptor.enumerable !== true) {
      invalid(code, `${label}.${String(key)} must be an enumerable string-keyed data property`);
    }
    Object.defineProperty(copy, key, { value: descriptor.value, enumerable: true, writable: true, configurable: true });
  }
  return copy;
}

function exactPlain(value, fields, code, label) {
  const copy = readPlain(value, code, label);
  const keys = Object.keys(copy);
  if (keys.length !== fields.length || keys.some(key => !fields.includes(key))) {
    invalid(code, `${label} must carry exactly the frozen fields`);
  }
  return copy;
}

function isPreferencePath(descriptor, value) {
  const d = resolveFamilyDescriptor(descriptor);
  return matchPreferencePath(d.family, value);
}

function isCanonicalOrdinal(value) {
  return typeof value === 'string' && DECIMAL.test(value) && value !== '0';
}

function isPreferenceSize(descriptor, value) {
  const d = resolveFamilyDescriptor(descriptor);
  return typeof value === 'string' && DECIMAL.test(value) && Number.isSafeInteger(Number(value)) &&
    Number(value) >= 1 && Number(value) <= d.maxBytes;
}

function snapshotPreferenceRequest(descriptor, input) {
  const d = resolveFamilyDescriptor(descriptor);
  const request = exactPlain(input, PREFERENCE_REQUEST_FIELDS, `${d.errorPrefix}_REQUEST`, `${d.label} request`);
  if (request.workflow !== d.workflow) {
    invalid(`${d.errorPrefix}_REQUEST_WORKFLOW`, `${d.label} request workflow is not ${d.workflow}`);
  }
  if (typeof request.operationId !== 'string' || !UUID_V4.test(request.operationId)) {
    invalid(`${d.errorPrefix}_REQUEST_ID`, `${d.label} operationId must be a canonical lowercase UUID v4`);
  }
  if (typeof request.terrariumId !== 'string' || !TERRARIUM_ID.test(request.terrariumId)) {
    invalid(`${d.errorPrefix}_REQUEST_TERRARIUM`, `${d.label} request needs an explicit valid terrarium identifier`);
  }
  if (typeof request.residentId !== 'string' || !RESIDENT_ID.test(request.residentId)) {
    invalid(`${d.errorPrefix}_REQUEST_RESIDENT`, `${d.label} residentId is not a native resident identifier`);
  }
  const body = exactPlain(request.body, PREFERENCE_BODY_FIELDS, `${d.errorPrefix}_REQUEST_BODY`, `${d.label} body`);
  if (typeof body.context_epoch !== 'string' || !SHA256.test(body.context_epoch) ||
      typeof body.unit !== 'string' || !d.units.includes(body.unit)) {
    invalid(`${d.errorPrefix}_REQUEST_BODY`, `${d.label} body needs a lowercase SHA-256 context_epoch and unit ${formatUnitsList(d.units)}`);
  }
  return {
    workflow: request.workflow,
    operationId: request.operationId,
    terrariumId: request.terrariumId,
    residentId: request.residentId,
    body: { context_epoch: body.context_epoch, unit: body.unit }
  };
}

function validatePreferenceRequest(descriptor, request) {
  snapshotPreferenceRequest(descriptor, request);
  return true;
}

function canonicalPreferenceRequestDigest(descriptor, request) {
  const d = resolveFamilyDescriptor(descriptor);
  return sha256Hex(canonicalJson({
    kind: d.requestKind,
    version: d.version,
    request: snapshotPreferenceRequest(d, request)
  }));
}

function canonicalBase64(descriptor, value) {
  const d = resolveFamilyDescriptor(descriptor);
  const maxBase64 = 4 * Math.ceil(d.maxBytes / 3);
  if (typeof value !== 'string' || value.length > maxBase64 || !BASE64.test(value)) {
    invalid(`${d.errorPrefix}_BASE64`, `${d.label} projectedBytes is not canonical base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    invalid(`${d.errorPrefix}_BASE64`, `${d.label} projectedBytes is not canonical base64`);
  }
  return bytes;
}

function assertNativePreferenceBytes(descriptor, bytes) {
  const d = resolveFamilyDescriptor(descriptor);
  let document;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    document = JSON.parse(text);
  } catch (_) {
    invalid(`${d.errorPrefix}_NATIVE`, `${d.label} postimage is not valid UTF-8 JSON`);
  }
  if (!d.validator(document)) {
    invalid(`${d.errorPrefix}_NATIVE`, `${d.label} postimage is not a native version-1 preference document`);
  }
}

function validateEnvelope(descriptor, raw) {
  const d = resolveFamilyDescriptor(descriptor);
  if (Object.keys(raw).some(field => !PREFERENCE_PUBLICATION_FIELDS.includes(field))) {
    invalid(`${d.errorPrefix}_SCOPE`, `${d.label} publication carries a field outside the frozen set`);
  }
  if (PREFERENCE_PUBLICATION_FIELDS.some(field => !own(raw, field))) {
    invalid(`${d.errorPrefix}_ENVELOPE`, `${d.label} publication is missing a required field`);
  }
  if (raw.version !== d.version || raw.kind !== d.kind || raw.root !== 'N' ||
      !isPreferencePath(d, raw.path) || raw.path !== raw.relativePath || raw.tombstone !== false ||
      raw.postimage !== null || raw.sourceRange !== null) {
    invalid(`${d.errorPrefix}_SCOPE`, `${d.label} publication has an invalid version, scope, or replacement field`);
  }
  if (!isCanonicalOrdinal(raw.sequence) || typeof raw.transactionId !== 'string' || !UUID_V4.test(raw.transactionId) ||
      !isSha256(raw.requestDigest) || !isSha256(raw.parentDigest) || !isSha256(raw.digest) || !isSha256(raw.hash) ||
      typeof raw.sourceIncarnation !== 'string' || !raw.sourceIncarnation ||
      typeof raw.timestamp !== 'string' || !raw.timestamp) {
    invalid(`${d.errorPrefix}_ENVELOPE`, `${d.label} publication common envelope is invalid`);
  }
}

function snapshotOperation(descriptor, value) {
  const d = resolveFamilyDescriptor(descriptor);
  const op = exactPlain(value, PREFERENCE_OPERATION_FIELDS, `${d.errorPrefix}_OPERATION`, `${d.label} projected operation`);
  if (op.kind !== d.operation || op.workflow !== d.workflow ||
      op.preimagePresent !== true || !isCanonicalOrdinal(op.fromVersion) || !isCanonicalOrdinal(op.toVersion) ||
      BigInt(op.toVersion) !== BigInt(op.fromVersion) + 1n ||
      !isPreferenceSize(d, op.preimageSize) || !isPreferenceSize(d, op.postimageSize) ||
      !isSha256(op.preimageHash) || !isSha256(op.postimageHash)) {
    invalid(`${d.errorPrefix}_OPERATION`, `${d.label} projected operation has an invalid kind, version, size, hash or field`);
  }
  return Object.freeze({
    kind: op.kind, workflow: op.workflow, fromVersion: op.fromVersion, toVersion: op.toVersion,
    preimagePresent: true, preimageSize: op.preimageSize, preimageHash: op.preimageHash,
    postimageSize: op.postimageSize, postimageHash: op.postimageHash
  });
}

function validatePreferencePublication(descriptor, pub) {
  const d = resolveFamilyDescriptor(descriptor);
  const raw = readPlain(pub, `${d.errorPrefix}_PUBLICATION`, `${d.label} publication`);
  validateEnvelope(d, raw);
  const operation = snapshotOperation(d, raw.projectedOperation);
  const postimageBytes = canonicalBase64(d, raw.projectedBytes);
  if (!postimageBytes.length || postimageBytes.length > d.maxBytes ||
      operation.postimageSize !== String(postimageBytes.length) ||
      operation.postimageHash !== sha256Hex(postimageBytes) || raw.hash !== operation.postimageHash) {
    invalid(`${d.errorPrefix}_BYTES`, `${d.label} postimage size, hash or bytes are inconsistent`);
  }
  assertNativePreferenceBytes(d, postimageBytes);
  const publication = Object.freeze({
    version: raw.version, sequence: raw.sequence, parentDigest: raw.parentDigest, transactionId: raw.transactionId,
    kind: raw.kind, root: raw.root, path: raw.path, relativePath: raw.relativePath,
    sourceIncarnation: raw.sourceIncarnation, sourceRange: null, projectedOperation: operation,
    requestDigest: raw.requestDigest, projectedBytes: raw.projectedBytes, hash: raw.hash, postimage: null,
    tombstone: false, timestamp: raw.timestamp, digest: raw.digest
  });
  return { postimageBytes, operation, publication };
}

function validatePreferenceIdentity(descriptor, pub, key, normalized, prior) {
  const d = resolveFamilyDescriptor(descriptor);
  const identity = readPlain(pub, `${d.errorPrefix}_IDENTITY`, `${d.label} publication`);
  if (identity.path !== normalized || identity.relativePath !== normalized || !isPreferencePath(d, normalized) ||
      key !== `N:${normalized}` || !prior || typeof prior !== 'object') {
    invalid(`${d.errorPrefix}_IDENTITY`,
      `${d.label} publication, normalized path, file key, and predecessor must name the same exact preference file`);
  }
  const predecessor = readPlain(prior, `${d.errorPrefix}_PREDECESSOR_STATE`, `${d.label} predecessor`);
  if (predecessor.root !== 'N' || predecessor.path !== normalized) {
    invalid(`${d.errorPrefix}_IDENTITY`,
      `${d.label} publication, normalized path, file key, and predecessor must name the same exact preference file`);
  }
  return true;
}

module.exports = {
  readPlain,
  exactPlain,
  formatUnitsList,
  isPreferencePath,
  isCanonicalOrdinal,
  isPreferenceSize,
  snapshotPreferenceRequest,
  validatePreferenceRequest,
  canonicalPreferenceRequestDigest,
  canonicalBase64,
  assertNativePreferenceBytes,
  validateEnvelope,
  snapshotOperation,
  validatePreferencePublication,
  validatePreferenceIdentity
};
