import { appState } from '../../app-state.js';
import * as sensorAssignment from '../../domain/sensor-assignment.js';
import { bindLiveValidityClearing } from '../../core/form-validation.js';
import {
  confirmDiscardSettingsChanges,
  isSettingsFormDirty,
  resetSettingsDirtyTrackers,
  setSettingsCapabilityEmpty,
  shouldConfirmSensorRescan
} from './state.js';

import {
  sensorsState,
  LOGICAL_SERIES_ANNOTATION_WAIT_MS,
  setRenderHooks,
  invalid,
  escapeHtml,
  showConfirmDialog,
  showToast,
  getActiveTerrarium,
  getTerrariumName,
  currentAssignmentViewModel,
  readDraftRowsFromDom,
  invalidateReview,
  sensorUi,
  v10,
  crossNodeController,
  purposeController,
  assignmentApi,
  initSensorsState,
  beginSensorOperation,
  endSensorOperation,
  captureSensorContext,
  sensorContextIsCurrent
} from './sensors/state.js';

import {
  renderAssignmentStaleCasBanner,
  reloadAfterStaleCas,
  discardStaleCasConflict
} from './sensors/stale-cas.js';

import {
  buildCurrentReviewModel,
  currentReviewAttempt,
  renderAssignmentReview,
  assignmentFieldMessages,
  openAssignmentReview,
  retryAssignmentReview,
  closeAssignmentReview
} from './sensors/review.js';

import {
  activeProbeForLogicalAction,
  renderLogicalAction,
  openLogicalAction,
  reviewLogicalAction
} from './sensors/logical-action.js';

import {
  renderSummary,
  addGenericProbe,
  renderAssignmentFull,
  renderEditorFromDraft,
  refreshAssignmentDetectionAnnotations
} from './sensors/rendering.js';

setRenderHooks({
  loadSensorAssignment,
  renderEditorFromDraft,
  renderAssignmentStaleCasBanner,
  renderAssignmentFull,
  settleAssignmentProjectionAfterMutation,
  renderSummary
});

const lowestFreeChannel = (heaterProbes, draftRows) => {
  const used = new Set([...heaterProbes, ...draftRows].map(p => p.channel));
  return sensorAssignment.CHANNEL_OPTIONS.find(c => !used.has(c)) ?? 0;
};

export function init(ctx) {
  return initSensorsState(ctx);
}

export async function loadSensorAssignment({ admit = false } = {}) {
  const expectedEpoch = sensorsState.assignmentLoadEpoch + 1;
  const ctx = sensorsState.activeCtx;
  try {
    return await loadSensorAssignmentCurrent({ admit });
  } finally {
    if (sensorsState.activeCtx === ctx && sensorsState.assignmentLoadEpoch === expectedEpoch) sensorsState.assignmentLoading = false;
  }
}

