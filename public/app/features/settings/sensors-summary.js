import { appState } from '../../app-state.js';
import {
  buildSensorScanSnapshot,
  canaryScanDetectionByChannel,
  collectAssignedProbes,
  computeHistoryReuseConflicts,
  computeUnassignedSuggestions,
  formatHistoryConflictsList,
  HEATER_SCOPE_LABEL,
  moveDestinations,
  selectValidCanaryNodeMaps,
  sensorAssignmentBodyHtml,
  sensorFaultBannerHtml,
  sensorRemoveButtonHtml,
  terrariumDisplayName
} from '../../domain/sensor-assignment.js';

const detectionBadge = detected => detected === true
  ? '<span class="setup-check-badge ok">Live</span>'
  : detected === false
    ? '<span class="setup-check-badge warning">Not detected</span>'
    : '<span class="setup-check-badge info">Detection unknown</span>';

const pluralChannels = channels => channels.length === 1 ? `Channel ${channels[0]}` : `Channels ${channels.join(', ')}`;
const manageChevronSvg = '<svg class="sensor-manage-chevron" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"><path d="M3.5 5.75 8 10.25l4.5-4.5"/></svg>';
// Issue #589: one supplementary help affordance per Manage row. Essential/destructive consequences
// stay persistent elsewhere; this only summarizes the tray so the keeper is not surprised.
const TRAY_IDENTITY_HELP = 'Rename keeps this series, its calibration, and recorded history. Reassign ends this series and starts a new one.';
const TRAY_CONNECTION_HELP = 'Moving the connection keeps this series and its history; Remove assignment keeps recorded history too.';

// The copy is assembled from the action groups actually present, so a purpose-only or
// connection-only tray never describes actions it does not offer.
function trayHelpText(row) {
  const parts = [];
  if (row.identityActions) parts.push(TRAY_IDENTITY_HELP);
  if (row.connectionActions) parts.push(TRAY_CONNECTION_HELP);
  return parts.join(' ');
}

// The help button sits beside the Manage toggle in the same grid cell, outside the role="menu" tray,
// so menu/menuitem semantics stay intact. Layout lives in the sensor-assignment stylesheet.
function rowActionsHtml(row, menu, escapeHtml) {
  const trayHelp = trayHelpText(row);
  const help = trayHelp
    ? `<button type="button" class="help-trigger" data-tooltip="${escapeHtml(trayHelp)}" data-tooltip-touch="toggle" aria-label="About the Manage actions for ${escapeHtml(row.accessibleName)}"><span aria-hidden="true">?</span></button>`
    : '';
  return `<div class="sensor-row-actions">
    <button type="button" class="btn secondary small sensor-manage-trigger" data-assignment-action="manage-toggle" aria-haspopup="menu" aria-expanded="${row.menuOpen ? 'true' : 'false'}" aria-label="Manage ${escapeHtml(row.accessibleName)}"><span>Manage</span>${manageChevronSvg}</button>
    ${help}
  </div>${menu}`;
}

function menuGroup(row, label, items, escapeHtml) {
  if (!items.length) return '';
  const groupId = `${row.key}-manage-${label.toLowerCase()}`;
  return `<section class="sensor-manage-group" role="group" aria-labelledby="${groupId}">
    <h4 id="${groupId}" class="sensor-manage-group-title">${label}</h4>
    <div class="sensor-manage-actions">${items.map(item => `<button type="button" role="menuitem" class="btn ${item.danger ? 'danger' : 'secondary'} small sensor-manage-item" data-assignment-action="${item.action}" aria-label="${escapeHtml(item.label)} for ${escapeHtml(row.accessibleName)}"${item.disabled ? ` aria-disabled="true" aria-describedby="${groupId}-reason"` : ''}>${escapeHtml(item.label)}</button>`).join('')}</div>
    ${items.some(item => item.disabled) ? `<p id="${groupId}-reason" class="sensor-canary-note">Moving requires a known series, valid enclosure assignments and another idle node with a free channel.</p>` : ''}
  </section>`;
}

function manageMenuHtml(row, escapeHtml) {
  const identity = [];
  const connection = [];
  if (row.identityActions) {
    identity.push({ action: 'rename', label: 'Rename' });
    if (row.purposeEditEnabled) identity.push({ action: 'edit-purpose', label: 'Edit purpose' });
    identity.push({ action: 'reassign', label: 'Reassign' });
  } else if (row.purposeEditEnabled) {
    identity.push({ action: 'edit-purpose', label: 'Edit purpose' });
  }
  if (row.connectionActions) {
    connection.push({ action: 'change-connection', label: 'Change connection' });
    connection.push({ action: 'move-cross-node', label: 'Move to another node', disabled: !row.canMove });
  }
  const destructive = row.connectionActions
    ? [{ action: 'remove-row', label: 'Remove assignment', danger: true }]
    : [];
  if (!identity.length && !connection.length && !destructive.length) return '';
  return `<div class="sensor-manage-tray" role="menu" aria-label="Manage ${escapeHtml(row.accessibleName)}"${row.menuOpen ? '' : ' hidden'}>
    ${menuGroup(row, 'Identity', identity, escapeHtml)}
    ${menuGroup(row, 'Connection', connection, escapeHtml)}
    ${menuGroup(row, 'Assignment', destructive, escapeHtml)}
  </div>`;
}

