import { computeCompleteMapProbes, requiresRemoveAllConfirmation, terrariumDisplayName, validateDraftRows } from './sensor-assignment.js';

function connectionDiff(active = [], draft = []) {
  const desired = new Map(draft.map(row => [`${row.terrarium}\0${row.label}`, row]));
  const unchanged = [], channelChanged = [], removed = [];
  active.forEach(probe => {
    const next = desired.get(`${probe.terrarium}\0${probe.label}`);
    if (!next) removed.push({ terrarium: probe.terrarium, label: probe.label, channel: probe.channel });
    else if (next.channel === probe.channel) unchanged.push({ terrarium: probe.terrarium, label: probe.label, channel: probe.channel });
    else channelChanged.push({ terrarium: probe.terrarium, label: probe.label, oldChannel: probe.channel, channel: next.channel });
  });
  return { unchanged, channelChanged, removed };
}

function genericDiff(active, draft) {
  const matched = new Set(), added = [], identityChanged = [], channelChanged = [], unchanged = [];
  draft.forEach(next => {
    const old = active.find((p, i) => !matched.has(i) && p.channel === next.originalChannel && p.terrarium === next.originalTerrarium && p.label === next.originalLabel);
    if (!old) { added.push(next); return; }
    matched.add(active.indexOf(old));
    if (old.terrarium !== next.terrarium || old.label !== next.label) identityChanged.push({ ...next, oldTerrarium: old.terrarium, oldLabel: old.label });
    if (old.channel !== next.channel) channelChanged.push({ ...next, oldChannel: old.channel });
    if (old.channel === next.channel && old.terrarium === next.terrarium && old.label === next.label) unchanged.push(next);
  });
  const removed = active.filter((_, i) => !matched.has(i));
  return { unchanged, channelChanged, removed, added, identityChanged };
}

export function buildAssignmentReviewModel({ heaterProbes = [], editableActiveProbes = [], draftRows = [], terrariumsRegistry = [], referenceZoneId = 'ambient', removeAllConfirmed = false, logical = true } = {}) {
  const validation = validateDraftRows(draftRows, { heaterProbes, terrariumsRegistry, referenceZoneId });
  const diff = logical ? connectionDiff(editableActiveProbes, draftRows) : genericDiff(editableActiveProbes, draftRows);
  const completeMapProbes = computeCompleteMapProbes({ heaterProbes, draftRows });
  const needsRemoveAll = requiresRemoveAllConfirmation({ activeProbesTotal: heaterProbes.length + editableActiveProbes.length, completeMapProbes });
  return {
    validation, ...diff, completeMapProbes, logical,
    requiresRemoveAllConfirmation: needsRemoveAll, removeAllConfirmed,
    blocked: !validation.valid || (needsRemoveAll && !removeAllConfirmed)
  };
}

function row(entry, note, terrariums, escapeHtml) {
  return `<div class="sensor-canary-row"><span class="sensor-canary-channel">Channel ${entry.channel}</span><span class="sensor-canary-scope">${terrariumDisplayName(entry.terrarium, terrariums, escapeHtml)} — ${escapeHtml(entry.label)}</span><span class="sensor-canary-note">${note}</span></div>`;
}

export function assignmentReviewHtml(review, { terrariumsRegistry = [], escapeHtml = String } = {}) {
  const changes = review.channelChanged.map(entry => row(entry, review.logical ? `Channel ${entry.oldChannel} to ${entry.channel} — same series continues` : `Channel changed from ${entry.oldChannel} to ${entry.channel}`, terrariumsRegistry, escapeHtml)).join('');
  const removals = review.removed.map(entry => row(entry, 'Assignment removed — history preserved', terrariumsRegistry, escapeHtml)).join('');
  const additions = review.added?.map(entry => row(entry, 'Assignment added', terrariumsRegistry, escapeHtml)).join('') || '';
  const identities = review.identityChanged?.map(entry => row(entry, `${terrariumDisplayName(entry.oldTerrarium, terrariumsRegistry, escapeHtml)} — ${escapeHtml(entry.oldLabel)} → ${terrariumDisplayName(entry.terrarium, terrariumsRegistry, escapeHtml)} — ${escapeHtml(entry.label)}`, terrariumsRegistry, escapeHtml)).join('') || '';
  const removeAll = review.requiresRemoveAllConfirmation ? `<label class="form-check sensor-assignment-remove-all"><input type="checkbox" data-assignment-role="remove-all-confirm"${review.removeAllConfirmed ? ' checked' : ''}><span>I understand this removes every assignment on this node. Existing history is preserved.</span></label>` : '';
  const generic = !review.logical;
  return `<div class="sensor-canary-panel" role="region" aria-label="Review ${generic ? 'assignment' : 'connection'} changes"><p class="section-desc">${generic ? 'Review every assignment change before saving the complete sensor map.' : 'Only connection changes and removals can be saved here. New sensors and reassignments use their own focused review.'}</p>${additions ? `<p class="sensor-canary-label">Added</p>${additions}` : ''}${identities ? `<p class="sensor-canary-label">Identity changes</p>${identities}` : ''}${changes ? `<p class="sensor-canary-label">Connection changes</p>${changes}` : ''}${removals ? `<p class="sensor-canary-label">Removed</p>${removals}` : ''}${!additions && !identities && !changes && !removals ? '<p class="section-desc">No assignment changes to review.</p>' : ''}${removeAll}<div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="review-back">Back to edit</button><button type="button" class="btn primary" data-assignment-action="confirm-save"${review.blocked ? ' disabled' : ''}>Confirm &amp; request save</button></div></div>`;
}