async function loadSensorAssignmentCurrent({ admit }) {
  const section = document.getElementById('sensor-assignment-section');
  const body = document.getElementById('sensor-assignment-body');
  const actions = document.getElementById('sensor-assignment-actions');
  if (!section || !body) return;

  const isAdmitted = admit === true;
  if (!isAdmitted && isSettingsFormDirty('sensorAssignment')) {
    return;
  }

  const epoch = ++sensorsState.assignmentLoadEpoch;
  const context = captureSensorContext();
  const current = () => sensorContextIsCurrent(context);
  resetSettingsDirtyTrackers(['sensorAssignment']);
  sensorsState.assignmentLoading = true;
  invalidateReview();

  if (appState.demoModeActive) {
    sensorsState.assignmentLoading = false;
    sensorsState.assignmentV8Active = false;
    setSettingsCapabilityEmpty('sensor-assignment-section', true, {
      title: 'Sensor hardware unavailable in Demo Mode',
      message: ''
    });
    body.innerHTML = '<p class="section-desc">Arcadia uses deterministic synthetic telemetry. Physical probe assignment and sensor-bus rescans are available only for live enclosures.</p>';
    if (actions) actions.hidden = true;
    resetSettingsDirtyTrackers(['sensorAssignment']);
    return;
  }
  setSettingsCapabilityEmpty('sensor-assignment-section', true, {
    title: 'Sensors not configured',
    message: ''
  });
  body.innerHTML = '<p class="section-desc">Loading sensor probes…</p>';
  if (actions) actions.hidden = true;

  let mapPayload;
  try {
    const resp = await assignmentApi().fetchMap();
    if (!current()) return;
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      throw new Error(data.code === 'PI_OFFLINE' ? '__offline__' : (data.error || data.code || 'Failed to load sensors'));
    }
    const capabilities = (await v10()).parseSensorMapCapabilities(resp.headers);
    mapPayload = await resp.json();
    if (!current()) return;
    sensorsState.assignmentCapabilities = capabilities;
    sensorsState.assignmentLogicalSeriesAvailable = sensorsState.assignmentCapabilities.logicalSeriesAvailable
      ? sensorsState.assignmentCapabilities.assignmentControlsEnabled ? 1 : -1
      : 0;
    if (sensorsState.assignmentCapabilities.malformed) sensorsState.assignmentLogicalSeriesAvailable = -1;
  } catch (err) {
    if (!current()) return;
    sensorsState.assignmentLoading = false;
    body.innerHTML = `<p class="section-desc">${err.message === '__offline__'
      ? 'Sensor hub is offline. Probe assignment is unavailable right now.'
      : 'Could not load sensor probes: ' + escapeHtml(err.message)}</p>`;
    resetSettingsDirtyTrackers(['sensorAssignment']);
    return;
  }

  if (sensorAssignment.isV8SensorMapResponse(mapPayload)) {
    await sensorUi();
    if (!current()) return;
    sensorsState.assignmentLoading = false;
    loadAssignmentEditor(mapPayload);
    if (sensorsState.assignmentLogicalSeriesAvailable) {
      await Promise.race([
        enrichAssignmentLogicalSeries(mapPayload, epoch),
        new Promise(resolve => setTimeout(resolve, LOGICAL_SERIES_ANNOTATION_WAIT_MS))
      ]);
    }
    return;
  }

  sensorsState.assignmentV8Active = false;
  if (getActiveTerrarium().has_sensors === false) {
    sensorsState.assignmentLoading = false;
    setSettingsCapabilityEmpty('sensor-assignment-section', false, {
      title: 'Sensors not configured',
      message: `Sensors are not enabled for ${getTerrariumName()} yet. Enable sensors in Dashboard Configuration before assigning probes.`
    });
    body.innerHTML = '';
    if (actions) actions.hidden = true;
    resetSettingsDirtyTrackers(['sensorAssignment']);
    return;
  }

  try {
    const resp = await fetch('/api/sensors/scan');
    if (!current()) return;
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      throw new Error(data.code === 'PI_OFFLINE' ? '__offline__' : (data.error || 'Failed to load sensors'));
    }
    const scan = await resp.json();
    if (!current()) return;
    sensorsState.assignmentLoading = false;
    await renderSensorAssignment(scan, context);
  } catch (err) {
    if (!current()) return;
    sensorsState.assignmentLoading = false;
    body.innerHTML = `<p class="section-desc">${err.message === '__offline__'
      ? 'Sensor hub is offline. Probe assignment is unavailable right now.'
      : 'Could not load sensor probes: ' + escapeHtml(err.message)}</p>`;
    resetSettingsDirtyTrackers(['sensorAssignment']);
  }
}

async function enrichAssignmentLogicalSeries(mapPayload, epoch) {
  const context = captureSensorContext();
  try {
    const format = sensorsState.assignmentCapabilities?.requestedFormat || 'v1';
    if (format === 'v2') sensorsState.assignmentProjectionState = 'loading';
    const logicalResp = await assignmentApi().fetchLogicalSeries(format);
    if (!sensorContextIsCurrent(context)) return;
    if (!logicalResp.ok) {
      if (format === 'v2') {
        sensorsState.assignmentProjectionState = 'invalid';
        if (epoch === sensorsState.assignmentLoadEpoch && !isSettingsFormDirty('sensorAssignment')) renderAssignmentFull();
      }
      return;
    }
    const logicalSeriesPayload = await logicalResp.json();
    if (epoch !== sensorsState.assignmentLoadEpoch || !sensorContextIsCurrent(context)) return;
    if (isSettingsFormDirty('sensorAssignment')) return;
    if (format === 'v1' && logicalSeriesPayload?.contract_version !== 'sensor-logical-series-browser-v1') return;
    const parsed = sensorsState.sensorV10.parseLogicalSeriesProjection(logicalSeriesPayload, {
      format, mapCapabilities: sensorsState.assignmentCapabilities, responseHeaders: logicalResp.headers
    });
    if (format === 'v2') {
      sensorsState.assignmentLogicalProjection = parsed;
      sensorsState.assignmentProjectionState = parsed.valid ? 'ready' : 'invalid';
      if (!parsed.valid) {
        sensorsState.assignmentLogicalSeriesAvailable = -1;
        sensorsState.assignmentMaps = mapPayload;
        renderAssignmentFull();
        return;
      }
    } else {
      sensorsState.assignmentLogicalProjection = parsed.valid ? parsed : null;
      sensorsState.assignmentProjectionState = parsed.valid ? 'ready' : 'idle';
    }
    sensorsState.assignmentMaps = sensorAssignment.attachLogicalSeriesToMaps(mapPayload, format === 'v2' ? {
      contract_version: 'sensor-logical-series-browser-v2', series: parsed.series
    } : logicalSeriesPayload);
    renderAssignmentFull();
  } catch (_) {
    if (epoch !== sensorsState.assignmentLoadEpoch || !sensorContextIsCurrent(context)) return;
    if (sensorsState.assignmentCapabilities?.requestedFormat !== 'v2') return;
    sensorsState.assignmentProjectionState = 'invalid';
    sensorsState.assignmentLogicalSeriesAvailable = -1;
    if (!isSettingsFormDirty('sensorAssignment')) renderAssignmentFull();
  }
}

