import { appState } from '../../../app-state.js';
import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import { validateFieldGroup } from '../../../core/form-validation.js';
import {
  sensorsState,
  renderHooks,
  escapeHtml,
  currentAssignmentViewModel,
  captureAssignmentFocus,
  restoreAssignmentFocus,
  readDraftRowsFromDom,
  invalidateReview
} from './state.js';

export function buildCurrentReviewModel() {
  const viewModel = currentAssignmentViewModel();
  return sensorsState.assignmentReviewModule.buildAssignmentReviewModel({
    heaterProbes: viewModel.heaterProbes,
    editableActiveProbes: viewModel.editableProbes,
    draftRows: sensorsState.assignmentDraftRows,
    terrariumsRegistry: appState.terrariumsRegistry,
    referenceZoneId: 'ambient',
    removeAllConfirmed: sensorsState.assignmentRemoveAllConfirmed,
    logical: sensorsState.assignmentLogicalSeriesAvailable
  });
}

function reviewIdentity(rows = sensorsState.assignmentDraftRows) {
  const vm = currentAssignmentViewModel();
  return JSON.stringify([
    sensorsState.assignmentLoadEpoch,
    vm.nodeId,
    vm.nodeVersion,
    rows,
    sensorAssignment.computeCompleteMapProbes({ heaterProbes: vm.heaterProbes, draftRows: rows })
  ]);
}

export function currentReviewAttempt(attempt, view = sensorsState.assignmentView) {
  const rows = view === 'editor' ? readDraftRowsFromDom() : sensorsState.assignmentDraftRows;
  return sensorsState.assignmentReviewAttempt === attempt &&
    attempt.revision === sensorsState.assignmentReviewRevision &&
    attempt.identity === reviewIdentity(rows) &&
    view === attempt.view;
}

export function renderAssignmentReview() {
  const body = document.getElementById('sensor-assignment-body');
  if (!body) return;
  const focused = captureAssignmentFocus();
  sensorsState.assignmentView = 'review';
  const review = buildCurrentReviewModel();
  body.innerHTML = sensorsState.assignmentReviewModule.assignmentReviewHtml(review, {
    terrariumsRegistry: appState.terrariumsRegistry,
    escapeHtml
  });
  restoreAssignmentFocus(focused);
  return review;
}

export function assignmentFieldMessages(viewModel, draftRows) {
  const validation = sensorAssignment.validateDraftRows(draftRows, {
    heaterProbes: viewModel.heaterProbes,
    terrariumsRegistry: appState.terrariumsRegistry,
    referenceZoneId: 'ambient'
  });
  const rowEls = Array.from(document.querySelectorAll('#sensor-assignment-rows .sensor-assignment-editor-row'));
  const messages = new Map();
  rowEls.forEach((rowEl, index) => {
    const row = draftRows[index];
    if (!row) return;
    const errors = validation.rowErrors[index] || [];
    const isDuplicateScope = validation.duplicateScopes.includes(row);
    const isDuplicateChannel = validation.duplicateChannels.includes(row.channel);
    const channelField = rowEl.querySelector('[data-assignment-field="channel"]');
    const terrariumField = rowEl.querySelector('[data-assignment-field="terrarium"]');
    const labelField = rowEl.querySelector('[data-assignment-field="label"]');
    if (channelField) {
      messages.set(channelField, errors.includes('channel_invalid')
        ? 'Choose a valid channel.'
        : (isDuplicateChannel ? 'This channel is already used by another row.' : ''));
    }
    if (terrariumField) {
      messages.set(terrariumField, errors.includes('terrarium_required')
        ? 'Choose a terrarium.'
        : errors.includes('terrarium_unknown')
          ? 'This terrarium is no longer available.'
          : (isDuplicateScope ? 'This terrarium/label is already used by another row.' : ''));
    }
    if (labelField) {
      messages.set(labelField, errors.includes('label_required')
        ? 'Enter a label.'
        : (isDuplicateScope ? 'This terrarium/label is already used by another row.' : ''));
    }
  });
  return { validation, messages };
}

function validateAssignmentDraftFields() {
  const viewModel = currentAssignmentViewModel();
  if (!viewModel.available) return true;
  const draftRows = readDraftRowsFromDom();
  const { messages } = assignmentFieldMessages(viewModel, draftRows);
  const fields = [...messages.keys()];
  const result = validateFieldGroup(fields, field => messages.get(field) || '', { focus: true });
  return result.ok;
}

export async function openAssignmentReview() {
  const viewModel = currentAssignmentViewModel();
  if (!viewModel.available) return;
  if (sensorsState.assignmentCapabilities?.logicalSeriesAvailable && sensorsState.assignmentProjectionState === 'ready') {
    const visibleRows = readDraftRowsFromDom();
    const removedRows = sensorsState.assignmentDraftRows.filter(row => row.removed);
    sensorsState.assignmentDraftRows = [...visibleRows, ...removedRows].filter(row => !row.removed);
  } else {
    if (!validateAssignmentDraftFields()) return;
    sensorsState.assignmentDraftRows = readDraftRowsFromDom();
  }
  sensorsState.assignmentRemoveAllConfirmed = false;
  const attempt = sensorsState.assignmentReviewAttempt = {
    revision: ++sensorsState.assignmentReviewRevision,
    identity: reviewIdentity(),
    view: sensorsState.assignmentView,
    busy: false
  };
  try {
    const importReview = sensorsState.activeCtx?.deps?.sensorAssignmentReviewImporter ||
      (() => import('../../../domain/sensor-assignment-review.js'));
    sensorsState.assignmentReviewModule ||= await importReview();
  } catch (_) {
    if (!currentReviewAttempt(attempt)) return;
    document.getElementById('sensor-assignment-body').innerHTML =
      '<div class="sensor-canary-panel" role="alert"><p class="section-desc">Assignment review could not be loaded. Try again.</p><button type="button" class="btn secondary" data-assignment-action="retry-review">Retry review</button></div>';
    sensorsState.assignmentView = 'review-error';
    attempt.view = 'review-error';
    return;
  }
  if (!currentReviewAttempt(attempt)) return;
  attempt.view = 'review';
  renderAssignmentReview();
}

export async function retryAssignmentReview() {
  sensorsState.assignmentView = 'editor';
  renderHooks.renderEditorFromDraft();
  await openAssignmentReview();
}

export function closeAssignmentReview() {
  invalidateReview();
  sensorsState.assignmentView = 'editor';
  renderHooks.renderEditorFromDraft();
}
