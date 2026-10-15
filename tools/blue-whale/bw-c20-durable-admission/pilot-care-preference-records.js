'use strict';

// Closed schema helpers for signed preference custody. This module performs no IO and owns no
// authority state; callers provide authenticated identities and persist returned detached values.

const { types } = require('util');
const path = require('path');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { canonicalLengthPreferenceRequestDigest, isLengthPreferencePath, readPlain } = require('./pilot-length-preference-policy');
const { canonicalWeightPreferenceRequestDigest } = require('./pilot-weight-preference-policy');

const ALLOCATION_FORMAT = 'bw-c20-source-allocation-record';
const ALLOCATION_VERSION = 2;
const ALLOCATION_VERSION_V3 = 3;
const CATALOGUE_FORMAT = 'bw-c20-length-preference-version';
const CURRENT_FORMAT = 'bw-c20-length-preference-current';
const PENDING_FORMAT = 'bw-c20-length-preference-pending';
const HISTORY_FORMAT = 'bw-c20-length-preference-history';
const DOMAIN = 'bw-c20-authority-attestation:length-preference-version:v1\n';

const WEIGHT_CATALOGUE_FORMAT = 'bw-c20-weight-unit-preference-version';
const WEIGHT_CURRENT_FORMAT = 'bw-c20-weight-unit-preference-current';
const WEIGHT_PENDING_FORMAT = 'bw-c20-weight-unit-preference-pending';
const WEIGHT_HISTORY_FORMAT = 'bw-c20-weight-unit-preference-history';
// Reuse the existing authority/key and qualified preference signing domain;
// family identity remains committed by the distinct weight payload format/path.
const WEIGHT_DOMAIN = DOMAIN;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const ORDINAL = /^[1-9][0-9]*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const POSITIVE_BYTES = value => Number.isSafeInteger(value) && value > 0 && value <= 1024 * 1024;
const PHASES = Object.freeze([
  'RESERVED', 'INTENT', 'TEMP_CREATED', 'PREPARED', 'TEMP_SYNCED', 'RENAMED',
  'NATIVE_DURABLE', 'CATALOGUED', 'PUBLISHED', 'CURRENT_COMMITTED'
]);
const ALLOCATION_FIELDS = Object.freeze([
  'format', 'version', 'terrariumId', 'epoch', 'db', 'journal', 'roots', 'observations',
  'enrolledAtMs', 'lengthEnabled', 'care', 'lengthPreferenceEnabled', 'preferenceGenesis'
]);
const ALLOCATION_V3_FIELDS = Object.freeze([
  'format', 'version', 'terrariumId', 'epoch', 'db', 'journal', 'roots', 'observations',
  'enrolledAtMs', 'care', 'weightPreferenceEnabled', 'weightPreferenceGenesis'
]);
const GENESIS_FIELDS = Object.freeze([
  'scopeKey', 'root', 'path', 'preferenceVersion', 'nativeDocumentVersion', 'nativeContextEpoch',
  'allocation', 'parentAllocation', 'retainedParentAllocation', 'seedCommitment', 'history'
]);
const WEIGHT_GENESIS_FIELDS = Object.freeze([
  'scopeKey', 'root', 'path', 'preferenceVersion', 'nativeDocumentVersion', 'nativeContextEpoch',
  'allocation', 'parentAllocation', 'retainedParentAllocation', 'seedCommitment', 'history'
]);
const CATALOGUE_FIELDS = Object.freeze([
  'format', 'version', 'authorityId', 'keyId', 'terrariumId', 'epoch', 'enrollmentSha256',
  'allocationCommitmentSha256', 'scopeKey', 'root', 'path', 'preferenceVersion',
  'predecessorRecordDigest', 'nativeDocumentVersion', 'nativeContextEpoch', 'scopeActor',
  'request', 'requestDigest', 'allocation', 'parentAllocation', 'retainedParentAllocation', 'history'
]);
const CURRENT_FIELDS = Object.freeze([
  'format', 'version', 'scopeKey', 'preferenceVersion', 'recordDigest', 'manifestDigest', 'publication'
]);
const PENDING_FIELDS = Object.freeze([
  'format', 'version', 'workflow', 'scopeKey', 'operationId', 'request', 'requestDigest',
  'expectedCurrent', 'toVersion', 'phase', 'prepared', 'recordDigest', 'publication'
]);
const PREPARED_FIELDS = Object.freeze(['byteLength', 'objectHash', 'bytesBase64']);
const PUBLICATION_FIELDS = Object.freeze(['sequence', 'digest', 'checkpointSha256']);

