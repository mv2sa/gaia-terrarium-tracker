// BW-07 PR5b: minimal V8 Owner canary UI (Settings → Sensor Assignment).
//
// GET /api/sensors/map is authority-first: it is the sole source of node identity, node_version
// (the CAS base), and the complete active probe map. GET /api/sensors/scan is fetched
// independently and may only annotate channel detection — it must never be able to change what
// gets shown or requested, even if it is malicious/stale or the hub is offline. A legacy/V7
// deployment answers the same GET /api/sensors/map with a plain `{ probes }` object (never an
// array); that shape must fall through to the existing, unchanged scan-driven workflow.
//
// Node choices come only from this GET authority: with a single valid node it auto-selects (no
// picker needed); with multiple valid, idle nodes the Owner must explicitly pick one; an
// unresolved operation anywhere always wins and is shown deterministically, never bypassable via
// re-selection (the server also enforces this globally — see
// lib/services/sensor-assignment-browser.js validateCanary — but the UI must not hide it either).
//
// See docs/features/blue-whale-bw07-authority.md ("PR5b application assignment authority") and
// tests/frontend/sensor-assignment.vitest.js for the pure-function coverage of the canary domain
// helpers this orchestration layer calls.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState } from '../../public/app/features/settings/state.js';

const HASH64 = 'a'.repeat(64);
const HASH64_B = 'b'.repeat(64);

const escapeHtml = str => String(str ?? '').replace(/[&<>'"]/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
}[ch]));

function activeProbes() {
  return [
    { channel: 0, terrarium: 'primary', label: 'Warm Side' },
    { channel: 1, terrarium: 'ambient', label: 'heater' }
  ];
}

function nodeMap(overrides = {}) {
  return {
    node_id: 'node-1',
    node_version: HASH64,
    probes: activeProbes(),
    unresolved_operation: null,
    ...overrides
  };
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

function jsonResponse(body, { ok = true, status = ok ? 200 : 400 } = {}) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(body) });
}

function v8MapResponse(body) {
  return Promise.resolve({ ok: true, status: 200, headers: { get: name => name === 'X-Sensor-Logical-Series' ? 'unavailable' : null }, json: () => Promise.resolve(body) });
}

function v9MapResponse(body) {
  const headers = new Headers({
    'X-Sensor-Logical-Series': 'available',
    'X-Sensor-Assignment-Controls': 'enabled',
    'X-Sensor-Purpose-Edit': 'unavailable'
  });
  return Promise.resolve({ ok: true, status: 200, headers, json: () => Promise.resolve(body) });
}

// Phase E's editable rows keep a probe's label/terrarium in real <input>/<select> VALUES, never as
// a text node — `Element.textContent` does not include form-control values, so any check for a
// specific label/terrarium must read the field's `.value` instead of `body.textContent`.
function editableLabelValues(body) {
  return Array.from(body.querySelectorAll('[data-assignment-field="label"]')).map(el => el.value);
}

