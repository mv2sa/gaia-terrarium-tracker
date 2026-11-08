'use strict';

const { types } = require('node:util');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_256 = /^[0-9a-f]{64}$/;
const PURPOSE_LABEL = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_KEYS = 128;
const MAX_EXPORTS = 512;
const KEY_FIELDS = ['keyId', 'fingerprint', 'generation', 'role', 'reason'];
const EXPORT_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
  'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256', 'status'];
const BINDING_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
  'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256'];
const SNAPSHOT_FIELDS = ['schemaVersion', 'modelId', 'purpose', 'revision', 'runtimeEnabled', 'keys', 'exports'];

function isUuid(value) { return typeof value === 'string' && value.length === 36 && UUID.test(value); }
function isFingerprint(value) { return typeof value === 'string' && value.length === 64 && HEX_256.test(value); }
function isPurposeLabel(value) { return typeof value === 'string' && value.length <= 64 && PURPOSE_LABEL.test(value); }
function isRevision(value) { return Number.isSafeInteger(value) && value >= 0; }
function isPositiveSafeInteger(value) { return Number.isSafeInteger(value) && value > 0; }

function readDataRecord(value, maxFields) {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length > maxFields) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string') return null;
    const descriptor = descriptors[key];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return null;
    copy[key] = descriptor.value;
  }
  return copy;
}

function hasExactFields(record, fields) {
  const keys = Object.keys(record);
  if (keys.length !== fields.length) return false;
  for (const field of fields) if (!Object.hasOwn(record, field)) return false;
  return true;
}

function readBoundedArray(value, maxLength) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    return { ok: false, tooMany: false };
  }
  const length = Object.getOwnPropertyDescriptor(value, 'length').value;
  if (length > maxLength) return { ok: false, tooMany: true };
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) return { ok: false, tooMany: false };
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = new Array(length);
  for (let index = 0; index < length; index++) {
    const key = String(index);
    const descriptor = descriptors[key];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
      return { ok: false, tooMany: false };
    }
    copy[index] = descriptor.value;
  }
  return { ok: true, values: copy };
}

function validateBinding(value) {
  const binding = readDataRecord(value, BINDING_FIELDS.length);
  if (!binding || !hasExactFields(binding, BINDING_FIELDS)) return null;
  if (!isUuid(binding.modelId) || !isPurposeLabel(binding.purpose) || !isUuid(binding.keyId) ||
      !isFingerprint(binding.fingerprint) || !isPositiveSafeInteger(binding.keyGeneration) ||
      !isUuid(binding.exportId) || !isPositiveSafeInteger(binding.exportGeneration) ||
      !isPositiveSafeInteger(binding.descriptorVersion) || !isFingerprint(binding.descriptorSha256)) return null;
  return {
    modelId: binding.modelId,
    purpose: binding.purpose,
    keyId: binding.keyId,
    fingerprint: binding.fingerprint,
    keyGeneration: binding.keyGeneration,
    exportId: binding.exportId,
    exportGeneration: binding.exportGeneration,
    descriptorVersion: binding.descriptorVersion,
    descriptorSha256: binding.descriptorSha256
  };
}