function seriesRowHtml(row, escapeHtml) {
  const menu = manageMenuHtml(row, escapeHtml);
  const connectionEdit = row.connectionEditing ? `<div class="sensor-connection-edit">
    <label for="sensor-connection-${row.key}">New channel</label>
    <select id="sensor-connection-${row.key}" class="custom-select" data-assignment-field="channel" aria-label="New channel for ${escapeHtml(row.accessibleName)}">
      ${Array.from({ length: 8 }, (_, channel) => `<option value="${channel}"${channel === row.channel ? ' selected' : ''}>Channel ${channel}</option>`).join('')}
    </select>
    <span>Review the card-level connection changes before anything is requested.</span>
  </div>` : '';
  return `<article class="sensor-assignment-editor-row sensor-series-row" data-sensor-row-key="${row.key}">
    <div class="sensor-series-cell sensor-series-name"><span class="sensor-series-key">Name</span><strong class="sensor-series-value">${escapeHtml(row.name)}</strong></div>
    <div class="sensor-series-cell sensor-series-purpose"><span class="sensor-series-key">Purpose</span><strong class="sensor-series-value">${escapeHtml(row.purpose)}</strong></div>
    <div class="sensor-series-cell sensor-series-connection"><span class="sensor-series-key">Connection</span><div class="sensor-series-connection-value"><strong class="sensor-series-value">${escapeHtml(row.connection)}</strong>${detectionBadge(row.detected)}</div></div>
    ${menu ? rowActionsHtml(row, menu, escapeHtml) : '<span class="setup-check-badge info sensor-series-readonly">Read only</span>'}
    ${connectionEdit}
  </article>`;
}

function heaterRowsHtml(rows, escapeHtml) {
  if (!rows.length) return '';
  return `<section class="sensor-system-group" aria-labelledby="sensor-system-managed-heading">
    <div class="sensor-summary-heading"><div><p class="sensor-canary-label" id="sensor-system-managed-heading">System managed</p><p>Heater connections are shown for reference and cannot be changed here.</p></div></div>
    <div class="sensor-system-list">${rows.map(row => `<div class="sensor-probe-row sensor-assignment-heater-row"><div class="sensor-system-field"><span class="sensor-series-key">Connection</span><strong class="sensor-probe-channel">${escapeHtml(row.connection)}</strong></div><div class="sensor-system-field"><span class="sensor-series-key">Scope</span><span class="sensor-canary-scope">${escapeHtml(row.scope)}</span></div><span class="setup-check-badge info">System managed</span></div>`).join('')}</div>
  </section>`;
}

