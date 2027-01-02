import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init as initSettings, isSettingsFormDirty, markSettingsFormClean, settingsBlockDetails, beginSettingsWrite, finishSettingsWrite, confirmDiscardSettingsChanges } from '../../public/app/features/settings/state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { sensorsState, beginSensorOperation, endSensorOperation, crossNodeController, purposeController } from '../../public/app/features/settings/sensors/state.js';
import { blockingReasons, consumeLastUnloadBlock, installUnloadGuard, registerUnloadGuard } from '../../public/app/core/unload-guard.js';

const version = 'a'.repeat(64);
const map = [{ node_id: 'node-synthetic', node_version: version, probes: [{ channel: 0, terrarium: 'synthetic', label: 'recorded' }], unresolved_operation: null }];
const projection = { contract_version: 'sensor-logical-series-browser-v1', series: [{ series_id: 'series-synthetic', terrarium_id: 'synthetic', recorded_label: 'recorded', name: 'Synthetic', purpose: 'Temperature', name_version: 1, status: 'active' }] };
const response = (data, headers = {}) => new Response(JSON.stringify(data), { headers });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const settle = async () => { for (let index = 0; index < 8; index++) await new Promise(done => setTimeout(done, 0)); };
let stop;
let confirm;

beforeEach(() => {
  document.body.innerHTML = '<div id="sensor-assignment-section" data-draft-policy="semantic" data-draft-owner="sensors" data-draft-surface="sensors"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"><button id="btn-save-sensor-map">Save</button></div></div>';
  appState.demoModeActive = false;
  appState.activeTerrarium = 'synthetic';
  appState.terrariumsRegistry = [{ id: 'synthetic', name: 'Synthetic', role: 'enclosure' }];
  confirm = vi.fn().mockResolvedValue(true);
  const ctx = { state: appState, deps: { escapeHtml: String, showToast: vi.fn(), showConfirmDialog: confirm, getActiveTerrarium: () => ({ has_sensors: appState.activeTerrarium === 'synthetic' }), getTerrariumName: () => 'Synthetic' }, actions: {} };
  initSettings(ctx); init(ctx); setupSensorAssignment();
  sessionStorage.clear();
});

afterEach(() => {
  stop?.(); stop = null;
  endSensorOperation('same-operation'); endSensorOperation('same-operation');
  sessionStorage.clear();
  registerUnloadGuard('settings-unsaved', () => false);
  vi.unstubAllGlobals(); vi.restoreAllMocks();
  document.body.innerHTML = '';
});

