'use strict';

// Stable blocked-operation errors for the narrow public cohort workflow surface.

function createCohortWorkflowGates(BlockedStateError) {
  if (typeof BlockedStateError !== 'function') throw new TypeError('BlockedStateError constructor is required');
  function blockedUnsupported(category, reason) {
    throw new BlockedStateError(`Workflow "${category}" is blocked in controlled pilot cohort: ${reason}`, {
      category, reason, disposition: 'BLOCKED'
    });
  }
  return Object.freeze({
    blockedUnsupported,
    unsupportedMethods: Object.freeze({
      appendContinuity: () => blockedUnsupported('continuity', 'CONTINUITY_PENDING_RESERVATIONS_UNCOMMITTED'),
      putBaseline: () => blockedUnsupported('baseline', 'BASELINE_REGENERATION_PENDING'),
      putConfig: () => blockedUnsupported('config', 'CONFIG_WORKFLOW_BLOCKED'),
      uploadMedia: () => blockedUnsupported('media', 'MEDIA_WORKFLOW_BLOCKED')
    })
  });
}

module.exports = { createCohortWorkflowGates };
