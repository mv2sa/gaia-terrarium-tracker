// BW-07 Phase E: V8 assignment-parity editor (Settings → Sensor Assignment).
//
// This generalizes the PR5b single-scope authority UI into a batched complete-map editor:
// one editable row per non-heater probe (add/remove/relabel/move-channel), distinct logical-series
// and connection actions, a full complete-map diff review before any request is sent, and a
// two-step cross-node move assistant. GET /api/sensors/map remains the sole identity/CAS source;
// GET /api/sensors/scan remains annotation-only. See the domain module's "V8 assignment-parity
// editor" section comment (public/app/domain/sensor-assignment.js) for the full architecture
// rationale, and docs/features/blue-whale-bw07-authority.md for the frozen PUT/cancel contract
// this editor's `save` intent uses.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState } from '../../public/app/features/settings/state.js';
import { computeUnassignedSuggestions } from '../../public/app/domain/sensor-assignment.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HASH64 = 'a'.repeat(64);
const HASH64_B = 'b'.repeat(64);

const escapeHtml = str => String(str ?? '').replace(/[&<>'"]/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
}[ch]));

function jsonResponse(body, { ok = true, status = ok ? 200 : 400, headers = {} } = {}) {
  return Promise.resolve({ ok, status, headers: { get: name => headers[name] ?? null }, json: () => Promise.resolve(body) });
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

function editableRows(body) {
  return Array.from(body.querySelectorAll('.sensor-assignment-editor-row'));
}

function setRowFields(row, { channel, terrarium, label } = {}) {
  if (channel !== undefined) row.querySelector('[data-assignment-field="channel"]').value = String(channel);
  if (terrarium !== undefined) row.querySelector('[data-assignment-field="terrarium"]').value = terrarium;
  if (label !== undefined) row.querySelector('[data-assignment-field="label"]').value = label;
}

// A resolved (never-blocking) `POST /api/sensors/history/exists` responder for tests where the
// specific new-vs-merge classification is not what's under test \u2014 it answers `has_history:
// false` for exactly whichever scopes were actually requested (bound by identity, never a fixed
// canned list), so the review's primary CTA is never blocked on an unrelated concern.
function resolvedHistoryExistsResponse(options) {
  const requested = JSON.parse(options?.body || '{}')?.probes || [];
  return jsonResponse({ probes: (Array.isArray(requested) ? requested : []).map(p => ({ ...p, has_history: false, last: null })) });
}

// Explicitly picks a node from the "multiple valid, idle nodes" picker (see
// `resolveCanaryNodeSelection`) and settles the resulting dirty-confirmation-gated rerender (see
// the node-select change handler in sensors.js) before the caller continues.
async function selectNode(nodeId) {
  const select = document.getElementById('sensor-canary-node');
  const exactOption = Array.from(select.options).find(option => option.value === nodeId);
  const aliasIndex = Number(nodeId.match(/(\d+)$/)?.[1] || 1) - 1;
  select.value = exactOption?.value || Array.from(select.options).filter(option => !option.disabled)[aliasIndex]?.value || '';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await flush();
}

describe('domain/sensor-assignment: V8 assignment-parity editor pure functions (BW-07 Phase E)', () => {
  it('detected-unassigned suggestions carry only a channel number, never a scan-derived terrarium/label', () => {
    const suggestions = computeUnassignedSuggestions({
      heaterProbes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }],
      draftRows: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }],
      detectedChannels: [0, 1, 3]
    });
    // Channels 0 and 1 are already claimed (draft row / heater); only 3 is a genuine suggestion.
    expect(suggestions).toEqual([3]);
  });
});

