import { appState } from '../../../app-state.js';
import * as sensorAssignment from '../../../domain/sensor-assignment.js';
import { trimAsciiWhitespace, validateFieldGroup } from '../../../core/form-validation.js';
import { registerUnloadGuard } from '../../../core/unload-guard.js';
import {
  confirmDiscardSettingsChanges,
  getCleanSettingsSnapshot,
  isSettingsFormDirty,
  markSettingsFormClean,
  snapshotFormFields,
  registerDirtySnapshotProvider
} from '../state.js';

export const LOGICAL_SERIES_ANNOTATION_WAIT_MS = 350;

export const sensorsState = {
  activeCtx: null,
  assignmentMaps: null,
  assignmentScanChannels: [],
  assignmentSelectedNodeId: '',
  assignmentLoadEpoch: 0,
  assignmentLoading: false,
  assignmentProjectionUnavailable: false,
  assignmentV8Active: false,
  assignmentLogicalSeriesAvailable: false,
  assignmentCapabilities: null,
  assignmentLogicalProjection: null,
  assignmentProjectionState: 'idle',
  assignmentMutationLocked: false,
  assignmentMutationLockOwner: null,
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

const activeSensorOperations = new Map();

export function beginSensorOperation(opId) {
  if (typeof opId === 'string' && opId) {
    activeSensorOperations.set(opId, (activeSensorOperations.get(opId) || 0) + 1);
  }
}

export function endSensorOperation(opId) {
  if (typeof opId === 'string' && opId) {
    const remaining = (activeSensorOperations.get(opId) || 0) - 1;
    if (remaining > 0) activeSensorOperations.set(opId, remaining);
    else activeSensorOperations.delete(opId);
  }
}

export function isSensorOperationInProgress() {
  return activeSensorOperations.size > 0 ||
         Boolean(sensorsState.assignmentMutationLocked) ||
         sensorsState.assignmentView === 'crossnode';
}

export function captureSensorContext() {
  return { ctx: sensorsState.activeCtx, epoch: sensorsState.assignmentLoadEpoch,
    terrarium: appState.activeTerrarium, generation: appState.settingsFormGeneration,
    draftSignature: JSON.stringify(sensorAssignmentDirtySnapshot()) };
}

export function sensorContextIsCurrent(context, { draft = false } = {}) {
  return context.ctx === sensorsState.activeCtx && context.epoch === sensorsState.assignmentLoadEpoch &&
    context.terrarium === appState.activeTerrarium && context.generation === appState.settingsFormGeneration &&
    (!draft || context.draftSignature === JSON.stringify(sensorAssignmentDirtySnapshot()));
}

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
      reload: () => renderHooks.loadSensorAssignment(),
      beginOperation: () => beginSensorOperation('legacy-save'),
      endOperation: () => endSensorOperation('legacy-save'),
      captureSaveSnapshot: () => ({
        ctx: sensorsState.activeCtx,
        epoch: sensorsState.assignmentLoadEpoch,
        terrarium: appState.activeTerrarium,
        generation: appState.settingsFormGeneration,
        fields: snapshotFormFields(document.getElementById('sensor-assignment-body'))
      }),
      reloadAfterSave: async saved => {
        if (saved.ctx !== sensorsState.activeCtx || saved.epoch !== sensorsState.assignmentLoadEpoch ||
          saved.terrarium !== appState.activeTerrarium || saved.generation !== appState.settingsFormGeneration) return;
        const current = snapshotFormFields(document.getElementById('sensor-assignment-body'));
        appState.settingsDirtyTrackers?.sensorAssignment?.markClean(saved.fields);
        if (JSON.stringify(current) === JSON.stringify(saved.fields)) await renderHooks.loadSensorAssignment({ admit: true });
      }
    });
  }
  return ui;
}

export const v10 = () =>
  sensorsState.sensorV10Promise ||= import('../../../domain/sensor-assignment-v10.js').then(module => (sensorsState.sensorV10 = module));

