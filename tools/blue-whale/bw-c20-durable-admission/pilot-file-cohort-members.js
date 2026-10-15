'use strict';

// Private WeakMap membership accessors shared by the cohort factory's exports.

function createCohortMemberAccess({ enrolledCohorts, preferenceJournals, weightPreferenceJournals, careJournals, serializations } = {}) {
  if (!(enrolledCohorts instanceof WeakMap) || !(preferenceJournals instanceof WeakMap)) {
    throw new TypeError('Private cohort WeakMaps are required');
  }
  function getEnrolledPilotCohort(cohort) {
    if (!cohort || typeof cohort !== 'object') return null;
    return enrolledCohorts.get(cohort) || null;
  }
  function consumeLengthPreferenceJournal(cohort) {
    if (!cohort || typeof cohort !== 'object') return null;
    const journal = preferenceJournals.get(cohort) || null;
    preferenceJournals.delete(cohort);
    return journal;
  }
  function consumeWeightPreferenceJournal(cohort) {
    if (!cohort || typeof cohort !== 'object' || !weightPreferenceJournals) return null;
    const journal = weightPreferenceJournals.get(cohort) || null;
    weightPreferenceJournals.delete(cohort);
    return journal;
  }
  // These maps belong to the cohort constructor. Neither their contents nor a
  // registration function are exposed by the public membership accessors.
  function assertCohortTicket(cohort, ticket, kind) {
    const serializer = cohort && serializations?.get(cohort);
    if (!serializer || !['writer', 'read'].includes(kind)) {
      throw Object.assign(new Error('Cohort ticket is absent or foreign'), {
        code: 'CARE_READ_ADMISSION_REFUSED', reason: 'INVALID_OR_INACTIVE_READ_TICKET'
      });
    }
    return serializer.assertTicket(ticket, kind);
  }
  // One-shot read-and-clear of the constructor-owned care journal channel.
  // The authority is its consumer; no caller can arm or replace that channel.
  function consumeCareJournal(cohort) {
    if (!cohort || typeof cohort !== 'object' || !careJournals) return null;
    const journal = careJournals.get(cohort) || null;
    careJournals.delete(cohort);
    return journal;
  }
  return Object.freeze({ getEnrolledPilotCohort, consumeLengthPreferenceJournal,
    consumeWeightPreferenceJournal,
    assertCohortTicket, consumeCareJournal });
}

module.exports = { createCohortMemberAccess };