function technicalDetailsHtml(technical, escapeHtml) {
  if (!technical) return '';
  const nodeRows = technical.nodes.map((node, nodeIndex) => `<article class="sensor-technical-node" aria-labelledby="sensor-technical-node-${nodeIndex}">
    <header class="sensor-technical-node-heading"><span>Connected node</span><h5 id="sensor-technical-node-${nodeIndex}">${escapeHtml(node.alias)}</h5></header>
    <dl class="sensor-technical-node-meta"><div><dt>Exact node ID</dt><dd><code>${escapeHtml(node.nodeId)}</code></dd></div><div><dt>Node/map version</dt><dd><code>${escapeHtml(node.nodeVersion)}</code></dd></div></dl>
    ${node.series.length ? `<section class="sensor-technical-series-list" aria-labelledby="sensor-technical-series-${nodeIndex}"><h6 id="sensor-technical-series-${nodeIndex}">Assigned series</h6>${node.series.map((series, seriesIndex) => `<dl class="sensor-technical-series" aria-label="Series ${seriesIndex + 1} metadata">
      <div><dt>Series ID</dt><dd><code>${escapeHtml(series.seriesId || 'Unavailable')}</code></dd></div>
      <div><dt>Recorded label</dt><dd><code>${escapeHtml(series.recordedLabel)}</code></dd></div>
      <div><dt>Name version</dt><dd>${escapeHtml(series.nameVersion ?? 'Not provided')}</dd></div>
      <div><dt>Purpose version</dt><dd>${escapeHtml(series.purposeVersion ?? 'Not provided')}</dd></div>
    </dl>`).join('')}</section>` : '<p class="sensor-technical-empty">No assigned logical series on this node.</p>'}
  </article>`).join('');
  return `<details class="sensor-technical-details">
    <summary><span class="sensor-technical-summary-title"><span class="sensor-technical-chevron" aria-hidden="true">›</span>Technical details</span><span class="sensor-technical-summary-hint">IDs, versions, and capability contract</span></summary>
    <div class="sensor-technical-body">
      <section class="sensor-technical-section sensor-capability-section" aria-labelledby="sensor-capability-heading"><div class="sensor-technical-section-heading"><span>Runtime support</span><h4 id="sensor-capability-heading">Capability contract</h4></div><dl class="sensor-capability-contract">
          <div><dt>Logical-series map header</dt><dd><code>${escapeHtml(technical.logicalHeader ?? 'Not provided')}</code></dd></div>
          <div><dt>Assignment-controls header</dt><dd><code>${escapeHtml(technical.controlsHeader ?? 'Not provided')}</code></dd></div>
          <div><dt>Purpose-edit map header</dt><dd><code>${escapeHtml(technical.purposeMapHeader ?? 'Not provided')}</code></dd></div>
          <div><dt>Browser projection contract</dt><dd><code>${escapeHtml(technical.contractVersion ?? 'Not confirmed')}</code></dd></div>
          <div><dt>Purpose-edit projection header</dt><dd><code>${escapeHtml(technical.purposeProjectionHeader ?? 'Not provided')}</code></dd></div>
      </dl></section>
      <section class="sensor-technical-section sensor-nodes-section" aria-labelledby="sensor-nodes-heading"><div class="sensor-technical-section-heading"><span>Physical connections</span><h4 id="sensor-nodes-heading">Sensor nodes</h4></div><div class="sensor-technical-node-list">${nodeRows}</div></section>
    </div>
  </details>`;
}

function sensorSummaryHtml(model, { escapeHtml = String } = {}) {
  const picker = model.nodeOptions.length ? `<div class="sensor-node-picker">
    <label for="sensor-canary-node">Sensor node</label>
    <select id="sensor-canary-node" class="custom-select" data-canary-role="node-select">
      ${model.selectedNodeKey ? '' : '<option value="" selected disabled>Choose a sensor node…</option>'}
      ${model.nodeOptions.map(node => `<option value="${node.key}"${node.key === model.selectedNodeKey ? ' selected' : ''}>${escapeHtml(node.alias)}</option>`).join('')}
    </select>
  </div>` : '';
  const rows = model.rows.map(row => seriesRowHtml(row, escapeHtml)).join('');
  const detected = model.unassignedChannels.length ? `<div class="sensor-unassigned-summary" role="status"><strong>${model.unassignedChannels.length} detected ${model.unassignedChannels.length === 1 ? 'channel is' : 'channels are'} not assigned</strong><span>${pluralChannels(model.unassignedChannels)}${model.assignmentControlsEnabled ? ' can be selected after you choose Assign sensor' : ''}.</span></div>` : '';
  const actions = model.available ? `<div class="sensor-card-action-block"><div class="sensor-card-actions" role="group" aria-label="Sensor assignment actions">
    ${model.assignmentControlsEnabled ? '<button type="button" class="btn secondary small" data-assignment-action="assign-probe">+ Assign sensor</button>' : ''}
    <button type="button" class="btn secondary small" data-assignment-action="rescan">↻ Refresh detection</button>
  </div>${model.assignmentControlsEnabled ? '<button type="button" class="btn primary sensor-review-connections" data-assignment-action="review-save">Review connection changes</button>' : ''}</div>` : '';
  const empty = model.available && !model.rows.length ? '<p class="settings-capability-empty">No keeper-managed sensor series are assigned to this node.</p>' : '';
  const unavailable = model.noNodes ? 'No sensor nodes available. Connect a sensor node to view assignments.' : 'Choose a sensor node to view its assignments.';
  return `${picker}
    ${model.capabilityMessage ? `<div class="sensor-capability-note ${model.capabilityTone || 'info'}" role="note"><strong>Sensor controls</strong><span>${escapeHtml(model.capabilityMessage)}</span></div>` : ''}
    ${model.available ? `<section class="sensor-assigned-group" aria-labelledby="sensor-assigned-heading"><div class="sensor-summary-heading"><div><p class="sensor-canary-label" id="sensor-assigned-heading">Assigned series</p>${rows ? '<p>Name and Purpose stay with the logical series; connection and detection describe its current hardware.</p>' : ''}</div></div><div id="sensor-assignment-rows">${rows}</div>${empty}</section>` : `<p class="section-desc">${unavailable}</p>`}
    ${detected}${heaterRowsHtml(model.heaters, escapeHtml)}${actions}${technicalDetailsHtml(model.technical, escapeHtml)}`;
}