function mismatch(reason, detail) {
  const error = new Error(`CARE_PREFERENCE_RECORD: ${reason}${detail === undefined ? '' : ` (${detail})`}`);
  error.code = 'CARE_PREFERENCE_RECORD_REFUSED';
  error.reason = reason;
  return error;
}

function closed(value, fields, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) throw mismatch('RECORD_NOT_PLAIN', label);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw mismatch('RECORD_NOT_PLAIN', label);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) {
    throw mismatch('RECORD_FIELDS', label);
  }
  const out = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      throw mismatch('RECORD_ACCESSOR', `${label}.${String(key)}`);
    }
    out[key] = descriptor.value;
  }
  return out;
}

function isSha(value) { return typeof value === 'string' && SHA256.test(value); }
function isDecimal(value) { return typeof value === 'string' && DECIMAL.test(value); }
function isOrdinal(value) { return typeof value === 'string' && ORDINAL.test(value); }

function scopeKey({ authorityId, terrariumId } = {}) {
  if (typeof authorityId !== 'string' || !authorityId || typeof terrariumId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(terrariumId)) {
    throw mismatch('SCOPE_INPUT');
  }
  const digest = sha256Hex(Buffer.from(canonicalJson({
    format: 'bw-c20-length-preference-scope', version: 1, authorityId, terrariumId,
    root: 'N', path: `${terrariumId}/care/resident-length-preferences.json`
  }), 'utf8'));
  return `${terrariumId}__${digest}`;
}

function weightScopeKey({ authorityId, terrariumId } = {}) {
  if (typeof authorityId !== 'string' || !authorityId || typeof terrariumId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(terrariumId)) {
    throw mismatch('SCOPE_INPUT');
  }
  const digest = sha256Hex(Buffer.from(canonicalJson({
    format: 'bw-c20-weight-preference-scope', version: 1, authorityId, terrariumId,
    root: 'N', path: `${terrariumId}/care/resident-weight-preferences.json`
  }), 'utf8'));
  return `${terrariumId}__${digest}`;
}

function preferenceScopeKey({ family = 'length', authorityId, terrariumId } = {}) {
  if (family === 'weight-unit') return weightScopeKey({ authorityId, terrariumId });
  return scopeKey({ authorityId, terrariumId });
}

function assertDirectoryAllocation(value, label) {
  const item = closed(value, ['path', 'dev', 'ino'], label);
  if (typeof item.path !== 'string' || !item.path.startsWith('/') || !isDecimal(item.dev) || !isDecimal(item.ino)) {
    throw mismatch('DIRECTORY_ALLOCATION', label);
  }
  return item;
}

function assertPair(value, label) {
  const item = closed(value, ['sourcePath', 'retainedPath', 'dev', 'ino'], label);
  if (typeof item.sourcePath !== 'string' || !item.sourcePath.startsWith('/') ||
      typeof item.retainedPath !== 'string' || !item.retainedPath.startsWith('/') ||
      item.sourcePath === item.retainedPath || !isDecimal(item.dev) || !isDecimal(item.ino)) {
    throw mismatch('PAIR_ALLOCATION', label);
  }
  return item;
}

function assertHistory(value, expectedScope) {
  const record = closed(value, ['manifest', 'manifestDigest'], 'history commitment');
  const manifest = closed(record.manifest, [
    'format', 'version', 'scopeKey', 'ordinal', 'predecessorDigest', 'byteLength', 'objectHash', 'objectAllocation'
  ], 'history manifest');
  const allocation = closed(manifest.objectAllocation, ['dev', 'ino', 'ctimeNs'], 'history object allocation');
  if (manifest.format !== HISTORY_FORMAT || manifest.version !== 1 || manifest.scopeKey !== expectedScope ||
      !isOrdinal(manifest.ordinal) || !(manifest.predecessorDigest === null || isSha(manifest.predecessorDigest)) ||
      !POSITIVE_BYTES(manifest.byteLength) || !isSha(manifest.objectHash) || !isDecimal(allocation.dev) ||
      !isDecimal(allocation.ino) || !isDecimal(allocation.ctimeNs) || !isSha(record.manifestDigest) ||
      sha256Hex(Buffer.from(canonicalJson(manifest), 'utf8')) !== record.manifestDigest) {
    throw mismatch('HISTORY_COMMITMENT');
  }
  return { manifest, manifestDigest: record.manifestDigest };
}

