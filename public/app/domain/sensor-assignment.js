import { channelOptionsHtml } from './sensor-logical-series.js';

export { pendingAssignmentHtml } from './sensor-assignment-pending.js';
export { attachLogicalSeriesToMaps, buildFirstAssignmentRequest, buildReassignRequest, buildRenameRequest, logicalActionPanelHtml, validLogicalText } from './sensor-logical-series.js';

const buildSensorScanSnapshot = (channels = []) => Object.fromEntries(channels.map(c => [c.channel, { terrarium: c.terrarium || '', label: c.label || '' }]));

const selectAssignmentRows = (channels = []) => channels.filter(c => c.detected || c.terrarium);

const describeMissingSensors = (rows = []) => {
  const missing = rows.filter(c => !c.detected);
  return { missing, count: missing.length, plural: missing.length > 1 };
};

function sensorFaultBannerHtml(rows = []) {
  const { count, plural } = describeMissingSensors(rows);
  if (!count) return '';
  return `<div class="sensor-fault-banner" role="alert">
        <strong><span class="icon ph ph-warning" aria-hidden="true"></span> ${count} sensor${plural ? 's' : ''} missing or failed</strong>
        <span>${plural ? 'These probes were' : 'This probe was'} assigned but ${plural ? 'are' : 'is'} no longer responding on the hub — the sensor was unplugged or has failed.
        Re-seat or replace the ${plural ? 'sensors' : 'sensor'} to restore ${plural ? 'them' : 'it'} automatically, or use <em>Remove probe</em> to clear the assignment.</span>
      </div>`;
}

function terrariumOptionsHtml(terrariumsRegistry = [], assigned = '', escapeHtml = String) {
  const realOptions = terrariumsRegistry.filter(t => t.role !== 'reference').map(t =>
    `<option value="${escapeHtml(t.id)}"${t.id === assigned ? ' selected' : ''}>${escapeHtml(t.name || t.id)}</option>`).join('');
  const refSelected = assigned === 'ambient' ? ' selected' : '';
  return '<option value="">— Unassigned —</option>' + realOptions +
    `<option value="ambient"${refSelected}>🌡️ Room Reference (ambient)</option>`;
}
const field=(a,b)=>`<label>${a}${b}</label>`;

export function sensorRemoveButtonHtml(channel) {
  const index = typeof channel === 'string' && /^\d+$/.test(channel) ? Number(channel) : channel;
  if (!CHANNEL_OPTIONS.includes(index)) return '';
  return `<button type="button" class="btn danger small sensor-probe-remove" onclick="removeSensorProbe(${index})">Remove probe</button>`;
}

function sensorProbeRowHtml(channel, terrariumsRegistry = [], escapeHtml = String) {
  const assigned = channel.terrarium || '';
  const isMissing = !channel.detected; // assigned but no live probe on this channel
  const options = terrariumOptionsHtml(terrariumsRegistry, assigned, escapeHtml);
  const faultControls = isMissing
    ? `<span class="sensor-probe-status missing"><span class="icon ph ph-warning" aria-hidden="true"></span> Missing / failed</span>
         ${sensorRemoveButtonHtml(channel.channel)}`
    : '';
  return `
      <div class="sensor-probe-row${isMissing ? ' missing' : ''}" data-channel="${channel.channel}" data-original-label="${escapeHtml(channel.label || '')}">
        <span class="sensor-probe-channel">Channel ${channel.channel}</span>
        ${field('Terrarium', `<select class="custom-select sensor-probe-terrarium">${options}</select>`)}
        ${field('Label', `<input type="text" class="sensor-probe-label" maxlength="40" data-preserve-whitespace="true" data-sensor-identity="true" value="${escapeHtml(channel.label || '')}">`)}
        ${faultControls}
      </div>`;
}

function sensorAssignmentBodyHtml(channels = [], terrariumsRegistry = [], escapeHtml = String) {
  const rows = selectAssignmentRows(channels);
  if (!rows.length) return null;
  const banner = sensorFaultBannerHtml(rows);
  const rowsHtml = rows.map(c => sensorProbeRowHtml(c, terrariumsRegistry, escapeHtml)).join('');
  return banner + rowsHtml;
}

const collectAssignedProbes = (rowsData = []) => rowsData.filter(r => r.terrarium).map(r => ({
  channel: Number(r.channel),
  terrarium: r.terrarium,
  label: r.originalLabel !== undefined && r.label === r.originalLabel ? r.label : String(r.label || '').trim()
}));

function computeHistoryReuseConflicts(normalizedProbes = [], snapshotByChannel = {}) {
  return normalizedProbes.filter(np => {
    if (!np.has_history) return false;
    const prev = snapshotByChannel[np.channel];
    const unchanged = prev && prev.terrarium === np.terrarium && prev.label === np.label;
    return !unchanged;
  });
}

