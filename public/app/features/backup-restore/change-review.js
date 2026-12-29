import { sanitizeBackupDisplayPath } from '../data-protection.js';
import { summarizeRestoreConflicts } from './restore-session.js';

const ledgerLabels = {
  identical: 'Identical log · keep local bytes',
  local_append: 'Extra local entries after the backup · blocked',
  divergent: 'Different log history · blocked'
};

function scopedPath(file) {
  const path = sanitizeBackupDisplayPath(file.path);
  return /^notes\/[a-zA-Z0-9_-]+\/[^\\\p{C}]+$/u.test(path) ? path : null;
}

function logBlocked(file) {
  return /\.jsonl$/i.test(file.path) && file.ledger !== 'identical';
}

function conflicts(preview) {
  return (preview?.files || []).filter(file => file.action === 'replace_conflict');
}

export function restoreBlock(preview, mode, interrupted) {
  if (!preview || preview.archive_scope === 'keeper_continuity') return '';
  if (preview.authorization_changed) {
    return 'Care records, a baseline or a day log changed since the first review. Cancel this staged restore and upload the ZIP again to start a new review.';
  }
  const replacements = conflicts(preview);
  if (preview.terrariums.some(zone => zone.role_conflict) ||
      preview.files.some(file => file.auth_protected || file.target_unverified) ||
      replacements.some(file => !scopedPath(file))) {
    return 'This restore cannot proceed. Resolve the role or file conflict, then review the archive again.';
  }
  if (replacements.some(logBlocked)) {
    return 'Neither mode can replace a different local log. Preserve your current data and reconcile the listed files separately, or restore to a fresh installation.';
  }
  if (!interrupted && mode === 'additive' && (preview.terrariums.some(zone => zone.action === 'conflict') ||
      replacements.some(file => !(/\.jsonl$/i.test(file.path) && file.ledger === 'identical')))) {
    return 'Additive cannot apply these conflicts. Review Explicit overwrite or cancel the staged restore.';
  }
  return '';
}

function replacementLines(preview) {
  return conflicts(preview).map(file => {
    const path = scopedPath(file);
    if (!path || file.auth_protected) return 'Blocked · file unavailable for review';
    const state = file.target_unverified ? 'Cannot verify file · blocked'
      : logBlocked(file) ? (file.ledger === 'local_append' ? ledgerLabels.local_append : ledgerLabels.divergent)
        : file.ledger === 'identical' ? ledgerLabels.identical : 'Replace on overwrite';
    const category = file.category || path.split('/').at(-2);
    return `${state} · ${category} · ${path}`;
  });
}

export function renderRestoreConflicts(doc, container, previewData, errorDetails) {
  if (!container) return;
  const summary = summarizeRestoreConflicts(previewData || {}, errorDetails || {});
  if (!summary.hasConflicts) {
    container.replaceChildren();
    container.hidden = true;
    return;
  }
  container.replaceChildren();
  const heading = doc.createElement('strong');
  heading.className = 'restore-conflicts-heading';
  heading.textContent = 'Conflicts detected in this restore';
  const list = doc.createElement('ul');
  list.className = 'restore-conflicts-list';
  const addRow = (label, detail) => {
    const li = doc.createElement('li');
    li.className = 'restore-conflict-row';
    const badge = doc.createElement('span');
    badge.className = 'setup-check-badge warning';
    badge.textContent = label;
    const text = doc.createElement('span');
    text.textContent = detail;
    li.append(badge, text);
    list.appendChild(li);
  };
  if (summary.terrariumConflicts.length) {
    addRow(`${summary.terrariumConflicts.length} enclosure conflict${summary.terrariumConflicts.length === 1 ? '' : 's'}`,
      `Enclosure IDs to review: ${summary.terrariumConflicts.join(', ')}.`);
  }
  if (summary.fileConflictCount > 0) {
    addRow(`${summary.fileConflictCount} file conflict${summary.fileConflictCount === 1 ? '' : 's'}`,
      'Overwrite can remove records added after this backup. Review the affected dates and files before continuing.');
    for (const line of replacementLines(previewData)) {
      const li = doc.createElement('li');
      li.className = 'restore-conflict-row';
      li.textContent = line;
      list.appendChild(li);
    }
  }
  if (summary.roomReferenceConflicts.length) {
    addRow('Room Reference conflict', `Existing ambient/reference zone: ${summary.roomReferenceConflicts.join(', ')}.`);
  }
  if (summary.hasRoleConflict || summary.roleConflicts.length) {
    addRow('Enclosure role conflict', `Role mismatch cannot be silently overwritten: ${summary.roleConflicts.join(', ') || 'role mismatch'}.`);
  }
  if (summary.archiveScope === 'keeper_continuity' && summary.totalFiles === 0) {
    addRow('Continuity conflict', 'Conflicting continuity record IDs were reported and cannot be overwritten.');
  }
  container.append(heading, list);
  container.hidden = false;
}

export function restoreConsequences(preview, mode) {
  const zones = (preview?.terrariums || []).map(zone =>
    `${zone.name || zone.id} (${zone.id}, ${zone.role === 'reference' ? 'Room Reference' : 'enclosure'})`).join(', ');
  const lines = mode === 'overwrite'
    ? ['Explicit overwrite can remove records added after this backup. Back up current data first.',
      ...replacementLines(preview)]
    : ['Additive restore refuses existing enclosure or file conflicts.'];
  if (zones) lines.push(`Affected enclosures / reference zones: ${zones}.`);
  lines.push('Unselected data stays untouched. Each file is atomic, not the whole restore. An interruption can leave files applied; cancellation does not undo them.');
  return lines.join('\n');
}
