'use strict';

const { types } = require('node:util');
const {
  LIMITS, readRecord, parseRequest, parseLease, parseStatusQuery, parseOutcome, parseHead,
  parseOperation, lifecycleError, getLifecycleFailure
} = require('./backup-key-lifecycle-contract');
const { preflightLease, findLeaseKey, withLease } = require('./backup-key-lifecycle-coordinator-leases');

const PURPOSE = 'portable-backup';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const IDENTITY_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint'];
const BINDING_FIELDS = ['modelId', 'purpose', 'keyId', 'fingerprint', 'keyGeneration',
  'exportId', 'exportGeneration', 'descriptorVersion', 'descriptorSha256'];
const UNKNOWN_OUTCOME = Object.freeze({ published: null, durable: false, quiescent: false, cleanupComplete: false });
const MODEL_FAILURES = new Map([
  ['C07_INVALID_INPUT', 'INVALID_INPUT'], ['C07_REVISION_MISMATCH', 'REVISION_MISMATCH'],
  ['C07_AUTHORITY_REQUIRED', 'AUTHORITY_REQUIRED'], ['C07_LIMIT_EXCEEDED', 'LIMIT_EXCEEDED'],
  ['C07_INVALID_TRANSITION', 'INVALID_TRANSITION'], ['C07_BINDING_MISMATCH', 'INVALID_TRANSITION'],
  ['C07_ACK_REQUIRED', 'INVALID_TRANSITION'], ['C07_ACK_REPLAY', 'INVALID_TRANSITION'],
  ['C07_POLICY_UNIMPLEMENTED', 'INVALID_TRANSITION']
]);
const UNCERTAIN_STORE_CODES = new Set(['C07C_STORE_UNAVAILABLE', 'C07C_STORE_CORRUPT',
  'C07C_UNSAFE_PATH', 'C07C_UNSETTLED', 'C07C_CLOSED']);
const MAX_CAS_ATTEMPTS = 3;
const LEASE_HELPERS = Object.freeze({ activeOperations, reserve, readAfterEffect,
  findOperation, sameRequest, sameSnapshot, callStore });

function isUuid(value) { return typeof value === 'string' && value.length === 36 && UUID.test(value); }

function parseArray(value, maximum) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw lifecycleError('STORE_CORRUPT');
  }
  const length = Object.getOwnPropertyDescriptor(value, 'length').value;
  if (length > maximum) throw lifecycleError('LIMIT_EXCEEDED');
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) throw lifecycleError('STORE_CORRUPT');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const copy = [];
  for (let index = 0; index < length; index++) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value')) {
      throw lifecycleError('STORE_CORRUPT');
    }
    copy.push(descriptor.value);
  }
  return copy;
}

function parseStoreView(value, modelId) {
  try {
    const view = readRecord(value, ['head', 'operations']);
    const head = parseHead(view.head, modelId);
    const operations = parseArray(view.operations, LIMITS.operations).map(item => parseOperation(item, modelId));
    const ids = new Set();
    for (const operation of operations) {
      if (ids.has(operation.opId)) throw lifecycleError('STORE_CORRUPT');
      ids.add(operation.opId);
    }
    return Object.freeze({ head, operations: Object.freeze(operations) });
  } catch (error) {
    const failure = getLifecycleFailure(error);
    if (failure && failure.code === 'C07C_LIMIT_EXCEEDED') throw lifecycleError('LIMIT_EXCEEDED');
    throw lifecycleError('STORE_CORRUPT');
  }
}

function parseMutationResult(value, modelId) {
  try {
    const result = readRecord(value, ['head', 'operation', 'changed']);
    if (typeof result.changed !== 'boolean') throw lifecycleError('STORE_CORRUPT');
    return Object.freeze({ head: parseHead(result.head, modelId),
      operation: parseOperation(result.operation, modelId), changed: result.changed });
  } catch {
    throw lifecycleError('STORE_CORRUPT');
  }
}

function ensureOpen(runtime) {
  if (runtime.closed) throw lifecycleError('CLOSED');
  if (runtime.quarantined) throw lifecycleError('UNSETTLED');
}

