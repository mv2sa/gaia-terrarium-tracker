'use strict';

const { serializeRestoreJob } = require('./registry-plan');
const KEY_ACCOUNTING_WARNING = Object.freeze({ code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' });

function addKeyAccountingWarning(job, body) {
  if (job?.keyAccountingWarning?.code !== KEY_ACCOUNTING_WARNING.code) return body;
  return { ...body, key_accounting_warning: { ...KEY_ACCOUNTING_WARNING } };
}

function serializeRestoreJobForRoute(job) {
  const serialized = serializeRestoreJob(job);
  if (job.encryption) {
    serialized.encrypted = true;
    serialized.requires_passphrase = !['applied', 'aborted'].includes(job.status);
  }
  if (job.encryptedCleanupPending) serialized.cleanup_warning = { code: job.encryptedCleanupPending.code };
  if (job.keyAccountingWarning?.code === KEY_ACCOUNTING_WARNING.code) {
    serialized.key_accounting_warning = { ...KEY_ACCOUNTING_WARNING };
  }
  if (job.keyAccountingWarningPersistPending) {
    serialized.persistence_warning = { code: 'RESTORE_APPLY_PERSIST_FAILED' };
  }
  if (job.selectivePlan) {
    serialized.restore_scope = 'selective';
    serialized.recovery_required = job.status === 'interrupted';
    if (job.completionPersistPending) serialized.completion_pending = true;
  }
  return serialized;
}

// Scope-controlled result decorator: builds the caller-specific metadata shape for a
// just-published apply. It runs inside performRestoreJobApply() BEFORE the single terminal
// applied-state persist, so the route layer never has to monkeypatch res.json and never issues
// a second post-publication record write. It reads only durable job state (selectivePlan/preview)
// and for non-selective jobs returns the body unchanged. No source handles or operation context enter it.
function decorateAppliedResult(job, body) {
  if (!job.selectivePlan) return body;
  return {
    ...body,
    archive_scope: 'selective',
    selection: job.selectivePlan.manifest.selection,
    categories: job.selectivePlan.manifest.categories,
    omissions: job.selectivePlan.manifest.omissions,
    exclusions_summary: job.selectivePlan.manifest.exclusions_summary,
    ...(job.selectivePublicPreview?.unclassified_counts ? { unclassified_counts: job.selectivePublicPreview.unclassified_counts } : {}),
    preview: job.selectivePublicPreview || body.preview,
    ...(job.sensorAuthorityResult ? { sensor_authority: job.sensorAuthorityResult } : {})
  };
}

module.exports = { serializeRestoreJobForRoute, decorateAppliedResult, addKeyAccountingWarning };