function loadAssignmentEditor(maps) {
  sensorsState.assignmentV8Active = true;
  sensorsState.assignmentMaps = maps;
  sensorsState.assignmentSelectedNodeId = '';
  sensorsState.assignmentScanChannels = [];
  sensorsState.assignmentProjectionUnavailable = false;
  sensorsState.assignmentView = 'editor';
  sensorsState.assignmentDraftRows = [];
  sensorsState.assignmentRemoveAllConfirmed = false;
  sensorsState.assignmentLogicalAction = null;
  sensorsState.purpose?.reset();
  sensorsState.assignmentStaleCasContext = null;
  sensorsState.summary.reset(sensorsState.assignmentLoadEpoch);
  sensorsState.assignmentMutationLocked = false;
  sensorsState.assignmentMutationLockOwner = null;
  sensorsState.crossNode?.reset();
  const epoch = sensorsState.assignmentLoadEpoch;
  renderAssignmentFull();
  fetchAssignmentScanAnnotation(epoch);
}

async function fetchAssignmentScanAnnotation(epoch) {
  const context = captureSensorContext();
  try {
    const resp = await assignmentApi().fetchScan();
    if (epoch !== sensorsState.assignmentLoadEpoch || !sensorContextIsCurrent(context)) return;
    if (resp.ok) {
      const data = await resp.json();
      if (epoch !== sensorsState.assignmentLoadEpoch || !sensorContextIsCurrent(context)) return;
      sensorsState.assignmentScanChannels = Array.isArray(data?.channels) ? data.channels : [];
      refreshAssignmentDetectionAnnotations();
    }
  } catch (_) {
  }
}

async function refetchAssignmentProjection(context = captureSensorContext(), publication = captureSensorContext()) {
  try {
    if (sensorsState.assignmentCapabilities?.logicalSeriesAvailable && !sensorsState.sensorV10) await v10();
    if (!sensorContextIsCurrent(context)) return false;
    const resp = await assignmentApi().fetchMap();
    if (!resp.ok) return false;
    const data = await resp.json();
    if (!sensorContextIsCurrent(context)) return false;
    if (!sensorAssignment.isV8SensorMapResponse(data)) return false;
    let maps = data;
    let projection = null;
    if (sensorsState.assignmentLogicalSeriesAvailable) try {
      const format = sensorsState.assignmentCapabilities?.requestedFormat || 'v1';
      const resp = await assignmentApi().fetchLogicalSeries(format);
      if (!sensorContextIsCurrent(context) || !resp.ok) return false;
      {
        const payload = await resp.json();
        if (!sensorContextIsCurrent(context)) return false;
        const parsed = sensorsState.sensorV10.parseLogicalSeriesProjection(payload, { format, mapCapabilities: sensorsState.assignmentCapabilities, responseHeaders: resp.headers });
        if (!parsed.valid) return false;
        projection = parsed;
        maps = sensorAssignment.attachLogicalSeriesToMaps(data, {
          contract_version: format === 'v2' ? 'sensor-logical-series-browser-v2' : 'sensor-logical-series-browser-v1',
          series: parsed.series
        });
      }
    } catch (_) {
      return false;
    }
    if (!sensorContextIsCurrent(publication, { draft: true })) return false;
    sensorsState.assignmentMaps = maps;
    if (projection) {
      sensorsState.assignmentLogicalProjection = projection;
      sensorsState.assignmentProjectionState = 'ready';
    }
    sensorsState.assignmentProjectionUnavailable = false;
    sensorsState.assignmentDraftRows = [];
    sensorsState.assignmentRemoveAllConfirmed = false;
    sensorsState.assignmentLogicalAction = null;
    sensorsState.crossNode?.reset();
    renderAssignmentFull();
    return true;
  } catch (_) {
    return false;
  }
}

async function settleAssignmentProjectionAfterMutation(context = captureSensorContext()) {
  if (!sensorContextIsCurrent(context)) return;
  const publication = captureSensorContext();
  const confirmed = await refetchAssignmentProjection(context, publication);
  if (!sensorContextIsCurrent(context)) return;
  if (!confirmed && !sensorContextIsCurrent(publication, { draft: true })) return;
  if (!confirmed) {
    sensorsState.assignmentProjectionUnavailable = true;
    renderAssignmentFull();
  }
}

async function retryAssignmentProjection() {
  const btn = document.querySelector('#sensor-assignment-body [data-canary-action="retry-projection"]');
  if (btn) { btn.disabled = true; btn.textContent = 'Retrying…'; }
  const opId = 'retry-projection';
  beginSensorOperation(opId);
  try {
    await settleAssignmentProjectionAfterMutation();
  } finally {
    endSensorOperation(opId);
  }
}

