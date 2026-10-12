import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildPurposeUpdateRequest,
  parseLogicalSeriesProjection,
  parseSensorMapCapabilities,
  purposeTextError,
  purposeUpdatePath
} from '../../public/app/domain/sensor-assignment-v10.js';
import {
  assignmentPickerHtml,
  bindSensorSummaryEvents,
  createLegacySensorAssignment,
  createSensorFocusController,
  createSensorSummaryController,
  menuNavigationTarget,
  purposeCapabilityMessage,
  sensorSummaryHtml
} from '../../public/app/features/settings/sensors-summary.js';
import { createPurposeController, IMPACT_COPY, REASSIGN_COPY, purposeFlowHtml } from '../../public/app/features/settings/sensors-purpose.js';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, removeSensorProbe, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState } from '../../public/app/features/settings/state.js';

const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[character]));
const SERIES_ID = 'series-11111111-1111-4111-8111-111111111111';
const NODE_VERSION = 'a'.repeat(64);
const PURPOSE = 'Track upper canopy temperature';

function headers(values = {}) {
  return { get: name => Object.entries(values).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? null };
}

function response(body, { ok = true, status = ok ? 200 : 400, headers: values = {} } = {}) {
  return Promise.resolve({ ok, status, headers: headers(values), json: () => Promise.resolve(body) });
}

function mapHeaders(purpose = 'enabled') {
  return {
    'X-Sensor-Logical-Series': 'available',
    'X-Sensor-Assignment-Controls': 'enabled',
    'X-Sensor-Purpose-Edit': purpose
  };
}

function mapBody() {
  return [{ node_id: 'node-z-production', node_version: NODE_VERSION, probes: [
    { channel: 0, terrarium: 'primary', label: 'recorded-upper' },
    { channel: 1, terrarium: 'ambient', label: 'heater' }
  ], unresolved_operation: null }];
}

function projection({ purpose = PURPOSE, purposeVersion = 3, contract = 'sensor-logical-series-browser-v2' } = {}) {
  return { contract_version: contract, series: [{
    series_id: SERIES_ID, terrarium_id: 'primary', recorded_label: 'recorded-upper',
    name: 'Upper canopy', purpose, name_version: 2, status: 'active', purpose_version: purposeVersion
  }] };
}

