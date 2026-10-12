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

function resolvedHistoryExistsResponse(options) {
  const requested = JSON.parse(options?.body || '{}')?.probes || [];
  return jsonResponse({ probes: (Array.isArray(requested) ? requested : []).map(p => ({ ...p, has_history: false, last: null })) });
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
        getActiveTerrarium: () => ({ has_sensors: true }),
        getTerrariumName: () => 'Primary Enclosure'
      },
      actions: {}
    });
    initSettingsState({ deps: { showToast, showConfirmDialog, escapeHtml }, actions: {} });
    setupSensorAssignment();
  });

  afterEach(() => {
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
      const row = editableRows(document.getElementById('sensor-assignment-body'))[0];
      setRowFields(row, { label: 'Still Dirty' });
      showConfirmDialog.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      row.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(editableRows(document.getElementById('sensor-assignment-body'))[0].querySelector('[data-assignment-field="label"]').value).toBe('Still Dirty');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    });

    it('renders the explicitly discarded active draft before a failed source-removal request', async () => {
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') return jsonResponse({ code: 'REMOVE_FAILED' }, { ok: false, status: 500 });
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);
      await loadSensorAssignment(); await selectNode('node-1');
      const row = editableRows(document.getElementById('sensor-assignment-body'))[0];
      setRowFields(row, { label: 'Discard Me' });
      showConfirmDialog.mockResolvedValueOnce(true).mockResolvedValueOnce(true);
      row.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(editableRows(document.getElementById('sensor-assignment-body'))[0].querySelector('[data-assignment-field="label"]').value).toBe('Warm Side');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
      expect(showToast).toHaveBeenCalledWith('REMOVE_FAILED', 'error');
    });

    it('stops with a truthful conflict (never "unassigned everywhere") when the moved scope reappears on a different node', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount <= 1) return jsonResponse([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]);
          // Source cleared, but the scope has reappeared on node-2 (a genuine conflict).
          return jsonResponse([
            { node_id: 'node-1', node_version: HASH64, probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null },
            { node_id: 'node-2', node_version: HASH64_B, probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }], unresolved_operation: null }
          ]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      const body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/already assigned on node/i);
      expect(body.textContent).toContain('node-2');
      expect(body.textContent).not.toMatch(/is now unassigned everywhere/i);
      expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="crossnode-check-now"]')).toBeTruthy();
    });

    it('the conflict\u2019s own "Check again" is never a dead end: it re-arms and re-polls, staying truthful while the conflict persists and opening the destination step once it genuinely resolves', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]);
          if (mapCallCount === 2) {
            // Automatic check right after the removal: source cleared, but already conflicting.
            return jsonResponse([
              { node_id: 'node-1', node_version: HASH64, probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null },
              { node_id: 'node-2', node_version: HASH64_B, probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }], unresolved_operation: null }
            ]);
          }
          if (mapCallCount === 3) {
            // First "Check again": the conflict is REPEATED — must render truthfully again, not
            // clear or fabricate progress.
            return jsonResponse([
              { node_id: 'node-1', node_version: HASH64, probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null },
              { node_id: 'node-2', node_version: HASH64_B, probes: [{ channel: 0, terrarium: 'primary', label: 'Warm Side' }], unresolved_operation: null }
            ]);
          }
          // Second "Check again": the conflict has genuinely resolved (scope gone everywhere,
          // nothing unresolved) — the destination step opens.
          return jsonResponse([
            { node_id: 'node-1', node_version: HASH64, probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }], unresolved_operation: null },
            { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
          ]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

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
      document.querySelector('[data-assignment-action="crossnode-check-now"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).not.toMatch(/already assigned on node/i);
      expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]')).toBeTruthy();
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
          return Promise.resolve({ ok: true, json: () => Promise.resolve([nodeMap(), { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]) });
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
      let mapCallCount = 0;
      const probesWithTwoEditable = [
        { channel: 0, terrarium: 'primary', label: 'Warm Side' },
        { channel: 2, terrarium: 'primary', label: 'Cool Side' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ];
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          // The removal request itself is rejected as stale — nothing was actually removed.
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          // The reloaded authoritative map still has both probes — only the version advanced.
          return jsonResponse([
            nodeMap({ probes: probesWithTwoEditable, node_version: mapCallCount === 1 ? HASH64 : HASH64_B }),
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
      const rows = editableRows(body);
      // An unrelated, still-in-progress routine edit on a DIFFERENT row than the one being moved —
      // must survive the stale-409 exactly, never rebased onto the clean/active map.
      setRowFields(rows[0], { label: 'Unrelated Routine Edit' }); // Warm Side
      const moveBtn = rows[1].querySelector('[data-assignment-action="move-cross-node"]'); // Cool Side
      showConfirmDialog.mockResolvedValueOnce(true); // discard gate (dirty from the edit above)
      showConfirmDialog.mockResolvedValueOnce(true); // "Move to another node?"
      moveBtn.dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      // Routes to the SAME stale-CAS banner the batched save / Start Fresh already use for a
      // stale-version 409 — never a fully re-enabled editor rendered straight from the now-known-
      // stale cached map (which a generic `renderFull()` fallback would have produced).
      const staleBody = document.getElementById('sensor-assignment-body');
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
      const reloadedRows = editableRows(reloadedBody);
      const labels = reloadedRows.map(r => r.querySelector('[data-assignment-field="label"]').value);
      // The unrelated routine edit is preserved exactly, and Cool Side (the scope whose removal was
      // rejected) is still present too — the rejected request removed nothing.
      expect(labels).toContain('Unrelated Routine Edit');
      expect(labels).toContain('Cool Side');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
      // The reloaded editor's own mutation controls are genuinely live again (bound to the fresh
      // version) — this is the ONE place they may re-enable, only after the authoritative reload.
      expect(document.querySelector('[data-assignment-action="move-cross-node"]')).toBeTruthy();
    });
  });

});
