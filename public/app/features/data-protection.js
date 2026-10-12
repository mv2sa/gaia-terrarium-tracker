'use strict';

function plural(count, singular, pluralWord = `${singular}s`) {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let scaled = value;
  let unitIndex = 0;
  while (scaled >= 1024 && unitIndex < units.length - 1) {
    scaled /= 1024;
    unitIndex += 1;
  }
  const precision = unitIndex === 0 || scaled >= 10 || Number.isInteger(scaled) ? 0 : 1;
  return `${scaled.toFixed(precision)} ${units[unitIndex]}`;
}

function sanitizeBackupDisplayPath(value) {
  if (typeof value !== 'string' || value.length === 0) return '[redacted]';
  const normalized = value.replace(/\\/g, '/');
  if (
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.startsWith('/') ||
    normalized.includes('../') ||
    normalized.includes('/..') ||
    normalized === '..'
  ) {
    return '[redacted]';
  }
  return normalized;
}

function backupExportStatusLabel(job = {}) {
  if (job.status === 'ready') return 'Ready to download';
  if (job.status === 'failed' || job.phase === 'failed') return 'Failed';
  if (job.status === 'queued' || job.phase === 'queued') return 'Queued';
  return 'Running';
}

function formatBackupExclusions(excludedRoots) {
  const items = Array.isArray(excludedRoots) ? excludedRoots : [];
  if (!items.length) return 'none reported yet';
  const visible = items.slice(0, 5).map(item => {
    const root = sanitizeBackupDisplayPath(item?.root);
    const reason = typeof item?.reason === 'string' && item.reason ? item.reason : 'excluded';
    return `${root} (${reason})`;
  });
  const suffix = items.length > visible.length ? `, +${items.length - visible.length} more` : '';
  return `${visible.join(', ')}${suffix}`;
}

function formatBackupExportJobSummary(job, options = {}) {
  if (!job || typeof job !== 'object') return 'Backup export progress\nStatus: Starting…';
  const counts = job.counts || {};
  const bytes = job.bytes || {};
  const status = backupExportStatusLabel(job);
  const phase = typeof job.phase === 'string' && job.phase ? job.phase : 'unknown';
  const filesProcessed = Math.max(0, Number(counts.files_processed) || 0);
  const filesTotal = Math.max(0, Number(counts.files_total) || 0);
  const bytesProcessed = Math.max(0, Number(bytes.processed) || 0);
  const bytesTotal = Math.max(0, Number(bytes.total) || 0);
  const archiveBytes = Math.max(0, Number(bytes.archive) || 0);
  const lines = [
    options.title || (status === 'Failed' ? 'Backup export failed' : 'Backup export progress'),
    `Status: ${status}`,
    `Phase: ${phase}`,
    `Files: ${filesProcessed} / ${filesTotal}`,
    `Data: ${formatBytes(bytesProcessed)} / ${formatBytes(bytesTotal)}`
  ];
  if (archiveBytes > 0) lines.push(`Archive: ${formatBytes(archiveBytes)}`);
  if (job.current_item) lines.push(`Current item: ${sanitizeBackupDisplayPath(job.current_item)}`);
  lines.push(`Exclusions: ${formatBackupExclusions(job.excluded_roots)}`);
  if (Number.isFinite(Number(job.elapsed_ms))) {
    lines.push(`Elapsed: ${(Number(job.elapsed_ms) / 1000).toFixed(1)}s`);
  }
  if (job.error?.message) lines.push(`Error: ${job.error.message}`);
  if (status === 'Failed') {
    lines.push('Action: Try Download Backup again. If it fails again, download diagnostics or check server logs.');
  } else if (status === 'Ready to download') {
    lines.push('Download will start automatically.');
  }
  return lines.join('\n');
}