it('keeps every concurrent sensor operation protected until its own completion', () => {
  beginSensorOperation('same-operation'); beginSensorOperation('same-operation');
  endSensorOperation('same-operation');
  expect(blockingReasons()).toContain('sensor-operation');
  endSensorOperation('same-operation');
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it('clears a successful legacy save through the real reload path', async () => {
  let savedLabel = 'Original';
  const fetch = vi.fn(async (url, options = {}) => {
    if (String(url).endsWith('/history/exists')) return response({ probes: [] });
    if (String(url).endsWith('/map')) {
      if (options.method === 'PUT') savedLabel = JSON.parse(options.body).probes[0].label;
      return response({ probes: [{ channel: 0, terrarium: 'synthetic', label: savedLabel }] });
    }
    return response({ channels: [{ channel: 0, terrarium: 'synthetic', label: savedLabel, detected: true }] });
  });
  vi.stubGlobal('fetch', fetch);
  await loadSensorAssignment();
  document.querySelector('.sensor-probe-label').value = 'Saved edit';
  expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  await sensorsState.legacy.save();
  expect(fetch.mock.calls.filter(([, options]) => options?.method === 'PUT')).toHaveLength(1);
  expect(document.querySelector('.sensor-probe-label').value).toBe('Saved edit');
  expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
});

it('protects legacy writes and retains a newer draft instead of replacing it after save', async () => {
  const put = deferred();
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (String(url).endsWith('/history/exists')) return response({ probes: [] });
    if (options.method === 'PUT') return put.promise;
    if (String(url).endsWith('/map')) return response({ probes: [] });
    return response({ channels: [{ channel: 0, terrarium: 'synthetic', label: 'Original', detected: true }] });
  }));
  await loadSensorAssignment();
  const input = document.querySelector('.sensor-probe-label'); input.value = 'Submitted';
  const save = sensorsState.legacy.save(); await settle();
  const protectedDuringWrite = blockingReasons().includes('sensor-operation');
  input.value = 'Newer draft'; put.resolve(response({})); await save;
  expect(protectedDuringWrite).toBe(true);
  expect(document.querySelector('.sensor-probe-label')).toBe(input);
  expect(input.value).toBe('Newer draft');
  expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it('keeps a cancelled request protected through its canonical reconciliation read', async () => {
  const canonical = deferred(); let reconciling = false;
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.endsWith('/map/cancel')) { reconciling = true; return response({}); }
    if (path.endsWith('/map')) return reconciling ? canonical.promise : response(map, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
    if (path.includes('/logical-series')) return response(projection);
    return response({ channels: [] });
  }));
  await loadSensorAssignment(); await settle();
  document.getElementById('sensor-assignment-body').insertAdjacentHTML('beforeend', '<button data-assignment-action="cancel" data-fleet-operation-id="operation-synthetic">Cancel</button>');
  document.querySelector('[data-assignment-action="cancel"]').click(); await settle();
  expect(reconciling).toBe(true);
  const protectedDuringReconciliation = blockingReasons().includes('sensor-operation');
  canonical.resolve(response(map)); await settle();
  expect(protectedDuringReconciliation).toBe(true);
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it('does not invent dirty state after a clean sensor reload fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async url => String(url).endsWith('/map') ? response(map, { 'X-Sensor-Logical-Series': 'unavailable' }) : response({ channels: [] })));
  await loadSensorAssignment();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Synthetic unavailable')));
  await loadSensorAssignment();
  expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
});

it('native Settings attribution identifies the actual static dirty form owner', () => {
  document.body.innerHTML += '<form id="baseline-form" data-draft-policy="semantic" data-draft-owner="settings" data-draft-surface="settings"><input id="schedule-input" value="08:00"></form>';
  markSettingsFormClean('enclosureBaseline');
  document.getElementById('schedule-input').value = '09:00';
  registerUnloadGuard('settings-unsaved', () => isSettingsFormDirty('enclosureBaseline'), settingsBlockDetails);
  stop = installUnloadGuard(window);
  window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const record = consumeLastUnloadBlock();
  expect(record.names).toContain('enclosureBaseline');
  expect(JSON.stringify(record)).not.toContain('09:00');
});

it('discarded-context sensor map responses cannot repaint a newer live draft', async () => {
  const pending = deferred();
  vi.stubGlobal('fetch', vi.fn(() => pending.promise));
  const load = loadSensorAssignment();
  appState.activeTerrarium = 'other-synthetic';
  init({ state: appState, deps: { escapeHtml: String }, actions: {} });
  document.getElementById('sensor-assignment-body').innerHTML = '<input id="new-sensor-field" value="Original">';
  markSettingsFormClean('sensorAssignment');
  const newer = document.getElementById('new-sensor-field'); newer.value = 'Newer draft';
  pending.resolve(response(map, { 'X-Sensor-Logical-Series': 'unavailable' }));
  await load;
  expect(document.getElementById('new-sensor-field')).toBe(newer);
  expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  expect(sensorsState.assignmentMaps).toBeNull();
});