async function confirmAssignment() {
  const state = sensorsState.assignmentLogicalAction;
  if (!state || state.kind !== 'assign' || state.step !== 'review') return;
  const context = captureSensorContext();
  const viewModel = currentAssignmentViewModel();
  let operationId;
  try { operationId = sensorAssignment.generateCanaryOperationId(); } catch (err) { showToast(err.message, 'error'); return; }
  const request = sensorAssignment.buildFirstAssignmentRequest({ operationId, nodeId: viewModel.nodeId, baseVersion: viewModel.nodeVersion, destination: { channel: state.nextChannel, terrarium: state.nextTerrarium, name: state.nextName, purpose: state.nextPurpose } });
  const opId = `assign:${operationId}`;
  beginSensorOperation(opId);
  try {
    const resp = await assignmentApi().assignSeries(request);
    const data = await resp.json().catch(() => ({}));
    if (!sensorContextIsCurrent(context, { draft: true })) return;
    if (!resp.ok) throw new Error(data.error || data.code || 'Could not request assignment.');
    showToast('Assignment requested.', 'success');
    sensorsState.assignmentLogicalAction = null;
    await settleAssignmentProjectionAfterMutation(context);
  } catch (err) {
    if (!sensorContextIsCurrent(context, { draft: true })) return;
    sensorsState.assignmentLogicalAction = { ...state, error: err.message };
    renderLogicalAction();
  } finally {
    endSensorOperation(opId);
  }
}

async function confirmRename() {
  const state = sensorsState.assignmentLogicalAction;
  if (!state || state.kind !== 'rename' || state.step !== 'review') return;
  const context = captureSensorContext();
  const latestProbe = activeProbeForLogicalAction(state);
  if (!latestProbe || latestProbe.series_id !== state.seriesId || latestProbe.name_version !== state.nameVersion) {
    sensorsState.assignmentLogicalAction = { ...state, error: 'This sensor changed while you were reviewing it. Reload the sensor card before renaming.' };
    renderLogicalAction();
    return;
  }
  let operationId;
  try { operationId = sensorAssignment.generateCanaryOperationId(); } catch (err) { showToast(err.message, 'error'); return; }
  const button = document.querySelector('[data-assignment-action="rename-confirm"]');
  if (button) { button.disabled = true; button.textContent = 'Renaming…'; }
  const opId = `rename:${operationId}`;
  beginSensorOperation(opId);
  try {
    const request = sensorAssignment.buildRenameRequest({ operationId, baseNameVersion: state.nameVersion, name: state.nextName });
    const resp = await assignmentApi().renameSeries(state.seriesId, request);
    const data = await resp.json().catch(() => ({}));
    if (!sensorContextIsCurrent(context, { draft: true })) return;
    if (!resp.ok) {
      if (resp.status === 409) throw new Error('This name changed elsewhere or is already reserved. Reload the sensor card and review the latest name.');
      throw new Error(data.error || data.code || 'Could not rename this sensor.');
    }
    showToast(`Renamed to “${data.name || state.nextName}”. History, calibration, purpose, and connection are unchanged.`, 'success');
    sensorsState.focus.setIntent(state.originRowKey ? { kind: 'manage', rowKey: state.originRowKey } : null);
    sensorsState.assignmentLogicalAction = null;
    await loadSensorAssignment({ admit: true });
  } catch (err) {
    if (!sensorContextIsCurrent(context, { draft: true })) return;
    sensorsState.assignmentLogicalAction = { ...state, error: err.message };
    renderLogicalAction();
  } finally {
    endSensorOperation(opId);
  }
}

