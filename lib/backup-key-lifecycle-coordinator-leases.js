'use strict';

const {
  LIMITS, readRecord, parseOutcome, parseHead, parseOperation, lifecycleError, getLifecycleFailure
} = require('./backup-key-lifecycle-contract');

const PURPOSE = 'portable-backup';
const MAX_CAS_ATTEMPTS = 3;
const UNKNOWN_OUTCOME = Object.freeze({ published: null, durable: false, quiescent: false, cleanupComplete: false });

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

function leaseKeyConflict(operation, request) {
  return operation.request.keyId === request.keyId;
}

function candidateOperation(operation) {
  return operation.request.type === 'CREATE_CANDIDATE' || operation.request.type === 'EXPORT_RECOVERY';
}

function preflightLease(view, request, activeOperations) {
  const unresolved = activeOperations(view);
  const reservedKeys = new Set();
  for (const operation of unresolved) {
    if (leaseKeyConflict(operation, request)) throw lifecycleError('RECOVERY_REQUIRED');
    if (operation.request.type === 'LEASE_DECRYPT') {
      if (reservedKeys.has(operation.request.keyId)) throw lifecycleError('RECOVERY_REQUIRED');
      reservedKeys.add(operation.request.keyId);
    }
  }
  if (request.type === 'LEASE_ENCRYPT' && unresolved.length > 0) {
    throw lifecycleError('RECOVERY_REQUIRED');
  }
  if (request.type === 'LEASE_DECRYPT') {
    let candidates = 0;
    for (const operation of unresolved) {
      const disjointLease = operation.request.type === 'LEASE_DECRYPT' &&
        (operation.phase === 'INTENT' || operation.phase === 'HOLD');
      const disjointCandidate = candidateOperation(operation) &&
        (operation.phase === 'INTENT' || operation.phase === 'EXPORT_BOUND' || operation.phase === 'HOLD');
      if (disjointLease) continue;
      if (disjointCandidate) { candidates++; continue; }
      throw lifecycleError('RECOVERY_REQUIRED');
    }
    if (candidates > 1) throw lifecycleError('RECOVERY_REQUIRED');
  }
  if (request.expectedRevision !== view.head.modelRevision) throw lifecycleError('REVISION_MISMATCH');
  if (view.operations.length >= LIMITS.operations) throw lifecycleError('LIMIT_EXCEEDED');
}

function findLeaseKey(snapshot, request) {
  const key = snapshot.keys.find(item => item.keyId === request.keyId);
  if (!key) throw lifecycleError('INVALID_TRANSITION');
  if (request.type === 'LEASE_ENCRYPT' && key.role !== 'active') throw lifecycleError('INVALID_TRANSITION');
  if (request.type === 'LEASE_DECRYPT' && key.role !== 'active' && key.role !== 'decrypt-only') {
    throw lifecycleError('INVALID_TRANSITION');
  }
  return key;
}

function leaseIdentity(runtime, key) {
  return Object.freeze({ modelId: runtime.modelId, purpose: PURPOSE,
    keyId: key.keyId, fingerprint: key.fingerprint });
}

function sameIdentity(left, right) {
  return left.modelId === right.modelId && left.purpose === right.purpose &&
    left.keyId === right.keyId && left.fingerprint === right.fingerprint;
}