it('protects real Rename body reads and ignores completion after a context change', async () => {
  const body = deferred();
  const fetch = vi.fn(async url => {
    const path = String(url);
    if (path.endsWith('/rename')) return { ok: true, json: () => body.promise };
    if (path.endsWith('/map')) return response(map, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
    if (path.includes('/logical-series')) return response(projection);
    return response({ channels: [] });
  });
  vi.stubGlobal('fetch', fetch);
  await loadSensorAssignment(); await settle();
  document.querySelector('[data-assignment-action="rename"]').click(); await settle();
  document.querySelector('[data-assignment-role="logical-name"]').value = 'Changed name';
  document.querySelector('[data-assignment-action="rename-review"]').click(); await settle();
  document.querySelector('[data-assignment-action="rename-confirm"]').click(); await settle();
  const protectedDuringBodyRead = blockingReasons().includes('sensor-operation');
  appState.activeTerrarium = 'other-synthetic';
  init({ state: appState, deps: { escapeHtml: String }, actions: {} });
  document.getElementById('sensor-assignment-body').innerHTML = '<p id="new-context-marker">New context</p>';
  body.resolve({ name: 'Changed name' }); await settle();
  expect(protectedDuringBodyRead).toBe(true);
  expect(document.getElementById('new-context-marker')).not.toBeNull();
  expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/map'))).toHaveLength(1);
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it('releases clean hydration state even if the sensor UI importer rejects', async () => {
  const original = sensorsState.sensorUiPromise;
  vi.stubGlobal('fetch', vi.fn(async () => response(map, { 'X-Sensor-Logical-Series': 'unavailable' })));
  sensorsState.sensorUiPromise = Promise.reject(new Error('Synthetic UI import unavailable'));
  try {
    await expect(loadSensorAssignment()).rejects.toThrow('Synthetic UI import unavailable');
    expect(sensorsState.assignmentLoading).toBe(false);
    expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
  } finally { sensorsState.sensorUiPromise = original; }
});

it('legacy save keeps an unchanged recorded identity byte-exact in the actual request', async () => {
  const recorded = '  Recorded identity  '; let submitted;
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (String(url).endsWith('/history/exists')) return response({ probes: [] });
    if (options.method === 'PUT') { submitted = JSON.parse(options.body); return response({}); }
    if (String(url).endsWith('/map')) return response({ probes: [] });
    return response({ channels: [{ channel: 0, terrarium: 'synthetic', label: recorded, detected: true }] });
  }));
  await loadSensorAssignment();
  document.querySelector('.sensor-probe-terrarium').value = 'ambient';
  await sensorsState.legacy.save();
  expect(submitted.probes[0].label).toBe(recorded);
});

const newContextDraft = () => {
  appState.activeTerrarium = 'other-synthetic';
  init({ state: appState, deps: { escapeHtml: String }, actions: {} });
  document.getElementById('sensor-assignment-body').innerHTML = '<input id="retained-context-draft" value="Original">';
  markSettingsFormClean('sensorAssignment');
  document.getElementById('retained-context-draft').value = 'Newer genuine draft';
};