function validatePreferenceGenesis(value, { authorityId, terrariumId, seedSha256, seedBytes } = {}) {
  const genesis = closed(value, GENESIS_FIELDS, 'preference genesis');
  const expectedPath = `${terrariumId}/care/resident-length-preferences.json`;
  const expectedScope = scopeKey({ authorityId, terrariumId });
  const seed = closed(genesis.seedCommitment, ['seedSha256', 'byteLength', 'objectHash'], 'seed commitment');
  const history = assertHistory(genesis.history, expectedScope);
  const allocation = assertPair(genesis.allocation, 'genesis pair');
  const parentAllocation = assertDirectoryAllocation(genesis.parentAllocation, 'genesis source parent');
  const retainedParentAllocation = assertDirectoryAllocation(genesis.retainedParentAllocation, 'genesis retained parent');
  if (genesis.scopeKey !== expectedScope || genesis.root !== 'N' || genesis.path !== expectedPath ||
      genesis.preferenceVersion !== '1' || genesis.nativeDocumentVersion !== 1 || !isSha(genesis.nativeContextEpoch) ||
      !isSha(seed.seedSha256) || !POSITIVE_BYTES(seed.byteLength) || !isSha(seed.objectHash) ||
      seed.seedSha256 !== seedSha256 || seed.byteLength !== history.manifest.byteLength ||
      seed.objectHash !== history.manifest.objectHash ||
      (seedBytes !== undefined && (!Buffer.isBuffer(seedBytes) || seed.byteLength !== seedBytes.length || seed.objectHash !== sha256Hex(seedBytes))) ||
      history.manifest.ordinal !== '1' || history.manifest.predecessorDigest !== null ||
      history.manifest.byteLength !== seed.byteLength || history.manifest.objectHash !== seed.objectHash ||
      allocation.sourcePath !== path.resolve(allocation.sourcePath) ||
      allocation.retainedPath !== path.resolve(allocation.retainedPath) ||
      parentAllocation.path !== path.dirname(allocation.sourcePath) ||
      retainedParentAllocation.path !== path.dirname(allocation.retainedPath)) {
    throw mismatch('PREFERENCE_GENESIS');
  }
  return Object.freeze({ ...genesis, allocation: Object.freeze(allocation),
    parentAllocation: Object.freeze(parentAllocation), retainedParentAllocation: Object.freeze(retainedParentAllocation),
    seedCommitment: Object.freeze(seed), history: Object.freeze(history) });
}

function validateAllocationV2(value, context = {}) {
  const allocation = closed(value, ALLOCATION_FIELDS, 'allocation v2');
  if (allocation.format !== ALLOCATION_FORMAT || allocation.version !== ALLOCATION_VERSION ||
      allocation.terrariumId !== context.terrariumId || allocation.epoch !== context.epoch ||
      allocation.lengthEnabled !== true || allocation.lengthPreferenceEnabled !== true || !Array.isArray(allocation.care)) {
    throw mismatch('ALLOCATION_V2');
  }
  const genesis = validatePreferenceGenesis(allocation.preferenceGenesis, context);
  return Object.freeze({ ...allocation, preferenceGenesis: genesis });
}

