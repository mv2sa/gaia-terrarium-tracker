import { appState } from '../../app-state.js';
import * as sensorAssignment from '../../domain/sensor-assignment.js';
import { bindLiveValidityClearing } from '../../core/form-validation.js';
import { bindEditor, lockReviewControls, logicalMode, publishProjection, readFleetMaps, readProjection, verifiedMap } from './sensors/editor-binding.js';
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
  moveReceipt,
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
  reviewLogicalAction,
  submitLogicalAction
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
  renderAssignmentFull: () => sensorsState.assignmentView === 'purpose-action' ? renderSummary() : renderAssignmentFull(),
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

export async function loadSensorAssignment({ admit = false, verifyRestore = false } = {}) {
  const expectedEpoch = sensorsState.assignmentLoadEpoch + 1;
  const ctx = sensorsState.activeCtx;
  try {
    return await loadSensorAssignmentCurrent({ admit, verifyRestore });
  } finally {
    if (sensorsState.activeCtx === ctx && sensorsState.assignmentLoadEpoch === expectedEpoch) sensorsState.assignmentLoading = false;
  }
}

async function resumePendingMove(receipt, current, maps, verifyResponse) {
  await Promise.all([sensorUi(), v10()]);
  if (!current()) return;
  const controller = await crossNodeController();
  if (!current()) return;
  sensorsState.assignmentLoading = false;
  sensorsState.assignmentV8Active = true;
  controller.resume(receipt, maps, maps ? null : 'Could not check the move. Try again.');
  if (!maps || !verifyResponse) return Boolean(maps);
  // Validate against this map's headers without replacing the move view.
  try {
    await readProjection(verifyResponse, maps);
    return current();
  } catch { return false; }
}

function unconfiguredSensors(body, actions) {
  sensorsState.assignmentLoading = false;
  sensorsState.assignmentV8Active = false;
  setSettingsCapabilityEmpty('sensor-assignment-section', false, {
    title: 'Sensors not configured',
    message: `Sensors are not enabled for ${getTerrariumName()} yet. Enable sensors in Dashboard Configuration before assigning probes.`
  });
  body.innerHTML = '';
  if (actions) actions.hidden = true;
  resetSettingsDirtyTrackers(['sensorAssignment']);
  return true;
}

function unconfiguredLegacyMap(resp, data) {
  // getActiveTerrarium() also returns a neutral placeholder when lookup fails.
  const registered = appState.terrariumsRegistry?.find(item => item.id === appState.activeTerrarium);
  return resp.status === 503 && !resp.redirected && data?.code === 'PI_OFFLINE' &&
    Boolean(appState.activeTerrarium) && registered?.has_sensors === false && getActiveTerrarium()?.has_sensors === false &&
    ['Logical-Series', 'Assignment-Controls', 'Purpose-Edit'].every(name => resp.headers?.get(`X-Sensor-${name}`) === null);
}

