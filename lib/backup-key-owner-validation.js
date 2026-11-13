'use strict';

const { types } = require('node:util');
const { parseRequest } = require('./backup-key-lifecycle-contract');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const BINDING_FIELDS = Object.freeze(['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
  'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256']);
const SELECTION_FIELDS = Object.freeze(['mode', 'modelId', 'keyId', 'fingerprint', 'expectedRevision']);
const SOURCE_FIELDS = Object.freeze(['passphrase', 'managedKey', 'recoveryFile', 'keyConfirmation']);

function invalid() { throw Object.assign(new Error('BACKUP_KEY_INVALID_INPUT'), { code: 'BACKUP_KEY_INVALID_INPUT' }); }

function readExact(value, fields) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) return null;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result = Object.create(null);
  for (const field of fields) {
    const descriptor = descriptors[field];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) return null;
    result[field] = descriptor.value;
  }
  return result;
}

function validUuid(value) { return typeof value === 'string' && value.length === 36 && UUID.test(value); }
function validDigest(value) { return typeof value === 'string' && value.length === 64 && DIGEST.test(value); }
function validRevision(value) { return Number.isSafeInteger(value) && value >= 0; }
function ownFields(record, fields) { return Object.freeze(Object.fromEntries(fields.map(field => [field, record[field]]))); }

function parseOwnerBinding(value) {
  const binding = readExact(value, BINDING_FIELDS);
  if (!binding || !validUuid(binding.modelId) || binding.purpose !== 'portable-backup' ||
      !validUuid(binding.keyId) || !validDigest(binding.fingerprint) ||
      !Number.isSafeInteger(binding.keyGeneration) || binding.keyGeneration < 1 ||
      !validUuid(binding.exportId) || !Number.isSafeInteger(binding.exportGeneration) || binding.exportGeneration < 1 ||
      !Number.isSafeInteger(binding.descriptorVersion) || binding.descriptorVersion !== 1 ||
      !validDigest(binding.descriptorSha256)) invalid();
  return ownFields(binding, BINDING_FIELDS);
}

function parseOwnerSelection(value) {
  const selection = readExact(value, SELECTION_FIELDS);
  if (!selection || selection.mode !== 'managed-key' || !validUuid(selection.modelId) ||
      !validUuid(selection.keyId) || !validDigest(selection.fingerprint) || !validRevision(selection.expectedRevision)) invalid();
  return ownFields(selection, SELECTION_FIELDS);
}

function parseOwnerRestoreBinding(value) {
  const binding = readExact(value, ['jobId', 'sha256', 'phase']);
  if (!binding || !validUuid(binding.jobId) || !validDigest(binding.sha256) ||
      (binding.phase !== 'preview' && binding.phase !== 'apply')) invalid();
  return ownFields(binding, ['jobId', 'sha256', 'phase']);
}

function parseRestoreMaterialRequest(value) {
  const fields = ['opId', 'expectedRevision', 'type', 'jobId', 'sha256', 'phase', 'sourceSha256'];
  const request = readExact(value, fields);
  if (!request || !validUuid(request.opId) || !validRevision(request.expectedRevision) ||
      request.type !== 'RESTORE_MATERIAL' || !validUuid(request.jobId) || !validDigest(request.sha256) ||
      (request.phase !== 'preview' && request.phase !== 'apply') || !validDigest(request.sourceSha256)) invalid();
  return ownFields(request, fields);
}

function parseOwnerActionRequest(value) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) invalid();
  const typeDescriptor = Object.getOwnPropertyDescriptor(value, 'type');
  if (!typeDescriptor || !Object.hasOwn(typeDescriptor, 'value') || typeof typeDescriptor.value !== 'string') invalid();
  if (typeDescriptor.value === 'INITIALIZE') {
    const request = readExact(value, ['opId', 'expectedRevision', 'type']);
    if (!request || !validUuid(request.opId) || request.expectedRevision !== 0 || request.type !== 'INITIALIZE') invalid();
    return ownFields(request, ['opId', 'expectedRevision', 'type']);
  }
  if (typeDescriptor.value === 'DOWNLOAD_RECOVERY') {
    const request = readExact(value, ['opId', 'expectedRevision', 'type', 'binding']);
    if (!request || !validUuid(request.opId) || !validRevision(request.expectedRevision) ||
        request.type !== 'DOWNLOAD_RECOVERY') invalid();
    return Object.freeze({ opId: request.opId, expectedRevision: request.expectedRevision,
      type: request.type, binding: parseOwnerBinding(request.binding) });
  }
  if (typeDescriptor.value === 'RESTORE_MATERIAL') return parseRestoreMaterialRequest(value);
  let parsed;
  try { parsed = parseRequest(value); }
  catch (_) { invalid(); }
  if (!['CREATE_CANDIDATE', 'EXPORT_RECOVERY', 'ACK_EXPORT', 'ACTIVATE_CANDIDATE',
    'CANCEL_CANDIDATE', 'REPORT_LOST'].includes(parsed.type)) invalid();
  return parsed;
}

function canonicalOwnerRequest(value) { return JSON.stringify(value); }

function sameOwnerBinding(left, right) {
  const a = parseOwnerBinding(left);
  const b = parseOwnerBinding(right);
  return BINDING_FIELDS.every(field => a[field] === b[field]);
}

function stripOwnerRestoreFields(body) {
  if (body === null || typeof body !== 'object' || types.isProxy(body) ||
      (Object.getPrototypeOf(body) !== Object.prototype && Object.getPrototypeOf(body) !== null)) {
    return Object.freeze({ valid: false, values: Object.freeze({}) });
  }
  const descriptors = Object.getOwnPropertyDescriptors(body);
  const values = {};
  let valid = true;
  for (const field of SOURCE_FIELDS) {
    const descriptor = descriptors[field];
    if (!descriptor) continue;
    if (descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) valid = false;
    else values[field] = descriptor.value;
    if (!Reflect.deleteProperty(body, field)) {
      if (descriptor.writable === true) body[field] = undefined;
      else valid = false;
    }
  }
  return Object.freeze({ valid, values: Object.freeze(values) });
}

function isOwnerUuid(value) { return validUuid(value); }

module.exports = { parseOwnerActionRequest, parseOwnerSelection, parseOwnerRestoreBinding,
  parseOwnerBinding, canonicalOwnerRequest, sameOwnerBinding, stripOwnerRestoreFields,
  validUuid: isOwnerUuid, validDigest, validRevision };
