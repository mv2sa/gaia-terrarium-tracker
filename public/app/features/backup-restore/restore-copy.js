const KIND_HEADINGS = Object.freeze({
  'wrong-key': 'Decryption failed',
  'material-required': 'Decryption source required',
  'unsupported-version': 'Unsupported backup format',
  'corrupted-archive': 'Archive could not be verified',
  conflict: 'Restore conflict',
  'disk-full': 'Not enough free space',
  interrupted: 'Restore interrupted',
  limit: 'Archive exceeds limits',
  auth: 'Owner verification required',
  'rate-limit': 'Too many attempts',
  generic: 'Restore needs attention'
});

const entry = (kind, message, nextStep, needsMaterial = false, retryable = false) =>
  Object.freeze({ kind, heading: KIND_HEADINGS[kind] || KIND_HEADINGS.generic, message, nextStep, needsMaterial, retryable });

const entries = {
  BACKUP_KEY_CONFIRM_RATE_LIMITED: entry('rate-limit', 'Too many recent Owner confirmations. Wait before trying again; no restore material was submitted.', 'Wait before confirming again.', false, true),
  BACKUP_KEY_CONFIRM_UNAVAILABLE: entry('auth', 'Fresh Owner password confirmation is unavailable. Sign in again or ask the administrator to review Local Auth.', 'Sign in again.'),
  BACKUP_KEY_CONFIRMATION_REQUIRED: entry('auth', 'Fresh Owner confirmation expired or did not match this staged archive and material. Re-enter the source and confirm again.', 'Confirm again.', true, true),
  BACKUP_KEY_ARTIFACT_UNAVAILABLE: entry('material-required', 'The recovery file is unavailable and was not regenerated. Refresh key status; the staged archive remains unchanged.', 'Refresh key status.', true),
  BACKUP_KEY_MATERIAL_REQUIRED: entry('material-required', 'This archive needs one explicit decryption source. Choose a passphrase, one managed key, or its recovery file; no plaintext fallback was attempted.', 'Review the same staged archive.', true, true),
  BACKUP_KEY_MATERIAL_INVALID: entry('wrong-key', 'The selected decryption source could not authenticate this archive. Nothing was applied; re-enter the exact matching material and review the same staged archive.', 'Review the same staged archive.', true, true),
  BACKUP_KEY_RECOVERY_FILE_INVALID: entry('wrong-key', 'The recovery file could not be verified. Nothing was applied or imported; choose the matching file and review the same staged archive again.', 'Choose the matching file.', true, true),
  BACKUP_KEY_INVALID_INPUT: entry('material-required', 'The selected restore material or confirmation did not match the request. Nothing was applied; re-enter it and review the same staged archive again.', 'Review the same staged archive.', true, true),
  BACKUP_KEY_MANAGEMENT_UNAVAILABLE: entry('material-required', 'Managed key material is unavailable on this installation. No other key or plaintext fallback was tried.', 'Review key status.', true),
  RESTORE_DISK_FULL: entry('disk-full', 'There is not enough free space to complete this restore. Earlier files may already be written; refresh status before continuing.', 'Free space and refresh status.', false, true),
  RESTORE_HARD_LINK_REQUIRED: entry('interrupted', 'New logs require storage with hard link support. Earlier files may already be restored.', 'Check restore status. Use a fresh installation on compatible storage if necessary.', false, true),
  RESTORE_JOB_HASH_MISMATCH: entry('corrupted-archive', 'The staged archive no longer matches its saved confirmation. Nothing further was applied.', 'Refresh status before continuing.'),
  RESTORE_JOB_NOT_FOUND: entry('interrupted', 'The staged archive expired or is no longer available. Choose a ZIP and preview it again.', 'Choose a ZIP.', false, true),
  RESTORE_JOB_NOT_APPLIED: entry('interrupted', 'This restore is no longer awaiting completion only. Earlier files may already be written; refresh status and review before resuming.', 'Refresh status.', false, true),
  RESTORE_LOCKED: entry('conflict', 'Another restore currently holds the restore lock. Refresh status before starting another operation.', 'Refresh status.', false, true),
  RESTORE_JOB_REQUIRED: entry('interrupted', 'The staged restore is not available. Choose the archive and preview it again.', 'Choose the archive.', false, true),
  RESTORE_REGISTRY_PROOF_REQUIRED: entry('interrupted', 'Gaia could not verify how this staged restore can continue. Use Refresh restore status to check the same restore.', 'Refresh restore status.'),
  RESTORE_APPLY_INTERRUPTED: entry('interrupted', 'The restore was interrupted. Earlier files may already be written; refresh status and review the same staged archive before resuming.', 'Refresh status.', false, true),
  RESTORE_PASSPHRASE_REQUIRED: entry('material-required', 'This archive is encrypted. Choose Passphrase or Recovery file, or Managed key if enabled.', 'Review the same staged archive without re-uploading.', true, true),
  RESTORE_PASSPHRASE_INVALID: entry('material-required', 'The passphrase must be 16–1024 UTF-8 bytes with no NUL or line breaks.', 'Re-enter the exact passphrase and review again.', true, true),
  RESTORE_AUTHENTICATION_FAILED: entry('wrong-key', 'Decryption authentication failed: the passphrase or recovery key does not match. Nothing was applied. There is no backdoor recovery for a lost passphrase or recovery key.', 'Enter the matching material and review the same archive.', true, true),
  RESTORE_ENCRYPTION_UNSUPPORTED: entry('unsupported-version', 'Unsupported encryption. Only AES-256 encrypted selective backups are supported; ZipCrypto and mixed encryption are refused.', 'Choose a supported backup.'),
  UNSUPPORTED_MANIFEST: entry('unsupported-version', 'Unsupported backup format or manifest version. Only Gaia v1 and selective v2 archives are supported.', 'Choose a supported backup.'),
  RESTORE_ARCHIVE_INVALID: entry('corrupted-archive', 'The archive is corrupted, truncated, or failed safety verification. Nothing was applied.', 'Obtain an intact copy of the backup ZIP.'),
  CHECKSUM_MISMATCH: entry('corrupted-archive', 'The archive failed SHA-256 checksum verification. Nothing was applied.', 'Obtain an intact copy of the backup ZIP.'),
  RESTORE_LIMIT_EXCEEDED: entry('limit', 'The archive exceeds Gaia safety caps: 512 MiB upload and uncompressed, 50 MiB per file, and 5,000 entries.', 'Choose a smaller backup.'),
  RESTORE_CONFLICT: entry('conflict', 'The restore conflicts with existing data; no silent overwrite was attempted. Earlier files may already be written.', 'Refresh status and review conflicts before continuing.'),
  RESTORE_REVIEW_CHANGED: entry('conflict', 'This restore review changed. Nothing was written by this request.', 'Review the same staged archive again.'),
  RESTORE_ROLE_CONFLICT: entry('conflict', 'An enclosure role conflicts with existing data; it was not silently overwritten.', 'Resolve the role conflict and review again.'),
  BASELINE_MISSING: entry('conflict', 'An animal enclosure is missing its baseline.', 'Cancel the staged restore and choose a complete backup.'),
  CAMERA_PREFIX_REQUIRED: entry('conflict', 'Camera configuration requires a unique prefix before restore can proceed.', 'Correct camera configuration and review again.'),
  REGISTRY_NUMBER_NOT_REPRESENTABLE: entry('conflict', 'A registry number cannot be represented safely.', 'Review the source registry before restoring.'),
  SMART_PLUG_SYNC_RESTORE_BLOCKED: entry('conflict', 'Smart plug synchronization blocks this restore.', 'Resolve the synchronization state and review again.'),
  REGISTRY_CAS_MISMATCH: entry('conflict', 'The registry changed since it was reviewed; it was not silently overwritten.', 'Refresh status and review the same archive.'),
  BACKUP_KEY_MANAGEMENT_DISABLED: entry('material-required', 'Managed backup keys are disabled on this installation.', 'Choose matching passphrase or recovery file.', true),
  BACKUP_KEY_NOT_CONFIGURED: entry('material-required', 'Managed backup keys are not configured.', 'Ask the administrator to review configuration.', true),
  BACKUP_KEY_RECOVERY_REQUIRED: entry('interrupted', 'Managed key recovery requires review before this material can be used.', 'Review key status; do not retry provider effects automatically.'),
  BACKUP_KEY_SELECTION_UNAVAILABLE: entry('material-required', 'The selected managed key is unavailable.', 'Refresh key status and explicitly choose a key.', true, true),
  BACKUP_KEY_CONFIRMATION_FAILED: entry('auth', 'Owner password confirmation failed. No restore material was submitted.', 'Re-enter the Owner password.', false, true),
  BACKUP_KEY_CONFIRMATION_INVALID: entry('auth', 'Owner confirmation does not match this restore operation.', 'Re-enter the source and confirm again.', true, true),
  BACKUP_KEY_CONFIRMATION_EXPIRED: entry('auth', 'Owner confirmation expired.', 'Re-enter the source and confirm again.', true, true),
  BACKUP_KEY_MATERIAL_ARCHIVE_MISMATCH: entry('material-required', 'Managed material can only be used with an encrypted backup archive.', 'Choose the matching archive and source.', true),
  BACKUP_KEY_OWNER_REQUIRED: entry('auth', 'Owner authority is required for this restore material.', 'Sign in as Owner.'),
  BACKUP_KEY_AUTHORITY_REQUIRED: entry('auth', 'Owner authority is required for this restore material.', 'Sign in as Owner.'),
  BACKUP_KEY_ACCOUNTING_UNCERTAIN: entry('interrupted', 'Managed key accounting is uncertain. The restored files remain applied; do not reapply them.', 'Review key status separately.'),
  BACKUP_KEY_MATERIAL_UNAVAILABLE: entry('material-required', 'The selected key material is unavailable.', 'Refresh key status and choose explicitly.', true),
  RESTORE_JOB_UPLOAD_MISSING: entry('interrupted', 'The staged upload is missing or unavailable.', 'Refresh status before choosing another archive.'),
  RESTORE_JOB_UPLOAD_FAILED: entry('generic', 'The archive could not be staged.', 'Refresh status before trying again.'),
  RESTORE_JOB_ABORTED: entry('interrupted', 'The staged restore was cancelled. Earlier files may remain applied.', 'Refresh status before starting another restore.'),
  RESTORE_JOB_PREVIEW_REQUIRED: entry('conflict', 'This staged restore must be reviewed before apply.', 'Review the same archive.', false, true),
  RESTORE_JOB_MODE_MISMATCH: entry('conflict', 'The original restore mode cannot be changed during recovery.', 'Refresh status and use the original mode.'),
  RESTORE_JOB_APPLY_IN_PROGRESS: entry('conflict', 'This restore is already applying.', 'Refresh status; do not start another restore.', false, true),
  RESTORE_JOB_RECOVERY_ABORT_REQUIRED: entry('interrupted', 'The staged restore is incomplete and requires cancellation.', 'Abort this job before starting another restore.'),
  RESTORE_JOB_REPREVIEW_REQUIRED: entry('conflict', 'The original restore review is incomplete.', 'Review the same staged archive before applying again.'),
  SENSOR_AUTHORITY_APPLY_UNSUPPORTED: entry('unsupported-version', 'Sensor authority recovery is unavailable on this installation.', 'Review recovery availability before applying.'),
  RESTORE_CANCELLED: entry('interrupted', 'The restore operation was cancelled. Earlier files may already be written.', 'Refresh status before continuing.'),
  RESTORE_DATASET_IO_FAILED: entry('interrupted', 'Restore data could not be processed. Earlier files may already be written.', 'Refresh status before continuing.'),
  RESTORE_DATASET_UNSETTLED: entry('interrupted', 'The restore operation has not settled.', 'Refresh status before continuing.'),
  RESTORE_DATASET_CLEANUP_FAILED: entry('interrupted', 'Restore cleanup requires recovery.', 'Refresh status and ask the administrator to review cleanup.'),
  RESTORE_PREVIEW_FAILED: entry('generic', 'The archive preview could not be completed.', 'Refresh status before continuing.'),
  RESTORE_APPLY_FAILED: entry('interrupted', 'The restore could not be completed. Earlier files may already be written.', 'Refresh status before continuing.'),
  UNSUPPORTED_RESTORE_MODE: entry('conflict', 'This restore mode is not supported for the archive.', 'Review the archive and choose a supported mode.')
};
entries.LIMIT_FILE_SIZE = entries.RESTORE_LIMIT_EXCEEDED;
entries.BACKUP_KEY_UNAVAILABLE = entries.BACKUP_KEY_MATERIAL_UNAVAILABLE;
entries.BACKUP_KEY_RESTORE_BINDING_INVALID = entries.BACKUP_KEY_INVALID_INPUT;
entries.RESTORE_JOB_ABORT_CONFLICT = entries.RESTORE_JOB_APPLY_IN_PROGRESS;
entries.RESTORE_JOB_ALREADY_APPLIED = entry('conflict', 'This restore is already applied and cannot be aborted.', 'Refresh status; do not reapply the archive.');
entries.RESTORE_JOB_RECOVERY_PROOF_REQUIRED = entries.RESTORE_REGISTRY_PROOF_REQUIRED;
export const RESTORE_ERROR_CATALOG = Object.freeze(entries);