function assignmentPickerHtml({ channel, nextChannel = channel, nextTerrarium = '', nextName = '', nextPurpose = '', detectedChannels = [], terrariumsRegistry = [], describedBy = '', escapeHtml = String } = {}) {
  const channelSet = new Set(detectedChannels);
  const channelOptions = Array.from({ length: 8 }, (_, value) => `<option value="${value}"${value === nextChannel ? ' selected' : ''}>Channel ${value}${channelSet.has(value) ? ' · Live' : ''}</option>`).join('');
  const terrariumOptions = terrariumsRegistry.filter(item => item.role !== 'reference')
    .map(item => `<option value="${escapeHtml(item.id)}"${item.id === nextTerrarium ? ' selected' : ''}>${escapeHtml(item.name || item.id)}</option>`).join('');
  // Persistent help is attached per control, not to the grid wrapper: a group-level
  // `aria-describedby` is announced once on entry, so a screen-reader user who tabs straight to a
  // field never hears the consequence. `role="group"` is kept for structure only.
  const fieldHelp = describedBy ? ` aria-describedby="${describedBy}"` : '';
  return `<div class="sensor-logical-form-grid" role="group">
    <label>Terrarium<select class="custom-select" data-assignment-role="logical-terrarium"${fieldHelp}><option value=""${nextTerrarium ? '' : ' selected'} disabled>Choose a terrarium…</option>${terrariumOptions}<option value="ambient"${nextTerrarium === 'ambient' ? ' selected' : ''}>Room Reference</option></select></label>
    <label>Channel<select class="custom-select" data-assignment-role="logical-channel"${fieldHelp}>${channelOptions}</select></label>
    <label>New display name<input type="text" class="sensor-probe-label" maxlength="64" value="${escapeHtml(nextName)}" data-assignment-role="logical-name"${fieldHelp}></label>
    <label>Purpose<textarea class="sensor-probe-label" maxlength="64" data-assignment-role="logical-purpose"${fieldHelp}>${escapeHtml(nextPurpose)}</textarea></label>
  </div>`;
}

function purposeCapabilityMessage({ projectionState, assignmentControlsEnabled, purposeCapabilityState, hasRows = true }) {
  if (projectionState === 'loading') return { tone: 'info', message: 'Loading logical sensor details…' };
  if (projectionState === 'invalid') return { tone: 'warning', message: 'Logical sensor identity or capability details could not be confirmed. Mutation controls stay unavailable.' };
  if (!hasRows) return { tone: 'info', message: assignmentControlsEnabled ? '' : 'Assignment controls are off.' };
  if (purposeCapabilityState === 'enabled') return {
    tone: 'info',
    message: assignmentControlsEnabled
      ? 'Purpose editing changes current descriptive metadata only. Use Reassign when the measurement context changed.'
      : 'Assignment controls are off. Purpose editing remains available for current descriptive metadata only.'
  };
  if (purposeCapabilityState === 'v10-off') return { tone: 'info', message: `Purpose editing is off for this installation.${assignmentControlsEnabled ? ' Other Manage actions remain available.' : ''}` };
  if (purposeCapabilityState === 'v9') return { tone: 'info', message: `${assignmentControlsEnabled ? '' : 'Assignment controls are off. '}Purpose editing is not available on this sensor contract.${assignmentControlsEnabled ? ' Other Manage actions remain available.' : ''}` };
  if (!assignmentControlsEnabled) return { tone: 'info', message: 'Assignment controls are off.' };
  return { tone: 'warning', message: 'Purpose editing is unavailable because its capability contract could not be confirmed. Other Manage actions remain available.' };
}

function menuItems(menu) {
  return Array.from(menu?.querySelectorAll('[role="menuitem"]') || []).filter(item => !item.disabled && !item.hidden);
}

function menuNavigationTarget(items, current, key) {
  if (!items.length) return null;
  if (key === 'Home') return items[0];
  if (key === 'End') return items.at(-1);
  const index = Math.max(0, items.indexOf(current));
  if (key === 'ArrowDown') return items[(index + 1) % items.length];
  if (key === 'ArrowUp') return items[(index - 1 + items.length) % items.length];
  return null;
}