function formatHistoryConflictsList(conflicts = []) {
  return conflicts.map(c => {
    const when = c.last ? `, last reading ${new Date(c.last).toLocaleString()}` : '';
    return `\u2022 \u201C${c.label}\u201D in ${c.terrarium} \u2014 existing history${when}`;
  }).join('\n');
}

const HEATER_SCOPE_LABEL = 'heater';

const isV8SensorMapResponse = payload => Array.isArray(payload);

const isValidCanaryNodeMap = map => !!map && typeof map === 'object'
  && typeof map.node_id === 'string' && !!map.node_id
  && typeof map.node_version === 'string' && !!map.node_version
  && Array.isArray(map.probes);

const selectValidCanaryNodeMaps = maps => Array.isArray(maps) ? maps.filter(isValidCanaryNodeMap) : [];

const findCanaryUnresolvedNodeMap = (validMaps = []) => validMaps.find(map => map.unresolved_operation) || null;

function resolveCanaryNodeSelection(maps, selectedNodeId = '') {
  const validMaps = selectValidCanaryNodeMaps(maps);
  const unresolvedMap = findCanaryUnresolvedNodeMap(validMaps);
  if (unresolvedMap) {
    return { validMaps, selectedMap: unresolvedMap, needsSelection: false, multipleIdle: false };
  }
  if (!validMaps.length) return { validMaps, selectedMap: null, needsSelection: false, multipleIdle: false };
  if (validMaps.length === 1) return { validMaps, selectedMap: validMaps[0], needsSelection: false, multipleIdle: false };
  const selectedMap = validMaps.find(map => map.node_id === selectedNodeId) || null;
  return { validMaps, selectedMap, needsSelection: !selectedMap, multipleIdle: true };
}

function canaryScanDetectionByChannel(scanChannels = []) {
  const byChannel = {};
  if (Array.isArray(scanChannels)) scanChannels.forEach(entry => {
    if (entry && Number.isInteger(entry.channel) && typeof entry.detected === 'boolean') byChannel[entry.channel] = entry.detected;
  });
  return byChannel;
}

const canaryNodeSafeScanChannels = (scanChannels, { nodeId, singleNode }) => !Array.isArray(scanChannels) ? [] : singleNode ? scanChannels : scanChannels.filter(e => e?.node_id === nodeId);

const scopeMapKey = (terrarium, label) => `${terrarium}\u0000${label}`;

function canaryPendingView(unresolvedOperation) {
  if (!unresolvedOperation) return null;
  const blockedCode = unresolvedOperation.blocked_code ?? null;
  const phase = unresolvedOperation.phase;
  return {
    operationId: unresolvedOperation.operation_id,
    intent: unresolvedOperation.intent,
    phase,
    blockedCode,
    blocked: blockedCode !== null,
    cancellable: phase === 'requested' && blockedCode === null,
    desiredProbes: Array.isArray(unresolvedOperation.desired_probes) ? unresolvedOperation.desired_probes : []
  };
}

function describeCanaryPhase(pending) {
  const phase = pending?.phase;
  if (pending?.blocked) return `Blocked at ${phase}.`;
  switch (phase) {
    case 'requested': return 'Saved for review. You can cancel this before it is sent to the sensor hub.';
    case 'published': return 'Sent to the sensor hub \u2014 waiting for it to confirm.';
    case 'acknowledged': return 'Confirmed by the hub \u2014 switching to the fresh series now.';
    case 'switched': return 'Switched on the hub \u2014 finishing on the server.';
    default: return 'In progress.';
  }
}

function generateCanaryOperationId() {
  if (typeof crypto !== 'undefined') {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      let hex = '';
      for (let i = 0; i < 16; i++) {
        if (i === 4 || i === 6 || i === 8 || i === 10) hex += '-';
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return hex;
    }
  }
  throw Object.assign(
    new Error('This browser cannot generate a secure request id, so nothing was sent. Try an updated browser.'),
    { code: 'SENSOR_ASSIGNMENT_CANARY_NO_SECURE_RANDOM' }
  );
}

