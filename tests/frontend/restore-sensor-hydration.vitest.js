import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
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
  beforeEach(() => {
    document.body.innerHTML = '<div id="sensor-assignment-section"><div id="sensor-assignment-body"></div><div id="sensor-assignment-actions"><button id="btn-rescan-sensors">Refresh detection</button></div></div>';
    appState.demoModeActive = false;
    appState.terrariumsRegistry = [{ id: 'primary', name: 'Primary Enclosure', role: 'enclosure' }];
    const showToast = vi.fn();
    const context = { deps: { escapeHtml, showToast, showConfirmDialog: vi.fn().mockResolvedValue(true), getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary' }, actions: {} };
    init(context); initSettingsState(context); setupSensorAssignment();
  });

  afterEach(() => { sessionStorage.clear(); vi.unstubAllGlobals(); });

  it.each([true, false])('keeps slow logical reads mandatory only for verification: %s', async verifyRestore => {
    const gate = Promise.withResolvers(), started = Promise.withResolvers();
    fleetFixture({ request(path) {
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
