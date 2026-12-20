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

describe('V10 capability and Purpose domain', () => {
  it('requests v2 only for the recognized V10 header shape and otherwise fails closed', () => {
    expect(parseSensorMapCapabilities(headers(mapHeaders('enabled')))).toMatchObject({ browserV2Permitted: true, requestedFormat: 'v2', purposeAdvertisedEnabled: true, malformed: false });
    expect(parseSensorMapCapabilities(headers({ 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }))).toMatchObject({ browserV2Permitted: false, requestedFormat: 'v1', malformed: false, generation: 'v9' });
    for (const values of [
      { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'yes', 'X-Sensor-Purpose-Edit': 'enabled' },
      { 'X-Sensor-Logical-Series': 'unavailable', 'X-Sensor-Assignment-Controls': 'enabled', 'X-Sensor-Purpose-Edit': 'enabled' },
      { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled', 'X-Sensor-Purpose-Edit': 'true' }
    ]) expect(parseSensorMapCapabilities(headers(values))).toMatchObject({ browserV2Permitted: false, malformed: true });
  });

  it('enables Purpose only when exact v2 rows and both exact headers agree', () => {
    const capabilities = parseSensorMapCapabilities(headers(mapHeaders('enabled')));
    expect(parseLogicalSeriesProjection(projection(), { format: 'v2', mapCapabilities: capabilities, responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'enabled' }) })).toMatchObject({ valid: true, purposeEditEnabled: true, capabilityState: 'enabled' });
    expect(parseLogicalSeriesProjection(projection(), { format: 'v2', mapCapabilities: capabilities, responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'disabled' }) })).toMatchObject({ valid: false, purposeEditEnabled: false, capabilityState: 'malformed' });
    expect(parseLogicalSeriesProjection(projection({ purposeVersion: '3' }), { format: 'v2', mapCapabilities: capabilities, responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'enabled' }) })).toMatchObject({ valid: false, purposeEditEnabled: false });
    expect(parseLogicalSeriesProjection({ ...projection(), extra: true }, { format: 'v2', mapCapabilities: capabilities, responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'enabled' }) })).toMatchObject({ valid: false });
  });

  it('accepts exact v1 as V9 with no Purpose capability and never infers from text', () => {
    const mapCapabilities = parseSensorMapCapabilities(headers({ 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }));
    const v1 = projection({ contract: 'sensor-logical-series-browser-v1' });
    delete v1.series[0].purpose_version;
    expect(parseLogicalSeriesProjection(v1, { format: 'v1', mapCapabilities, responseHeaders: headers({}) })).toMatchObject({ valid: true, purposeEditEnabled: false, capabilityState: 'v9' });
  });

  it('validates exact Purpose text and constructs the exact route/body', () => {
    expect(purposeTextError('')).toMatch(/enter/i);
    for (const whitespaceOnly of ['\u00A0', '\u3000', '\uFEFF']) expect(purposeTextError(whitespaceOnly)).toMatch(/enter/i);
    expect(purposeTextError(' leading')).toMatch(/leading/i);
    expect(purposeTextError('x'.repeat(65))).toMatch(/64/i);
    expect(purposeTextError('line\nbreak')).toMatch(/control|line break/i);
    expect(purposeTextError('Current canopy temperature')).toBe('');
    expect(buildPurposeUpdateRequest({ operationId: 'op-1', basePurposeVersion: 3, purpose: 'Current canopy temperature' })).toEqual({ operation_id: 'op-1', base_purpose_version: 3, purpose: 'Current canopy temperature' });
    expect(purposeUpdatePath('series/a b')).toBe('/api/sensors/logical-series/series%2Fa%20b/purpose');
  });

  it('rejects malformed projections, versions, strings, surrogates, and request inputs', () => {
    const capabilities = parseSensorMapCapabilities({ 'x-sensor-logical-series': 'available', 'x-sensor-assignment-controls': 'enabled', 'x-sensor-purpose-edit': 'disabled' });
    expect(capabilities).toMatchObject({ browserV2Permitted: true, purposeAdvertisedEnabled: false });
    for (const payload of [null, [], {}, { contract_version: 'sensor-logical-series-browser-v2', series: [null] }, {
      contract_version: 'sensor-logical-series-browser-v2', series: [{ ...projection().series[0], status: 3 }]
    }, {
      contract_version: 'sensor-logical-series-browser-v2', series: [{ ...projection().series[0], series_id: '' }]
    }, {
      contract_version: 'sensor-logical-series-browser-v2', series: [{ ...projection().series[0], name_version: -0 }]
    }]) {
      expect(parseLogicalSeriesProjection(payload, { format: 'v2', mapCapabilities: capabilities, responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'disabled' }) }).valid).toBe(false);
    }
    const v1 = projection({ contract: 'sensor-logical-series-browser-v1' });
    delete v1.series[0].purpose_version;
    expect(parseLogicalSeriesProjection(v1, { format: 'v1', mapCapabilities: capabilities, responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'enabled' }) }).valid).toBe(false);
    expect(purposeTextError(`bad${String.fromCharCode(0xd800)}`)).toMatch(/unsupported/i);
    expect(purposeTextError(String.fromCharCode(0xdc00))).toMatch(/unsupported/i);
    expect(purposeTextError('😀')).toBe('');
    for (const input of [{}, { operationId: '', basePurposeVersion: 1, purpose: 'Okay' }, { operationId: 'op', basePurposeVersion: 0, purpose: 'Okay' }, { operationId: 'op', basePurposeVersion: 1, purpose: '' }]) {
      expect(() => buildPurposeUpdateRequest(input)).toThrow(TypeError);
    }
  });
});

