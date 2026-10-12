import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import {
  sensorsState,
  renderHooks,
  escapeHtml,
  currentAssignmentViewModel,
  captureAssignmentFocus,
  restoreAssignmentFocus,
  assignmentApi
} from './state.js';

export function renderAssignmentStaleCasBanner({ retryFailed = false } = {}) {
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
      <p class="section-desc">The sensor map changed on the server since you started editing. Your edits here are preserved \u2014 nothing was lost \u2014 but the current map must be reloaded and reviewed before trying again.</p>
      ${retryNote}
      <button type="button" class="btn secondary" data-assignment-action="reload-stale-map">Reload map</button>
    </div>`;
  restoreAssignmentFocus(focused);
}

function renderAssignmentStaleCasConflict({ nodeGone = false, pinnedNodeId = null, boundNodePending = false } = {}) {
  const body = document.getElementById('sensor-assignment-body');
  if (!body) return;
  const focused = captureAssignmentFocus();
  sensorsState.assignmentView = 'stale-cas-conflict';
  const reason = nodeGone
    ? 'This node no longer appears in the current sensor map.'
    : boundNodePending
      ? 'This node itself now has its own pending or blocked operation.'
      : `Node <code>${escapeHtml(pinnedNodeId)}</code> now has an unresolved operation blocking every other node install-wide.`;
  const guidance = boundNodePending
    ? 'They cannot be shown alongside that request \u2014 continue with the current pending/read-only state below. You will need to redo any changes you still want once it clears.'
    : 'They cannot be shown against a different node, so this reloads to the current state \u2014 you will need to redo any changes you still want.';
  const actionLabel = boundNodePending ? 'View current state' : 'Reload sensor card';
  body.innerHTML = `
    <div class="sensor-canary-panel" role="alert">
      <p class="section-desc">Your edits could not be safely restored here: ${reason} ${guidance}</p>
      <button type="button" class="btn secondary" data-assignment-action="reload-stale-conflict-discard">${actionLabel}</button>
    </div>`;
  restoreAssignmentFocus(focused);
}

export async function reloadAfterStaleCas() {
  const staleContext = sensorsState.assignmentStaleCasContext;
  try {
    const resp = await assignmentApi().fetchMap();
    if (!resp.ok) throw new Error('reload failed');
    const data = await resp.json();
    if (!sensorAssignment.isV8SensorMapResponse(data)) throw new Error('reload failed');
    sensorsState.assignmentMaps = data;
    const validMaps = sensorAssignment.selectValidCanaryNodeMaps(data);
    const sameNodeMap = validMaps.find(m => m.node_id === staleContext?.nodeId);
    const unresolvedMap = sensorAssignment.findCanaryUnresolvedNodeMap(validMaps);
    const blockedByDifferentNode = unresolvedMap && unresolvedMap.node_id !== staleContext?.nodeId;
    const boundNodeNowPending = !!(sameNodeMap && sameNodeMap.unresolved_operation);
    if (!sameNodeMap || blockedByDifferentNode || boundNodeNowPending) {
      renderAssignmentStaleCasConflict({
        nodeGone: !sameNodeMap,
        pinnedNodeId: blockedByDifferentNode ? unresolvedMap.node_id : null,
        boundNodePending: boundNodeNowPending
      });
      return;
    }
    sensorsState.assignmentSelectedNodeId = staleContext.nodeId;
    sensorsState.assignmentRemoveAllConfirmed = false;
    sensorsState.assignmentStaleCasContext = null;
    renderHooks.renderEditorFromDraft();
  } catch (_) {
    renderAssignmentStaleCasBanner({ retryFailed: true });
  }
}

export function discardStaleCasConflict() {
  sensorsState.assignmentDraftRows = [];
  sensorsState.assignmentRemoveAllConfirmed = false;
  sensorsState.assignmentStaleCasContext = null;
  sensorsState.assignmentSelectedNodeId = '';
  renderHooks.renderAssignmentFull();
}