function buildCanaryViewModel({ maps, scanChannels = [], selectedNodeId = '' } = {}) {
  const nodeSelection = resolveCanaryNodeSelection(maps, selectedNodeId);
  const nodeOptions = nodeSelection.multipleIdle ? nodeSelection.validMaps.map(m => ({ nodeId: m.node_id })) : [];
  const validMaps = nodeSelection.validMaps;
  const map = nodeSelection.selectedMap;
  if (!map) return { available: false, needsNodeSelection: nodeSelection.needsSelection, nodeOptions, validMaps };
  const nodeSafeScanChannels = canaryNodeSafeScanChannels(scanChannels, {
    nodeId: map.node_id,
    singleNode: nodeSelection.validMaps.length === 1
  });
  const detectionByChannel = canaryScanDetectionByChannel(nodeSafeScanChannels);
  const probeRows = map.probes.map(p => ({
    ...p,
    detected: Object.hasOwn(detectionByChannel, p.channel) ? detectionByChannel[p.channel] : null
  }));
  const { heaterProbes, editableProbes } = splitHeaterProbes(map.probes);
  const detectedChannels = detectedLiveChannels(detectionByChannel);
  return {
    available: true,
    nodeId: map.node_id,
    nodeVersion: map.node_version,
    selectedNodeId: map.node_id,
    nodeOptions,
    validMaps,
    probeRows,
    detectionByChannel,
    heaterProbes,
    editableProbes,
    detectedChannels,
    pending: canaryPendingView(map.unresolved_operation)
  };
}

function terrariumDisplayName(id, terrariumsRegistry = [], escapeHtml = String) {
  if (id === 'ambient') return '\u{1F321}\uFE0F Room Reference (ambient)';
  const match = (terrariumsRegistry || []).find(t => t && t.id === id);
  const friendlyName = match?.name || id;
  return friendlyName === id ? escapeHtml(id) : `${escapeHtml(friendlyName)} (${escapeHtml(id)})`;
}

function canaryDetectionBadgeHtml(detected) {
  return detected === null ? '' : `<span class="setup-check-badge ${detected ? 'ok">Live' : 'warning">Not detected'}</span>`;
}

function canaryNodeSelectorHtml(nodeOptions = [], selectedNodeId = '', escapeHtml = String) {
  if (!nodeOptions.length) return '';
  const placeholder = selectedNodeId ? '' : '<option value="" selected disabled>Choose a node\u2026</option>';
  const options = nodeOptions.map(opt => {
    const selected = opt.nodeId === selectedNodeId ? ' selected' : '';
    return `<option value="${escapeHtml(opt.nodeId)}"${selected}>${escapeHtml(opt.nodeId)}</option>`;
  }).join('');
  return `
    <div class="sensor-canary-node-picker">
      <label class="form-label block" for="sensor-canary-node">Sensor node</label>
      <select id="sensor-canary-node" class="custom-select form-control narrow" data-canary-role="node-select">
        ${placeholder}${options}
      </select>
    </div>`;
}

const MAX_SENSOR_CHANNEL = 7;
const CHANNEL_OPTIONS = Object.freeze(Array.from({ length: MAX_SENSOR_CHANNEL + 1 }, (_, i) => i));

function isHeaterProbe(probe) {
  return !!probe && probe.label === HEATER_SCOPE_LABEL;
}

function splitHeaterProbes(probes = []) {
  const heaterProbes = [];
  const editableProbes = [];
  (Array.isArray(probes) ? probes : []).forEach(p => (isHeaterProbe(p) ? heaterProbes : editableProbes).push(p));
  return { heaterProbes, editableProbes };
}

function buildEditorRowsFromActive(editableProbes = []) {
  return editableProbes.slice().sort((a, b) => a.channel - b.channel).map(p => ({
    originalChannel: p.channel, originalTerrarium: p.terrarium, originalLabel: p.label,
    channel: p.channel, terrarium: p.terrarium, label: p.label,
    seriesId: p.series_id || null,
    name: p.name || p.label, purpose: p.purpose ?? p.label,
    nameVersion: Number.isInteger(p.name_version) ? p.name_version : null,
    purposeVersion: Number.isInteger(p.purpose_version) ? p.purpose_version : null
  }));
}

function channelsInUse(heaterProbes = [], draftRows = []) {
  const used = new Set();
  heaterProbes.forEach(p => used.add(p.channel));
  draftRows.forEach(r => used.add(r.channel));
  return used;
}

const detectedLiveChannels = (detectionByChannel = {}) => Object.keys(detectionByChannel).map(Number).filter(c => detectionByChannel[c] === true).sort((a, b) => a - b);

const computeUnassignedSuggestions = ({ heaterProbes = [], draftRows = [], detectedChannels = [] } = {}) => {
  const used = channelsInUse(heaterProbes, draftRows);
  return detectedChannels.filter(channel => !used.has(channel));
};

const isKnownTerrarium = (id, terrariumsRegistry = [], referenceZoneId = 'ambient') => id === referenceZoneId || (terrariumsRegistry || []).some(t => t?.id === id);

