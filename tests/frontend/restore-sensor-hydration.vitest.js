import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { moveReceipt } from '../../public/app/features/settings/sensors/state.js';
import { readFleetMaps, readProjection } from '../../public/app/features/settings/sensors/editor-binding.js';
import { buildAssignmentSaveRequest } from '../../public/app/domain/sensor-assignment.js';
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

function fleetFixture({ request } = {}) {
  const writes = [];
  vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
    const path = String(url);
    if (path === '/api/terrariums') return response({ terrariums: appState.terrariumsRegistry });
    if (options.method && options.method !== 'GET') writes.push(path);
    const reply = request?.(path);
    if (reply) return reply;
    if (path.includes('logical-series')) return response(projection(), { headers: mapHeaders() });
    if (path.endsWith('/map')) return response(mapBody(), { headers: mapHeaders() });
    return response({ channels: [{ channel: 4, detected: true }, { channel: 5, detected: false }] });
  }));
  return writes;
}

describe('Restore verification with the mounted sensor assignment editor', () => {
  let enclosure;
  it.each([true, false])('rejects incomplete or contradictory fleet maps before fallback (configured: %s)', async configured => {
    enclosure.has_sensors = configured;
    const full = mapHeaders(), unavailable = { 'X-Sensor-Logical-Series': 'unavailable' };
    const [node] = mapBody();
    for (const [body, advertised, redirected = false] of [
      [{}, {}], [{ probes: [] }, full], [mapBody(), {}], [[{}], full], [[node, node], unavailable],
      [[{ ...node, node_id: ' ' }], unavailable], [[{ ...node, node_version: '' }], unavailable],
      [[{ ...node, probes: {} }], full], [[{ ...node, probes: [[]] }], unavailable],
      [mapBody(), { ...unavailable, 'X-Sensor-Purpose-Edit': 'unknown' }],
      [mapBody(), { ...unavailable, 'X-Sensor-Assignment-Controls': 'unknown' }],
      [mapBody(), { ...unavailable, 'X-Sensor-Purpose-Edit': 'enabled' }],
      [mapBody(), { 'X-Sensor-Logical-Series': 'available' }], [mapBody(), full, true], [{ probes: [] }, {}, true]
    ]) {
      const reply = await response(body, { headers: advertised });
      fleetFixture({ request: () => Promise.resolve({ ...reply, redirected }) });
      expect(await loadSensorAssignment({ verifyRestore: true })).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it.each([[{}, false, false], [{ channels: {} }, false, false], [{ channels: [] }, true, false], [{ channels: [] }, false, true]])(
    'requires a verified legacy scan before publishing %j redirected %s', async (scan, redirected, valid) => {
      fleetFixture({ request: async path => path.endsWith('/map') ? response({ probes: [] }) : { ...await response(scan), redirected } });
      expect(await loadSensorAssignment({ verifyRestore: true })).toBe(valid);
      expect(fetch).toHaveBeenCalledWith('/api/sensors/scan');
    });
  beforeEach(() => {
    document.body.innerHTML = '<div id="sensor-assignment-section"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"><button id="btn-rescan-sensors">Refresh detection</button><button id="btn-save-sensor-map">Save</button></div></div>';
    appState.demoModeActive = false;
    appState.activeTerrarium = 'primary';
    enclosure = { id: 'primary', name: 'Primary Enclosure', role: 'enclosure', has_sensors: true };
    appState.terrariumsRegistry = [enclosure];
    const showToast = vi.fn();
    const context = { deps: { escapeHtml, showToast, showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => enclosure, getTerrariumName: () => 'Primary' }, actions: {} };
    init(context); initSettingsState(context); setupSensorAssignment();
  });

  afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); });

  it.each([['legacy', true], ['legacy', false], ['fleet', true], ['fleet', false]])(
    'rejects invalid %s probes before requesting detection or series (verified: %s)', async (kind, verifyRestore) => {
    const [node] = mapBody();
    const [assigned] = node.probes;
    for (const probes of [
      [null], [{}], [{ channel: -1 }], [{ channel: 8 }], [{ channel: 1.5 }], [{ channel: '1' }],
      [{ channel: 0 }, assigned], [assigned, { ...assigned, channel: 7 }],
      [{ channel: 1, terrarium: 'primary' }], [{ channel: 1, label: 'zone' }],
      [{ ...assigned, terrarium: ' ' }], [{ ...assigned, label: ' ' }], [{ ...assigned, label: 5 }],
      [{ ...assigned, terrarium: {} }], [{ ...assigned, label: null, requires_confirmation: true }]
    ]) {
      const body = kind === 'legacy' ? { probes } : [{ ...node, probes }];
      fleetFixture({ request: () => response(body, { headers: kind === 'legacy' ? {} : mapHeaders() }) });
      expect(await loadSensorAssignment({ verifyRestore }), JSON.stringify(probes)).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it('checks scope identity across nodes and retains the pending move on an invalid projection refresh', async () => {
    const { maps, saved } = pendingRemoval();
    maps[1].probes = [{ ...maps[0].probes[0], channel: 7 }];
    const reply = () => response(maps, { headers: mapHeaders() });
    await expect(readFleetMaps(await reply())).rejects.toThrow('Could not verify');
    await expect(readProjection(await reply())).rejects.toThrow('Could not verify');
    const writes = fleetFixture({ request: reply });
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(false);
    expect(moveReceipt().read()).toEqual(saved);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    maps[1].probes = [{ ...maps[0].probes[0], terrarium: 'another-zone' }, { channel: 7 }];
    expect(await readFleetMaps(await reply())).toEqual(maps);
  });

  function legacyFixture(probes, channels) {
    return fleetFixture({ request: path => response(path.endsWith('/map') ? { probes } : { channels }) });
  }

  it.each([true, false])('refuses to publish incomplete legacy rows on reload (verified: %s)', async verifyRestore => {
    const [{ probes }] = mapBody();
    const [first, second] = probes;
    for (const channels of [[], [first], [first, { ...second, channel: 2 }], [first, { ...second, label: 'other' }],
      [first, { ...second, terrarium: 'other' }], [...probes, first], [...probes, null],
      ...[-1, 8, 1.5, '3'].map(channel => [...probes, { channel }])]) {
      const writes = legacyFixture(probes, channels);
      expect(await loadSensorAssignment({ verifyRestore, admit: true })).toBe(false);
      expect(document.querySelector('.sensor-probe-row')).toBeNull();
      expect(document.getElementById('sensor-assignment-actions').hidden).toBe(true);
      expect(writes).toEqual([]);
    }
    legacyFixture([...probes, { channel: 2 }, { channel: 4, label: null, terrarium: null }], [second, first]);
    expect(await loadSensorAssignment({ verifyRestore })).toBe(true);
    expect(document.querySelectorAll('.sensor-probe-row')).toHaveLength(2);
  });

  it.each(['rescan', 'save'])('rejects a truncated legacy scan after %s without publishing editable rows', async action => {
    const probes = [{ channel: 2, terrarium: 'primary', label: 'Canopy' }];
    let scans = 0;
    const writes = fleetFixture({ request(path) {
      if (path.endsWith('/scan')) return response({ channels: ++scans === 1 ? probes : [] });
      return response({ probes });
    } });
    expect(await loadSensorAssignment()).toBe(true);
    expect(document.querySelector('.sensor-probe-label').value).toBe('Canopy');
    document.getElementById(action === 'save' ? 'btn-save-sensor-map' : 'btn-rescan-sensors').click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('Could not verify probe detection'));
    expect(document.getElementById('sensor-assignment-actions').hidden).toBe(true);
    expect(document.querySelector('.sensor-probe-row')).toBeNull();
    expect(writes).toEqual(action === 'save' ? ['/api/sensors/history/exists', '/api/sensors/map'] : []);
  });

  it('restores both sides of a legacy calibration hold when a scan omits one and changes the other', async () => {
    const probes = [1, 2].map(channel => ({ channel, terrarium: 'primary', label: 'Shared', requires_confirmation: true }));
    legacyFixture(probes, [{ channel: 1, label: 'changed', detected: true }]);
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(true);
    expect(document.querySelector('[data-calibration-hold]')).not.toBeNull();
    expect(document.getElementById('btn-save-sensor-map').disabled).toBe(true);
    const labels = [...document.querySelectorAll('.sensor-probe-label')];
    expect(labels.map(input => input.value)).toEqual(['Shared', 'Shared']);
    expect(labels.every(input => input.disabled)).toBe(true);
  });

  it.each(['map', 'scan'])('keeps unreadable %s bodies out of the editor and error text', async endpoint => {
    for (const ok of [true, false]) for (const unreadable of [true, false]) {
      fleetFixture({ request: async path => {
        if (!path.endsWith(endpoint)) return response({ probes: [] });
        return { ...await response(null, { ok }), json: async () => { if (unreadable) throw new Error('raw body'); return null; } };
      } });
      expect(await loadSensorAssignment({ verifyRestore: true })).toBeFalsy();
      const text = document.getElementById('sensor-assignment-body').textContent;
      expect(text).toContain('Could not');
      expect(text).not.toMatch(/raw body|properties of null/);
    }
  });

  it.each([
    ['manual V7', false, true], ['configured V7', true, false], ['unknown', undefined, false],
    ['fleet failure', false, false], ['unclassified failure', false, false], ['neutral fallback', false, false]
  ])('accepts only an authoritative unconfigured editor on map failure: %s', async (kind, enabled, ready) => {
    enclosure.has_sensors = enabled;
    if (kind === 'neutral fallback') appState.terrariumsRegistry = [];
    const paths = [];
    const writes = fleetFixture({ request(path) {
      paths.push(path);
      const code = kind === 'unclassified failure' ? 'UNAVAILABLE' : 'PI_OFFLINE';
      return response({ code }, { ok: false, status: 503, headers: kind === 'fleet failure' ? mapHeaders() : {} });
    } });
    expect(await loadSensorAssignment({ verifyRestore: true }) === true).toBe(ready);
    expect(paths).toEqual(['/api/sensors/map']);
    expect(writes).toEqual([]);
    expect(document.getElementById('sensor-assignment-actions').hidden).toBe(true);
    expect(document.getElementById('sensor-assignment-body').textContent === '').toBe(ready);
  });

  it.each([true, false])('requires an advertised fleet even when the active enclosure has no sensors: valid %s', async valid => {
    enclosure.has_sensors = false;
    const logical = vi.fn();
    const writes = fleetFixture({ request(path) {
      if (!path.includes('logical-series')) return;
      logical();
      return response(projection(), { ok: valid, headers: mapHeaders() });
    } });
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(valid);
    expect(logical).toHaveBeenCalledOnce();
    expect(writes).toEqual([]);
  });

  function pendingRemoval() {
    const [source] = mapBody();
    const operationId = '456789ab-1234-4123-8123-123456789abc';
    const request = buildAssignmentSaveRequest({
      operationId, nodeId: source.node_id, baseVersion: source.node_version, probes: source.probes.slice(1)
    });
    moveReceipt().save({ sourceNodeId: source.node_id, scope: { ...source.probes[0], seriesId: SERIES_ID } }, request);
    source.unresolved_operation = {
      operation_id: operationId, intent: 'save', phase: 'requested', blocked_code: null, desired_probes: request.probes
    };
    return { maps: [source, { node_id: 'south', node_version: 'b'.repeat(64), probes: [], unresolved_operation: null }],
      saved: moveReceipt().read() };
  }

  for (const version of [9, 10]) {
    it.each(['delayed', 'failed', 'malformed', 'superseded'])(
      `verifies V${version} details while retaining a pending removal: %s`, async outcome => {
        const { maps, saved } = pendingRemoval();
        const headers = mapHeaders(version === 9 ? 'unavailable' : 'enabled');
        const body = version === 9 ? { contract_version: 'sensor-logical-series-browser-v1', series: [] } : projection();
        const gate = Promise.withResolvers(), started = Promise.withResolvers();
        const paths = [];
        const writes = fleetFixture({ request(path) {
          if (path.endsWith('/map')) return response(maps, { headers });
          paths.push(path);
          started.resolve('read');
          return gate.promise;
        } });
        const verify = () => loadSensorAssignment({ admit: true, verifyRestore: true });
        const settled = vi.fn();
        const work = verify().then(value => { settled(value); return value; });
        const first = await Promise.race([started.promise, work.then(() => 'settled')]);
        let current;
        if (outcome === 'superseded') {
          const currentWrites = fleetFixture({ request(path) {
            return response(path.endsWith('/map') ? maps : body, { headers });
          } });
          current = await verify();
          writes.push(...currentWrites);
        }
        const early = settled.mock.calls.length;
        gate.resolve(response(outcome === 'malformed' ? {} : body, { ok: outcome !== 'failed', headers }));
        const ready = await work;
        expect(moveReceipt().read()).toEqual(saved);
        expect(document.querySelector('[data-assignment-action="crossnode-check-now"]')).not.toBeNull();
        expect(writes).toEqual([]);
        expect(current).toBe(outcome === 'superseded' ? true : undefined);
        expect({ first, early, ready, paths }).toEqual({
          first: 'read', early: 0, ready: outcome === 'delayed',
          paths: [`/api/sensors/logical-series${version === 10 ? '?format=v2' : ''}`]
        });
      });
  }

  it('retains the move on V8 without requesting unavailable series', async () => {
    const { maps, saved } = pendingRemoval();
    const paths = [];
    const writes = fleetFixture({ request(path) {
      paths.push(path);
      return response(maps, { headers: { ...mapHeaders('unavailable'), 'X-Sensor-Logical-Series': 'unavailable' } });
    } });
    expect(await loadSensorAssignment({ admit: true, verifyRestore: true })).toBe(true);
    expect(paths).toEqual(['/api/sensors/map']);
    expect(moveReceipt().read()).toEqual(saved);
    expect(document.querySelector('[data-assignment-action="crossnode-check-now"]')).not.toBeNull();
    expect(writes).toEqual([]);
  });

  it.each([[true, 'enabled'], [false, 'enabled'], [true, 'disabled'], [false, 'disabled']])(
    'keeps slow logical reads mandatory only for verification: %s, controls %s', async (verifyRestore, controls) => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    fleetFixture({ request(path) {
      if (path.endsWith('/map')) return response(mapBody(), { headers: { ...mapHeaders(), 'X-Sensor-Assignment-Controls': controls } });
      if (!path.includes('logical-series')) return;
      started.resolve();
      return gate.promise;
    } });
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const load = loadSensorAssignment({ verifyRestore }).then(settled);
      await started.promise;
      await vi.advanceTimersByTimeAsync(400);
      expect(settled).toHaveBeenCalledTimes(Number(!verifyRestore));
      gate.resolve(response(projection(), { headers: mapHeaders() }));
      await load;
      expect(settled).toHaveBeenCalledWith(true);
    } finally {
      gate.resolve(response({}, { ok: false }));
      vi.useRealTimers();
    }
  });

  it.each(['invalid', 'failed', 'rejected'])('rejects %s logical reads until a successful verified retry', async failure => {
    const writes = fleetFixture({ request(path) {
      if (!path.includes('logical-series')) return;
      if (failure === 'rejected') return Promise.reject(new Error('offline'));
      return response({}, { ok: failure === 'invalid', headers: mapHeaders() });
    } });
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(false);
    expect(document.body.textContent).toMatch(/could not be confirmed|mutation controls stay unavailable/i);
    fleetFixture();
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(true);
    expect(document.body.textContent).toContain('Upper canopy');
    expect(writes).toEqual([]);
  });

  it.each([true, false])('checks the advertised v1 response during restore: valid %s', async valid => {
    const headers = mapHeaders('unavailable');
    fleetFixture({ request(path) {
      if (path.endsWith('/map')) return response(mapBody(), { headers });
      if (path.includes('logical-series')) return response({
        contract_version: 'sensor-logical-series-browser-v1', series: valid ? [] : [{}]
      }, { headers });
    } });
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(valid);
  });

  it('rejects a superseded projection without replacing the current assignment', async () => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    fleetFixture({ request(path) {
      if (!path.includes('logical-series')) return;
      started.resolve();
      return gate.promise;
    } });
    const obsolete = loadSensorAssignment({ verifyRestore: true });
    await started.promise;
    fleetFixture();
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(true);
    gate.resolve(response({}, { ok: false }));
    expect(await obsolete).toBe(false);
    expect(document.body.textContent).toContain('Upper canopy');
  });

  it.each([
    ['disabled', true], ['disabled', false], ['enabled', true], ['enabled', false]
  ])('uses only the V8 map with controls %s, verifying: %s', async (controls, verifyRestore) => {
    const logical = vi.fn();
    const writes = fleetFixture({ request(path) {
      if (path.endsWith('/map')) return response(mapBody(), { headers: {
        'X-Sensor-Logical-Series': 'unavailable',
        'X-Sensor-Assignment-Controls': controls,
        'X-Sensor-Purpose-Edit': 'unavailable'
      } });
      if (path.includes('logical-series')) {
        logical();
        return response({ code: 'SENSOR_LOGICAL_SERIES_V9_REQUIRED' }, { ok: false, status: 409 });
      }
    } });
    const ready = await loadSensorAssignment({ verifyRestore });
    expect({ ready, reads: logical.mock.calls.length, writes }).toEqual({ ready: true, reads: 0, writes: [] });
    const action = document.querySelector('[data-assignment-action="review-save"]');
    expect(Boolean(action && !action.hidden)).toBe(controls === 'enabled');
  });

  it.each([
    ['unavailable', 'success'], ['unavailable', 'failed'], ['unavailable', 'invalid'],
    ['disabled', 'success'], ['disabled', 'failed'], ['disabled', 'invalid']
  ])('requires the advertised read-only projection with Purpose %s: %s', async (purpose, outcome) => {
    const headers = { ...mapHeaders(purpose), 'X-Sensor-Assignment-Controls': 'disabled' };
    const paths = [];
    const writes = fleetFixture({ request(path) {
      if (path.endsWith('/map')) return response(mapBody(), { headers });
      if (!path.includes('logical-series')) return;
      paths.push(path);
      const body = purpose === 'unavailable' ? { contract_version: 'sensor-logical-series-browser-v1', series: [] } : projection();
      return response(body, { ok: outcome !== 'failed', headers: {
        'X-Sensor-Purpose-Edit': outcome === 'invalid' ? 'enabled' : purpose
      } });
    } });
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(outcome === 'success');
    expect(paths).toEqual([`/api/sensors/logical-series${purpose === 'disabled' ? '?format=v2' : ''}`]);
    expect(writes).toEqual([]);
  });

  it('does not require logical series on a V8 map without that capability', async () => {
    const logical = vi.fn();
    fleetFixture({ request(path) {
      if (path.includes('logical-series')) logical();
      if (path.endsWith('/map')) return response(mapBody(), { headers: { 'X-Sensor-Logical-Series': 'unavailable' } });
    } });
    expect(await loadSensorAssignment({ verifyRestore: true })).toBe(true);
    expect(logical).not.toHaveBeenCalled();
  });
});
