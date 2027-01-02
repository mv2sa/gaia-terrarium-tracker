import { escapeHtml, escapeAttr } from '../../domain/html-escape.js';
import { formatBytes, formatRestorePreviewSummary } from '../data-protection.js';
import { authorityChoiceHelp, authoritySelectionSummary, dormantPreviewLines, validateDormantPreview } from './sensor-authority-view.js';

const CATEGORY_LABELS = Object.freeze({
  core: 'Enclosure records', observations: 'Observations', reports: 'Historical reports',
  uploads: 'Uploaded photos', sensor_cache: 'Sensor cache', sensor_authority: 'Canonical sensor history'
});
const CATEGORY_HELP = Object.freeze({
  core: 'Settings, measurements, care profiles and resident reference photos, even if uploads are off.',
  observations: 'Daily logs, including caretaker and resident notes. Classified pending sightings excluded.',
  reports: 'Original reports only. Nothing is regenerated.',
  uploads: 'Includes uploads from enclosures without cameras.',
  sensor_cache: 'Local readings only, not canonical history.'
});

export const UNVERIFIED_CHOICES = 'Backup choices could not be verified. Retry before creating an archive.';

export function validateOptions(data) {
  const unique = list => new Set(list.map(item => item?.id)).size === list.length;
  const ids = Object.keys(CATEGORY_LABELS);
  if (data?.format_version !== 2 || !Array.isArray(data.terrariums) || !unique(data.terrariums)
    || data.terrariums.some(t => !t || typeof t.id !== 'string' || !t.id || typeof t.name !== 'string' || typeof t.role !== 'string')
    || !Array.isArray(data.categories) || data.categories.length !== ids.length || !unique(data.categories)
    || data.categories.some(c => !c || !ids.includes(c.id) || typeof c.available !== 'boolean'
      || typeof c.mandatory !== 'boolean' || typeof c.selected_by_default !== 'boolean')
    || !data.categories.some(c => c.id === 'core' && c.available && c.mandatory)
    || !data.limits || ['max_entries', 'max_entry_bytes', 'max_total_bytes'].some(key => !Number.isSafeInteger(data.limits[key]) || data.limits[key] <= 0)) {
    throw new Error(UNVERIFIED_CHOICES);
  }
  return data;
}

export function renderChoices(el, model) {
  const { metadata, terrariums, categories } = model;
  el.enclosures.closest('.backup-choice-group').hidden = !metadata.terrariums.length;
  el.enclosures.innerHTML = metadata.terrariums.map((t, index) => `<label class="backup-choice" for="backup-enclosure-${index}">
    <input id="backup-enclosure-${index}" type="checkbox" data-backup-terrarium="${escapeAttr(t.id)}" ${terrariums.has(t.id) ? 'checked' : ''}>
    <span><strong>${escapeHtml(t.name)}</strong>${t.role === 'reference' || t.role === 'ambient' ? '<small>Room Reference · ambient records</small>' : ''}</span>
  </label>`).join('');
  el.categories.innerHTML = metadata.categories.map(c => `<label class="backup-choice ${!c.available ? 'backup-choice-unavailable' : ''}" for="backup-category-${escapeAttr(c.id)}">
    <input id="backup-category-${escapeAttr(c.id)}" type="checkbox" data-backup-category="${escapeAttr(c.id)}" aria-labelledby="backup-category-label-${escapeAttr(c.id)}" aria-describedby="backup-category-help-${escapeAttr(c.id)}" ${categories.has(c.id) ? 'checked' : ''} ${c.mandatory || !c.available ? 'disabled' : ''}>
    <span><strong id="backup-category-label-${escapeAttr(c.id)}">${CATEGORY_LABELS[c.id]}</strong><small id="backup-category-help-${escapeAttr(c.id)}">${c.id === 'sensor_authority' ? authorityChoiceHelp(c) : CATEGORY_HELP[c.id]}</small></span>
    ${c.mandatory || !c.available || c.id === 'sensor_authority' ? `<span class="backup-choice-tag">${c.mandatory ? 'Required' : !c.available ? 'Unavailable' : 'Full installation'}</span>` : ''}
  </label>`).join('');
  el.limits.textContent = `Archive limits: ${metadata.limits.max_entries.toLocaleString()} ZIP entries, ${formatBytes(metadata.limits.max_entry_bytes)} per file and ${formatBytes(metadata.limits.max_total_bytes)} total uncompressed data. Larger collections need separate archives.`;
}

export function selectionSummary(model) {
  if (!model.metadata?.terrariums.length) return '';
  const selected = model.terrariums.size;
  const authority = authoritySelectionSummary(model);
  if (!selected) return `Select at least one enclosure or reference zone to continue.${authority}`;
  const omitted = model.metadata.categories.filter(c => c.available && !model.categories.has(c.id)).map(c => CATEGORY_LABELS[c.id]);
  const zones = model.metadata.terrariums.length - selected;
  return `${selected} of ${model.metadata.terrariums.length} enclosures / reference zones selected. Enclosure records are always included.${zones ? ` ${zones} unselected ${zones === 1 ? 'zone is' : 'zones are'} excluded.` : ''}${omitted.length ? ` Not selected: ${omitted.join(', ')}.` : ''}${authority}`;
}

function unclassifiedCount(counts) {
  return ['oversize', 'invalid_utf8', 'unparseable'].reduce((total, key) => total + (Number.isSafeInteger(counts?.[key]) && counts[key] > 0 ? counts[key] : 0), 0);
}

function countRows(files) {
  return (files || []).reduce((total, file) => total + unclassifiedCount(file.candidate_filter?.unclassified), 0);
}

