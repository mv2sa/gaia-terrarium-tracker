'use strict';

// Private preference-operation methods grafted onto the existing care protocol. The
// original operation registry, lifecycle map, cohort binding, FIFO and cadence are injected.

function createCarePreferenceOperationOps(deps) {
  const {
    operations, lifecycle, activeByCohort, getBinding, assertSourcePair,
    assertPendingBeforeBaseline, assertHistoryMatchesCurrent, assertCadencePin,
    withCareCadence, readMeta, pendingKey, custodyRefusal, refusal, canonicalJson,
    assertVerifiedHistoriesOperationAvailable
  } = deps || {};
  for (const [name, value] of Object.entries({
    operations, lifecycle, activeByCohort, getBinding, assertSourcePair,
    assertPendingBeforeBaseline, assertHistoryMatchesCurrent, assertCadencePin,
    withCareCadence, readMeta, pendingKey, custodyRefusal, refusal, canonicalJson,
    assertVerifiedHistoriesOperationAvailable
  })) if (value === undefined || value === null) throw new TypeError(`Preference operation ops requires ${name}`);

  function preferenceBinding(cohort) { return getBinding(cohort); }

  function assertPreferenceOperationIdAvailable(cohort, operationId) {
    const binding = getBinding(cohort);
    assertSourcePair(cohort, binding.source, binding.authority);
    assertPendingBeforeBaseline(cohort);
    const histories = assertHistoryMatchesCurrent(binding);
    return assertVerifiedHistoriesOperationAvailable({ histories, operationId, costs: binding.costs });
  }

  function assertPreferenceSourcePair(cohort, lockBoundary = null) {
    const binding = getBinding(cohort);
    return assertSourcePair(cohort, binding.source, binding.authority, lockBoundary);
  }

  function assertPreferenceOperationOwner(cap, binding = null) {
    const record = operations.lookup(cap);
    if (record.preference !== true || record.cohort !== cap.cohort || activeByCohort.get(record.cohort) !== cap ||
        (binding && record.binding !== binding)) throw refusal('PREFERENCE_OPERATION_INVALID', 'history owner');
    assertPreferenceOperationBoundary(cap, 'history');
    return record;
  }

  function assertPreferenceHistories(cohort, preferenceOwner = null) {
    const binding = getBinding(cohort);
    if (preferenceOwner !== null) {
      const owner = assertPreferenceOperationOwner(preferenceOwner, binding);
      if (owner.cohort !== cohort) throw refusal('PREFERENCE_OPERATION_INVALID', 'cohort history owner');
    }
    return assertHistoryMatchesCurrent(binding, preferenceOwner);
  }

  function withPreferenceReadCadence(cohort, operation, beforeAcquire = null, ticket = null) {
    if (typeof operation !== 'function') throw new TypeError('Preference read cadence operation is required');
    return withCareCadence(cohort, operation, beforeAcquire, ticket, 'writer');
  }

  function issuePreferenceOperation(cohort, request, requestDigest, expectedCurrent, toVersion) {
    const binding = getBinding(cohort);
    if ((!binding.lengthEnabled || !binding.lengthPreferenceEnabled) && !binding.weightPreferenceEnabled) {
      throw refusal('PREFERENCE_DISABLED');
    }
    if (activeByCohort.has(cohort)) throw refusal('PREFERENCE_OPERATION_ALREADY_ACTIVE');
    const pending = readMeta(binding.inst, pendingKey);
    if (pending) throw custodyRefusal('PENDING_UNCERTAIN_APPEND', pending.operationId || 'unknown');
    if (!expectedCurrent || !/^[1-9][0-9]*$/.test(toVersion || '') ||
        BigInt(toVersion) !== BigInt(expectedCurrent.preferenceVersion) + 1n) throw refusal('PREFERENCE_VERSION_RESERVATION');
    const workflow = binding.weightPreferenceEnabled ? 'weight_unit_preference' : 'length_preference';
    const cap = operations.issue({
      workflow, cohort, operationId: request.operationId,
      terrariumId: request.terrariumId, residentId: request.residentId,
      requestDigest, issuedAtMs: Date.now()
    }, { binding, cohort, preference: true, request, expectedCurrent, toVersion });
    lifecycle.set(cap, { preference: true, request, released: false });
    activeByCohort.set(cohort, cap);
    return cap;
  }

  function assertPreferenceOperationBoundary(cap, label) {
    const record = operations.lookup(cap);
    const state = lifecycle.get(cap);
    const expectedWorkflow = record?.binding?.weightPreferenceEnabled ? 'weight_unit_preference' : 'length_preference';
    if (record.preference !== true || cap.workflow !== expectedWorkflow || !state || state.released ||
        activeByCohort.get(record.cohort) !== cap || cap.cohort !== record.cohort ||
        record.binding !== getBinding(record.cohort)) throw refusal('PREFERENCE_OPERATION_INVALID', String(label));
    assertCadencePin(record.binding);
    assertSourcePair(cap.cohort, record.binding.source, record.binding.authority);
    const pending = readMeta(record.binding.inst, pendingKey);
    if (!pending || pending.workflow !== expectedWorkflow || pending.operationId !== cap.operationId ||
        pending.requestDigest !== cap.requestDigest || pending.operationId !== record.request.operationId ||
        canonicalJson(pending.request) !== canonicalJson(record.request) ||
        canonicalJson(pending.expectedCurrent) !== canonicalJson(record.expectedCurrent) ||
        pending.toVersion !== record.toVersion) {
      throw refusal('PREFERENCE_PENDING_OWNER_MISMATCH', String(label));
    }
    return true;
  }

  function withPreferenceCadence(cohort, cap, operation, beforeAcquire = null, ticket = null) {
    if (typeof operation !== 'function') throw new TypeError('Preference cadence operation is required');
    const record = operations.lookup(cap);
    if (record.preference !== true || record.binding !== getBinding(cohort)) throw refusal('PREFERENCE_OPERATION_SCOPE');
    return withCareCadence(cohort, async pin => {
      assertPreferenceOperationBoundary(cap, 'cadence-enter');
      return operation(record.binding, pin);
    }, beforeAcquire, ticket, 'writer');
  }

  function releasePreferenceOperation(cap) {
    const record = operations.lookup(cap);
    if (record.preference !== true) throw refusal('PREFERENCE_OPERATION_INVALID');
    const state = lifecycle.get(cap);
    if (state) lifecycle.set(cap, { ...state, released: true });
    if (activeByCohort.get(record.cohort) === cap) activeByCohort.delete(record.cohort);
  }

  function assertSessionPendingAllowed(cohort) {
    const binding = getBinding(cohort);
    const pending = readMeta(binding.inst, pendingKey);
    if (!pending) return null;
    const cap = activeByCohort.get(cohort);
    const record = cap ? operations.lookup(cap) : null;
    const state = cap ? lifecycle.get(cap) : null;
    const expectedWorkflow = record?.binding?.weightPreferenceEnabled ? 'weight_unit_preference' : 'length_preference';
    if (record?.preference === true && cap.workflow === expectedWorkflow && cap.operationId === pending.operationId &&
        cap.requestDigest === pending.requestDigest && !state?.released &&
        canonicalJson(pending.request) === canonicalJson(record.request) &&
        canonicalJson(pending.expectedCurrent) === canonicalJson(record.expectedCurrent) &&
        pending.toVersion === record.toVersion) {
      assertCadencePin(binding);
      assertPreferenceOperationBoundary(cap, 'session-pending');
      return cap;
    }
    throw custodyRefusal('PENDING_UNCERTAIN_APPEND', pending.operationId || 'unknown');
  }

  return Object.freeze({
    preferenceBinding, assertPreferenceOperationIdAvailable, assertPreferenceSourcePair,
    assertPreferenceOperationOwner, assertPreferenceHistories, withPreferenceReadCadence,
    issuePreferenceOperation, assertPreferenceOperationBoundary, withPreferenceCadence,
    releasePreferenceOperation, assertSessionPendingAllowed
  });
}

module.exports = { createCarePreferenceOperationOps };