async function confirmReassign() {
  const state = sensorsState.assignmentLogicalAction;
  if (!state || state.kind !== 'reassign' || state.step !== 'review') return;
  const context = captureSensorContext();
  const viewModel = currentAssignmentViewModel();
  const latestProbe = activeProbeForLogicalAction(state);
  if (!latestProbe || latestProbe.series_id !== state.seriesId) {
    sensorsState.assignmentLogicalAction = { ...state, error: 'This sensor changed while you were reviewing it. Reload the sensor card before reassigning.' };
    renderLogicalAction();
    return;
  }
  let operationId;
  try { operationId = sensorAssignment.generateCanaryOperationId(); } catch (err) { showToast(err.message, 'error'); return; }
  const remaining = viewModel.editableProbes.filter(probe => !(probe.terrarium === state.terrarium && probe.label === state.recordedLabel));
  const confirmRemoveAll = sensorAssignment.crossNodeSourceRemovalIsRemoveAll({ heaterProbes: viewModel.heaterProbes, remainingEditableProbes: remaining });
  if (confirmRemoveAll) {
    const confirmed = await showConfirmDialog({
      title: 'Reassign the last sensor on this node?',
      message: 'The old series and its history stay available, but this replaces the final active assignment on this node with a new logical series.',
      icon: '⚠️',
      confirmLabel: 'Continue reassignment',
      cancelLabel: 'Cancel'
    });
    if (!confirmed || !sensorContextIsCurrent(context, { draft: true })) return;
  }
  const button = document.querySelector('[data-assignment-action="reassign-confirm"]');
  if (button) { button.disabled = true; button.textContent = 'Requesting…'; }
  const request = sensorAssignment.buildReassignRequest({
    operationId,
    nodeId: viewModel.nodeId,
    baseVersion: viewModel.nodeVersion,
    source: { terrarium: state.terrarium, label: state.recordedLabel },
    destination: { channel: state.nextChannel, terrarium: state.nextTerrarium, name: state.nextName, purpose: state.nextPurpose },
    confirmRemoveAll
  });
  const opId = `reassign:${operationId}`;
  beginSensorOperation(opId);
  try {
    const resp = await assignmentApi().reassignSeries(request);
    const data = await resp.json().catch(() => ({}));
    if (!sensorContextIsCurrent(context, { draft: true })) return;
    if (!resp.ok) {
      if (resp.status === 409) throw new Error('The sensor map or name reservation changed. Reload the sensor card and review the reassignment again.');
      throw new Error(data.error || data.code || 'Could not request reassignment.');
    }
    showToast('Reassignment requested. The old history is retained; the new series uses default calibration.', 'success');
    sensorsState.focus.setIntent(state.originRowKey ? { kind: 'manage', rowKey: state.originRowKey } : null);
    sensorsState.assignmentLogicalAction = null;
    await settleAssignmentProjectionAfterMutation(context);
  } catch (err) {
    if (!sensorContextIsCurrent(context, { draft: true })) return;
    sensorsState.assignmentLogicalAction = { ...state, error: err.message };
    renderLogicalAction();
  } finally {
    endSensorOperation(opId);
  }
}

async function confirmSave() {
  const attempt = sensorsState.assignmentReviewAttempt;
  if (!attempt || attempt.busy || !currentReviewAttempt(attempt, 'review')) return;
  const review = buildCurrentReviewModel();
  if (review.blocked) return;
  const context = captureSensorContext();
  attempt.busy = true;
  const opId = 'confirm-save';
  beginSensorOperation(opId);
  try {
    document.querySelectorAll('#sensor-assignment-body button,input').forEach(el => { el.disabled = true; });
    const viewModel = currentAssignmentViewModel();
    const probes = sensorAssignment.computeCompleteMapProbes({ heaterProbes: viewModel.heaterProbes, draftRows: sensorsState.assignmentDraftRows });
    if (!sensorsState.assignmentLogicalSeriesAvailable) {
      const snapshot = sensorAssignment.buildSensorScanSnapshot([...viewModel.heaterProbes, ...viewModel.editableProbes]);
      const decision = await sensorsState.legacy.resolveHistory(probes, snapshot);
      if (!currentReviewAttempt(attempt, 'review') || !sensorContextIsCurrent(context, { draft: true })) return;
      if (!decision.proceed) { attempt.busy = false; renderAssignmentReview(); return; }
    }
    let operationId;
    try {
      operationId = sensorAssignment.generateCanaryOperationId();
    } catch (err) {
      showToast(err.message, 'error');
      attempt.busy = false;
      renderAssignmentReview();
      return;
    }
    const requestBody = sensorAssignment.buildAssignmentSaveRequest({
      operationId, nodeId: viewModel.nodeId, baseVersion: viewModel.nodeVersion,
      probes, confirmRemoveAll: review.requiresRemoveAllConfirmation && sensorsState.assignmentRemoveAllConfirmed
    });
    const btn = document.querySelector('#sensor-assignment-body [data-assignment-action="confirm-save"]');
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const resp = await assignmentApi().saveMap(requestBody);
      const data = await resp.json().catch(() => ({}));
      if (!sensorContextIsCurrent(context, { draft: true })) return;
      if (!resp.ok) {
        if (data.code === 'SENSOR_ASSIGNMENT_STALE_VERSION') { renderAssignmentStaleCasBanner(); return; }
        throw new Error(data.error || data.code || 'Failed to save the request.');
      }
      showToast('Request saved for review. History remains unchanged.', 'success');
    } catch (err) {
      if (!sensorContextIsCurrent(context, { draft: true })) return;
      showToast(err.message, 'error');
      attempt.busy = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Confirm & request save'; }
      return;
    }
    await settleAssignmentProjectionAfterMutation(context);
  } finally {
    endSensorOperation(opId);
  }
}

