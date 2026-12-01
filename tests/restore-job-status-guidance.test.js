'use strict';

const { projectTypedGuidance } = require('../lib/restore-job/status-guidance');

const pristine = job => Array.isArray(job.filesWritten) && job.filesWritten.length === 0 &&
  !['registryPlan', 'registryChange', 'registryPublication', 'restoredEpochs', 'lifecycleCheckpoint',
    'dlaCheckpoint', 'dlaPublished', 'recoveryId', 'sensorAuthorityResult', 'registryRestoreState']
    .some(key => Object.prototype.hasOwnProperty.call(job, key));

function fixture() {
  const job = { status: 'interrupted', mode: 'additive', filesWritten: [],
    baselineJsonSnapshots: {}, observationBaselines: {},
    error: { code: 'RESTORE_CONFLICT', message: 'raw secret' },
    selectivePlan: { manifest: { version: 2, archive_scope: 'selective', sensor_authority: {} } } };
  const durable = JSON.parse(JSON.stringify(job));
  return { job, proof: { job: durable, binding: null, pending: null, receipt: null, abort: null }, blocked: false };
}

describe('typed restore status projection', () => {
  test.each([
    ['pristine conflict', () => {}, 'cancel_additive_conflict'],
    ['cold conflict', f => { f.job.error.code = 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED'; }, 'cancel_additive_conflict'],
    ['unchanged registry', f => { f.proof.binding = {}; f.proof.job.registryRestoreState = { unchangedRegistrySha256: null }; }, 'review_to_resume'],
    ['pending WAL', f => { f.proof.binding = {}; f.proof.pending = {}; }, 'review_to_resume'],
    ['receipt', f => { f.proof.binding = {}; f.proof.receipt = {}; }, 'review_to_resume'],
    ['cold applying', f => { f.proof.job.status = 'applying'; f.job.error.code = 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED'; }, 'review_to_resume'],
    ...['registryRestoreWritePaths', 'migrationInstant']
      .map(key => [key, f => { f.proof.job[key] = {}; }, 'review_to_resume']),
    ['withheld proof', f => { f.proof = undefined; }, 'verify_evidence'],
    ['blocked upstream', f => { f.blocked = true; }, 'verify_evidence'],
    ['missing manifest', f => { delete f.proof.job.selectivePlan; }, 'verify_evidence'],
    ['foreign manifest', f => { f.proof.job.selectivePlan.manifest.sensor_authority = null; }, 'verify_evidence'],
    ['cleanup pending', f => { f.job.encryptedCleanupPending = { code: 'private' }; }, 'verify_evidence'],
    ['atomic hold', f => { f.job.externalAtomicHold = true; }, 'verify_evidence'],
    ['abort', f => { f.proof.abort = {}; }, 'verify_evidence'],
    ['reapproval', f => { f.proof.job.reapprovalRequired = true; }, 'verify_evidence'],
    ['terminal status', f => { f.proof.job.status = 'applied'; }, 'verify_evidence'],
    ['terminal receipt contradiction', f => { f.proof.receipt = {}; f.proof.job.result = { success: true }; }, 'verify_evidence']
  ])('%s', (_name, mutate, expected) => {
    const value = fixture();
    mutate(value);
    const result = projectTypedGuidance(value.job, value.proof, pristine, value.blocked);
    const codes = { verify_evidence: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED',
      cancel_additive_conflict: 'RESTORE_CONFLICT', review_to_resume: 'RESTORE_APPLY_INTERRUPTED' };
    expect(result).toMatchObject({ recovery_guidance: expected, error: { code: codes[expected], message: expect.any(String) } });
    expect(JSON.stringify(result)).not.toMatch(/raw secret|private|lockToken/);
  });
});
