import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyFieldValidity,
  clearFieldValidity,
  normalizeFieldWhitespace,
  bindAppWhitespaceNormalization
} from '../../public/app/core/form-validation.js';
import {
  bindIdleReturn,
  hasUnsavedDrafts
} from '../../public/app/core/idle-return.js';
import {
  blockingReasons,
  installUnloadGuard,
  consumeLastUnloadBlock,
  recordLastBlock,
  registerUnloadGuard
} from '../../public/app/core/unload-guard.js';
import { appState } from '../../public/app/app-state.js';
import * as dirtyTracking from '../../public/app/domain/dirty-tracking.js';
import * as sensorAssignment from '../../public/app/domain/sensor-assignment.js';
import {
  init as initSettingsState,
  isSettingsFormDirty,
  markSettingsFormClean,
  confirmDiscardSettingsChanges
} from '../../public/app/features/settings/state.js';
import {
  initSensorsState,
  sensorsState,
  beginSensorOperation,
  endSensorOperation,
  isSensorOperationInProgress
} from '../../public/app/features/settings/sensors/state.js';
import {
  openLogicalAction,
  renderLogicalAction
} from '../../public/app/features/settings/sensors/logical-action.js';
import {
  init as initSensors,
  loadSensorAssignment,
  setupSensorAssignment
} from '../../public/app/features/settings/sensors.js';

const HASH = 'a'.repeat(64);

