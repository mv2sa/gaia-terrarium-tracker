import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPurposeController } from '../../public/app/features/settings/sensors-purpose.js';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, removeSensorProbe, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState, isSettingsFormDirty } from '../../public/app/features/settings/state.js';
import { sensorReadings } from '../../public/app/features/overview/readings.js';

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

const action = (name, index = 0) => document.querySelectorAll(`[data-assignment-action="${name}"]`)[index];
const field = name => document.querySelector(`[data-assignment-role="${name}"]`);
function change(select, value) {
  select.value = String(value);
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

function editChannel(index, channel) {
  action('manage-toggle', index).click();
  action('change-connection', index).click();
  change(document.querySelectorAll('.sensor-series-row')[index].querySelector('select'), channel);
}

function fleetFixture({ maps = mapBody(), series = projection().series, request } = {}) {
  const writes = [];
  vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
    const path = String(url);
    if (path === '/api/terrariums') return response({ terrariums: appState.terrariumsRegistry });
    if (path.includes('/map?operation_id=')) return response({ operation_id: path.split('=')[1], node_id: maps[0].node_id, phase: 'committed' });
    if (options.body) writes.push({ path, body: JSON.parse(options.body) });
    const reply = request?.(path, options, writes);
    if (reply) return reply;
    if (path.includes('logical-series')) return response({ ...projection(), series }, { headers: mapHeaders() });
    if (path.endsWith('/map')) return response(maps, { headers: mapHeaders() });
    return response({ channels: [{ channel: 4, detected: true }, { channel: 5, detected: false }] });
  }));
  return writes;
}

function multipleProbes() {
  const maps = mapBody(), series = projection().series;
  for (const channel of [2, 3]) {
    const label = `spot-${channel}`;
    maps[0].probes.push({ channel, terrarium: 'primary', label });
    series.push({ ...series[0], series_id: `series-${channel}`, recorded_label: label, name: label });
  }
  return { maps, series };
}

const destination = () => ({ node_id: 'south', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null });