function validateDraftRows(draftRows = [], { heaterProbes = [], terrariumsRegistry = [], referenceZoneId = 'ambient' } = {}) {
  const rowErrors = draftRows.map(row => {
    const errors = [];
    if (!row.terrarium) errors.push('terrarium_required');
    else if (!isKnownTerrarium(row.terrarium, terrariumsRegistry, referenceZoneId)) errors.push('terrarium_unknown');
    if (!row.label || !String(row.label).trim()) errors.push('label_required');
    if (!Number.isInteger(row.channel) || row.channel < 0 || row.channel > MAX_SENSOR_CHANNEL) errors.push('channel_invalid');
    return errors;
  });
  const allProbes = [...heaterProbes, ...draftRows];
  const channelCounts = new Map();
  const scopeCounts = new Map();
  allProbes.forEach(p => {
    channelCounts.set(p.channel, (channelCounts.get(p.channel) || 0) + 1);
    const key = scopeMapKey(p.terrarium, p.label);
    scopeCounts.set(key, (scopeCounts.get(key) || 0) + 1);
  });
  const duplicateChannels = [...channelCounts.entries()].filter(([, count]) => count > 1).map(([channel]) => channel);
  const duplicateScopes = draftRows.filter(row => (scopeCounts.get(scopeMapKey(row.terrarium, row.label)) || 0) > 1);
  const valid = rowErrors.every(errors => errors.length === 0) && duplicateChannels.length === 0 && duplicateScopes.length === 0;
  return { rowErrors, duplicateChannels, duplicateScopes, valid };
}

const computeCompleteMapProbes = ({ heaterProbes = [], draftRows = [] } = {}) =>
  [...heaterProbes, ...draftRows.map(r => ({ channel: r.channel, terrarium: r.terrarium, label: r.label }))].sort((a, b) => a.channel - b.channel);

const requiresRemoveAllConfirmation = ({ activeProbesTotal = 0, completeMapProbes = [] } = {}) =>
  activeProbesTotal > 0 && completeMapProbes.length === 0;

const buildAssignmentSaveRequest = ({ operationId, nodeId, baseVersion, probes = [], confirmRemoveAll = false }) => ({
  operation_id: operationId,
  node_id: nodeId,
  base_version: baseVersion,
  intent: 'save',
  history_policy: 'preserve',
  probes: probes.map(p => ({ channel: p.channel, terrarium: p.terrarium, label: p.label })),
  reset_scopes: [],
  confirm_remove_all: !!confirmRemoveAll
});

function editorTerrariumOptionsHtml(terrariumsRegistry = [], assigned = '', escapeHtml = String) {
  const isKnown = assigned === 'ambient' || (terrariumsRegistry || []).some(t => t.id === assigned);
  const unknown = assigned && !isKnown ? `<option value="${escapeHtml(assigned)}" selected disabled>${escapeHtml(assigned)} — unavailable</option>` : '';
  const realOptions = (terrariumsRegistry || []).filter(t => t.role !== 'reference').map(t => {
    const friendlyName = t.name || t.id;
    const optionLabel = friendlyName === t.id ? escapeHtml(t.id) : `${escapeHtml(friendlyName)} (${escapeHtml(t.id)})`;
    return `<option value="${escapeHtml(t.id)}"${t.id === assigned ? ' selected' : ''}>${optionLabel}</option>`;
  }).join('');
  const refSelected = assigned === 'ambient' ? ' selected' : '';
  const placeholder = assigned ? '' : '<option value="" selected disabled>Choose a terrarium\u2026</option>';
  return `${placeholder}${unknown}${realOptions}<option value="ambient"${refSelected}>\u{1F321}\uFE0F Room Reference (ambient)</option>`;
}

