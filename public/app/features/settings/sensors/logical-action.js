import { appState } from '../../../app-state.js';
import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import { LOGICAL_NEW_SERIES_HELP_ID, logicalTermHelpHtml } from '../../../domain/sensor-logical-series.js';
import { normalizeFieldWhitespace, validateFieldGroup } from '../../../core/form-validation.js';
import { confirmDiscardSettingsChanges, isSettingsFormDirty, markSettingsFormClean } from '../state.js';
import { bindEditor, lockReviewControls } from './editor-binding.js';
import {
  sensorsState,
  renderHooks,
  escapeHtml,
  showConfirmDialog,
  showToast,
  currentAssignmentViewModel,
  captureAssignmentFocus,
  restoreAssignmentFocus,
  readDraftRowsFromDom,
  invalid
} from './state.js';

export function activeProbeForLogicalAction(state) {
  return currentAssignmentViewModel().editableProbes.find(probe =>
    probe.terrarium === state.terrarium && probe.label === state.recordedLabel
  ) || null;
}

function captureActionOpeningDefaults(action, body) {
  if (!action || !body || action.openingDefaults) return;
  if (action.kind === 'rename') {
    const nameInput = body.querySelector('[data-assignment-role="logical-name"]');
    action.openingDefaults = {
      name: nameInput ? nameInput.value : action.name
    };
    return;
  }
  const terrariumInput = body.querySelector('[data-assignment-role="logical-terrarium"]');
  const channelInput = body.querySelector('[data-assignment-role="logical-channel"]');
  const nameInput = body.querySelector('[data-assignment-role="logical-name"]');
  const purposeInput = body.querySelector('[data-assignment-role="logical-purpose"]');
  action.openingDefaults = {
    terrarium: terrariumInput ? terrariumInput.value : (action.nextTerrarium ?? action.terrarium ?? ''),
    channel: channelInput ? Number(channelInput.value) : (action.nextChannel ?? action.channel),
    name: nameInput ? nameInput.value : (action.nextName || ''),
    purpose: purposeInput ? purposeInput.value : (action.nextPurpose || '')
  };
}

export function renderLogicalAction() {
  const body = document.getElementById('sensor-assignment-body');
  if (!body || !sensorsState.assignmentLogicalAction) return;
  const focused = captureAssignmentFocus();
  sensorsState.assignmentView = 'logical-action';
  if (
    sensorsState.assignmentLogicalAction.kind === 'assign' &&
    sensorsState.assignmentLogicalAction.step === 'edit' &&
    sensorsState.assignmentCapabilities?.logicalSeriesAvailable &&
    sensorsState.assignmentProjectionState === 'ready'
  ) {
    const title = `Assign channel ${sensorsState.assignmentLogicalAction.channel}`;
    body.innerHTML = `<div class="sensor-logical-flow" role="region" aria-label="${title}"><p class="sensor-logical-kicker">New logical series ${logicalTermHelpHtml(escapeHtml)}</p><h4>${title}</h4><div class="sensor-logical-impact" id="${LOGICAL_NEW_SERIES_HELP_ID}"><strong>A new sensor record</strong><span>The first reading starts a new logical series with its own Purpose and default calibration.</span></div>${sensorsState.sensorUiModule.assignmentPickerHtml({ ...sensorsState.assignmentLogicalAction, describedBy: LOGICAL_NEW_SERIES_HELP_ID, detectedChannels: currentAssignmentViewModel().detectedChannels, terrariumsRegistry: appState.terrariumsRegistry, escapeHtml })}${sensorsState.assignmentLogicalAction.error ? `<p role="alert">${escapeHtml(sensorsState.assignmentLogicalAction.error)}</p>` : ''}<div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="logical-back">Back</button><button type="button" class="btn primary" data-assignment-action="assign-review">Review assignment</button></div></div>`;
  } else {
    body.innerHTML = sensorAssignment.logicalActionPanelHtml(sensorsState.assignmentLogicalAction, {
      terrariumsRegistry: appState.terrariumsRegistry,
      escapeHtml
    });
  }
  if (sensorsState.assignmentLogicalAction.step === 'edit') {
    captureActionOpeningDefaults(sensorsState.assignmentLogicalAction, body);
  }
  restoreAssignmentFocus(focused);
}