async function loadSensorAssignmentCurrent({ admit, verifyRestore }) {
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
  const receipt = moveReceipt().read();
  try {
    const resp = await assignmentApi().fetchMap();
    if (!current()) return;
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      if (!current()) return;
      if (verifyRestore && !receipt && unconfiguredLegacyMap(resp, data)) return unconfiguredSensors(body, actions);
      throw new Error(data.code === 'PI_OFFLINE' ? '__offline__' : (data.error || data.code || 'Failed to load sensors'));
    }
    const capabilities = (await v10()).parseSensorMapCapabilities(resp.headers);
    mapPayload = receipt ? await readFleetMaps(resp) : await resp.json();
    if (!current()) return;
    if (verifyRestore && (resp.redirected || !verifiedMap(mapPayload, capabilities))) return false;
    sensorsState.assignmentCapabilities = capabilities;
    sensorsState.assignmentLogicalSeriesAvailable = logicalMode(capabilities);
    if (receipt) return resumePendingMove(receipt, current, mapPayload, verifyRestore ? resp : null);
  } catch (err) {
    if (!current()) return;
    if (receipt) return resumePendingMove(receipt, current);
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
    if (sensorsState.assignmentCapabilities.logicalSeriesAvailable) {
      const projection = enrichAssignmentLogicalSeries(mapPayload, epoch);
      // The annotation timeout bounds ordinary rendering only. The restored
      // editor must have a current, valid projection before editing resumes.
      if (verifyRestore) return (await projection) === true && current();
      await Promise.race([
        projection,
        new Promise(resolve => setTimeout(resolve, LOGICAL_SERIES_ANNOTATION_WAIT_MS))
      ]);
    }
    return current();
  }

  sensorsState.assignmentV8Active = false;
  if (getActiveTerrarium().has_sensors === false) return unconfiguredSensors(body, actions);

  try {
    const resp = await fetch('/api/sensors/scan');
    if (!current()) return;
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}));
      throw new Error(data.code === 'PI_OFFLINE' ? '__offline__' : (data.error || 'Failed to load sensors'));
    }
    const scan = await resp.json();
    if (!current()) return;
    if (verifyRestore && (resp.redirected || !Array.isArray(scan?.channels))) return false;
    // A newer or incomplete scan must not silently clear a map hold.
    if (Array.isArray(mapPayload?.probes) && Array.isArray(scan?.channels)) {
      for (const probe of mapPayload.probes.filter(p => p?.requires_confirmation)) {
        const row = scan.channels.find(r => r?.channel === probe.channel);
        if (row) row.requires_confirmation = true;
        else scan.channels.push({ ...probe, detected: false });
      }
    }
    sensorsState.assignmentLoading = false;
    await renderSensorAssignment(scan, context);
    return current();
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
    if (!logicalResp.ok || logicalResp.redirected) {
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
    return parsed.valid && sensorContextIsCurrent(context);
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
  sensorsState.assignmentLogicalProjection = null;
  sensorsState.assignmentProjectionState = sensorsState.assignmentCapabilities?.requestedFormat === 'v2' ? 'loading' : 'idle';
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

async function fetchAssignmentScanAnnotation(epoch, manual = false) {
  const context = captureSensorContext();
  let channels;
  try {
    const resp = await assignmentApi().fetchScan();
    if (resp.ok) channels = (await resp.json())?.channels;
  } catch (_) {
    // Missing evidence must not leave a previous Live badge on the editor.
  }
  if (epoch !== sensorsState.assignmentLoadEpoch || !sensorContextIsCurrent(context)) return;
  if (!Array.isArray(channels)) {
    if (manual) showToast('Could not refresh detection. Check the sensor hub and try again.', 'error');
    channels = [];
  }
  if (!sensorsState.assignmentV8Active) {
    sensorsState.legacy.refreshDetection(channels);
    return;
  }
  sensorsState.assignmentScanChannels = channels;
  refreshAssignmentDetectionAnnotations();
}

async function refreshDetection() {
  const current = bindEditor();
  if (shouldConfirmSensorRescan(isSettingsFormDirty('sensorAssignment'))) {
    const proceed = await showConfirmDialog({
      title: 'Refresh sensor detection?',
      message: 'Your edits are kept. Only probe detection is refreshed.',
      icon: '🛰️', confirmLabel: 'Refresh detection', cancelLabel: 'Cancel'
    });
    if (!proceed || !current()) return;
  } else if (!sensorsState.assignmentV8Active) {
    await loadSensorAssignment();
    return;
  }
  await fetchAssignmentScanAnnotation(++sensorsState.assignmentLoadEpoch, true);
}

async function refetchAssignmentProjection(current) {
  try {
    const projection = await readProjection(await assignmentApi().fetchMap());
    if (!current()) return false;
    publishProjection(projection);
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
  // Retire all pre-mutation detection and logical metadata requests, including
  // failures: only the authoritative reload can unlock the editor from here.
  ++sensorsState.assignmentLoadEpoch;
  const current = bindEditor();
  const confirmed = await refetchAssignmentProjection(current);
  if (!confirmed && current()) {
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
  const viewModel = currentAssignmentViewModel();
  if (!viewModel.available || viewModel.pending) return;
  attempt.busy = true;
  const opId = 'confirm-save';
  let restore;
  beginSensorOperation(opId);
  try {
    const probes = sensorAssignment.computeCompleteMapProbes({ heaterProbes: viewModel.heaterProbes, draftRows: sensorsState.assignmentDraftRows });
    if (!sensorsState.assignmentLogicalSeriesAvailable) {
      const snapshot = sensorAssignment.buildSensorScanSnapshot([...viewModel.heaterProbes, ...viewModel.editableProbes]);
      const decision = await sensorsState.legacy.resolveHistory(probes, snapshot);
      if (!currentReviewAttempt(attempt, 'review') || !sensorContextIsCurrent(context, { draft: true })) return;
      if (!decision.proceed) { attempt.busy = false; renderAssignmentReview(); return; }
    }
    restore = lockReviewControls();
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
      if (btn) btn.textContent = 'Confirm & request save';
      return;
    }
    await settleAssignmentProjectionAfterMutation(context);
  } finally {
    restore?.();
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
  document.getElementById('btn-rescan-sensors')?.addEventListener('click', refreshDetection);

  const body = document.getElementById('sensor-assignment-body');
  if (body) body.dataset.sensorEventsBound = 'true';
  bindLiveValidityClearing(body, field => {
    if (!field.matches?.('input,select,textarea')) return null;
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
      const current = bindEditor();
      const previousNodeId = sensorsState.assignmentSelectedNodeId;
      const nextNodeId = sensorsState.summary.nodeId(nodeSelect.value) || nodeSelect.value;
      if (isSettingsFormDirty('sensorAssignment')) {
        const discard = await confirmDiscardSettingsChanges({ reason: 'switch sensor nodes', dirtyKeys: ['sensorAssignment'], resetOnConfirm: false });
        if (!current()) return;
        if (!discard) {
          nodeSelect.value = Array.from(nodeSelect.options).find(option =>
            (sensorsState.summary.nodeId(option.value) || option.value) === previousNodeId)?.value || '';
          return;
        }
      }
      invalidateReview();
      sensorsState.summary.reset(sensorsState.assignmentLoadEpoch);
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
      sensorsState.assignmentDraftRows = readDraftRowsFromDom();
      renderEditorFromDraft();
    } else if (event.target.matches('[data-assignment-field="channel"]')) {
      refreshAssignmentDetectionAnnotations();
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
    if (!control || control.disabled || control.getAttribute('aria-disabled') === 'true') return;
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
      sensorsState.assignmentDraftRows = readDraftRowsFromDom();
      const current = bindEditor();
      sensorsState.summary?.closeMenu();
      const ctrl = await purposeController(clickEpoch), currentAuthorityRow = authorityRowKey ? sensorsState.summary?.authority(authorityRowKey) : null;
      if (!ctrl || !current() || !currentAuthorityRow || !authorityRow || currentAuthorityRow.seriesId !== authorityRow.seriesId) return;
      ctrl.open(currentAuthorityRow);
      return;
    }
    if (action === 'purpose-review') { (await purposeController())?.review(); return; }
    if (action === 'purpose-back' || action === 'purpose-edit-stale') { (await purposeController())?.back(); return; }
    if (action === 'purpose-cancel') { (await purposeController())?.cancel(); return; }
    if (action === 'purpose-confirm') { await (await purposeController())?.confirm(); return; }
    if (action === 'purpose-review-stale') { (await purposeController())?.reviewStale(); return; }
    if (action === 'purpose-retry-refetch') {
      control.disabled = true;
      try { await sensorsState.purpose?.refetch(); } finally { control.disabled = false; }
      return;
    }
    if (action === 'review-save') { await openAssignmentReview(); return; }
    if (action === 'retry-review') { await retryAssignmentReview(); return; }
    if (action === 'review-back') { closeAssignmentReview(); return; }
    if (action === 'confirm-save') { await confirmSave(); return; }
    if (action === 'assign-probe' || action === 'assign-suggestion') {
      const view = currentAssignmentViewModel();
      if (!view.available || view.pending) return;
      const channel = action === 'assign-probe'
        ? lowestFreeChannel(view.heaterProbes, sensorsState.assignmentLogicalSeriesAvailable ? view.editableProbes : readDraftRowsFromDom())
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
    if (action === 'rescan') { await refreshDetection(); return; }
    if (action === 'rename' || action === 'reassign') {
      await openLogicalAction(control.closest('.sensor-assignment-editor-row'), action);
      return;
    }
    if (action === 'logical-back') {
      if (sensorsState.assignmentLogicalAction.step === 'review') { sensorsState.assignmentLogicalAction.step = 'edit'; renderLogicalAction(); return; }
      const originRowKey = sensorsState.assignmentLogicalAction.originRowKey;
      const hadConnectionEdits = sensorsState.assignmentLogicalAction.preserveConnections || sensorsState.assignmentDraftRows.length > 0;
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
    if (action === 'rename-confirm') { await submitLogicalAction('rename', confirmRename); return; }
    if (action === 'reassign-confirm') { await submitLogicalAction('reassign', confirmReassign); return; }
    if (action === 'assign-confirm') { await submitLogicalAction('assign', confirmAssignment); return; }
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
      const current = bindEditor();
      const viewModel = currentAssignmentViewModel();
      const source = authorityRow
        ? { terrarium: authorityRow.terrarium, label: authorityRow.recordedLabel, channel: authorityRow.channel, name: authorityRow.name, seriesId: authorityRow.seriesId }
        : { terrarium: control.dataset.scopeTerrarium, label: control.dataset.scopeLabel, channel: Number(control.dataset.scopeChannel), seriesId: control.closest('.sensor-assignment-editor-row')?.dataset.seriesId };
      sensorsState.summary.closeMenu();
      const controller = await crossNodeController();
      if (controller && current()) await controller.startMove(source, viewModel.nodeId);
      return;
    }
    if (action === 'cancel') { await cancelOperation(control.dataset.fleetOperationId || currentAssignmentViewModel().pending?.operationId); return; }
    if (action === 'retry-projection') { await retryAssignmentProjection(); return; }
    if (action === 'reload-stale-map') { await reloadAfterStaleCas(); return; }
    if (action === 'reload-stale-conflict-discard') { discardStaleCasConflict(); return; }
    if (action === 'crossnode-close') { (await crossNodeController()).close(); return; }
    if (action === 'crossnode-check-now') { await (await crossNodeController()).checkNow(); return; }
    if (action === 'crossnode-cancel') { await (await crossNodeController())?.cancel(control.dataset.fleetOperationId); return; }
    if (action === 'crossnode-retry') { await (await crossNodeController()).retry(); return; }
    if (action === 'crossnode-add-destination') { await (await crossNodeController()).openDestinationReview(); return; }
    if (action === 'crossnode-review-back') { (await crossNodeController()).closeDestinationReview(); return; }
    if (action === 'crossnode-confirm-destination') await (await crossNodeController()).confirmDestinationAdd();
  });
}