function createCataloguePayload(fields) {
  const payload = {
    format: CATALOGUE_FORMAT, version: 1,
    authorityId: fields.authorityId, keyId: fields.keyId, terrariumId: fields.terrariumId, epoch: fields.epoch,
    enrollmentSha256: fields.enrollmentSha256, allocationCommitmentSha256: fields.allocationCommitmentSha256,
    scopeKey: fields.scopeKey, root: 'N', path: `${fields.terrariumId}/care/resident-length-preferences.json`,
    preferenceVersion: fields.preferenceVersion, predecessorRecordDigest: fields.predecessorRecordDigest,
    nativeDocumentVersion: 1, nativeContextEpoch: fields.nativeContextEpoch,
    scopeActor: { kind: 'local', label: 'generated-pilot' }, request: fields.request || null,
    requestDigest: fields.requestDigest || null, allocation: fields.allocation,
    parentAllocation: fields.parentAllocation, retainedParentAllocation: fields.retainedParentAllocation,
    history: fields.history
  };
  return validateCataloguePayload(payload);
}

function validateCataloguePayload(value) {
  const payload = closed(value, CATALOGUE_FIELDS, 'catalogue payload');
  const expectedPath = `${payload.terrariumId}/care/resident-length-preferences.json`;
  const actor = closed(payload.scopeActor, ['kind', 'label'], 'scope actor');
  const allocation = assertPair(payload.allocation, 'catalogue pair');
  const parentAllocation = assertDirectoryAllocation(payload.parentAllocation, 'catalogue source parent');
  const retainedParentAllocation = assertDirectoryAllocation(payload.retainedParentAllocation, 'catalogue retained parent');
  const history = assertHistory(payload.history, payload.scopeKey);
  const genesis = payload.preferenceVersion === '1';
  const request = payload.request === null ? null : readPlain(payload.request, 'LENGTH_PREFERENCE_REQUEST', 'catalogue request');
  if (payload.format !== CATALOGUE_FORMAT || payload.version !== 1 || typeof payload.authorityId !== 'string' ||
      !payload.authorityId || !isSha(payload.keyId) || !/^[A-Za-z0-9_-]+$/.test(payload.terrariumId || '') ||
      !isSha(payload.enrollmentSha256) || !isSha(payload.allocationCommitmentSha256) ||
      payload.scopeKey !== scopeKey({ authorityId: payload.authorityId, terrariumId: payload.terrariumId }) ||
      payload.root !== 'N' || payload.path !== expectedPath || !isOrdinal(payload.preferenceVersion) ||
      payload.nativeDocumentVersion !== 1 || !isSha(payload.nativeContextEpoch) ||
      actor.kind !== 'local' || actor.label !== 'generated-pilot' ||
      (genesis ? payload.predecessorRecordDigest !== null || request !== null || payload.requestDigest !== null ||
        history.manifest.ordinal !== '1' || history.manifest.predecessorDigest !== null
         : !isSha(payload.predecessorRecordDigest) || !request ||
           payload.nativeContextEpoch !== request.body?.context_epoch || !isSha(payload.requestDigest) ||
          canonicalLengthPreferenceRequestDigest(request) !== payload.requestDigest ||
          history.manifest.ordinal !== payload.preferenceVersion || !isSha(history.manifest.predecessorDigest)) ||
      allocation.sourcePath !== path.resolve(allocation.sourcePath) || allocation.retainedPath !== path.resolve(allocation.retainedPath) ||
      parentAllocation.path !== path.dirname(allocation.sourcePath) || retainedParentAllocation.path !== path.dirname(allocation.retainedPath) ||
      history.manifest.byteLength < 1) {
    throw mismatch('CATALOGUE_PAYLOAD');
  }
  return Object.freeze({ ...payload, scopeActor: Object.freeze(actor), request,
    allocation: Object.freeze(allocation), parentAllocation: Object.freeze(parentAllocation),
    retainedParentAllocation: Object.freeze(retainedParentAllocation), history: Object.freeze(history) });
}

function validateEnvelope(value, verify) {
  const envelope = closed(value, ['payload', 'signature'], 'catalogue envelope');
  const payload = validateCataloguePayload(envelope.payload);
  if (typeof envelope.signature !== 'string' || !/^[a-f0-9]{128}$/.test(envelope.signature) || !verify(payload, envelope.signature)) {
    throw mismatch('CATALOGUE_SIGNATURE');
  }
  return Object.freeze({ payload, signature: envelope.signature });
}