describe('V10 summary and Purpose view contracts', () => {
  it('renders one opaque-key Manage trigger, grouped actions, summarized channels, and closed details', () => {
    const html = sensorSummaryHtml({
      available: true, assignmentControlsEnabled: true, capabilityMessage: 'Purpose editing is available.', capabilityTone: 'info',
      nodeOptions: [], selectedNodeKey: '', unassignedChannels: [3, 5], heaters: [{ connection: 'Sensor node 1 · channel 1', scope: 'Room Reference — heater' }],
      rows: [{ key: 'sensor-row-1', name: 'Upper canopy', purpose: PURPOSE, connection: 'Sensor node 1 · channel 0', accessibleName: 'Upper canopy, Sensor node 1, channel 0', channel: 0, terrarium: 'primary', recordedLabel: 'recorded-upper', detected: true, identityActions: true, connectionActions: true, purposeEditEnabled: true, menuOpen: true, connectionEditing: false }],
      technical: { logicalHeader: 'available', controlsHeader: 'enabled', purposeMapHeader: 'enabled', contractVersion: 'sensor-logical-series-browser-v2', purposeProjectionHeader: 'enabled', nodes: [{ alias: 'Sensor node 1', nodeId: 'exact-node', nodeVersion: NODE_VERSION, series: [{ seriesId: SERIES_ID, recordedLabel: 'recorded-upper', nameVersion: 2, purposeVersion: 3 }] }] }
    }, { escapeHtml });
    expect((html.match(/data-assignment-action="manage-toggle"/g) || [])).toHaveLength(1);
    const document = new DOMParser().parseFromString(html, 'text/html');
    const manage = document.querySelector('[data-assignment-action="manage-toggle"]');
    const chevron = manage.querySelector('svg.sensor-manage-chevron');
    expect(chevron).not.toBeNull();
    expect(chevron.getAttribute('viewBox')).toBe('0 0 16 16');
    expect(chevron.getAttribute('aria-hidden')).toBe('true');
    expect(chevron.getAttribute('focusable')).toBe('false');
    expect(chevron.querySelectorAll('path')).toHaveLength(1);
    expect(chevron.querySelector('path').getAttribute('d')).toBe('M3.5 5.75 8 10.25l4.5-4.5');
    expect(manage.getAttribute('aria-expanded')).toBe('true');
    expect(manage.textContent.trim()).toBe('Manage');
    expect(manage.textContent).not.toMatch(/[v^⌄▾]/);
    expect(html).toContain('Identity'); expect(html).toContain('Connection'); expect(html).toContain('Edit purpose');
    expect(html).toContain('sensor-series-key');
    expect(html).toContain('sensor-series-value');
    expect(html).toContain('sensor-manage-actions');
    expect(html).toContain('class="btn secondary small sensor-manage-item"');
    expect(html).toContain('class="btn danger small sensor-manage-item"');
    expect(html).toContain('aria-labelledby="sensor-row-1-manage-identity"');
    expect(html).toContain('2 detected channels are not assigned');
    expect(html).not.toMatch(/data-(series|node|purpose|name|scope|version)-/);
    expect(html).toContain('<details class="sensor-technical-details">');
    expect(html).not.toContain('<details class="sensor-technical-details" open>');
    expect(html).toContain('Capability contract');
    expect(html).toContain('Sensor nodes');
    expect(html).toContain('sensor-technical-node-meta');
    expect(html).toContain('sensor-technical-series-list');
    expect(html).toContain('aria-label="Series 1 metadata"');
  });

  it('omits Edit purpose for V9/V10-off and navigates menus with wrapping keys', () => {
    expect(purposeCapabilityMessage({ projectionState: 'ready', assignmentControlsEnabled: true, purposeCapabilityState: 'v10-off' }).message).toMatch(/off/i);
    expect(purposeCapabilityMessage({ projectionState: 'ready', assignmentControlsEnabled: true, purposeCapabilityState: 'v9' }).message).toMatch(/not available/i);
    const offHtml = sensorSummaryHtml({
      available: true, assignmentControlsEnabled: true, capabilityMessage: 'Purpose editing is off.', capabilityTone: 'info', nodeOptions: [], selectedNodeKey: '', unassignedChannels: [], heaters: [],
      rows: [{ key: 'opaque-row', name: 'Upper', purpose: 'Canopy', connection: 'Sensor node 1 · channel 0', accessibleName: 'Upper, Sensor node 1, channel 0', channel: 0, terrarium: 'primary', recordedLabel: 'upper', detected: true, identityActions: true, connectionActions: true, purposeEditEnabled: false, menuOpen: true, connectionEditing: false }],
      technical: null
    }, { escapeHtml });
    expect(offHtml).not.toContain('data-assignment-action="edit-purpose"');
    expect(offHtml).toContain('data-assignment-action="rename"');
    const a = {}, b = {}, c = {}, items = [a, b, c];
    expect(menuNavigationTarget(items, a, 'ArrowUp')).toBe(c);
    expect(menuNavigationTarget(items, c, 'ArrowDown')).toBe(a);
    expect(menuNavigationTarget(items, b, 'Home')).toBe(a);
    expect(menuNavigationTarget(items, b, 'End')).toBe(c);
  });

  it('keeps grounded immutable-impact copy through edit/review/stale states', () => {
    const base = { name: 'Upper', basePurpose: PURPOSE, draft: 'Current upper canopy temperature', error: null };
    for (const state of [{ ...base, step: 'edit' }, { ...base, step: 'review' }, { ...base, step: 'stale', latestPurpose: 'Latest saved Purpose', canReview: true }]) {
      const html = purposeFlowHtml(state, { escapeHtml });
      expect(html).toContain(IMPACT_COPY);
      expect(html).toContain(REASSIGN_COPY);
      expect(html).not.toMatch(/safe|diagnos/i);
    }
  });

  it('renders assignment choices, empty/read-only states, capability messages, and menu boundaries', () => {
    const picker = assignmentPickerHtml({
      channel: 2, nextChannel: 4, nextTerrarium: 'secondary', nextName: 'Canopy', nextPurpose: 'Canopy air',
      detectedChannels: [4], terrariumsRegistry: [{ id: 'primary', name: 'Primary', role: 'enclosure' }, { id: 'secondary', name: 'Secondary', role: 'enclosure' }, { id: 'ref', role: 'reference' }], escapeHtml
    });
    expect(picker).toContain('value="secondary" selected');
    expect(picker).toContain('value="4" selected>Channel 4 · Live');
    expect(picker).toContain('value="Canopy"');
    expect(picker).toContain('Canopy air');
    expect(picker).not.toContain('value="ref"');
    expect(sensorSummaryHtml({ available: false, rows: [], nodeOptions: [], unassignedChannels: [], heaters: [], technical: null }, { escapeHtml })).toContain('Choose a sensor node');
    expect(sensorSummaryHtml({ available: true, assignmentControlsEnabled: false, rows: [], nodeOptions: [], unassignedChannels: [], heaters: [], technical: null }, { escapeHtml })).toContain('No keeper-managed');
    expect(purposeCapabilityMessage({ projectionState: 'loading' }).message).toMatch(/loading/i);
    expect(purposeCapabilityMessage({ projectionState: 'invalid' })).toMatchObject({ tone: 'warning' });
    expect(purposeCapabilityMessage({ projectionState: 'ready', assignmentControlsEnabled: false, purposeCapabilityState: 'malformed' }).message).toMatch(/controls are off/i);
    expect(purposeCapabilityMessage({ projectionState: 'ready', assignmentControlsEnabled: true, purposeCapabilityState: 'malformed' })).toMatchObject({ tone: 'warning' });
    expect(menuNavigationTarget([], null, 'ArrowDown')).toBeNull();
    expect(menuNavigationTarget([{}], {}, 'PageDown')).toBeNull();
  });
});