function assignmentEditorRowHtml(row, { detected = null, terrariumsRegistry = [], escapeHtml = String } = {}, logical = true) {
  const displayName = row.name || row.originalLabel;
  const rowIdentity = `${escapeHtml(displayName)} in ${terrariumDisplayName(row.originalTerrarium, terrariumsRegistry, escapeHtml)}, channel ${row.originalChannel}`;
  const original = ` data-original-channel="${row.originalChannel}" data-original-terrarium="${escapeHtml(row.originalTerrarium)}" data-original-label="${escapeHtml(row.originalLabel)}"`;
  const seriesAttrs = row.seriesId
    ? ` data-series-id="${escapeHtml(row.seriesId)}" data-series-name="${escapeHtml(displayName)}" data-series-purpose="${escapeHtml(row.purpose || row.originalLabel)}" data-name-version="${row.nameVersion ?? ''}"`
    : '';
  const secondary = logical ? `${row.seriesId ? `<button type="button" class="btn secondary small" data-assignment-action="rename" aria-label="Rename ${rowIdentity}">Rename</button>
       <button type="button" class="btn secondary small" data-assignment-action="reassign" aria-label="Reassign ${rowIdentity}">Reassign</button>` : '<span class="sensor-canary-note">Logical identity unavailable</span>'}
       <button type="button" class="btn secondary small" data-assignment-action="change-connection" aria-label="Change connection for ${rowIdentity}">Change connection</button>
       <button type="button" class="btn secondary small" data-assignment-action="move-cross-node" data-scope-terrarium="${escapeHtml(row.originalTerrarium)}" data-scope-label="${escapeHtml(row.originalLabel)}" data-scope-channel="${row.originalChannel}" aria-label="Move ${rowIdentity} to another node">Move</button>` : '';
  return `<div class="sensor-probe-row sensor-assignment-editor-row"${original}${seriesAttrs}>\
<div class="sensor-assignment-identity"><span class="sensor-probe-channel">${escapeHtml(displayName)}</span>\
${logical && row.seriesId ? `<span class="sensor-canary-note sensor-assignment-purpose">Purpose: ${escapeHtml(row.purpose ?? row.originalLabel)}</span>` : ''}\
<span class="sensor-canary-note">${terrariumDisplayName(row.originalTerrarium, terrariumsRegistry, escapeHtml)} · channel ${row.originalChannel}</span></div>\
<div class="sensor-assignment-fields sensor-assignment-fields-existing"${logical ? ' hidden' : ''}>\
${field('Channel', `<select class="custom-select sensor-assignment-channel" data-assignment-field="channel" aria-label="Channel for ${rowIdentity}">${channelOptionsHtml(row.channel)}</select>`)}\
${logical ? `<input type="hidden" data-assignment-field="terrarium" value="${escapeHtml(row.terrarium)}"><input type="hidden" data-assignment-field="label" value="${escapeHtml(row.label)}">` : `${field('Terrarium', `<select class="custom-select" data-assignment-field="terrarium" aria-label="Terrarium for ${rowIdentity}">${editorTerrariumOptionsHtml(terrariumsRegistry, row.terrarium, escapeHtml)}</select>`)}${field('Label', `<input type="text" class="sensor-probe-label" maxlength="40" data-assignment-field="label" data-preserve-whitespace="true" data-sensor-identity="true" value="${escapeHtml(row.label)}" aria-label="Label for ${rowIdentity}">`)}`}\
</div><span class="sensor-assignment-status">${canaryDetectionBadgeHtml(detected)}</span>\
<span class="sensor-assignment-row-actions">${secondary}<button type="button" class="btn danger small" data-assignment-action="remove-row" aria-label="Remove ${rowIdentity}">Remove</button></span></div>`;
}

function assignmentEditorRowsSectionHtml(viewModel, editorRows, { terrariumsRegistry = [], escapeHtml = String } = {}, logical = true) {
  const detection = viewModel.detectionByChannel ?? canaryScanDetectionByChannel(viewModel.probeRows);
  const heaterHtml = viewModel.heaterProbes.map(p => `<div class="sensor-probe-row sensor-assignment-heater-row" data-channel="${p.channel}"><span class="sensor-probe-channel">Channel ${p.channel}</span><span class="sensor-canary-scope">${terrariumDisplayName(p.terrarium, terrariumsRegistry, escapeHtml)} — ${escapeHtml(p.label)}</span><span class="setup-check-badge info">System-managed — read only</span></div>`).join('');
  const rowsHtml = editorRows.map(row => assignmentEditorRowHtml(row, {
    detected: detection[row.channel] ?? null,
    terrariumsRegistry, escapeHtml
  }, logical)).join('');
  const suggestions = computeUnassignedSuggestions({
    heaterProbes: viewModel.heaterProbes, draftRows: editorRows, detectedChannels: viewModel.detectedChannels
  });
  const suggestionsHtml = suggestions.length && logical > 0
    ? `<p class="sensor-canary-label">Detected, not yet assigned</p><div id="sensor-assignment-suggestions">${suggestions.map(channel => `<div class="sensor-assignment-suggestion-row" data-channel="${channel}"><span>Channel ${channel} · Live</span><button type="button" class="btn secondary small" data-assignment-action="assign-suggestion" data-suggest-channel="${channel}" aria-label="Assign ${channel} on ${escapeHtml(viewModel.nodeId)}">Assign</button></div>`).join('')}</div>`
    : '';
  return `
    ${logical < 0 ? '<p class="settings-capability-empty">Assignment controls are off.</p>' : ''}
    ${heaterHtml ? `<p class="sensor-canary-label">System-managed</p>${heaterHtml}` : ''}
    <div class="sensor-assignment-heading">
      ${logical ? `
      <div><p class="sensor-canary-label">Logical sensor series</p><p class="section-desc">Names follow the full history. Connection details stay separate.</p></div>
      <div class="sensor-assignment-legend" aria-label="Action summary"><span>Rename keeps history</span><span>Reassign starts new</span></div>` : '<div><p class="sensor-canary-label">Sensor assignments</p><p class="section-desc">Choose the channel, terrarium, and label for each probe.</p></div>'}
    </div>
    <div id="sensor-assignment-rows">${rowsHtml}</div>
    ${suggestionsHtml}
    <div class="sensor-assignment-row-actions">
      <button type="button" class="btn secondary small" data-assignment-action="assign-probe">+ ${logical ? 'Assign sensor' : 'Add probe'}</button>
      <button type="button" class="btn secondary small" data-assignment-action="rescan">\u21bb Refresh detection</button>
    </div>
    <button type="button" class="btn primary" data-assignment-action="review-save">Review ${logical ? 'connection' : 'assignment'} changes</button>`;
}