function validateCommand(value) {
  const command = readDataRecord(value, 12);
  if (!command || typeof command.type !== 'string' || !isRevision(command.expectedRevision)) return null;
  const type = command.type;
  let fields;
  if (type === 'REGISTER_CANDIDATE') fields = ['type', 'expectedRevision', 'keyId', 'fingerprint'];
  else if (type === 'BEGIN_EXPORT') fields = ['type', 'expectedRevision', 'keyId', 'exportId', 'descriptorVersion', 'descriptorSha256'];
  else if (type === 'EXPORT_PUBLISHED' || type === 'ACK_EXPORT') fields = ['type', 'expectedRevision', 'binding'];
  else if (type === 'ACTIVATE_CANDIDATE' || type === 'CANCEL_CANDIDATE' || type === 'REPORT_LOST' ||
      type === 'RETIRE' || type === 'REVOKE' || type === 'DESTROY') fields = ['type', 'expectedRevision', 'keyId'];
  else if (type === 'ENABLE_SCHEDULE') fields = ['type', 'expectedRevision'];
  else return null;
  if (!hasExactFields(command, fields)) return null;
  if (fields.includes('keyId') && !isUuid(command.keyId)) return null;
  if (type === 'REGISTER_CANDIDATE' && !isFingerprint(command.fingerprint)) return null;
  if (type === 'BEGIN_EXPORT' && (!isUuid(command.exportId) ||
      !isPositiveSafeInteger(command.descriptorVersion) || !isFingerprint(command.descriptorSha256))) return null;
  if (type === 'EXPORT_PUBLISHED' || type === 'ACK_EXPORT') {
    const binding = validateBinding(command.binding);
    if (!binding) return null;
    return { type, expectedRevision: command.expectedRevision, binding };
  }
  if (type === 'REGISTER_CANDIDATE') return { type, expectedRevision: command.expectedRevision,
    keyId: command.keyId, fingerprint: command.fingerprint };
  if (type === 'BEGIN_EXPORT') return { type, expectedRevision: command.expectedRevision,
    keyId: command.keyId, exportId: command.exportId, descriptorVersion: command.descriptorVersion,
    descriptorSha256: command.descriptorSha256 };
  if (fields.includes('keyId')) return { type, expectedRevision: command.expectedRevision, keyId: command.keyId };
  return { type, expectedRevision: command.expectedRevision };
}

function validateFactoryOptions(value) {
  const options = readDataRecord(value, 1);
  return options && hasExactFields(options, ['assertAuthority']) &&
    typeof options.assertAuthority === 'function' && !types.isProxy(options.assertAuthority);
}

function validateInitialOptions(value) {
  const options = readDataRecord(value, 1);
  if (!options || !hasExactFields(options, ['modelId']) || !isUuid(options.modelId)) return null;
  return { modelId: options.modelId };
}

function validateRestoreOptions(value) {
  const options = readDataRecord(value, 2);
  if (!options || !hasExactFields(options, ['expectedModelId', 'expectedRevision']) ||
      !isUuid(options.expectedModelId) || !isRevision(options.expectedRevision)) return null;
  return { expectedModelId: options.expectedModelId, expectedRevision: options.expectedRevision };
}

function validateSnapshotKey(value, expectedGeneration) {
  const record = readDataRecord(value, KEY_FIELDS.length);
  if (!record || !hasExactFields(record, KEY_FIELDS) || !isUuid(record.keyId) ||
      !isFingerprint(record.fingerprint) || record.generation !== expectedGeneration) return null;
  const validRole = record.role === 'pending' || record.role === 'active' ||
    record.role === 'decrypt-only' || record.role === 'retired';
  if (!validRole) return null;
  if (record.role === 'retired') {
    if (record.reason !== 'cancelled-pending' && record.reason !== 'reported-lost') return null;
  } else if (record.reason !== null) return null;
  return { keyId: record.keyId, fingerprint: record.fingerprint, generation: record.generation,
    role: record.role, reason: record.reason };
}

function validateSnapshotExport(value, expectedGeneration, modelId, keyById) {
  const record = readDataRecord(value, EXPORT_FIELDS.length);
  if (!record || !hasExactFields(record, EXPORT_FIELDS)) return null;
  if (!isUuid(record.modelId) || record.modelId !== modelId || record.purpose !== 'portable-backup' ||
      !isUuid(record.keyId) || !isFingerprint(record.fingerprint) ||
      !isPositiveSafeInteger(record.keyGeneration) || !isUuid(record.exportId) ||
      record.exportGeneration !== expectedGeneration || !isPositiveSafeInteger(record.descriptorVersion) ||
      !isFingerprint(record.descriptorSha256)) return null;
  if (record.status !== 'pending' && record.status !== 'published' && record.status !== 'acknowledged') return null;
  const key = keyById.get(record.keyId);
  if (!key || key.fingerprint !== record.fingerprint || key.generation !== record.keyGeneration) return null;
  return { modelId: record.modelId, purpose: record.purpose, keyId: record.keyId,
    fingerprint: record.fingerprint, keyGeneration: record.keyGeneration, exportId: record.exportId,
    exportGeneration: record.exportGeneration, descriptorVersion: record.descriptorVersion,
    descriptorSha256: record.descriptorSha256, status: record.status };
}