export async function openLogicalAction(row, kind) {
  const rowKey = row?.dataset?.sensorRowKey;
  const authority = rowKey ? sensorsState.summary.authority(rowKey) : null;
  if (!row || (kind !== 'assign' && !(authority?.seriesId || row.dataset.seriesId))) return;
  const source = currentAssignmentViewModel();
  if (!source.available || source.pending) return;
  const dirty = isSettingsFormDirty('sensorAssignment');
  if (kind === 'assign' && dirty) {
    const current = bindEditor();
    const proceed = await showConfirmDialog({
      title: 'Assign a sensor with unsaved changes?',
      message: 'Back keeps your connection edits and removals. Requesting the new assignment discards them. Review connection changes first to save them.',
      confirmLabel: 'Continue to Assign', cancelLabel: 'Keep editing'
    });
    if (!proceed || !current()) return;
  } else if (dirty) {
    const current = bindEditor();
    const discard = await confirmDiscardSettingsChanges({
      reason: kind === 'rename' ? 'rename this sensor series' : 'reassign this sensor',
      dirtyKeys: ['sensorAssignment'],
      resetOnConfirm: false
    });
    if (!discard || !current()) return;
    const viewModel = currentAssignmentViewModel();
    sensorsState.assignmentDraftRows = sensorAssignment.buildEditorRowsFromActive(viewModel.editableProbes);
    renderHooks.renderEditorFromDraft();
    markSettingsFormClean('sensorAssignment');
  }
  sensorsState.assignmentDraftRows = readDraftRowsFromDom();
  const ds = row.dataset;
  const name = authority?.name || ds.seriesName || ds.originalLabel;
  const purpose = authority?.purpose || ds.seriesPurpose || ds.originalLabel;
  sensorsState.assignmentLogicalAction = kind === 'assign'
    ? { kind, step: 'edit', channel: Number(ds.channel), nextChannel: Number(ds.channel), nextTerrarium: '', nextName: '', nextPurpose: '', error: null }
    : {
        kind,
        step: 'edit',
        originRowKey: rowKey || null,
        seriesId: authority?.seriesId || ds.seriesId,
        name,
        purpose,
        nameVersion: authority?.nameVersion ?? Number(ds.nameVersion),
        terrarium: authority?.terrarium || ds.originalTerrarium,
        recordedLabel: authority?.recordedLabel || ds.originalLabel,
        channel: authority?.channel ?? Number(ds.originalChannel),
        nextName: kind === 'rename' ? name : '',
        nextPurpose: kind === 'reassign' ? '' : purpose,
        error: null
      };
  Object.assign(sensorsState.assignmentLogicalAction, {
    nodeId: source.nodeId, nodeVersion: source.nodeVersion, preserveConnections: kind === 'assign' && dirty
  });
  sensorsState.summary.closeMenu();
  renderLogicalAction();
}

export function reviewLogicalAction(kind) {
  if (!sensorsState.assignmentLogicalAction || sensorsState.assignmentLogicalAction.kind !== kind) return;
  const body = document.getElementById('sensor-assignment-body');
  const nameField = body.querySelector('[data-assignment-role="logical-name"]');
  const purposeField = body.querySelector('[data-assignment-role="logical-purpose"]');
  if (nameField) normalizeFieldWhitespace(nameField);
  if (purposeField) normalizeFieldWhitespace(purposeField);
  const nextName = nameField?.value || '';
  const nextPurpose = (kind === 'reassign' || kind === 'assign') ? (purposeField?.value || '') : sensorsState.assignmentLogicalAction.purpose;
  const nextTerrarium = body.querySelector('[data-assignment-role="logical-terrarium"]')?.value || sensorsState.assignmentLogicalAction.terrarium || '';
  const nextChannel = Number(body.querySelector('[data-assignment-role="logical-channel"]')?.value ?? sensorsState.assignmentLogicalAction.channel);
  if (!validateFieldGroup(body.querySelectorAll('[data-assignment-role^="logical-"]'), invalid).ok) {
    Object.assign(sensorsState.assignmentLogicalAction, { nextName, nextPurpose, nextTerrarium, nextChannel });
    return;
  }
  sensorsState.assignmentLogicalAction = {
    ...sensorsState.assignmentLogicalAction,
    step: 'review',
    nextName,
    nextPurpose,
    nextTerrarium,
    nextChannel,
    error: null
  };
  renderLogicalAction();
}

// Submission ownership belongs to this review instance, never to the
// serializable draft copied into the next review after a failure.
const submitting = new WeakSet();

export async function submitLogicalAction(kind, confirm) {
  const action = sensorsState.assignmentLogicalAction;
  const vm = currentAssignmentViewModel();
  if (!action || action.kind !== kind || action.step !== 'review' || submitting.has(action)) return;
  if (!vm.available || vm.pending || vm.nodeId !== action.nodeId || vm.nodeVersion !== action.nodeVersion || sensorsState.assignmentLogicalSeriesAvailable < 0) {
    showToast('The sensor map changed. Reload it before making another request.', 'error');
    return;
  }
  const restore = lockReviewControls();
  submitting.add(action);
  try {
    await confirm();
  } finally {
    submitting.delete(action);
    restore();
  }
}
