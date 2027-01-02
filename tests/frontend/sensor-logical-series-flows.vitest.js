import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState } from '../../public/app/features/settings/state.js';
import { LOGICAL_NEW_SERIES_HELP_ID } from '../../public/app/domain/sensor-logical-series.js';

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
// `aria-describedby` is a space-separated token list: a field carries both the persistent
// new-series help and, once invalid, the inline `.field-error`. Resolve the error token by class
// rather than assuming the attribute holds a single id.
const describedByTokens = field => (field.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
const fieldErrorFor = field => describedByTokens(field)
  .map(id => document.getElementById(id))
  .find(node => node?.classList.contains('field-error')) || null;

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

  afterEach(() => vi.unstubAllGlobals());

  it('sends detected first assignment only through POST /api/sensors/assign', async () => {
    let assignBody;
    let genericPut = false;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/sensors/map' && options.method === 'PUT') { genericPut = true; return response({}); }
      if (path === '/api/sensors/assign') { assignBody = JSON.parse(options.body); return response({ result: 'transition' }); }
      if (path === '/api/sensors/map') return response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      if (path === '/api/sensors/scan') return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();
    await openAssign(3);
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'secondary';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Canopy pocket';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Upper canopy';
    document.querySelector('[data-assignment-action="assign-review"]').click();
    document.querySelector('[data-assignment-action="assign-confirm"]').click();
    await flush();

    expect(genericPut).toBe(false);
    expect(assignBody).toMatchObject({ node_id: 'node-1', base_version: HASH, destination: { channel: 3, terrarium: 'secondary', name: 'Canopy pocket', purpose: 'Upper canopy' } });
  });

  it('submits the reviewed terrarium and channel during reassignment', async () => {
    let reassignBody;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/sensors/reassign') { reassignBody = JSON.parse(options.body); return response({ result: 'transition' }); }
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="reassign"]').click();
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'secondary';
    document.querySelector('[data-assignment-role="logical-channel"]').value = '4';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Lower grove';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Lower grove air';
    document.querySelector('[data-assignment-action="reassign-review"]').click();
    document.querySelector('[data-assignment-action="reassign-confirm"]').click();
    await flush();

    expect(reassignBody.destination).toEqual({ channel: 4, terrarium: 'secondary', name: 'Lower grove', purpose: 'Lower grove air' });
    expect(reassignBody.source).toEqual({ terrarium: 'primary', label: 'recorded-warm' });
  });

  it.each([
    ['embedded', ['Primary', 'Secondary']],
    ['advertised', ['Sensor node 1, channel 0', 'Sensor node 2, channel 2']]
  ])('uses current names in unique accessible names with %s rename metadata', async (source, identities) => {
    const twoSeries = { ...logical, series: [
      logical.series[0],
      { ...logical.series[0], series_id: 'series-b', terrarium_id: 'secondary', recorded_label: 'recorded-cool', name: 'Upper ledge', name_version: 1 }
    ] };
    const advertised = source === 'advertised';
    const headers = advertised ? {
      'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled', 'X-Sensor-Purpose-Edit': 'unavailable'
    } : {};
    const maps = twoSeries.series.map((series, index) => ({
      node_id: `node-${index + 1}`, node_version: index ? 'b'.repeat(64) : HASH,
      probes: [{ channel: index * 2, terrarium: series.terrarium_id, label: series.recorded_label,
        ...(!advertised && { series_id: series.series_id, name: series.name, name_version: series.name_version }) }],
      unresolved_operation: null
    }));
    const reads = vi.fn(() => response(twoSeries));
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(maps, true, 200, headers);
      if (path === '/api/sensors/logical-series') return reads();
      return response({ channels: [] });
    }));

    await loadSensorAssignment();
    const labels = [];
    for (const index of [0, 1]) {
      const node = document.getElementById('sensor-canary-node');
      node.value = Array.from(node.options).filter(option => !option.disabled)[index].value;
      node.dispatchEvent(new Event('change', { bubbles: true }));
      await flush();
      const rename = document.querySelector('[data-assignment-action="rename"]');
      expect(rename.hidden).toBe(!advertised);
      labels.push(rename.getAttribute('aria-label'));
    }
    expect(reads).toHaveBeenCalledTimes(Number(advertised));
    expect(labels).toHaveLength(2);
    expect(labels.every(label => label.includes('Upper ledge'))).toBe(true);
    expect(labels.every(label => !label.includes('recorded-'))).toBe(true);
    expect(labels[0]).toContain(identities[0]);
    expect(labels[1]).toContain(identities[1]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('carries series_id to the destination Move endpoint', async () => {
    let sourceRemoved = false;
    let moveBody;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path === '/api/terrariums') return response({ terrariums: appState.terrariumsRegistry });
      if (path === '/api/sensors/map' && options.method === 'PUT') { sourceRemoved = true; return response({ result: 'transition' }); }
      if (path.includes('/map?operation_id=')) return response({ operation_id: path.split('=')[1], node_id: 'node-1', phase: 'committed' });
      if (path === '/api/sensors/move/destination') { moveBody = JSON.parse(options.body); return response({ result: 'transition', operation_id: moveBody.operation_id }); }
      if (path === '/api/sensors/map') return response([
        { node_id: 'node-1', node_version: HASH, probes: sourceRemoved ? [] : [{ channel: 0, terrarium: 'primary', label: 'recorded-warm' }], unresolved_operation: null },
        { node_id: 'node-2', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null }
      ], true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      return response({ channels: [] });
    }));

    await loadSensorAssignment();
    const node = document.getElementById('sensor-canary-node');
    node.value = node.options[1].value;
    node.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    document.querySelector('[data-assignment-action="move-cross-node"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="crossnode-add-destination"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="crossnode-add-destination"]').click();
    await flush();
    document.querySelector('[data-assignment-action="crossnode-confirm-destination"]').click();
    await flush();

    expect(moveBody).toMatchObject({ node_id: 'node-2', series_id: 'series-a', terrarium: 'primary', channel: 0 });
    expect(Object.keys(moveBody)).not.toContain('confirm_remove_all');
  });

  it('marks every invalid logical field, links visible errors, clears corrected fields, and focuses the first', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] });
    }));

    await loadSensorAssignment();
    await flush();
    await openAssign(3);
    document.querySelector('[data-assignment-action="assign-review"]').click();

    const fields = ['logical-terrarium', 'logical-name', 'logical-purpose'].map(role => document.querySelector(`[data-assignment-role="${role}"]`));
    expect(fields.every(field => field.getAttribute('aria-invalid') === 'true')).toBe(true);
    expect(fields.every(field => {
      const error = fieldErrorFor(field);
      return error?.classList.contains('field-error') && error.textContent.trim();
    })).toBe(true);
    // The persistent consequence is added to, not swapped in for, the validation error: both tokens
    // resolve, so the help never silently disappears on a validation failure.
    expect(fields.every(field => describedByTokens(field).includes(LOGICAL_NEW_SERIES_HELP_ID))).toBe(true);
    expect(document.activeElement).toBe(fields[0]);

    fields[0].value = 'primary';
    fields[0].dispatchEvent(new Event('change', { bubbles: true }));
    expect(fields[0].getAttribute('aria-invalid')).toBeNull();
    expect(fields[1].getAttribute('aria-invalid')).toBe('true');
    // Clearing the error leaves the persistent help link exactly as rendered.
    expect(fields[0].getAttribute('aria-describedby')).toBe(LOGICAL_NEW_SERIES_HELP_ID);
  });

  it('describes all four assign controls with the persistent new-series help and not the form grid', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] });
    }));

    await loadSensorAssignment();
    await flush();
    await openAssign(3);

    const controls = ['logical-terrarium', 'logical-channel', 'logical-name', 'logical-purpose']
      .map(role => document.querySelector(`[data-assignment-role="${role}"]`));
    expect(controls).toHaveLength(4);
    expect(controls.map(control => control.getAttribute('aria-describedby')))
      .toEqual(Array(4).fill(LOGICAL_NEW_SERIES_HELP_ID));

    const grid = document.querySelector('.sensor-logical-form-grid');
    expect(grid.getAttribute('role')).toBe('group');
    expect(grid.hasAttribute('aria-describedby')).toBe(false);
    expect(document.querySelectorAll(`[aria-describedby~="${LOGICAL_NEW_SERIES_HELP_ID}"]`)).toHaveLength(4);
    expect(document.getElementById(LOGICAL_NEW_SERIES_HELP_ID).textContent).toMatch(/default calibration/i);
  });

  it('keeps control characters and over-64-code-point logical text invalid until semantically fixed', async () => {
    vi.stubGlobal('fetch', vi.fn(url => String(url) === '/api/sensors/map' ? response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' })
      : String(url) === '/api/sensors/logical-series' ? response({ contract_version: 'sensor-logical-series-browser-v1', series: [] })
        : response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] })));
    await loadSensorAssignment(); await flush();
    await openAssign(3);
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'primary';
    const name = document.querySelector('[data-assignment-role="logical-name"]');
    const purpose = document.querySelector('[data-assignment-role="logical-purpose"]');
    name.value = `bad\u0007name`;
    purpose.value = '😀'.repeat(65);
    document.querySelector('[data-assignment-action="assign-review"]').click();
    expect(name.getAttribute('aria-invalid')).toBe('true');
    expect(purpose.getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(name);
    name.value = 'Canopy'; name.dispatchEvent(new Event('input', { bubbles: true }));
    expect(name.getAttribute('aria-invalid')).toBeNull();
    purpose.value = 'Still\u0000bad'; purpose.dispatchEvent(new Event('input', { bubbles: true }));
    expect(purpose.getAttribute('aria-invalid')).toBe('true');
  });

  it('returns from logical review with every entered value preserved', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }] });
    }));

    await loadSensorAssignment();
    await flush();
    await openAssign(3);
    document.querySelector('[data-assignment-role="logical-terrarium"]').value = 'secondary';
    document.querySelector('[data-assignment-role="logical-channel"]').value = '4';
    document.querySelector('[data-assignment-role="logical-name"]').value = 'Canopy pocket';
    document.querySelector('[data-assignment-role="logical-purpose"]').value = 'Upper canopy';
    document.querySelector('[data-assignment-action="assign-review"]').click();
    document.querySelector('[data-assignment-action="logical-back"]').click();

    expect(document.querySelector('[data-assignment-role="logical-terrarium"]').value).toBe('secondary');
    expect(document.querySelector('[data-assignment-role="logical-channel"]').value).toBe('4');
    expect(document.querySelector('[data-assignment-role="logical-name"]').value).toBe('Canopy pocket');
    expect(document.querySelector('[data-assignment-role="logical-purpose"]').value).toBe('Upper canopy');
  });

  it('renders V9 projection validation read-only when assignment controls are explicitly off', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, {
        'X-Sensor-Logical-Series': 'available',
        'X-Sensor-Assignment-Controls': 'disabled'
      });
      if (path === '/api/sensors/logical-series') return response(logical);
      return response({ channels: [] });
    }));

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toContain('Assignment controls are off');
    expect(body.textContent).toContain('Upper ledge');
    expect(body.querySelector('[data-assignment-action="rename"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="reassign"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="review-save"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="assign-probe"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="rescan"]')?.textContent).toMatch(/refresh/i);
  });

  it.each([
    {},
    { 'X-Sensor-Assignment-Controls': 'other' },
    { 'X-Sensor-Logical-Series': 'other', 'X-Sensor-Assignment-Controls': 'enabled' },
    { 'X-Sensor-Logical-Series': 'available' }
  ])('fails missing or malformed capability metadata closed (%j)', async headers => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, headers);
      if (path === '/api/sensors/logical-series') return response(logical);
      return response({ channels: [] });
    }));
    await loadSensorAssignment();
    expect(document.body.textContent).toContain('Assignment controls are off');
    const rename = document.querySelector('[data-assignment-action="rename"]');
    expect(!rename || rename.hidden).toBe(true);
  });

  it.each([
    ['requested', true],
    ['published', false],
    ['blocked', false]
  ])('keeps only a contextually cancellable pending action while controls are off (%s)', async (phase, cancellable) => {
    const operation = {
      operation_id: '11234567-89ab-4cde-8123-456789abcdef',
      intent: 'save', phase, blocked_code: phase === 'blocked' ? 'SENSOR_BLOCKED' : null,
      desired_probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }]
    };
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response([{ ...map([{ channel: 0, terrarium: 'primary', label: 'Warm Side' }])[0], unresolved_operation: operation }], true, 200, {
        'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'disabled'
      });
      if (path === '/api/sensors/logical-series') return response(logical);
      return response({ channels: [] });
    }));
    await loadSensorAssignment();
    const visibleCancel = Array.from(document.querySelectorAll('[data-assignment-action="cancel"]')).filter(button => !button.hidden);
    expect(visibleCancel.length > 0).toBe(cancellable);
    expect(document.querySelector('[data-assignment-action="rename"]')).toBeNull();
  });

  it('keeps controls off after a delayed populated scan', async () => {
    let resolveScan;
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'disabled' });
      if (path === '/api/sensors/logical-series') return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      if (path === '/api/sensors/scan') return new Promise(resolve => { resolveScan = resolve; });
      return response({});
    }));
    await loadSensorAssignment();
    resolveScan(await response({ channels: [{ node_id: 'node-1', channel: 4, detected: true }] }));
    await flush();
    expect(document.querySelector('[data-assignment-action="assign-suggestion"]')).toBeNull();
    expect(document.querySelector('[data-assignment-action="assign-probe"]')).toBeNull();
  });

  it('summarizes detected channels once and offers them inside the single card-level Assign flow', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map([]), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response({ contract_version: 'sensor-logical-series-browser-v1', series: [] });
      return response({ channels: [{ channel: 3, detected: true, node_id: 'node-1' }, { channel: 4, detected: true, node_id: 'node-1' }] });
    }));
    await loadSensorAssignment();
    await flush();
    expect(document.querySelectorAll('[data-assignment-action="assign-probe"]')).toHaveLength(1);
    expect(document.body.textContent).toContain('2 detected channels are not assigned');
    await openAssign(3);
    expect(Array.from(document.querySelectorAll('[data-assignment-role="logical-channel"] option'), option => option.textContent)).toEqual(expect.arrayContaining(['Channel 3 · Live', 'Channel 4 · Live']));
  });

  it('preserves V9 logical row seriesId, display name, purpose, nameVersion, and actions when backing out of Rename', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();

    let row = document.querySelector('.sensor-assignment-editor-row');
    expectOpaqueLogicalRow(row);
    expect(row.querySelector('[data-assignment-action="rename"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="reassign"]')).not.toBeNull();

    document.querySelector('[data-assignment-action="rename"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull();

    document.querySelector('[data-assignment-action="logical-back"]').click();
    await flush();

    row = document.querySelector('.sensor-assignment-editor-row');
    expect(row).not.toBeNull();
    expectOpaqueLogicalRow(row);
    expect(row.querySelector('[data-assignment-action="rename"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="reassign"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="change-connection"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="move-cross-node"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('Logical identity unavailable');
  });

  it('preserves V9 logical row seriesId, display name, purpose, nameVersion, and actions when backing out of Reassign', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();

    document.querySelector('[data-assignment-action="reassign"]').click();
    await flush();
    expect(document.querySelector('[data-assignment-role="logical-name"]')).not.toBeNull();

    document.querySelector('[data-assignment-action="logical-back"]').click();
    await flush();

    const row = document.querySelector('.sensor-assignment-editor-row');
    expect(row).not.toBeNull();
    expectOpaqueLogicalRow(row);
    expect(row.querySelector('[data-assignment-action="rename"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="reassign"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="change-connection"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="move-cross-node"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('Logical identity unavailable');
  });

  it('preserves V9 logical row seriesId, display name, purpose, nameVersion, and actions when backing out of connection review', async () => {
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(map(), true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();

    document.querySelector('[data-assignment-action="change-connection"]').click();
    const channelSelect = document.querySelector('.sensor-assignment-editor-row [data-assignment-field="channel"]');
    channelSelect.value = '4';
    channelSelect.dispatchEvent(new Event('change', { bubbles: true }));

    document.querySelector('[data-assignment-action="review-save"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="review-back"]')).not.toBeNull());
    expect(document.body.textContent).toContain('Channel 0 to 4 — same series continues');

    document.querySelector('[data-assignment-action="review-back"]').click();
    await flush();

    const row = document.querySelector('.sensor-assignment-editor-row');
    expect(row).not.toBeNull();
    expectOpaqueLogicalRow(row);
    expect(row.querySelector('[data-assignment-action="rename"]')).not.toBeNull();
    expect(row.querySelector('[data-assignment-action="reassign"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain('Logical identity unavailable');
  });

  it('supports mixed logical and identity-less rows without inventing series IDs during review and rerender cycles', async () => {
    const mixedMap = [
      {
        node_id: 'node-1',
        node_version: HASH,
        probes: [
          { channel: 0, terrarium: 'primary', label: 'recorded-warm' },
          { channel: 2, terrarium: 'secondary', label: 'unregistered-probe' }
        ],
        unresolved_operation: null
      }
    ];
    vi.stubGlobal('fetch', vi.fn(url => {
      const path = String(url);
      if (path === '/api/sensors/map') return response(mixedMap, true, 200, { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' });
      if (path === '/api/sensors/logical-series') return response(logical);
      if (path === '/api/sensors/scan') return response({ channels: [] });
      return response({});
    }));

    await loadSensorAssignment();
    await flush();

    let rows = document.querySelectorAll('.sensor-assignment-editor-row');
    expect(rows).toHaveLength(2);
    expectOpaqueLogicalRow(rows[0]);
    expect(rows[1].dataset.seriesId).toBeUndefined();
    expect(rows[1].dataset.nameVersion).toBeUndefined();
    expect(rows[1].querySelector('[data-assignment-action="rename"]')).toBeNull();
    expect(rows[1].querySelector('[data-assignment-action="reassign"]')).toBeNull();

    document.querySelector('[data-assignment-action="review-save"]').click();
    await flush();
    document.querySelector('[data-assignment-action="review-back"]').click();
    await flush();

    rows = document.querySelectorAll('.sensor-assignment-editor-row');
    expect(rows).toHaveLength(2);
    expectOpaqueLogicalRow(rows[0]);
    expect(rows[0].querySelector('[data-assignment-action="rename"]')).not.toBeNull();

    expect(rows[1].dataset.seriesId).toBeUndefined();
    expect(rows[1].dataset.nameVersion).toBeUndefined();
    expect(rows[1].querySelector('[data-assignment-action="rename"]')).toBeNull();
    expect(rows[1].querySelector('[data-assignment-action="change-connection"]')).not.toBeNull();
  });

});
