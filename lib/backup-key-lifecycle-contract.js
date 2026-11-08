'use strict';

const assert = require('node:assert');
const { types } = require('node:util');
const { validateSnapshot } = require('./backup-key-lifecycle-validation');

const PURPOSE = 'portable-backup';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const BINDING_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
  'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256'];
const IDENTITY_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint'];
const OUTCOME_FIELDS = ['published', 'durable', 'quiescent', 'cleanupComplete'];
const HEAD_FIELDS = ['schemaVersion', 'modelId', 'storeRevision', 'modelRevision', 'snapshot'];
const OPERATION_FIELDS = ['opId', 'request', 'phase', 'baseRevision', 'binding', 'outcome', 'terminalResult'];
const TERMINAL_FIELDS = ['opId', 'type', 'code', 'modelRevision', 'identity', 'binding'];
const REQUEST_BASE_FIELDS = ['opId', 'expectedRevision', 'type'];
const REQUEST_OPTIONAL_FIELDS = ['keyId', 'fingerprint', 'exportId', 'binding'];
const REQUEST_FIELDS = new Map([
  ['CREATE_CANDIDATE', ['opId', 'expectedRevision', 'type', 'keyId']],
  ['EXPORT_RECOVERY', ['opId', 'expectedRevision', 'type', 'keyId', 'exportId']],
  ['ACK_EXPORT', ['opId', 'expectedRevision', 'type', 'binding']],
  ['ACTIVATE_CANDIDATE', ['opId', 'expectedRevision', 'type', 'keyId']],
  ['CANCEL_CANDIDATE', ['opId', 'expectedRevision', 'type', 'keyId']],
  ['REPORT_LOST', ['opId', 'expectedRevision', 'type', 'keyId']],
  ['LEASE_ENCRYPT', ['opId', 'expectedRevision', 'type', 'keyId']],
  ['LEASE_DECRYPT', ['opId', 'expectedRevision', 'type', 'keyId']]
]);
const ERROR_SUFFIXES = new Set(['INVALID_INPUT', 'AUTHORITY_REQUIRED', 'NOT_INITIALIZED', 'CONFLICT',
  'REVISION_MISMATCH', 'RECOVERY_REQUIRED', 'INVALID_TRANSITION', 'LIMIT_EXCEEDED', 'UNSAFE_PATH',
  'STORE_UNAVAILABLE', 'STORE_CORRUPT', 'PROVIDER_REFUSED', 'CLOSED', 'UNSETTLED']);
const ERROR_FULL_CODES = new Map([...ERROR_SUFFIXES].map(suffix => [`C07C_${suffix}`, suffix]));
const BRANDED_ERRORS = new WeakMap();
const LIMITS = Object.freeze({ snapshotBytes: 1048576, recordBytes: 8192, operations: 4096 });

function lifecycleError(code) {
  const suffix = ERROR_SUFFIXES.has(code) ? code : (ERROR_FULL_CODES.get(code) || 'INVALID_INPUT');
  const fixedCode = `C07C_${suffix}`;
  const error = new Error(fixedCode);
  error.code = fixedCode;
  BRANDED_ERRORS.set(error, fixedCode);
  return error;
}

function getLifecycleFailure(error) {
  const code = BRANDED_ERRORS.get(error);
  if (code === undefined) return undefined;
  return Object.freeze({ code });
}

function readRecord(value, requiredFields, optionalFields = []) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) {
    throw lifecycleError('INVALID_INPUT');
  }
  const prototype = Object.getPrototypeOf(value);
  const keys = Reflect.ownKeys(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if ((prototype !== Object.prototype && prototype !== null) ||
      keys.length > requiredFields.length + optionalFields.length) {
    throw lifecycleError('INVALID_INPUT');
  }
  const copy = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' ||
        (!requiredFields.includes(key) && !optionalFields.includes(key))) {
      throw lifecycleError('INVALID_INPUT');
    }
    const descriptor = descriptors[key];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
      throw lifecycleError('INVALID_INPUT');
    }
    copy[key] = descriptor.value;
  }
  for (const field of requiredFields) {
    if (!Object.hasOwn(copy, field)) throw lifecycleError('INVALID_INPUT');
  }
  return copy;
}

function isUuid(value) {
  return typeof value === 'string' && value.length === 36 && UUID.test(value);
}