function validateSnapshot(value) {
  const snapshot = readDataRecord(value, SNAPSHOT_FIELDS.length);
  if (!snapshot || !hasExactFields(snapshot, SNAPSHOT_FIELDS)) return { ok: false, code: 'C07_INVALID_INPUT' };
  if (!Number.isSafeInteger(snapshot.schemaVersion)) {
    return { ok: false, code: 'C07_INVALID_INPUT' };
  }
  if (snapshot.schemaVersion !== 1) return { ok: false, code: 'C07_VERSION_UNSUPPORTED' };
  if (!isUuid(snapshot.modelId) || snapshot.purpose !== 'portable-backup' || !isRevision(snapshot.revision) ||
      snapshot.runtimeEnabled !== false) return { ok: false, code: 'C07_INVALID_INPUT' };
  const keyArray = readBoundedArray(snapshot.keys, MAX_KEYS);
  if (!keyArray.ok) return { ok: false, code: keyArray.tooMany ? 'C07_LIMIT_EXCEEDED' : 'C07_INVALID_INPUT' };
  const exportArray = readBoundedArray(snapshot.exports, MAX_EXPORTS);
  if (!exportArray.ok) return { ok: false, code: exportArray.tooMany ? 'C07_LIMIT_EXCEEDED' : 'C07_INVALID_INPUT' };

  const keys = [];
  const keyById = new Map();
  const fingerprints = new Set();
  let activeCount = 0;
  let pendingCount = 0;
  let activeGeneration = 0;
  let maximumDecryptGeneration = 0;
  for (let index = 0; index < keyArray.values.length; index++) {
    const key = validateSnapshotKey(keyArray.values[index], index + 1);
    if (!key || keyById.has(key.keyId) || fingerprints.has(key.fingerprint)) {
      return { ok: false, code: 'C07_INVALID_INPUT' };
    }
    keys.push(key);
    keyById.set(key.keyId, key);
    fingerprints.add(key.fingerprint);
    if (key.role === 'active') { activeCount++; activeGeneration = key.generation; }
    if (key.role === 'pending') pendingCount++;
    if (key.role === 'decrypt-only') maximumDecryptGeneration = key.generation;
  }
  if (activeCount > 1 || pendingCount > 1 ||
      (pendingCount === 1 && keys[keys.length - 1].role !== 'pending') ||
      (activeCount === 1 && activeGeneration <= maximumDecryptGeneration)) {
    return { ok: false, code: 'C07_INVALID_INPUT' };
  }

  const exports = [];
  const exportIds = new Set();
  const latestExportByKey = new Map();
  for (let index = 0; index < exportArray.values.length; index++) {
    const item = validateSnapshotExport(exportArray.values[index], index + 1, snapshot.modelId, keyById);
    if (!item || exportIds.has(item.exportId)) return { ok: false, code: 'C07_INVALID_INPUT' };
    exports.push(item);
    exportIds.add(item.exportId);
    latestExportByKey.set(item.keyId, item);
  }
  for (const key of keys) {
    if ((key.role === 'active' || key.role === 'decrypt-only') &&
        latestExportByKey.get(key.keyId)?.status !== 'acknowledged') {
      return { ok: false, code: 'C07_INVALID_INPUT' };
    }
  }
  return { ok: true, state: { schemaVersion: 1, modelId: snapshot.modelId,
    purpose: 'portable-backup', revision: snapshot.revision, runtimeEnabled: false, keys, exports } };
}

module.exports = {
  validateFactoryOptions,
  validateCommand,
  validateInitialOptions,
  validateRestoreOptions,
  validateSnapshot
};
