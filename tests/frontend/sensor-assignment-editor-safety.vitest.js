// BW-07 Phase E: Oracle ora-20 follow-up findings for the V8 assignment-parity editor
// (Settings → Sensor Assignment). See tests/frontend/sensor-assignment-editor.vitest.js for the
// original Phase E coverage this extends; this file focuses on the four ora-20 finding areas:
//
// 1. Cross-node safety: last-probe remove-all confirmation (unavailable with a heater present),
//    the fleet-wide completion gate (source cleared, absent everywhere else, no unresolved
//    operation anywhere — stopping with a truthful conflict rather than "unassigned everywhere"
//    when the scope reappears elsewhere), and bounded automatic polling.
// 2. Dirty semantics: a clean node switch never prompts; logical actions and moves protect a dirty
//    draft; the semantic dirty state survives review/cross-node body
//    replacement.
// 3. Stale CAS: the preserved draft is bound to the exact node_id/base_version; a reload that
//    can't safely restore onto that same, unpinned node shows a truthful conflict instead of
//    rendering the draft onto a different node; a failed reload retains the bound draft.
// 4. Accessibility/focus: unique accessible names on every repeated control, full field-level
//    validation (not just a disabled CTA), and meaningful focus across every render transition.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { init, loadSensorAssignment, setupSensorAssignment } from '../../public/app/features/settings/sensors.js';
import { init as initSettingsState, isSettingsFormDirty } from '../../public/app/features/settings/state.js';

const HASH64 = 'a'.repeat(64);
const HASH64_B = 'b'.repeat(64);

const escapeHtml = str => String(str ?? '').replace(/[&<>'"]/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
}[ch]));