function assignmentEditorSectionHtml(viewModel, opts, logical) {
  return assignmentEditorRowsSectionHtml(viewModel, buildEditorRowsFromActive(viewModel.editableProbes), opts, logical);
}

function canaryAssignmentBodyHtml(viewModel, opts = {}, logical = true) {
  const { escapeHtml = String } = opts;
  if (!viewModel?.available) {
    if (viewModel?.needsNodeSelection) {
      return `<p class="section-desc">More than one sensor node is available. Choose one to continue \u2014 nothing is shown or requested until you do.</p>
        ${canaryNodeSelectorHtml(viewModel.nodeOptions, '', escapeHtml)}`;
    }
    return '<p class="section-desc">The sensor node map is not available yet.</p>';
  }
  const nodePicker = canaryNodeSelectorHtml(viewModel.nodeOptions, viewModel.selectedNodeId, escapeHtml);
  const mapSection = `${nodePicker}
    <p class="sensor-canary-note">Node <code>${escapeHtml(viewModel.nodeId)}</code> \u00b7 version <code>${escapeHtml(viewModel.nodeVersion)}</code></p>`;

  return `${mapSection}${assignmentEditorSectionHtml(viewModel, opts, logical)}`;
}

const isSourceScopeCleared = (sourceMap, scope) =>
  !!sourceMap && !sourceMap.unresolved_operation && !(sourceMap.probes || []).some(p => p.terrarium === scope.terrarium && p.label === scope.label);

// Validate the complete proposed map, not just the new probe. System-managed
// rows reserve their channels but are never edited or reassigned here.
function validMoveMap(map, terrariumsRegistry, addition) {
  if (!map.probes.every(p => p && CHANNEL_OPTIONS.includes(p.channel) && typeof p.label === 'string' && typeof p.terrarium === 'string')) return false;
  const { heaterProbes, editableProbes } = splitHeaterProbes(map.probes);
  const rows = addition ? [...editableProbes, addition] : editableProbes;
  return validateDraftRows(rows, { heaterProbes, terrariumsRegistry }).valid;
}

export function moveChannel(map, scope, registry, channel = CHANNEL_OPTIONS.find(c => !map.probes.some(p => p?.channel === c))) {
  const addition = { terrarium: scope.terrarium, label: scope.label, channel };
  return validMoveMap(map, registry, addition) ? channel : null;
}

function moveDestinations(maps, sourceNodeId, scope, registry) {
  const valid = selectValidCanaryNodeMaps(maps);
  if (!valid.length || valid.length !== maps.length || findCanaryUnresolvedNodeMap(valid)) return [];
  if (!scope || typeof scope.label !== 'string' || isHeaterProbe(scope) || !isKnownTerrarium(scope.terrarium, registry)) return [];
  const ids = new Set(valid.map(map => map.node_id));
  if (ids.size !== valid.length || !ids.has(sourceNodeId)) return [];
  if (!validMoveMap(valid.find(map => map.node_id === sourceNodeId), registry)) return [];
  const others = valid.filter(map => map.node_id !== sourceNodeId);
  if (others.some(map => !isSourceScopeCleared(map, scope))) return [];
  return others.filter(map => moveChannel(map, scope, registry) !== null);
}

function evaluateCrossNodeReadiness({ maps, sourceNodeId, scope }) {
  const validMaps = selectValidCanaryNodeMaps(maps);
  const sourceMap = validMaps.find(m => m.node_id === sourceNodeId) || null;
  const sourceCleared = isSourceScopeCleared(sourceMap, scope);
  if (!sourceCleared) return { sourceCleared: false, conflictNodeId: null, unresolvedNodeId: null, ready: false };
  const conflictMap = validMaps.find(m => m.node_id !== sourceNodeId
    && (m.probes || []).some(p => p.terrarium === scope.terrarium && p.label === scope.label)) || null;
  if (conflictMap) return { sourceCleared: true, conflictNodeId: conflictMap.node_id, unresolvedNodeId: null, ready: false };
  const unresolvedMap = findCanaryUnresolvedNodeMap(validMaps);
  return { sourceCleared: true, conflictNodeId: null, unresolvedNodeId: unresolvedMap ? unresolvedMap.node_id : null, ready: !unresolvedMap };
}