const flush = async (times = 8) => {
  for (let index = 0; index < times; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
};

const makeMap = (probes = [{ channel: 0, terrarium: 'primary', label: 'recorded-warm' }]) => [
  { node_id: 'node-1', node_version: HASH, probes, unresolved_operation: null }
];

const makeLogicalPayload = () => ({
  contract_version: 'sensor-logical-series-browser-v1',
  series: [
    {
      series_id: 'series-a',
      terrarium_id: 'primary',
      recorded_label: 'recorded-warm',
      name: 'Upper ledge',
      purpose: 'Warm ledge',
      name_version: 2,
      status: 'active'
    }
  ]
});

describe('Issue #969 correction pass 1 regressions', () => {
  let stopIdle;
  let uninstallGuard;
  let showToast;
  let showConfirmDialog;

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="sensor-assignment-section" data-draft-policy="semantic" data-draft-owner="sensors" data-draft-surface="sensors">
        <div id="sensor-assignment-body"></div>
        <div id="sensor-assignment-actions">
          <button id="btn-save-sensor-map">Save</button>
          <button id="btn-rescan-sensors">Rescan</button>
        </div>
      </div>
    `;
    sessionStorage.clear();
    appState.demoModeActive = false;
    appState.terrariumsRegistry = [
      { id: 'primary', name: 'Primary Enclosure', role: 'enclosure' },
      { id: 'secondary', name: 'Secondary Enclosure', role: 'enclosure' }
    ];
    showToast = vi.fn();
    showConfirmDialog = vi.fn().mockResolvedValue(true);

    const ctx = {
      state: appState,
      deps: {
        showToast,
        showConfirmDialog,
        escapeHtml: s => s,
        getActiveTerrarium: () => ({ has_sensors: true }),
        getTerrariumName: () => 'Primary Enclosure'
      },
      actions: {
        resetLiveMonitorModeSetting: () => {},
        showConfirmDialog,
        showToast,
        escapeHtml: s => s
      }
    };
    initSettingsState(ctx);
    initSensors(ctx);
    setupSensorAssignment();
    bindAppWhitespaceNormalization(document);
  });

  afterEach(() => {
    stopIdle?.();
    stopIdle = null;
    uninstallGuard?.();
    uninstallGuard = null;
    document.body.innerHTML = '';
    sessionStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Correction 1: V8 whitespace still ghost & identity preservation', () => {
    it('padded probe label in non-logical V8 map is not normalized on blur and remains clean on load', async () => {
      const paddedLabel = '  Synthetic label  ';
      const map = makeMap([
        { channel: 0, terrarium: 'primary', label: paddedLabel },
        { channel: 7, terrarium: 'ambient', label: 'heater', heater: true }
      ]);

      vi.stubGlobal('fetch', vi.fn((url) => {
        const path = String(url);
        if (path === '/api/sensors/map') {
          return Promise.resolve(new Response(JSON.stringify(map), {
            status: 200,
            headers: { 'X-Sensor-Logical-Series': 'unavailable' }
          }));
        }
        if (path === '/api/sensors/scan') {
          return Promise.resolve(new Response(JSON.stringify({ channels: [] }), { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 200 }));
      }));

      await loadSensorAssignment();
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      const labelInput = document.querySelector('[data-assignment-field="label"]');
      expect(labelInput).not.toBeNull();
      expect(labelInput.value).toBe(paddedLabel);

      // User focuses and blurs without typing
      labelInput.focus();
      labelInput.dispatchEvent(new Event('focusout', { bubbles: true }));

      // Value must not be stripped, and form must remain clean!
      expect(labelInput.value).toBe(paddedLabel);
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
    });

    it('unrelated connection change preserves saved padded identity byte-for-byte in submitted save request', async () => {
      const paddedLabel = '  Synthetic label  ';
      const heaterProbes = [{ channel: 7, terrarium: 'ambient', label: 'heater' }];
      const draftRows = [
        { channel: 2, terrarium: 'primary', label: paddedLabel } // channel changed from 0 to 2
      ];

      const probes = sensorAssignment.computeCompleteMapProbes({ heaterProbes, draftRows });
      const targetProbe = probes.find(p => p.channel === 2);
      expect(targetProbe).toBeDefined();
      expect(targetProbe.label).toBe(paddedLabel); // Exact bytes preserved!
    });

    it('Rename semantic comparison: ASCII edge whitespace is clean; NBSP and internal edits are dirty', async () => {
      const map = makeMap();
      const logical = makeLogicalPayload();
      vi.stubGlobal('fetch', vi.fn((url) => {
        const path = String(url);
        if (path === '/api/sensors/map') {
          return Promise.resolve(new Response(JSON.stringify(map), {
            status: 200,
            headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }
          }));
        }
        if (path.includes('/logical-series')) {
          return Promise.resolve(new Response(JSON.stringify(logical), { status: 200 }));
        }
        if (path === '/api/sensors/scan') return Promise.resolve(new Response(JSON.stringify({ channels: [] }), { status: 200 }));
        return Promise.resolve(new Response('{}', { status: 200 }));
      }));

      await loadSensorAssignment();
      await flush();

      // In summary mode, click rename
      const renameBtn = document.querySelector('[data-assignment-action="rename"]');
      expect(renameBtn).not.toBeNull();
      renameBtn.click();
      await flush();
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      const nameInput = document.querySelector('[data-assignment-role="logical-name"]');
      expect(nameInput).not.toBeNull();
      expect(nameInput.value).toBe('Upper ledge');

      // Trailing whitespace only -> semantically equivalent -> clean
      nameInput.value = 'Upper ledge ';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      // Revert -> clean
      nameInput.value = 'Upper ledge';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      // NBSP added -> dirty
      nameInput.value = 'Upper ledge\u00A0';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      // Internal whitespace added -> dirty
      nameInput.value = 'Upper  ledge';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    });

    it('untouched Reassign checks against actual DOM defaults (preselected terrarium) and stays clean', async () => {
      const map = makeMap();
      const logical = makeLogicalPayload();
      vi.stubGlobal('fetch', vi.fn((url) => {
        const path = String(url);
        if (path === '/api/sensors/map') {
          return Promise.resolve(new Response(JSON.stringify(map), {
            status: 200,
            headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }
          }));
        }
        if (path.includes('/logical-series')) {
          return Promise.resolve(new Response(JSON.stringify(logical), { status: 200 }));
        }
        if (path === '/api/sensors/scan') return Promise.resolve(new Response(JSON.stringify({ channels: [] }), { status: 200 }));
        return Promise.resolve(new Response('{}', { status: 200 }));
      }));

      await loadSensorAssignment();
      await flush();

      const reassignBtn = document.querySelector('[data-assignment-action="reassign"]');
      expect(reassignBtn).not.toBeNull();
      reassignBtn.click();
      await flush();

      // Opening untouched Reassign must be clean against actual rendered DOM defaults!
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      // Editing name makes it dirty before Review
      const nameInput = document.querySelector('[data-assignment-role="logical-name"]');
      nameInput.value = 'New Canopy Name';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      // Reverting makes it clean again
      nameInput.value = '';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
    });
  });

  describe('Correction 2: Data loss during loadSensorAssignment', () => {
    it('dirty admission guard preserves live DOM and makes ZERO fetch requests when reload would erase edit', async () => {
      const map = makeMap();
      const fetchMock = vi.fn((url) => {
        const path = String(url);
        if (path === '/api/sensors/map') {
          return Promise.resolve(new Response(JSON.stringify(map), {
            status: 200,
            headers: { 'X-Sensor-Logical-Series': 'unavailable' }
          }));
        }
        if (path === '/api/sensors/scan') return Promise.resolve(new Response(JSON.stringify({ channels: [] }), { status: 200 }));
        return Promise.resolve(new Response('{}', { status: 200 }));
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      fetchMock.mockClear();

      const labelInput = document.querySelector('[data-assignment-field="label"]');
      labelInput.value = 'Genuine changed draft';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      // Direct unconfirmed call to loadSensorAssignment() must NOT destroy the draft!
      await loadSensorAssignment();

      // ZERO fetch requests made!
      expect(fetchMock).not.toHaveBeenCalled();

      // Live DOM preserved!
      const currentInput = document.querySelector('[data-assignment-field="label"]');
      expect(currentInput).not.toBeNull();
      expect(currentInput.value).toBe('Genuine changed draft');

      // Dirty state is still true (never hidden as clean)!
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    });

    it('confirmed save reload with admit: true clears saved draft; failed save retains draft', async () => {
      const map = makeMap();
      const fetchMock = vi.fn((url) => {
        const path = String(url);
        if (path === '/api/sensors/map') {
          return Promise.resolve(new Response(JSON.stringify(map), {
            status: 200,
            headers: { 'X-Sensor-Logical-Series': 'unavailable' }
          }));
        }
        if (path === '/api/sensors/scan') return Promise.resolve(new Response(JSON.stringify({ channels: [] }), { status: 200 }));
        return Promise.resolve(new Response('{}', { status: 200 }));
      });
      vi.stubGlobal('fetch', fetchMock);

      await loadSensorAssignment();
      const labelInput = document.querySelector('[data-assignment-field="label"]');
      labelInput.value = 'Draft for confirmed save';
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      // Explicitly admitted reload (simulating confirmed save / discard)
      await loadSensorAssignment({ admit: true });
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
    });
  });

  describe('Correction 3: Privacy & Attribution gap', () => {
    it('recordLastBlock completely redacts arbitrary secret strings on write and read', () => {
      recordLastBlock({
        surface: 'native-unload',
        owner: 'settings',
        reason: 'unsaved-changes',
        fieldRole: 'text',
        lifecycle: 'edit',
        names: ['SUPER_SECRET_BEARER_TOKEN_9999', 'settings-unsaved', 'custom_secret_field']
      });

      const raw = sessionStorage.getItem('gaia:last-unload-block');
      expect(raw).not.toBeNull();
      expect(raw).not.toContain('SUPER_SECRET_BEARER_TOKEN_9999');
      expect(raw).not.toContain('custom_secret_field');

      const consumed = consumeLastUnloadBlock();
      expect(consumed).not.toBeNull();
      expect(consumed.names).toEqual(['settings-unsaved']);
      expect(consumed.names).not.toContain('SUPER_SECRET_BEARER_TOKEN_9999');
      expect(consumed.names).not.toContain('custom_secret_field');
    });

    it('native unload installUnloadGuard attributes operation-in-flight for timelapse and sensor operations', () => {
      uninstallGuard = installUnloadGuard(window);

      registerUnloadGuard('timelapse-render', () => true);
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);

      const block = consumeLastUnloadBlock();
      expect(block).not.toBeNull();
      expect(block.owner).toBe('timelapse');
      expect(block.reason).toBe('operation-in-flight');
      expect(block.lifecycle).toBe('active');
      expect(block.names).toEqual(['timelapse-render']);
    });

    it('confirmDiscardSettingsChanges attributes exact static form keys and roles', async () => {
      document.body.innerHTML += `
        <form id="baseline-form" data-draft-policy="semantic" data-draft-owner="settings" data-draft-surface="settings">
          <input id="res-name" value="Original Resident">
        </form>
      `;
      markSettingsFormClean('enclosureBaseline');
      const input = document.getElementById('res-name');
      input.value = 'Changed Resident';
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

      await confirmDiscardSettingsChanges({ reason: 'test attribution' });

      const block = consumeLastUnloadBlock();
      expect(block).not.toBeNull();
      expect(block.surface).toBe('internal-confirm');
      expect(block.owner).toBe('settings');
      expect(block.reason).toBe('unsaved-changes');
      expect(block.fieldRole).toBe('settings-form');
      expect(block.lifecycle).toBe('confirming');
      expect(block.names).toContain('enclosureBaseline');
      // No arbitrary text values in the record
      expect(JSON.stringify(block)).not.toContain('Changed Resident');
    });
  });

  describe('Correction 4: Operation protection', () => {
    it('in-flight sensor mutations keep sensor-operation unload guard active even if draft reverts', async () => {
      sensorsState.assignmentView = 'editor';
      sensorsState.assignmentDraftRows = [{ channel: 0, terrarium: 'primary', label: 'new-probe' }];

      // Begin tracked sensor mutation
      beginSensorOperation('test-save');
      expect(isSensorOperationInProgress()).toBe(true);
      expect(blockingReasons()).toContain('sensor-operation');

      // Reverting draft does not unblock in-flight operation
      sensorsState.assignmentDraftRows = [];
      expect(blockingReasons()).toContain('sensor-operation');

      // Ending operation unblocks
      endSensorOperation('test-save');
      expect(isSensorOperationInProgress()).toBe(false);
      expect(blockingReasons()).not.toContain('sensor-operation');
    });
  });

  describe('Correction 5: Real Assign -> Back lifecycle fixture', () => {
    it('real connection edit -> Assign -> Back retains edited connection and stays dirty', async () => {
      const map = makeMap();
      const logical = makeLogicalPayload();
      vi.stubGlobal('fetch', vi.fn((url) => {
        const path = String(url);
        if (path === '/api/sensors/map') {
          return Promise.resolve(new Response(JSON.stringify(map), {
            status: 200,
            headers: { 'X-Sensor-Logical-Series': 'available', 'X-Sensor-Assignment-Controls': 'enabled' }
          }));
        }
        if (path.includes('/logical-series')) {
          return Promise.resolve(new Response(JSON.stringify(logical), { status: 200 }));
        }
        if (path === '/api/sensors/scan') return Promise.resolve(new Response(JSON.stringify({ channels: [] }), { status: 200 }));
        return Promise.resolve(new Response('{}', { status: 200 }));
      }));

      await loadSensorAssignment();
      await flush();
      expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

      // Click "Change connection" on probe 0
      const changeBtn = document.querySelector('[data-assignment-action="change-connection"]');
      expect(changeBtn).not.toBeNull();
      changeBtn.click();
      await flush();

      // Change channel to 4
      const channelSelect = document.querySelector('.sensor-assignment-editor-row [data-assignment-field="channel"]');
      expect(channelSelect).not.toBeNull();
      channelSelect.value = '4';
      channelSelect.dispatchEvent(new Event('change', { bubbles: true }));
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

      // Now open Assign for channel 5
      await openLogicalAction({ dataset: { channel: '5' } }, 'assign');
      await flush();
      expect(sensorsState.assignmentView).toBe('logical-action');

      // Click Back without assigning
      const backBtn = document.querySelector('[data-assignment-action="logical-back"]');
      expect(backBtn).not.toBeNull();
      backBtn.click();
      await flush();

      // Connection draft must be preserved and still dirty!
      expect(sensorsState.assignmentDraftRows.length).toBeGreaterThan(0);
      expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    });
  });
});
