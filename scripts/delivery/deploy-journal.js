'use strict';

const { fail } = require('./deploy-policy');
const PHASES = ['apply-intent', 'environment-intent', 'start-intent', 'started', 'verified',
  'rollback-intent', 'rolled-back', 'resume-target-intent', 'resume-source-intent'];
function validateJournal(value, planHash) {
  const allowed = ['schemaVersion', 'planHash', 'phase', 'approvalId', 'rollbackApprovalId', 'recoveryApprovalId', 'recoveryScope', 'reconciledAt'];
  if (!value || value.schemaVersion !== 1 || value.planHash !== planHash || !PHASES.includes(value.phase) ||
      Object.keys(value).some(key => !allowed.includes(key)) || !/^[a-f0-9]{64}$/.test(value.approvalId) ||
      (value.rollbackApprovalId !== undefined && !/^[a-f0-9]{64}$/.test(value.rollbackApprovalId)) ||
      (value.recoveryApprovalId !== undefined && !/^[a-f0-9]{64}$/.test(value.recoveryApprovalId)) ||
      (!!value.recoveryApprovalId !== !!value.recoveryScope) ||
      (value.recoveryScope !== undefined && !['image-resume-source', 'image-resume-target'].includes(value.recoveryScope)) ||
      (value.reconciledAt !== undefined && !Number.isFinite(value.reconciledAt)) ||
      (value.phase === 'rollback-intent' && !value.rollbackApprovalId) ||
      (value.phase === 'rolled-back' && !value.rollbackApprovalId && !value.recoveryApprovalId) ||
      (value.phase === 'resume-target-intent' && value.rollbackApprovalId) ||
      (value.phase.startsWith('resume-') && !value.recoveryApprovalId)) fail('DEPLOY_RECOVERY_STATE');
  if (value.phase.startsWith('resume-') && value.recoveryScope !== `image-${value.phase.slice(0, -7)}`) fail('DEPLOY_RECOVERY_STATE');
  return value;
}
module.exports = { validateJournal };