async function flush(times = 10) {
  for (let index = 0; index < times; index += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}


describe('V10 Settings runtime', () => {
  let showToast;

  beforeEach(() => {
    document.body.innerHTML = '<div id="sensor-assignment-section"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"></div></div>';
    appState.demoModeActive = false;
    appState.terrariumsRegistry = [{ id: 'primary', name: 'Primary Enclosure', role: 'enclosure' }];
    showToast = vi.fn();
    const context = { deps: { escapeHtml, showToast, showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(context); initSettingsState(context); setupSensorAssignment();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('fetches v2 only when recognized, renders one Manage, and makes zero mutations through menu/edit/review/back/cancel/refresh', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      calls.push([String(url), options]);
      if (String(url).includes('logical-series')) return response(projection(), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } });
      if (String(url).includes('/api/sensors/map')) return response(mapBody(), { headers: mapHeaders('enabled') });
      return response({ channels: [{ channel: 0, detected: true }, { channel: 3, detected: true }] });
    }));
    await loadSensorAssignment(); await flush();
    expect(calls.some(([url]) => url.endsWith('/api/sensors/logical-series?format=v2'))).toBe(true);
    expect(document.querySelectorAll('[data-assignment-action="manage-toggle"]')).toHaveLength(1);
    expect(document.body.textContent).toContain('1 detected channel is not assigned');
    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    document.querySelector('[data-assignment-action="edit-purpose"]').click();
    await flush();
    const field = document.querySelector('[data-assignment-role="purpose-value"]');
    expect(field).toBe(document.activeElement);
    document.querySelector('[data-assignment-action="purpose-review"]').click();
    await flush();
    expect(document.body.textContent).toMatch(/Purpose is unchanged/i);
    expect(calls.filter(([, options]) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(options.method))).toHaveLength(0);
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Current upper canopy temperature';
    document.querySelector('[data-assignment-action="purpose-review"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-action="purpose-confirm"]')).toBe(document.activeElement);
    document.querySelector('[data-assignment-action="purpose-back"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-role="purpose-value"]').value).toBe('Current upper canopy temperature');
    document.querySelector('[data-assignment-action="purpose-cancel"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-action="manage-toggle"]')).toBe(document.activeElement);
    document.querySelector('[data-assignment-action="rescan"]').click();
    await flush();
    expect(calls.filter(([, options]) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(options.method))).toHaveLength(0);
  });

  it('does not open a stale row when the first Purpose module import resolves after init', async () => {
    const pendingImport = deferred();
    const firstContext = {
      deps: {
        escapeHtml, showToast, showConfirmDialog: vi.fn().mockResolvedValue(true),
        getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary',
        sensorPurposeImporter: () => pendingImport.promise
      }, actions: {}
    };
    init(firstContext); initSettingsState(firstContext);
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/logical-series')) return response(projection(), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } });
      if (path.includes('/api/sensors/map')) return response(mapBody(), { headers: mapHeaders('enabled') });
      return response({ channels: [] });
    }));
    await loadSensorAssignment(); await flush();
    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    document.querySelector('[data-assignment-action="edit-purpose"]').click();
    await flush(1);

    const nextContext = { ...firstContext, deps: { ...firstContext.deps, sensorPurposeImporter: undefined } };
    init(nextContext); initSettingsState(nextContext);
    pendingImport.resolve({ createPurposeController });
    await flush();

    expect(document.querySelector('[data-assignment-role="purpose-value"]')).toBeNull();
    expect(document.querySelector('.sensor-purpose-flow')).toBeNull();
  });

  it('does not request v2 for V9 and entirely omits Edit purpose', async () => {
    const calls = [];
    const v1 = projection({ contract: 'sensor-logical-series-browser-v1' }); delete v1.series[0].purpose_version;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      calls.push([String(url), options]);
      if (String(url).includes('logical-series')) return response(v1);
      if (String(url).includes('/api/sensors/map')) return response(mapBody(), { headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' } });
      return response({ channels: [] });
    }));
    await loadSensorAssignment(); await flush();
    expect(calls.some(([url]) => url.includes('format=v2'))).toBe(false);
    expect(document.querySelector('[data-assignment-action="manage-toggle"]')).toBeTruthy();
    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    expect(document.querySelector('[data-assignment-action="edit-purpose"]')).toBeNull();
    expect(document.body.textContent).toContain('Upper canopy');
  });

  it('keeps exact V10 Purpose editing available when assignment controls are disabled', async () => {
    const requests = [];
    let currentPurpose = PURPOSE;
    let currentPurposeVersion = 3;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      const method = options.method || 'GET';
      requests.push({ path, method, body: options.body ? JSON.parse(options.body) : null });
      if (method === 'POST') {
        currentPurpose = JSON.parse(options.body).purpose;
        currentPurposeVersion += 1;
        return response({ result: 'updated', purpose: currentPurpose, purpose_version: currentPurposeVersion });
      }
      if (path.includes('/api/sensors/logical-series')) {
        return response(projection({ purpose: currentPurpose, purposeVersion: currentPurposeVersion }), {
          headers: { 'X-Sensor-Purpose-Edit': 'enabled' }
        });
      }
      if (path.includes('/api/sensors/map')) {
        return response(mapBody(), { headers: {
          'X-Sensor-Logical-Series': 'available',
          'X-Sensor-Assignment-Controls': 'disabled',
          'X-Sensor-Purpose-Edit': 'enabled'
        } });
      }
      return response({ channels: [{ channel: 0, detected: true }, { channel: 3, detected: true }] });
    }));

    await loadSensorAssignment();
    await flush();

    const v2Reads = () => requests.filter(request => request.method === 'GET'
      && request.path === '/api/sensors/logical-series?format=v2');
    const mutations = () => requests.filter(request => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method));
    expect(v2Reads()).toHaveLength(1);
    expect(requests.some(request => request.path === '/api/sensors/logical-series')).toBe(false);
    expect(document.querySelector('.sensor-series-name').textContent).toContain('Upper canopy');
    expect(document.querySelector('.sensor-series-purpose').textContent).toContain(PURPOSE);
    expect(document.querySelector('.sensor-technical-details').textContent).toContain('sensor-logical-series-browser-v2');
    expect(document.querySelector('.sensor-technical-details').textContent).toContain('Purpose-edit projection header');
    expect(document.body.textContent).toContain('Assignment controls are off. Purpose editing remains available for current descriptive metadata only.');

    const manage = document.querySelector('[data-assignment-action="manage-toggle"]');
    expect(document.querySelectorAll('[data-assignment-action="manage-toggle"]')).toHaveLength(1);
    expect(document.querySelector('[data-assignment-action="assign-probe"]')).toBeNull();
    expect(document.querySelector('[data-assignment-action="review-save"]')).toBeNull();
    expect(document.querySelector('[data-assignment-action="rescan"]')).toBeTruthy();
    manage.click();
    expect(Array.from(document.querySelectorAll('[role="menuitem"]'), item => item.textContent.trim())).toEqual(['Edit purpose']);
    for (const action of ['rename', 'reassign', 'change-connection', 'move-cross-node', 'remove-row']) {
      expect(document.querySelector(`[data-assignment-action="${action}"]`)).toBeNull();
    }
    expect(mutations()).toHaveLength(0);

    document.querySelector('[data-assignment-action="edit-purpose"]').click();
    await flush();
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Describe current upper canopy air';
    document.querySelector('[data-assignment-action="purpose-review"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-action="purpose-confirm"]')).toBeTruthy();
    expect(mutations()).toHaveLength(0);
    document.querySelector('[data-assignment-action="purpose-back"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-role="purpose-value"]').value).toBe('Describe current upper canopy air');
    document.querySelector('[data-assignment-action="purpose-cancel"]').click();
    await flush();
    document.querySelector('[data-assignment-action="rescan"]').click();
    await flush();
    expect(mutations()).toHaveLength(0);

    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    document.querySelector('[data-assignment-action="edit-purpose"]').click();
    await flush();
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Describe current upper canopy air';
    document.querySelector('[data-assignment-action="purpose-review"]').click();
    await flush();
    const confirm = document.querySelector('[data-assignment-action="purpose-confirm"]');
    confirm.click();
    confirm.click();
    await flush();

    expect(mutations()).toHaveLength(1);
    expect(mutations()[0].path).toBe(`/api/sensors/logical-series/${SERIES_ID}/purpose`);
    expect(Object.keys(mutations()[0].body)).toEqual(['operation_id', 'base_purpose_version', 'purpose']);
    expect(mutations()[0].body).toMatchObject({
      base_purpose_version: 3,
      purpose: 'Describe current upper canopy air'
    });
    expect(mutations()[0].body.operation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(v2Reads()).toHaveLength(2);
    expect(document.querySelector('.sensor-series-purpose').textContent).toContain('Describe current upper canopy air');
    expect(document.body.textContent).toContain('Assignment controls are off. Purpose editing remains available for current descriptive metadata only.');
  });

  it('sends exactly one Purpose mutation only on final Confirm and locks until v2 refetch succeeds', async () => {
    const mutations = [];
    let projectionCount = 0;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (options.method === 'POST') { mutations.push([path, JSON.parse(options.body)]); return response({ result: 'updated', purpose: 'Current canopy air', purpose_version: 4 }); }
      if (path.includes('logical-series')) { projectionCount += 1; return response(projection({ purpose: projectionCount > 1 ? 'Current canopy air' : PURPOSE, purposeVersion: projectionCount > 1 ? 4 : 3 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }); }
      if (path.includes('/api/sensors/map')) return response(mapBody(), { headers: mapHeaders('enabled') });
      return response({ channels: [] });
    }));
    await loadSensorAssignment(); await flush();
    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    document.querySelector('[data-assignment-action="edit-purpose"]').click();
    await flush();
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Current canopy air';
    document.querySelector('[data-assignment-action="purpose-review"]').click();
    await flush();
    expect(mutations).toHaveLength(0);
    const confirm = document.querySelector('[data-assignment-action="purpose-confirm"]');
    confirm.click(); confirm.click();
    await flush();
    expect(mutations).toHaveLength(1);
    expect(mutations[0][0]).toContain(`/api/sensors/logical-series/${SERIES_ID}/purpose`);
    expect(Object.keys(mutations[0][1])).toEqual(['operation_id', 'base_purpose_version', 'purpose']);
    expect(mutations[0][1]).toMatchObject({ base_purpose_version: 3, purpose: 'Current canopy air' });
    expect(mutations[0][1].operation_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(document.body.textContent).toContain('Current canopy air');
  });

  it('on stale 409 refetches v2, shows latest beside draft, and requires an explicit second review without retry', async () => {
    const mutations = [];
    let projectionCount = 0;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (options.method === 'POST') { mutations.push(JSON.parse(options.body)); return response({ code: 'SENSOR_LOGICAL_PURPOSE_STALE_VERSION' }, { ok: false, status: 409 }); }
      if (path.includes('logical-series')) { projectionCount += 1; return response(projection({ purpose: projectionCount > 1 ? 'Latest saved canopy Purpose' : PURPOSE, purposeVersion: projectionCount > 1 ? 4 : 3 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }); }
      if (path.includes('/api/sensors/map')) return response(mapBody(), { headers: mapHeaders('enabled') });
      return response({ channels: [] });
    }));
    await loadSensorAssignment(); await flush();
    document.querySelector('[data-assignment-action="manage-toggle"]').click();
    document.querySelector('[data-assignment-action="edit-purpose"]').click();
    await flush();
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'My preserved draft';
    document.querySelector('[data-assignment-action="purpose-review"]').click();
    await flush();
    document.querySelector('[data-assignment-action="purpose-confirm"]').click();
    await flush();
    expect(mutations).toHaveLength(1);
    expect(document.body.textContent).toContain('Latest saved canopy Purpose');
    expect(document.body.textContent).toContain('My preserved draft');
    document.querySelector('[data-assignment-action="purpose-review-stale"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-action="purpose-confirm"]')).toBeTruthy();
    expect(mutations).toHaveLength(1);
  });

  it('skips hardware requests in Demo Mode and renders the deterministic capability state', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    appState.demoModeActive = true;
    await loadSensorAssignment();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toMatch(/synthetic telemetry/i);
    expect(document.getElementById('sensor-assignment-actions').hidden).toBe(true);
    appState.demoModeActive = false;
  });

  it.each([
    [{ code: 'PI_OFFLINE' }, 'Sensor hub is offline'],
    [{ error: 'Map unavailable' }, 'Map unavailable']
  ])('renders map load failures without exposing controls (%j)', async (failure, expected) => {
    vi.stubGlobal('fetch', vi.fn(() => response(failure, { ok: false, status: 503 })));
    await loadSensorAssignment();
    expect(document.body.textContent).toContain(expected);
    expect(document.querySelector('[data-assignment-action]')).toBeNull();
  });

  it('renders a map-body parse failure and a legacy scan-body parse failure as grounded load errors', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true, headers: headers(mapHeaders()), json: () => Promise.reject(new Error('Invalid map JSON'))
    })));
    await loadSensorAssignment();
    expect(document.body.textContent).toContain('Invalid map JSON');

    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map')
      ? response({ probes: [] })
      : Promise.resolve({ ok: true, json: () => Promise.reject(new Error('Invalid scan JSON')) })));
    await loadSensorAssignment();
    expect(document.body.textContent).toContain('Invalid scan JSON');
  });

  it('renders scan failures for the legacy map shape and the no-sensors capability state', async () => {
    const context = {
      deps: { escapeHtml, showToast, showConfirmDialog: vi.fn(), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {}
    };
    init(context);
    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map')
      ? response({ probes: [] })
      : response({ code: 'PI_OFFLINE' }, { ok: false, status: 503 })));
    await loadSensorAssignment();
    expect(document.body.textContent).toMatch(/hub is offline/i);

    init({ ...context, deps: { ...context.deps, getActiveTerrarium: () => ({ has_sensors: false }), getTerrariumName: () => 'No Sensor Enclosure' } });
    vi.stubGlobal('fetch', vi.fn(() => response({ probes: [] })));
    await loadSensorAssignment();
    expect(document.getElementById('sensor-assignment-body').textContent).toBe('');
  });

  it.each([
    ['rejected v2', () => response({ code: 'NO_PROJECTION' }, { ok: false, status: 503 })],
    ['malformed v2', () => response({}, { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } })],
    ['transport failure', () => Promise.reject(new Error('network down'))]
  ])('fails %s projection closed with no mutation controls', async (_label, logicalResponse) => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/logical-series')) return logicalResponse();
      if (path.includes('/api/sensors/map')) return response(mapBody(), { headers: mapHeaders('enabled') });
      return response({ channels: [] });
    }));
    await loadSensorAssignment();
    await flush();
    expect(document.body.textContent).toMatch(/could not be confirmed|mutation controls stay unavailable/i);
    expect(document.querySelector('[data-assignment-action="manage-toggle"]')).toBeNull();
    expect(document.querySelector('[data-assignment-action="assign-probe"]')).toBeNull();
  });

  it('ignores a failed scan annotation and keeps the authoritative logical summary usable', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/logical-series')) return response(projection(), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } });
      if (path.includes('/api/sensors/map')) return response(mapBody(), { headers: mapHeaders('enabled') });
      return Promise.reject(new Error('scan unavailable'));
    }));
    await loadSensorAssignment();
    await flush();
    expect(document.body.textContent).toContain('Upper canopy');
    expect(document.body.textContent).toContain('Detection unknown');
  });

  it('keeps a failed pending-operation cancel retryable, then confirms a successful cancel through authoritative refetch', async () => {
    let pending = true;
    let cancelAttempts = 0;
    const pendingMap = () => [{
      ...mapBody()[0],
      unresolved_operation: pending ? {
        operation_id: '11234567-89ab-4cde-8123-456789abcdef',
        intent: 'save', phase: 'requested', blocked_code: null,
        desired_probes: mapBody()[0].probes
      } : null
    }];
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.endsWith('/map/cancel') && options.method === 'POST') {
        cancelAttempts += 1;
        if (cancelAttempts === 1) return response({ error: 'Cancel unavailable' }, { ok: false, status: 503 });
        pending = false;
        return response({ result: 'cancelled' });
      }
      if (path.includes('/api/sensors/logical-series')) return response(projection(), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } });
      if (path.includes('/api/sensors/map')) return response(pendingMap(), { headers: mapHeaders('enabled') });
      return response({ channels: [] });
    }));

    await loadSensorAssignment();
    await flush();
    let cancel = document.querySelector('[data-assignment-action="cancel"]');
    expect(cancel).not.toBeNull();
    cancel.click();
    await flush();
    expect(showToast).toHaveBeenCalledWith('Cancel unavailable', 'error');
    cancel = document.querySelector('[data-assignment-action="cancel"]');
    expect(cancel.disabled).toBe(false);
    expect(cancel.textContent).toBe('Cancel');

    cancel.click();
    await flush();
    expect(cancelAttempts).toBe(2);
    expect(showToast).toHaveBeenCalledWith('Cancelled. The active map is unchanged.', 'success');
    expect(document.querySelector('[data-assignment-action="cancel"]')).toBeNull();
    expect(document.querySelector('[data-assignment-action="manage-toggle"]')).not.toBeNull();
  });

  it('renders and retries the generic post-mutation projection-unavailable state', async () => {
    let mapReads = 0;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/sensors/assign' && options.method === 'POST') return response({ result: 'transition' });
      if (path.includes('/api/sensors/logical-series')) return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      if (path.includes('/api/sensors/map')) {
        mapReads += 1;
        if (mapReads === 2) return response({ error: 'temporarily unavailable' }, { ok: false, status: 503 });
        return response([{ node_id: 'node-a', node_version: NODE_VERSION, probes: [], unresolved_operation: null }], { headers: {
          'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled'
        } });
      }
      return response({ channels: [{ channel: 3, detected: true }] });
    }));

    await loadSensorAssignment();
    await flush();
    document.querySelector('[data-assignment-action="assign-probe"]').click();
    await flush();
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'primary';
    document.querySelector('[data-assignment-role="logical-channel"]').value = '3';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Canopy';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Canopy air';
    document.querySelector('[data-assignment-action="assign-review"]').click();
    document.querySelector('[data-assignment-action="assign-confirm"]').click();
    await flush();
    expect(document.body.textContent).toMatch(/could not be confirmed/i);
    const retry = document.querySelector('[data-canary-action="retry-projection"]');
    retry.click();
    await flush();
    expect(mapReads).toBe(3);
    expect(document.querySelector('[data-assignment-action="assign-probe"]')).not.toBeNull();
  });

  it('supports direct legacy removal before lazy UI initialization and preserves history', async () => {
    document.getElementById('sensor-assignment-body').innerHTML = `
      <div class="sensor-probe-row" data-channel="2">
        <select class="sensor-probe-terrarium"><option value="primary" selected>Primary</option></select>
        <input class="sensor-probe-label" value="Warm side">
      </div>`;
    let putBody;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.includes('/api/sensors/history/exists')) return response({ probes: [] });
      if (path.includes('/api/sensors/map') && options.method === 'PUT') {
        putBody = JSON.parse(options.body);
        return response({ result: 'saved' });
      }
      if (path.includes('/api/sensors/map')) return response({ error: 'Stop after save' }, { ok: false, status: 503 });
      return response({});
    }));

    await removeSensorProbe(2);

    expect(putBody).toEqual({ probes: [] });
    expect(document.querySelector('.sensor-probe-row[data-channel="2"]')).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/Sensor assignment saved/), 'success');
  });
});
