import { appState } from '../../../app-state.js';
import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import { validateFieldGroup } from '../../../core/form-validation.js';
import {
  confirmDiscardSettingsChanges,
  isSettingsFormDirty,
  markSettingsFormClean,
  registerDirtySnapshotProvider
} from '../state.js';

export const LOGICAL_SERIES_ANNOTATION_WAIT_MS = 350;

export const sensorsState = {
  activeCtx: null,
  assignmentMaps: null,
  assignmentScanChannels: [],
  assignmentSelectedNodeId: '',
  assignmentLoadEpoch: 0,
  assignmentProjectionUnavailable: false,
  assignmentV8Active: false,
  assignmentLogicalSeriesAvailable: false,
  assignmentCapabilities: null,
  assignmentLogicalProjection: null,
  assignmentProjectionState: 'idle',
  assignmentMutationLocked: false,
  assignmentView: 'editor',
  assignmentDraftRows: [],
  assignmentRemoveAllConfirmed: false,
  assignmentLogicalAction: null,
  assignmentStaleCasContext: null,
  assignmentReviewModule: null,
  assignmentReviewAttempt: null,
  assignmentReviewRevision: 0,
  sensorUiPromise: null,
  sensorUiModule: null,
  sensorV10Promise: null,
  crossNodePromise: null,
  summary: null,
  focus: null,
  legacy: null,
  sensorV10: null,
  crossNode: null,
  crossNodeCtx: null,
  purpose: null,
  purposeImportPromise: null
};

function dep(name) {
  return sensorsState.activeCtx?.deps?.[name];
}

const call = (name, ...args) =>
  (dep(name) || sensorsState.activeCtx?.actions?.[name])?.(...args);

export const invalid = f =>
  f.value && !f.selectedOptions?.[0]?.disabled &&
  (!f.matches('input,textarea') || sensorAssignment.validLogicalText(f.value))
    ? ''
    : 'Invalid';

export const escapeHtml = (...args) => call('escapeHtml', ...args);
export const showConfirmDialog = (...args) => call('showConfirmDialog', ...args);
export const showToast = (...args) => call('showToast', ...args);
export const getActiveTerrarium = (...args) => call('getActiveTerrarium', ...args);
export const getTerrariumName = (...args) => call('getTerrariumName', ...args);

export const currentAssignmentViewModel = () => sensorAssignment.buildCanaryViewModel({
  maps: sensorsState.assignmentMaps,
  scanChannels: sensorsState.assignmentScanChannels,
  selectedNodeId: sensorsState.assignmentSelectedNodeId
});

export const captureAssignmentFocus = () => sensorsState.focus?.capture();
export const restoreAssignmentFocus = captured => sensorsState.focus?.restore(captured);

export const readDraftRowsFromDom = () => Array.from(document.querySelectorAll('#sensor-assignment-rows .sensor-assignment-editor-row')).map(row => {
  if (row.dataset.sensorRowKey) {
    const authority = sensorsState.summary.authority(row.dataset.sensorRowKey);
    if (!authority) return null;
    const field = row.querySelector('[data-assignment-field="channel"]');
    return {
      channel: Number(field?.value ?? authority.channel),
      terrarium: authority.terrarium,
      label: authority.recordedLabel,
      originalChannel: authority.channel,
      originalTerrarium: authority.terrarium,
      originalLabel: authority.recordedLabel,
      seriesId: authority.seriesId,
      name: authority.name,
      purpose: authority.purpose,
      nameVersion: authority.nameVersion,
      purposeVersion: authority.purposeVersion
    };
  }
  const ds = row.dataset, val = k => row.querySelector(`[data-assignment-field="${k}"]`)?.value || '';
  const seriesId = ds.seriesId || null, label = val('label'), fallback = ds.seriesName || label || ds.originalLabel;
  return {
    channel: +val('channel'),
    terrarium: val('terrarium'),
    label,
    originalChannel: +ds.originalChannel,
    originalTerrarium: ds.originalTerrarium,
    originalLabel: ds.originalLabel,
    seriesId,
    name: fallback,
    purpose: ds.seriesPurpose || fallback,
    nameVersion: seriesId && +ds.nameVersion
  };
}).filter(Boolean);

export const invalidateReview = () => {
  sensorsState.assignmentReviewAttempt = null;
  ++sensorsState.assignmentReviewRevision;
};

export const renderHooks = {
  loadSensorAssignment: () => {},
  renderEditorFromDraft: () => {},
  renderAssignmentStaleCasBanner: () => {},
  renderAssignmentFull: () => {},
  settleAssignmentProjectionAfterMutation: () => {},
  renderSummary: () => {}
};

