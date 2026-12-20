import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState } from '../../public/app/features/settings/state.js';

const HASH = 'a'.repeat(64);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[char]));
const response = (body, ok = true, status = ok ? 200 : 400, headers = {}) => Promise.resolve({ ok, status, headers: { get: name => headers[name] ?? null }, json: () => Promise.resolve(body) });
const flush = async (times = 8) => { for (let index = 0; index < times; index += 1) await new Promise(resolve => setTimeout(resolve, 0)); };
const map = (probes = [{ channel: 0, terrarium: 'primary', label: 'recorded-warm' }]) => [{ node_id: 'node-1', node_version: HASH, probes, unresolved_operation: null }];
const logical = {
  contract_version: 'sensor-logical-series-browser-v1',
  series: [{ series_id: 'series-a', terrarium_id: 'primary', recorded_label: 'recorded-warm', name: 'Upper ledge', purpose: 'Warm ledge', name_version: 2, status: 'active' }]
};
const openAssign = async (channel = 3) => {
  await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="assign-probe"]')).not.toBeNull());
  document.querySelector('[data-assignment-action="assign-probe"]').click();
  await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-channel"]')).not.toBeNull());
  document.querySelector('[data-assignment-role="logical-channel"]').value = String(channel);
};
const expectOpaqueLogicalRow = (row, { name = 'Upper ledge', purpose = 'Warm ledge' } = {}) => {
  expect(row.dataset.sensorRowKey).toBeTruthy();
  expect(row.dataset.seriesId).toBeUndefined();
  expect(row.dataset.seriesName).toBeUndefined();
  expect(row.dataset.seriesPurpose).toBeUndefined();
  expect(row.dataset.nameVersion).toBeUndefined();
  expect(row.querySelector('.sensor-series-name').textContent).toContain(name);
  expect(row.querySelector('.sensor-series-purpose').textContent).toContain(purpose);
};

