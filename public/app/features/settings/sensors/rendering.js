import { appState } from '../../../app-state.js';
import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import { isSettingsFormDirty, markSettingsFormClean } from '../state.js';
import {
  sensorsState,
  escapeHtml,
  currentAssignmentViewModel,
  captureAssignmentFocus,
  restoreAssignmentFocus,
  readDraftRowsFromDom
} from './state.js';

function capabilityState() {
  if (sensorsState.assignmentProjectionState === 'ready') {
    return sensorsState.assignmentLogicalProjection?.capabilityState || 'malformed';
  }
  return sensorsState.assignmentProjectionState === 'invalid' ? 'malformed' : sensorsState.assignmentProjectionState;
}

const summaryState = draft => ({
  draft,
  logicalMode: sensorsState.assignmentLogicalSeriesAvailable,
  projectionState: sensorsState.assignmentProjectionState,
  projection: sensorsState.assignmentLogicalProjection,
  capabilities: sensorsState.assignmentCapabilities,
  capabilityState: capabilityState(),
  locked: sensorsState.assignmentMutationLocked
});

export function renderSummary({ markClean = false } = {}) {
  if (sensorsState.assignmentProjectionUnavailable) return;
  if (!markClean && (sensorsState.assignmentDraftRows.length || isSettingsFormDirty('sensorAssignment'))) {
    renderEditorFromDraft();
    return;
  }
  const body = document.getElementById('sensor-assignment-body');
  const viewModel = currentAssignmentViewModel();
  if (!body) return;
  const captured = captureAssignmentFocus();
  body.innerHTML = sensorsState.summary.render(viewModel, summaryState(false));
  sensorsState.assignmentView = 'editor';
  if (sensorsState.assignmentMutationLocked) {
    body.querySelectorAll('button,select,input,textarea').forEach(control => { control.disabled = true; });
  }
  restoreAssignmentFocus(captured);
  if (markClean) markSettingsFormClean('sensorAssignment');
}

export const addGenericProbe = channel => {
  sensorsState.assignmentDraftRows = [
    ...readDraftRowsFromDom(),
    { channel, terrarium: '', label: '', originalChannel: channel, originalTerrarium: '', originalLabel: '' }
  ];
  renderEditorFromDraft();
};

function renderSummaryDraft() {
  const body = document.getElementById('sensor-assignment-body');
  const viewModel = currentAssignmentViewModel();
  if (!body || !viewModel.available) return;
  sensorsState.summary.applyDraft(viewModel, sensorsState.assignmentDraftRows);
  const captured = captureAssignmentFocus();
  sensorsState.assignmentView = 'editor-draft';
  body.innerHTML = sensorsState.summary.render(viewModel, summaryState(true));
  sensorsState.assignmentView = 'editor';
  restoreAssignmentFocus(captured);
}

export function renderAssignmentFull() {
  const body = document.getElementById('sensor-assignment-body');
  const actions = document.getElementById('sensor-assignment-actions');
  if (!body) return;
  sensorsState.assignmentView = 'editor';
  sensorsState.assignmentDraftRows = [];

  const focused = captureAssignmentFocus();

  if (sensorsState.assignmentProjectionUnavailable) {
    sensorsState.assignmentView = 'projection-unavailable';
    body.innerHTML = '<div class="sensor-canary-panel" role="alert"><p class="section-desc">The saved request could not be confirmed. Retry before making another change.</p><button type="button" class="btn secondary" data-canary-action="retry-projection">Retry</button></div>';
  } else {
    const viewModel = currentAssignmentViewModel();
    if (viewModel.available) sensorsState.assignmentSelectedNodeId = viewModel.selectedNodeId;
    if (viewModel.pending) {
      body.innerHTML = sensorAssignment.pendingAssignmentHtml(viewModel, {
        terrariumsRegistry: appState.terrariumsRegistry,
        escapeHtml
      });
    } else if (sensorsState.assignmentCapabilities?.logicalSeriesAvailable && sensorsState.assignmentProjectionState !== 'idle') {
      if (sensorsState.assignmentProjectionState === 'loading') {
        body.innerHTML = '<p class="section-desc">Loading logical sensor details…</p>';
      } else {
        body.innerHTML = sensorsState.summary.render(viewModel, summaryState(false));
      }
    } else {
      body.innerHTML = sensorAssignment.canaryAssignmentBodyHtml(viewModel, {
        terrariumsRegistry: appState.terrariumsRegistry,
        escapeHtml
      }, sensorsState.assignmentLogicalSeriesAvailable);
    }
  }
  if (sensorsState.assignmentLogicalSeriesAvailable < 0 && !sensorsState.assignmentCapabilities?.logicalSeriesAvailable) {
    body.querySelectorAll('[data-assignment-action]').forEach(button => {
      button.hidden = !['rescan', 'cancel'].includes(button.dataset.assignmentAction);
    });
  }
  if (actions) actions.hidden = true;
  restoreAssignmentFocus(focused);
  markSettingsFormClean('sensorAssignment');
}