describe('Settings sensor assignment: V8 assignment-parity editor orchestration (BW-07 Phase E)', () => {
  let showToast;
  let showConfirmDialog;

  function activeProbesWithHeater() {
    return [
      { channel: 0, terrarium: 'primary', label: 'Warm Side', series_id: 'series-warm', name: 'Warm Side', purpose: 'Warm side', name_version: 1 },
      { channel: 1, terrarium: 'ambient', label: 'heater' }
    ];
  }

  function nodeMap(overrides = {}) {
    const result = {
      node_id: 'node-1',
      node_version: HASH64,
      probes: activeProbesWithHeater(),
      unresolved_operation: null,
      ...overrides
    };
    result.probes = result.probes.map(probe => probe.label === 'heater' || probe.series_id ? probe : { ...probe, series_id: `series-${probe.channel}`, name: probe.label, purpose: probe.label, name_version: 1 });
    return result;
  }

  function logicalSeriesResponse() {
    return jsonResponse({
      contract_version: 'sensor-logical-series-browser-v1',
      series: [{ series_id: 'series-warm', terrarium_id: 'primary', recorded_label: 'Warm Side', name: 'Warm Side', purpose: 'Warm side', name_version: 1, status: 'active' }]
    });
  }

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
    appState.terrariumsRegistry = [
      { id: 'primary', name: 'Primary Enclosure', role: 'enclosure' },
      { id: 'secondary', name: 'Secondary Enclosure', role: 'enclosure' }
    ];
    showToast = vi.fn();
    showConfirmDialog = vi.fn().mockResolvedValue(true);
    init({
      deps: {
        showToast, showConfirmDialog, escapeHtml,
        sensorAssignmentApi: { fetchRegistry: () => jsonResponse({ terrariums: appState.terrariumsRegistry }),
          fetchOperation: operation_id => jsonResponse({ operation_id, node_id: 'node-1', phase: 'committed' }) },
        getActiveTerrarium: () => ({ has_sensors: true }),
        getTerrariumName: () => 'Primary Enclosure'
      },
      actions: {}
    });
    initSettingsState({ deps: { showToast, showConfirmDialog, escapeHtml }, actions: {} });
    setupSensorAssignment();
  });

  afterEach(() => {
    sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  // ─── Exact complete save PUT ────────────────────────────────────────────────────────────────
  it('sends the exact save PUT contract: intent "save", empty reset_scopes, complete sorted probes including the heater', async () => {
    let putBody = null;
    const fetchMock = vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
      if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
        putBody = JSON.parse(options.body);
        return jsonResponse({ result: 'transition', operation_id: putBody.operation_id });
      }
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()], { headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' } });
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="confirm-save"]')).not.toBeNull());
    document.querySelector('[data-assignment-action="confirm-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();

    expect(Object.keys(putBody)).toEqual(['operation_id', 'node_id', 'base_version', 'intent', 'history_policy', 'probes', 'reset_scopes', 'confirm_remove_all']);
    expect(putBody.operation_id).toMatch(UUID_V4);
    expect(putBody.node_id).toBe('node-1');
    expect(putBody.base_version).toBe(HASH64);
    expect(putBody.intent).toBe('save');
    expect(putBody.history_policy).toBe('preserve');
    expect(putBody.reset_scopes).toEqual([]);
    expect(putBody.confirm_remove_all).toBe(false);
    // The complete map: heater plus the one untouched editable probe, channel-sorted.
    expect(putBody.probes).toEqual([
      { channel: 0, terrarium: 'primary', label: 'Warm Side' },
      { channel: 1, terrarium: 'ambient', label: 'heater' }
    ]);
  });

  // ─── History classification via the existing V8 endpoint ──────────────────────────────────
  it('routes a manually requested first assignment into the focused Assign flow without a generic PUT', async () => {
    let putCalled = false;
    const fetchMock = vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/api/sensors/map') && options?.method === 'PUT') { putCalled = true; return jsonResponse({}); }
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="assign-probe"]').click();
    expect(document.querySelector('[data-assignment-action="assign-review"]')).toBeTruthy();
    expect(document.querySelector('[data-assignment-role="logical-purpose"]')).toBeTruthy();
    expect(putCalled).toBe(false);
  });


  it('keeps Review connection changes free of new-series history classification', async () => {
    let historyCallCount = 0;
    const fetchMock = vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/api/sensors/history/exists')) {
        historyCallCount += 1;
        return jsonResponse({ error: 'unexpected' }, { ok: false, status: 503 });
      }
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();
    expect(historyCallCount).toBe(0);
    expect(document.querySelector('[data-assignment-action="confirm-save"]').disabled).toBe(false);
  });

  it('keeps utility actions grouped ahead of the single primary review action', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()], { headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' } });
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const review = document.querySelector('[data-assignment-action="review-save"]');
    const utilities = review.previousElementSibling;

    expect(utilities.classList.contains('sensor-assignment-row-actions')).toBe(true);
    expect(Array.from(utilities.querySelectorAll('button')).map(button => button.textContent.trim())).toEqual([
      '+ Assign sensor', '↻ Refresh detection'
    ]);
    expect(review.classList.contains('primary')).toBe(true);
    expect(document.querySelectorAll('[data-assignment-action="review-save"]')).toHaveLength(1);
  });

  // ─── Heater immutability ────────────────────────────────────────────────────────────────────
  it('never renders any control for the heater row, and always sends it byte-identical regardless of other edits', async () => {
    let putBody = null;
    const fetchMock = vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
      if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
        putBody = JSON.parse(options.body);
        return jsonResponse({ result: 'transition', operation_id: putBody.operation_id });
      }
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    const heaterRow = body.querySelector('.sensor-assignment-heater-row');
    expect(heaterRow.querySelector('select, input, button')).toBeNull();

    // Relabel the one editable probe, then save.
    const editRow = editableRows(body)[0];
    setRowFields(editRow, { label: 'Warm Side Renamed' });
    document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();
    document.querySelector('[data-assignment-action="confirm-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();

    expect(putBody.probes).toEqual(expect.arrayContaining([{ channel: 1, terrarium: 'ambient', label: 'heater' }]));
  });

  // ─── Remove-all confirmation ────────────────────────────────────────────────────────────────
  it('requires an explicit remove-all confirmation before the primary CTA is enabled when every editable row is removed (no heater present)', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }] })]); // no heater
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="remove-row"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toMatch(/removes every assignment on this node/i);
    expect(document.querySelector('[data-assignment-action="confirm-save"]').disabled).toBe(true);

    const confirmCheckbox = document.querySelector('[data-assignment-role="remove-all-confirm"]');
    confirmCheckbox.checked = true;
    confirmCheckbox.dispatchEvent(new window.Event('change', { bubbles: true }));
    expect(document.querySelector('[data-assignment-action="confirm-save"]').disabled).toBe(false);
  });

  it('structurally cannot remove-all when a heater is present \u2014 the heater is always retained', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]); // heater present
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="remove-row"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();

    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).not.toMatch(/removes every assignment on this node/i);
    expect(document.querySelector('[data-assignment-action="confirm-save"]').disabled).toBe(false);
  });

  // ─── Semantic draft survives async scan ────────────────────────────────────────────────────
  it('never resets an in-progress connection edit when a slow scan resolves afterward', async () => {
    let resolveScan;
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
      if (path.includes('/api/sensors/scan')) return new Promise(resolve => { resolveScan = resolve; });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    const editRow = editableRows(body)[0];
    setRowFields(editRow, { label: 'Mid-edit Label' });
    resolveScan(jsonResponse({ channels: [{ channel: 0, detected: true }] }).then ? await jsonResponse({ channels: [{ channel: 0, detected: true }] }) : undefined);
    await flush();

    expect(editRow.querySelector('[data-assignment-field="label"]').value).toBe('Mid-edit Label');
  });

  it.each([true, false, undefined])('uses only draft channel evidence through edit, Review, Back and Refresh (%s)', async detected => {
    const headers = { 'X-Sensor-Logical-Series': 'unavailable', 'X-Sensor-Assignment-Controls': 'enabled' };
    const channels = [{ channel: 0, detected: true }, ...(detected === undefined ? [] : [{ channel: 4, detected }])];
    vi.stubGlobal('fetch', vi.fn(url => String(url).endsWith('/map') ? jsonResponse([nodeMap()], { headers }) : jsonResponse({ channels })));
    await loadSensorAssignment(); await flush();
    const channel = () => editableRows(document.body)[0].querySelector('[data-assignment-field="channel"]');
    const check = () => {
      expect(channel().value).toBe('4');
      expect(editableRows(document.body)[0].querySelector('.sensor-assignment-status').textContent).toBe(
        detected === undefined ? '' : detected ? 'Live' : 'Not detected');
    };
    channel().value = '4'; channel().dispatchEvent(new Event('change', { bubbles: true })); check();
    for (const name of ['review-save', 'review-back', 'rescan']) {
      document.querySelector(`[data-assignment-action="${name}"]`).click(); await flush();
      if (name !== 'review-save') check();
    }
  });

  // ─── Stale CAS preserves draft ──────────────────────────────────────────────────────────────
  it('preserves the reviewed draft across a stale-CAS (409) reload instead of silently rebasing to a clean active map', async () => {
    let mapCallCount = 0;
    const fetchMock = vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
      if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
        return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
      }
      if (path.includes('/api/sensors/map')) {
        mapCallCount += 1;
        const probes = activeProbesWithHeater();
        if (mapCallCount > 1) probes[0].channel = 4;
        return jsonResponse([nodeMap({ probes, node_version: mapCallCount === 1 ? HASH64 : HASH64_B })],
          { headers: { 'X-Sensor-Logical-Series': 'unavailable', 'X-Sensor-Assignment-Controls': 'enabled' } });
      }
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    setRowFields(editableRows(body)[0], { label: 'Renamed Before Stale' });
    document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();
    document.querySelector('[data-assignment-action="confirm-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();

    expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/edits here are preserved/i);
    document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();

    const reloadedBody = document.getElementById('sensor-assignment-body');
    expect(reloadedBody.textContent).toContain(HASH64_B); // the reloaded (fresh) base_version
    expect(editableRows(reloadedBody)[0].querySelector('[data-assignment-field="label"]').value).toBe('Renamed Before Stale');
    expect(editableRows(reloadedBody)[0].querySelector('[data-assignment-field="channel"]').value).toBe('4');
  });

  // ─── Accepted / no-change / cancel all lock behind the same refetch-confirmation gate ──────
  describe('refetch-confirmation lock applies uniformly after accepted save, no-change save, and cancel', () => {
    it('locks with a retryable projection-unavailable state when the post-save confirming refetch fails', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/logical-series')) return logicalSeriesResponse();
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap()]);
          return jsonResponse({ error: 'boom' }, { ok: false, status: 500 });
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      // A "no-change" save: reviewing and confirming without editing anything still sends the
      // exact same complete map, and still goes through the identical accepted-mutation lock.
      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      document.querySelector('[data-assignment-action="confirm-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      const body = document.getElementById('sensor-assignment-body');
      expect(document.querySelector('[data-assignment-action="review-save"]')).toBeFalsy();
      expect(document.querySelector('[data-canary-action="retry-projection"]')).toBeTruthy();
      expect(body.querySelector('[role="alert"]')).toBeTruthy();
    });

    it('locks the same way after a Cancel whose confirming refetch fails', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map/cancel')) return jsonResponse({});
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap({
            unresolved_operation: { operation_id: 'op-1', intent: 'save', phase: 'requested', blocked_code: null, desired_probes: activeProbesWithHeater() }
          })]);
          return jsonResponse({ error: 'boom' }, { ok: false, status: 500 });
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      document.querySelector('[data-assignment-action="cancel"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      expect(document.querySelector('[data-canary-action="retry-projection"]')).toBeTruthy();
      expect(document.querySelector('[data-assignment-action="cancel"]')).toBeFalsy();
    });
  });

  // ─── Dirty prompts ──────────────────────────────────────────────────────────────────────────
  it('prompts with truthful "kept, not discarded" copy before a dirty rescan, and never that copy for the discard-based node switch', async () => {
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
    // Two valid, idle nodes need an explicit Owner pick before either one's editor renders.
    let nodeSelect = document.getElementById('sensor-canary-node');
    nodeSelect.value = 'node-1';
    nodeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush();

    const body = document.getElementById('sensor-assignment-body');
    setRowFields(editableRows(body)[0], { label: 'Dirty Edit' }); // makes the tracked form dirty

    document.querySelector('[data-assignment-action="rescan"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    await flush();
    const rescanMessage = showConfirmDialog.mock.calls.at(-1)[0].message;
    expect(rescanMessage).toContain('Your edits are kept.');
    expect(rescanMessage).not.toMatch(/discard/i);
    expect(editableRows(body)[0].querySelector('[data-assignment-field="label"]').value).toBe('Dirty Edit');

    nodeSelect = document.getElementById('sensor-canary-node');
    nodeSelect.value = 'node-2';
    nodeSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
    await flush();
    const switchMessage = showConfirmDialog.mock.calls.at(-1)[0].message;
    expect(switchMessage).toMatch(/discard/i);
    expect(switchMessage).not.toMatch(/edits are kept/i);
    expect(editableRows(body)[0].querySelector('[data-assignment-field="label"]').value).toBe('Cool Side');
  });

  // ─── Cross-node move ────────────────────────────────────────────────────────────────────────
  describe('cross-node move assistant', () => {
    const enabledMap = body => jsonResponse(body, { headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' } });
    it('requires the source scope absent AND nothing unresolved fleet-wide before opening the destination step', async () => {
      const requests = [];
      let sourceCleared = false;
      let pending = null;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          const removal = JSON.parse(options.body);
          requests.push(removal);
          return jsonResponse({ result: 'transition', operation_id: removal.operation_id });
        }
        if (path.includes('/api/sensors/map')) {
          requests.push('GET map');
          const source = sourceCleared ? nodeMap({ probes: [activeProbesWithHeater()[1]], node_version: 'c'.repeat(64) }) : nodeMap();
          return enabledMap([source, { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: pending }]);
        }
        if (path.includes('/api/sensors/logical-series')) return logicalSeriesResponse();
        if (options?.method === 'POST') requests.push(path);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="move-cross-node"]')).not.toBeNull());
      document.querySelector('[data-assignment-action="manage-toggle"]').click();
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      // The first move lazily imports its controller. Wait for its initial clearance check,
      // not a fixed number of timer turns that can leak pending work into the next fixture.
      await vi.waitFor(() => {
        expect(requests).toEqual(['GET map', 'GET map', expect.objectContaining({ node_id: 'node-1', base_version: HASH64,
          history_policy: 'preserve', intent: 'save', confirm_remove_all: false, probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }] }), 'GET map']);
        expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/waiting for/i);
      });

      let body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/waiting for/i);
      expect(document.querySelector('[data-assignment-action="crossnode-add-destination"]')).toBeFalsy();

      sourceCleared = true;
      pending = { operation_id: 'op-elsewhere', intent: 'save', phase: 'requested', blocked_code: null, desired_probes: [] };
      document.querySelector('[data-assignment-action="crossnode-check-now"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(requests.slice(4)).toEqual(['GET map']));
      body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/waiting for/i); // still waiting: node-2 has an unrelated unresolved op even though the source itself is now clear
      expect(document.querySelector('[data-assignment-action="crossnode-add-destination"]')).toBeFalsy();

      pending = null;
      document.querySelector('[data-assignment-action="crossnode-check-now"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="crossnode-add-destination"]')).not.toBeNull());
      body = document.getElementById('sensor-assignment-body');
      expect(document.querySelector('[data-assignment-action="crossnode-add-destination"]')).toBeTruthy();
      expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]').value).toBe('node-2');
      expect(requests.slice(4)).toEqual(['GET map', 'GET map']);
    });

    it('preserves the destination selection across a race-condition 409 from the Move endpoint', async () => {
      let sourceRemoved = false;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/logical-series')) return logicalSeriesResponse();
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          sourceRemoved = true;
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/map')) return enabledMap([
          nodeMap({ probes: sourceRemoved ? [{ channel: 1, terrarium: 'ambient', label: 'heater' }] : activeProbesWithHeater() }),
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="move-cross-node"]')).not.toBeNull());
      const moveTrigger = document.querySelector('[data-assignment-action="manage-toggle"]');
      moveTrigger?.click();
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="crossnode-dest-channel"]')).not.toBeNull());

      const body = document.getElementById('sensor-assignment-body');
      body.querySelector('[data-assignment-role="crossnode-dest-channel"]').value = '3';
      document.querySelector('[data-assignment-action="crossnode-add-destination"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="crossnode-confirm-destination"]')).not.toBeNull());
      expect(document.querySelector('[data-assignment-action="crossnode-confirm-destination"]').disabled).toBe(false);

      // Rebind the V9 destination Move endpoint to fail with a reservation race.
      fetchMock.mockImplementation((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/logical-series')) return logicalSeriesResponse();
        if (path.includes('/api/sensors/move/destination') && options?.method === 'POST') {
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_SCOPE_CONFLICT', error: 'conflict' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) return enabledMap([
          nodeMap({ probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }] }),
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        return jsonResponse({});
      });
      document.querySelector('[data-assignment-action="crossnode-confirm-destination"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/already reserved that scope/i));

      expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/already reserved that scope/i);
      expect(document.querySelector('[data-assignment-role="crossnode-dest-channel"]').value).toBe('3');
    });

    it('does not run legacy history-merge classification for a same-series Move destination', async () => {
      let sourceRemoved = false;
      let historyRequestBody = null;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/logical-series')) return logicalSeriesResponse();
        if (path.includes('/api/sensors/history/exists')) {
          historyRequestBody = JSON.parse(options.body);
          return jsonResponse({ error: 'unexpected' }, { ok: false, status: 503 });
        }
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          sourceRemoved = true;
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/map')) return enabledMap([
          nodeMap({ probes: sourceRemoved ? [{ channel: 1, terrarium: 'ambient', label: 'heater' }] : activeProbesWithHeater() }),
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      await flush();
      const moveTrigger = document.querySelector('[data-assignment-action="manage-toggle"]');
      moveTrigger?.click();
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      document.querySelector('[data-assignment-action="crossnode-add-destination"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      expect(historyRequestBody).toBeNull();
      expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/same logical series/i);
      expect(document.querySelector('[data-assignment-action="crossnode-confirm-destination"]').disabled).toBe(false);
    });

    it('never auto-submits the destination add \u2014 it always waits for an explicit confirm', async () => {
      let sourceRemoved = false;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          sourceRemoved = true;
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/logical-series')) return logicalSeriesResponse();
        if (path.includes('/api/sensors/map')) return enabledMap([
          nodeMap({ probes: sourceRemoved ? [{ channel: 1, terrarium: 'ambient', label: 'heater' }] : activeProbesWithHeater() }),
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);
      // A clean node switch never prompts (Oracle ora-20 2b), so only two confirmations occur in
      // sequence: "start the move", then the destination-add confirmation itself \u2014 only the
      // LAST is declined.
      showConfirmDialog.mockResolvedValueOnce(true);
      showConfirmDialog.mockResolvedValueOnce(false);

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      document.querySelector('[data-assignment-action="crossnode-add-destination"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      document.querySelector('[data-assignment-action="crossnode-confirm-destination"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      // Still on the destination-review step \u2014 nothing was sent.
      expect(document.querySelector('[data-assignment-action="crossnode-confirm-destination"]')).toBeTruthy();
    });
  });


  // ─── Focus ──────────────────────────────────────────────────────────────────────────────────
  it('moves focus into focused Assign after Assign sensor, and to the next row after Remove', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({ probes: [
        { channel: 0, terrarium: 'primary', label: 'Warm Side' },
        { channel: 2, terrarium: 'primary', label: 'Cool Side' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ] })]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    document.querySelector('[data-assignment-action="assign-probe"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    expect(document.activeElement).toBe(document.querySelector('[data-assignment-role="logical-terrarium"]'));

    document.querySelector('[data-assignment-action="logical-back"]').click();

    const firstRow = editableRows(document.getElementById('sensor-assignment-body'))[0];
    firstRow.querySelector('[data-assignment-action="remove-row"]').dispatchEvent(new window.Event('click', { bubbles: true }));
    expect(document.getElementById('sensor-assignment-body').contains(document.activeElement)).toBe(true);
    expect(document.activeElement.tagName).not.toBe('BODY');
  });

  // ─── Fleet unresolved ───────────────────────────────────────────────────────────────────────
  it('shows the fleet-wide unresolved-operation summary alongside the main pending panel, with its own scoped Cancel', async () => {
    // The server enforces at most one unresolved operation install-wide, so the node carrying it
    // is ALSO the one `resolveCanaryNodeSelection` pins as the sole rendered node (an unresolved
    // operation anywhere always wins node resolution) \u2014 the fleet summary is what still proves
    // that operation's identity/actions are reachable through a SECOND, independently-scoped path
    // (`data-fleet-operation-id`), not just the main pending panel's own plain Cancel.
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse([
        nodeMap({ unresolved_operation: { operation_id: 'op-fleet', intent: 'save', phase: 'requested', blocked_code: null, desired_probes: activeProbesWithHeater() } })
      ]);
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    expect(body.textContent).toMatch(/fleet status/i);
    expect(body.textContent).toContain('op-fleet');
    expect(body.textContent).toContain('node-1');
    // The fleet row's own Cancel is scoped to that exact operation id \u2014 distinct from the main
    // pending panel's unscoped Cancel, which is also present for the same operation.
    const fleetCancel = body.querySelector('[data-assignment-action="cancel"][data-fleet-operation-id="op-fleet"]');
    expect(fleetCancel).toBeTruthy();
    const mainCancel = body.querySelector('[data-assignment-action="cancel"]:not([data-fleet-operation-id])');
    expect(mainCancel).toBeTruthy();
  });


  // ─── Legacy V7 / Demo Mode smoke (editor-specific: no Phase E state leaks into these paths) ──
  it('never renders any Phase E editor action when the legacy V7 { probes } shape is answered', async () => {
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.includes('/api/sensors/map')) return jsonResponse({ probes: [] });
      if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [{ channel: 0, detected: true, terrarium: 'primary', label: 'Warm Side' }] });
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    const body = document.getElementById('sensor-assignment-body');
    expect(body.querySelector('[data-assignment-action="review-save"]')).toBeFalsy();
    expect(body.querySelector('.sensor-assignment-editor-row')).toBeFalsy();
  });

  it('never fetches anything (including history-presence) in Demo Mode', async () => {
    appState.demoModeActive = true;
    const fetchMock = vi.fn(() => jsonResponse({}));
    vi.stubGlobal('fetch', fetchMock);

    await loadSensorAssignment();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
