export const MAX_C14_PREVIEW_BYTES = 2 * 1024 * 1024;

export const C14_CONFLICT_REASONS = Object.freeze({
  size_mismatch: Object.freeze({ label: 'Different size', explanation: 'The target file has a different size.' }),
  sha256_mismatch: Object.freeze({ label: 'Different content', explanation: 'The target file has a different SHA-256 digest.' }),
  type_mismatch: Object.freeze({ label: 'Different type', explanation: 'A directory occupies the target file path.' }),
  parent_type_mismatch: Object.freeze({ label: 'Blocked parent', explanation: 'A file occupies a required parent directory.' }),
});

export const C14_ERROR_COPY = Object.freeze({
  SCRATCH_INCOMPLETE: 'Complete and verify the scratch restore before previewing again.',
  SCRATCH_NOT_EMPTY: 'Choose an empty scratch directory and restart the scratch restore.',
  SCRATCH_TARGET_OVERLAP: 'Choose separate, non-overlapping scratch and target directories.',
  TARGET_DEST_OVERLAP: 'Choose a target outside the backup repository and its ancestors.',
  TARGET_NESTED_MOUNT: 'Remove nested mounts from the target or choose another target.',
  TARGET_INVALID_TYPE: 'Inspect the target for symlinks or unsupported file types and choose a safe target.',
  UNSAFE_TARGET: 'Inspect the target directory safety and permissions before retrying.',
  MERGE_CONFLICTS: 'Review and resolve target conflicts without overwriting files, then preview again.',
  PLAN_MISMATCH: 'Generate and review a fresh preview before confirming its plan.',
  TARGET_MISMATCH: 'Use the target bound to the journal or investigate the interrupted merge.',
  TARGET_DRIFT: 'Investigate target changes and generate a fresh preview before proceeding.',
  TARGET_TEMP_CONFLICT: 'Inspect the conflicting temporary target entry before retrying.',
  TARGET_BUSY: 'Wait for the other target operation to finish, then retry.',
  INSUFFICIENT_SPACE: 'Free sufficient disk space and inodes before retrying.',
  MERGE_CONFLICT_RACE: 'Investigate concurrent target changes and run a fresh preview.',
  INTEGRITY: 'Verify the backup and scratch restore integrity before retrying.',
  DEADLINE_EXCEEDED: 'Retry with an appropriate deadline after checking the operation.',
  INVALID_INPUT: 'Check the CLI inputs and choose valid directories before retrying.',
});

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SUMMARY_FIELDS = ['total_staged_files', 'total_staged_bytes', 'exact_match_count', 'exact_match_bytes',
  'identical_mtime_differs_count', 'to_add_count', 'to_add_bytes', 'conflict_count', 'conflict_bytes'];
const HANDOFF_NOTICE = 'This preview is non-destructive; the browser performs no live merge or shell execution. '
  + 'The offline command requires separate authorization. Before any separately authorized live merge, '
  + 'verify the caller UID and container read permissions: new directories use 0700 and frames use 0600.';