export function setRenderHooks(hooks) {
  Object.assign(renderHooks, hooks);
}

export async function sensorUi() {
  const ui = await (sensorsState.sensorUiPromise ||= import('../sensors-summary.js'));
  sensorsState.sensorUiModule = ui;
  if (!sensorsState.summary) {
    sensorsState.summary = ui.createSensorSummaryController({
      registry: () => appState.terrariumsRegistry,
      escapeHtml: value => escapeHtml(value)
    });
    sensorsState.focus = ui.createSensorFocusController({
      body: () => document.getElementById('sensor-assignment-body'),
      view: () => sensorsState.assignmentView
    });
    sensorsState.legacy = ui.createLegacySensorAssignment({
      escapeHtml,
      toast: showToast,
      confirm: showConfirmDialog,
      markClean: () => markSettingsFormClean('sensorAssignment'),
      reload: () => renderHooks.loadSensorAssignment()
    });
  }
  return ui;
}

export const v10 = () =>
  sensorsState.sensorV10Promise ||= import('../../../domain/sensor-assignment-v10.js').then(module => (sensorsState.sensorV10 = module));

export async function crossNodeController() {
  if (!sensorsState.crossNode || sensorsState.crossNodeCtx !== sensorsState.activeCtx) {
    const { createCrossNodeController } = await (sensorsState.crossNodePromise ||= import('../sensors-cross-node.js'));
    sensorsState.crossNode = createCrossNodeController({
      escapeHtml,
      showConfirmDialog,
      showToast,
      validateFieldGroup,
      fieldError: invalid,
      isDirty: () => isSettingsFormDirty('sensorAssignment'),
      confirmDiscard: (reason, options = {}) => confirmDiscardSettingsChanges({ reason, dirtyKeys: ['sensorAssignment'], ...options }),
      discardDraft: () => {
        sensorsState.assignmentDraftRows = sensorAssignment.buildEditorRowsFromActive(currentAssignmentViewModel().editableProbes);
        renderHooks.renderEditorFromDraft();
        markSettingsFormClean('sensorAssignment');
      },
      readDraftRows: readDraftRowsFromDom,
      setDraftRows: rows => { sensorsState.assignmentDraftRows = rows; },
      renderStaleCasBanner: (...args) => renderHooks.renderAssignmentStaleCasBanner(...args),
      currentViewModel: currentAssignmentViewModel,
      assignmentApi,
      setMaps: data => { sensorsState.assignmentMaps = data; },
      setView: view => { sensorsState.assignmentView = view; },
      captureFocus: captureAssignmentFocus,
      restoreFocus: restoreAssignmentFocus,
      renderFull: (...args) => renderHooks.renderAssignmentFull(...args),
      settleAfterMutation: (...args) => renderHooks.settleAssignmentProjectionAfterMutation(...args)
    });
    sensorsState.crossNodeCtx = sensorsState.activeCtx;
  }
  return sensorsState.crossNode;
}

export async function purposeController(expectedEpoch = sensorsState.assignmentLoadEpoch) {
  if (!sensorsState.purpose) {
    const expectedCtx = sensorsState.activeCtx;
    const importer = dep('sensorPurposeImporter') || (() => import('../sensors-purpose.js'));
    const { createPurposeController } = await (sensorsState.purposeImportPromise ||= importer());
    if (expectedEpoch !== sensorsState.assignmentLoadEpoch || expectedCtx !== sensorsState.activeCtx) return null;
    if (!sensorsState.purpose) {
      sensorsState.purpose = createPurposeController({
        escapeHtml,
        setView: view => { sensorsState.assignmentView = view; },
        locked: () => sensorsState.assignmentMutationLocked,
        lock: () => { sensorsState.assignmentMutationLocked = true; },
        unlock: () => { sensorsState.assignmentMutationLocked = false; },
        purposeEnabled: () => sensorsState.assignmentLogicalProjection?.purposeEditEnabled === true,
        v2Permitted: () => sensorsState.assignmentCapabilities?.browserV2Permitted === true,
        capabilities: () => sensorsState.assignmentCapabilities,
        api: assignmentApi,
        operationId: sensorAssignment.generateCanaryOperationId,
        toast: showToast,
        validatePurpose: (field, value) => validateFieldGroup(field ? [field] : [], () => sensorsState.sensorV10.purposeTextError(value), { focus: true }).ok,
        applyProjection: parsed => {
          sensorsState.assignmentLogicalProjection = parsed;
          sensorsState.assignmentProjectionState = 'ready';
          sensorsState.assignmentMaps = sensorAssignment.attachLogicalSeriesToMaps(sensorsState.assignmentMaps, {
            contract_version: 'sensor-logical-series-browser-v2',
            series: parsed.series
          });
        },
        renderSummary: next => {
          sensorsState.focus.setIntent(next);
          renderHooks.renderSummary();
        },
        renderFull: next => {
          if (next?.kind === 'manage') {
            next = { ...next, rowKey: sensorsState.summary.keyForSeries(next.rowKey) || next.rowKey };
          }
          sensorsState.focus.setIntent(next);
          renderHooks.renderAssignmentFull();
        }
      });
    }
  }
  return sensorsState.purpose;
}