export function coverageLines(data = {}) {
  const lines = [];
  if (data.selection) {
    lines.push(`Selected zones: ${(data.selection.terrariums || []).join(', ') || 'none'}.`);
    lines.push(`Selected categories: ${(data.selection.categories || []).map(id => CATEGORY_LABELS[id] || id).join(', ')}.`);
  }
  if (Array.isArray(data.categories)) lines.push(`Category coverage: ${data.categories.map(c => `${CATEGORY_LABELS[c.id] || c.id}: ${c.status}`).join('; ')}.`);
  if (Array.isArray(data.exclusions_summary) && data.exclusions_summary.length) lines.push(`Exclusions: ${data.exclusions_summary.map(e => `${e.reason}: ${e.count}`).join('; ')}.`);
  if (Array.isArray(data.omissions) && data.omissions.length) {
    const counts = new Map();
    data.omissions.forEach(item => counts.set(item.reason, (counts.get(item.reason) || 0) + 1));
    lines.push(`Archive notices: ${[...counts].map(([reason, count]) => `${reason}: ${count}`).join('; ')}.`);
  }
  const unclassified = data.unclassified_counts
    ? unclassifiedCount(data.unclassified_counts)
    : countRows(data.files);
  if (unclassified) lines.push(`${unclassified} rows could not be classified and were kept as-is; they may include pending candidates.`);
  return lines;
}

export function exportProgress(job, downloaded = false) {
  const phases = { queued: 'Queued', scanning: 'Checking selected records', hashing: 'Preparing checksums', archiving: 'Creating ZIP', ready: 'Ready to download', failed: 'Export failed' };
  const lines = [phases[job.phase] || 'Preparing backup'];
  if (job.counts?.files_total) lines.push(`${job.counts.files_processed || 0} / ${job.counts.files_total} files prepared`);
  const isManagedEncrypted = job?.encryption?.mode === 'managed-key';
  if (job.status === 'ready') {
    lines.push(...coverageLines(job));
    lines.push(isManagedEncrypted ? 'Encryption: managed key.' : 'Encryption: unencrypted ZIP.');
  }
  if (downloaded) {
    lines.push(isManagedEncrypted
      ? 'Download started. Encrypted with the selected managed key. Keep its separate recovery file available for restore.'
      : 'Download started. This archive is unencrypted; anyone with the ZIP can read it. Store it securely.');
  }
  return lines.join('\n');
}

export function limitFailureSummary(details, metadata, selectedCategories = []) {
  const lines = [new Set(selectedCategories).has('sensor_authority')
    ? 'This selection exceeds the archive limits. Leave out photos, reports or sensor cache, or create separate backups. Canonical sensor history requires every enclosure and reference zone, with core records included; deselect canonical sensor history before choosing fewer zones. No archive was downloaded.'
    : 'This selection exceeds the archive limits. Select fewer enclosures or leave out photos, reports or sensor cache, then create separate backups. No archive was downloaded.'];
  const positive = value => Number.isSafeInteger(value) && value > 0;
  if (positive(details?.total_bytes)) lines.push(`Selected data: ${formatBytes(details.total_bytes)} uncompressed.`);
  for (const [id, bytes] of Object.entries(details?.category_totals || {})) {
    if (CATEGORY_LABELS[id] && positive(bytes)) lines.push(`${CATEGORY_LABELS[id]}: ${formatBytes(bytes)}.`);
  }
  for (const [id, bytes] of Object.entries(details?.terrarium_totals || {})) {
    const enclosure = metadata?.terrariums.find(t => t.id === id);
    if (enclosure && positive(bytes)) lines.push(`${enclosure.name}: ${formatBytes(bytes)}.`);
  }
  return lines.join('\n');
}

export function stagedRestoreSummary(preview) {
  if (preview.archive_scope === 'keeper_continuity') return `Keeper continuity archive\nHistorical keeper attribution only. No accounts, access, roles or credentials are restored.\n${preview.additions} additions; ${preview.no_ops} already present; ${preview.conflicting_ids?.length || 0} conflicts.`;
  const base = formatRestorePreviewSummary(preview);
  const coverage = preview.archive_scope === 'selective' ? ['Selective backup · format 2', ...coverageLines(preview)] : [];
  return [...dormantPreviewLines(preview), ...coverage, base, 'Each file is written atomically; the registry is updated last. An interruption can leave earlier files restored. Resume continues the same staged archive; there is no whole-restore rollback.'].join('\n');
}

export function validateStagedPreview(preview) {
  if (!preview || typeof preview !== 'object') throw new Error('Restore preview is unavailable. Refresh status before applying.');
  if (preview.archive_scope === 'protected_resident_profile') return preview;
  if (preview.archive_scope === 'keeper_continuity') {
    if (![preview.event_count, preview.additions, preview.no_ops].every(value => Number.isSafeInteger(value) && value >= 0) || !Array.isArray(preview.conflicting_ids)) throw new Error('Keeper continuity preview could not be verified.');
    return preview;
  }
  if (preview.checksum_verified !== true || !Array.isArray(preview.files) || !Array.isArray(preview.terrariums)
    || preview.files.some(file => !file || typeof file.action !== 'string')
    || preview.terrariums.some(t => !t || typeof t.id !== 'string' || !t.id)
    || (preview.archive_scope && preview.archive_scope !== 'selective')) throw new Error('Restore checksum and scope verification is incomplete. Nothing was applied.');
  if (preview.archive_scope === 'selective' && (!Array.isArray(preview.selection?.terrariums) || !Array.isArray(preview.selection?.categories) || !Array.isArray(preview.categories))) throw new Error('Selective archive coverage could not be verified.');
  validateDormantPreview(preview);
  return preview;
}