function validateWeightEnvelope(value, verify) {
  const envelope = closed(value, ['payload', 'signature'], 'weight catalogue envelope');
  const payload = validateWeightCataloguePayload(envelope.payload);
  if (typeof envelope.signature !== 'string' || !/^[a-f0-9]{128}$/.test(envelope.signature) ||
      !verify(payload, envelope.signature)) throw mismatch('WEIGHT_CATALOGUE_SIGNATURE');
  return Object.freeze({ payload, signature: envelope.signature });
}

function validateCurrent(value, expectedScope) {
  const current = closed(value, CURRENT_FIELDS, 'CURRENT');
  if (current.format !== CURRENT_FORMAT || current.version !== 1 || current.scopeKey !== expectedScope ||
      !isOrdinal(current.preferenceVersion) || !isSha(current.recordDigest) || !isSha(current.manifestDigest)) {
    throw mismatch('CURRENT_SCHEMA');
  }
  if (current.publication !== null) {
    const publication = closed(current.publication, PUBLICATION_FIELDS, 'CURRENT publication');
    if (!isOrdinal(publication.sequence) || !isSha(publication.digest) || !isSha(publication.checkpointSha256)) {
      throw mismatch('CURRENT_PUBLICATION');
    }
  }
  return current;
}

function validatePending(value, expectedScope) {
  const pending = closed(value, PENDING_FIELDS, 'pending');
  const request = readPlain(pending.request, 'LENGTH_PREFERENCE_REQUEST', 'pending request');
  const expectedCurrent = validateCurrent(pending.expectedCurrent, expectedScope);
  if (pending.format !== PENDING_FORMAT || pending.version !== 1 || pending.workflow !== 'length_preference' ||
      pending.scopeKey !== expectedScope || typeof pending.operationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pending.operationId) ||
      request.operationId !== pending.operationId || !isSha(pending.requestDigest) ||
      canonicalLengthPreferenceRequestDigest(request) !== pending.requestDigest || !isOrdinal(pending.toVersion) ||
      BigInt(pending.toVersion) !== BigInt(expectedCurrent.preferenceVersion) + 1n ||
      !PHASES.includes(pending.phase) || !(pending.recordDigest === null || isSha(pending.recordDigest))) {
    throw mismatch('PENDING_SCHEMA');
  }
  if (pending.prepared !== null) {
    const prepared = closed(pending.prepared, PREPARED_FIELDS, 'pending prepared');
    const bytes = typeof prepared.bytesBase64 === 'string' ? Buffer.from(prepared.bytesBase64, 'base64') : Buffer.alloc(0);
    if (!POSITIVE_BYTES(prepared.byteLength) || !isSha(prepared.objectHash) || typeof prepared.bytesBase64 !== 'string' ||
        bytes.toString('base64') !== prepared.bytesBase64 || bytes.length !== prepared.byteLength ||
        sha256Hex(bytes) !== prepared.objectHash) throw mismatch('PENDING_PREPARED');
  }
  if (pending.publication !== null) {
    const publication = closed(pending.publication, PUBLICATION_FIELDS, 'pending publication');
    if (!isOrdinal(publication.sequence) || !isSha(publication.digest) || !isSha(publication.checkpointSha256)) {
      throw mismatch('PENDING_PUBLICATION');
    }
  }
  const position = PHASES.indexOf(pending.phase);
  if ((position < PHASES.indexOf('PREPARED')) !== (pending.prepared === null) ||
      (position < PHASES.indexOf('CATALOGUED')) !== (pending.recordDigest === null) ||
      (position < PHASES.indexOf('PUBLISHED')) !== (pending.publication === null)) {
    throw mismatch('PENDING_PHASE_FIELDS');
  }
  return pending;
}

function canonical(value) { return canonicalJson(value); }