it('a failed old logical reconciliation cannot erase a newer context draft', async () => {
  const logical = deferred(); let reconciliation = false;
  vi.stubGlobal('fetch', vi.fn(async url => {
    const path = String(url);
    if (path.endsWith('/map/cancel')) { reconciliation = true; return response({}); }
    if (path.endsWith('/map')) return response(map, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
    if (path.includes('/logical-series')) return reconciliation ? logical.promise : response(projection);
    return response({ channels: [] });
  }));
  await loadSensorAssignment(); await settle();
  document.getElementById('sensor-assignment-body').insertAdjacentHTML('beforeend', '<button data-assignment-action="cancel" data-fleet-operation-id="old-operation">Cancel</button>');
  document.querySelector('[data-assignment-action="cancel"]').click(); await settle();
  newContextDraft();
  logical.resolve(new Response('{}', { status: 503 })); await settle();
  expect(document.getElementById('retained-context-draft')?.value).toBe('Newer genuine draft');
  expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  expect(sensorsState.assignmentMaps).toBeNull();
});

async function startDeferredMove(phase) {
  const reply = deferred();
  const destination = { node_id: 'node-destination', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null };
  const requests = [];
  let removed = false;
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const path = String(url);
    if (path === '/api/terrariums') return response({ terrariums: appState.terrariumsRegistry });
    if (path.includes('/map?operation_id=')) return response({ operation_id: path.split('=')[1], node_id: 'node-synthetic', phase: 'committed' });
    if (path.endsWith('/move/destination')) {
      requests.push({ path, method: options.method, body: JSON.parse(options.body) });
      return { ok: true, json: () => reply.promise };
    }
    if (path.endsWith('/map') && options.method === 'PUT') {
      expect(options.headers['X-Sensor-Move-Source']).toBe('synthetic');
      requests.push({ path, method: options.method, body: JSON.parse(options.body) });
      if (phase === 'removal') return { ok: true, json: () => reply.promise };
      removed = true;
      return response({ result: 'transition' });
    }
    if (path.endsWith('/map')) {
      requests.push('GET map');
      const source = removed ? { ...map[0], probes: [], node_version: 'c'.repeat(64) } : map[0];
      return response([source, destination], { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
    }
    if (path.includes('/logical-series')) return response(projection);
    return response({ channels: [] });
  }));
  await loadSensorAssignment(); await settle();
  const selector = document.querySelector('[data-canary-role="node-select"]');
  selector.value = Array.from(selector.options).find(option => sensorsState.summary.nodeId(option.value) === 'node-synthetic').value;
  selector.dispatchEvent(new Event('change', { bubbles: true }));
  expect(sensorsState.assignmentSelectedNodeId).toBe('node-synthetic');
  const controller = await crossNodeController();
  const moving = controller.startMove({ terrarium: 'synthetic', label: 'recorded' }, 'node-synthetic');
  await vi.waitFor(() => expect(requests[2]?.method).toBe('PUT'));
  expect(requests.slice(0, 3)).toEqual(['GET map', 'GET map', {
    path: '/api/sensors/map', method: 'PUT', body: {
      operation_id: expect.any(String), node_id: 'node-synthetic', base_version: version, intent: 'save',
      history_policy: 'preserve', probes: [], reset_scopes: [], confirm_remove_all: true
    }
  }]);
  return { reply, moving, controller, requests };
}