function authorize(runtime, context, action, metadata) {
  let allowed;
  try { allowed = runtime.assertAuthority(context, action, metadata); }
  catch { throw lifecycleError('AUTHORITY_REQUIRED'); }
  if (allowed !== true) throw lifecycleError('AUTHORITY_REQUIRED');
}

function callStore(runtime, name, args) {
  try { return Reflect.apply(runtime.storeMethods[name], runtime.store, args); }
  catch (error) {
    const failure = getLifecycleFailure(error);
    const code = failure ? failure.code : 'C07C_STORE_UNAVAILABLE';
    if (!failure || UNCERTAIN_STORE_CODES.has(code)) runtime.quarantined = true;
    throw lifecycleError(code);
  }
}

function readView(runtime) {
  ensureOpen(runtime);
  try { return parseStoreView(callStore(runtime, 'read', []), runtime.modelId); }
  catch (error) {
    const failure = getLifecycleFailure(error);
    if (!failure || failure.code === 'C07C_STORE_CORRUPT' || failure.code === 'C07C_LIMIT_EXCEEDED') {
      runtime.quarantined = true;
    }
    throw error;
  }
}

function readAfterEffect(runtime) {
  try { return readView(runtime); }
  catch { runtime.quarantined = true; throw lifecycleError('UNSETTLED'); }
}

function callModel(runtime, name, args) {
  try { return Reflect.apply(runtime.modelMethods[name], runtime.model, args); }
  catch { throw lifecycleError('INVALID_TRANSITION'); }
}

function acceptModelResult(result) {
  if (result && result.ok === true) return result.state;
  throw lifecycleError(MODEL_FAILURES.get(result && result.code) || 'INVALID_TRANSITION');
}

function restore(runtime, view) {
  const result = callModel(runtime, 'restoreSnapshot', [view.head.snapshot, {
    expectedModelId: runtime.modelId, expectedRevision: view.head.modelRevision
  }]);
  return acceptModelResult(result);
}

function project(runtime, state, storeRevision) {
  const result = callModel(runtime, 'projectPublic', [state]);
  if (!result || result.ok !== true) {
    throw lifecycleError(MODEL_FAILURES.get(result && result.code) || 'INVALID_TRANSITION');
  }
  return parseHead({ schemaVersion: 1, modelId: runtime.modelId, storeRevision,
    modelRevision: result.snapshot.revision, snapshot: result.snapshot }, runtime.modelId).snapshot;
}

function transition(runtime, state, command, context) {
  return acceptModelResult(callModel(runtime, 'transition', [state, command, context]));
}

function sameBinding(left, right) {
  for (const field of BINDING_FIELDS) if (left[field] !== right[field]) return false;
  return true;
}

function sameRequest(left, right) {
  if (left.opId !== right.opId || left.expectedRevision !== right.expectedRevision || left.type !== right.type) {
    return false;
  }
  if (left.type === 'ACK_EXPORT') return sameBinding(left.binding, right.binding);
  if (left.keyId !== right.keyId) return false;
  if (left.type === 'EXPORT_RECOVERY') return left.exportId === right.exportId;
  return true;
}

function sameSnapshot(left, right) { return JSON.stringify(left) === JSON.stringify(right); }

function sameOutcome(left, right) {
  return left.published === right.published && left.durable === right.durable &&
    left.quiescent === right.quiescent && left.cleanupComplete === right.cleanupComplete;
}

function findOperation(operations, opId) {
  for (const operation of operations) if (operation.opId === opId) return operation;
  return null;
}

function isUnresolved(operation) {
  return operation.phase === 'INTENT' || operation.phase === 'EXPORT_BOUND' || operation.phase === 'HOLD';
}

function activeOperations(view) {
  const active = [];
  for (const operation of view.operations) if (isUnresolved(operation)) active.push(operation);
  return active;
}

