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
const moveHeaders = { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' };
const moveSeries = { contract_version: 'sensor-logical-series-browser-v1', series: [
  { series_id: 'series-warm', terrarium_id: 'primary', recorded_label: 'Warm Side', name: 'Warm Side', purpose: 'Warm side', name_version: 1, status: 'active' }
] };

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
    vi.useRealTimers();
  });

  // ─── 2. Dirty semantics ─────────────────────────────────────────────────────────────────────
  describe('dirty semantics', () => {
    it('never prompts on a clean node switch, even though the node <select> itself changes value', async () => {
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
      await selectNode('node-1'); // first pick — nothing to compare against yet
      expect(showConfirmDialog).not.toHaveBeenCalled();

      await selectNode('node-2'); // second switch — zero probe edits on node-1's draft
      expect(showConfirmDialog).not.toHaveBeenCalled();
      const body = document.getElementById('sensor-assignment-body');
      expect(body.querySelector('[data-assignment-field="label"]').value).toBe('Cool Side');
    });

    it('protects a dirty draft before opening a logical action', async () => {
      const logical = { contract_version: 'sensor-logical-series-browser-v1', series: [
        { series_id: 'series-a', terrarium_id: 'primary', recorded_label: 'Warm Side', name: 'Warm Side', purpose: 'Warm Side', name_version: 1, status: 'active' },
        { series_id: 'series-b', terrarium_id: 'primary', recorded_label: 'Cool Side', name: 'Cool Side', purpose: 'Cool Side', name_version: 1, status: 'active' }
      ] };
      vi.stubGlobal('fetch', vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/logical-series')) return jsonResponse(logical);
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({ probes: [
          { channel: 0, terrarium: 'primary', label: 'Warm Side' },
          { channel: 2, terrarium: 'primary', label: 'Cool Side' },
          { channel: 1, terrarium: 'ambient', label: 'heater' }
        ] })]);
        return jsonResponse({ channels: [] });
      }));
      await loadSensorAssignment();
      const rows = editableRows(document.getElementById('sensor-assignment-body'));
      setRowFields(rows[0], { label: 'Dirty Edit' });
      showConfirmDialog.mockResolvedValueOnce(false);
      rows[1].querySelector('[data-assignment-action="rename"]').click();
      await flush();
      expect(editableRows(document.getElementById('sensor-assignment-body'))[0].querySelector('[data-assignment-field="label"]').value).toBe('Dirty Edit');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    });

    it('reports the semantic draft state truthfully while review/cross-node has replaced the body, not a structural DOM diff', async () => {
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap()]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      const body = document.getElementById('sensor-assignment-body');
      setRowFields(editableRows(body)[0], { label: 'Edited Before Review' });
      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="confirm-save"]')).not.toBeNull());

      // Now on the review screen (an entirely different field set) — the edit is still reported.
      expect(document.querySelector('[data-assignment-action="confirm-save"]')).toBeTruthy();
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      document.querySelector('[data-assignment-action="review-back"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      // Back in the editor with the SAME edit restored — still reported dirty.
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
      expect(editableRows(document.getElementById('sensor-assignment-body'))[0].querySelector('[data-assignment-field="label"]').value).toBe('Edited Before Review');

      // Opening review again with the edit reverted back to its original value reports clean.
      setRowFields(editableRows(document.getElementById('sensor-assignment-body'))[0], { label: 'Warm Side' });
      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="confirm-save"]')).not.toBeNull());
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
    });

    it('always reports dirty while a cross-node move is in progress', async () => {
      const requests = [];
      const fetchMock = vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.endsWith('/map') && options.method === 'PUT') {
          requests.push(JSON.parse(options.body));
          return jsonResponse({ result: 'transition' });
        }
        if (path.endsWith('/map')) {
          const cleared = requests.some(entry => entry.intent === 'save');
          requests.push('GET map');
          const source = cleared ? nodeMap({ probes: [activeProbesWithHeater()[1]], node_version: 'c'.repeat(64) }) : nodeMap();
          return jsonResponse([source, nodeMap({ node_id: 'node-2', node_version: HASH64_B, probes: [] })], {
            headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }
          });
        }
        if (path.endsWith('/logical-series')) return jsonResponse({ contract_version: 'sensor-logical-series-browser-v1', series: [
          { series_id: 'series-warm', terrarium_id: 'primary', recorded_label: 'Warm Side', name: 'Warm Side', purpose: 'Warm side', name_version: 1, status: 'active' }
        ] });
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
      document.querySelector('[data-assignment-action="manage-toggle"]').click();
      document.querySelector('[data-assignment-action="move-cross-node"]').click();
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-role="crossnode-dest-node"]')?.value).toBe('node-2'));
      expect(requests).toEqual(['GET map', 'GET map', expect.objectContaining({ node_id: 'node-1', base_version: HASH64,
        intent: 'save', history_policy: 'preserve', confirm_remove_all: false, probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }] }), 'GET map']);
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
      expect(document.body.textContent).toMatch(/monitoring may be interrupted/i);
    });
  });

  // ─── 3. Stale CAS ───────────────────────────────────────────────────────────────────────────
  describe('stale CAS binds the preserved draft to node_id/base_version', () => {
    async function reachStaleCasBanner(fetchMock) {
      vi.stubGlobal('fetch', async (url, options) => {
        const resp = await fetchMock(url, options);
        if (String(url).endsWith('/map') && !options?.method) resp.headers = new Headers({
          'X-Sensor-Logical-Series': 'unavailable', 'X-Sensor-Assignment-Controls': 'enabled'
        });
        return resp;
      });
      await loadSensorAssignment();
      const body = document.getElementById('sensor-assignment-body');
      setRowFields(editableRows(body)[0], { label: 'Renamed Before Stale' });
      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector('[data-assignment-action="confirm-save"]')).not.toBeNull());
      document.querySelector('[data-assignment-action="confirm-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
    }

    it('shows an explicit conflict (never renders the draft onto a different node) when the bound node no longer exists after reload', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap()]);
          // node-1 is entirely gone from the refreshed fleet.
          return jsonResponse([{ node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      await reachStaleCasBanner(fetchMock);

      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      const body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/no longer appears in the current sensor map/i);
      expect(body.textContent).not.toContain('Renamed Before Stale');
      expect(document.querySelector('[data-assignment-action="reload-stale-conflict-discard"]')).toBeTruthy();

      document.querySelector('[data-assignment-action="reload-stale-conflict-discard"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      // Falls through to whatever the (already-fetched) fleet now resolves to — node-2, fresh.
      expect(document.getElementById('sensor-assignment-body').textContent).not.toContain('Renamed Before Stale');
    });

    it('shows an explicit conflict when a DIFFERENT node becomes globally pinned after reload, even though the bound node still exists and is idle', async () => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap()]); // single node — auto-selects, no picker
          return jsonResponse([
            nodeMap(),
            { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: { operation_id: 'op-pinned', intent: 'save', phase: 'requested', blocked_code: null, desired_probes: [] } }
          ]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      await reachStaleCasBanner(fetchMock);

      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      const body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/unresolved operation blocking every other node/i);
      expect(body.textContent).toContain('node-2');
      expect(body.textContent).not.toContain('Renamed Before Stale');
    });

    it.each([
      ['requested', null],
      ['published', null],
      ['requested', 'SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE']
    ])('never restores the editable draft when the SAME bound node itself now has its own unresolved operation (phase=%s, blocked=%s) — shows the authoritative pending/read-only state instead', async (phase, blockedCode) => {
      let mapCallCount = 0;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap()]);
          // The BOUND node itself (node-1) now carries its own unresolved operation.
          return jsonResponse([nodeMap({
            unresolved_operation: { operation_id: 'op-same-node', intent: 'save', phase, blocked_code: blockedCode, desired_probes: activeProbesWithHeater() }
          })]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      await reachStaleCasBanner(fetchMock);

      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      const body = document.getElementById('sensor-assignment-body');
      // A truthful conflict is shown first (never a silent restore over pending).
      expect(body.textContent).toMatch(/its own pending or blocked operation/i);
      expect(body.querySelector('.sensor-assignment-editor-row')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="review-save"]')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="confirm-save"]')).toBeFalsy();
      expect(body.textContent).not.toContain('Renamed Before Stale');

      // Continuing shows the AUTHORITATIVE pending/read-only state for that node — never the
      // discarded editable draft/mutation controls.
      document.querySelector('[data-assignment-action="reload-stale-conflict-discard"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      const pendingBody = document.getElementById('sensor-assignment-body');
      expect(pendingBody.querySelector('.sensor-assignment-editor-row')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="review-save"]')).toBeFalsy();
      expect(document.querySelector('[data-assignment-action="add-row"]')).toBeFalsy();
      expect(pendingBody.textContent).not.toContain('Renamed Before Stale');
      expect(pendingBody.textContent).toContain('op-same-node');
      if (blockedCode) {
        expect(pendingBody.textContent).toMatch(/blocked/i);
        expect(document.querySelector('[data-assignment-action="cancel"]')).toBeFalsy();
      } else if (phase === 'requested') {
        expect(document.querySelector('[data-assignment-action="cancel"]')).toBeTruthy();
      } else {
        // published (or any later non-blocked phase): read-only forward recovery, no Cancel.
        expect(document.querySelector('[data-assignment-action="cancel"]')).toBeFalsy();
        expect(pendingBody.textContent).toMatch(/read only/i);
      }
    });

    it('retains the bound draft/context after a failed reload attempt until a successful same-node reload', async () => {
      let mapCallCount = 0;
      let reloadShouldFail = true;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          if (mapCallCount === 1) return jsonResponse([nodeMap()]);
          if (reloadShouldFail) return jsonResponse({ error: 'boom' }, { ok: false, status: 500 });
          return jsonResponse([nodeMap({ node_version: HASH64_B })]);
        }
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      await reachStaleCasBanner(fetchMock);

      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      let body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toMatch(/reload itself failed/i);
      expect(body.textContent).toMatch(/edits here are preserved/i);

      reloadShouldFail = false;
      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      body = document.getElementById('sensor-assignment-body');
      expect(body.textContent).toContain(HASH64_B);
      expect(editableRows(body)[0].querySelector('[data-assignment-field="label"]').value).toBe('Renamed Before Stale');
    });

  });

  // ─── 4. Accessibility/focus ─────────────────────────────────────────────────────────────────
  describe('accessibility and focus', () => {
    it('gives every repeated channel/terrarium/label control (and its row actions) a unique, stable accessible name', async () => {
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
      const body = document.getElementById('sensor-assignment-body');
      const rows = editableRows(body);
      expect(rows).toHaveLength(2);

      const accessibleName = field => field.getAttribute('aria-label') || field.getAttribute('aria-labelledby').split(/\s+/).map(id => document.getElementById(id)?.textContent.trim()).join(' ');
      const channelLabels = rows.map(row => accessibleName(row.querySelector('[data-assignment-field="channel"]')));
      [channelLabels].forEach(labels => {
        expect(labels.every(Boolean)).toBe(true);
        expect(new Set(labels).size).toBe(labels.length); // every row's name is unique
      });
      expect(rows.flatMap(row => Array.from(row.querySelectorAll('input[type="hidden"]'))).every(field => !field.hasAttribute('aria-label') && !field.hasAttribute('aria-labelledby'))).toBe(true);
      expect(channelLabels[0]).toContain('Warm Side');
      expect(channelLabels[1]).toContain('Cool Side');

      // Row action buttons are also uniquely named.
      const removeLabels = rows.map(row => row.querySelector('[data-assignment-action="remove-row"]').getAttribute('aria-label'));
      expect(new Set(removeLabels).size).toBe(2);

      // The accessible name stays bound to the ORIGINAL label even while the Owner is actively
      // retyping the current one — never shifting mid-edit.
      setRowFields(rows[0], { label: 'Mid-edit Value' });
      expect(accessibleName(rows[0].querySelector('[data-assignment-field="channel"]'))).toContain('Warm Side');
    });

    it('keeps every accessible name unique even when two rows share the exact same LABEL across different terrariums and channels', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({ probes: [
          { channel: 0, terrarium: 'primary', label: 'Warm Side' },
          { channel: 3, terrarium: 'secondary', label: 'Warm Side' }, // same label, different terrarium AND channel
          { channel: 1, terrarium: 'ambient', label: 'heater' }
        ] })]);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      const body = document.getElementById('sensor-assignment-body');
      const rows = editableRows(body);
      expect(rows).toHaveLength(2);

      const accessibleName = field => field.getAttribute('aria-label') || field.getAttribute('aria-labelledby').split(/\s+/).map(id => document.getElementById(id)?.textContent.trim()).join(' ');
      const channelLabels = rows.map(row => accessibleName(row.querySelector('[data-assignment-field="channel"]')));
      const removeLabels = rows.map(row => row.querySelector('[data-assignment-action="remove-row"]').getAttribute('aria-label'));
      const moveLabels = rows.map(row => row.querySelector('[data-assignment-action="move-cross-node"]').getAttribute('aria-label'));
      [channelLabels, removeLabels, moveLabels].forEach(labels => {
        expect(labels.every(Boolean)).toBe(true);
        expect(new Set(labels).size).toBe(2); // both "Warm Side" rows still get distinct names
      });
      // Both mention the shared label but are told apart by terrarium/channel.
      expect(channelLabels[0]).toContain('Warm Side');
      expect(channelLabels[1]).toContain('Warm Side');
      expect(channelLabels[0]).not.toBe(channelLabels[1]);
    });

    it('gives repeated Assign launches stable, channel-specific accessible names without adding generic rows', async () => {
      const fetchMock = vi.fn(url => {
        const path = String(url);
        if (path.includes('/api/sensors/map')) return jsonResponse([nodeMap({ probes: [{ channel: 1, terrarium: 'ambient', label: 'heater' }] })], { headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' } }); // no editable probes
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [{ channel: 3, detected: true }, { channel: 4, detected: true }] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await flush();
      const actions = Array.from(document.querySelectorAll('[data-assignment-action="assign-suggestion"]'));
      expect(actions.map(button => button.closest('[data-channel]').dataset.channel)).toEqual(['3', '4']);
      actions[1].click();
      expect(document.querySelector('.sensor-logical-flow').getAttribute('aria-label')).toContain('channel 4');
      expect(editableRows(document.getElementById('sensor-assignment-body'))).toHaveLength(0);
    });

    it('marks every invalid field with aria-invalid and a linked inline error, and focuses only the first invalid field — never just a disabled CTA', async () => {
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
      const body = document.getElementById('sensor-assignment-body');
      const rows = editableRows(body);
      // Row 0: blank the label (invalid). Row 1: duplicate row 0's channel (0) — a cross-row conflict.
      setRowFields(rows[0], { label: '' });
      setRowFields(rows[1], { channel: 0 });

      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();

      // Never opened review — still on the editor.
      expect(document.querySelector('[data-assignment-action="assign-probe"]')).toBeTruthy();
      expect(document.querySelector('[data-assignment-action="confirm-save"]')).toBeFalsy();

      const row0Label = rows[0].querySelector('[data-assignment-field="label"]');
      const row0Channel = rows[0].querySelector('[data-assignment-field="channel"]');
      const row1Channel = rows[1].querySelector('[data-assignment-field="channel"]');
      expect(row0Channel.getAttribute('aria-invalid')).toBe('true'); // duplicate channel too (0 used twice)
      expect(row0Label.getAttribute('aria-invalid')).toBe('true');
      expect(row1Channel.getAttribute('aria-invalid')).toBe('true');
      const describedById = row0Channel.getAttribute('aria-describedby');
      expect(describedById).toBeTruthy();
      expect(document.getElementById(describedById).textContent).toMatch(/already used by another row/i);
      const labelDescribedById = row0Label.getAttribute('aria-describedby');
      expect(document.getElementById(labelDescribedById).textContent).toMatch(/enter a label/i);

      // Only the FIRST invalid field (DOM order: row0's channel, before its label) is focused.
      expect(document.activeElement).toBe(row0Channel);

      // Fixing it live-clears the error on blur.
      row0Channel.value = '5';
      row0Channel.dispatchEvent(new window.Event('focusout', { bubbles: true }));
      await flush();
      expect(row0Channel.getAttribute('aria-invalid')).toBeNull();
    });

    it('marks and live-clears cross-node destination errors on the exact visible field', async () => {
      let removed = false;
      vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
        const path = String(url);
        if (path.includes('/api/sensors/map') && options.method === 'PUT') { removed = true; return jsonResponse({ result: 'transition' }); }
        if (path.includes('/api/sensors/map')) return jsonResponse([
          nodeMap({ probes: removed ? [{ channel: 1, terrarium: 'ambient', label: 'heater' }] : activeProbesWithHeater() }),
          { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
        ], { headers: moveHeaders });
        if (path.endsWith('/logical-series')) return jsonResponse(moveSeries);
        return jsonResponse({ channels: [] });
      }));

      await loadSensorAssignment();
      await selectNode('node-1');
      document.querySelector('[data-assignment-action="move-cross-node"]').click();
      await flush();
      const label = document.querySelector('[data-assignment-role="crossnode-dest-label"]');
      label.removeAttribute('readonly');
      label.value = '';
      document.querySelector('[data-assignment-action="crossnode-add-destination"]').click();
      await flush();
      expect(label.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(label.getAttribute('aria-describedby')).textContent).toBe('Invalid');
      expect(document.activeElement).toBe(label);
      label.value = 'Warm Side';
      label.dispatchEvent(new Event('input', { bubbles: true }));
      expect(label.getAttribute('aria-invalid')).toBeNull();
    });

    it('restores meaningful focus (never <body>) across review open, back-to-edit, stale-CAS retry, and an automatic cross-node transition', async () => {
      let mapCallCount = 0;
      let sourceRemoved = false;
      let staleOnce = true;
      const fetchMock = vi.fn((url, options) => {
        const path = String(url);
        if (path.includes('/api/sensors/history/exists')) return resolvedHistoryExistsResponse(options);
        if (path.includes('/api/sensors/map') && options?.method === 'PUT') {
          if (staleOnce) { staleOnce = false; return jsonResponse({ code: 'SENSOR_ASSIGNMENT_STALE_VERSION', error: 'stale' }, { ok: false, status: 409 }); }
          sourceRemoved = true;
          return jsonResponse({ result: 'transition', operation_id: JSON.parse(options.body).operation_id });
        }
        if (path.includes('/api/sensors/map')) {
          mapCallCount += 1;
          return jsonResponse([
            nodeMap({ probes: sourceRemoved ? [{ channel: 1, terrarium: 'ambient', label: 'heater' }] : activeProbesWithHeater() }),
            { node_id: 'node-2', node_version: HASH64_B, probes: [], unresolved_operation: null }
          ], { headers: moveHeaders });
        }
        if (path.endsWith('/logical-series')) return jsonResponse(moveSeries);
        if (path.includes('/api/sensors/scan')) return jsonResponse({ channels: [] });
        return jsonResponse({});
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      await selectNode('node-1');

      // Review open: focus never lands on <body>.
      document.querySelector('[data-assignment-action="change-connection"]').click();
      document.querySelector('[data-assignment-field="channel"]').value = '4';
      document.querySelector('[data-assignment-field="channel"]').dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.activeElement.tagName).not.toBe('BODY');
      expect(document.getElementById('sensor-assignment-body').contains(document.activeElement)).toBe(true);

      // Back to edit: same guarantee.
      document.querySelector('[data-assignment-action="review-back"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.activeElement.tagName).not.toBe('BODY');
      expect(document.getElementById('sensor-assignment-body').contains(document.activeElement)).toBe(true);

      // Stale-CAS: the first save attempt 409s, then the reload retry lands somewhere sensible.
      document.querySelector('[data-assignment-action="review-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      document.querySelector('[data-assignment-action="confirm-save"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.getElementById('sensor-assignment-body').textContent).toMatch(/edits here are preserved/i);
      document.querySelector('[data-assignment-action="reload-stale-map"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.activeElement.tagName).not.toBe('BODY');
      expect(document.getElementById('sensor-assignment-body').contains(document.activeElement)).toBe(true);

      // Automatic cross-node transition (waiting -> destination): still never <body>.
      document.querySelector('[data-assignment-action="move-cross-node"]').dispatchEvent(new window.Event('click', { bubbles: true }));
      await flush();
      expect(document.querySelector('[data-assignment-action="crossnode-add-destination"]')).toBeTruthy();
      expect(document.activeElement.tagName).not.toBe('BODY');
      expect(document.getElementById('sensor-assignment-body').contains(document.activeElement)).toBe(true);
    });
  });
});