function formatRestorePreviewSummary(data) {
  if (!data || typeof data !== 'object') return 'No restore preview run yet.';
  const archive = data.archive || {};
  const terrariums = Array.isArray(data.terrariums) ? data.terrariums : [];
  const files = Array.isArray(data.files) ? data.files : [];
  const auth = Array.isArray(data.auth_exclusions) ? data.auth_exclusions : [];
  const room = Array.isArray(data.room_reference) ? data.room_reference : [];
  const legacy = Array.isArray(data.legacy_path_candidates) ? data.legacy_path_candidates : [];
  const audit = data.restore_audit && typeof data.restore_audit === 'object' ? data.restore_audit : null;
  const byAction = files.reduce((acc, file) => {
    const action = file.action || 'unknown';
    acc[action] = (acc[action] || 0) + 1;
    return acc;
  }, {});
  const lines = [
    'Restore preview summary',
    `Archive: ${plural(Number(archive.files) || files.length, 'file')} across ${plural(Number(archive.entries) || 0, 'ZIP entry', 'ZIP entries')}.`,
    `Terrariums: ${terrariums.length ? terrariums.map(t => `${t.name || t.id} (${t.action || 'unknown'})`).join(', ') : 'none in manifest'}.`,
    `File actions: ${Object.keys(byAction).length ? Object.entries(byAction).map(([action, count]) => `${action}: ${count}`).join(', ') : 'none'}.`,
    `Auth/secret exclusions: ${auth.length ? auth.join(', ') : 'none'}.`,
    `Room Reference changes: ${room.length ? room.map(item => item.name || item.id).join(', ') : 'none'}.`,
    `Legacy path corrections: ${legacy.length ? plural(legacy.length, 'candidate') : 'none'}.`,
    `Checksum verification: ${data.checksum_verified ? 'passed' : 'not complete'}.`,
    '',
    'Additive mode creates only non-conflicting data and refuses existing terrarium/file conflicts.',
    'Explicit overwrite may replace conflicting files after confirmation; auth data and setup tokens remain excluded.'
  ];
  if (audit) {
    lines.splice(8, 0,
      `Restored data: ${plural(Number(audit.terrarium_count) || 0, 'terrarium')}, ${plural(Number(audit.observation_count) || 0, 'observation')}, ${plural(Number(audit.report_count) || 0, 'report')}, ${plural(Number(audit.uploaded_image_count) || 0, 'uploaded image')}, ${plural(Number(audit.sensor_history_day_count) || 0, 'sensor-history day')}.`,
      `Restored date span: ${audit.earliest_restored_date && audit.latest_restored_date ? `${audit.earliest_restored_date} to ${audit.latest_restored_date}` : 'none detected'}.`,
      audit.view_latest_data_date ? `Action: View latest restored data (${audit.view_latest_data_date}).` : 'Action: Dashboard opened on today.'
    );
  }
  return lines.join('\n');
}

// ─── Evergreen EV-02 Phase 3: protected legacy-profile export/restore keeper copy ───────────
// Kept alongside the existing normal-backup formatters above because both describe the same
// Backup & Restore surface; the protected archive is a separate manifest-v2 scope (never a
// widened v1 export) so its own exclusions/labels are exact and distinct from the v1 formatters.

const MEDIA_SLOT_LABELS = { profile: 'Profile', head: 'Head', body: 'Body', side: 'Side' };

function mediaSlotLabel(slot) {
  return MEDIA_SLOT_LABELS[slot] || 'Reference';
}

function mediaSlotFromMediaId(mediaId) {
  const match = /^resident-reference:(profile|head|body|side)$/.exec(String(mediaId || ''));
  return match ? match[1] : null;
}

// Exact fixed exclusion list the server always reports for a protected resident archive
// (lib/protected-resident-manifest.js EXCLUSIONS). Never widened/narrowed client-side.
const PROTECTED_EXPORT_EXCLUSIONS = Object.freeze([
  'auth', 'account-attribution', 'care-profiles', 'pending-candidates', 'observations', 'external-camera-frames'
]);

function protectedExportDisclosureMessage() {
  return 'Review what this protected export includes before creating it. This cannot be undone once you download and share the file.';
}

// Structured sections for the shared system dialog's scrollable review body
// (`showConfirmDialog({ sections, scrollable: true, acknowledge })`). Every required disclosure
// point from the EV-02 UX contract gets its own heading so a keeper can scan it, not just read
// one long paragraph.
function protectedExportDisclosureSections() {
  return [
    {
      heading: 'What this archive contains',
      body: 'The story, highlights, and the identity-reference media you selected just now go into this archive. Nothing else about this resident, and nothing about any other resident, is included.'
    },
    {
      heading: 'This archive is not encrypted',
      body: 'Gaia Terrarium Tracker does not encrypt this archive. Anyone who has the file can open and view its contents, so store and share it carefully.'
    },
    {
      heading: 'What stays excluded',
      body: `This archive never includes: ${PROTECTED_EXPORT_EXCLUSIONS.join(', ')}. Care profiles and observations stay excluded even though they exist elsewhere in a normal backup.`
    },
    {
      heading: 'Story and highlights are keeper-entered',
      body: 'The story and highlights are factual notes you wrote yourself. Nothing here is generated automatically, inferred, or a memorial created by the app.'
    },
    {
      heading: 'Your normal backup is unaffected',
      body: 'Download Backup keeps working exactly the same way. This protected export is a separate, additional archive scoped to one archived resident.'
    }
  ];
}

function protectedExportAcknowledgeLabel() {
  return 'I understand this archive is private, may not be encrypted, and anyone with the file can view its contents.';
}

function formatProtectedOmissions(omissions) {
  const items = Array.isArray(omissions) ? omissions : [];
  if (!items.length) return 'None. Every selected photo was included.';
  return items
    .map(item => `${mediaSlotLabel(mediaSlotFromMediaId(item.media_id))} (selected photo was missing, so it was skipped)`)
    .join(', ');
}