describe('logical sensor assignment flows', () => {
  let showToast;
  let showConfirmDialog;

  beforeEach(() => {
    document.body.innerHTML = '<div id="sensor-assignment-section"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"><button id="btn-save-sensor-map">Save</button><button id="btn-rescan-sensors">Rescan</button></div></div>';
    appState.demoModeActive = false;
    appState.terrariumsRegistry = [
      { id: 'primary', name: 'Primary', role: 'enclosure' },
      { id: 'secondary', name: 'Secondary', role: 'enclosure' }
    ];
    showToast = vi.fn();
    showConfirmDialog = vi.fn().mockResolvedValue(true);
    const ctx = { deps: { escapeHtml, showToast, showConfirmDialog, getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(ctx);
    initSettingsState(ctx);
    setupSensorAssignment();
  });

  afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); });


  it('focuses the primary confirm action upon transitioning from Edit to Review in Rename and Reassign', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename"]')).not.toBeNull());

    document.querySelector('[data-assignment-action="rename"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull());
    const renameNameInput = document.querySelector('[data-assignment-role="logical-name"]');
    expect(document.activeElement).toBe(renameNameInput);

    document.querySelector('[data-assignment-action="rename-review"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-confirm"]')).not.toBeNull());
    const renameConfirmBtn = document.querySelector('[data-assignment-action="rename-confirm"]');
    expect(document.activeElement).toBe(renameConfirmBtn);

    // Back from review to edit step, then from edit step back to editor
    document.querySelector('[data-assignment-action="logical-back"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="logical-back"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign"]')).not.toBeNull());

    document.querySelector('[data-assignment-action="reassign"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-terrarium"]')).not.toBeNull());
    const reassignTerrariumInput = document.querySelector('[data-assignment-role="logical-terrarium"]');
    expect(document.activeElement).toBe(reassignTerrariumInput);

    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'secondary';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Lower grove';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Lower grove air';
    document.querySelector('[data-assignment-action="reassign-review"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign-confirm"]')).not.toBeNull());
    const reassignConfirmBtn = document.querySelector('[data-assignment-action="reassign-confirm"]');
    expect(document.activeElement).toBe(reassignConfirmBtn);
  });

  it('ignores a deferred initial map response that resolves after init and a fresh load', async () => {
    let resolveStaleMap;
    const staleMapResponse = new Promise(resolve => { resolveStaleMap = resolve; });
    vi.stubGlobal('fetch', vi.fn(url => String(url) === '/api/sensors/map' ? staleMapResponse : response({})));

    const staleLoad = loadSensorAssignment();
    await flush(1);

    const ctxB = { deps: { escapeHtml, showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(ctxB);
    initSettingsState(ctxB);

    const freshMap = [{ node_id: 'node-1', node_version: HASH, probes: [{ channel: 1, terrarium: 'primary', label: 'fresh-probe' }], unresolved_operation: null }];
    const freshLogical = { contract_version: 'sensor-logical-series-browser-v1', series: [{ series_id: 'series-fresh', terrarium_id: 'primary', recorded_label: 'fresh-probe', name: 'Fresh Name', purpose: 'Fresh Purpose', name_version: 1, status: 'active' }] };
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(freshMap, true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(freshLogical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();
    expect(document.body.textContent).toContain('Fresh Name');

    resolveStaleMap(await response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }));
    await staleLoad;
    await flush();

    expect(document.body.textContent).toContain('Fresh Name');
    expect(document.body.textContent).not.toContain('Upper ledge');
  });

  it('ignores a deferred legacy scan response that resolves after init and a fresh load', async () => {
    let resolveStaleScan;
    const staleScanResponse = new Promise(resolve => { resolveStaleScan = resolve; });
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response({ probes: [] });
      if (path === '/api/sensors/scan') return staleScanResponse;
      return response({});
    }));

    const staleLoad = loadSensorAssignment();
    await flush(2);

    const ctxB = { deps: { escapeHtml, showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(ctxB);
    initSettingsState(ctxB);
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();
    expect(document.body.textContent).toContain('Upper ledge');

    resolveStaleScan(await response({ channels: [{ channel: 7, detected: true, node_id: 'node-1' }] }));
    await staleLoad;
    await flush();

    expect(document.body.textContent).toContain('Upper ledge');
    expect(document.querySelector('.sensor-probe-row[data-channel="7"]')).toBeNull();
    expectOpaqueLogicalRow(document.querySelector('.sensor-assignment-editor-row'));
  });

  it('ignores an in-flight cross-node clearance response after reset and reinitialization', async () => {
    let resolveStaleClearance;
    const staleClearanceResponse = new Promise(resolve => { resolveStaleClearance = resolve; });
    const requests = [];
    let removed = false;
    const destination = { node_id: 'stale-node', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null };
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/terrariums') return response({ terrariums: appState.terrariumsRegistry });
      if (path === '/api/sensors/map' && options.method === 'PUT') {
        removed = true;
        requests.push(JSON.parse(options.body));
        return response({ result: 'transition', operation_id: requests.at(-1).operation_id });
      }
      if (path === '/api/sensors/map') {
        requests.push('GET map');
        if (!removed) return response([...map(), destination], true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
        return staleClearanceResponse;
      }
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    const picker = document.querySelector('[data-canary-role="node-select"]');
    picker.value = picker.options[1].value;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="move-cross-node"]')?.disabled).toBe(false));
    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    document.querySelector('[data-assignment-action="move-cross-node"]').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Source removal saved'));
    expect(requests).toEqual(['GET map', 'GET map', expect.objectContaining({ node_id: 'node-1', base_version: HASH,
      intent: 'save', probes: [], history_policy: 'preserve', confirm_remove_all: true }), 'GET map']);

    const ctxB = { deps: { escapeHtml, showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(ctxB);
    initSettingsState(ctxB);
    const freshMap = [{ node_id: 'node-1', node_version: HASH, probes: [{ channel: 1, terrarium: 'primary', label: 'fresh-probe' }], unresolved_operation: null }];
    const freshLogical = { contract_version: 'sensor-logical-series-browser-v1', series: [{ series_id: 'series-fresh', terrarium_id: 'primary', recorded_label: 'fresh-probe', name: 'Fresh Name', purpose: 'Fresh Purpose', name_version: 1, status: 'active' }] };
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(freshMap, true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(freshLogical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    const auth = appState.auth;
    appState.auth = { userId: 'different-keeper' };
    try { await loadSensorAssignment(); } finally { appState.auth = auth; }
    await vi.waitFor(() => expect(document.body.textContent).toContain('Fresh Name'));

    resolveStaleClearance(await response([
      { node_id: 'node-1', node_version: HASH, probes: [], unresolved_operation: null },
      destination
    ]));
    await flush();

    expect(document.body.textContent).toContain('Fresh Name');
    expect(document.body.textContent).not.toContain('stale-node');
    expect(document.body.textContent).not.toContain('Choose destination');
    expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]')).toBeNull();
  });

  it('completes Rename from Manage and restores the updated authoritative summary', async () => {
    let currentName = 'Upper ledge';
    let currentVersion = 2;
    let renameBody;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.endsWith('/rename') && options.method === 'POST') {
        renameBody = JSON.parse(options.body);
        currentName = renameBody.name;
        currentVersion += 1;
        return response({ result: 'updated', name: currentName, name_version: currentVersion });
      }
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response({ ...logical, series: [{ ...logical.series[0], name: currentName, name_version: currentVersion }] });
      return response({ channels: [] });
    }));

    await loadSensorAssignment();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull());
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Canopy air';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename-review"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-confirm"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename-confirm"]').click();
    await vi.waitFor(() => {
      expect(renameBody).toMatchObject({ base_name_version: 2, name: 'Canopy air' });
      expect(renameBody?.operation_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/Renamed to “Canopy air”/), 'success');
      expect(document.querySelector('.sensor-series-name')?.textContent).toContain('Canopy air');
    });
  });

  it('keeps Rename review available with grounded copy after a stale-name conflict', async () => {
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.endsWith('/rename') && options.method === 'POST') return response({ code: 'STALE' }, false, 409);
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      return response({ channels: [] });
    }));

    await loadSensorAssignment();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull());
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Canopy air';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename-review"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-confirm"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename-confirm"]').click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toMatch(/changed elsewhere|already reserved/i);
      expect(document.querySelector('[data-assignment-action="rename-confirm"]')).not.toBeNull();
    });
  });

  it('renders exact Assign and Reassign request failures without clearing reviewed values', async () => {
    let mode = 'assign';
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/sensors/assign' && options.method === 'POST') return response({ error: 'Assignment rejected' }, false, 500);
      if (path === '/api/sensors/reassign' && options.method === 'POST') return response({ error: 'Reassignment rejected' }, false, 500);
      if (path === '/api/sensors/map') return response(mode === 'assign' ? map([]) : map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(mode === 'assign' ? { contract_version: 'sensor-logical-series-browser-v1', series: [] } : logical);
      return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] });
    }));

    await loadSensorAssignment();
    await flush();
    await openAssign(3);
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'primary';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Canopy';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Canopy air';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="assign-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="assign-review"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="assign-confirm"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="assign-confirm"]').click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Assignment rejected');
      expect(document.body.textContent).toContain('Canopy air');
    });

    mode = 'reassign';
    await loadSensorAssignment({ admit: true });
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="reassign"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-terrarium"]')).not.toBeNull());
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'secondary';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Lower canopy';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Lower canopy air';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="reassign-review"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign-confirm"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="reassign-confirm"]').click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('Reassignment rejected');
      expect(document.body.textContent).toContain('Lower canopy air');
    });
  });

  it('normalizes leading/trailing whitespace at Assign, Rename, and Reassign review boundaries while preserving internal whitespace', async () => {
    let assignBody;
    let renameBody;
    let reassignBody;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/sensors/assign') { assignBody = JSON.parse(options.body); return response({ result: 'transition' }); }
      if (path.includes('/rename')) { renameBody = JSON.parse(options.body); return response({ name: renameBody.name }); }
      if (path === '/api/sensors/reassign') { reassignBody = JSON.parse(options.body); return response({ result: 'transition' }); }
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();

    // 1. Assign with edge whitespace and internal spaces
    await openAssign(3);
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'primary';
    const assignNameInput = document.querySelector('[data-assignment-role="logical-name"]');
    const assignPurposeInput = document.querySelector('[data-assignment-role="logical-purpose"]');

    // Whitespace-only name fails validation
    assignNameInput.value = '   ';
    assignPurposeInput.value = '  Valid Purpose  ';
    document.querySelector('[data-assignment-action="assign-review"]').click();
    expect(document.querySelector('[data-assignment-action="assign-confirm"]')).toBeNull();

    // Valid with edge whitespace and internal spaces
    assignNameInput.value = '  Canopy   Pocket  ';
    assignPurposeInput.value = '  Upper   Canopy Air  ';
    document.querySelector('[data-assignment-action="assign-review"]').click();
    expect(document.querySelector('.sensor-logical-review').textContent).toContain('Canopy   Pocket');
    expect(document.querySelector('.sensor-logical-review').textContent).toContain('Upper   Canopy Air');
    document.querySelector('[data-assignment-action="assign-confirm"]').click();
    await flush();
    expect(assignBody.destination.name).toBe('Canopy   Pocket');
    expect(assignBody.destination.purpose).toBe('Upper   Canopy Air');

    // 2. Rename with edge whitespace and internal spaces
    await loadSensorAssignment();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull());
    const renameInput = document.querySelector('[data-assignment-role="logical-name"]');
    renameInput.value = '  Renamed   Sensor  ';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename-review"]').click();
    await vi.waitFor(() => {
      expect(document.querySelector('.sensor-logical-review')?.textContent).toContain('Renamed   Sensor');
      expect(document.querySelector('[data-assignment-action="rename-confirm"]')).not.toBeNull();
    });
    document.querySelector('[data-assignment-action="rename-confirm"]').click();
    await vi.waitFor(() => expect(renameBody?.name).toBe('Renamed   Sensor'));

    // 3. Reassign with edge whitespace and internal spaces
    await loadSensorAssignment();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="reassign"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-terrarium"]')).not.toBeNull());
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'secondary';
    document.querySelector('[data-assignment-role="logical-channel"]').value = '4';
    const reassignNameInput = document.querySelector('[data-assignment-role="logical-name"]');
    const reassignPurposeInput = document.querySelector('[data-assignment-role="logical-purpose"]');
    reassignNameInput.value = '  Reassigned   Name  ';
    reassignPurposeInput.value = '  Reassigned   Purpose  ';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="reassign-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="reassign-review"]').click();
    await vi.waitFor(() => {
      expect(document.querySelector('.sensor-logical-review')?.textContent).toContain('Reassigned   Name');
      expect(document.querySelector('.sensor-logical-review')?.textContent).toContain('Reassigned   Purpose');
      expect(document.querySelector('[data-assignment-action="reassign-confirm"]')).not.toBeNull();
    });
    document.querySelector('[data-assignment-action="reassign-confirm"]').click();
    await vi.waitFor(() => {
      expect(reassignBody?.destination?.name).toBe('Reassigned   Name');
      expect(reassignBody?.destination?.purpose).toBe('Reassigned   Purpose');
    });

    // 4. Non-ASCII edge whitespace (NBSP, figure space, and FEFF) is preserved in review and request
    await loadSensorAssignment();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull());
    const unicodeInput = document.querySelector('[data-assignment-role="logical-name"]');
    unicodeInput.value = ' \u00A0\u2007\uFEFFUnicode Name\uFEFF\u2007\u00A0 ';
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="rename-review"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="rename-review"]').click();
    await vi.waitFor(() => {
      expect(document.querySelector('.sensor-logical-review')?.textContent).toContain('\u00A0\u2007\uFEFFUnicode Name\uFEFF\u2007\u00A0');
      expect(document.querySelector('[data-assignment-action="rename-confirm"]')).not.toBeNull();
    });
    document.querySelector('[data-assignment-action="rename-confirm"]').click();
    await vi.waitFor(() => expect(renameBody?.name).toBe('\u00A0\u2007\uFEFFUnicode Name\uFEFF\u2007\u00A0'));
  });
});