const crossNodeSourceRemovalIsRemoveAll = ({ heaterProbes = [], remainingEditableProbes = [] } = {}) =>
  !heaterProbes.length && !remainingEditableProbes.length;

function crossNodeAssistantHtml(state, { terrariumsRegistry = [], escapeHtml = String } = {}) {
  const scopeLabel = `${terrariumDisplayName(state.scope.terrarium, terrariumsRegistry, escapeHtml)} \u2014 ${escapeHtml(state.scope.label)}`;
  const close = '<button type="button" class="btn secondary small" data-assignment-action="crossnode-close">Close</button>';
  if (state.step === 'removing') {
    return `<div class="sensor-canary-panel" role="status" aria-live="polite">
      <p class="section-desc">Removing ${scopeLabel} from <code>${escapeHtml(state.sourceNodeId)}</code>\u2026</p>
    </div>`;
  }
  if (state.step === 'waiting') {
    const active = state.active;
    const node = state.connecting ? state.request.node_id : state.sourceNodeId;
    const phase = active ? `<p class="section-desc">${escapeHtml(node)} · ${escapeHtml(active.phase)} · ${escapeHtml(describeCanaryPhase(active))}${active.blocked ? ` ${escapeHtml(active.blockedCode)}` : ''}</p>` : '';
    const cancel = active?.cancellable ? `<button type="button" class="btn secondary small" data-assignment-action="crossnode-cancel" data-fleet-operation-id="${escapeHtml(active.operationId)}" aria-label="Cancel ${state.connecting ? 'connection' : 'removal'} on ${escapeHtml(node)}">Cancel</button>` : '';
    const receipt = state.unconfirmed ? 'Could not confirm source removal. Monitoring may be interrupted.' : 'Source removal saved.';
    const message = state.connecting
      ? `Waiting for destination confirmation for ${scopeLabel}. Monitoring may be interrupted. Check for new readings before relying on it.`
      : `${receipt} Waiting for confirmation that ${scopeLabel} is unassigned on <code>${escapeHtml(state.sourceNodeId)}</code> and a destination is available. Monitoring stops after removal until the destination connects.`;
    const pollingNote = state.pollExhausted
      ? '<p class="section-desc" role="status">Automatic checking paused after several attempts \u2014 press Check now to keep checking.</p>'
      : `<p class="section-desc" role="status">Checking automatically\u2026 (attempt ${state.pollAttempt || 1} of ${state.maxPollAttempts || 1})</p>`;
    return `<div class="sensor-canary-panel" role="status" aria-live="polite">
      <p class="section-desc">${message}</p>
      ${phase}${cancel}
      ${state.noDestination ? '<p role="alert">No eligible destination. Monitoring is interrupted. Check assignments and free channels, then check again.</p>' : ''}
      ${state.error ? `<p role="alert">${escapeHtml(state.error)}</p>` : ''}
      ${state.closed ? '' : pollingNote}
      <button type="button" class="btn secondary small" data-assignment-action="crossnode-check-now">Check now</button>
      ${state.retryable ? '<button type="button" class="btn secondary small" data-assignment-action="crossnode-retry">Retry same request</button>' : ''}
      ${state.closed ? '' : close}
    </div>`;
  }
  if (state.step === 'conflict') {
    const conflictNote = state.conflictNodeId
      ? `${scopeLabel} is already assigned on node <code>${escapeHtml(state.conflictNodeId)}</code>. This move cannot continue automatically \u2014 resolve that assignment first, then check again, or close this and start over.`
      : `Node <code>${escapeHtml(state.unresolvedNodeId)}</code> now has an unresolved operation blocking every node install-wide, so the destination step cannot open yet \u2014 check again once it clears.`;
    return `<div class="sensor-canary-panel" role="alert">
      <p class="section-desc">${conflictNote}</p>
      <button type="button" class="btn secondary small" data-assignment-action="crossnode-check-now">Check again</button>
      ${close}
    </div>`;
  }
  if (state.step === 'destination') {
    const nodeOptions = state.destinationOptions.map(nodeId => `<option value="${escapeHtml(nodeId)}"${nodeId === state.destNodeId ? ' selected' : ''}>${escapeHtml(nodeId)}</option>`).join('');
    const scopeOptions = state.seriesId
      ? `<option selected value="${escapeHtml(state.scope.terrarium)}">${terrariumDisplayName(state.scope.terrarium, terrariumsRegistry, escapeHtml)}</option>`
      : editorTerrariumOptionsHtml(terrariumsRegistry, state.destTerrarium, escapeHtml);
    return `<div class="sensor-canary-panel">
      <p class="section-desc">${scopeLabel}: monitoring may be interrupted. Closing does not undo removal. Choose where to reconnect this series.</p>
      <label class="form-label block" for="sensor-assignment-crossnode-dest-node">Destination node</label>
      <select id="sensor-assignment-crossnode-dest-node" class="custom-select form-control narrow" data-assignment-role="crossnode-dest-node">
        <option value="" disabled${state.destNodeId ? '' : ' selected'}>Choose a node\u2026</option>${nodeOptions}
      </select>
      <label class="form-label block" for="sensor-assignment-crossnode-dest-terrarium">Terrarium</label>
      <select id="sensor-assignment-crossnode-dest-terrarium" class="custom-select form-control narrow" data-assignment-role="crossnode-dest-terrarium"${state.seriesId ? ' disabled' : ''}>${scopeOptions}</select>
      <label class="form-label block" for="sensor-assignment-crossnode-dest-label">${state.seriesId ? 'Series name' : 'Label'}</label>
      <input id="sensor-assignment-crossnode-dest-label" type="text" class="sensor-probe-label" maxlength="64" data-assignment-role="crossnode-dest-label" value="${escapeHtml(state.destLabel || '')}"${state.seriesId ? ' readonly' : ''}>
      <label class="form-label block" for="sensor-assignment-crossnode-dest-channel">Channel</label>
      <select id="sensor-assignment-crossnode-dest-channel" class="custom-select form-control narrow" data-assignment-role="crossnode-dest-channel">${channelOptionsHtml(state.destChannel)}</select>
      ${state.error ? `<p class="section-desc" role="alert">${escapeHtml(state.error)}</p>` : ''}
      <div class="sensor-assignment-row-actions">
        ${close}
        ${state.error ? '<button type="button" class="btn secondary small" data-assignment-action="crossnode-check-now">Check again</button>' : ''}
        <button type="button" class="btn primary" data-assignment-action="crossnode-add-destination">Review destination add</button>
      </div>
    </div>`;
  }
  if (state.step === 'destination-review') {
    const classification = 'Same logical series, history, purpose, and calibration continue';
    const destScopeLabel = `${terrariumDisplayName(state.destTerrarium, terrariumsRegistry, escapeHtml)} \u2014 ${escapeHtml(state.destLabel)}`;
    return `<div class="sensor-canary-panel" role="region" aria-label="Review destination add">
      <p class="section-desc">Monitoring is interrupted. Review the connection to <code>${escapeHtml(state.destNodeId)}</code>. Nothing is sent until you confirm below.</p>
      <div class="sensor-canary-row">
        <span class="sensor-canary-channel">Channel ${state.destChannel}</span>
        <span class="sensor-canary-scope">${destScopeLabel}</span>
        <span class="sensor-canary-note">${escapeHtml(classification)}</span>
      </div>
      <div class="sensor-assignment-row-actions">
        <button type="button" class="btn secondary" data-assignment-action="crossnode-review-back">Back</button>
        <button type="button" class="btn primary" data-assignment-action="crossnode-confirm-destination">Confirm &amp; request move</button>
      </div>
    </div>`;
  }
  return '';
}

