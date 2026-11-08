'use strict';

const {
  LIMITS,
  parseHead,
  parseOperation,
  parseRequest,
  lifecycleError
} = require('./backup-key-lifecycle-contract');
const { validateSnapshot } = require('./backup-key-lifecycle-validation');

const BINDING_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId',
  'exportGeneration', 'descriptorVersion', 'descriptorSha256'];
const KEY_FIELDS = ['keyId', 'fingerprint', 'generation', 'role', 'reason'];
const EXPORT_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration', 'exportId',
  'exportGeneration', 'descriptorVersion', 'descriptorSha256', 'status'];
const CLEAN_OUTCOME = Object.freeze({ published: false, durable: false, quiescent: true, cleanupComplete: true });

function safeInteger(value) { return Number.isSafeInteger(value) && value >= 0; }

function canonicalSnapshot(value, modelId) {
  const validated = validateSnapshot(value);
  if (!validated.ok) {
    throw lifecycleError(validated.code === 'C07_LIMIT_EXCEEDED' ? 'LIMIT_EXCEEDED' : 'INVALID_INPUT');
  }
  if (validated.state.modelId !== modelId) throw lifecycleError('INVALID_INPUT');
  return parseHead({ schemaVersion: 1, modelId, storeRevision: 0,
    modelRevision: validated.state.revision, snapshot: validated.state }, modelId).snapshot;
}

function makeHead(snapshot, storeRevision, modelId) {
  return parseHead({ schemaVersion: 1, modelId, storeRevision, modelRevision: snapshot.revision, snapshot }, modelId);
}

function canonicalBinding(value, request, modelId) {
  const parsed = parseRequest({ opId: request.opId, expectedRevision: request.expectedRevision,
    type: 'ACK_EXPORT', binding: value });
  const binding = parsed.binding;
  if (binding.modelId !== modelId || binding.keyId !== request.keyId || binding.exportId !== request.exportId) {
    throw lifecycleError('INVALID_INPUT');
  }
  return binding;
}

function sameFields(left, right, fields) {
  return fields.every(field => left[field] === right[field]);
}

function sameBinding(left, right) { return sameFields(left, right, BINDING_FIELDS); }

function sameKey(left, right) { return sameFields(left, right, KEY_FIELDS); }

function sameExport(left, right) { return sameFields(left, right, EXPORT_FIELDS); }

