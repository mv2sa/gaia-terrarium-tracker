'use strict';

function refuse(reason) {
  throw Object.assign(new Error(`Native care-continuity authority refused: ${reason}`), {
    code: 'CARE_AUTHORITY_REFUSED', reason
  });
}

function assertCohortTicket(cohort, ticket, kind) {
  return require('./pilot-file-cohort').assertCohortTicket(cohort, ticket, kind);
}

function executeCareAppendWithTicket(careAuthorityProtocol, cohort, request, ticket) {
  const journal = require('./pilot-file-cohort').consumeCareJournal(cohort);
  if (!journal) throw Object.assign(new Error('Care append requires the cohort-registered journal channel'), {
    code: 'CARE_AUTHORITY_REFUSED', reason: 'CARE_JOURNAL_UNREGISTERED'
  });
  const { runCareAppend } = require('./pilot-file-care');
  return careAuthorityProtocol().execute(cohort, request, runCareAppend, journal, ticket);
}

function createCareContinuityAuthority({
  assertCohortTicket,
  assertContinuityCadence,
  assertNativeContinuityOperation,
  assertBaselinePin,
  acquireBaseline,
  acquireNonReclaimingBaseline,
  getBinding,
  assertPending,
  assertSourcePair,
  assertOwnerCurrent,
  assertHistoryMatchesCurrent,
  assertOperationIdAvailableHeld,
  assertReplayOperationIdAvailableHeld,
  pinBaseline,
  setCadencePin,
  assertContinuityCustody,
  assertNoPendingReservations,
  listPreparedIntents,
  assertContinuityOperationIdAvailable,
  withCareCadence
} = {}) {
  const cadenceChannel = require('./pilot-component-bootstrap-continuity')
    .createCareContinuityInvocationChannel();
  for (const [name, fn] of Object.entries({
    assertCohortTicket, assertContinuityCadence, assertNativeContinuityOperation, assertBaselinePin
  })) if (typeof fn !== 'function') throw new TypeError(`Care continuity authority requires ${name}`);
  for (const [name, fn] of Object.entries({ acquireBaseline, acquireNonReclaimingBaseline })) {
    if (typeof fn !== 'function') throw new TypeError(`Care continuity authority requires ${name}`);
  }
  for (const [name, fn] of Object.entries({ getBinding, assertPending, assertSourcePair, assertOwnerCurrent,
    assertHistoryMatchesCurrent, assertOperationIdAvailableHeld, pinBaseline, setCadencePin,
    assertReplayOperationIdAvailableHeld,
    assertContinuityCustody, assertNoPendingReservations, listPreparedIntents,
    assertContinuityOperationIdAvailable, withCareCadence })) {
    if (typeof fn !== 'function') throw new TypeError(`Care continuity authority requires ${name}`);
  }

  const scopes = new WeakMap();

  async function withBaseline(lockPath, operation, beforeAcquire = null, binding = null) {
    const acquire = binding?.careContinuityEnabled ? acquireNonReclaimingBaseline : acquireBaseline;
    try { return await acquire(lockPath, operation, beforeAcquire); }
    catch (error) {
      if (error.code === 'CARE_BASELINE_LOCK_REFUSED') {
        throw Object.assign(new Error(`CARE_AUTHORITY: ${error.reason}`), {
          code: 'CARE_AUTHORITY_REFUSED', reason: error.reason, cause: error
        });
      }
      throw error;
    }
  }

  function assertTuple(binding, ticket, ticketKind) {
    if (!binding?.careContinuityEnabled || !binding.source?.fileCohort ||
        !ticket || !['writer', 'read'].includes(ticketKind)) refuse('CARE_CONTINUITY_BINDING_MISSING');
    assertCohortTicket(binding.source.fileCohort, ticket, ticketKind);
    return binding.source.fileCohort;
  }

  function assertPendingBeforeBaseline(cohort) {
    assertPending(cohort);
    const binding = getBinding(cohort);
    if (!binding.careContinuityEnabled) return true;
    assertHistoryMatchesCurrent(binding);
    assertContinuityCustody(binding.inst);
    assertNoPendingReservations(binding.roots);
    const intents = listPreparedIntents(require('path').join(binding.journalRoot, 'intents'));
    if (intents.length) refuse(`PENDING_UNCERTAIN_APPEND:${intents[0].intent?.transactionId || 'unknown'}`);
    return true;
  }

  function assertWriterReady(cohort, ticket) {
    const binding = getBinding(cohort);
    if (!binding.careContinuityEnabled) return true;
    assertCohortTicket(cohort, ticket, 'writer');
    return assertPendingBeforeBaseline(cohort);
  }

  function assertColdContinuityPendingClear(inst, payload, intents) {
    if (!require('./pilot-care-continuity-contract').isCareContinuityEnrollment(payload)) return true;
    require('./pilot-component-authority-continuity').validateContinuityCustody(inst);
    require('./pilot-file-continuity').assertNoPendingReservations(payload.roots);
    if (intents.length) throw Object.assign(new Error('CARE_AUTHORITY: PENDING_UNCERTAIN_APPEND'), {
      code: 'CARE_AUTHORITY_REFUSED', reason: 'PENDING_UNCERTAIN_APPEND'
    });
    return true;
  }

  function assertContinuityFamilyIdAvailable(cohort, operationId) {
    const binding = getBinding(cohort);
    if (!binding.careContinuityEnabled) return true;
    const cursor = cohort.cursor();
    const publications = cohort.readRange({ after: { sequence: '0', digest: '0'.repeat(64),
      rootIncarnations: cursor.rootIncarnations }, through: cursor });
    if (publications.some(record => record.kind === 'continuity_merge' && record.transactionId === operationId)) {
      refuse('CARE_OPERATION_ID_CONFLICT');
    }
    assertContinuityOperationIdAvailable(cohort, operationId);
    return true;
  }

  async function assertCombinedOperationIdAvailable(cohort, operationId, ticket = null) {
    const binding = getBinding(cohort);
    if (!binding.careContinuityEnabled) return assertOperationIdAvailableHeld(cohort, operationId, binding);
    assertPendingBeforeBaseline(cohort);
    return withCareCadence(cohort, async () => {
      const histories = assertHistoryMatchesCurrent(binding);
      require('./pilot-care-operation-ids').assertVerifiedHistoriesOperationAvailable({
        histories, operationId, costs: binding.costs
      });
      assertContinuityFamilyIdAvailable(cohort, operationId);
      return true;
    }, () => assertSourcePair(cohort, binding.source, binding.authority), ticket, 'writer');
  }

  function withInstallationCadence(cohort, ticket, operation, beforeAcquire = null) {
    const binding = getBinding(cohort);
    if (!binding.careContinuityEnabled) return operation(null);
    return withInstallation(binding, ticket, 'writer', operation, beforeAcquire);
  }

  async function withInstallation(binding, ticket, ticketKind, operation, beforeAcquire = null) {
    const cohort = assertTuple(binding, ticket, ticketKind);
    if (typeof operation !== 'function') refuse('CARE_CONTINUITY_OPERATION_MISSING');
    if (beforeAcquire) beforeAcquire();
    const invocation = cadenceChannel.createInvocation({ roots: binding.roots, cohort, ticket,
      operation: async activeCadence => {
        assertContinuityCadence(activeCadence, binding.roots);
        if (beforeAcquire) beforeAcquire();
        return operation(activeCadence);
      } });
    return cadenceChannel.executeInvocation(invocation);
  }

  async function executeNativeContinuity(operation, ticket, cadence, replay = false) {
    const active = assertNativeContinuityOperation(operation);
    const binding = getBinding(active.cohort);
    const cohort = assertTuple(binding, ticket, 'writer');
    if (!binding.careContinuityEnabled) refuse('NATIVE_CONTINUITY_BINDING_INVALID');
    assertContinuityCadence(cadence, binding.roots);
    assertPending(cohort);
    assertSourcePair(cohort, binding.source, binding.authority);
    assertContinuityCustody(binding.inst);
    assertNoPendingReservations(binding.roots);
    return withBaseline(binding.baselineLockPath, async () => {
      assertSourcePair(cohort, binding.source, binding.authority, 'baseline');
      const pin = pinBaseline(binding.baselineLockPath);
      setCadencePin(binding, pin);
      try {
        assertOwnerCurrent(binding);
        assertHistoryMatchesCurrent(binding);
        assertContinuityCustody(binding.inst);
        assertNoPendingReservations(binding.roots);
        if (replay) assertReplayOperationIdAvailableHeld(cohort, active.transactionId, binding);
        else assertOperationIdAvailableHeld(cohort, active.transactionId, binding);
        scopes.set(operation, Object.freeze({ binding, operation, cohort, ticket, cadence, baselinePin: pin }));
        try {
          assertHeldNativeContinuityScope(operation);
          return await require('./pilot-file-continuity').runNativeContinuityInvocation(operation, ticket);
        } finally { scopes.delete(operation); }
      } finally { setCadencePin(binding, null); }
    }, () => {
      assertCohortTicket(cohort, ticket, 'writer');
      assertPending(cohort);
      assertSourcePair(cohort, binding.source, binding.authority);
    }, binding);
  }

  function assertHeldNativeContinuityScope(operation) {
    const record = operation && scopes.get(operation);
    if (!record) refuse('NATIVE_CONTINUITY_SCOPE_INVALID');
    const active = assertNativeContinuityOperation(record.operation);
    if (active.cohort !== record.cohort) refuse('NATIVE_CONTINUITY_COHORT_MISMATCH');
    assertCohortTicket(record.cohort, record.ticket, 'writer');
    assertContinuityCadence(record.cadence, record.binding.roots);
    assertBaselinePin(record.binding, record.baselinePin);
    return true;
  }

  return Object.freeze({ withBaseline, withInstallation,
    assertHeldNativeContinuityScope, executeNativeContinuity, assertPendingBeforeBaseline,
    assertColdContinuityPendingClear,
    assertWriterReady, assertContinuityFamilyIdAvailable, assertCombinedOperationIdAvailable,
    withInstallationCadence });
}