function createSensorSummaryController({ registry, escapeHtml }) {
  let epoch = 0, authorityRows = new Map(), authorityKeys = new Map(), nodeKeys = new Map(), openMenuKey = null, connectionEditKeys = new Set();
  let rowSequence = 0;
  const opaqueKey = (prefix, index) => `${prefix}-${epoch}-${index}`;
  const nodeAliasForId = nodeId => { const index = Array.from(nodeKeys.values()).indexOf(nodeId); return `Sensor node ${index >= 0 ? index + 1 : 1}`; };
  const rebuildNodeAliases = maps => { nodeKeys = new Map(selectValidCanaryNodeMaps(maps).slice().sort((a, b) => a.node_id.localeCompare(b.node_id)).map((map, index) => [opaqueKey('sensor-node', index + 1), map.node_id])); };
  function rowValue(viewModel, probe, key) {
    const seriesId = probe.series_id || probe.seriesId || null;
    const saved = viewModel.editableProbes.find(row => row.terrarium === probe.terrarium && row.label === probe.label);
    return Object.freeze({
      key, seriesId, name: saved?.name || probe.name || probe.label,
      purpose: saved?.purpose ?? probe.purpose ?? probe.label,
      purposeVersion: saved?.purpose_version ?? probe.purpose_version ?? probe.purposeVersion ?? null,
      nameVersion: saved?.name_version ?? probe.name_version ?? probe.nameVersion ?? null,
      terrarium: probe.terrarium, recordedLabel: probe.recordedLabel || probe.label,
      channel: saved?.channel ?? probe.originalChannel ?? probe.channel, draftChannel: probe.channel,
      nodeId: viewModel.nodeId, nodeVersion: viewModel.nodeVersion, nodeAlias: nodeAliasForId(viewModel.nodeId),
      detected: viewModel.detectionByChannel?.[probe.channel] ?? viewModel.probeRows.find(row => row.channel === probe.channel)?.detected ?? null,
      canMove: Boolean(seriesId && moveDestinations(viewModel.validMaps, viewModel.nodeId, probe, registry()).length)
    });
  }
  const rebuildAuthority = (viewModel, draft) => {
    const prior = authorityKeys, nextRows = new Map(), nextKeys = new Map();
    (draft || viewModel.editableProbes || []).filter(row => !row.removed).forEach(probe => {
      const seriesId = probe.series_id || probe.seriesId || null;
      const previous = seriesId ? prior.get(seriesId) : Array.from(authorityRows.values()).find(row =>
        row.nodeId === viewModel.nodeId && row.terrarium === probe.terrarium && row.recordedLabel === probe.label)?.key;
      const key = previous || opaqueKey('sensor-row', ++rowSequence);
      const row = rowValue(viewModel, probe, key); nextRows.set(key, row); if (seriesId) nextKeys.set(seriesId, key);
    });
    authorityRows = nextRows; authorityKeys = nextKeys;
    if (draft) connectionEditKeys = new Set(Array.from(nextRows.values())
      .filter(row => connectionEditKeys.has(row.key) || row.channel !== row.draftChannel).map(row => row.key));
  };
  const technicalNodes = (viewModel, projection) => selectValidCanaryNodeMaps(viewModel.validMaps).slice().sort((a, b) => a.node_id.localeCompare(b.node_id)).map(map => ({ nodeId: map.node_id, nodeVersion: map.node_version, alias: nodeAliasForId(map.node_id), series: map.probes.filter(probe => probe.label !== HEATER_SCOPE_LABEL).map(probe => { const authority = Array.from(authorityRows.values()).find(row => row.nodeId === map.node_id && row.terrarium === probe.terrarium && row.recordedLabel === probe.label) || projection.find(row => row.terrarium_id === probe.terrarium && row.recorded_label === probe.label); return { seriesId: authority?.seriesId || authority?.series_id || null, recordedLabel: probe.label, nameVersion: authority?.nameVersion ?? authority?.name_version ?? null, purposeVersion: authority?.purposeVersion ?? authority?.purpose_version ?? null }; }) }));
  function model(viewModel, state) {
    rebuildNodeAliases(viewModel.validMaps); if (!state.draft) rebuildAuthority(viewModel);
    const controls = state.logicalMode > 0 && state.projectionState === 'ready' && state.projection?.valid === true && !state.locked;
    const capability = purposeCapabilityMessage({ projectionState: state.projectionState, assignmentControlsEnabled: controls, purposeCapabilityState: state.capabilityState, hasRows: authorityRows.size > 0 });
    const nodeOptions = Array.from(nodeKeys, ([key, nodeId]) => ({ key, nodeId, alias: nodeAliasForId(nodeId) }));
    const rows = Array.from(authorityRows.values()).map(row => ({
      ...row, channel: row.draftChannel, accessibleName: `${row.name}, ${row.nodeAlias}, channel ${row.draftChannel}`,
      connection: `${row.nodeAlias} · channel ${row.draftChannel}${row.draftChannel !== row.channel ? ' (unsaved)' : ''}`,
      menuOpen: openMenuKey === row.key, connectionEditing: controls && connectionEditKeys.has(row.key),
      identityActions: controls && !!row.seriesId, connectionActions: controls,
      purposeEditEnabled: state.projection?.purposeEditEnabled === true && !state.locked && !!row.seriesId && Number.isInteger(row.purposeVersion)
    }));
    const suggestions = computeUnassignedSuggestions({ heaterProbes: viewModel.heaterProbes, draftRows: rows.map(row => ({ channel: row.channel, terrarium: row.terrarium, label: row.recordedLabel })), detectedChannels: viewModel.detectedChannels });
    return {
      available: viewModel.available, noNodes: !nodeOptions.length, rows, unassignedChannels: suggestions,
      assignmentControlsEnabled: controls, capabilityMessage: capability.message, capabilityTone: capability.tone,
      nodeOptions: nodeOptions.length > 1 ? nodeOptions : [], selectedNodeKey: nodeOptions.find(node => node.nodeId === viewModel.nodeId)?.key || '',
      heaters: (viewModel.heaterProbes || []).map(probe => ({ connection: `${nodeAliasForId(viewModel.nodeId)} · channel ${probe.channel}`, scope: `${terrariumDisplayName(probe.terrarium, registry(), value => value)} — ${probe.label}` })),
      technical: state.projectionState === 'ready' && nodeOptions.length ? {
        nodes: technicalNodes(viewModel, state.projection?.series || []), logicalHeader: state.capabilities?.logicalHeader,
        controlsHeader: state.capabilities?.controlsHeader, purposeMapHeader: state.capabilities?.purposeHeader,
        contractVersion: state.projection?.contractVersion, purposeProjectionHeader: state.projection?.responsePurposeHeader
      } : null
    };
  }
  return {
    reset(nextEpoch) {
      epoch = nextEpoch;
      rowSequence = 0;
      authorityRows.clear(); authorityKeys.clear(); nodeKeys.clear(); connectionEditKeys.clear();
      openMenuKey = null;
    },
    render: (viewModel, state) => sensorSummaryHtml(model(viewModel, state), { escapeHtml }),
    authority: key => authorityRows.get(key) || null,
    keyForSeries: id => authorityKeys.get(id) || null,
    nodeId: key => nodeKeys.get(key) || null,
    draftRows: root => Array.from(authorityRows.values()).map(row => ({
      channel: Number(root?.querySelector(`[data-sensor-row-key="${row.key}"] [data-assignment-field="channel"]`)?.value ?? row.draftChannel),
      terrarium: row.terrarium, label: row.recordedLabel,
      originalChannel: row.channel, originalTerrarium: row.terrarium, originalLabel: row.recordedLabel,
      seriesId: row.seriesId, name: row.name, purpose: row.purpose,
      nameVersion: row.nameVersion, purposeVersion: row.purposeVersion
    })),
    applyDraft(viewModel, draft) { rebuildNodeAliases(viewModel.validMaps); rebuildAuthority(viewModel, draft); },
    setMenu(key) { openMenuKey = openMenuKey === key ? null : key; return openMenuKey; },
    closeMenu() { const key = openMenuKey; openMenuKey = null; return key; },
    openMenuKey: () => openMenuKey,
    editConnection(key) { openMenuKey = null; connectionEditKeys.add(key); },
    remove(key, draft) {
      const row = authorityRows.get(key);
      if (!row) return { draftRows: draft, index: -1 };
      const index = Array.from(authorityRows.keys()).indexOf(key);
      authorityRows.delete(key);
      authorityKeys.delete(row.seriesId);
      openMenuKey = null;
      const retained = draft.filter(item => item.terrarium !== row.terrarium || item.label !== row.recordedLabel);
      return { index, draftRows: [...retained, { ...row, label: row.recordedLabel, originalChannel: row.channel,
        originalTerrarium: row.terrarium, originalLabel: row.recordedLabel, removed: true }] };
    }
  };
}