function sameSnapshot(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

function makeOperation(request, phase, modelId, fields = {}) {
  return parseOperation({ opId: request.opId, request, phase, baseRevision: request.expectedRevision,
    binding: fields.binding ?? null, outcome: fields.outcome ?? null,
    terminalResult: fields.terminalResult ?? null }, modelId);
}

function findOperation(operations, opId) { return operations.find(item => item.opId === opId) || null; }

function findKey(snapshot, keyId) { return snapshot.keys.find(item => item.keyId === keyId) || null; }

function findExport(snapshot, keyId, exportId) {
  return snapshot.exports.find(item => item.keyId === keyId && item.exportId === exportId) || null;
}

function bindingFromExport(item) {
  return Object.freeze({ modelId: item.modelId, purpose: item.purpose, keyId: item.keyId,
    fingerprint: item.fingerprint, keyGeneration: item.keyGeneration, exportId: item.exportId,
    exportGeneration: item.exportGeneration, descriptorVersion: item.descriptorVersion,
    descriptorSha256: item.descriptorSha256 });
}

function assertBoundSnapshot(snapshot, request, binding, expectedRevision) {
  if (snapshot.revision !== expectedRevision) throw lifecycleError('REVISION_MISMATCH');
  const key = findKey(snapshot, request.keyId);
  const item = findExport(snapshot, request.keyId, request.exportId);
  if (!key || key.role !== 'pending' || !item || item.status !== 'pending' ||
      !sameBinding(bindingFromExport(item), binding)) throw lifecycleError('INVALID_TRANSITION');
}

function assertRevisionStep(current, next) {
  if (current.revision === Number.MAX_SAFE_INTEGER) throw lifecycleError('LIMIT_EXCEEDED');
  if (next.revision !== current.revision + 1) throw lifecycleError('REVISION_MISMATCH');
}

function assertMetadataSame(current, next) {
  if (current.modelId !== next.modelId || current.purpose !== next.purpose ||
      current.runtimeEnabled !== next.runtimeEnabled) throw lifecycleError('INVALID_TRANSITION');
}

function assertCreateTransition(current, request, next) {
  assertRevisionStep(current, next);
  assertMetadataSame(current, next);
  if (next.keys.length !== current.keys.length + 1 || next.exports.length !== current.exports.length ||
      !current.keys.every((key, index) => sameKey(key, next.keys[index])) ||
      !current.exports.every((item, index) => sameExport(item, next.exports[index]))) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  const created = next.keys[next.keys.length - 1];
  if (created.keyId !== request.keyId || created.role !== 'pending' || created.reason !== null) {
    throw lifecycleError('INVALID_TRANSITION');
  }
}

function assertBeginExportTransition(current, request, next, binding) {
  assertRevisionStep(current, next);
  assertMetadataSame(current, next);
  if (next.keys.length !== current.keys.length || next.exports.length !== current.exports.length + 1 ||
      !current.keys.every((key, index) => sameKey(key, next.keys[index])) ||
      !current.exports.every((item, index) => sameExport(item, next.exports[index]))) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  const key = findKey(current, request.keyId);
  const item = next.exports[next.exports.length - 1];
  if (!key || key.role !== 'pending' || item.status !== 'pending' ||
      item.exportId !== request.exportId ||
      item.keyId !== request.keyId || !sameBinding(bindingFromExport(item), binding)) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  if (current.exports.some(exportItem => exportItem.exportId === request.exportId)) {
    throw lifecycleError('CONFLICT');
  }
}

function assertExportStatusTransition(current, request, next, binding, fromStatus, toStatus) {
  assertRevisionStep(current, next);
  assertMetadataSame(current, next);
  if (next.keys.length !== current.keys.length || next.exports.length !== current.exports.length ||
      !current.keys.every((key, index) => sameKey(key, next.keys[index]))) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  const index = current.exports.findIndex(item => item.keyId === request.keyId && item.exportId === request.exportId);
  if (index < 0 || current.exports[index].status !== fromStatus ||
      !sameBinding(bindingFromExport(current.exports[index]), binding)) throw lifecycleError('INVALID_TRANSITION');
  for (let offset = 0; offset < current.exports.length; offset++) {
    if (offset === index) continue;
    if (!sameExport(current.exports[offset], next.exports[offset])) throw lifecycleError('INVALID_TRANSITION');
  }
  const expected = { ...current.exports[index], status: toStatus };
  if (!sameExport(expected, next.exports[index])) throw lifecycleError('INVALID_TRANSITION');
}

function assertActivateTransition(current, request, next) {
  assertRevisionStep(current, next);
  assertMetadataSame(current, next);
  if (next.keys.length !== current.keys.length || next.exports.length !== current.exports.length ||
      !current.exports.every((item, index) => sameExport(item, next.exports[index]))) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  const candidate = findKey(current, request.keyId);
  if (!candidate || candidate.role !== 'pending' ||
      !current.exports.some(item => item.keyId === request.keyId && item.status === 'acknowledged')) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  for (let index = 0; index < current.keys.length; index++) {
    const source = current.keys[index];
    const target = next.keys[index];
    const expectedRole = source.keyId === request.keyId ? 'active' :
      (source.role === 'active' ? 'decrypt-only' : source.role);
    const expectedReason = expectedRole === 'retired' ? source.reason : null;
    if (target.keyId !== source.keyId || target.fingerprint !== source.fingerprint ||
        target.generation !== source.generation || target.role !== expectedRole || target.reason !== expectedReason) {
      throw lifecycleError('INVALID_TRANSITION');
    }
  }
}

function assertRetireTransition(current, request, next, expectedRole, expectedReason) {
  assertRevisionStep(current, next);
  assertMetadataSame(current, next);
  if (next.keys.length !== current.keys.length || next.exports.length !== current.exports.length ||
      !current.exports.every((item, index) => sameExport(item, next.exports[index]))) {
    throw lifecycleError('INVALID_TRANSITION');
  }
  const targetIndex = current.keys.findIndex(key => key.keyId === request.keyId);
  if (targetIndex < 0) throw lifecycleError('INVALID_TRANSITION');
  for (let index = 0; index < current.keys.length; index++) {
    const source = current.keys[index];
    const target = next.keys[index];
    if (index === targetIndex) {
      if (source.role === 'retired' || target.role !== 'retired' || target.reason !== expectedReason ||
          target.keyId !== source.keyId || target.fingerprint !== source.fingerprint ||
          target.generation !== source.generation) throw lifecycleError('INVALID_TRANSITION');
    } else if (!sameKey(source, target)) throw lifecycleError('INVALID_TRANSITION');
  }
  if (expectedRole && current.keys[targetIndex].role !== expectedRole) throw lifecycleError('INVALID_TRANSITION');
}

function assertTransition(current, request, next, phase, binding = null) {
  if (phase === 'unchanged') {
    if (!sameSnapshot(current, next)) throw lifecycleError('INVALID_TRANSITION');
    return;
  }
  if (request.type === 'CREATE_CANDIDATE') return assertCreateTransition(current, request, next);
  if (request.type === 'EXPORT_RECOVERY' && phase === 'begin') {
    return assertBeginExportTransition(current, request, next, binding);
  }
  if (request.type === 'EXPORT_RECOVERY' && phase === 'publish') {
    return assertExportStatusTransition(current, request, next, binding, 'pending', 'published');
  }
  if (request.type === 'ACK_EXPORT') {
    const ack = request.binding;
    return assertExportStatusTransition(current, { keyId: ack.keyId, exportId: ack.exportId },
      next, ack, 'published', 'acknowledged');
  }
  if (request.type === 'ACTIVATE_CANDIDATE') return assertActivateTransition(current, request, next);
  if (request.type === 'CANCEL_CANDIDATE') {
    return assertRetireTransition(current, request, next, 'pending', 'cancelled-pending');
  }
  return assertRetireTransition(current, request, next, null, 'reported-lost');
}

function isUnfinished(operation) {
  return operation.phase === 'INTENT' || operation.phase === 'EXPORT_BOUND' || operation.phase === 'HOLD';
}

function isLease(operation) {
  return operation.request.type === 'LEASE_ENCRYPT' || operation.request.type === 'LEASE_DECRYPT';
}

function operationHasBindingInSnapshot(operation, snapshot, allowedStatuses) {
  const item = findExport(snapshot, operation.request.keyId, operation.request.exportId);
  if (!item || !allowedStatuses.includes(item.status)) return false;
  return sameBinding(bindingFromExport(item), operation.binding);
}

function validateOperationAgainstHead(operation, head) {
  const request = operation.request;
  const headRevision = head.modelRevision;
  const claimedType = request.type === 'CREATE_CANDIDATE' || request.type === 'EXPORT_RECOVERY' ||
    request.type === 'LEASE_ENCRYPT' || request.type === 'LEASE_DECRYPT';
  if (operation.phase !== 'DONE' && !claimedType) throw lifecycleError('STORE_CORRUPT');
  if (operation.baseRevision > headRevision) throw lifecycleError('STORE_CORRUPT');
  if (operation.terminalResult && operation.terminalResult.modelRevision > headRevision) {
    throw lifecycleError('STORE_CORRUPT');
  }
  if (operation.phase === 'DONE' && operation.outcome !== null) throw lifecycleError('STORE_CORRUPT');
  if (request.type === 'CREATE_CANDIDATE') {
    const key = findKey(head.snapshot, request.keyId);
    if (operation.phase === 'DONE') {
      if (headRevision < operation.baseRevision + 1 || !key || key.fingerprint !== operation.terminalResult.identity.fingerprint ||
          operation.terminalResult.modelRevision !== operation.baseRevision + 1) throw lifecycleError('STORE_CORRUPT');
    } else if (key || ((operation.phase === 'INTENT' || operation.phase === 'HOLD') &&
        headRevision !== operation.baseRevision)) throw lifecycleError('STORE_CORRUPT');
  }
  if (request.type === 'EXPORT_RECOVERY') validateExportOperation(operation, head);
  if (isLease(operation)) validateLeaseOperation(operation, head);
  if (operation.phase === 'DONE' && !isLease(operation) &&
      request.type !== 'EXPORT_RECOVERY' && operation.terminalResult.modelRevision !== operation.baseRevision + 1) {
    throw lifecycleError('STORE_CORRUPT');
  }
  if (operation.phase === 'CLEAN_FAILURE' && !isLease(operation)) {
    const expected = request.type === 'EXPORT_RECOVERY' && operation.binding
      ? operation.baseRevision + 1 : operation.baseRevision;
    if (operation.terminalResult.modelRevision !== expected) throw lifecycleError('STORE_CORRUPT');
  }
}

function validateExportOperation(operation, head) {
  const request = operation.request;
  const item = findExport(head.snapshot, request.keyId, request.exportId);
  const hasBinding = operation.binding !== null;
  if (operation.phase === 'DONE') {
    if (!operationHasBindingInSnapshot(operation, head.snapshot, ['published', 'acknowledged']) ||
        !sameBinding(operation.terminalResult.binding, operation.binding) ||
        operation.terminalResult.modelRevision !== operation.baseRevision + 2) throw lifecycleError('STORE_CORRUPT');
  } else if (operation.phase === 'EXPORT_BOUND' || (operation.phase === 'HOLD' && hasBinding)) {
    if (!operationHasBindingInSnapshot(operation, head.snapshot, ['pending']) ||
        head.modelRevision !== operation.baseRevision + 1) throw lifecycleError('STORE_CORRUPT');
  } else if (operation.phase === 'CLEAN_FAILURE' && hasBinding) {
    if (!operationHasBindingInSnapshot(operation, head.snapshot, ['pending'])) throw lifecycleError('STORE_CORRUPT');
  } else if (item || ((operation.phase === 'INTENT' || operation.phase === 'HOLD') &&
      head.modelRevision !== operation.baseRevision)) throw lifecycleError('STORE_CORRUPT');
}

function validateLeaseOperation(operation, head) {
  const key = findKey(head.snapshot, operation.request.keyId);
  const request = operation.request;
  const identity = operation.terminalResult?.identity;
  if (!key || (identity && key.fingerprint !== identity.fingerprint)) throw lifecycleError('STORE_CORRUPT');
  if (isUnfinished(operation)) {
    const usable = key.role === 'active' || (request.type === 'LEASE_DECRYPT' && key.role === 'decrypt-only');
    if (!usable) throw lifecycleError('STORE_CORRUPT');
  }
  if (operation.phase === 'DONE' && operation.terminalResult.modelRevision < operation.baseRevision) {
    throw lifecycleError('STORE_CORRUPT');
  }
  if (operation.phase === 'CLEAN_FAILURE' && operation.terminalResult.modelRevision < operation.baseRevision) {
    throw lifecycleError('STORE_CORRUPT');
  }
}

function validateStoreView(head, operations, modelId) {
  if (head.modelId !== modelId || operations.length > LIMITS.operations || head.storeRevision < operations.length) {
    throw lifecycleError('STORE_CORRUPT');
  }
  const opIds = new Set();
  const createdKeys = new Set();
  const reservedExports = new Set();
  for (const operation of operations) {
    if (opIds.has(operation.opId)) throw lifecycleError('STORE_CORRUPT');
    opIds.add(operation.opId);
    if (operation.request.type === 'CREATE_CANDIDATE') {
      if (createdKeys.has(operation.request.keyId)) throw lifecycleError('STORE_CORRUPT');
      createdKeys.add(operation.request.keyId);
    }
    if (operation.request.type === 'EXPORT_RECOVERY') {
      if (reservedExports.has(operation.request.exportId)) throw lifecycleError('STORE_CORRUPT');
      reservedExports.add(operation.request.exportId);
    }
    validateOperationAgainstHead(operation, head);
  }
  for (const key of head.snapshot.keys) if (!createdKeys.has(key.keyId)) throw lifecycleError('STORE_CORRUPT');
  for (const item of head.snapshot.exports) if (!reservedExports.has(item.exportId)) throw lifecycleError('STORE_CORRUPT');
  return Object.freeze({ head, operations: Object.freeze(operations.slice()) });
}

function isCleanRefusal(outcome) {
  return outcome.published === CLEAN_OUTCOME.published && outcome.durable === CLEAN_OUTCOME.durable &&
    outcome.quiescent === CLEAN_OUTCOME.quiescent && outcome.cleanupComplete === CLEAN_OUTCOME.cleanupComplete;
}

module.exports = Object.freeze({ safeInteger, canonicalSnapshot, makeHead, canonicalBinding, sameBinding,
  makeOperation, findOperation, findKey, assertBoundSnapshot, assertTransition, validateStoreView, isCleanRefusal });