function isCleanRefusal(outcome) {
  return outcome.published === false && outcome.durable === false &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function isSafeSuccess(outcome) {
  return outcome.published === true && outcome.durable === true &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function statusValue(view, query) {
  let recoveryRequired = false;
  for (const operation of view.operations) if (isUnresolved(operation)) recoveryRequired = true;
  const result = { head: view.head, operations: view.operations, recoveryRequired };
  if (Object.hasOwn(query, 'opId')) result.operation = findOperation(view.operations, query.opId);
  return Object.freeze(result);
}

function findReplay(view, request, lease) {
  const operation = findOperation(view.operations, request.opId);
  if (!operation) return { found: false };
  if (!sameRequest(operation.request, request)) throw lifecycleError('CONFLICT');
  if (operation.phase === 'DONE') return { found: true, value: lease ? undefined : operation.terminalResult };
  if (operation.phase === 'CLEAN_FAILURE') throw lifecycleError('PROVIDER_REFUSED');
  throw lifecycleError('RECOVERY_REQUIRED');
}

function resolveStoredReplay(operation, lease) {
  if (operation.phase === 'DONE') return lease ? undefined : operation.terminalResult;
  if (operation.phase === 'CLEAN_FAILURE') throw lifecycleError('PROVIDER_REFUSED');
  throw lifecycleError('RECOVERY_REQUIRED');
}

function ensureCapacity(view) {
  if (view.operations.length >= LIMITS.operations) throw lifecycleError('LIMIT_EXCEEDED');
}

function hasKeyId(snapshot, keyId) {
  for (const key of snapshot.keys) if (key.keyId === keyId) return true;
  return false;
}

function hasExportId(snapshot, exportId) {
  for (const item of snapshot.exports) if (item.exportId === exportId) return true;
  return false;
}

function keyReservation(view, request) {
  for (const operation of view.operations) {
    if (operation.request.type === 'CREATE_CANDIDATE' && operation.request.keyId === request.keyId) return true;
  }
  return false;
}

function exportReservation(view, request) {
  for (const operation of view.operations) {
    if (operation.request.type === 'EXPORT_RECOVERY' && operation.request.exportId === request.exportId) return true;
  }
  return false;
}

function preflightExecute(runtime, view, request, state) {
  if (request.type === 'CREATE_CANDIDATE') {
    if (hasKeyId(view.head.snapshot, request.keyId) || keyReservation(view, request)) {
      throw lifecycleError('CONFLICT');
    }
  }
  if (request.type === 'EXPORT_RECOVERY' &&
      (hasExportId(view.head.snapshot, request.exportId) || exportReservation(view, request))) {
    throw lifecycleError('CONFLICT');
  }
  const unresolved = activeOperations(view);
  if (unresolved.length > 0) {
    const onlyDecryptLeases = unresolved.every(operation =>
      operation.phase === 'INTENT' && operation.request.type === 'LEASE_DECRYPT');
    if (!onlyDecryptLeases) throw lifecycleError('RECOVERY_REQUIRED');
    const leasedKeys = new Set(unresolved.map(operation => operation.request.keyId));
    const affectedKey = request.type === 'ACK_EXPORT' ? request.binding.keyId : request.keyId;
    if ((request.type === 'CANCEL_CANDIDATE' || request.type === 'REPORT_LOST') &&
        leasedKeys.has(affectedKey)) throw lifecycleError('RECOVERY_REQUIRED');
    if (request.type === 'ACTIVATE_CANDIDATE') {
      const active = state.keys.find(key => key.role === 'active');
      if (active && leasedKeys.has(active.keyId)) throw lifecycleError('RECOVERY_REQUIRED');
    }
  }
  if (request.expectedRevision !== view.head.modelRevision) throw lifecycleError('REVISION_MISMATCH');
  if (request.type === 'CREATE_CANDIDATE') {
    if (view.head.snapshot.keys.length >= 128 || view.head.modelRevision === Number.MAX_SAFE_INTEGER) {
      throw lifecycleError('LIMIT_EXCEEDED');
    }
    for (const key of view.head.snapshot.keys) {
      if (key.role === 'pending') throw lifecycleError('INVALID_TRANSITION');
    }
  }
  if (request.type === 'EXPORT_RECOVERY') {
    const key = view.head.snapshot.keys.find(item => item.keyId === request.keyId);
    if (!key || key.role !== 'pending') throw lifecycleError('INVALID_TRANSITION');
    if (view.head.snapshot.exports.length >= 512 || view.head.modelRevision === Number.MAX_SAFE_INTEGER) {
      throw lifecycleError('LIMIT_EXCEEDED');
    }
  }
  if (state.revision !== view.head.modelRevision) throw lifecycleError('STORE_CORRUPT');
  ensureCapacity(view);
}

function claimIntent(runtime, view, request, lease) {
  let result;
  try {
    result = parseMutationResult(callStore(runtime, 'claim', [{
      expectedStoreRevision: view.head.storeRevision, request
    }]), runtime.modelId);
  } catch (error) {
    runtime.quarantined = true;
    throw error;
  }
  if (!sameRequest(result.operation.request, request)) {
    runtime.quarantined = true;
    throw lifecycleError('STORE_CORRUPT');
  }
  if (!result.changed) return { changed: false, value: resolveStoredReplay(result.operation, lease) };
  if (result.operation.phase !== 'INTENT' || result.operation.binding !== null ||
      result.operation.outcome !== null || result.operation.terminalResult !== null ||
      result.head.modelRevision !== view.head.modelRevision || !sameSnapshot(result.head.snapshot, view.head.snapshot) ||
      result.head.storeRevision !== view.head.storeRevision + 1) {
    runtime.quarantined = true;
    throw lifecycleError('STORE_CORRUPT');
  }
  return { changed: true, result };
}

function reserve(runtime, view, request, lease) {
  const claim = claimIntent(runtime, view, request, lease);
  if (!claim.changed) return { replayed: true, value: claim.value };
  return { replayed: false, view: Object.freeze({ head: claim.result.head,
    operations: Object.freeze([...view.operations, claim.result.operation]) }) };
}

function operationInPhase(view, request, phase) {
  const operation = findOperation(view.operations, request.opId);
  if (!operation) throw lifecycleError('RECOVERY_REQUIRED');
  if (!sameRequest(operation.request, request)) throw lifecycleError('CONFLICT');
  if (operation.phase === 'DONE') return { done: operation.terminalResult };
  if (operation.phase !== phase) throw lifecycleError('RECOVERY_REQUIRED');
  return { operation };
}

function freshWriteView(runtime, request, phase, expectedModelRevision, baseSnapshot, effectful) {
  const view = effectful ? readAfterEffect(runtime) : readView(runtime);
  if (phase === null) {
    const existing = findOperation(view.operations, request.opId);
    if (existing) {
      if (!sameRequest(existing.request, request)) throw lifecycleError('CONFLICT');
      if (existing.phase === 'DONE') return { view, done: existing.terminalResult };
      throw lifecycleError('RECOVERY_REQUIRED');
    }
  } else {
    const found = operationInPhase(view, request, phase);
    if (found.done) return { view, done: found.done };
  }
  if (view.head.modelRevision !== expectedModelRevision) {
    if (effectful) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    throw lifecycleError('REVISION_MISMATCH');
  }
  if (!sameSnapshot(view.head.snapshot, baseSnapshot)) {
    runtime.quarantined = true;
    throw lifecycleError(effectful ? 'STORE_CORRUPT' : 'REVISION_MISMATCH');
  }
  return { view, done: null };
}

function finishWithCas(runtime, request, snapshot, phase, expectedModelRevision, baseSnapshot, effectful) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const current = freshWriteView(runtime, request, phase, expectedModelRevision, baseSnapshot, effectful);
    if (current.done) return current.done;
    let raw;
    try {
      raw = callStore(runtime, 'finish', [{ expectedStoreRevision: current.view.head.storeRevision,
        request, snapshot }]);
    } catch (error) {
      const failure = getLifecycleFailure(error);
      if (failure && failure.code === 'C07C_REVISION_MISMATCH') continue;
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let result;
    try { result = parseMutationResult(raw, runtime.modelId); }
    catch { runtime.quarantined = true; throw lifecycleError('STORE_CORRUPT'); }
    if (!sameRequest(result.operation.request, request) || result.operation.phase !== 'DONE' ||
        !result.operation.terminalResult || result.operation.terminalResult.code !== 'C07C_DONE') {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    if (result.changed && (result.head.modelRevision !== snapshot.revision ||
        !sameSnapshot(result.head.snapshot, snapshot) ||
        result.head.storeRevision !== current.view.head.storeRevision + 1)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    return result.operation.terminalResult;
  }
  throw lifecycleError(effectful ? 'RECOVERY_REQUIRED' : 'CONFLICT');
}

function persistFailure(runtime, request, outcome, phase, expectedModelRevision, baseSnapshot) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const view = readAfterEffect(runtime);
    const existing = findOperation(view.operations, request.opId);
    if (!existing || !sameRequest(existing.request, request)) {
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    if (existing.phase === 'CLEAN_FAILURE' || existing.phase === 'HOLD') return existing.phase;
    if (existing.phase !== phase || view.head.modelRevision !== expectedModelRevision ||
        !sameSnapshot(view.head.snapshot, baseSnapshot)) {
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let raw;
    try {
      raw = callStore(runtime, 'hold', [{ expectedStoreRevision: view.head.storeRevision, request, outcome }]);
    } catch (error) {
      const failure = getLifecycleFailure(error);
      if (failure && failure.code === 'C07C_REVISION_MISMATCH') continue;
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let result;
    try { result = parseMutationResult(raw, runtime.modelId); }
    catch { runtime.quarantined = true; throw lifecycleError('STORE_CORRUPT'); }
    const expectedPhase = isCleanRefusal(outcome) ? 'CLEAN_FAILURE' : 'HOLD';
    if (!sameRequest(result.operation.request, request) || result.operation.phase !== expectedPhase ||
        !result.operation.outcome || !sameOutcome(result.operation.outcome, outcome) ||
        result.head.modelRevision !== expectedModelRevision || !sameSnapshot(result.head.snapshot, baseSnapshot) ||
        (result.changed && result.head.storeRevision !== view.head.storeRevision + 1)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    return result.operation.phase;
  }
  throw lifecycleError('RECOVERY_REQUIRED');
}

function throwForFailurePhase(phase) {
  if (phase === 'CLEAN_FAILURE') throw lifecycleError('PROVIDER_REFUSED');
  throw lifecycleError('RECOVERY_REQUIRED');
}

function materialFailureOutcome(runtime, error) {
  let returned;
  try { returned = runtime.getMaterialFailure(error); }
  catch { return UNKNOWN_OUTCOME; }
  let outcome;
  try { outcome = parseOutcome(returned); }
  catch { return UNKNOWN_OUTCOME; }
  if (isSafeSuccess(outcome)) return UNKNOWN_OUTCOME;
  return outcome;
}

function persistAndRefuse(runtime, request, outcome, phase, modelRevision, snapshot) {
  throwForFailurePhase(persistFailure(runtime, request, outcome, phase, modelRevision, snapshot));
}

function validateIdentity(value, modelId, keyId) {
  const identity = readRecord(value, IDENTITY_FIELDS);
  if (!isUuid(identity.modelId) || identity.modelId !== modelId || identity.purpose !== PURPOSE ||
      !isUuid(identity.keyId) || identity.keyId !== keyId || typeof identity.fingerprint !== 'string' ||
      identity.fingerprint.length !== 64 || !/^[0-9a-f]{64}$/.test(identity.fingerprint)) {
    throw lifecycleError('INVALID_INPUT');
  }
  return Object.freeze({ modelId: identity.modelId, purpose: identity.purpose,
    keyId: identity.keyId, fingerprint: identity.fingerprint });
}

function validateBinding(value, request, expected) {
  const ack = parseRequest({ opId: request.opId, expectedRevision: request.expectedRevision,
    type: 'ACK_EXPORT', binding: value });
  const binding = ack.binding;
  if (binding.modelId !== expected.modelId || binding.keyId !== expected.keyId ||
      binding.fingerprint !== expected.fingerprint || binding.keyGeneration !== expected.keyGeneration ||
      binding.exportId !== expected.exportId || binding.exportGeneration !== expected.exportGeneration ||
      binding.descriptorVersion !== expected.descriptorVersion) {
    throw lifecycleError('INVALID_INPUT');
  }
  return binding;
}

async function createCandidate(runtime, request, context, initialView) {
  const reservation = reserve(runtime, initialView, request, false);
  if (reservation.replayed) return reservation.value;
  const baseView = reservation.view;
  const baseSnapshot = baseView.head.snapshot;
  const baseRevision = baseView.head.modelRevision;
  let identityValue;
  try { identityValue = await runtime.materialMethods.createGeneratedKey({ keyId: request.keyId }, context); }
  catch (error) {
    return persistAndRefuse(runtime, request, materialFailureOutcome(runtime, error),
      'INTENT', baseRevision, baseSnapshot);
  }
  let identity;
  try { identity = validateIdentity(identityValue, runtime.modelId, request.keyId); }
  catch { return persistAndRefuse(runtime, request, UNKNOWN_OUTCOME, 'INTENT', baseRevision, baseSnapshot); }
  let nextSnapshot;
  try {
    const currentView = readAfterEffect(runtime);
    if (currentView.head.modelRevision !== baseRevision || !sameSnapshot(currentView.head.snapshot, baseSnapshot)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    const currentState = restore(runtime, currentView);
    const nextState = transition(runtime, currentState, { type: 'REGISTER_CANDIDATE',
      expectedRevision: currentState.revision, keyId: identity.keyId, fingerprint: identity.fingerprint }, context);
    nextSnapshot = project(runtime, nextState, currentView.head.storeRevision);
  } catch { return persistAndRefuse(runtime, request, UNKNOWN_OUTCOME, 'INTENT', baseRevision, baseSnapshot); }
  return finishWithCas(runtime, request, nextSnapshot, 'INTENT', baseRevision, baseSnapshot, true);
}

function expectedExportBinding(runtime, view, request) {
  const key = view.head.snapshot.keys.find(item => item.keyId === request.keyId);
  return { key, description: Object.freeze({ modelId: runtime.modelId, purpose: PURPOSE,
    keyId: request.keyId, fingerprint: key.fingerprint, keyGeneration: key.generation,
    exportId: request.exportId, exportGeneration: view.head.snapshot.exports.length + 1,
    descriptorVersion: 1 }) };
}

function beginExportSnapshot(runtime, view, request, binding, context) {
  const state = restore(runtime, view);
  const nextState = transition(runtime, state, { type: 'BEGIN_EXPORT', expectedRevision: state.revision,
    keyId: request.keyId, exportId: request.exportId,
    descriptorVersion: binding.descriptorVersion, descriptorSha256: binding.descriptorSha256 }, context);
  return project(runtime, nextState, view.head.storeRevision);
}

function bindExport(runtime, request, binding, initialView, context) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const view = readAfterEffect(runtime);
    const current = operationInPhase(view, request, 'INTENT');
    if (current.done) throw lifecycleError('RECOVERY_REQUIRED');
    if (view.head.modelRevision !== initialView.head.modelRevision ||
        !sameSnapshot(view.head.snapshot, initialView.head.snapshot)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    let snapshot;
    try { snapshot = beginExportSnapshot(runtime, view, request, binding, context); }
    catch { return persistAndRefuse(runtime, request, UNKNOWN_OUTCOME, 'INTENT',
      initialView.head.modelRevision, initialView.head.snapshot); }
    let raw;
    try {
      raw = callStore(runtime, 'bindExport', [{ expectedStoreRevision: view.head.storeRevision,
        request, snapshot, binding }]);
    } catch (error) {
      const failure = getLifecycleFailure(error);
      if (failure && failure.code === 'C07C_REVISION_MISMATCH') continue;
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let result;
    try { result = parseMutationResult(raw, runtime.modelId); }
    catch { runtime.quarantined = true; throw lifecycleError('STORE_CORRUPT'); }
    if (!result.changed) throw lifecycleError('RECOVERY_REQUIRED');
    if (!sameRequest(result.operation.request, request) || result.operation.phase !== 'EXPORT_BOUND' ||
        !result.operation.binding || !sameBinding(result.operation.binding, binding) ||
        result.head.modelRevision !== snapshot.revision || !sameSnapshot(result.head.snapshot, snapshot) ||
        result.head.storeRevision !== view.head.storeRevision + 1) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    return Object.freeze({ view: Object.freeze({ head: result.head,
      operations: Object.freeze([...view.operations.filter(item => item.opId !== request.opId), result.operation]) }),
    snapshot });
  }
  throw lifecycleError('RECOVERY_REQUIRED');
}

function publishResult(value, request, binding) {
  const result = readRecord(value, ['binding', 'published', 'durable']);
  const returnedBinding = validateBinding(result.binding, request, binding);
  if (result.published !== true || result.durable !== true || !sameBinding(returnedBinding, binding)) {
    throw lifecycleError('INVALID_INPUT');
  }
}

async function exportCandidate(runtime, request, context, initialView) {
  const { key, description } = expectedExportBinding(runtime, initialView, request);
  const reservation = reserve(runtime, initialView, request, false);
  if (reservation.replayed) return reservation.value;
  const baseView = reservation.view;
  const baseSnapshot = baseView.head.snapshot;
  const modelRevision = baseView.head.modelRevision;
  let described;
  try { described = await runtime.materialMethods.describeRecovery(description, context); }
  catch (error) {
    return persistAndRefuse(runtime, request, materialFailureOutcome(runtime, error),
      'INTENT', modelRevision, baseSnapshot);
  }
  let binding;
  try {
    binding = validateBinding(described, request, { modelId: runtime.modelId, keyId: request.keyId,
      fingerprint: key.fingerprint, keyGeneration: key.generation, exportId: request.exportId,
      exportGeneration: description.exportGeneration, descriptorVersion: 1 });
  } catch { return persistAndRefuse(runtime, request, UNKNOWN_OUTCOME, 'INTENT', modelRevision, baseSnapshot); }
  const bound = bindExport(runtime, request, binding, baseView, context);
  let publication;
  try { publication = await runtime.materialMethods.publishRecovery(binding, context); }
  catch (error) {
    return persistAndRefuse(runtime, request, materialFailureOutcome(runtime, error),
      'EXPORT_BOUND', bound.snapshot.revision, bound.snapshot);
  }
  try { publishResult(publication, request, binding); }
  catch { return persistAndRefuse(runtime, request, UNKNOWN_OUTCOME, 'EXPORT_BOUND',
    bound.snapshot.revision, bound.snapshot); }
  let nextSnapshot;
  try {
    const view = readAfterEffect(runtime);
    const current = operationInPhase(view, request, 'EXPORT_BOUND');
    if (current.done || !current.operation.binding || !sameBinding(current.operation.binding, binding) ||
        view.head.modelRevision !== bound.snapshot.revision || !sameSnapshot(view.head.snapshot, bound.snapshot)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    const state = restore(runtime, view);
    const nextState = transition(runtime, state, { type: 'EXPORT_PUBLISHED',
      expectedRevision: state.revision, binding }, context);
    nextSnapshot = project(runtime, nextState, view.head.storeRevision);
  } catch {
    return persistAndRefuse(runtime, request, UNKNOWN_OUTCOME, 'EXPORT_BOUND',
      bound.snapshot.revision, bound.snapshot);
  }
  return finishWithCas(runtime, request, nextSnapshot, 'EXPORT_BOUND',
    bound.snapshot.revision, bound.snapshot, true);
}

function pureCommand(request) {
  if (request.type === 'ACK_EXPORT') return { type: request.type,
    expectedRevision: request.expectedRevision, binding: request.binding };
  return { type: request.type, expectedRevision: request.expectedRevision, keyId: request.keyId };
}

function executePure(runtime, request, context, view, state) {
  const nextState = transition(runtime, state, pureCommand(request), context);
  const snapshot = project(runtime, nextState, view.head.storeRevision);
  return finishWithCas(runtime, request, snapshot, null, view.head.modelRevision, view.head.snapshot, false);
}

function initializeCoordinator(runtime, context) {
  ensureOpen(runtime);
  authorize(runtime, context, 'C07C_INITIALIZE', Object.freeze({ modelId: runtime.modelId }));
  if (runtime.initialized) return statusValue(readView(runtime), Object.freeze({}));
  const state = acceptModelResult(callModel(runtime, 'initialState', [{ modelId: runtime.modelId }]));
  const snapshot = project(runtime, state, 0);
  let view;
  try { view = parseStoreView(callStore(runtime, 'initialize', [{ snapshot }]), runtime.modelId); }
  catch (error) { runtime.quarantined = true; throw error; }
  if (view.head.modelRevision !== 0 || view.head.snapshot.keys.length !== 0 ||
      view.head.snapshot.exports.length !== 0 || view.operations.length !== 0) {
    runtime.quarantined = true;
    throw lifecycleError('STORE_CORRUPT');
  }
  runtime.initialized = true;
  return statusValue(view, Object.freeze({}));
}

function statusCoordinator(runtime, queryValue, context) {
  ensureOpen(runtime);
  const query = parseStatusQuery(queryValue);
  authorize(runtime, context, 'C07C_STATUS', query);
  return statusValue(readView(runtime), query);
}

async function executeCoordinator(runtime, requestValue, context) {
  ensureOpen(runtime);
  runtime.activeCalls++;
  try {
    const request = parseRequest(requestValue);
    if (request.type === 'LEASE_ENCRYPT' || request.type === 'LEASE_DECRYPT') {
      throw lifecycleError('INVALID_INPUT');
    }
    authorize(runtime, context, request.type, request);
    const view = readView(runtime);
    const replay = findReplay(view, request, false);
    if (replay.found) return replay.value;
    const state = restore(runtime, view);
    preflightExecute(runtime, view, request, state);
    if (request.type === 'CREATE_CANDIDATE') return await createCandidate(runtime, request, context, view);
    if (request.type === 'EXPORT_RECOVERY') return await exportCandidate(runtime, request, context, view);
    return executePure(runtime, request, context, view, state);
  } finally { runtime.activeCalls--; }
}

function validUseCallback(use) { return typeof use === 'function' && !types.isProxy(use); }

async function withMaterialCoordinator(runtime, requestValue, context, use) {
  ensureOpen(runtime);
  runtime.activeCalls++;
  try {
    const request = parseLease(requestValue);
    if (!validUseCallback(use)) throw lifecycleError('INVALID_INPUT');
    const action = request.type === 'LEASE_ENCRYPT' ? 'C07C_LEASE_ENCRYPT' : 'C07C_LEASE_DECRYPT';
    authorize(runtime, context, action, request);
    const view = readView(runtime);
    const replay = findReplay(view, request, true);
    if (replay.found) return undefined;
    preflightLease(view, request, activeOperations);
    const state = restore(runtime, view);
    if (state.revision !== view.head.modelRevision) throw lifecycleError('STORE_CORRUPT');
    const key = findLeaseKey(view.head.snapshot, request);
    await withLease(runtime, request, context, use, view, key, LEASE_HELPERS);
    return undefined;
  } finally { runtime.activeCalls--; }
}

function closeCoordinator(runtime) {
  if (runtime.closed) {
    if (runtime.closeFailed) throw lifecycleError('UNSETTLED');
    return undefined;
  }
  if (runtime.activeCalls > 0) throw lifecycleError('UNSETTLED');
  runtime.closed = true;
  try {
    const result = callStore(runtime, 'close', []);
    if (result !== undefined) throw lifecycleError('UNSETTLED');
    return undefined;
  } catch {
    runtime.closeFailed = true;
    runtime.quarantined = true;
    throw lifecycleError('UNSETTLED');
  }
}

module.exports = Object.freeze({ initializeCoordinator, statusCoordinator, executeCoordinator,
  withMaterialCoordinator, closeCoordinator });
