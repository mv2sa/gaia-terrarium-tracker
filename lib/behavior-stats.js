'use strict';

const {
  residentField,
  residentSighted,
  residentConfirmed,
  residentRejected
} = require('./resident-observation');

function hasFeedbackType(entry, type) {
  return Array.isArray(entry.feedback) && entry.feedback.some(f => f && f.type === type);
}

// Classify an observation into a sighting confidence tier using the EXISTING confirmation model.
// Order matters: an explicit human confirmation/false-positive overrides the raw LLM boolean.
function sightingTier(entry, residentId = '') {
  const scopedFeedback = Array.isArray(entry?.feedback)
    ? [...entry.feedback].reverse().find(item => item && residentId && item.resident_id === residentId)
    : null;
  if (scopedFeedback && ['resident_confirm', 'resident_missed_sighting'].includes(scopedFeedback.type)) return 'confirmed';
  if (scopedFeedback && ['resident_false_positive', 'resident_wrong_resident'].includes(scopedFeedback.type)) return 'false_positive';
  if (residentConfirmed(entry) || hasFeedbackType(entry, 'confirm')) return 'confirmed';
  if (residentRejected(entry) || hasFeedbackType(entry, 'false_positive')) return 'false_positive';
  if (hasFeedbackType(entry, 'dismiss')) return 'dismissed';
  if (residentSighted(entry)) return 'candidate';
  return 'none';
}

module.exports = {
  sightingTier,
  hasFeedbackType,
  residentField,
  residentSighted,
  residentConfirmed,
  residentRejected
};