it('does not lend the channel’s live label to stale or undated readings in older responses', () => {
  const ctx = { deps: { convertTempC: value => value, temperatureUnitLabel: () => '°C' } };
  const fresh = { label: 'Fresh', temperature_c: 20, freshness: 'fresh', observed_at: '2026-01-01T12:00:00Z' };
  document.body.innerHTML = sensorReadings(ctx, { live_basis: 'live', probes: [fresh,
    { label: 'Stale', temperature_c: 21, freshness: 'stale', observed_at: '2026-01-01T10:00:00Z' },
    { label: 'Undated', live_basis: 'cycling', freshness: 'unknown', observed_at: null }
  ] }, 'UTC');
  const [current, old, missing] = document.querySelectorAll('.overview-probe');
  expect(current.textContent).toContain('Live probe');
  expect(old.textContent).toMatch(/21°C.*last reading.*10:00/);
  expect(missing.textContent).toContain('Time not recorded');
  expect(old.textContent + missing.textContent).not.toMatch(/Live probe|Sensor cycling/);
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}


describe('V10 Settings runtime', () => {
  let showToast;

  beforeEach(() => {
    document.body.innerHTML = '<div id="sensor-assignment-section"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"><button id="btn-rescan-sensors">Refresh detection</button></div></div>';
    appState.demoModeActive = false;
    appState.terrariumsRegistry = [{ id: 'primary', name: 'Primary Enclosure', role: 'enclosure' }];
    showToast = vi.fn();
    const context = { deps: { escapeHtml, showToast, showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(context); initSettingsState(context); setupSensorAssignment();
  });

  afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); });

  it.each([[[]], [[mapBody()[0], destination()]]])('requires a real node selection before offering mutations (%j)', async maps => {
    const writes = fleetFixture({ maps });
    await loadSensorAssignment();
    expect(document.body.textContent).toContain(maps.length ? 'Choose a sensor node' : 'No sensor nodes');
    expect(action('assign-probe')).toBeUndefined();
    expect(action('manage-toggle')).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('preserves both channel edits, a removal and live detection through rescan, review and Back', async () => {
    const writes = fleetFixture(multipleProbes());
    await loadSensorAssignment();
    editChannel(0, 4);
    editChannel(1, 5);
    action('manage-toggle', 2).click();
    action('remove-row', 2).click();
    action('rescan').click();
    await flush();
    const rows = document.querySelectorAll('.sensor-series-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('select').value).toBe('4');
    expect(rows[0].textContent).toContain('Live');
    expect(rows[1].querySelector('select').value).toBe('5');
    expect(rows[1].textContent).toContain('Not detected');
    action('review-save').click();
    await flush();
    expect(document.body.textContent).toContain('Channel 0 to 4');
    expect(document.body.textContent).toContain('Channel 2 to 5');
    expect(document.body.textContent).toMatch(/spot-3.*Assignment removed/);
    action('review-back').click();
    expect(document.querySelectorAll('.sensor-series-row')).toHaveLength(2);
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    expect(writes).toEqual([]);
  });

  it('keeps a legacy label draft and a removed row while refreshing detection only', async () => {
    let detected = true;
    const writes = fleetFixture({ request(path) {
      if (path.endsWith('/map')) return response({ probes: [] });
      return response({ channels: [0, 1].map(channel => ({ channel, detected, terrarium: 'primary', label: `Probe ${channel}` })) });
    } });
    await loadSensorAssignment();
    const label = document.querySelector('.sensor-probe-label');
    label.value = 'Draft name';
    document.querySelector('.sensor-probe-row[data-channel="1"]').remove();
    detected = false;
    document.getElementById('btn-rescan-sensors').click();
    await flush();
    expect(document.querySelectorAll('.sensor-probe-row')).toHaveLength(1);
    expect(document.querySelector('.sensor-probe-label').value).toBe('Draft name');
    expect(document.body.textContent).toContain('Not detected');
    expect(writes).toEqual([]);
  });

  it('restores only previously enabled review controls after a failed save', async () => {
    const pending = deferred();
    const writes = fleetFixture({ request: (_path, options) => options.method === 'PUT' ? pending.promise : null });
    await loadSensorAssignment();
    action('remove-row').click();
    action('review-save').click(); await flush();
    const back = action('review-back');
    const confirm = action('confirm-save');
    const disabled = document.createElement('input');
    disabled.disabled = true;
    back.after(disabled);
    confirm.focus();
    confirm.click(); confirm.click();
    expect(back.disabled).toBe(true);
    pending.resolve(await response({}, { ok: false, status: 503 }));
    await flush();
    expect(writes).toHaveLength(1);
    expect(back.disabled).toBe(false);
    expect(disabled.disabled).toBe(true);
    expect(confirm).toBe(document.activeElement);
    back.click();
    action('assign-probe').click(); await flush();
    action('logical-back').click();
    action('rescan').click(); await flush();
    expect(action('manage-toggle')).toBeUndefined();
    expect(document.body.textContent).not.toContain('Other Manage actions');
  });

  it('preserves a stale Purpose alongside connection edits across 409 → 503 → retry and explicit review', async () => {
    let reads = 0;
    const writes = fleetFixture({ ...multipleProbes(), request(path, options) {
      if (options.method === 'POST') return response({}, { ok: false, status: 409 });
      if (!path.includes('logical-series')) return;
      if (++reads === 2) return response({}, { ok: false, status: 503 });
      if (reads === 3) return response(projection({ purpose: 'Latest', purposeVersion: 4 }), { headers: mapHeaders() });
    } });
    await loadSensorAssignment();
    editChannel(1, 5);
    action('remove-row', 2).click();
    action('edit-purpose').click();
    await flush();
    field('purpose-value').value = 'My draft';
    action('purpose-review').click();
    await flush();
    action('purpose-confirm').click();
    await flush();
    const retry = action('purpose-retry-refetch');
    retry.click(); retry.click();
    await flush();
    expect(reads).toBe(3);
    expect(document.body.textContent).toContain('My draft');
    expect(document.body.textContent).toContain('Latest');
    action('purpose-review-stale').click();
    await flush();
    expect(action('purpose-confirm')).toBeTruthy();
    expect(writes).toHaveLength(1);
    action('purpose-back').click();
    await flush();
    action('purpose-cancel').click();
    await flush();
    expect(document.querySelectorAll('.sensor-series-row')).toHaveLength(2);
    expect(document.querySelector('.sensor-series-row select').value).toBe('5');
    expect(document.querySelector('.sensor-series-purpose').textContent).toContain('Latest');
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  });

  it('honors the dirty guard before Assign and the rescan confirmation', async () => {
    const confirm = vi.fn().mockResolvedValue(false);
    const ctx = { deps: { escapeHtml, showConfirmDialog: confirm, showToast }, actions: {} };
    init(ctx); initSettingsState(ctx);
    const writes = fleetFixture();
    await loadSensorAssignment();
    editChannel(0, 5);
    action('rescan').click();
    await flush();
    action('assign-probe').click();
    await flush();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(field('logical-name')).toBeNull();
    expect(document.querySelector('.sensor-series-row select').value).toBe('5');
    expect(writes).toHaveLength(0);
  });

  it('prevents single-node removal and rechecks destination availability at submission', async () => {
    const maps = mapBody();
    const writes = fleetFixture({ maps });
    await loadSensorAssignment();
    action('manage-toggle').click();
    const unavailable = action('move-cross-node');
    expect(unavailable.getAttribute('aria-disabled')).toBe('true');
    expect(document.getElementById(unavailable.getAttribute('aria-describedby')).textContent).toMatch(/free channel/);
    action('change-connection').focus();
    action('change-connection').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(unavailable);
    unavailable.click(); await flush(); expect(writes).toHaveLength(0);
    maps.push(destination());
    await loadSensorAssignment({ admit: true });
    const picker = document.querySelector('#sensor-canary-node');
    change(picker, picker.options[1].value);
    const move = action('move-cross-node');
    expect(move.disabled).toBe(false);
    maps[1].probes = Array.from({ length: 8 }, (_, channel) => ({ channel, terrarium: 'primary', label: `busy-${channel}` }));
    move.click();
    await flush();
    expect(writes).toEqual([]);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/destination/i), 'error');
  });

  it('keeps the move gap visible, checks the fleet again and retries only the failed step', async () => {
    const maps = [...mapBody(), destination(), { ...destination(), node_id: 'west' }];
    let removals = 0, adds = 0;
    const writes = fleetFixture({ maps, request(path, options) {
      if (options.method === 'PUT') {
        if (++removals === 1) return response({ error: 'Removal failed', code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE', retryable: true }, { ok: false, status: 503 });
        maps[0].probes = maps[0].probes.filter(p => p.label === 'heater');
        return response({ result: 'transition' });
      }
      if (path.endsWith('/move/destination')) {
        if (++adds === 1) return response({ error: 'Connection failed', code: 'SENSOR_ASSIGNMENT_V8_UNAVAILABLE', retryable: true }, { ok: false, status: 503 });
        return response({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
      }
    } });
    await loadSensorAssignment();
    const picker = document.querySelector('#sensor-canary-node');
    change(picker, picker.options[1].value);
    action('move-cross-node').click();
    await flush();
    expect(showToast).toHaveBeenCalledWith('Removal failed', 'error');
    expect(action('move-cross-node').disabled).toBe(false);
    action('move-cross-node').click();
    await flush();
    expect(document.body.textContent).toMatch(/monitoring.*interrupted/i);
    change(field('crossnode-dest-channel'), 4);
    action('crossnode-add-destination').click();
    await flush();
    maps[2].unresolved_operation = { operation_id: 'other', phase: 'requested' };
    action('crossnode-confirm-destination').click();
    await flush();
    expect(adds).toBe(0);
    expect(document.body.textContent).toMatch(/pending/i);
    maps[2].unresolved_operation = null;
    for (const attempt of [1, 2]) {
      expect(field('crossnode-dest-channel').value).toBe('4');
      action('crossnode-add-destination').click();
      await flush();
      const submit = action('crossnode-confirm-destination');
      submit.click(); submit.click();
      await flush();
      expect(adds).toBe(attempt);
      expect(document.body.textContent.includes('Connection failed')).toBe(attempt === 1);
    }
    expect(removals).toBe(2);
    expect(writes[1].body).toMatchObject({ history_policy: 'preserve', probes: [{ label: 'heater', channel: 1, terrarium: 'ambient' }] });
    for (const write of writes.slice(2)) expect(write.body).toMatchObject({ node_id: 'south', channel: 4, series_id: SERIES_ID, terrarium: 'primary' });
  });

  it('does not let a late stale-map reload replace a newer node and draft', async () => {
    const late = deferred();
    let reload = false;
    fleetFixture({ request(path, options) {
      if (options.method === 'PUT') return response({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' }, { ok: false, status: 409 });
      if (reload && path.endsWith('/map')) return late.promise;
    } });
    await loadSensorAssignment();
    editChannel(0, 4);
    action('review-save').click(); await flush();
    action('confirm-save').click(); await flush();
    reload = true;
    action('reload-stale-map').click();
    const next = multipleProbes();
    next.maps[0].node_id = 'south';
    fleetFixture(next);
    await loadSensorAssignment({ admit: true });
    editChannel(1, 5);
    late.resolve(await response(mapBody(), { headers: mapHeaders() }));
    await flush();
    expect(document.querySelector('.sensor-technical-details').textContent).toContain('south');
    expect(document.querySelector('.sensor-series-row select').value).toBe('5');
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  });

  it('retries stale map reload without losing a removal or silently removing another owner’s new series', async () => {
    const fixture = multipleProbes();
    let reads = 0;
    const writes = fleetFixture({ ...fixture, request(path, options) {
      if (options.method === 'PUT') return response({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION' }, { ok: false, status: 409 });
      if (!path.endsWith('/map')) return;
      if (++reads === 2) return response({}, { ok: false, status: 503 });
      if (reads === 3) {
        const saved = multipleProbes().maps[0];
        saved.node_version = 'c'.repeat(64);
        saved.probes.push({ channel: 7, label: 'new-probe', terrarium: 'primary' });
        fixture.series.push({ ...fixture.series[0], series_id: 'new-series', recorded_label: 'new-probe', name: 'New probe' });
        return response([saved], { headers: mapHeaders() });
      }
    } });
    await loadSensorAssignment();
    editChannel(0, 4);
    action('remove-row', 2).click();
    action('review-save').click(); await flush();
    action('confirm-save').click(); await flush();
    action('reload-stale-map').click(); await flush();
    expect(document.body.textContent).toContain('reload itself failed');
    action('reload-stale-map').click(); await flush();
    expect(document.querySelector('#sensor-assignment-rows').textContent).toContain('New probe');
    expect(document.querySelector('#sensor-assignment-rows').textContent).not.toContain('spot-3');
    expect(document.querySelector('.sensor-series-row select').value).toBe('4');
    action('review-save').click(); await flush();
    expect(document.body.textContent).toMatch(/spot-3.*Assignment removed/);
    expect(document.body.textContent).not.toContain('new-probe');
    expect(writes).toHaveLength(1);
  });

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
    expect(document.body.textContent).toContain('Could not verify the sensor map. Try again.');
    expect(document.body.textContent).not.toContain('Invalid map JSON');

    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map')
      ? response({ probes: [] })
      : Promise.resolve({ ok: true, json: () => Promise.reject(new Error('Invalid scan JSON')) })));
    await loadSensorAssignment();
    expect(document.body.textContent).toContain('Could not verify probe detection against the sensor map. Try again.');
    expect(document.body.textContent).not.toContain('Invalid scan JSON');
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
