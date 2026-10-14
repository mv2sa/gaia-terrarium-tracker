'use strict';

// The preference writer is a named cohort member of the existing shared FIFO. It
// owns only per-call journal setup and delegates authority/custody to the main owner.

function createLengthPreferenceOperation({
  cohort, assertOpen, isEnabled, withEntityLock, blockedUnsupported, registerJournal,
  terrariumId, roots, incarnations, intentsDir, pubsDir, stateDir, publicationsMap,
  processedTransactions, seqState, costs
} = {}) {
  for (const [name, value] of Object.entries({
    cohort, assertOpen, isEnabled, withEntityLock, blockedUnsupported, registerJournal,
    terrariumId, roots, incarnations, intentsDir, pubsDir, stateDir, publicationsMap,
    processedTransactions, seqState, costs
  })) if (value === undefined || value === null) throw new TypeError(`Length preference cohort requires ${name}`);
  if (typeof assertOpen !== 'function' || typeof withEntityLock !== 'function' ||
      typeof blockedUnsupported !== 'function' || typeof registerJournal !== 'function' ||
      typeof isEnabled !== 'boolean') throw new TypeError('Length preference cohort operations are invalid');

  return function replaceLengthPreference(request) {
    assertOpen();
    if (!isEnabled) return blockedUnsupported('length_preference', 'LENGTH_PREFERENCE_DISABLED');
    const frozenRequest = require('./pilot-file-length-preference').snapshotRequest(request);
    return withEntityLock(`${terrariumId}/care/resident-length-preferences.json`, async ticket => {
      const journal = require('./pilot-file-length-preference-journal').createLengthPreferenceJournal({
        terrariumId, roots, incarnations, intentsDir, pubsDir, stateDir, publicationsMap,
        processedTransactions, seqState, costs, request: frozenRequest,
        requestDigest: require('./pilot-length-preference-policy').canonicalLengthPreferenceRequestDigest(frozenRequest)
      });
      registerJournal(cohort, journal);
      try {
        return await require('./pilot-component-authority').replaceLengthPreferenceForCohort(cohort, frozenRequest, ticket);
      } finally { registerJournal(cohort, null); }
    });
  };
}

module.exports = { createLengthPreferenceOperation };
