'use strict';

// Named public cohort care entries delegate to the existing shared writer, private
// authority protocol and custody reader; no second operation coordinator is made here.

function createCohortCareEntries({
  cohort, careEnabled, assertOpen, blockedUnsupported, registry, roots, stateDir,
  pubsDir, intentsDir, publicationsMap, processedTransactions, seqState,
  incarnations, costs, jsonlStates, withEntityLock, lengthEnabled, lengthPreferenceEnabled,
  armChannel, clearChannel
} = {}) {
  function appendCareEnabled(args = {}) {
    assertOpen();
    return require('./pilot-file-care-execution-seam').appendCareEnabled({
      args, cohort, registry, roots, stateDir, pubsDir, intentsDir, publicationsMap,
      processedTransactions, seqState, incarnations, costs, jsonlStates, withEntityLock,
      lengthEnabled, lengthPreferenceEnabled, channels: { arm: armChannel, clear: clearChannel }
    });
  }

  function appendCare(args) {
    if (!careEnabled) return blockedUnsupported('care', 'CARE_PARTIAL_APPEND_UNCERTAINTY');
    return appendCareEnabled(args || {});
  }

  function careCustody() {
    assertOpen();
    if (!careEnabled) return blockedUnsupported('care', 'CARE_PARTIAL_APPEND_UNCERTAINTY');
    try { return require('./pilot-component-authority').readCareCustody(cohort); }
    catch (error) {
      if (error?.code === 'CARE_AUTHORITY_REFUSED' && error.reason === 'COHORT_NOT_BOUND') return null;
      throw error;
    }
  }

  return Object.freeze({ appendCare, careCustody });
}

module.exports = { createCohortCareEntries };