describe('V10 summary controllers', () => {
  const mapA = { node_id: 'node-a', node_version: 'a'.repeat(64), probes: [], unresolved_operation: null };
  const probe = { channel: 0, terrarium: 'primary', label: 'recorded-upper', series_id: SERIES_ID, name: 'Upper canopy', purpose: PURPOSE, name_version: 2, purpose_version: 3 };
  const mapB = { node_id: 'node-b', node_version: NODE_VERSION, probes: [probe, { channel: 1, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null };
  const viewModel = {
    available: true, nodeId: 'node-b', nodeVersion: NODE_VERSION, selectedNodeId: 'node-b', validMaps: [mapB, mapA],
    editableProbes: [probe], heaterProbes: [mapB.probes[1]], probeRows: [{ ...probe, detected: true }, { ...mapB.probes[1], detected: null }], detectedChannels: [0, 3]
  };
  const parsed = parseLogicalSeriesProjection(projection(), {
    format: 'v2', mapCapabilities: parseSensorMapCapabilities(headers(mapHeaders())), responseHeaders: headers({ 'X-Sensor-Purpose-Edit': 'enabled' })
  });
  const state = { logicalMode: 1, projectionState: 'ready', projection: parsed, capabilities: parseSensorMapCapabilities(headers(mapHeaders())), capabilityState: 'enabled', locked: false, draft: false };

  it('keeps authority outside the DOM across node aliases, menus, drafts, connection edits, and removal', () => {
    const controller = createSensorSummaryController({ registry: () => [{ id: 'primary', name: 'Primary', role: 'enclosure' }], escapeHtml });
    controller.reset(7);
    document.body.innerHTML = `<div id="sensor-assignment-body">${controller.render(viewModel, state)}</div>`;
    const row = document.querySelector('[data-sensor-row-key]');
    const key = row.dataset.sensorRowKey;
    expect(key).toMatch(/^sensor-row-7-/);
    expect(controller.authority(key)).toMatchObject({ seriesId: SERIES_ID, nodeId: 'node-b' });
    expect(controller.keyForSeries(SERIES_ID)).toBe(key);
    const nodeSelect = document.querySelector('[data-canary-role="node-select"]');
    expect(controller.nodeId(nodeSelect.value)).toBe('node-b');
    expect(document.body.textContent).toContain('Sensor node 2');
    expect(document.body.textContent).toContain('Exact node ID');
    expect(controller.setMenu(key)).toBe(key);
    expect(controller.openMenuKey()).toBe(key);
    expect(controller.setMenu(key)).toBeNull();
    controller.editConnection(key);
    document.getElementById('sensor-assignment-body').innerHTML = controller.render(viewModel, state);
    const channel = document.querySelector('[data-assignment-field="channel"]');
    channel.value = '4';
    expect(controller.draftRows(document.body)[0]).toMatchObject({ channel: 4, seriesId: SERIES_ID, purposeVersion: 3 });
    controller.applyDraft(viewModel, [{ ...probe, seriesId: SERIES_ID, recordedLabel: probe.label, originalChannel: 0, channel: 4 }]);
    expect(controller.render(viewModel, { ...state, draft: true })).toContain('New channel');
    const removal = controller.remove(controller.keyForSeries(SERIES_ID), [{ ...probe, seriesId: SERIES_ID }]);
    expect(removal).toMatchObject({ index: 0 });
    expect(removal.draftRows.some(item => item.removed)).toBe(true);
    expect(controller.remove('missing', removal.draftRows)).toMatchObject({ index: -1 });
    expect(controller.closeMenu()).toBeNull();
  });

  it('restores row-specific focus and closes/navigates menus on keyboard, outside click, and focus changes', () => {
    document.body.innerHTML = `<div id="sensor-assignment-body"><article data-sensor-row-key="row-a"><button data-assignment-action="manage-toggle">Manage A</button><div role="menu"><button role="menuitem">One</button><button role="menuitem">Two</button></div></article><article data-sensor-row-key="row-b"><button data-assignment-action="manage-toggle">Manage B</button></article><button data-assignment-action="assign-probe">Assign</button></div><button id="outside">Outside</button>`;
    const body = document.getElementById('sensor-assignment-body');
    let view = 'editor';
    const focus = createSensorFocusController({ body: () => body, view: () => view });
    const manageA = body.querySelector('[data-sensor-row-key="row-a"] [data-assignment-action="manage-toggle"]');
    manageA.focus();
    const captured = focus.capture();
    manageA.remove();
    focus.setIntent({ kind: 'manage', rowKey: 'row-b' });
    focus.restore(captured);
    expect(document.activeElement.textContent).toBe('Manage B');
    focus.setIntent({ kind: 'row-after-removal', index: 9 });
    focus.restore();
    expect(document.activeElement.textContent).toBe('Manage B');
    view = 'logical-action';
    body.innerHTML = '<input data-assignment-role="logical-name"><button class="btn primary">Continue</button>';
    focus.restore();
    expect(document.activeElement.dataset.assignmentRole).toBe('logical-name');

    body.innerHTML = '<article data-sensor-row-key="row-a"><button data-assignment-action="manage-toggle" aria-expanded="true">Manage</button><div role="menu"><button role="menuitem">One</button><button role="menuitem">Two</button></div></article>';
    let open = 'row-a';
    const render = vi.fn();
    bindSensorSummaryEvents(body, { menuKey: () => open, closeMenu: () => { const old = open; open = null; return old; }, render });
    const items = body.querySelectorAll('[role="menuitem"]');
    items[0].focus();
    items[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(items[1]);
    items[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(render).toHaveBeenCalledWith({ kind: 'manage', rowKey: 'row-a' });
    open = 'row-a';
    document.getElementById('outside').click();
    expect(open).toBeNull();
    open = 'row-a';
    document.getElementById('outside').focus();
    expect(open).toBeNull();
  });

  it('keeps legacy calibration holds visible without disabling detection for other probes', async () => {
    document.body.innerHTML = '<div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"><button id="btn-save-sensor-map"></button></div>';
    const host = { escapeHtml, toast: vi.fn(), confirm: vi.fn(), markClean: vi.fn() };
    const legacy = createLegacySensorAssignment(host);
    const channels = [0, 1, 2].map(channel => ({ channel, terrarium: 'primary', label: channel ? 'Shared' : 'Cool',
      requires_confirmation: channel !== 0, detected: true }));
    legacy.render({ channels }); legacy.refreshDetection(channels);
    expect(document.querySelector('[role="alert"]').textContent).toMatch(/verify.*calibration/i);
    const rows = [...document.querySelectorAll('.sensor-probe-row')];
    expect(rows[0].textContent).toContain('Live');
    for (const row of rows.slice(1)) {
      expect(row.textContent).toContain('Monitoring paused');
      expect(row.textContent).not.toContain('Live');
    }
    vi.stubGlobal('fetch', vi.fn()); await legacy.save(); await legacy.remove(1);
    expect(fetch).not.toHaveBeenCalled(); expect(host.confirm).not.toHaveBeenCalled();
    expect(document.getElementById('btn-save-sensor-map').disabled).toBe(true);
    legacy.render({ channels: [channels[0]] });
    expect(document.getElementById('btn-save-sensor-map').disabled).toBe(false);
  });

  it('covers legacy empty/render/save/remove and failure behavior through the extracted controller', async () => {
    document.body.innerHTML = '<div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"></div><button id="btn-save-sensor-map"></button>';
    const toast = vi.fn();
    const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const host = { escapeHtml, toast, confirm, markClean: vi.fn(), reload: vi.fn() };
    const legacy = createLegacySensorAssignment(host);
    legacy.render({ channels: [] });
    expect(document.body.textContent).toMatch(/no probes detected/i);
    legacy.render({ channels: [{ channel: 0, detected: true, terrarium: 'primary', label: 'Warm' }] });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    await legacy.save();
    expect(toast).toHaveBeenCalledWith(expect.stringMatching(/could not check/i), 'error');
    const row = document.querySelector('.sensor-probe-row');
    row.classList.add('remove-target');
    await legacy.remove(0);
    expect(document.querySelector('.remove-target')).not.toBeNull();
  });
});

describe('V10 Purpose controller error and recovery states', () => {
  function hostFor({ update, projectionResponse, operationId = () => 'operation-1', validatePurpose = () => true } = {}) {
    let locked = false;
    const lock = vi.fn(() => { locked = true; });
    const unlock = vi.fn(() => { locked = false; });
    const host = {
      escapeHtml, setView: vi.fn(), locked: () => locked, lock, unlock,
      purposeEnabled: () => true, v2Permitted: () => true, capabilities: () => parseSensorMapCapabilities(headers(mapHeaders())),
      api: () => ({ updatePurpose: update || vi.fn(), fetchLogicalSeries: () => projectionResponse || response(projection(), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }) }),
      operationId, toast: vi.fn(), validatePurpose, applyProjection: vi.fn(), renderSummary: vi.fn(), renderFull: vi.fn()
    };
    return host;
  }

  beforeEach(() => { document.body.innerHTML = '<div id="sensor-assignment-body"></div>'; });

  it('guards invalid opens, empty-state actions, validation, unchanged values, Back, Cancel, and reset', async () => {
    const host = hostFor({ validatePurpose: (_field, value) => value !== '' });
    const controller = createPurposeController(host);
    controller.open(null);
    controller.review();
    controller.back();
    controller.cancel();
    await controller.confirm();
    await expect(controller.refetch()).resolves.toBe(false);
    expect(controller.state()).toBeNull();
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = '';
    controller.review();
    expect(controller.state().step).toBe('edit');
    document.querySelector('[data-assignment-role="purpose-value"]').value = PURPOSE;
    controller.review();
    expect(document.body.textContent).toMatch(/unchanged/i);
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Next purpose';
    controller.review();
    controller.back();
    expect(controller.draftValue()).toBe('Next purpose');
    controller.cancel();
    expect(host.renderSummary).toHaveBeenCalledWith({ kind: 'manage', rowKey: 'row' });
    controller.reset();
    expect(controller.state()).toBeNull();
  });

  it('normalizes Purpose leading/trailing whitespace before validation, review, and submission', async () => {
    let capturedBody;
    const host = hostFor({
      update: vi.fn((_id, req) => {
        capturedBody = req;
        return response({ result: 'updated' });
      }),
      validatePurpose: (field, value) => {
        const error = purposeTextError(value);
        if (field && error) field.setAttribute('aria-invalid', 'true');
        return error === '';
      }
    });
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });

    // Whitespace-only fails validation and blocks review
    const input = document.querySelector('[data-assignment-role="purpose-value"]');
    input.value = '   \t\n  ';
    controller.review();
    expect(controller.state().step).toBe('edit');
    expect(input.value).toBe('');
    expect(input.getAttribute('aria-invalid')).toBe('true');

    // Input with leading/trailing whitespace normalizes on review
    input.value = '  Track upper canopy temperature with extra spaces  ';
    controller.review();
    expect(controller.state().step).toBe('review');
    expect(controller.state().draft).toBe('Track upper canopy temperature with extra spaces');
    const ddValues = Array.from(document.querySelectorAll('.sensor-logical-review dd')).map(el => el.textContent);
    expect(ddValues[1]).toBe('Track upper canopy temperature with extra spaces');

    // Confirm sends exact normalized value
    await controller.confirm();
    expect(capturedBody).toMatchObject({
      base_purpose_version: 3,
      purpose: 'Track upper canopy temperature with extra spaces'
    });
  });

  it('shows request errors, operation-ID errors, refetch errors, and recovers on retry', async () => {
    const update = vi.fn().mockResolvedValue(response({ error: 'Rejected request' }, { ok: false, status: 500 }));
    const badHost = hostFor({ update, operationId: () => { throw new Error('No secure ID'); } });
    const first = createPurposeController(badHost);
    first.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Next'; first.review(); await first.confirm();
    expect(document.body.textContent).toContain('No secure ID');

    const requestHost = hostFor({ update });
    const second = createPurposeController(requestHost);
    second.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Next'; second.review(); await second.confirm();
    expect(document.body.textContent).toContain('Rejected request');

    let valid = false;
    const recoveryHost = hostFor({
      update: vi.fn().mockResolvedValue(response({ result: 'updated' })),
      projectionResponse: { ok: true, headers: headers({ 'X-Sensor-Purpose-Edit': 'enabled' }), json: () => Promise.resolve(valid ? projection({ purpose: 'Next', purposeVersion: 4 }) : {}) }
    });
    const third = createPurposeController(recoveryHost);
    third.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Next'; third.review(); await third.confirm();
    expect(document.body.textContent).toMatch(/could not reload/i);
    valid = true;
    await third.refetch();
    expect(recoveryHost.renderFull).toHaveBeenCalled();
  });

  it('fails a refetch closed when browser-v2 permission is withdrawn', async () => {
    const host = hostFor();
    host.v2Permitted = () => false;
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    await expect(controller.refetch()).resolves.toBe(false);
    expect(controller.state()).toMatchObject({ step: 'refetch-error' });
    expect(host.applyProjection).not.toHaveBeenCalled();
    expect(host.locked()).toBe(true);
  });

  it('ignores a successful post-mutation refetch that resolves after reset', async () => {
    const pending = deferred();
    const host = hostFor({
      update: vi.fn().mockResolvedValue(response({ result: 'updated' })),
      projectionResponse: pending.promise
    });
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Next';
    controller.review();
    const confirmation = controller.confirm();
    await vi.waitFor(() => expect(host.api().updatePurpose).toHaveBeenCalledTimes(1));
    await flush(1);
    controller.reset();
    host.applyProjection.mockClear(); host.unlock.mockClear(); host.renderFull.mockClear(); host.renderSummary.mockClear();
    pending.resolve(await response(projection({ purpose: 'Next', purposeVersion: 4 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }));
    await confirmation;
    expect(controller.state()).toBeNull();
    expect(host.applyProjection).not.toHaveBeenCalled();
    expect(host.unlock).not.toHaveBeenCalled();
    expect(host.renderFull).not.toHaveBeenCalled();
    expect(host.renderSummary).not.toHaveBeenCalled();
  });

  it('ignores a stale-conflict refetch that resolves after reset', async () => {
    const pending = deferred();
    const host = hostFor({
      update: vi.fn().mockResolvedValue(response({ code: 'STALE' }, { ok: false, status: 409 })),
      projectionResponse: pending.promise
    });
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Draft';
    controller.review();
    const confirmation = controller.confirm();
    await flush(1);
    controller.reset();
    host.applyProjection.mockClear(); host.unlock.mockClear(); host.renderFull.mockClear(); host.renderSummary.mockClear();
    pending.resolve(await response(projection({ purpose: 'Latest', purposeVersion: 4 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }));
    await confirmation;
    expect(controller.state()).toBeNull();
    expect(host.applyProjection).not.toHaveBeenCalled();
    expect(host.unlock).not.toHaveBeenCalled();
    expect(host.renderFull).not.toHaveBeenCalled();
    expect(host.renderSummary).not.toHaveBeenCalled();
  });

  it('ignores a Purpose request rejection that settles after reset', async () => {
    const pending = deferred();
    const host = hostFor({ update: vi.fn(() => pending.promise) });
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    document.querySelector('[data-assignment-role="purpose-value"]').value = 'Next';
    controller.review();
    const confirmation = controller.confirm();
    await flush(1);
    controller.reset();
    host.unlock.mockClear(); host.renderFull.mockClear(); host.renderSummary.mockClear();
    pending.resolve(Promise.reject(new Error('late rejection')));
    await confirmation;
    expect(controller.state()).toBeNull();
    expect(host.unlock).not.toHaveBeenCalled();
    expect(host.renderFull).not.toHaveBeenCalled();
    expect(host.renderSummary).not.toHaveBeenCalled();
  });

  it('ignores a manual retry that resolves after reset', async () => {
    const pending = deferred();
    let reads = 0;
    const host = hostFor();
    host.api = () => ({
      updatePurpose: vi.fn(),
      fetchLogicalSeries: () => ++reads === 1
        ? response({}, { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } })
        : pending.promise
    });
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    await controller.refetch();
    expect(controller.state().step).toBe('refetch-error');
    const retry = controller.refetch();
    await flush(1);
    controller.reset();
    host.applyProjection.mockClear(); host.unlock.mockClear(); host.renderFull.mockClear(); host.renderSummary.mockClear();
    pending.resolve(await response(projection({ purpose: 'Latest', purposeVersion: 4 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }));
    await retry;
    expect(controller.state()).toBeNull();
    expect(host.applyProjection).not.toHaveBeenCalled();
    expect(host.unlock).not.toHaveBeenCalled();
    expect(host.renderFull).not.toHaveBeenCalled();
    expect(host.renderSummary).not.toHaveBeenCalled();
  });

  it('allows only the current concurrent retry to apply and render', async () => {
    const older = deferred(), newer = deferred();
    let reads = 0;
    const host = hostFor();
    host.api = () => ({
      updatePurpose: vi.fn(),
      fetchLogicalSeries: () => (++reads === 1 ? older.promise : newer.promise)
    });
    const controller = createPurposeController(host);
    controller.open({ key: 'row', seriesId: SERIES_ID, name: 'Upper', purpose: PURPOSE, purposeVersion: 3 });
    const first = controller.refetch();
    const second = controller.refetch();
    newer.resolve(await response(projection({ purpose: 'Newest', purposeVersion: 5 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }));
    await second;
    expect(host.applyProjection).toHaveBeenCalledTimes(1);
    expect(host.renderFull).toHaveBeenCalledTimes(1);
    older.resolve(await response(projection({ purpose: 'Older', purposeVersion: 4 }), { headers: { 'X-Sensor-Purpose-Edit': 'enabled' } }));
    await first;
    expect(host.applyProjection).toHaveBeenCalledTimes(1);
    expect(host.renderFull).toHaveBeenCalledTimes(1);
  });
});