describe('Settings sensor assignment: V8 Owner canary (BW-07 PR5b)', () => {
  let showToast;
  let showConfirmDialog;

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="sensor-assignment-section">
        <div id="sensor-assignment-body"></div>
        <div id="sensor-assignment-actions">
          <button id="btn-save-sensor-map">Save Sensor Assignment</button>
          <button id="btn-rescan-sensors">Rescan</button>
        </div>
      </div>
    `;
    appState.demoModeActive = false;
    appState.terrariumsRegistry = [{ id: 'primary', name: 'Primary Enclosure', role: 'enclosure' }];
    showToast = vi.fn();
    // Auto-confirm by default; individual tests override this to decline (or assert on the exact
    // confirmation copy) as needed.
    showConfirmDialog = vi.fn().mockResolvedValue(true);
    init({
      deps: {
        showToast,
        showConfirmDialog,
        escapeHtml,
        getActiveTerrarium: () => ({ has_sensors: true }),
        getTerrariumName: () => 'Primary Enclosure'
      },
      actions: {}
    });
    // Production shares one ctx across every Settings sub-module (see
    // public/app/features/settings/index.js's aggregate init) — state.js's own
    // `confirmDiscardSettingsChanges` (used by the Phase E node-switch/rescan/cross-node-move
    // dirty gates) calls `showConfirmDialog` from ITS OWN wiring, not sensors.js's, so it must be
    // wired with the same full deps here too, not just `escapeHtml`.
    initSettingsState({ deps: { showToast, showConfirmDialog, escapeHtml }, actions: {} });
    setupSensorAssignment();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is authority-first: fetches GET /api/sensors/map before the independent GET /api/sensors/scan', async () => {
    const calls = [];
    const fetchMock = vi.fn(url => {
      calls.push(String(url));
      if (String(url).includes('/api/sensors/map')) return v9MapResponse([nodeMap()]);
      if (String(url).includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    expect(calls[0]).toBe('/api/sensors/map');
    expect(calls).toContain('/api/sensors/logical-series');
    expect(calls).toContain('/api/sensors/scan');
  });

  it('uses the generic V8 editor without requesting or rendering logical-series actions', async () => {
    const fetchMock = vi.fn(url => String(url).includes('/api/sensors/map')
      ? v8MapResponse([nodeMap()])
      : jsonResponse({ channels: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    expect(fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/logical-series'))).toBe(false);
    expect(body.querySelector('[data-assignment-field="terrarium"]')).toBeTruthy();
    expect(body.querySelector('[data-assignment-field="label"]')).toBeTruthy();
    expect(body.querySelector('[data-assignment-action="review-save"]')).toBeTruthy();
    expect(body.querySelector('[data-assignment-action="review-save"]').textContent).toBe('Review assignment changes');
    expect(body.querySelector('[data-assignment-action="rename"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="reassign"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="move-cross-node"]')).toBeNull();
    expect(body.textContent).not.toMatch(/logical sensor series/i);
  });

  it('reviews and saves V8 additions and identity changes only through the generic map PUT', async () => {
    const requests = [];
    const fetchMock = vi.fn((url, options = {}) => {
      const path = String(url);
      requests.push([path, options]);
      if (path.includes('/history/exists')) return jsonResponse({ probes: JSON.parse(options.body).probes.map(p => ({ ...p, has_history: false })) });
      if (path.includes('/api/sensors/map') && options.method === 'PUT') return jsonResponse({ result: 'transition' });
      if (path.includes('/api/sensors/map')) return v8MapResponse([nodeMap()]);
      return jsonResponse({ channels: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    const existing = body.querySelector('.sensor-assignment-editor-row');
    existing.querySelector('[data-assignment-field="terrarium"]').value = 'ambient';
    existing.querySelector('[data-assignment-field="label"]').value = 'Room';
    body.querySelector('[data-assignment-action="assign-probe"]').click();
    const added = body.querySelectorAll('.sensor-assignment-editor-row')[1];
    added.querySelector('[data-assignment-field="terrarium"]').value = 'primary';
    added.querySelector('[data-assignment-field="terrarium"]').dispatchEvent(new Event('change', { bubbles: true }));
    added.querySelector('[data-assignment-field="label"]').value = 'Cool Side';
    body.querySelector('[data-assignment-action="review-save"]').click();
    await vi.waitFor(() => {
      expect(body.textContent).toContain('Added');
      expect(body.textContent).toContain('Cool Side');
      expect(body.textContent).toContain('Channel 2');
      expect(body.textContent).toContain('Identity changes');
      expect(body.textContent).toContain('Warm Side →');
      expect(body.textContent).toContain('Room');
      expect(body.querySelector('[role="region"]')?.getAttribute('aria-label')).toBe('Review assignment changes');
    });
    body.querySelector('[data-assignment-action="confirm-save"]').click();
    let put;
    await vi.waitFor(() => {
      put = requests.find(([path, options]) => path === '/api/sensors/map' && options.method === 'PUT');
      expect(put).toBeDefined();
    });
    expect(JSON.parse(put[1].body).probes).toEqual(expect.arrayContaining([
      { channel: 0, terrarium: 'ambient', label: 'Room' },
      { channel: 2, terrarium: 'primary', label: 'Cool Side' }
    ]));
    expect(requests.some(([path]) => /logical-series|\/assign$|\/reassign$|move\/destination/.test(path))).toBe(false);
  });

  it('uses neutral V8 channel copy alongside the old and new identity', async () => {
    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map') ? v8MapResponse([nodeMap()]) : jsonResponse({ channels: [] })));
    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    const row = body.querySelector('.sensor-assignment-editor-row');
    row.querySelector('[data-assignment-field="channel"]').value = '2';
    row.querySelector('[data-assignment-field="label"]').value = 'Cool Side';
    body.querySelector('[data-assignment-action="review-save"]').click();
    await vi.waitFor(() => {
      expect(body.textContent).toContain('Channel changed from 0 to 2');
      expect(body.textContent).not.toContain('same series continues');
      expect(body.textContent).toContain('Warm Side →');
      expect(body.textContent).toContain('Cool Side');
    });
  });

  it('invalidates a V8 confirmation when Back is used during deferred history preflight', async () => {
    let resolveHistory;
    const history = new Promise(resolve => { resolveHistory = resolve; });
    const fetchMock = vi.fn((url, options = {}) => String(url).includes('/history/exists') ? history
      : String(url).includes('/api/sensors/map') && options.method === 'PUT' ? jsonResponse({})
        : String(url).includes('/api/sensors/map') ? v8MapResponse([nodeMap()]) : jsonResponse({ channels: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await loadSensorAssignment();
    document.querySelector('[data-assignment-field="label"]').value = 'Changed';
    document.querySelector('[data-assignment-action="review-save"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="confirm-save"]')).not.toBeNull());
    const confirm = document.querySelector('[data-assignment-action="confirm-save"]');
    confirm.click();
    document.querySelector('[data-assignment-action="review-back"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    resolveHistory({ ok: true, json: () => Promise.resolve({ probes: [] }) });
    await flush();
    expect(fetchMock.mock.calls.filter(([url, options]) => String(url) === '/api/sensors/map' && options?.method === 'PUT')).toHaveLength(0);
  });

  it('coalesces double confirmation to one history preflight and one PUT', async () => {
    let resolveHistory;
    const history = new Promise(resolve => { resolveHistory = resolve; });
    const fetchMock = vi.fn((url, options = {}) => String(url).includes('/history/exists') ? history
      : String(url).includes('/api/sensors/map') && options.method === 'PUT' ? jsonResponse({})
        : String(url).includes('/api/sensors/map') ? v8MapResponse([nodeMap()]) : jsonResponse({ channels: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await loadSensorAssignment();
    document.querySelector('[data-assignment-field="label"]').value = 'Changed';
    document.querySelector('[data-assignment-action="review-save"]').click();
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="confirm-save"]')).not.toBeNull());
    const confirm = document.querySelector('[data-assignment-action="confirm-save"]');
    confirm.dispatchEvent(new window.Event('click', { bubbles: true }));
    confirm.dispatchEvent(new window.Event('click', { bubbles: true }));
    resolveHistory({ ok: true, json: () => Promise.resolve({ probes: [] }) });
    await flush();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/history/exists'))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url, options]) => String(url) === '/api/sensors/map' && options?.method === 'PUT')).toHaveLength(1);
  });

  it('does not render a stale review after a deferred importer resolves following a newer load', async () => {
    let resolveImport;
    const importer = vi.fn(() => new Promise(resolve => { resolveImport = resolve; }));
    init({ deps: { showToast, showConfirmDialog, escapeHtml, getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary', sensorAssignmentReviewImporter: importer }, actions: {} });
    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map') ? v8MapResponse([nodeMap()]) : jsonResponse({ channels: [] })));
    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="review-save"]').click();
    await flush(1);
    const reload = loadSensorAssignment();
    resolveImport(await import('../../public/app/domain/sensor-assignment-review.js'));
    await reload;
    await flush();
    expect(document.querySelector('[data-assignment-action="review-save"]')).toBeTruthy();
    expect(document.querySelector('[role="region"]')).toBeNull();
  });

  it('shows retryable importer failure and recovers on retry', async () => {
    const module = await import('../../public/app/domain/sensor-assignment-review.js');
    const importer = vi.fn().mockRejectedValueOnce(new Error('chunk')).mockResolvedValue(module);
    init({ deps: { showToast, showConfirmDialog, escapeHtml, getActiveTerrarium: () => ({ has_sensors: true }), getTerrariumName: () => 'Primary', sensorAssignmentReviewImporter: importer }, actions: {} });
    vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map') ? v8MapResponse([nodeMap()]) : jsonResponse({ channels: [] })));
    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="review-save"]').click();
    await flush();
    expect(document.body.textContent).toContain('Assignment review could not be loaded. Try again.');
    document.querySelector('[data-assignment-action="retry-review"]').click();
    await flush();
    expect(document.querySelector('[role="region"]').getAttribute('aria-label')).toBe('Review assignment changes');
  });

  // ora-6: GET /api/sensors/map is install-wide, not scoped to the active terrarium — gating it
  // behind the active terrarium's `has_sensors` flag would hide an install-wide unresolved
  // operation whenever the Owner happens to be looking at a terrarium without sensors enabled.
  it('renders the install-wide V8 canary — including an unresolved operation — even when the active terrarium has sensors disabled', async () => {
    init({
      deps: {
        showToast,
        showConfirmDialog,
        escapeHtml,
        getActiveTerrarium: () => ({ has_sensors: false }),
        getTerrariumName: () => 'No-Sensors Enclosure'
      },
      actions: {}
    });
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({
        unresolved_operation: { operation_id: 'op-visible', intent: 'start_fresh', phase: 'requested', blocked_code: null, desired_probes: activeProbes() }
      })]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toContain('op-visible');
    expect(body.textContent).not.toMatch(/sensors are not enabled/i);
    expect(document.querySelector('[data-canary-action="cancel"]')).toBeTruthy();
  });

  // The per-terrarium capability gate must still apply — unchanged — to the legacy scan-driven
  // flow specifically (never to the install-wide V8 canary above).
  it('still gates the legacy scan-driven flow behind the active terrarium\u2019s has_sensors flag, without ever fetching scan', async () => {
    init({
      deps: {
        showToast,
        showConfirmDialog,
        escapeHtml,
        getActiveTerrarium: () => ({ has_sensors: false }),
        getTerrariumName: () => 'No-Sensors Enclosure'
      },
      actions: {}
    });
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse({ probes: [] }); // legacy shape
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const scanCalled = fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/scan'));
    expect(scanCalled).toBe(false);
    expect(document.getElementById('sensor-assignment-section').textContent).toMatch(/sensors are not enabled for no-sensors enclosure/i);
    expect(document.getElementById('sensor-assignment-section').classList.contains('capability-disabled')).toBe(true);
  });

  // Phase E generalized the single-scope canary into a batched row editor: the frozen active map
  // now renders as one editable row per non-heater probe (label/terrarium live in real
  // input/select values, not text nodes) plus a read-only heater row, rather than a single global
  // scope <select>. See the domain module's "V8 assignment-parity editor" section comment.
  it('renders the frozen node id/version and complete active map as one editable row per non-heater probe, with the heater read-only and one primary CTA', async () => {
    const fetchMock = vi.fn(url => {
      if (String(url).includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (String(url).includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toContain('node-1');
    expect(body.textContent).toContain('heater'); // shown in the read-only System-managed row...
    // ...but never as an editable row: the heater probe has no label/terrarium input at all.
    expect(body.querySelector('.sensor-assignment-heater-row')).toBeTruthy();
    expect(body.querySelectorAll('.sensor-assignment-editor-row')).toHaveLength(1);
    const editableRow = body.querySelector('.sensor-assignment-editor-row');
    expect(editableRow.querySelector('[data-assignment-field="label"]').value).toBe('Warm Side');
    expect(editableRow.querySelector('[data-assignment-field="terrarium"]').value).toBe('primary');
    expect(body.querySelectorAll('.btn.primary')).toHaveLength(1);
    expect(body.querySelector('.btn.primary').textContent).toMatch(/review connection changes/i);
    expect(document.getElementById('sensor-assignment-actions').hidden).toBe(true);
    // A single node has nothing to pick between.
    expect(document.getElementById('sensor-canary-node')).toBeFalsy();
  });

  it('keeps routine Start fresh unreachable while scan remains annotation-only', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return v9MapResponse([nodeMap()]);
      if (path.includes('/api/sensors/logical-series')) return jsonResponse({
        contract_version: 'sensor-logical-series-browser-v1',
        series: [{ series_id: 'series-a', terrarium_id: 'primary', recorded_label: 'Warm Side', name: 'Warm Side', purpose: 'Warm Side', name_version: 1, status: 'active' }]
      });
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [{ channel: 0, detected: true, terrarium: 'attacker', label: 'Attacker label' }] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.querySelector('.sensor-series-name .sensor-series-value').textContent).toBe('Warm Side');
    expect(body.querySelector('.sensor-technical-series').textContent).toContain('Warm Side');
    expect(editableLabelValues(body)).toEqual([]);
    expect(body.textContent).not.toContain('Attacker label');
    expect(body.querySelector('[data-canary-action="start-fresh"]')).toBeNull();
    expect(body.querySelector('[data-assignment-action="rename"]')).toBeTruthy();
    expect(body.querySelector('[data-assignment-action="reassign"]')).toBeTruthy();
  });

  it('keeps the frozen map usable when scan is offline without exposing recovery controls', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) return Promise.reject(new Error('network down'));
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const body = document.getElementById('sensor-assignment-body');
    expect(editableLabelValues(body)).toContain('Warm Side');
    expect(body.querySelector('[data-canary-action="start-fresh"]')).toBeNull();
    expect(body.textContent).not.toMatch(/not detected/i);
  });

  it('renders authority data without waiting for a hanging scan', async () => {
    let scanRequested = false;
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) { scanRequested = true; return new Promise(() => {}); }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    expect(scanRequested).toBe(true);
    expect(editableLabelValues(document.getElementById('sensor-assignment-body'))).toContain('Warm Side');
    expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeNull();
  });

  it('renders and cancels a historical requested start_fresh operation without exposing a routine trigger', async () => {
    let cancelBody = null;
    let cancelled = false;
    const fetchMock = vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/api/sensors/map/cancel')) {
        cancelBody = JSON.parse(options.body);
        cancelled = true;
        return jsonResponse({ operation_id: cancelBody.operation_id, phase: 'cancelled' });
      }
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap(cancelled ? {} : {
        unresolved_operation: { operation_id: 'op-pending', intent: 'start_fresh', phase: 'requested', blocked_code: null, desired_probes: activeProbes() }
      })]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toContain('Historical start-fresh recovery');
    expect(body.textContent).toContain('Requested complete map');
    expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeNull();
    document.querySelector('[data-canary-action="cancel"]').click();
    await flush();
    expect(cancelBody).toEqual({ operation_id: 'op-pending' });
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/active map is unchanged/i), 'success');
    expect(document.querySelector('[data-canary-action="cancel"]')).toBeNull();
  });

  it('keeps a historical requested start_fresh operation visible when cancellation fails', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.includes('/api/sensors/map/cancel')) return jsonResponse({ error: 'boom' }, { ok: false, status: 500 });
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({
        unresolved_operation: { operation_id: 'op-pending', intent: 'start_fresh', phase: 'requested', blocked_code: null, desired_probes: activeProbes() }
      })]);
      return jsonResponse({ channels: [] });
    }));
    await loadSensorAssignment();
    document.querySelector('[data-canary-action="cancel"]').click();
    await flush();
    expect(showToast).toHaveBeenCalledWith(expect.any(String), 'error');
    expect(showToast).not.toHaveBeenCalledWith(expect.stringMatching(/unchanged/i), 'success');
    expect(document.querySelector('[data-canary-action="cancel"]')).toBeTruthy();
  });

  it('is read-only with no Cancel/Start-fresh action once published (and later), and shows forward-recovery copy with no action once blocked', async () => {
    const publishedFetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({
        unresolved_operation: { operation_id: 'op-1', intent: 'start_fresh', phase: 'published', blocked_code: null, desired_probes: activeProbes() }
      })]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', publishedFetchMock);
    await loadSensorAssignment();
    expect(document.querySelector('[data-canary-action="cancel"]')).toBeFalsy();
    expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
    expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/read only/i);
    vi.unstubAllGlobals();

    const blockedFetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({
        unresolved_operation: { operation_id: 'op-2', intent: 'start_fresh', phase: 'requested', blocked_code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', desired_probes: activeProbes() }
      })]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', blockedFetchMock);
    await loadSensorAssignment();
    expect(document.querySelector('[data-canary-action="cancel"]')).toBeFalsy();
    expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
    expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/blocked/i);
  });

  // ora-6: blocked copy must never claim cancellability, and the exact phase/intent/history
  // policy/blocked code must be rendered truthfully and accessibly.
  it('renders exact, truthful pending metadata (phase, intent, history policy, blocked code) and never says "cancel" while blocked', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({
        unresolved_operation: { operation_id: 'op-3', intent: 'start_fresh', phase: 'published', blocked_code: 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', desired_probes: activeProbes() }
      })]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toMatch(/Blocked at published/);
    expect(body.textContent).not.toMatch(/you can cancel/i);
    expect(body.querySelector('dt')?.textContent).toBe('Phase');
    const dtTexts = Array.from(body.querySelectorAll('dt')).map(el => el.textContent);
    expect(dtTexts).toEqual(expect.arrayContaining(['Phase', 'Intent', 'History policy', 'Blocked code']));
    expect(body.textContent).toContain('Historical start-fresh recovery');
    expect(body.textContent).toContain('Preserve history');
    expect(body.textContent).toContain('SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE');
    expect(document.querySelector('[data-canary-action="cancel"]')).toBeFalsy();
  });

  // ora-6: the exact map comparison must retain the canonical terrarium id alongside the friendly
  // name — never a name that silently replaces or hides the id.
  it('retains the canonical terrarium id alongside the friendly name in the rendered current map', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toContain('Primary Enclosure (primary)');
    expect(body.textContent).toContain('Room Reference (ambient)');
  });

  // A global scope <select> no longer exists (Phase E moved scope identification to per-row
  // data attributes on the editable rows themselves — see the domain module's "V8
  // assignment-parity editor" section comment) and editing a row's own fields never triggers a
  // full body rerender by design, so there is no more "rerender dropped my focus while I was
  // still typing" case to guard here. The equivalent Phase E focus guarantees (switching nodes,
  // add/remove row, accepting a suggestion) are covered in
  // tests/frontend/sensor-assignment-editor.vitest.js and the node-selector test below.

  // ora-6: the same focus-preservation guarantee applies to the node selector when multiple valid
  // idle nodes exist.
  it('preserves keyboard focus on the node selector across the rerender its own change triggers', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([
        nodeMap(),
        { node_id: 'node-2', node_version: HASH64_B, probes: [{ channel: 0, terrarium: 'primary', label: 'Cool Side' }], unresolved_operation: null }
      ]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const select = document.getElementById('sensor-canary-node');
    select.focus();
    expect(document.activeElement).toBe(select);

    select.value = 'node-2';
    select.dispatchEvent(new window.Event('change', { bubbles: true }));
    // Switching nodes discards the (now node-scoped) editable draft, so — same as every other
    // Settings dirty-tracked change — it goes through the shared discard-confirmation gate before
    // rerendering; `showConfirmDialog` auto-resolves `true` in `beforeEach`, but that resolution is
    // still a microtask the test must wait out.
    await flush();

    const rerenderedSelect = document.getElementById('sensor-canary-node');
    expect(document.activeElement).toBe(rerenderedSelect);
  });

  it('preserves legacy V7 behavior unchanged when GET /api/sensors/map falls through to the legacy { probes } shape', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse({ probes: [] }); // legacy shape: never an array
      if (path.includes('/api/sensors/scan')) {
        return jsonResponse({
          detected_channels: [0],
          channels: [{ channel: 0, detected: true, terrarium: 'primary', label: 'Warm Side' }],
          unassigned_detected: []
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    const scanCalled = fetchMock.mock.calls.some(call => String(call[0]).includes('/api/sensors/scan'));
    expect(scanCalled).toBe(true);
    const body = document.getElementById('sensor-assignment-body');
    expect(body.querySelector('.sensor-probe-row')).toBeTruthy();
    expect(body.querySelector('.sensor-canary-row')).toBeFalsy();
    expect(document.getElementById('sensor-assignment-actions').hidden).toBe(false);
    // No V8 canary PUT/cancel workflow is reachable from this render.
    expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
  });

  it('fails closed in Demo Mode: no /api/sensors/map (or any) fetch happens at all', async () => {
    appState.demoModeActive = true;
    const fetchMock = vi.fn(() => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/arcadia/i);
    expect(document.getElementById('sensor-assignment-actions').hidden).toBe(true);
  });

  describe('multiple sensor nodes', () => {
    function twoNodeMaps(overrides = {}) {
      return [
        nodeMap(),
        {
          node_id: 'node-2',
          node_version: HASH64_B,
          probes: [{ channel: 0, terrarium: 'primary', label: 'Cool Side' }],
          unresolved_operation: null,
          ...overrides
        }
      ];
    }

    it('requires the Owner to explicitly pick a node when multiple valid maps exist — no silent maps[0] choice', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse(twoNodeMaps());
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();

      const body = document.getElementById('sensor-assignment-body');
      // Neither node's map/CTA is shown until the Owner explicitly picks one.
      expect(body.textContent).not.toContain('Warm Side');
      expect(body.textContent).not.toContain('Cool Side');
      expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
      const nodeSelect = document.getElementById('sensor-canary-node');
      expect(nodeSelect).toBeTruthy();
      const optionValues = Array.from(nodeSelect.querySelectorAll('option')).map(o => o.value);
      expect(optionValues).toEqual(expect.arrayContaining(['node-1', 'node-2']));
    });

    it('renders the exact chosen node\u2019s frozen map/CTA once the Owner explicitly selects it', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse(twoNodeMaps());
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      const nodeSelect = document.getElementById('sensor-canary-node');
      nodeSelect.value = 'node-2';
      nodeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
      await flush(); // switching nodes goes through the shared discard-confirmation gate first

      const body = document.getElementById('sensor-assignment-body');
      expect(editableLabelValues(body)).toContain('Cool Side');
      expect(editableLabelValues(body)).not.toContain('Warm Side');
      expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
    });

    it('shows the unresolved operation on a non-first node deterministically, with no node picker and no bypass via re-selection', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse(twoNodeMaps({
          unresolved_operation: { operation_id: 'op-elsewhere', intent: 'start_fresh', phase: 'requested', blocked_code: null, desired_probes: [{ channel: 0, terrarium: 'primary', label: 'Cool Side' }] }
        }));
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();

      const body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toContain('op-elsewhere');
      expect(body.textContent).toContain('node-2');
      expect(document.getElementById('sensor-canary-node')).toBeFalsy(); // no picker while a node is pinned
      expect(document.querySelector('[data-canary-action="cancel"]')).toBeTruthy();
      expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
    });

    it('auto-selects with no picker when exactly one valid map exists', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();

      expect(document.getElementById('sensor-canary-node')).toBeFalsy();
      expect(document.querySelector('[data-canary-action="start-fresh"]')).toBeFalsy();
    });
  });
});