export async function crossNodeController() {
  if (!sensorsState.crossNode || sensorsState.crossNodeCtx !== sensorsState.activeCtx) {
    const context = captureSensorContext();
    const { createCrossNodeController } = await (sensorsState.crossNodePromise ||= import('../sensors-cross-node.js'));
    if (!sensorContextIsCurrent(context)) return null;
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
      captureContext: captureSensorContext,
      contextIsCurrent: sensorContextIsCurrent,
      beginOperation: beginSensorOperation,
      endOperation: endSensorOperation,
      assignmentApi,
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
    const context = captureSensorContext();
    const expectedCtx = sensorsState.activeCtx;
    const importer = dep('sensorPurposeImporter') || (() => import('../sensors-purpose.js'));
    const { createPurposeController } = await (sensorsState.purposeImportPromise ||= importer());
    if (expectedEpoch !== sensorsState.assignmentLoadEpoch || expectedCtx !== sensorsState.activeCtx || !sensorContextIsCurrent(context)) return null;
    if (!sensorsState.purpose) {
      sensorsState.purpose = createPurposeController({
        escapeHtml,
        setView: view => { sensorsState.assignmentView = view; },
        locked: () => sensorsState.assignmentMutationLocked,
        lock: owner => {
          sensorsState.assignmentMutationLockOwner = owner;
          sensorsState.assignmentMutationLocked = true;
        },
        unlock: owner => {
          if (sensorsState.assignmentMutationLockOwner !== owner) return;
          sensorsState.assignmentMutationLockOwner = null;
          sensorsState.assignmentMutationLocked = false;
        },
        purposeEnabled: () => sensorsState.assignmentLogicalProjection?.purposeEditEnabled === true,
        v2Permitted: () => sensorsState.assignmentCapabilities?.browserV2Permitted === true,
        capabilities: () => sensorsState.assignmentCapabilities,
        api: assignmentApi,
        captureContext: captureSensorContext,
        contextIsCurrent: sensorContextIsCurrent,
        beginOperation: beginSensorOperation,
        endOperation: endSensorOperation,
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

function extractLogicalActionDraft() {
  const action = sensorsState.assignmentLogicalAction;
  if (!action) return null;
  const body = document.getElementById('sensor-assignment-body');

  if (action.kind === 'rename') {
    const liveName = action.step === 'edit' && body
      ? (body.querySelector('[data-assignment-role="logical-name"]')?.value ?? action.nextName ?? action.name)
      : (action.nextName ?? action.name);
    const baseName = action.openingDefaults?.name ?? action.name;
    const normLive = trimAsciiWhitespace(liveName);
    const normBase = trimAsciiWhitespace(baseName);
    if (normLive !== normBase) {
      return { kind: 'rename', name: liveName };
    }
    return null;
  }

  if (action.kind === 'assign' || action.kind === 'reassign') {
    const defaults = action.openingDefaults || {
      terrarium: action.kind === 'reassign' ? (action.terrarium || '') : '',
      channel: action.channel,
      name: '',
      purpose: action.kind === 'reassign' ? (action.purpose || '') : ''
    };

    let liveTerrarium;
    let liveChannel;
    let liveName;
    let livePurpose;

    if (action.step === 'edit' && body) {
      const terrariumInput = body.querySelector('[data-assignment-role="logical-terrarium"]');
      const channelInput = body.querySelector('[data-assignment-role="logical-channel"]');
      const nameInput = body.querySelector('[data-assignment-role="logical-name"]');
      const purposeInput = body.querySelector('[data-assignment-role="logical-purpose"]');

      liveTerrarium = terrariumInput ? terrariumInput.value : (action.nextTerrarium ?? defaults.terrarium);
      liveChannel = channelInput ? Number(channelInput.value) : (action.nextChannel ?? defaults.channel);
      liveName = nameInput ? nameInput.value : (action.nextName ?? defaults.name);
      livePurpose = purposeInput ? purposeInput.value : (action.nextPurpose ?? defaults.purpose);
    } else {
      liveTerrarium = action.nextTerrarium ?? defaults.terrarium;
      liveChannel = action.nextChannel ?? defaults.channel;
      liveName = action.nextName ?? defaults.name;
      livePurpose = action.nextPurpose ?? defaults.purpose;
    }

    const terrariumChanged = liveTerrarium !== defaults.terrarium;
    const channelChanged = liveChannel !== defaults.channel;
    const nameChanged = trimAsciiWhitespace(liveName) !== trimAsciiWhitespace(defaults.name);
    const purposeChanged = trimAsciiWhitespace(livePurpose) !== trimAsciiWhitespace(defaults.purpose);

    if (terrariumChanged || channelChanged || nameChanged || purposeChanged) {
      return {
        kind: action.kind,
        channel: liveChannel,
        terrarium: liveTerrarium,
        name: liveName,
        purpose: livePurpose
      };
    }
    return null;
  }

  return null;
}

function extractPurposeActionDraft() {
  const purposeState = sensorsState.purpose?.state?.();
  if (!purposeState) return null;
  const draft = purposeState.step === 'edit'
    ? (sensorsState.purpose?.draftValue?.() ?? purposeState.draft ?? '')
    : (purposeState.draft ?? '');
  const basePurpose = purposeState.basePurpose ?? '';
  const normLive = trimAsciiWhitespace(draft);
  const normBase = trimAsciiWhitespace(basePurpose);
  if (normLive !== normBase) {
    return { kind: 'purpose', purpose: draft };
  }
  return null;
}

function connectionSnapshot(rows) {
  return rows.filter(row => !row.removed).map(({ channel, terrarium, label }) => ({ channel, terrarium, label }))
    .sort((a, b) => a.channel - b.channel);
}

export function markAuthoritativeConnectionsClean(probes) {
  appState.settingsDirtyTrackers?.sensorAssignment?.markClean(connectionSnapshot(probes));
}

function sensorAssignmentDirtySnapshot() {
  if (sensorsState.assignmentLoading) {
    return getCleanSettingsSnapshot('sensorAssignment') ?? (sensorsState.assignmentV8Active ? [] : undefined);
  }
  if (!sensorsState.assignmentV8Active) return undefined;
  if (sensorsState.assignmentView === 'crossnode') return { __sensorAssignmentCrossNodeInProgress: true };

  const rows = sensorsState.assignmentView === 'editor' ? readDraftRowsFromDom() : sensorsState.assignmentDraftRows;
  const canonicalRows = connectionSnapshot(rows);

  let actionDraft = null;
  if (sensorsState.assignmentView === 'logical-action') {
    actionDraft = extractLogicalActionDraft();
  } else if (sensorsState.assignmentView === 'purpose-action') {
    actionDraft = extractPurposeActionDraft();
  }

  if (actionDraft) {
    return { rows: canonicalRows, action: actionDraft };
  }
  return canonicalRows;
}

// A request can outlive the editor and the page. Keep the exact submitted
// intent in this keeper's tab until a definitive response or durable receipt.
export function moveReceipt() {
  const key = `sensor.move.${appState.auth?.userId ?? 'local'}`;
  return {
    read() {
      try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; }
    },
    save({ sourceNodeId, scope }, request, connecting = false) {
      try { sessionStorage.setItem(key, JSON.stringify({ sourceNodeId, scope, request, connecting })); }
      catch { throw new Error('Enable tab storage before moving a sensor. No request was sent.'); }
    },
    clear(id) {
      if (this.read()?.request.operation_id === id) sessionStorage.removeItem(key);
    }
  };
}

export function assignmentApi() {
  const request = (url, body, method = 'POST', headers = {}) =>
    fetch(url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return {
    fetchRegistry: () => fetch('/api/terrariums', { cache: 'no-store' }),
    fetchMap: () => fetch('/api/sensors/map'),
    fetchOperation: id => fetch(`/api/sensors/map?operation_id=${encodeURIComponent(id)}`, { cache: 'no-store' }),
    fetchScan: () => fetch('/api/sensors/scan'),
    fetchLogicalSeries: (format = 'v1') => fetch(`/api/sensors/logical-series${format === 'v2' ? '?format=v2' : ''}`),
    renameSeries: (id, body) => request(`/api/sensors/logical-series/${encodeURIComponent(id)}/rename`, body),
    updatePurpose: (id, body) => request(`/api/sensors/logical-series/${encodeURIComponent(id)}/purpose`, body),
    reassignSeries: body => request('/api/sensors/reassign', body),
    assignSeries: body => request('/api/sensors/assign', body),
    moveDestination: body => request('/api/sensors/move/destination', body),
    saveMap: (body, moveSource, seriesId) => request('/api/sensors/map', body, 'PUT', moveSource ? {
      'X-Sensor-Move-Source': moveSource, 'X-Sensor-Move-Series': seriesId
    } : {}),
    cancelOperation: operationId => request('/api/sensors/map/cancel', { operation_id: operationId }),
    ...(dep('sensorAssignmentApi') || {})
  };
}

export function initSensorsState(ctx) {
  sensorsState.activeCtx = ctx;
  ++sensorsState.assignmentLoadEpoch;
  sensorsState.assignmentLoading = false;
  sensorsState.assignmentMaps = sensorsState.assignmentLogicalAction = sensorsState.assignmentStaleCasContext = sensorsState.assignmentReviewModule = null;
  sensorsState.assignmentCapabilities = sensorsState.assignmentLogicalProjection = null;
  sensorsState.assignmentProjectionState = 'idle';
  sensorsState.summary?.reset(sensorsState.assignmentLoadEpoch);
  sensorsState.focus?.setIntent(null);
  sensorsState.assignmentMutationLocked = false;
  sensorsState.assignmentMutationLockOwner = null;
  sensorsState.purpose?.reset();
  sensorsState.purpose = sensorsState.purposeImportPromise = null;
  sensorsState.assignmentScanChannels = sensorsState.assignmentDraftRows = [];
  sensorsState.assignmentSelectedNodeId = '';
  sensorsState.assignmentProjectionUnavailable = sensorsState.assignmentV8Active = sensorsState.assignmentLogicalSeriesAvailable = sensorsState.assignmentRemoveAllConfirmed = false;
  sensorsState.assignmentView = 'editor';
  sensorsState.crossNode?.reset?.();
  invalidateReview();
  registerDirtySnapshotProvider('sensorAssignment', sensorAssignmentDirtySnapshot);
  registerUnloadGuard('sensor-operation', () => isSensorOperationInProgress());
  return ctx;
}