function formatProtectedExportJobSummary(job, options = {}) {
  const base = formatBackupExportJobSummary(job, options);
  if (job?.status !== 'ready') return base;
  return `${base}\nSelected media: ${formatProtectedOmissions(job.omissions)}`;
}

function protectedRestoreActionLabel(action) {
  if (action === 'add_archived_resident') return 'Add this archived resident to the terrarium\u2019s history';
  if (action === 'profile_media_only') return 'Add the profile/media to the matching archived resident already here';
  return 'No change';
}

function protectedRestoreProfileActionLabel(action) {
  return action === 'write' ? 'Add the legacy profile' : 'No change (profile already matches)';
}

function protectedRestoreMediaActionLabel(action) {
  return action === 'write' ? 'Add this photo' : 'No change (already present)';
}

function formatProtectedRestorePreviewSummary(preview) {
  if (!preview || typeof preview !== 'object') return 'No protected restore preview yet.';
  const subject = preview.subject || {};
  const mediaActions = Array.isArray(preview.media_actions) ? preview.media_actions : [];
  const lines = [
    'Protected restore preview',
    `Terrarium: ${subject.terrarium_id || 'unknown'}`,
    `Archived resident: ${subject.resident_id || 'unknown'}`,
    `This restore will: ${protectedRestoreActionLabel(preview.action)}.`,
    `Legacy profile: ${protectedRestoreProfileActionLabel(preview.profile_action)}.`,
    `Selected media: ${mediaActions.length
      ? mediaActions.map(item => `${mediaSlotLabel(item.slot)} \u2013 ${protectedRestoreMediaActionLabel(item.action)}`).join(', ')
      : 'none selected for this archive'}.`,
    `Omissions in the archive itself: ${formatProtectedOmissions(preview.omissions)}`,
    `Excluded from this archive: ${(preview.exclusions || PROTECTED_EXPORT_EXCLUSIONS).join(', ')}.`,
    `Chronology check: ${preview.derived_index_verified ? 'the readable chronology matches its source data' : 'could not be verified'}.`,
    '',
    'This restore only writes into a terrarium that already exists with an exact ID match \u2014 it never creates or remaps one. It never touches auth, accounts, or consent, and never changes the current active resident or enclosure targets. Care profiles stay excluded from this archive and remain historical, not restored or re-activated.',
    `Archive confirmation code: ${preview.confirmation_hash || 'unavailable'}`
  ];
  return lines.join('\n');
}

// Translates the durable job's internal recovery checkpoint phase (lib/restore-protected-apply.js)
// into stable, non-technical keeper wording. Never surfaces the raw phase token, a plan hash, or
// any host path.
function protectedRestoreCheckpointPhaseLabel(phase) {
  if (typeof phase !== 'string' || !phase) return 'Starting the restore.';
  if (phase === 'publication') return 'Finishing up.';
  if (phase === 'baseline') return 'Enclosure baseline restored.';
  if (phase === 'baseline:marker') return 'Preparing to update the enclosure baseline.';
  if (phase === 'baseline:json') return 'Restoring the enclosure baseline.';
  if (phase === 'baseline:markdown') return 'Updating the enclosure baseline summary.';
  if (phase === 'profile') return 'Legacy profile restored.';
  if (phase === 'profile:started') return 'Restoring the legacy profile.';
  const media = /^media:(profile|head|body|side)(:started)?$/.exec(phase);
  if (media) return media[2] ? `Restoring the ${mediaSlotLabel(media[1]).toLowerCase()} photo.` : `${mediaSlotLabel(media[1])} photo restored.`;
  if (phase === 'rollback:baseline') return 'Enclosure baseline rolled back.';
  if (/^rollback:baseline:/.test(phase)) return 'Rolling back the enclosure baseline.';
  if (phase === 'rollback:profile') return 'Rolling back the legacy profile.';
  const rollbackMedia = /^rollback:media:(profile|head|body|side)$/.exec(phase);
  if (rollbackMedia) return `Rolling back the ${mediaSlotLabel(rollbackMedia[1]).toLowerCase()} photo.`;
  return 'Working on the restore.';
}

export {
  formatBytes,
  sanitizeBackupDisplayPath,
  backupExportStatusLabel,
  formatBackupExclusions,
  formatBackupExportJobSummary,
  formatRestorePreviewSummary,
  mediaSlotLabel,
  PROTECTED_EXPORT_EXCLUSIONS,
  protectedExportDisclosureMessage,
  protectedExportDisclosureSections,
  protectedExportAcknowledgeLabel,
  formatProtectedOmissions,
  formatProtectedExportJobSummary,
  protectedRestoreActionLabel,
  protectedRestoreProfileActionLabel,
  protectedRestoreMediaActionLabel,
  formatProtectedRestorePreviewSummary,
  protectedRestoreCheckpointPhaseLabel
};