function assertWeightHistory(value, expectedScope) {
  const record = closed(value, ['manifest', 'manifestDigest'], 'weight history commitment');
  const manifest = closed(record.manifest, [
    'format', 'version', 'scopeKey', 'ordinal', 'predecessorDigest', 'byteLength', 'objectHash', 'objectAllocation'
  ], 'weight history manifest');
  const allocation = closed(manifest.objectAllocation, ['dev', 'ino', 'ctimeNs'], 'weight history object allocation');
  if (manifest.format !== WEIGHT_HISTORY_FORMAT || manifest.version !== 1 || manifest.scopeKey !== expectedScope ||
      !isOrdinal(manifest.ordinal) || !(manifest.predecessorDigest === null || isSha(manifest.predecessorDigest)) ||
      !POSITIVE_BYTES(manifest.byteLength) || !isSha(manifest.objectHash) || !isDecimal(allocation.dev) ||
      !isDecimal(allocation.ino) || !isDecimal(allocation.ctimeNs) || !isSha(record.manifestDigest) ||
      sha256Hex(Buffer.from(canonicalJson(manifest), 'utf8')) !== record.manifestDigest) {
    throw mismatch('WEIGHT_HISTORY_COMMITMENT');
  }
  return { manifest, manifestDigest: record.manifestDigest };
}

function validateWeightPreferenceGenesis(value, { authorityId, terrariumId, seedSha256, seedBytes } = {}) {
  const genesis = closed(value, WEIGHT_GENESIS_FIELDS, 'weight preference genesis');
  const expectedPath = `${terrariumId}/care/resident-weight-preferences.json`;
  const expectedScope = weightScopeKey({ authorityId, terrariumId });
  const seed = closed(genesis.seedCommitment, ['seedSha256', 'byteLength', 'objectHash'], 'seed commitment');
  const history = assertWeightHistory(genesis.history, expectedScope);
  const allocation = assertPair(genesis.allocation, 'genesis pair');
  const parentAllocation = assertDirectoryAllocation(genesis.parentAllocation, 'genesis source parent');
  const retainedParentAllocation = assertDirectoryAllocation(genesis.retainedParentAllocation, 'genesis retained parent');
  if (genesis.scopeKey !== expectedScope || genesis.root !== 'N' || genesis.path !== expectedPath ||
      genesis.preferenceVersion !== '1' || genesis.nativeDocumentVersion !== 1 || !isSha(genesis.nativeContextEpoch) ||
      !isSha(seed.seedSha256) || !POSITIVE_BYTES(seed.byteLength) || !isSha(seed.objectHash) ||
      seed.seedSha256 !== seedSha256 || seed.byteLength !== history.manifest.byteLength ||
      seed.objectHash !== history.manifest.objectHash ||
      (seedBytes !== undefined && (!Buffer.isBuffer(seedBytes) || seed.byteLength !== seedBytes.length || seed.objectHash !== sha256Hex(seedBytes))) ||
      history.manifest.ordinal !== '1' || history.manifest.predecessorDigest !== null ||
      history.manifest.byteLength !== seed.byteLength || history.manifest.objectHash !== seed.objectHash ||
      allocation.sourcePath !== path.resolve(allocation.sourcePath) ||
      allocation.retainedPath !== path.resolve(allocation.retainedPath) ||
      parentAllocation.path !== path.dirname(allocation.sourcePath) ||
      retainedParentAllocation.path !== path.dirname(allocation.retainedPath)) {
    throw mismatch('WEIGHT_PREFERENCE_GENESIS');
  }
  return Object.freeze({ ...genesis, allocation: Object.freeze(allocation),
    parentAllocation: Object.freeze(parentAllocation), retainedParentAllocation: Object.freeze(retainedParentAllocation),
    seedCommitment: Object.freeze(seed), history: Object.freeze(history) });
}

function validateAllocationV3(value, context = {}) {
  const allocation = closed(value, ALLOCATION_V3_FIELDS, 'allocation v3');
  if (allocation.format !== ALLOCATION_FORMAT || allocation.version !== ALLOCATION_VERSION_V3 ||
      allocation.terrariumId !== context.terrariumId || allocation.epoch !== context.epoch ||
      allocation.weightPreferenceEnabled !== true || !Array.isArray(allocation.care)) {
    throw mismatch('ALLOCATION_V3');
  }
  const genesis = validateWeightPreferenceGenesis(allocation.weightPreferenceGenesis, context);
  return Object.freeze({ ...allocation, weightPreferenceGenesis: genesis });
}