async function cancelOperation(operationId) {
  if (!operationId) return;
  const context = captureSensorContext();
  const btn = [...document.querySelectorAll('#sensor-assignment-body [data-assignment-action="cancel"]')]
    .find(button => button.dataset.fleetOperationId === operationId)
    || document.querySelector('#sensor-assignment-body [data-assignment-action="cancel"]:not([data-fleet-operation-id])');
  if (btn) { btn.disabled = true; btn.textContent = 'Cancelling…'; }
  const opId = `cancel:${operationId}`;
  beginSensorOperation(opId);
  try {
    let accepted = false;
    try {
      const resp = await assignmentApi().cancelOperation(operationId);
      const data = await resp.json().catch(() => ({}));
      if (!sensorContextIsCurrent(context)) return;
      if (!resp.ok) throw new Error(data.error || data.code || 'Failed to cancel.');
      accepted = true;
      showToast('Cancelled. The active map is unchanged.', 'success');
    } catch (err) {
      if (!sensorContextIsCurrent(context)) return;
      showToast(err.message, 'error');
    }
    if (!accepted) {
      if (btn) { btn.disabled = false; btn.textContent = 'Cancel'; }
      return;
    }
    if (btn) btn.textContent = 'Confirming…';
    await settleAssignmentProjectionAfterMutation(context);
  } finally {
    endSensorOperation(opId);
  }
}

export async function renderSensorAssignment(scan, context = captureSensorContext()) {
  await sensorUi();
  if (!sensorContextIsCurrent(context)) return;
  sensorsState.legacy.render(scan);
}

export async function removeSensorProbe(channel) {
  await sensorUi();
  await sensorsState.legacy.remove(channel);
}

