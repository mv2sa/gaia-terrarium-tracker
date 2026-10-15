'use strict';

// Pure typed policy for the v9 length-preference full-version replacement. It
// names the frozen request, publication envelope and projected-operation
// contracts and validates them. It is not an issuer, descriptor, source
// authority or admission claim: a publication here can never mint a predecessor,
// a source capability or any append/seed/create/delete meaning.

const { types } = require('util');
const { sha256Hex, IntegrationContractError } = require('./contracts');
const { canonicalJson } = require('./db-projection');
const { validateResidentLengthPreferences } = require('../../../lib/resident-length-values');

const LENGTH_PREFERENCE_KIND = 'care_preference_replace';
const LENGTH_PREFERENCE_VERSION = 1;
const LENGTH_PREFERENCE_WORKFLOW = 'length_preference';
const LENGTH_PREFERENCE_OPERATION = 'full-version-replace';
// Native resident-care-anchor PREFERENCE_LIMIT.
const LENGTH_PREFERENCE_MAX_BYTES = 1024 * 1024;
const LENGTH_PREFERENCE_UNITS = Object.freeze(['mm', 'cm', 'in']);
const LENGTH_PREFERENCE_PATH_PATTERN = /^[A-Za-z0-9_-]+\/care\/resident-length-preferences\.json$/;
const LENGTH_PREFERENCE_REQUEST_FIELDS = Object.freeze(['workflow', 'operationId', 'terrariumId', 'residentId', 'body']);
const LENGTH_PREFERENCE_BODY_FIELDS = Object.freeze(['context_epoch', 'unit']);
const LENGTH_PREFERENCE_OPERATION_FIELDS = Object.freeze([
  'kind', 'workflow', 'fromVersion', 'toVersion', 'preimagePresent',
  'preimageSize', 'preimageHash', 'postimageSize', 'postimageHash'
]);
// Exact top-level publication field set: the actual publication-record base
// (buildPublicationRecord) plus the typed version. Any other field, including
// seed/creation/birth/delete/append/EOF/range members, is refused.
const LENGTH_PREFERENCE_PUBLICATION_FIELDS = Object.freeze([
  'version', 'sequence', 'parentDigest', 'transactionId', 'kind', 'root', 'path', 'relativePath',
  'sourceIncarnation', 'sourceRange', 'projectedOperation', 'requestDigest', 'projectedBytes', 'hash',
  'postimage', 'tombstone', 'timestamp', 'digest'
]);

const UUID_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TERRARIUM_ID = /^[A-Za-z0-9_-]+$/;
const RESIDENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9]\d*)$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_BASE64_LENGTH = 4 * Math.ceil(LENGTH_PREFERENCE_MAX_BYTES / 3);

const own = (value, field) => Object.prototype.hasOwnProperty.call(value, field);
const isSha256 = value => typeof value === 'string' && SHA256.test(value);

