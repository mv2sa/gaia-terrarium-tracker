'use strict';

// One private serialized entry for the signed native weight/length workflows.
// Request freezing, UUID-family collision checks and the one-shot journal handoff
// stay shared so both ledgers use the same cohort FIFO and pending protocol.

const { BlockedStateError } = require('./file-errors');

async function appendCareEnabled({
  args, cohort, registry, roots, stateDir, pubsDir, intentsDir, publicationsMap,
  processedTransactions, seqState, incarnations, costs, jsonlStates, withEntityLock,
  lengthEnabled, lengthPreferenceEnabled = false, channels
}) {
  const tid = args.terrariumId;
  require('./pilot-file-cohort').assertTerrariumInRegistry(registry, tid);
  const request = require('./pilot-component-cut').deepCloneAndFreeze({
    workflow: args.workflow, terrariumId: tid, residentId: args.residentId,
    recordId: args.recordId ?? null, body: args.body
  });
  const operationId = request.body && request.body.operation_id;
  if (request.workflow === 'length_record' && !lengthEnabled ||
      !['weight_record', 'length_record'].includes(request.workflow)) {
    const error = new Error(`CARE_AUTHORITY: WORKFLOW_UNSUPPORTED (${String(request.workflow)})`);
    error.code = 'CARE_AUTHORITY_REFUSED';
    error.reason = 'WORKFLOW_UNSUPPORTED';
    throw error;
  }
  const authority = require('./pilot-component-authority');
  authority.assertCareAppendSourceTransactionsClear(cohort);
  const journal = require('./pilot-file-care-journal').createCareJournalSeam({
    tid, operationId, request, roots, stateDir, pubsDir, intentsDir,
    publicationsMap, processedTransactions, seqState, incarnations, costs, jsonlStates, registry
  });
  return withEntityLock('care', async ticket => {
    authority.assertCareAppendSourceTransactionsClear(cohort);
    const expectedKind = request.workflow === 'length_record' ? 'care_length_append' : 'care_append';
    if (!lengthPreferenceEnabled && typeof operationId === 'string' && processedTransactions.has(operationId) &&
        processedTransactions.get(operationId).kind !== expectedKind) {
      throw new BlockedStateError('Care operation id reuses a different native/journal transaction kind', {
        category: 'care', reason: 'CARE_OPERATION_ID_CONFLICT'
      });
    }
    channels.arm(cohort, journal);
    try {
      const enrolledCohort = require('./pilot-file-cohort').getEnrolledPilotCohort(cohort);
      const combined = enrolledCohort?.careContinuityEnabled === true || enrolledCohort?.weightPreferenceEnabled === true;
      return await (combined
        ? authority.executeCareAppendWithTicket(cohort, request, ticket)
        : authority.executeCareAppend(cohort, request));
    }
    finally { channels.clear(cohort); }
  });
}

module.exports = { appendCareEnabled };