export function setupSensorAssignment() {
  if (document.getElementById('sensor-assignment-body')?.dataset.sensorEventsBound === 'true') return;
  document.getElementById('btn-save-sensor-map')?.addEventListener('click', async () => {
    await sensorUi();
    sensorsState.legacy.save();
  });
  sensorUi().then(ui => {
    ui.bindSensorSummaryEvents(document.getElementById('sensor-assignment-body'), {
      menuKey: () => sensorsState.summary?.openMenuKey(),
      closeMenu: () => sensorsState.summary?.closeMenu(),
      render: next => { sensorsState.focus?.setIntent(next || null); renderSummary(); }
    });
  });
  document.getElementById('btn-rescan-sensors')?.addEventListener('click', async () => {
    if (shouldConfirmSensorRescan(isSettingsFormDirty('sensorAssignment'))) {
      const discard = await confirmDiscardSettingsChanges({ reason: 'rescan the sensor bus', dirtyKeys: ['sensorAssignment'] });
      if (!discard) return;
    }
    loadSensorAssignment();
  });

  const body = document.getElementById('sensor-assignment-body');
  if (body) body.dataset.sensorEventsBound = 'true';
  bindLiveValidityClearing(body, field => {
    if (sensorsState.assignmentView === 'logical-action' || sensorsState.assignmentView === 'crossnode') return invalid(field);
    if (sensorsState.assignmentView !== 'editor') return null; // not a managed field outside the live editor
    if (!field.matches?.('[data-assignment-field]')) return null;
    const viewModel = currentAssignmentViewModel();
    if (!viewModel.available) return null;
    const draftRows = readDraftRowsFromDom();
    const { messages } = assignmentFieldMessages(viewModel, draftRows);
    return messages.get(field) ?? '';
  });
  body?.addEventListener('change', async event => {
    const nodeSelect = event.target.closest('[data-canary-role="node-select"]');
    if (nodeSelect) {
      const context = captureSensorContext();
      const previousNodeId = sensorsState.assignmentSelectedNodeId;
      const nextNodeId = sensorsState.summary.nodeId(nodeSelect.value) || nodeSelect.value;
      if (isSettingsFormDirty('sensorAssignment')) {
        const discard = await confirmDiscardSettingsChanges({ reason: 'switch sensor nodes', dirtyKeys: ['sensorAssignment'] });
        if (!sensorContextIsCurrent(context)) return;
        if (!discard) {
          nodeSelect.value = Array.from(nodeSelect.options).find(option =>
            (sensorsState.summary.nodeId(option.value) || option.value) === previousNodeId)?.value || '';
          return;
        }
      }
      sensorsState.assignmentSelectedNodeId = nextNodeId;
      sensorsState.assignmentDraftRows = [];
      renderAssignmentFull();
      return;
    }
    const removeAllCheckbox = event.target.closest('[data-assignment-role="remove-all-confirm"]');
    if (removeAllCheckbox) {
      sensorsState.assignmentRemoveAllConfirmed = removeAllCheckbox.checked;
      renderAssignmentReview();
      return;
    }
    const summaryChannel = event.target.closest('[data-sensor-row-key] [data-assignment-field="channel"]');
    if (summaryChannel) {
      const rowKey = summaryChannel.closest('[data-sensor-row-key]')?.dataset.sensorRowKey;
      const authority = sensorsState.summary.authority(rowKey);
      if (!authority) return;
      const current = sensorsState.assignmentDraftRows.length
        ? sensorsState.assignmentDraftRows.filter(row => !row.removed)
        : readDraftRowsFromDom();
      sensorsState.assignmentDraftRows = current.map(row => row.seriesId === authority.seriesId
        ? { ...row, channel: Number(summaryChannel.value) }
        : row);
      sensorsState.assignmentView = 'editor-draft';
    }
  });
  body?.addEventListener('click', async event => {
    const openKey = sensorsState.summary?.openMenuKey?.();
    const openRow = openKey ? body.querySelector(`[data-sensor-row-key="${openKey}"]`) : null;
    if (openRow && !openRow.contains(event.target)) {
      sensorsState.summary?.closeMenu?.();
      openRow.querySelector('[role="menu"]')?.setAttribute('hidden', '');
      openRow.querySelector('[data-assignment-action="manage-toggle"]')?.setAttribute('aria-expanded', 'false');
    }
    const control = event.target.closest('[data-assignment-action],[data-canary-action]');
    if (!control) return;
    const action = control.dataset.assignmentAction || control.dataset.canaryAction;
    const authorityRowEl = control.closest('[data-sensor-row-key]');
    const authorityRowKey = authorityRowEl?.dataset.sensorRowKey;
    const authorityRow = authorityRowKey ? sensorsState.summary?.authority?.(authorityRowKey) : null;
    if (sensorsState.assignmentMutationLocked && !['purpose-retry-refetch'].includes(action)) return;
    if (action === 'manage-toggle') {
      const previousKey = sensorsState.summary?.openMenuKey?.();
      const opening = sensorsState.summary?.setMenu?.(authorityRowKey) === authorityRowKey;
      if (previousKey && previousKey !== authorityRowKey) {
        const previous = body.querySelector(`[data-sensor-row-key="${previousKey}"]`);
        previous?.querySelector('[data-assignment-action="manage-toggle"]')?.setAttribute('aria-expanded', 'false');
        previous?.querySelector('[role="menu"]')?.setAttribute('hidden', '');
      }
      const activeRow = body.querySelector(`[data-sensor-row-key="${authorityRowKey}"]`);
      const trigger = activeRow?.querySelector('[data-assignment-action="manage-toggle"]');
      const tray = activeRow?.querySelector('[role="menu"]');
      trigger?.setAttribute('aria-expanded', opening ? 'true' : 'false');
      if (opening) tray?.removeAttribute('hidden'); else tray?.setAttribute('hidden', '');
      if (opening) tray?.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
      else {
        sensorsState.focus.setIntent({ kind: 'manage', rowKey: authorityRowKey });
        sensorsState.focus?.restore();
      }
      return;
    }
    if (action === 'edit-purpose') {
      const clickEpoch = sensorsState.assignmentLoadEpoch;
      if (isSettingsFormDirty('sensorAssignment') && !await confirmDiscardSettingsChanges({ reason: 'edit this sensor Purpose', dirtyKeys: ['sensorAssignment'], resetOnConfirm: false })) return;
      if (clickEpoch !== sensorsState.assignmentLoadEpoch) return;
      sensorsState.assignmentDraftRows = readDraftRowsFromDom();
      sensorsState.summary?.closeMenu();
      const ctrl = await purposeController(clickEpoch), currentAuthorityRow = authorityRowKey ? sensorsState.summary?.authority(authorityRowKey) : null;
      if (!ctrl || clickEpoch !== sensorsState.assignmentLoadEpoch || !currentAuthorityRow || !authorityRow || currentAuthorityRow.seriesId !== authorityRow.seriesId) return;
      ctrl.open(currentAuthorityRow);
      return;
    }
    if (action === 'purpose-review') { (await purposeController())?.review(); return; }
    if (action === 'purpose-back' || action === 'purpose-edit-stale') { (await purposeController())?.back(); return; }
    if (action === 'purpose-cancel') { (await purposeController())?.cancel(); return; }
    if (action === 'purpose-confirm') { await (await purposeController())?.confirm(); return; }
    if (action === 'purpose-review-stale') { (await purposeController())?.reviewStale(); return; }
    if (action === 'purpose-retry-refetch') { await (await purposeController())?.refetch(); return; }
    if (action === 'review-save') { await openAssignmentReview(); return; }
    if (action === 'retry-review') { await retryAssignmentReview(); return; }
    if (action === 'review-back') { closeAssignmentReview(); return; }
    if (action === 'confirm-save') { await confirmSave(); return; }
    if (action === 'assign-probe' || action === 'assign-suggestion') {
      const channel = action === 'assign-probe'
        ? lowestFreeChannel(currentAssignmentViewModel().heaterProbes, readDraftRowsFromDom())
        : Number(control.dataset.suggestChannel);
      if (!sensorsState.assignmentLogicalSeriesAvailable) { addGenericProbe(channel); return; }
      await openLogicalAction({ dataset: { channel: String(channel) } }, 'assign');
      return;
    }
    if (action === 'remove-row') {
      if (authorityRow) {
        const removal = sensorsState.summary.remove(authorityRowKey, readDraftRowsFromDom());
        sensorsState.assignmentDraftRows = removal.draftRows;
        sensorsState.focus.setIntent({ kind: 'row-after-removal', index: removal.index });
        sensorsState.assignmentView = 'editor-draft';
        renderEditorFromDraft();
        return;
      }
      const row = control.closest('.sensor-assignment-editor-row');
      const next = row?.nextElementSibling || row?.previousElementSibling;
      row?.remove();
      (next?.querySelector('button, select, input') || document.querySelector('#sensor-assignment-body [data-assignment-action="assign-probe"]'))?.focus({ preventScroll: true });
      return;
    }
    if (action === 'rescan') {
      if (shouldConfirmSensorRescan(isSettingsFormDirty('sensorAssignment'))) {
        const proceed = await showConfirmDialog({
          title: 'Refresh sensor detection?',
          message: 'This only rechecks which channels currently have a live probe and refreshes the Live/Not-detected badges below. Your edits here \u2014 every row, added probe, and typed label \u2014 are kept exactly as they are.',
          icon: '🛰️',
          confirmLabel: 'Refresh detection',
          cancelLabel: 'Cancel'
        });
        if (!proceed) return;
      }
      const epoch = ++sensorsState.assignmentLoadEpoch;
      sensorsState.assignmentScanChannels = [];
      await fetchAssignmentScanAnnotation(epoch);
      return;
    }
    if (action === 'rename' || action === 'reassign') {
      await openLogicalAction(control.closest('.sensor-assignment-editor-row'), action);
      return;
    }
    if (action === 'logical-back') {
      if (sensorsState.assignmentLogicalAction.step === 'review') { sensorsState.assignmentLogicalAction.step = 'edit'; renderLogicalAction(); return; }
      const originRowKey = sensorsState.assignmentLogicalAction.originRowKey;
      const hadConnectionEdits = Boolean(sensorsState.assignmentDraftRows && sensorsState.assignmentDraftRows.length > 0);
      sensorsState.assignmentLogicalAction = null;
      sensorsState.assignmentView = hadConnectionEdits ? 'editor-draft' : 'editor';
      if (originRowKey) sensorsState.focus.setIntent({ kind: 'manage', rowKey: originRowKey });
      if (hadConnectionEdits) {
        renderEditorFromDraft();
      } else if (sensorsState.assignmentCapabilities?.logicalSeriesAvailable && sensorsState.assignmentProjectionState === 'ready' && !originRowKey) {
        renderAssignmentFull();
      } else {
        renderEditorFromDraft();
      }
      return;
    }
    if (action.endsWith('-review')) { reviewLogicalAction(action.slice(0, -7)); return; }
    if (action === 'rename-confirm') { await confirmRename(); return; }
    if (action === 'reassign-confirm') { await confirmReassign(); return; }
    if (action === 'assign-confirm') { await confirmAssignment(); return; }
    if (action === 'change-connection') {
      if (authorityRow) {
        sensorsState.summary.editConnection(authorityRowKey);
        renderSummary();
        document.querySelector(`[data-sensor-row-key="${authorityRowKey}"] [data-assignment-field="channel"]`)?.focus({ preventScroll: true });
        return;
      }
      const row = control.closest('.sensor-assignment-editor-row');
      row?.querySelector('.sensor-assignment-fields')?.removeAttribute('hidden');
      control.remove();
      row?.querySelector('[data-assignment-field="channel"]')?.focus({ preventScroll: true });
      return;
    }
    if (action === 'move-cross-node') {
      const context = captureSensorContext();
      const viewModel = currentAssignmentViewModel();
      const source = authorityRow
        ? { terrarium: authorityRow.terrarium, label: authorityRow.recordedLabel, channel: authorityRow.channel, name: authorityRow.name }
        : { terrarium: control.dataset.scopeTerrarium, label: control.dataset.scopeLabel, channel: Number(control.dataset.scopeChannel) };
      sensorsState.summary.closeMenu();
      const controller = await crossNodeController();
      if (controller && sensorContextIsCurrent(context)) await controller.startMove(source, viewModel.nodeId);
      return;
    }
    if (action === 'cancel') { await cancelOperation(control.dataset.fleetOperationId || currentAssignmentViewModel().pending?.operationId); return; }
    if (action === 'retry-projection') { await retryAssignmentProjection(); return; }
    if (action === 'reload-stale-map') { await reloadAfterStaleCas(); return; }
    if (action === 'reload-stale-conflict-discard') { discardStaleCasConflict(); return; }
    if (action === 'crossnode-close') { (await crossNodeController()).close(); return; }
    if (action === 'crossnode-check-now') { await (await crossNodeController()).checkNow(); return; }
    if (action === 'crossnode-add-destination') { await (await crossNodeController()).openDestinationReview(); return; }
    if (action === 'crossnode-review-back') { (await crossNodeController()).closeDestinationReview(); return; }
    if (action === 'crossnode-confirm-destination') await (await crossNodeController()).confirmDestinationAdd();
  });
}