function createSensorFocusController({ body, view }) {
  let intent = null;
  const capture = () => { const root = body(), active = document.activeElement; if (!active || !root?.contains(active)) return null; const data = active.dataset, rowKey = active.closest?.('[data-sensor-row-key]')?.dataset.sensorRowKey || null; if (rowKey && data?.assignmentAction) return { kind: 'row-action', rowKey, action: data.assignmentAction }; if (rowKey && data?.assignmentField) return { kind: 'row-field', rowKey, field: data.assignmentField }; if (data?.canaryRole === 'node-select') return { kind: 'node-select' }; if (data?.assignmentAction) return { kind: 'action', action: data.assignmentAction }; if (data?.assignmentRole) return { kind: 'role', role: data.assignmentRole }; if (data?.canaryAction) return { kind: 'canary-action', action: data.canaryAction }; return null; };
  function restore(captured) {
    const root = body(); if (!root) return; const requested = intent; intent = null;
    if (requested?.kind === 'manage') { const element = root.querySelector(`[data-sensor-row-key="${requested.rowKey}"] [data-assignment-action="manage-toggle"]`); if (element) { element.focus({ preventScroll: true }); return; } }
    if (requested?.kind === 'row-after-removal') { const triggers = Array.from(root.querySelectorAll('[data-assignment-action="manage-toggle"]')), target = triggers[Math.min(requested.index, Math.max(0, triggers.length - 1))] || root.querySelector('[data-assignment-action="assign-probe"]'); if (target) { target.focus({ preventScroll: true }); return; } }
    if (captured?.kind === 'row-action' || captured?.kind === 'row-field') { const attr = captured.kind === 'row-action' ? `data-assignment-action="${captured.action}"` : `data-assignment-field="${captured.field}"`, element = root.querySelector(`[data-sensor-row-key="${captured.rowKey}"] [${attr}]`); if (element) { element.focus({ preventScroll: true }); return; } }
    if (captured) { const attr = captured.kind === 'node-select' ? 'data-canary-role="node-select"' : captured.kind === 'action' ? `data-assignment-action="${captured.action}"` : captured.kind === 'role' ? `data-assignment-role="${captured.role}"` : `data-canary-action="${captured.action}"`, element = root.querySelector(`[${attr}]`); if (element) { element.focus({ preventScroll: true }); return; } }
    const query = selector => root.querySelector(selector); ((view() === 'logical-action' && query('select, input, textarea')) || query('.btn.primary:not(:disabled)') || query('.btn.primary') || query('button, select, input, [tabindex]'))?.focus({ preventScroll: true });
  }
  return { capture, restore, setIntent(next) { intent = next; } };
}