function createWeightCataloguePayload(fields) {
  const payload = {
    format: WEIGHT_CATALOGUE_FORMAT, version: 1,
    authorityId: fields.authorityId, keyId: fields.keyId, terrariumId: fields.terrariumId, epoch: fields.epoch,
    enrollmentSha256: fields.enrollmentSha256, allocationCommitmentSha256: fields.allocationCommitmentSha256,
    scopeKey: fields.scopeKey, root: 'N', path: `${fields.terrariumId}/care/resident-weight-preferences.json`,
    preferenceVersion: fields.preferenceVersion, predecessorRecordDigest: fields.predecessorRecordDigest,
    nativeDocumentVersion: 1, nativeContextEpoch: fields.nativeContextEpoch,
    scopeActor: { kind: 'local', label: 'generated-pilot-weight' }, request: fields.request || null,
    requestDigest: fields.requestDigest || null, allocation: fields.allocation,
    parentAllocation: fields.parentAllocation, retainedParentAllocation: fields.retainedParentAllocation,
    history: fields.history
  };
  return validateWeightCataloguePayload(payload);
}

function validateWeightCataloguePayload(value) {
  const payload = closed(value, CATALOGUE_FIELDS, 'weight catalogue payload');
  const expectedPath = `${payload.terrariumId}/care/resident-weight-preferences.json`;
  const actor = closed(payload.scopeActor, ['kind', 'label'], 'scope actor');
  const allocation = assertPair(payload.allocation, 'weight catalogue pair');
  const parentAllocation = assertDirectoryAllocation(payload.parentAllocation, 'weight catalogue source parent');
  const retainedParentAllocation = assertDirectoryAllocation(payload.retainedParentAllocation, 'weight catalogue retained parent');
  const history = assertWeightHistory(payload.history, payload.scopeKey);
  const genesis = payload.preferenceVersion === '1';
  const request = payload.request === null ? null : readPlain(payload.request, 'WEIGHT_UNIT_PREFERENCE_REQUEST', 'weight catalogue request');
  if (payload.format !== WEIGHT_CATALOGUE_FORMAT || payload.version !== 1 || typeof payload.authorityId !== 'string' ||
      !payload.authorityId || !isSha(payload.keyId) || !/^[A-Za-z0-9_-]+$/.test(payload.terrariumId || '') ||
      !isSha(payload.enrollmentSha256) || !isSha(payload.allocationCommitmentSha256) ||
      payload.scopeKey !== weightScopeKey({ authorityId: payload.authorityId, terrariumId: payload.terrariumId }) ||
      payload.root !== 'N' || payload.path !== expectedPath || !isOrdinal(payload.preferenceVersion) ||
      payload.nativeDocumentVersion !== 1 || !isSha(payload.nativeContextEpoch) ||
      actor.kind !== 'local' || actor.label !== 'generated-pilot-weight' ||
      (genesis ? payload.predecessorRecordDigest !== null || request !== null || payload.requestDigest !== null ||
        history.manifest.ordinal !== '1' || history.manifest.predecessorDigest !== null
         : !isSha(payload.predecessorRecordDigest) || !request ||
           payload.nativeContextEpoch !== request.body?.context_epoch || !isSha(payload.requestDigest) ||
           canonicalWeightPreferenceRequestDigest(request) !== payload.requestDigest ||
           history.manifest.ordinal !== payload.preferenceVersion || !isSha(history.manifest.predecessorDigest)) ||
      allocation.sourcePath !== path.resolve(allocation.sourcePath) || allocation.retainedPath !== path.resolve(allocation.retainedPath) ||
      parentAllocation.path !== path.dirname(allocation.sourcePath) || retainedParentAllocation.path !== path.dirname(allocation.retainedPath) ||
      history.manifest.byteLength < 1) {
    throw mismatch('WEIGHT_CATALOGUE_PAYLOAD');
  }
  return Object.freeze({ ...payload, scopeActor: Object.freeze(actor), request,
    allocation: Object.freeze(allocation), parentAllocation: Object.freeze(parentAllocation),
    retainedParentAllocation: Object.freeze(retainedParentAllocation), history: Object.freeze(history) });
}