export function renderEditorFromDraft() {
  if (sensorsState.assignmentProjectionUnavailable) return;
  const body = document.getElementById('sensor-assignment-body');
  if (!body) return;
  const viewModel = currentAssignmentViewModel();
  if (!viewModel.available) {
    renderAssignmentFull();
    return;
  }
  if (sensorsState.assignmentCapabilities?.logicalSeriesAvailable && sensorsState.assignmentProjectionState === 'ready') {
    // An empty draft explicitly removes all keeper-managed rows. The previous
    // summary may still contain series that disappeared during a rebase.
    renderSummaryDraft();
    return;
  }
  const focused = captureAssignmentFocus();
  body.innerHTML = `
    <p class="sensor-canary-note">Node <code>${escapeHtml(viewModel.nodeId)}</code> \u00b7 version <code>${escapeHtml(viewModel.nodeVersion)}</code></p>
    ${sensorAssignment.assignmentEditorRowsSectionHtml(viewModel, sensorsState.assignmentDraftRows, {
      terrariumsRegistry: appState.terrariumsRegistry,
      escapeHtml
    }, sensorsState.assignmentLogicalSeriesAvailable)}`;
  sensorsState.assignmentView = 'editor';
  restoreAssignmentFocus(focused);
}

export function refreshAssignmentDetectionAnnotations() {
  if (sensorsState.assignmentProjectionUnavailable || !['editor', 'editor-draft'].includes(sensorsState.assignmentView)) return;
  const viewModel = currentAssignmentViewModel();
  if (!viewModel.available || viewModel.pending) return;
  if (sensorsState.assignmentCapabilities?.logicalSeriesAvailable && sensorsState.assignmentProjectionState === 'ready') {
    renderSummary();
    return;
  }
  const body = document.getElementById('sensor-assignment-body');
  if (!body) return;
  const detectionByChannel = {};
  viewModel.probeRows.forEach(row => { detectionByChannel[row.channel] = row.detected; });

  body.querySelectorAll('.sensor-assignment-editor-row').forEach(row => {
    const channelSelect = row.querySelector('[data-assignment-field="channel"]');
    const channel = Number(channelSelect?.value);
    const detected = Object.hasOwn(detectionByChannel, channel) ? detectionByChannel[channel] : null;
    const badge = row.querySelector('.setup-check-badge');
    const badgeHtml = detected === null ? '' : `<span class="setup-check-badge ${detected ? 'ok">Live' : 'warning">Not detected'}</span>`;
    if (badgeHtml) {
      if (badge) badge.outerHTML = badgeHtml;
      else channelSelect?.insertAdjacentHTML('afterend', badgeHtml);
    } else if (badge) {
      badge.remove();
    }
  });

  const draftRows = readDraftRowsFromDom();
  const suggestionsContainer = document.getElementById('sensor-assignment-suggestions');
  if (sensorsState.assignmentLogicalSeriesAvailable < 0) return;
  const suggestions = sensorAssignment.computeUnassignedSuggestions({
    heaterProbes: viewModel.heaterProbes,
    draftRows,
    detectedChannels: viewModel.detectedChannels
  });
  const suggestionsHtml = suggestions.map(channel =>
    `<div class="sensor-assignment-suggestion-row" data-channel="${channel}"><span>Channel ${channel} · Live</span><button type="button" class="btn secondary small" data-assignment-action="assign-suggestion" data-suggest-channel="${channel}" aria-label="Assign ${channel} on ${escapeHtml(viewModel.nodeId)}">Assign</button></div>`
  ).join('');
  if (suggestionsContainer) {
    if (suggestions.length) {
      suggestionsContainer.innerHTML = suggestionsHtml;
    } else {
      if (suggestionsContainer.previousElementSibling?.classList.contains('sensor-canary-label')) {
        suggestionsContainer.previousElementSibling.remove();
      }
      suggestionsContainer.remove();
    }
  } else if (suggestions.length) {
    const rowsContainer = document.getElementById('sensor-assignment-rows');
    rowsContainer?.insertAdjacentHTML('afterend', `<p class="sensor-canary-label">Detected, not yet assigned</p><div id="sensor-assignment-suggestions">${suggestionsHtml}</div>`);
  }
}
