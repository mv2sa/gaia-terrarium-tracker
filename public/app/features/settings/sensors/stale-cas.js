import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import { bindEditor, logicalMode, publishProjection, readProjection } from './editor-binding.js';
import { updateSettingsDirtyIndicator } from '../state.js';
import {
  sensorsState,
  renderHooks,
  escapeHtml,
  currentAssignmentViewModel,
  markAuthoritativeConnectionsClean,
  captureAssignmentFocus,
  restoreAssignmentFocus,
  assignmentApi
} from './state.js';

export function renderAssignmentStaleCasBanner({ retryFailed = false, controlsUnavailable = false } = {}) {
  const body = document.getElementById('sensor-assignment-body');
  if (!body) return;
  if (!sensorsState.assignmentStaleCasContext) {
    const viewModel = currentAssignmentViewModel();
    sensorsState.assignmentStaleCasContext = { nodeId: viewModel.nodeId, baseVersion: viewModel.nodeVersion };
  }
  const focused = captureAssignmentFocus();
  sensorsState.assignmentView = 'stale-cas';
  const retryNote = retryFailed
    ? '<p class="section-desc" role="alert">The reload itself failed. Your edits are still safely preserved \u2014 try Reload map again.</p>'
    : '';
  body.innerHTML = `
    <div class="sensor-canary-panel" role="alert">
      <p class="section-desc">${controlsUnavailable ? 'Assignment controls could not be verified. Your edits are kept here.' : 'The sensor map changed on the server since you started editing. Your edits here are preserved — nothing was lost — but the current map must be reloaded and reviewed before trying again.'}</p>
      ${retryNote}
      <button type="button" class="btn secondary" data-assignment-action="reload-stale-map">Reload map</button>
    </div>`;
  restoreAssignmentFocus(focused);
}

function renderAssignmentStaleCasConflict({ nodeGone = false, pinnedNodeId = null, boundNodePending = false, identityChanged = false, disabled = false } = {}) {
  const body = document.getElementById('sensor-assignment-body');
  if (!body) return;
  const focused = captureAssignmentFocus();
  sensorsState.assignmentView = 'stale-cas-conflict';
  const reason = disabled ? 'Assignment controls are off or have changed.' : identityChanged ? 'An edited series no longer has the same identity.' : nodeGone
    ? 'This node no longer appears in the current sensor map.'
    : boundNodePending
      ? 'This node itself now has its own pending or blocked operation.'
      : `Node <code>${escapeHtml(pinnedNodeId)}</code> now has an unresolved operation blocking every other node install-wide.`;
  const guidance = 'Your edits are kept here. Retry after the conflict clears or discard them to view the current map.';
  body.innerHTML = `
    <div class="sensor-canary-panel" role="alert">
      <p class="section-desc">Your edits could not be safely restored here: ${reason} ${guidance}</p>
      <button type="button" class="btn secondary" data-assignment-action="reload-stale-map">Reload map</button>
      <button type="button" class="btn danger" data-assignment-action="reload-stale-conflict-discard">Discard edits and view current map</button>
    </div>`;
  restoreAssignmentFocus(focused);
}

// A save replaces the complete map. Carry only the keeper's own changes onto
// the refreshed source; never turn a concurrent addition into a removal.
function restoreRows(before, after, draft) {
  const same = (a, b) => a.terrarium === b.terrarium && a.label === b.label;
  for (const old of before) {
    const latest = after.find(probe => same(probe, old));
    if (old.series_id && latest && latest.series_id !== old.series_id) return null;
  }
  const restored = [];
  for (const row of draft) {
    if (row.removed) continue;
    const original = before.find(probe => probe.terrarium === row.originalTerrarium && probe.label === row.originalLabel);
    if (!original) { restored.push(row); continue; }
    const latest = after.find(probe => same(probe, original));
    const edited = !same(original, row) || row.channel !== original.channel;
    if (!latest && edited) return null;
    if (!latest) continue;
    const [base] = sensorAssignment.buildEditorRowsFromActive([latest]);
    for (const field of ['channel', 'terrarium', 'label']) {
      if (row[field] !== original[field]) base[field] = row[field];
    }
    restored.push(base);
  }
  const added = after.filter(probe => !before.some(old => same(old, probe)));
  return restored.concat(sensorAssignment.buildEditorRowsFromActive(added));
}

export async function reloadAfterStaleCas() {
  const staleContext = sensorsState.assignmentStaleCasContext;
  if (!staleContext || staleContext.loading || staleContext.nodeId !== sensorsState.assignmentSelectedNodeId ||
      staleContext.baseVersion !== currentAssignmentViewModel().nodeVersion) return;
  const bound = bindEditor();
  const current = () => bound() && sensorsState.assignmentStaleCasContext === staleContext;
  staleContext.loading = true;
  try {
    const snapshot = await readProjection(await assignmentApi().fetchMap());
    if (!current()) return;
    if (logicalMode(snapshot.mapCapabilities) < 0 || snapshot.mapCapabilities.logicalSeriesAvailable !== sensorsState.assignmentCapabilities.logicalSeriesAvailable) {
      staleContext.snapshot = snapshot;
      renderAssignmentStaleCasConflict({ disabled: true });
      return;
    }
    const validMaps = sensorAssignment.selectValidCanaryNodeMaps(snapshot.maps);
    const sameNodeMap = validMaps.find(m => m.node_id === staleContext.nodeId);
    const unresolvedMap = sensorAssignment.findCanaryUnresolvedNodeMap(validMaps);
    const blockedByDifferentNode = unresolvedMap && unresolvedMap.node_id !== staleContext.nodeId;
    const boundNodeNowPending = !!(sameNodeMap && sameNodeMap.unresolved_operation);
    const before = currentAssignmentViewModel().editableProbes;
    const after = sensorAssignment.splitHeaterProbes(sameNodeMap?.probes).editableProbes;
    const rows = restoreRows(before, after, sensorsState.assignmentDraftRows);
    if (!sameNodeMap || blockedByDifferentNode || boundNodeNowPending || !rows) {
      staleContext.snapshot = snapshot;
      renderAssignmentStaleCasConflict({
        identityChanged: Boolean(sameNodeMap && !rows),
        nodeGone: !sameNodeMap,
        pinnedNodeId: blockedByDifferentNode ? unresolvedMap.node_id : null,
        boundNodePending: boundNodeNowPending
      });
      return;
    }
    publishProjection(snapshot);
    markAuthoritativeConnectionsClean(after);
    sensorsState.assignmentDraftRows = rows;
    sensorsState.assignmentRemoveAllConfirmed = false;
    sensorsState.assignmentStaleCasContext = null;
    renderHooks.renderEditorFromDraft();
    updateSettingsDirtyIndicator();
  } catch (_) {
    if (current()) renderAssignmentStaleCasBanner({ retryFailed: true });
  } finally {
    staleContext.loading = false;
  }
}

export function discardStaleCasConflict() {
  const snapshot = sensorsState.assignmentStaleCasContext?.snapshot;
  if (!snapshot) return;
  publishProjection(snapshot);
  sensorsState.assignmentDraftRows = [];
  sensorsState.assignmentRemoveAllConfirmed = false;
  sensorsState.assignmentStaleCasContext = null;
  sensorsState.assignmentSelectedNodeId = '';
  renderHooks.renderAssignmentFull();
}