function bindSensorSummaryEvents(body, host) {
  body?.addEventListener('keydown', event => { const menu = event.target.closest?.('[role="menu"]'); if (menu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { const target = menuNavigationTarget(menuItems(menu), event.target, event.key); if (target) { event.preventDefault(); target.focus(); } return; } if (event.key === 'Escape' && host.menuKey()) { event.preventDefault(); host.render({ kind: 'manage', rowKey: host.closeMenu() }); return; } if (event.key === 'Tab' && host.menuKey()) { const rowKey = host.closeMenu(); event.target.closest?.('[role="menu"]')?.setAttribute('hidden', ''); body.querySelector(`[data-sensor-row-key="${rowKey}"] [data-assignment-action="manage-toggle"]`)?.setAttribute('aria-expanded', 'false'); } });
  document.addEventListener('click', event => { if (!host.menuKey() || body?.contains(event.target)) return; host.closeMenu(); host.render(); });
  document.addEventListener('focusin', event => { const key = host.menuKey(); if (!key) return; const row = body?.querySelector(`[data-sensor-row-key="${key}"]`); if (row?.contains(event.target)) return; host.closeMenu(); row?.querySelector('[role="menu"]')?.setAttribute('hidden', ''); row?.querySelector('[data-assignment-action="manage-toggle"]')?.setAttribute('aria-expanded', 'false'); });
}

function createLegacySensorAssignment(host) {
  const paused = new Set();
  const guidance = 'Monitoring paused for probes sharing a label. Verify their labels and calibration on the sensor hub before resuming.';
  function showHolds(body, channels) {
    for (const entry of channels) if (entry.requires_confirmation === true) paused.add(entry.channel);
    const button = document.getElementById('btn-save-sensor-map');
    if (button) button.disabled = paused.size > 0;
    if (!paused.size) return;
    if (!body.querySelector('[data-calibration-hold]')) body.insertAdjacentHTML('afterbegin', `<p role="alert" data-calibration-hold>${guidance}</p>`);
    for (const row of body.querySelectorAll('.sensor-probe-row')) {
      row.querySelectorAll('select,input,.sensor-probe-remove').forEach(control => { control.disabled = true; });
      if (!paused.has(Number(row.dataset.channel))) continue;
      row.querySelectorAll('.sensor-probe-status,.sensor-probe-remove,.setup-check-badge').forEach(item => item.remove());
      row.insertAdjacentHTML('beforeend', '<span class="setup-check-badge warning">Monitoring paused</span>');
    }
  }
  function refreshDetection(channels) {
    const body = document.getElementById('sensor-assignment-body');
    const detection = canaryScanDetectionByChannel(channels);
    const missing = [];
    body.querySelector('.sensor-fault-banner')?.remove();
    for (const row of body.querySelectorAll('.sensor-probe-row')) {
      const channel = Number(row.dataset.channel);
      const detected = detection[channel] ?? null;
      row.querySelectorAll('.sensor-probe-status,.sensor-probe-remove,.setup-check-badge').forEach(item => item.remove());
      row.classList.toggle('missing', detected === false);
      row.insertAdjacentHTML('beforeend', detectionBadge(detected));
      if (detected === false && row.querySelector('.sensor-probe-terrarium').value) {
        missing.push({ detected });
        row.insertAdjacentHTML('beforeend', sensorRemoveButtonHtml(channel));
      }
    }
    body.insertAdjacentHTML('afterbegin', sensorFaultBannerHtml(missing));
    showHolds(body, channels);
  }
  function render(scan) {
    const body = document.getElementById('sensor-assignment-body');
    const actions = document.getElementById('sensor-assignment-actions');
    if (!body) return;
    const channels = Array.isArray(scan?.channels) ? scan.channels : [];
    appState.lastSensorScanByChannel = buildSensorScanSnapshot(channels);
    const html = sensorAssignmentBodyHtml(channels, appState.terrariumsRegistry, host.escapeHtml);
    body.innerHTML = html ?? '<p class="section-desc">No probes detected. Connect SHT31 probes to the multiplexer.</p>';
    paused.clear();
    if (channels.some(entry => entry.requires_confirmation)) refreshDetection(channels);
    else showHolds(body, channels);
    if (actions) actions.hidden = html === null;
    host.markClean();
  }
  async function resolveHistory(probes, snapshot = appState.lastSensorScanByChannel) { let normalized; try { const response = await fetch('/api/sensors/history/exists', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ probes }) }); if (!response.ok) throw new Error('history existence check failed'); const data = await response.json(); normalized = Array.isArray(data?.probes) ? data.probes : []; } catch (_) { host.toast('Could not check for existing sensor history right now. Try saving again in a moment.', 'error'); return { proceed: false }; } const conflicts = computeHistoryReuseConflicts(normalized, snapshot); if (!conflicts.length) return { proceed: true }; const keep = await host.confirm({ title: conflicts.length > 1 ? 'Existing sensor histories found' : 'Existing sensor history found', message: `${conflicts.length > 1 ? 'These labels already have' : 'This label already has'} stored history:\n\n${formatHistoryConflictsList(conflicts)}\n\nKeep this data? New readings will continue the same series.`, icon: '🛰️', confirmLabel: 'Keep & save', cancelLabel: 'Cancel' }); if (!keep) { host.toast('Save cancelled. No sensor assignment changed.', 'info'); return { proceed: false }; } return { proceed: true }; }
  async function save() {
    if (paused.size) return host.toast(guidance, 'error');
    const button = document.getElementById('btn-save-sensor-map');
    const saved = host.captureSaveSnapshot?.();
    const probes = collectAssignedProbes(Array.from(document.querySelectorAll('#sensor-assignment-body .sensor-probe-row')).map(row => ({
      channel: row.dataset.channel,
      terrarium: row.querySelector('.sensor-probe-terrarium')?.value || '',
      label: row.querySelector('.sensor-probe-label')?.value || '',
      originalLabel: row.dataset.originalLabel
    })));
    host.beginOperation?.();
    try {
      if (!(await resolveHistory(probes)).proceed || paused.size) return;
      if (button) { button.disabled = true; button.textContent = 'Saving…'; }
      const response = await fetch('/api/sensors/map', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ probes }) });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.code === 'PI_OFFLINE' ? 'Sensor hub is offline.' : data.error || 'Failed to save sensor assignment');
      }
      host.toast('Sensor assignment saved. Changes apply on the next reading cycle (within ~15 min).', 'success');
      if (host.reloadAfterSave) await host.reloadAfterSave(saved);
      else await host.reload();
    } catch (error) {
      host.toast(error.message, 'error');
    } finally {
      host.endOperation?.();
      if (button) { button.disabled = paused.size > 0; button.textContent = 'Save Sensor Assignment'; }
    }
  }
  async function remove(channel) {
    if (paused.size) return host.toast(guidance, 'error');
    const row = document.querySelector(`#sensor-assignment-body .sensor-probe-row[data-channel="${channel}"]`), label = (row?.querySelector('.sensor-probe-label')?.value || '').trim();
    if (!await host.confirm({ title: `Remove ${label || `channel ${channel}`}?`, message: `Remove ${label ? `“${label}” (channel ${channel})` : `the probe on channel ${channel}`}? This clears its assignment. If the sensor is just unplugged, re-seat it instead — it will reconnect on its own.`, icon: '🛰️', confirmLabel: 'Remove assignment', cancelLabel: 'Cancel', variant: 'danger' })) return;
    if (!paused.size) { row?.remove(); await save(); }
  }
  return { render, refreshDetection, resolveHistory, save, remove };
}

export {
  sensorSummaryHtml,
  assignmentPickerHtml,
  purposeCapabilityMessage,
  menuNavigationTarget,
  createSensorSummaryController,
  createSensorFocusController,
  bindSensorSummaryEvents,
  createLegacySensorAssignment
};