function validateWeightCurrent(value, expectedScope) {
  const current = closed(value, CURRENT_FIELDS, 'weight CURRENT');
  if (current.format !== WEIGHT_CURRENT_FORMAT || current.version !== 1 || current.scopeKey !== expectedScope ||
      !isOrdinal(current.preferenceVersion) || !isSha(current.recordDigest) || !isSha(current.manifestDigest)) {
    throw mismatch('WEIGHT_CURRENT_SCHEMA');
  }
  if (current.publication !== null) {
    const publication = closed(current.publication, PUBLICATION_FIELDS, 'weight CURRENT publication');
    if (!isOrdinal(publication.sequence) || !isSha(publication.digest) || !isSha(publication.checkpointSha256)) {
      throw mismatch('WEIGHT_CURRENT_PUBLICATION');
    }
  }
  return current;
}

function validateWeightPending(value, expectedScope) {
  const pending = closed(value, PENDING_FIELDS, 'weight pending');
  const request = readPlain(pending.request, 'WEIGHT_UNIT_PREFERENCE_REQUEST', 'weight pending request');
  const expectedCurrent = validateWeightCurrent(pending.expectedCurrent, expectedScope);
  if (pending.format !== WEIGHT_PENDING_FORMAT || pending.version !== 1 || pending.workflow !== 'weight_unit_preference' ||
      pending.scopeKey !== expectedScope || typeof pending.operationId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(pending.operationId) ||
      request.operationId !== pending.operationId || !isSha(pending.requestDigest) ||
      canonicalWeightPreferenceRequestDigest(request) !== pending.requestDigest || !isOrdinal(pending.toVersion) ||
      BigInt(pending.toVersion) !== BigInt(expectedCurrent.preferenceVersion) + 1n ||
      !PHASES.includes(pending.phase) || !(pending.recordDigest === null || isSha(pending.recordDigest))) {
    throw mismatch('WEIGHT_PENDING_SCHEMA');
  }
  if (pending.prepared !== null) {
    const prepared = closed(pending.prepared, PREPARED_FIELDS, 'weight pending prepared');
    const bytes = typeof prepared.bytesBase64 === 'string' ? Buffer.from(prepared.bytesBase64, 'base64') : Buffer.alloc(0);
    if (!POSITIVE_BYTES(prepared.byteLength) || !isSha(prepared.objectHash) || typeof prepared.bytesBase64 !== 'string' ||
        bytes.toString('base64') !== prepared.bytesBase64 || bytes.length !== prepared.byteLength ||
        sha256Hex(bytes) !== prepared.objectHash) throw mismatch('WEIGHT_PENDING_PREPARED');
  }
  if (pending.publication !== null) {
    const publication = closed(pending.publication, PUBLICATION_FIELDS, 'weight pending publication');
    if (!isOrdinal(publication.sequence) || !isSha(publication.digest) || !isSha(publication.checkpointSha256)) {
      throw mismatch('WEIGHT_PENDING_PUBLICATION');
    }
  }
  const position = PHASES.indexOf(pending.phase);
  if ((position < PHASES.indexOf('PREPARED')) !== (pending.prepared === null) ||
      (position < PHASES.indexOf('CATALOGUED')) !== (pending.recordDigest === null) ||
      (position < PHASES.indexOf('PUBLISHED')) !== (pending.publication === null)) {
    throw mismatch('WEIGHT_PENDING_PHASE_FIELDS');
  }
  return pending;
}

module.exports = {
  ALLOCATION_FORMAT, ALLOCATION_VERSION, ALLOCATION_VERSION_V3,
  CATALOGUE_FORMAT, CURRENT_FORMAT, PENDING_FORMAT, HISTORY_FORMAT, DOMAIN,
  WEIGHT_CATALOGUE_FORMAT, WEIGHT_CURRENT_FORMAT, WEIGHT_PENDING_FORMAT, WEIGHT_HISTORY_FORMAT, WEIGHT_DOMAIN,
  PHASES, mismatch, closed, isSha, isDecimal, isOrdinal, scopeKey, weightScopeKey, preferenceScopeKey,
  validatePreferenceGenesis, validateAllocationV2, createCataloguePayload, validateCataloguePayload,
  validateEnvelope, validateCurrent, validatePending,
  validateWeightEnvelope,
  assertWeightHistory, validateWeightPreferenceGenesis, validateAllocationV3,
  createWeightCataloguePayload, validateWeightCataloguePayload, validateWeightCurrent, validateWeightPending,
  canonical, sha256Hex
};
