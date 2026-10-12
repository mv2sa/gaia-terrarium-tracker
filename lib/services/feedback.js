'use strict';

const { createObservationLogStore } = require('../observation-log-store');
const { commitIfResidentContextEpoch } = require('../occupancy-persistence');
const { createFeedbackTransactionStore } = require('../feedback-transaction-store');

// Recovery only: an interrupted keeper transaction must finish before a new lifecycle mutation.
// No new sighting review or feedback transaction can be initiated by this service.
function createFeedbackService(deps) {
  const { fs } = deps;
  const observationLog = deps.observationLogStore || createObservationLogStore({ fs });
  let transactionStore = deps.feedbackTransactionStore;
  const commit = deps.commitResidentContextEpoch || commitIfResidentContextEpoch;

  async function recoverPendingFeedbackTransactions(tPaths) {
    if (deps.evergreenCutover?.resident_context_runtime !== true) return [];
    if (!transactionStore) transactionStore = createFeedbackTransactionStore({ fs, observationLogStore: observationLog });
    const results = [];
    for (const marker of transactionStore.pendingFeedbackTransactions(tPaths.notesDir)) {
      const committed = await commit({ baselineJsonFile: tPaths.baselineJsonFile,
        expectedEpoch: marker.expectedEpoch,
        commit: () => transactionStore.recover(tPaths.notesDir, marker.eventId) });
      if (!committed.committed) throw Object.assign(new Error('Pending feedback occupancy epoch changed.'), {
        code: 'FEEDBACK_RECOVERY_EPOCH_CONFLICT', eventId: marker.eventId
      });
      results.push(committed.value);
    }
    return results;
  }
  return { recoverPendingFeedbackTransactions };
}

module.exports = { createFeedbackService };
