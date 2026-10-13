'use strict';

// Private WeakMap membership accessors shared by the cohort factory's exports.

function createCohortMemberAccess({ enrolledCohorts, preferenceJournals } = {}) {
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
  return Object.freeze({ getEnrolledPilotCohort, consumeLengthPreferenceJournal });
}

module.exports = { createCohortMemberAccess };