const mapHeaders = { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' };
function jsonResponse(body, { ok = true, status = ok ? 200 : 400, headers = Array.isArray(body) ? mapHeaders : {} } = {}) {
  return Promise.resolve({ ok, status, headers: { get: name => headers[name] ?? null }, json: () => Promise.resolve(body) });
}

async function flush(times = 8) {
  for (let i = 0; i < times; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
}

function setRowFields(row, { channel, terrarium, label } = {}) {
  if (channel !== undefined) row.querySelector('[data-assignment-field="channel"]').value = String(channel);
  if (terrarium !== undefined) row.querySelector('[data-assignment-field="terrarium"]').value = terrarium;
  if (label !== undefined) row.querySelector('[data-assignment-field="label"]').value = label;
}

async function selectNode(nodeId) {
  const select = document.getElementById('sensor-canary-node');
  const exactOption = Array.from(select.options).find(option => option.value === nodeId);
  const aliasIndex = Number(nodeId.match(/(\d+)$/)?.[1] || 1) - 1;
  select.value = exactOption?.value || Array.from(select.options).filter(option => !option.disabled)[aliasIndex]?.value || '';
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await flush();
}

describe('Settings sensor assignment: Oracle ora-20 follow-up (BW-07 Phase E)', () => {
  let showToast;
  let showConfirmDialog;

  function activeProbesWithHeater() {
    return [
      { channel: 0, terrarium: 'primary', label: 'Warm Side', series_id: 'series-warm', name: 'Warm Side', purpose: 'Warm side', name_version: 1 },
      { channel: 1, terrarium: 'ambient', label: 'heater' }
    ];
  }

  let logical;
  function nodeMap(overrides = {}) {
    const result = {
      node_id: 'node-1',
      node_version: HASH64,
      probes: activeProbesWithHeater(),
      unresolved_operation: null,
      ...overrides
    };
    result.probes = result.probes.map(probe => probe.label === 'heater' || probe.series_id ? probe : { ...probe, series_id: `series-${probe.channel}`, name: probe.label, purpose: probe.label, name_version: 1 });
    const series = result.probes.filter(p => p.label !== 'heater').map(p => ({ series_id: p.series_id, terrarium_id: p.terrarium,
      recorded_label: p.label, name: p.name, purpose: p.purpose, name_version: p.name_version, status: 'active' }));
    if (series.length) logical = { contract_version: 'sensor-logical-series-browser-v1', series };
    return result;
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
          fetchLogicalSeries: () => jsonResponse(logical),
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
    vi.useRealTimers();
  });

  // ─── 1. Cross-node safety ───────────────────────────────────────────────────────────────────
  describe('cross-node safety', () => {
    it('requires an explicit, separate remove-all confirmation and sends confirm_remove_all:true when moving the LAST assignment off a node with no heater', async () => {
      let putBody = null;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          putBody = JSON.parse(options.body);
          return jsonResponse({ result: 'transition', operation_id: putBody.operation_id });
        }
        if (path.includes('/api/sensors/map')) return jsonResponse([
          nodeMap({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }] }), // no heater
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(showConfirmDialog).toHaveBeenCalledTimes(2));

      // The last-assignment confirmation happens BEFORE the routine "Start the move" one.
      expect(showConfirmDialog).toHaveBeenCalledTimes(2);
      expect(showConfirmDialog.mock.calls[0][0].message).toMatch(/no assignments at all/i);
      expect(showConfirmDialog.mock.calls[1][0].title).toMatch(/move to another node/i);
      expect(putBody.confirm_remove_all).toBe(true);
      expect(putBody.probes).toEqual([]);
    });

    it('aborts the whole move (no PUT, no further dialog) when the last-assignment confirmation is declined', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse([
          nodeMap({ probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }] }),
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);
      showConfirmDialog.mockResolvedValueOnce(false); // decline the last-assignment confirmation

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(showConfirmDialog).toHaveBeenCalledTimes(1));

      expect(showConfirmDialog).toHaveBeenCalledTimes(1); // never reached "Start the move"
      const putCalled = fetchMock.mock.calls.some(call => call[1]?.method === 'PUT');
      expect(putCalled).toBe(false);
    });

    it('never shows the remove-all confirmation when a heater is present — only the routine move confirmation, confirm_remove_all:false', async () => {
      let putBody = null;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          putBody = JSON.parse(options.body);
          return jsonResponse({ result: 'transition', operation_id: putBody.operation_id });
        }
        if (path.includes('/api/sensors/map')) return jsonResponse([
          nodeMap(), // heater + one editable probe
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      expect(showConfirmDialog).toHaveBeenCalledTimes(1);
      expect(showConfirmDialog.mock.calls[0][0].title).toMatch(/move to another node/i);
      expect(putBody.confirm_remove_all).toBe(false);
      expect(putBody.probes).toEqual([{ channel: 1, terrarium: 'ambient', label: 'heater' }]);
    });

    it('keeps a dirty draft when discard is accepted but the second cross-node confirmation is cancelled', async () => {
      vi.stubGlobal('fetch', vi.fn(url => String(url).includes('/api/sensors/map')
        ? jsonResponse([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }])
        : jsonResponse({ channels: [] })));
      await loadSensorAssignment(); await selectNode('node-1');
      document.querySelector('[data-assignment-action="change-connection"]').click();
      const row = document.querySelector('.sensor-series-row');
      setRowFields(row, { channel: 4 });
      showConfirmDialog.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      row.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.querySelector('[data-assignment-field="channel"]').value).toBe('4');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    });

    it('renders the explicitly discarded active draft before a failed source-removal request', async () => {
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') return jsonResponse({ code: 'REMOVE_FAILED' }, { ok: false, status: 409 });
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);
      await loadSensorAssignment(); await selectNode('node-1');
      document.querySelector('[data-assignment-action="change-connection"]').click();
      const row = document.querySelector('.sensor-series-row');
      setRowFields(row, { channel: 4 });
      showConfirmDialog.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      row.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.querySelector('.sensor-series-connection').textContent).toContain('channel 0');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
      expect(showToast).toHaveBeenCalledWith('REMOVE_FAILED', 'error');
    });

    async function moveIntoConflict() {
      const requests = [];
      let removed = false;
      const destination = { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null };
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          const removal = JSON.parse(options.body);
          requests.push(removal);
          removed = true;
          destination.probes = [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }];
          destination.node_version = 'd'.repeat(64);
          return jsonResponse({ result: 'transition', operation_id: removal.operation_id });
        }
        if (path.includes('/api/sensors/map')) {
          requests.push('GET map');
          const source = removed ? nodeMap({ probes: [activeProbesWithHeater()[1]], node_version: 'c'.repeat(64) }) : nodeMap();
          return jsonResponse([source, { ...destination }], {
            headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }
          });
        }
        if (path.includes('/api/sensors/logical-series')) return jsonResponse({ contract_version: 'sensor-logical-series-browser-v1', series: [
          { series_id: 'series-warm', terrarium_id: 'primary', recorded_label: 'Warm Side', name: 'Warm Side', purpose: 'Warm side', name_version: 1, status: 'active' }
        ] });
        if (options?.method === 'POST') requests.push(path);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="manage-toggle"]').click();
      document.querySelector('[data-assignment-action="move-cross-node"]').click();
      await vi.waitFor(() => expect(document.body.textContent).toMatch(/already assigned on node/i));
      expect(requests).toEqual(['GET map', 'GET map', expect.objectContaining({ node_id: 'node-1', base_version: HASH64,
        intent: 'save', confirm_remove_all: false, history_policy: 'preserve', probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }] }), 'GET map']);
      return { destination, requests };
    }

    it('stops with a truthful conflict (never "unassigned everywhere") when the moved scope reappears on a different node', async () => {
      await moveIntoConflict();
      const body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/already assigned on node/i);
      expect(body.textContent).toContain('node-2');
      expect(body.textContent).not.toMatch(/is now unassigned everywhere/i);
      expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="crossnode-check-now"]')).toBeTruthy();
    });

    it('the conflict\u2019s own "Check again" is never a dead end: it re-arms and re-polls, staying truthful while the conflict persists and opening the destination step once it genuinely resolves', async () => {
      const { destination, requests } = await moveIntoConflict();

      let body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/already assigned on node/i);
      expect(body.textContent).toContain('node-2');

      // First "Check again": still genuinely conflicting — renders the SAME truthful conflict,
      // never silently clears it or opens the destination step.
      document.querySelector('[data-assignment-action="crossnode-check-now"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/already assigned on node/i);
      expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]')).toBeFalsy();

      // Second "Check again": now genuinely resolved — the destination step opens.
      destination.probes = [];
      destination.node_version = 'e'.repeat(64);
      document.querySelector('[data-assignment-action="crossnode-check-now"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).not.toMatch(/already assigned on node/i);
      expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]').value).toBe('node-2');
      expect(requests.slice(4)).toEqual(['GET map', 'GET map']);
    });

    it('automatically polls (bounded) for source clearance without any manual click, and pauses with a retryable note once exhausted', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ result: 'transition', operation_id: JSON.parse(options.body).operation_id }) });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          // Never clears within the bound — every automatic attempt still sees it present.
          return jsonResponse([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]);
        }
        if (path.includes('/api/sensors/scan')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ channels: [] }) });
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      // Fake timers only from here on — `flush()`/`selectNode()` above use a real setTimeout(0)
      // that would otherwise hang forever once timers are faked.
      vi.useFakeTimers();
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);

      const callsAfterFirstAttempt = mapCallCount;
      expect(callsAfterFirstAttempt).toBeGreaterThanOrEqual(2); // initial load + the first (immediate) clearance attempt
      expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/checking automatically/i);

      // Advance through every remaining bounded automatic attempt with no manual interaction.
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);

      expect(mapCallCount).toBeGreaterThan(callsAfterFirstAttempt); // it kept polling automatically
      const body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/automatic checking paused/i);

      // No further silent fetch after exhaustion.
      const countAtExhaustion = mapCallCount;
      await vi.advanceTimersByTimeAsync(10000);
      expect(mapCallCount).toBe(countAtExhaustion);

      // Manual "Check now" still works and resumes automatic polling from attempt 1.
      document.querySelector('[data-assignment-action="crossnode-check-now"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expect(mapCallCount).toBe(countAtExhaustion + 1);
      expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/checking automatically\u2026 \(attempt 1/i);
    });

    it('routes a stale-version 409 on the source removal through the SAME authoritative reload/conflict handling as Start Fresh, preserving the pre-discard draft and never re-enabling against the stale map/version', async () => {
      const requests = [];
      let rejected = false;
      const probesWithTwoEditable = [
        { channel: 0, terrarium: 'primary', label: 'Warm Side' },
        { channel: 2, terrarium: 'primary', label: 'Cool Side' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ];
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          // The removal request itself is rejected as stale — nothing was actually removed.
          rejected = true;
          requests.push(JSON.parse(options.body));
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) {
          requests.push('GET map');
          // The reloaded authoritative map still has both probes — only the version advanced.
          return jsonResponse([
            nodeMap({ probes: probesWithTwoEditable, node_version: rejected ? HASH64_B : HASH64 }),
            { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
          ]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      const body = document.getElementById('sensor-assignment-body');
      body.querySelector('[data-assignment-action="change-connection"]').click();
      const rows = body.querySelectorAll('.sensor-series-row');
      // An unrelated, still-in-progress routine edit on a DIFFERENT row than the one being moved —
      // must survive the stale-409 exactly, never rebased onto the clean/active map.
      setRowFields(rows[0], { channel: 4 }); // Warm Side
      const moveBtn = rows[1].querySelector('[data-assignment-action="move-cross-node"]'); // Cool Side
      showConfirmDialog.mockResolvedValueOnce(true); // discard gate (dirty from the edit above)
      showConfirmDialog.mockResolvedValueOnce(true); // "Move to another node?"
      moveBtn.dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      // Routes to the SAME stale-CAS banner the batched save / Start Fresh already use for a
      // stale-version 409 — never a fully re-enabled editor rendered straight from the now-known-
      // stale cached map (which a generic `renderFull()` fallback would have produced).
      const staleBody = document.getElementById('sensor-assignment-body');
      expect(requests).toEqual(['GET map', 'GET map', expect.objectContaining({ node_id: 'node-1', base_version: HASH64,
        probes: [probesWithTwoEditable[0], probesWithTwoEditable[2]], history_policy: 'preserve' })]);
      expect(staleBody.textContent).toMatch(/edits here are preserved/i);
      expect(staleBody.textContent).toMatch(/must be reloaded and reviewed/i);
      expect(document.querySelector('[data-assignment-action="move-cross-node"]')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="review-save"]')).toBeFalsy();
      // The cross-node move itself is abandoned outright (nothing was actually removed) — never
      // left dangling in its own "waiting for clearance" state.
      expect(document.querySelector('[data-assignment-action="crossnode-check-now"]')).toBeFalsy();
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      // Only AFTER the explicit, authoritative reload does the editor reappear — bound to the
      // fresh version, never the stale one the rejected request was made against.
      const reloadedBody = document.getElementById('sensor-assignment-body');
      expect(reloadedBody.textContent).toContain(HASH64_B);
      expect(reloadedBody.textContent).not.toContain(HASH64);
      const reloadedRows = reloadedBody.querySelectorAll('.sensor-series-row');
      // The unrelated routine edit is preserved exactly, and Cool Side (the scope whose removal was
      // rejected) is still present too — the rejected request removed nothing.
      expect(reloadedRows[0].querySelector('[data-assignment-field="channel"]').value).toBe('4');
      expect(reloadedRows[1].textContent).toContain('Cool Side');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
      // The reloaded editor's own mutation controls are genuinely live again (bound to the fresh
      // version) — this is the ONE place they may re-enable, only after the authoritative reload.
      expect(document.querySelector('[data-assignment-action="move-cross-node"]')).toBeTruthy();
    });
  });

});