function cleanRefusal(outcome) {
  return outcome.published === false && outcome.durable === false &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function safeSuccess(outcome) {
  return outcome.published === true && outcome.durable === true &&
    outcome.quiescent === true && outcome.cleanupComplete === true;
}

function refusal(outcome, phase) {
  if (phase === 'CLEAN_FAILURE') throw lifecycleError('PROVIDER_REFUSED');
  throw lifecycleError('RECOVERY_REQUIRED');
}

function materialFailure(runtime, error, forcedUnknown) {
  if (forcedUnknown) return UNKNOWN_OUTCOME;
  let value;
  try { value = runtime.getMaterialFailure(error); }
  catch { return UNKNOWN_OUTCOME; }
  let outcome;
  try { outcome = parseOutcome(value); }
  catch { return UNKNOWN_OUTCOME; }
  return safeSuccess(outcome) ? UNKNOWN_OUTCOME : outcome;
}

function persistLeaseFailure(runtime, request, outcome, helpers) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const view = helpers.readAfterEffect(runtime);
    const existing = helpers.findOperation(view.operations, request.opId);
    if (!existing || !helpers.sameRequest(existing.request, request)) {
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    if (existing.phase === 'CLEAN_FAILURE' || existing.phase === 'HOLD') return refusal(outcome, existing.phase);
    if (existing.phase !== 'INTENT') {
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let raw;
    try {
      raw = helpers.callStore(runtime, 'hold', [{ expectedStoreRevision: view.head.storeRevision,
        request, outcome }]);
    } catch (error) {
      const failure = getLifecycleFailure(error);
      if (failure && failure.code === 'C07C_REVISION_MISMATCH') continue;
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let result;
    try { result = parseMutationResult(raw, runtime.modelId); }
    catch { runtime.quarantined = true; throw lifecycleError('STORE_CORRUPT'); }
    const phase = cleanRefusal(outcome) ? 'CLEAN_FAILURE' : 'HOLD';
    if (!helpers.sameRequest(result.operation.request, request) || result.operation.phase !== phase ||
        !result.operation.outcome || !helpers.sameSnapshot(result.operation.outcome, outcome) ||
        result.head.modelRevision !== view.head.modelRevision ||
        !helpers.sameSnapshot(result.head.snapshot, view.head.snapshot) ||
        (result.changed && result.head.storeRevision !== view.head.storeRevision + 1)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    return refusal(outcome, result.operation.phase);
  }
  throw lifecycleError('RECOVERY_REQUIRED');
}

function finishLease(runtime, request, identity, helpers) {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const view = helpers.readAfterEffect(runtime);
    const operation = helpers.findOperation(view.operations, request.opId);
    if (!operation || !helpers.sameRequest(operation.request, request)) {
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    if (operation.phase === 'DONE') return operation.terminalResult;
    if (operation.phase !== 'INTENT') throw lifecycleError('RECOVERY_REQUIRED');
    let key;
    try { key = findLeaseKey(view.head.snapshot, request); }
    catch { return persistLeaseFailure(runtime, request, UNKNOWN_OUTCOME, helpers); }
    if (!sameIdentity(leaseIdentity(runtime, key), identity)) {
      return persistLeaseFailure(runtime, request, UNKNOWN_OUTCOME, helpers);
    }
    let raw;
    try {
      raw = helpers.callStore(runtime, 'finish', [{ expectedStoreRevision: view.head.storeRevision,
        request, snapshot: view.head.snapshot }]);
    } catch (error) {
      const failure = getLifecycleFailure(error);
      if (failure && failure.code === 'C07C_REVISION_MISMATCH') continue;
      runtime.quarantined = true;
      throw lifecycleError('UNSETTLED');
    }
    let result;
    try { result = parseMutationResult(raw, runtime.modelId); }
    catch { runtime.quarantined = true; throw lifecycleError('STORE_CORRUPT'); }
    if (!helpers.sameRequest(result.operation.request, request) || result.operation.phase !== 'DONE' ||
        !result.operation.terminalResult || result.operation.terminalResult.code !== 'C07C_DONE') {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    if (result.changed && (result.head.modelRevision !== view.head.modelRevision ||
        !helpers.sameSnapshot(result.head.snapshot, view.head.snapshot) ||
        result.head.storeRevision !== view.head.storeRevision + 1)) {
      runtime.quarantined = true;
      throw lifecycleError('STORE_CORRUPT');
    }
    return result.operation.terminalResult;
  }
  throw lifecycleError('RECOVERY_REQUIRED');
}

function useOnceFactory(use, state) {
  return async function useOnce(materialValue) {
    state.uses++;
    if (state.uses !== 1) {
      state.duplicate = true;
      throw lifecycleError('UNSETTLED');
    }
    try { await use(materialValue); }
    catch (error) { state.consumerFailed = true; throw error; }
  };
}

function withLease(runtime, request, context, use, view, key, helpers) {
  const reservation = helpers.reserve(runtime, view, request, true);
  if (reservation.replayed) return undefined;
  const identity = leaseIdentity(runtime, key);
  const state = { uses: 0, duplicate: false, consumerFailed: false };
  const useOnce = useOnceFactory(use, state);
  let result;
  try { result = runtime.materialMethods.withKeyMaterial(identity, context, useOnce); }
  catch (error) {
    return persistLeaseFailure(runtime, request, materialFailure(runtime, error, state.duplicate), helpers);
  }
  return Promise.resolve(result).then(() => {
    if (state.uses !== 1 || state.duplicate || state.consumerFailed) {
      return persistLeaseFailure(runtime, request, UNKNOWN_OUTCOME, helpers);
    }
    finishLease(runtime, request, identity, helpers);
    return undefined;
  }, error => persistLeaseFailure(runtime, request,
    materialFailure(runtime, error, state.duplicate), helpers));
}

module.exports = Object.freeze({ preflightLease, findLeaseKey, withLease });