function fail(message = 'Invalid merge preview. Generate a fresh verified preview and try again.') {
  const error = new Error(message);
  error.safeCopy = true;
  throw error;
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isDigest = value => typeof value === 'string' && HEX64.test(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isMtime = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && Number.isInteger(value);
const isPath = value => typeof value === 'string' && value.length > 0
  && !/^[a-zA-Z]:/.test(value) && !value.startsWith('/') && !value.includes('\\')
  && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
  && value.split('/').every(part => part !== '' && part !== '.' && part !== '..');

function copyConflict(item) {
  if (!isObject(item) || !isPath(item.path) || !Object.hasOwn(C14_CONFLICT_REASONS, item.reason)
      || !isCount(item.staged_size) || !isDigest(item.staged_sha256) || !validConflictShape(item)) fail();
  return Object.freeze({ path: item.path, reason: item.reason, staged_size: item.staged_size,
    staged_sha256: item.staged_sha256, target_size: item.target_size ?? null,
    target_sha256: item.target_sha256 ?? null, target_type: item.target_type ?? null,
    blocked_ancestor: item.blocked_ancestor ?? null });
}

function validConflictShape(item) {
  const noExtras = item.target_type == null && item.blocked_ancestor == null;
  if (item.reason === 'size_mismatch') return noExtras && item.target_sha256 == null
    && isCount(item.target_size) && item.target_size !== item.staged_size;
  if (item.reason === 'sha256_mismatch') return noExtras && item.target_size === item.staged_size
    && isDigest(item.target_sha256) && item.target_sha256 !== item.staged_sha256;
  if (item.reason === 'type_mismatch') return item.target_type === 'dir' && item.blocked_ancestor == null
    && item.target_size == null && item.target_sha256 == null;
  return item.target_type == null && item.target_size == null && item.target_sha256 == null
    && isPath(item.blocked_ancestor) && item.path.startsWith(`${item.blocked_ancestor}/`);
}

function claimPath(item, seenPaths) {
  if (!isObject(item) || !isPath(item.path) || seenPaths.has(item.path)) fail();
  seenPaths.add(item.path);
}

function validateFileRows(value, summary, seenPaths) {
  const hasExact = Object.hasOwn(value, 'exact_matches');
  const hasToAdd = Object.hasOwn(value, 'to_add');
  if (hasExact !== hasToAdd) fail();
  if (!hasExact) return;
  for (const [field, count, bytes] of [
    ['exact_matches', summary.exact_match_count, summary.exact_match_bytes],
    ['to_add', summary.to_add_count, summary.to_add_bytes],
  ]) {
    const rows = value[field];
    if (!Array.isArray(rows) || rows.length !== count) fail();
    let total = 0;
    let differing = 0;
    for (const item of rows) {
      claimPath(item, seenPaths);
      if (!isCount(item.size) || !isDigest(item.sha256)) fail();
      if (field === 'exact_matches') {
        if (typeof item.mtime_matches !== 'boolean') fail();
        if (!item.mtime_matches) differing++;
      } else if (!isMtime(item.mtime_ns)) fail();
      total += item.size;
    }
    if (total !== bytes || (field === 'exact_matches' && differing !== summary.identical_mtime_differs_count)) fail();
  }
}

export function buildC14MergeApplyCommand(planSha256) {
  if (!isDigest(planSha256)) fail('Invalid plan digest. Generate a fresh verified preview.');
  return `python3 -m raw_camera_backup merge-apply --scratch <SCRATCH_DIR> --target <TARGET_TIMELAPSE_DIR> --confirm-plan ${planSha256}`;
}

export function parseC14MergePreview(rawText) {
  if (typeof rawText !== 'string') fail();
  if (rawText.length > MAX_C14_PREVIEW_BYTES || new TextEncoder().encode(rawText).length > MAX_C14_PREVIEW_BYTES) {
    fail('Preview exceeds 2 MiB. Generate a smaller preview using --summary-only.');
  }
  let value;
  try {
    value = JSON.parse(rawText);
  } catch {
    fail('Invalid preview JSON. Generate a fresh verified preview and try again.');
  }
  if (isObject(value) && value.ok === false && typeof value.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(value.code)) {
    const error = new Error(C14_ERROR_COPY[value.code] || 'Check the CLI error and consult the restore documentation before retrying.');
    error.safeCopy = true;
    error.code = value.code;
    throw error;
  }
  if (!isObject(value) || value.ok !== true || value.dry_run !== true || value.hashes_verified !== true
      || typeof value.run_id !== 'string' || !HEX32.test(value.run_id)
      || typeof value.restore_id !== 'string' || !HEX32.test(value.restore_id)
      || !isDigest(value.manifest_sha256) || !isDigest(value.plan_sha256)
      || typeof value.can_apply !== 'boolean' || !isObject(value.summary)
      || !SUMMARY_FIELDS.every(field => isCount(value.summary[field])) || !Array.isArray(value.conflicts)) fail();
  const s = value.summary;
  if (s.exact_match_count + s.to_add_count + s.conflict_count !== s.total_staged_files
      || s.exact_match_bytes + s.to_add_bytes + s.conflict_bytes !== s.total_staged_bytes
      || s.identical_mtime_differs_count > s.exact_match_count
      || value.conflicts.length !== s.conflict_count || value.can_apply !== (s.conflict_count === 0)) fail();
  const seenPaths = new Set();
  validateFileRows(value, s, seenPaths);
  if (![null, 'in_progress', 'completed'].includes(value.journal_status)
      || (value.journal_status === null ? value.journal_plan_sha256 !== null : !isDigest(value.journal_plan_sha256))) fail();
  const counts = Object.fromEntries(Object.keys(C14_CONFLICT_REASONS).map(reason => [reason, 0]));
  const conflicts = [];
  let conflictBytes = 0;
  for (const item of value.conflicts) {
    claimPath(item, seenPaths);
    const conflict = copyConflict(item);
    conflictBytes += conflict.staged_size;
    counts[conflict.reason]++;
    if (conflicts.length < 100) conflicts.push(conflict);
  }
  if (conflictBytes !== s.conflict_bytes) fail();
  const conflictsByReason = Object.freeze(Object.fromEntries(Object.entries(C14_CONFLICT_REASONS)
    .map(([reason, copy]) => [reason, Object.freeze({ ...copy, count: counts[reason] })])));
  let state;
  if (value.journal_status !== null && value.journal_plan_sha256 !== value.plan_sha256) state = 'journal-mismatch';
  else if (!value.can_apply) state = 'conflicts';
  else if (value.journal_status === 'completed') state = 'completed';
  else if (value.journal_status === 'in_progress') state = 'resume';
  else state = 'ready';
  return Object.freeze({
    state, runId: value.run_id, restoreId: value.restore_id, manifestSha256: value.manifest_sha256,
    planSha256: value.plan_sha256, canApply: value.can_apply,
    summaryOnly: !Object.hasOwn(value, 'exact_matches') || !Object.hasOwn(value, 'to_add'),
    summary: Object.freeze(Object.fromEntries(SUMMARY_FIELDS.map(field => [field, s[field]]))),
    journalStatus: value.journal_status, journalPlanSha256: value.journal_plan_sha256,
    conflicts: Object.freeze(conflicts), conflictsByReason,
    cliCommand: state === 'ready' || state === 'resume' ? buildC14MergeApplyCommand(value.plan_sha256) : null,
    handoffNotice: HANDOFF_NOTICE,
  });
}