function invalid(code, message) {
  throw new IntegrationContractError(code, message);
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
  if (prototype !== Object.prototype && prototype !== null) invalid(code, `${label} must have a plain prototype`);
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

function isLengthPreferencePath(value) {
  return typeof value === 'string' && LENGTH_PREFERENCE_PATH_PATTERN.test(value);
}

function isCanonicalOrdinal(value) {
  return typeof value === 'string' && DECIMAL.test(value) && value !== '0';
}

function isPreferenceSize(value) {
  return typeof value === 'string' && DECIMAL.test(value) && Number.isSafeInteger(Number(value)) &&
    Number(value) >= 1 && Number(value) <= LENGTH_PREFERENCE_MAX_BYTES;
}

function snapshotRequest(input) {
  const request = exactPlain(input, LENGTH_PREFERENCE_REQUEST_FIELDS, 'LENGTH_PREFERENCE_REQUEST', 'Length preference request');
  if (request.workflow !== LENGTH_PREFERENCE_WORKFLOW) {
    invalid('LENGTH_PREFERENCE_REQUEST_WORKFLOW', 'Length preference request workflow is not length_preference');
  }
  if (typeof request.operationId !== 'string' || !UUID_V4.test(request.operationId)) {
    invalid('LENGTH_PREFERENCE_REQUEST_ID', 'Length preference operationId must be a canonical lowercase UUID v4');
  }
  if (typeof request.terrariumId !== 'string' || !TERRARIUM_ID.test(request.terrariumId)) {
    invalid('LENGTH_PREFERENCE_REQUEST_TERRARIUM', 'Length preference request needs an explicit valid terrarium identifier');
  }
  if (typeof request.residentId !== 'string' || !RESIDENT_ID.test(request.residentId)) {
    invalid('LENGTH_PREFERENCE_REQUEST_RESIDENT', 'Length preference residentId is not a native resident identifier');
  }
  const body = exactPlain(request.body, LENGTH_PREFERENCE_BODY_FIELDS, 'LENGTH_PREFERENCE_REQUEST_BODY', 'Length preference body');
  if (typeof body.context_epoch !== 'string' || !SHA256.test(body.context_epoch) ||
      typeof body.unit !== 'string' || !LENGTH_PREFERENCE_UNITS.includes(body.unit)) {
    invalid('LENGTH_PREFERENCE_REQUEST_BODY', 'Length preference body needs a lowercase SHA-256 context_epoch and unit mm, cm or in');
  }
  return {
    workflow: request.workflow,
    operationId: request.operationId,
    terrariumId: request.terrariumId,
    residentId: request.residentId,
    body: { context_epoch: body.context_epoch, unit: body.unit }
  };
}

function validateLengthPreferenceRequest(request) {
  snapshotRequest(request);
  return true;
}

// Binds every frozen request field, including resident, operationId and the exact
// native body. The native body carries no operation_id; none is ever added.
function canonicalLengthPreferenceRequestDigest(request) {
  return sha256Hex(canonicalJson({
    kind: 'bw-c20-length-preference-request',
    version: LENGTH_PREFERENCE_VERSION,
    request: snapshotRequest(request)
  }));
}

function canonicalBase64(value) {
  if (typeof value !== 'string' || value.length > MAX_BASE64_LENGTH || !BASE64.test(value)) {
    invalid('LENGTH_PREFERENCE_BASE64', 'Length preference projectedBytes is not canonical base64');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) {
    invalid('LENGTH_PREFERENCE_BASE64', 'Length preference projectedBytes is not canonical base64');
  }
  return bytes;
}

// Pure inspection of the actual native-emitted bytes: valid UTF-8, JSON, and the
// native version-1 preference validator. Unknown native-permitted fields are kept.
function assertNativePreferenceBytes(bytes) {
  let document;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    document = JSON.parse(text);
  } catch (_) {
    invalid('LENGTH_PREFERENCE_NATIVE', 'Length preference postimage is not valid UTF-8 JSON');
  }
  if (!validateResidentLengthPreferences(document)) {
    invalid('LENGTH_PREFERENCE_NATIVE', 'Length preference postimage is not a native version-1 preference document');
  }
}

function validateEnvelope(raw) {
  if (Object.keys(raw).some(field => !LENGTH_PREFERENCE_PUBLICATION_FIELDS.includes(field))) {
    invalid('LENGTH_PREFERENCE_SCOPE', 'Length preference publication carries a field outside the frozen set');
  }
  if (LENGTH_PREFERENCE_PUBLICATION_FIELDS.some(field => !own(raw, field))) {
    invalid('LENGTH_PREFERENCE_ENVELOPE', 'Length preference publication is missing a required field');
  }
  if (raw.version !== LENGTH_PREFERENCE_VERSION || raw.kind !== LENGTH_PREFERENCE_KIND || raw.root !== 'N' ||
      !isLengthPreferencePath(raw.path) || raw.path !== raw.relativePath || raw.tombstone !== false ||
      raw.postimage !== null || raw.sourceRange !== null) {
    invalid('LENGTH_PREFERENCE_SCOPE', 'Length preference publication has an invalid version, scope, or replacement field');
  }
  if (!isCanonicalOrdinal(raw.sequence) || typeof raw.transactionId !== 'string' || !UUID_V4.test(raw.transactionId) ||
      !isSha256(raw.requestDigest) || !isSha256(raw.parentDigest) || !isSha256(raw.digest) || !isSha256(raw.hash) ||
      typeof raw.sourceIncarnation !== 'string' || !raw.sourceIncarnation ||
      typeof raw.timestamp !== 'string' || !raw.timestamp) {
    invalid('LENGTH_PREFERENCE_ENVELOPE', 'Length preference publication common envelope is invalid');
  }
}