function createCareContinuityAuthorityForProtocol({ careCadence, lifecycle, getBinding, assertSourcePair,
  assertHistoryMatchesCurrent, assertOperationIdAvailableHeld, assertReplayOperationIdAvailableHeld,
  assertContinuityOperationIdAvailable, withCareCadence } = {}) {
  const { assertCadencePin, assertGenesisOwnerCurrent, assertPendingBeforeBaseline, pinLock } = careCadence || {};
  for (const [name, fn] of Object.entries({ assertCadencePin, assertGenesisOwnerCurrent,
    assertPendingBeforeBaseline, pinLock, getBinding, assertSourcePair, assertHistoryMatchesCurrent,
    assertOperationIdAvailableHeld, assertReplayOperationIdAvailableHeld,
    assertContinuityOperationIdAvailable, withCareCadence })) {
    if (typeof fn !== 'function') throw new TypeError(`Care continuity authority integration requires ${name}`);
  }
  return createCareContinuityAuthority({
    assertCohortTicket,
    assertContinuityCadence: (cadence, roots) => require('./pilot-component-bootstrap-continuity').assertContinuityCadence(cadence, roots),
    assertNativeContinuityOperation: operation => require('./pilot-file-cohort').getActiveContinuityOperation(operation),
    assertBaselinePin(binding, pin) {
      assertCadencePin(binding);
      if (!pin || lifecycle.get(binding)?.cadencePin !== pin || pin.path !== binding.baselineLockPath) refuse('BASELINE_PIN_MISMATCH');
    },
    acquireBaseline: require('./pilot-care-baseline-lock').withCareBaselineLock,
    acquireNonReclaimingBaseline: require('./pilot-care-baseline-lock').withCareContinuityBaselineLock,
    getBinding, assertPending: assertPendingBeforeBaseline, assertSourcePair,
    assertOwnerCurrent: assertGenesisOwnerCurrent, assertHistoryMatchesCurrent,
    assertOperationIdAvailableHeld, assertReplayOperationIdAvailableHeld, pinBaseline: pinLock,
    setCadencePin(binding, cadencePin) {
      lifecycle.set(binding, { ...(lifecycle.get(binding) || {}), cadencePin });
    },
    assertContinuityCustody: inst => require('./pilot-component-authority-continuity').validateContinuityCustody(inst),
    assertNoPendingReservations: roots => require('./pilot-file-continuity').assertNoPendingReservations(roots),
    listPreparedIntents: require('./pilot-file-journal').listPreparedIntents,
    assertContinuityOperationIdAvailable, withCareCadence
  });
}

module.exports = { assertCohortTicket, executeCareAppendWithTicket, createCareContinuityAuthority,
  createCareContinuityAuthorityForProtocol };