it('cross-node removal stays protected after reset and cannot revive its old view', async () => {
  const { reply, moving, controller, requests } = await startDeferredMove('removal');
  newContextDraft();
  const protectedAfterReset = blockingReasons().includes('sensor-operation');
  reply.resolve({ result: 'transition' }); await moving;
  expect(requests).toHaveLength(3);
  const retained = document.getElementById('retained-context-draft')?.value;
  controller.reset();
  expect(protectedAfterReset).toBe(true);
  expect(retained).toBe('Newer genuine draft');
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it.each(['update', 'refetch'])('Purpose %s body reads stay protected after resetting the editor context', async phase => {
  const pendingBody = deferred();
  let updated = false;
  const v2 = { ...projection, contract_version: 'sensor-logical-series-browser-v2', series: projection.series.map(row => ({ ...row, purpose_version: 1 })) };
  vi.stubGlobal('fetch', vi.fn(async url => {
    const path = String(url);
    if (path.endsWith('/purpose')) {
      updated = true;
      return phase === 'update' ? { ok: true, json: () => pendingBody.promise } : response({ result: 'updated' });
    }
    if (path.endsWith('/map')) return response(map, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled', 'X-Sensor-Purpose-Edit': 'enabled' });
    if (path.includes('/logical-series')) return updated && phase === 'refetch'
      ? { ok: true, headers: new Headers({ 'X-Sensor-Purpose-Edit': 'enabled' }), json: () => pendingBody.promise }
      : response(v2, { 'X-Sensor-Purpose-Edit': 'enabled' });
    return response({ channels: [] });
  }));
  await loadSensorAssignment(); await settle();
  const rowKey = document.querySelector('[data-sensor-row-key]').dataset.sensorRowKey;
  const controller = await purposeController();
  controller.open(sensorsState.summary.authority(rowKey));
  document.querySelector('[data-assignment-role="purpose-value"]').value = 'Updated purpose';
  controller.review();
  const pending = controller.confirm(); await settle();
  newContextDraft();
  const protectedAfterReset = blockingReasons().includes('sensor-operation');
  pendingBody.resolve(phase === 'update' ? { result: 'updated' } : v2); await pending;
  expect(protectedAfterReset).toBe(true);
  expect(document.getElementById('retained-context-draft')?.value).toBe('Newer genuine draft');
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it('declining node-switch discard retains the selected node and exact draft', async () => {
  const maps = [...map, { ...map[0], node_id: 'node-other', node_version: 'b'.repeat(64),
    probes: [{ channel: 0, terrarium: 'synthetic', label: 'other' }] }];
  vi.stubGlobal('fetch', vi.fn(async url => String(url).endsWith('/map') ? response(maps, { 'X-Sensor-Logical-Series': 'unavailable' }) : response({ channels: [] })));
  await loadSensorAssignment();
  let selector = document.querySelector('[data-canary-role="node-select"]');
  selector.value = 'node-synthetic'; selector.dispatchEvent(new Event('change', { bubbles: true })); await settle();
  document.querySelector('[data-assignment-field="label"]').value = 'Keeper retained';
  confirm.mockResolvedValue(false);
  selector = document.querySelector('[data-canary-role="node-select"]');
  selector.value = 'node-other'; selector.dispatchEvent(new Event('change', { bubbles: true })); await settle();
  expect(sensorsState.assignmentSelectedNodeId).toBe('node-synthetic');
  expect(document.querySelector('[data-canary-role="node-select"]').value).toBe('node-synthetic');
  expect(document.querySelector('[data-assignment-field="label"]').value).toBe('Keeper retained');
  expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
});

it('legacy publication rechecks context after a delayed UI import', async () => {
  const importer = deferred(); const original = sensorsState.sensorUiPromise;
  sensorsState.sensorUiPromise = importer.promise;
  vi.stubGlobal('fetch', vi.fn(async url => String(url).endsWith('/map') ? response({ probes: [] }) : response({ channels: [{ channel: 0, terrarium: 'synthetic', label: 'Old-context probe', detected: true }] })));
  try {
    const oldLoad = loadSensorAssignment(); await settle();
    appState.activeTerrarium = 'other-synthetic';
    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    const newMarkup = body.innerHTML;
    importer.resolve(await import('../../public/app/features/settings/sensors-summary.js'));
    await oldLoad;
    expect(body.innerHTML).toBe(newMarkup);
    expect(body.textContent).not.toContain('Old-context probe');
    expect(appState.settingsDirtyTrackers.sensorAssignment.hasBaseline()).toBe(false);
  } finally { sensorsState.sensorUiPromise = original; }
});

it('cross-node destination body reads stay protected after resetting the controller', async () => {
  const { reply, moving, controller, requests } = await startDeferredMove('destination');
  await moving;
  expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]').value).toBe('node-destination');
  await controller.openDestinationReview();
  const adding = controller.confirmDestinationAdd();
  await vi.waitFor(() => expect(requests[6]?.method).toBe('POST'));
  // Clearance, destination review and final confirmation each require a fresh fleet read.
  expect(requests.slice(3)).toEqual(['GET map', 'GET map', 'GET map', {
    path: '/api/sensors/move/destination', method: 'POST', body: {
      operation_id: expect.any(String), node_id: 'node-destination', base_version: 'b'.repeat(64),
      series_id: 'series-synthetic', channel: 0, terrarium: 'synthetic'
    }
  }]);
  expect(requests[6].body.operation_id).not.toBe(requests[2].body.operation_id);
  newContextDraft();
  const protectedAfterReset = blockingReasons().includes('sensor-operation');
  reply.resolve({ result: 'transition' }); await adding;
  expect(requests).toHaveLength(7);
  expect(protectedAfterReset).toBe(true);
  expect(document.getElementById('retained-context-draft')?.value).toBe('Newer genuine draft');
  expect(blockingReasons()).not.toContain('sensor-operation');
});

it.each(['update', 'refetch'])('Purpose %s context invalidation without reset retires only its settled lock', async phase => {
  const pendingBody = deferred(); let updated = false;
  const v2 = { ...projection, contract_version: 'sensor-logical-series-browser-v2', series: projection.series.map(row => ({ ...row, purpose_version: 1 })) };
  vi.stubGlobal('fetch', vi.fn(async url => {
    const path = String(url);
    if (path.endsWith('/purpose')) {
      updated = true;
      return phase === 'update' ? { ok: true, json: () => pendingBody.promise } : response({ result: 'updated' });
    }
    if (path.endsWith('/map')) return response(map, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled', 'X-Sensor-Purpose-Edit': 'enabled' });
    if (path.includes('/logical-series')) return updated && phase === 'refetch'
      ? { ok: true, headers: new Headers({ 'X-Sensor-Purpose-Edit': 'enabled' }), json: () => pendingBody.promise }
      : response(v2, { 'X-Sensor-Purpose-Edit': 'enabled' });
    return response({ channels: [] });
  }));
  await loadSensorAssignment(); await settle();
  const rowKey = document.querySelector('[data-sensor-row-key]').dataset.sensorRowKey;
  const controller = await purposeController();
  controller.open(sensorsState.summary.authority(rowKey));
  document.querySelector('[data-assignment-role="purpose-value"]').value = 'Preserved purpose draft';
  controller.review();
  const pending = controller.confirm(); await settle();
  beginSettingsWrite('synthetic'); finishSettingsWrite('synthetic');
  expect(blockingReasons()).toContain('sensor-operation');
  pendingBody.resolve(phase === 'update' ? { result: 'updated' } : v2); await pending;
  expect(sensorsState.assignmentMutationLocked).toBe(false);
  expect(controller.state().busy).toBe(false);
  document.querySelector('[data-assignment-action="purpose-back"]').click(); await settle();
  expect(document.querySelector('[data-assignment-role="purpose-value"]').value).toBe('Preserved purpose draft');
  await confirmDiscardSettingsChanges({ reason: 'leave Settings' });
  expect(blockingReasons()).not.toContain('sensor-operation');
  expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
});

it('an old Purpose completion cannot unlock a newer controller request', async () => {
  const oldBody = deferred(); const newBody = deferred(); let writes = 0;
  const v2 = { ...projection, contract_version: 'sensor-logical-series-browser-v2', series: projection.series.map(row => ({ ...row, purpose_version: 1 })) };
  vi.stubGlobal('fetch', vi.fn(async url => {
    const path = String(url);
    if (path.endsWith('/purpose')) {
      writes++;
      return { ok: writes === 1, json: () => writes === 1 ? oldBody.promise : newBody.promise };
    }
    if (path.endsWith('/map')) return response(map, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled', 'X-Sensor-Purpose-Edit': 'enabled' });
    if (path.includes('/logical-series')) return response(v2, { 'X-Sensor-Purpose-Edit': 'enabled' });
    return response({ channels: [] });
  }));
  await loadSensorAssignment(); await settle();
  const key = document.querySelector('[data-sensor-row-key]').dataset.sensorRowKey;
  const row = sensorsState.summary.authority(key);
  const controller = await purposeController();
  controller.open(row);
  document.querySelector('[data-assignment-role="purpose-value"]').value = 'First purpose';
  controller.review(); const old = controller.confirm(); await settle();
  beginSettingsWrite('synthetic'); finishSettingsWrite('synthetic');
  const replacementContext = { state: appState, deps: { escapeHtml: String, showToast: vi.fn(), showConfirmDialog: confirm, getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Synthetic' }, actions: {} };
  initSettings(replacementContext); init(replacementContext);
  await loadSensorAssignment(); await settle();
  const newerController = await purposeController();
  expect(newerController).not.toBe(controller);
  const newKey = document.querySelector('[data-sensor-row-key]').dataset.sensorRowKey;
  newerController.open(sensorsState.summary.authority(newKey));
  document.querySelector('[data-assignment-role="purpose-value"]').value = 'Newer purpose';
  newerController.review(); const newer = newerController.confirm(); await settle();
  oldBody.resolve({ result: 'updated' }); await old;
  expect(writes).toBe(2);
  expect(sensorsState.assignmentMutationLocked).toBe(true);
  expect(newerController.state().busy).toBe(true);
  expect(blockingReasons()).toContain('sensor-operation');
  newBody.resolve({ error: 'Synthetic conflict' }); await newer;
  expect(sensorsState.assignmentMutationLocked).toBe(false);
  expect(blockingReasons()).not.toContain('sensor-operation');
});