function snapshotOperation(value) {
  const op = exactPlain(value, LENGTH_PREFERENCE_OPERATION_FIELDS, 'LENGTH_PREFERENCE_OPERATION', 'Length preference projected operation');
  if (op.kind !== LENGTH_PREFERENCE_OPERATION || op.workflow !== LENGTH_PREFERENCE_WORKFLOW ||
      op.preimagePresent !== true || !isCanonicalOrdinal(op.fromVersion) || !isCanonicalOrdinal(op.toVersion) ||
      BigInt(op.toVersion) !== BigInt(op.fromVersion) + 1n ||
      !isPreferenceSize(op.preimageSize) || !isPreferenceSize(op.postimageSize) ||
      !isSha256(op.preimageHash) || !isSha256(op.postimageHash)) {
    invalid('LENGTH_PREFERENCE_OPERATION', 'Length preference projected operation has an invalid kind, version, size, hash or field');
  }
  return Object.freeze({
    kind: op.kind, workflow: op.workflow, fromVersion: op.fromVersion, toVersion: op.toVersion,
    preimagePresent: true, preimageSize: op.preimageSize, preimageHash: op.preimageHash,
    postimageSize: op.postimageSize, postimageHash: op.postimageHash
  });
}

// The caller object is read exactly once, as plain data, and never again. On
// success returns { postimageBytes, operation, publication }: `operation` and
// `publication` are frozen detached copies (caller aliases are never returned) and
// `postimageBytes` is a fresh Buffer (a nonempty Buffer cannot be frozen, so it is
// a private copy, not an immutability claim). Size and hash are always recomputed
// from the actual retained bytes.
function validateLengthPreferencePublication(pub) {
  const raw = readPlain(pub, 'LENGTH_PREFERENCE_PUBLICATION', 'Length preference publication');
  validateEnvelope(raw);
  const operation = snapshotOperation(raw.projectedOperation);
  const postimageBytes = canonicalBase64(raw.projectedBytes);
  if (!postimageBytes.length || postimageBytes.length > LENGTH_PREFERENCE_MAX_BYTES ||
      operation.postimageSize !== String(postimageBytes.length) ||
      operation.postimageHash !== sha256Hex(postimageBytes) || raw.hash !== operation.postimageHash) {
    invalid('LENGTH_PREFERENCE_BYTES', 'Length preference postimage size, hash or bytes are inconsistent');
  }
  assertNativePreferenceBytes(postimageBytes);
  const publication = Object.freeze({
    version: raw.version, sequence: raw.sequence, parentDigest: raw.parentDigest, transactionId: raw.transactionId,
    kind: raw.kind, root: raw.root, path: raw.path, relativePath: raw.relativePath,
    sourceIncarnation: raw.sourceIncarnation, sourceRange: null, projectedOperation: operation,
    requestDigest: raw.requestDigest, projectedBytes: raw.projectedBytes, hash: raw.hash, postimage: null,
    tombstone: false, timestamp: raw.timestamp, digest: raw.digest
  });
  return { postimageBytes, operation, publication };
}

function validateLengthPreferenceIdentity(pub, key, normalized, prior) {
  const identity = readPlain(pub, 'LENGTH_PREFERENCE_IDENTITY', 'Length preference publication');
  if (identity.path !== normalized || identity.relativePath !== normalized || !isLengthPreferencePath(normalized) ||
      key !== `N:${normalized}` || !prior || typeof prior !== 'object') {
    invalid('LENGTH_PREFERENCE_IDENTITY',
      'Length preference publication, normalized path, file key, and predecessor must name the same exact preference file');
  }
  const predecessor = readPlain(prior, 'LENGTH_PREFERENCE_PREDECESSOR_STATE', 'Length preference predecessor');
  if (predecessor.root !== 'N' || predecessor.path !== normalized) {
    invalid('LENGTH_PREFERENCE_IDENTITY',
      'Length preference publication, normalized path, file key, and predecessor must name the same exact preference file');
  }
  return true;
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
  assertNativePreferenceBytes,
  validateLengthPreferencePublication,
  validateLengthPreferenceIdentity
};