function sensorAssignmentDirtySnapshot() {
  if (!sensorsState.assignmentV8Active) return undefined;
  if (sensorsState.assignmentView === 'crossnode') return { __sensorAssignmentCrossNodeInProgress: true };
  if (sensorsState.assignmentView === 'purpose-action') {
    const purposeState = sensorsState.purpose?.state();
    const draft = purposeState?.step === 'edit' ? sensorsState.purpose?.draftValue() : purposeState?.draft;
    return draft === purposeState?.basePurpose
      ? sensorsState.assignmentDraftRows.map(r => ({ channel: r.channel, terrarium: r.terrarium, label: r.label })).sort((a, b) => a.channel - b.channel)
      : { __sensorAssignmentPurposeAction: true, draft };
  }
  if (sensorsState.assignmentView === 'logical-action') {
    return { __sensorAssignmentLogicalAction: true, ...sensorsState.assignmentLogicalAction };
  }
  const rows = sensorsState.assignmentView === 'editor-draft'
    ? sensorsState.assignmentDraftRows.filter(row => !row.removed)
    : sensorsState.assignmentView === 'editor'
      ? readDraftRowsFromDom()
      : sensorsState.assignmentDraftRows;
  return rows.map(r => ({ channel: r.channel, terrarium: r.terrarium, label: r.label })).sort((a, b) => a.channel - b.channel);
}

export function assignmentApi() {
  const request = (url, body, method = 'POST') =>
    fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return {
    fetchMap: () => fetch('/api/sensors/map'),
    fetchScan: () => fetch('/api/sensors/scan'),
    fetchLogicalSeries: (format = 'v1') => fetch(`/api/sensors/logical-series${format === 'v2' ? '?format=v2' : ''}`),
    renameSeries: (id, body) => request(`/api/sensors/logical-series/${encodeURIComponent(id)}/rename`, body),
    updatePurpose: (id, body) => request(`/api/sensors/logical-series/${encodeURIComponent(id)}/purpose`, body),
    reassignSeries: body => request('/api/sensors/reassign', body),
    assignSeries: body => request('/api/sensors/assign', body),
    moveDestination: body => request('/api/sensors/move/destination', body),
    saveMap: body => request('/api/sensors/map', body, 'PUT'),
    cancelOperation: operationId => request('/api/sensors/map/cancel', { operation_id: operationId }),
    ...(dep('sensorAssignmentApi') || {})
  };
}

export function initSensorsState(ctx) {
  sensorsState.activeCtx = ctx;
  ++sensorsState.assignmentLoadEpoch;
  sensorsState.assignmentMaps = sensorsState.assignmentLogicalAction = sensorsState.assignmentStaleCasContext = sensorsState.assignmentReviewModule = null;
  sensorsState.assignmentCapabilities = sensorsState.assignmentLogicalProjection = null;
  sensorsState.assignmentProjectionState = 'idle';
  sensorsState.summary?.reset(sensorsState.assignmentLoadEpoch);
  sensorsState.focus?.setIntent(null);
  sensorsState.assignmentMutationLocked = false;
  sensorsState.purpose?.reset();
  sensorsState.purpose = sensorsState.purposeImportPromise = null;
  sensorsState.assignmentScanChannels = sensorsState.assignmentDraftRows = [];
  sensorsState.assignmentSelectedNodeId = '';
  sensorsState.assignmentProjectionUnavailable = sensorsState.assignmentV8Active = sensorsState.assignmentLogicalSeriesAvailable = sensorsState.assignmentRemoveAllConfirmed = false;
  sensorsState.assignmentView = 'editor';
  sensorsState.crossNode?.reset?.();
  invalidateReview();
  registerDirtySnapshotProvider('sensorAssignment', sensorAssignmentDirtySnapshot);
  return ctx;
}
