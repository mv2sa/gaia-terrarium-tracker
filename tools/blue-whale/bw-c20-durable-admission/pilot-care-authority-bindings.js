'use strict';

// Private authority bindings and ticket authentication for v11 weight preference.
// Cohesive helper extracted from pilot-care-authority-protocol and pilot-care-cadence.

const { isWeightPreferenceEnrollment } = require('./pilot-weight-preference-contract');

function assertV11BaselineTicket(binding, ticket, ticketKind = 'writer', refusal, assertCohortTicket) {
  if (!binding?.weightPreferenceEnabled) return;
  if (typeof assertCohortTicket !== 'function') {
    throw refusal('V11_TICKET_AUTHENTICATOR_MISSING');
  }
  try {
    assertCohortTicket(binding.source.fileCohort, ticket, ticketKind);
  } catch (_) {
    throw refusal('V11_TICKET_REQUIRED', `${ticketKind} ticket is required for v11 baseline cadence`);
  }
  return true;
}

function isV11Binding(binding) {
  return Boolean(binding?.weightPreferenceEnabled && binding?.contractVersion === 11);
}

function assertV11ColdPendingClear(inst, payload, intents, refusal) {
  if (!payload.enabledCohorts?.includes('care_weight_unit_preference_replace')) return true;
  const weightIntent = intents.find(entry => entry.intent?.kind === 'care_weight_unit_preference_replace');
  if (weightIntent) {
    throw refusal('PENDING_UNCERTAIN_APPEND', weightIntent.intent.transactionId);
  }
  return true;
}

module.exports = {
  assertV11BaselineTicket,
  isV11Binding,
  assertV11ColdPendingClear
};