export {
  buildSensorScanSnapshot,
  selectAssignmentRows,
  describeMissingSensors,
  sensorFaultBannerHtml,
  terrariumOptionsHtml,
  sensorProbeRowHtml,
  sensorAssignmentBodyHtml,
  collectAssignedProbes,
  computeHistoryReuseConflicts,
  formatHistoryConflictsList,
  HEATER_SCOPE_LABEL,
  isV8SensorMapResponse,
  isValidCanaryNodeMap,
  selectValidCanaryNodeMaps,
  findCanaryUnresolvedNodeMap,
  resolveCanaryNodeSelection,
  canaryScanDetectionByChannel,
  canaryNodeSafeScanChannels,
  canaryPendingView,
  describeCanaryPhase,
  generateCanaryOperationId,
  buildCanaryViewModel,
  terrariumDisplayName,
  canaryAssignmentBodyHtml,
  CHANNEL_OPTIONS,
  isHeaterProbe,
  splitHeaterProbes,
  buildEditorRowsFromActive,
  detectedLiveChannels,
  computeUnassignedSuggestions,
  isKnownTerrarium,
  validateDraftRows,
  computeCompleteMapProbes,
  requiresRemoveAllConfirmation,
  buildAssignmentSaveRequest,
  editorTerrariumOptionsHtml,
  assignmentEditorRowHtml,
  assignmentEditorRowsSectionHtml,
  isSourceScopeCleared,
  evaluateCrossNodeReadiness,
  moveDestinations,
  crossNodeSourceRemovalIsRemoveAll,
  crossNodeAssistantHtml
};
