'use strict';

const { isDeepStrictEqual } = require('util');
const { isSensorAuthorityManifest } = require('../restore-sensor-authority');

const proofError = { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED',
  message: 'Registry restore recovery evidence requires verification.' };
const conflictError = { code: 'RESTORE_CONFLICT',
  message: 'The last additive restore stopped on a conflict.' };
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function matchingManifest(job, durable) {
  const manifest = job.selectivePlan?.manifest;
  return manifest?.version === 2 && manifest.archive_scope === 'selective' &&
    isSensorAuthorityManifest(manifest) && isDeepStrictEqual(manifest, durable.selectivePlan?.manifest);
}

function untouchedConflict(job, proof, pristine) {
  const durable = proof.job;
  // Preview records baseline and observation snapshots before any apply checkpoint.
  return durable.status === 'interrupted' && durable.mode === 'additive' &&
    durable.error?.code === 'RESTORE_CONFLICT' &&
    ['RESTORE_CONFLICT', 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED'].includes(job.error?.code) &&
    pristine(job) && pristine(durable) &&
    proof.binding === null && proof.pending === null && proof.receipt === null &&
    [job, durable].every(value => !own(value, 'registryRestoreWritePaths') && !own(value, 'migrationInstant') &&
      !value.appliedAt && !value.result && !value.registryRestoreAbort);
}

// This projection only interprets a fresh upstream proof; it never repairs or persists evidence.
function projectTypedGuidance(job, proof, pristine, blocked) {
  const durable = proof?.job;
  if (blocked || !durable || !['interrupted', 'applying'].includes(durable.status) ||
      proof.abort || !matchingManifest(job, durable) ||
      [job, durable].some(value => value.reapprovalRequired || value.recoveryAbortRequired ||
        value.encryptedCleanupPending || value.externalAtomicHold || value.completionPersistPending ||
        value.registryRestoreAbort || value.appliedAt || value.result?.success === true)) {
    return { recovery_guidance: 'verify_evidence', error: { ...proofError } };
  }
  if (untouchedConflict(job, proof, pristine)) {
    return { recovery_guidance: 'cancel_additive_conflict', error: { ...conflictError } };
  }
  return { recovery_guidance: 'review_to_resume', error: {
    code: 'RESTORE_APPLY_INTERRUPTED', message: 'Restore was interrupted and requires review before resuming.'
  } };
}

module.exports = { projectTypedGuidance };