const generic = entry('generic', 'Restore could not be completed. Refresh status before continuing; no automatic retry or fallback was attempted.', 'Refresh status.');
const auth = entry('auth', 'Your Owner session or permission changed. Sign in with Owner access and review the staged archive again.', 'Sign in as Owner.');
const safeStrings = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && /^[\p{L}\p{N} _.-]{1,128}$/u.test(item) && !item.includes('..')).slice(0, 5000) : [];

export function describeRestoreError(response, data) {
  const code = typeof data?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(data.code) ? data.code : '';
  let copy = Object.hasOwn(RESTORE_ERROR_CATALOG, code) ? RESTORE_ERROR_CATALOG[code] : generic;
  if ((response?.status === 401 || response?.status === 403) && !Object.hasOwn(RESTORE_ERROR_CATALOG, code)) copy = auth;
  if (response?.status === 429) copy = RESTORE_ERROR_CATALOG.BACKUP_KEY_CONFIRM_RATE_LIMITED;
  const details = {};
  if (response?.status === 409 && ['RESTORE_CONFLICT', 'RESTORE_REVIEW_CHANGED', 'RESTORE_JOB_REPREVIEW_REQUIRED'].includes(code) && data.live_writes_performed === false &&
      data.recovery_required !== true && typeof data.job_id === 'string') {
    details.refusedJobId = data.job_id;
  }
  for (const key of ['terrarium_conflicts', 'conflicting_ids']) {
    const value = data?.details?.[key] ?? data?.[key];
    if (Array.isArray(value)) details[key] = safeStrings(value);
  }
  const files = data?.details?.file_conflicts ?? data?.file_conflicts;
  if (Array.isArray(files)) details.file_conflict_count = Math.min(5000, files.filter(item => typeof item === 'string' && item.trim()).length);
  if (code === 'RESTORE_ROLE_CONFLICT') {
    details.role_conflict = true;
    const [id] = safeStrings([data?.terrarium_id]);
    if (id) details.role_conflict_terrarium = id;
  }
  return { code, ...copy, details };
}

export const RESTORE_PHASE_COPY = Object.freeze({
  idle: 'Ready to restore', uploading: 'Uploading archive', validating: 'Validating archive',
  previewed: 'Review ready', confirming: 'Confirming Owner access', applying: 'Applying restore',
  finishing: 'Recording completion', interrupted: 'Restore interrupted', 'completion-pending': 'Completion pending',
  applied: 'Restore applied', error: 'Restore needs attention'
});