function isDigest(value) {
  return typeof value === 'string' && value.length === 64 && DIGEST.test(value);
}

function isRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < value.length; index++) items.push(canonicalJson(value[index]));
    return `[${items.join(',')}]`;
  }
  const fields = [];
  for (const key of Object.keys(value)) fields.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${fields.join(',')}}`;
}

function assertSerializedLimit(value, limit, errorCode) {
  const size = Buffer.byteLength(canonicalJson(value), 'utf8');
  // The admitted schemas have fixed-width scalars and hard model caps; retain a guard for future changes.
  assert(size <= limit, lifecycleError(errorCode));
}

function freezeBoundedRecord(value, limit, errorCode) {
  const frozen = Object.freeze(value);
  assertSerializedLimit(frozen, limit, errorCode);
  return frozen;
}

function freezeBinding(value) {
  return Object.freeze({
    modelId: value.modelId,
    purpose: value.purpose,
    keyId: value.keyId,
    fingerprint: value.fingerprint,
    keyGeneration: value.keyGeneration,
    exportId: value.exportId,
    exportGeneration: value.exportGeneration,
    descriptorVersion: value.descriptorVersion,
    descriptorSha256: value.descriptorSha256
  });
}

function parseBinding(value) {
  const binding = readRecord(value, BINDING_FIELDS);
  if (!isUuid(binding.modelId) || binding.purpose !== PURPOSE || !isUuid(binding.keyId) ||
      !isDigest(binding.fingerprint) || !isPositiveSafeInteger(binding.keyGeneration) ||
      !isUuid(binding.exportId) || !isPositiveSafeInteger(binding.exportGeneration) ||
      !isPositiveSafeInteger(binding.descriptorVersion) || !isDigest(binding.descriptorSha256)) {
    throw lifecycleError('INVALID_INPUT');
  }
  return freezeBinding(binding);
}

function parseRequest(value) {
  const record = readRecord(value, REQUEST_BASE_FIELDS, REQUEST_OPTIONAL_FIELDS);
  if (!isUuid(record.opId) || !isRevision(record.expectedRevision) || typeof record.type !== 'string') {
    throw lifecycleError('INVALID_INPUT');
  }
  const fields = REQUEST_FIELDS.get(record.type);
  if (!fields) throw lifecycleError('INVALID_INPUT');
  const request = readRecord(record, fields);
  if (request.type === 'ACK_EXPORT') {
    const binding = parseBinding(request.binding);
    return freezeBoundedRecord({ opId: request.opId, expectedRevision: request.expectedRevision,
      type: request.type, binding }, LIMITS.recordBytes, 'LIMIT_EXCEEDED');
  }
  if (!isUuid(request.keyId)) throw lifecycleError('INVALID_INPUT');
  if (request.type === 'EXPORT_RECOVERY' && !isUuid(request.exportId)) {
    throw lifecycleError('INVALID_INPUT');
  }
  if (request.type === 'EXPORT_RECOVERY') {
    return freezeBoundedRecord({ opId: request.opId, expectedRevision: request.expectedRevision,
      type: request.type, keyId: request.keyId, exportId: request.exportId },
    LIMITS.recordBytes, 'LIMIT_EXCEEDED');
  }
  return freezeBoundedRecord({ opId: request.opId, expectedRevision: request.expectedRevision,
    type: request.type, keyId: request.keyId }, LIMITS.recordBytes, 'LIMIT_EXCEEDED');
}

function parseLease(value) {
  const lease = readRecord(value, ['opId', 'expectedRevision', 'keyId', 'usage']);
  if (!isUuid(lease.opId) || !isRevision(lease.expectedRevision) || !isUuid(lease.keyId)) {
    throw lifecycleError('INVALID_INPUT');
  }
  let type;
  if (lease.usage === 'encrypt') type = 'LEASE_ENCRYPT';
  else if (lease.usage === 'decrypt') type = 'LEASE_DECRYPT';
  else throw lifecycleError('INVALID_INPUT');
  return parseRequest({ opId: lease.opId, expectedRevision: lease.expectedRevision,
    type, keyId: lease.keyId });
}

function parseStatusQuery(value) {
  const query = readRecord(value, [], ['opId']);
  if (!Object.hasOwn(query, 'opId')) return Object.freeze({});
  if (!isUuid(query.opId)) throw lifecycleError('INVALID_INPUT');
  return Object.freeze({ opId: query.opId });
}

function parseOutcome(value) {
  const outcome = readRecord(value, OUTCOME_FIELDS);
  if (outcome.published !== true && outcome.published !== false && outcome.published !== null) {
    throw lifecycleError('INVALID_INPUT');
  }
  if (typeof outcome.durable !== 'boolean' || typeof outcome.quiescent !== 'boolean' ||
      typeof outcome.cleanupComplete !== 'boolean' || (outcome.durable && outcome.published !== true)) {
    throw lifecycleError('INVALID_INPUT');
  }
  return Object.freeze({ published: outcome.published, durable: outcome.durable,
    quiescent: outcome.quiescent, cleanupComplete: outcome.cleanupComplete });
}

function freezeSnapshot(state) {
  const keys = Object.freeze(state.keys.map(key => Object.freeze({ keyId: key.keyId,
    fingerprint: key.fingerprint, generation: key.generation, role: key.role, reason: key.reason })));
  const exports = Object.freeze(state.exports.map(item => Object.freeze({ modelId: item.modelId,
    purpose: item.purpose, keyId: item.keyId, fingerprint: item.fingerprint,
    keyGeneration: item.keyGeneration, exportId: item.exportId, exportGeneration: item.exportGeneration,
    descriptorVersion: item.descriptorVersion, descriptorSha256: item.descriptorSha256, status: item.status })));
  return Object.freeze({ schemaVersion: 1, modelId: state.modelId, purpose: PURPOSE,
    revision: state.revision, runtimeEnabled: false, keys, exports });
}

function parseHead(value, expectedModelId) {
  try {
    const head = readRecord(value, HEAD_FIELDS);
    if (!isUuid(expectedModelId) || head.schemaVersion !== 1 || !isUuid(head.modelId) ||
        head.modelId !== expectedModelId || !isRevision(head.storeRevision) ||
        !isRevision(head.modelRevision)) {
      throw lifecycleError('STORE_CORRUPT');
    }
    const validated = validateSnapshot(head.snapshot);
    if (!validated.ok) throw lifecycleError('STORE_CORRUPT');
    const snapshot = freezeSnapshot(validated.state);
    if (snapshot.modelId !== head.modelId || snapshot.revision !== head.modelRevision ||
        snapshot.runtimeEnabled !== false) {
      throw lifecycleError('STORE_CORRUPT');
    }
    assertSerializedLimit(snapshot, LIMITS.snapshotBytes, 'STORE_CORRUPT');
    return Object.freeze({ schemaVersion: 1, modelId: head.modelId, storeRevision: head.storeRevision,
      modelRevision: head.modelRevision, snapshot });
  } catch {
    throw lifecycleError('STORE_CORRUPT');
  }
}

function isRequestBinding(binding, request, expectedModelId) {
  return binding.modelId === expectedModelId && binding.keyId === request.keyId &&
    binding.exportId === request.exportId && binding.purpose === PURPOSE;
}

function parseIdentity(value, expectedModelId, expectedKeyId) {
  const identity = readRecord(value, IDENTITY_FIELDS);
  if (!isUuid(identity.modelId) || identity.modelId !== expectedModelId || identity.purpose !== PURPOSE ||
      !isUuid(identity.keyId) || identity.keyId !== expectedKeyId || !isDigest(identity.fingerprint)) {
    throw lifecycleError('INVALID_INPUT');
  }
  return Object.freeze({ modelId: identity.modelId, purpose: identity.purpose,
    keyId: identity.keyId, fingerprint: identity.fingerprint });
}

function parseTerminalResult(value, request, expectedModelId) {
  const terminal = readRecord(value, TERMINAL_FIELDS);
  if (terminal.opId !== request.opId || terminal.type !== request.type ||
      (terminal.code !== 'C07C_DONE' && terminal.code !== 'C07C_PROVIDER_REFUSED') ||
      !isRevision(terminal.modelRevision)) {
    throw lifecycleError('INVALID_INPUT');
  }
  const identity = terminal.identity === null ? null : parseIdentity(terminal.identity,
    expectedModelId, request.keyId);
  const binding = terminal.binding === null ? null : parseBinding(terminal.binding);
  if (binding && binding.modelId !== expectedModelId) throw lifecycleError('INVALID_INPUT');
  return freezeBoundedRecord({ opId: terminal.opId, type: terminal.type, code: terminal.code,
    modelRevision: terminal.modelRevision, identity, binding }, LIMITS.recordBytes, 'LIMIT_EXCEEDED');
}

function outcomeIsSafe(outcome) {
  return outcome !== null && outcome.published === true && outcome.durable === true &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function outcomeIsCleanRefusal(outcome) {
  return outcome !== null && outcome.published === false && outcome.durable === false &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function validateDoneReceipt(terminal, request, binding, expectedModelId) {
  if (terminal.code !== 'C07C_DONE') throw lifecycleError('INVALID_INPUT');
  if (request.type === 'CREATE_CANDIDATE' || request.type === 'LEASE_ENCRYPT' ||
      request.type === 'LEASE_DECRYPT') {
    if (terminal.identity === null || terminal.identity.keyId !== request.keyId ||
        terminal.identity.modelId !== expectedModelId || terminal.binding !== null) {
      throw lifecycleError('INVALID_INPUT');
    }
    return;
  }
  if (request.type === 'EXPORT_RECOVERY') {
    if (terminal.identity !== null || terminal.binding === null || binding === null ||
        !isRequestBinding(terminal.binding, request, expectedModelId) ||
        !isRequestBinding(binding, request, expectedModelId) ||
        !sameBinding(terminal.binding, binding)) {
      throw lifecycleError('INVALID_INPUT');
    }
    return;
  }
  if (terminal.identity !== null || terminal.binding !== null || binding !== null) {
    throw lifecycleError('INVALID_INPUT');
  }
}

function validateRefusedReceipt(terminal) {
  if (terminal.code !== 'C07C_PROVIDER_REFUSED' || terminal.identity !== null || terminal.binding !== null) {
    throw lifecycleError('INVALID_INPUT');
  }
}

function sameBinding(left, right) {
  for (const field of BINDING_FIELDS) if (left[field] !== right[field]) return false;
  return true;
}

function parseOperation(value, expectedModelId) {
  try {
    const operation = readRecord(value, OPERATION_FIELDS);
    const request = parseRequest(operation.request);
    if (!isUuid(expectedModelId) || !isUuid(operation.opId) || operation.opId !== request.opId ||
        !isRevision(operation.baseRevision) || operation.baseRevision !== request.expectedRevision) {
      throw lifecycleError('STORE_CORRUPT');
    }
    if (request.type === 'ACK_EXPORT' && request.binding.modelId !== expectedModelId) {
      throw lifecycleError('STORE_CORRUPT');
    }
    const binding = operation.binding === null ? null : parseBinding(operation.binding);
    if (binding !== null && (request.type !== 'EXPORT_RECOVERY' ||
        !isRequestBinding(binding, request, expectedModelId))) {
      throw lifecycleError('STORE_CORRUPT');
    }
    const outcome = operation.outcome === null ? null : parseOutcome(operation.outcome);
    const terminal = operation.terminalResult === null ? null : parseTerminalResult(
      operation.terminalResult, request, expectedModelId);
    switch (operation.phase) {
      case 'INTENT':
        if (binding !== null || outcome !== null || terminal !== null) {
          throw lifecycleError('STORE_CORRUPT');
        }
        break;
      case 'EXPORT_BOUND':
        if (request.type !== 'EXPORT_RECOVERY' || binding === null || outcome !== null || terminal !== null) {
          throw lifecycleError('STORE_CORRUPT');
        }
        break;
      case 'DONE':
        if (terminal === null || (outcome !== null && !outcomeIsSafe(outcome))) {
          throw lifecycleError('STORE_CORRUPT');
        }
        validateDoneReceipt(terminal, request, binding, expectedModelId);
        break;
      case 'CLEAN_FAILURE':
        if (!outcomeIsCleanRefusal(outcome) || terminal === null) throw lifecycleError('STORE_CORRUPT');
        validateRefusedReceipt(terminal);
        break;
      case 'HOLD':
        if (outcome === null || outcomeIsSafe(outcome) || outcomeIsCleanRefusal(outcome) || terminal !== null) {
          throw lifecycleError('STORE_CORRUPT');
        }
        break;
      default:
        throw lifecycleError('STORE_CORRUPT');
    }
    return Object.freeze({ opId: operation.opId, request, phase: operation.phase,
      baseRevision: operation.baseRevision, binding, outcome, terminalResult: terminal });
  } catch {
    throw lifecycleError('STORE_CORRUPT');
  }
}

function findKey(snapshot, keyId) {
  return snapshot.keys.find(key => key.keyId === keyId) || null;
}

function bindingFromExport(item) {
  return freezeBinding({ modelId: item.modelId, purpose: item.purpose, keyId: item.keyId,
    fingerprint: item.fingerprint, keyGeneration: item.keyGeneration, exportId: item.exportId,
    exportGeneration: item.exportGeneration, descriptorVersion: item.descriptorVersion,
    descriptorSha256: item.descriptorSha256 });
}

function findExport(snapshot, keyId, exportId) {
  return snapshot.exports.find(item => item.keyId === keyId && item.exportId === exportId) || null;
}

function assertReceiptDomain(request, snapshot) {
  if (request.type === 'CREATE_CANDIDATE') {
    const key = findKey(snapshot, request.keyId);
    if (!key || key.role !== 'pending') throw lifecycleError('INVALID_TRANSITION');
    return Object.freeze({ modelId: snapshot.modelId, purpose: PURPOSE, keyId: key.keyId,
      fingerprint: key.fingerprint });
  }
  if (request.type === 'EXPORT_RECOVERY') {
    const item = findExport(snapshot, request.keyId, request.exportId);
    if (!item || (item.status !== 'published' && item.status !== 'acknowledged')) {
      throw lifecycleError('INVALID_TRANSITION');
    }
    return bindingFromExport(item);
  }
  if (request.type === 'LEASE_ENCRYPT' || request.type === 'LEASE_DECRYPT') {
    const key = findKey(snapshot, request.keyId);
    const usable = key && (key.role === 'active' ||
      (request.type === 'LEASE_DECRYPT' && key.role === 'decrypt-only'));
    if (!usable) throw lifecycleError('INVALID_TRANSITION');
    return Object.freeze({ modelId: snapshot.modelId, purpose: PURPOSE, keyId: key.keyId,
      fingerprint: key.fingerprint });
  }
  if (request.type === 'ACK_EXPORT') {
    const requested = request.binding;
    const item = findExport(snapshot, requested.keyId, requested.exportId);
    if (!item || item.status !== 'acknowledged' ||
        !sameBinding(bindingFromExport(item), requested) || requested.modelId !== snapshot.modelId) {
      throw lifecycleError('INVALID_TRANSITION');
    }
    return null;
  }
  const key = findKey(snapshot, request.keyId);
  if (!key) throw lifecycleError('INVALID_TRANSITION');
  if (request.type === 'ACTIVATE_CANDIDATE' && key.role !== 'active') {
    throw lifecycleError('INVALID_TRANSITION');
  }
  if (request.type === 'CANCEL_CANDIDATE' &&
      (key.role !== 'retired' || key.reason !== 'cancelled-pending')) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  if (request.type === 'REPORT_LOST' &&
      (key.role !== 'retired' || key.reason !== 'reported-lost')) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  return null;
}

function makeReceipt(requestValue, snapshotValue, code) {
  const request = parseRequest(requestValue);
  if (code !== 'C07C_DONE' && code !== 'C07C_PROVIDER_REFUSED') {
    throw lifecycleError('INVALID_INPUT');
  }
  const validated = validateSnapshot(snapshotValue);
  if (!validated.ok) throw lifecycleError('INVALID_INPUT');
  const snapshot = freezeSnapshot(validated.state);
  assertSerializedLimit(snapshot, LIMITS.snapshotBytes, 'LIMIT_EXCEEDED');
  let identity = null;
  let binding = null;
  if (code === 'C07C_DONE') {
    const target = assertReceiptDomain(request, snapshot);
    if (request.type === 'CREATE_CANDIDATE' || request.type === 'LEASE_ENCRYPT' ||
        request.type === 'LEASE_DECRYPT') identity = target;
    if (request.type === 'EXPORT_RECOVERY') binding = target;
  }
  const receipt = Object.freeze({ opId: request.opId, type: request.type, code,
    modelRevision: snapshot.revision, identity, binding });
  return parseTerminalResult(receipt, request, snapshot.modelId);
}

module.exports = Object.freeze({ readRecord, parseRequest, parseLease, parseStatusQuery, parseOutcome,
  parseHead, parseOperation, makeReceipt, lifecycleError, getLifecycleFailure, LIMITS });
