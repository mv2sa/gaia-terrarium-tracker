import { beforeEach, describe, expect, it, vi } from 'vitest';
import { appState, createAppContext, createInitialAppState } from '../../public/app/app-state.js';
import {
  CONFIG_CACHE_TTL_MS,
  cachedConfigForTerrarium,
  bindTerrariumManagerControls,
  fetchConfig,
  fetchTerrariums,
  init,
  populateSwitcher,
  switchActiveTerrarium
} from '../../public/app/features/terrarium-manager/index.js';

function resetAppState() {
  const next = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
  Object.assign(appState, next);
}

describe('terrarium manager feature', () => {
  beforeEach(() => {
    resetAppState();
    document.body.innerHTML = `
      <div class="terrarium-switcher-shell">
        <button id="terrarium-picker-trigger" type="button" aria-expanded="false"></button>
        <select id="terrarium-switcher"></select>
      </div>
        <div id="terrarium-picker-panel" hidden>
          <div id="terrarium-picker-list"></div>
        </div>
      <span class="terrarium-switcher-label"></span>
      <span id="terrarium-logo-name"></span>
      <span class="logo-emoji"></span>
      <select id="processing-mode"><option value="on_demand">On demand</option></select>
      <select id="temperature-unit"><option value="c">C</option></select>
      <p id="config-form-status" hidden></p>
      <input id="batch-hour">
      <input id="report-hour">
      <textarea id="upload-instructions"></textarea>
      <input id="require-sighting-confirmation" type="checkbox">
      <select id="sighting-profile"><option value="auto">Auto</option><option value="strict">Strict</option></select>
    `;
  });

  function config(overrides = {}) {
    return {
      processingMode: 'on_demand',
      temperatureUnit: 'c',
      batchHour: 20,
      dailyReportHour: 21,
      uploadInstructions: '',
      requireSightingConfirmation: true,
      sightingProfile: 'auto',
      ...overrides
    };
  }

  function initConfigContext({ activeTab = 'tab-report' } = {}) {
    const actions = {
      fetchData: vi.fn(),
      fetchLastSighting: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      loadTrends: vi.fn(),
      loadDiagnostics: vi.fn(),
      loadBaseline: vi.fn(),
      loadSensorAssignment: vi.fn(),
      checkRenderStatus: vi.fn()
    };
    const deps = {
      document,
      escapeHtml: value => String(value ?? ''),
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
      syncStateToUrl: vi.fn(),
      getActiveTabId: vi.fn(() => activeTab),
      captureSettingsContext: vi.fn(() => ({ terrarium: appState.activeTerrarium })),
      settingsContextIsCurrent: vi.fn(ctx => ctx.terrarium === appState.activeTerrarium),
      hasPendingSettingsWrite: vi.fn(() => false),
      temperatureUnit: vi.fn(() => document.getElementById('temperature-unit')?.value || 'c'),
      updateTargetTemperatureControls: vi.fn(),
      refreshUnitSensitiveBaselineDisplays: vi.fn(),
      applySightingConfirmationRequirement: vi.fn()
    };
    init(createAppContext({ state: appState, deps, actions }));
    return { actions, deps };
  }

  it('switches terrariums and refreshes downstream feature actions through the seam', async () => {
    appState.demoModeActive = false;
    appState.activeTerrarium = 'gaia';
    appState.defaultTerrarium = 'gaia';
    appState.terrariumsRegistry = [
      { id: 'gaia', name: 'Gaia', resident: 'Picasso', theme: 'tropical', has_camera: true, has_sensors: true },
      { id: 'terra', name: 'Terra', resident: 'Fern', theme: 'wetlands', has_camera: true, has_sensors: true }
    ];

    const deps = {
      document,
      escapeHtml: value => String(value ?? ''),
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
      syncStateToUrl: vi.fn(),
      getActiveTabId: vi.fn(() => 'tab-timeline'),
      captureSettingsContext: vi.fn(() => ({ terrarium: 'terra' })),
      hasPendingSettingsWrite: vi.fn(() => true)
    };
    const actions = {
      fetchData: vi.fn(),
      fetchLastSighting: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      loadTrends: vi.fn(),
      loadDiagnostics: vi.fn(),
      loadBaseline: vi.fn(),
      loadSensorAssignment: vi.fn(),
      checkRenderStatus: vi.fn()
    };
    init(createAppContext({ state: appState, deps, actions }));

    populateSwitcher(appState.activeTerrarium);
    await expect(switchActiveTerrarium('terra')).resolves.toBe(true);

    expect(appState.activeTerrarium).toBe('terra');
    expect(appState.currentConfigTerrarium).toBeNull();
    expect(document.getElementById('terrarium-switcher').value).toBe('terra');
    expect(document.getElementById('terrarium-picker-option-terra').getAttribute('aria-selected')).toBe('true');
    expect(deps.confirmDiscardSettingsChanges).toHaveBeenCalledWith({ reason: 'switch terrariums' });
    expect(deps.syncStateToUrl).toHaveBeenCalledWith(appState.selectedDate, 'tab-timeline', 'terra');
    expect(actions.fetchData).toHaveBeenCalledTimes(1);
    expect(actions.fetchLastSighting).not.toHaveBeenCalled();
    expect(actions.fetchAvailableReports).not.toHaveBeenCalled();
    expect(actions.fetchUnconfirmedSightings).not.toHaveBeenCalled();
    expect(actions.loadTrends).not.toHaveBeenCalled();
  });

  it('rejects registry failures without replacing the existing fleet state', async () => {
    appState.activeTerrarium = 'gaia';
    appState.defaultTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia', name: 'Gaia' }];
    const previousRegistry = appState.terrariumsRegistry;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      json: () => Promise.resolve({ error: 'Terrarium registry is unavailable' })
    }));

    await expect(fetchTerrariums()).rejects.toThrow('Terrarium registry is unavailable');
    expect(appState.terrariumsRegistry).toBe(previousRegistry);
    expect(appState.defaultTerrarium).toBe('gaia');
    expect(document.getElementById('terrarium-switcher').options).toHaveLength(0);
  });

  it('keeps sibling-panel listbox traversal, selection and cancellation inside feature ownership', async () => {
    const controller = new AbortController();
    appState.activeTerrarium = 'first-arbitrary';
    appState.terrariumsRegistry = [
      { id: 'first-arbitrary', name: 'Fern' }, { id: 'second-arbitrary', name: 'Woodland' },
      { id: 'third-arbitrary', name: 'Cloud forest' }
    ];
    const confirmDiscardSettingsChanges = vi.fn().mockResolvedValue(false);
    const ctx = createAppContext({ state: appState, deps: { document, confirmDiscardSettingsChanges } });
    bindTerrariumManagerControls(ctx, {}, { signal: controller.signal });
    populateSwitcher(appState.activeTerrarium);
    const trigger = document.getElementById('terrarium-picker-trigger');
    const panel = document.getElementById('terrarium-picker-panel');
    const options = [...panel.querySelectorAll('[role="option"]')];
    expect(panel.closest('.terrarium-switcher-shell')).toBeNull();
    try {
      trigger.click();
      expect(document.activeElement).toBe(options[0]);
      options[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(options[2]);
      options[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(options[0]);
      options[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(options[2]);
      options[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(options[0]);
      options[0].click();
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(trigger);
      trigger.click();
      options[1].click();
      await vi.waitFor(() => expect(panel.hidden).toBe(true));
      expect(confirmDiscardSettingsChanges).toHaveBeenCalledWith({ reason: 'switch terrariums' });
      expect(appState.activeTerrarium).toBe('first-arbitrary');
      expect(options[0].getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement).toBe(trigger);
    } finally { controller.abort(); }
  });

  it('rejects malformed successful registry payloads without clearing state', async () => {
    appState.terrariumsRegistry = [{ id: 'gaia', name: 'Gaia' }];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ terrariums: 'bad' }) }));

    await expect(fetchTerrariums()).rejects.toThrow('Terrarium registry response is invalid');
    expect(appState.terrariumsRegistry).toEqual([{ id: 'gaia', name: 'Gaia' }]);
  });

  it('keeps valid empty registry onboarding behavior', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ default_terrarium: null, terrariums: [], needs_setup: true })
    }));

    await expect(fetchTerrariums()).resolves.toEqual({ needsSetup: true });
    expect(appState.terrariumsRegistry).toEqual([]);
  });

  it('clears every enclosure config snapshot after an authoritative registry refresh', async () => {
    appState.configCacheByTerrarium.set('gaia', { config: { marker: 'old-gaia' }, fetchedAt: 100 });
    appState.configCacheByTerrarium.set('terra', { config: { marker: 'old-terra' }, fetchedAt: 100 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        default_terrarium: 'gaia',
        terrariums: [{ id: 'gaia', name: 'Gaia' }, { id: 'terra', name: 'Terra' }],
        needs_setup: false
      })
    }));

    await expect(fetchTerrariums()).resolves.toEqual({ needsSetup: false });

    expect(appState.configCacheByTerrarium.size).toBe(0);
  });

  it('shows the trusted demo fleet and refuses an enclosure outside that registry', async () => {
    appState.demoModeActive = true;
    appState.demoTerrariumId = 'demo-arcadia';
    appState.activeTerrarium = 'demo-arcadia';
    appState.defaultTerrarium = 'gaia';
    appState.terrariumsRegistry = [
      { id: 'arbitrary-workspace-enclosure', name: 'Demo woodland', role: 'animal' },
      { id: 'demo-arcadia', name: 'Arcadia', role: 'animal', demo: true }
    ];
    init(createAppContext({
      state: appState,
      deps: { document, escapeHtml: value => String(value ?? '') },
      actions: {}
    }));

    populateSwitcher('demo-arcadia');

    expect([...document.getElementById('terrarium-switcher').options].map(option => option.value))
      .toEqual(['arbitrary-workspace-enclosure', 'demo-arcadia']);
    await expect(switchActiveTerrarium('gaia')).resolves.toBe(false);
    expect(appState.activeTerrarium).toBe('demo-arcadia');
  });

  it('reuses a per-enclosure config for switch-back within one hour while every other switch action still refreshes', async () => {
    appState.activeTerrarium = 'gaia';
    appState.defaultTerrarium = 'gaia';
    appState.terrariumsRegistry = [
      { id: 'gaia', name: 'Gaia', has_camera: true },
      { id: 'terra', name: 'Terra', has_camera: true }
    ];
    appState.currentConfig = config({ uploadInstructions: 'Gaia cached' });
    appState.currentConfigTerrarium = 'gaia';
    appState.configCacheByTerrarium.set('gaia', {
      config: config({ uploadInstructions: 'Gaia cached' }),
      fetchedAt: 1_000
    });
    const { actions } = initConfigContext({ activeTab: 'tab-timeline' });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(config({ uploadInstructions: 'Terra network' })) });
    vi.stubGlobal('fetch', fetchMock);
    populateSwitcher('gaia');

    await switchActiveTerrarium('terra', { now: () => 1_000 });
    await vi.waitFor(() => expect(appState.currentConfigTerrarium).toBe('terra'));
    await switchActiveTerrarium('gaia', { now: () => 1_000 + CONFIG_CACHE_TTL_MS });
    await vi.waitFor(() => expect(appState.currentConfigTerrarium).toBe('gaia'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(appState.currentConfig.uploadInstructions).toBe('Gaia cached');
    expect(actions.fetchData).toHaveBeenCalledTimes(2);
    expect(actions.fetchLastSighting).not.toHaveBeenCalled();
    expect(actions.fetchAvailableReports).not.toHaveBeenCalled();
    expect(actions.fetchUnconfirmedSightings).not.toHaveBeenCalled();
  });

  it('misses expired and future-dated cache entries and keeps exact terrarium keys isolated', async () => {
    appState.activeTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }, { id: 'terra' }];
    initConfigContext();
    appState.configCacheByTerrarium.set('gaia', { config: config({ uploadInstructions: 'Gaia' }), fetchedAt: 10_000 });
    appState.configCacheByTerrarium.set('terra', { config: config({ uploadInstructions: 'Terra' }), fetchedAt: 10_000 });

    expect(cachedConfigForTerrarium('gaia', 10_000 + CONFIG_CACHE_TTL_MS)?.uploadInstructions).toBe('Gaia');
    expect(cachedConfigForTerrarium('gaia', 10_001 + CONFIG_CACHE_TTL_MS)).toBeNull();
    expect(cachedConfigForTerrarium('gaia', 9_999)).toBeNull();
    expect(cachedConfigForTerrarium('terra', 10_001)?.uploadInstructions).toBe('Terra');
    expect(cachedConfigForTerrarium('unknown', 10_001)).toBeNull();
  });

  it('does not restart the TTL when a saved in-memory config is synchronized on switch', async () => {
    appState.activeTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }, { id: 'terra' }];
    appState.currentConfigTerrarium = 'gaia';
    appState.currentConfig = config({ uploadInstructions: 'Saved after load' });
    appState.configCacheByTerrarium.set('gaia', {
      config: config({ uploadInstructions: 'Originally loaded' }),
      fetchedAt: 1_000
    });
    initConfigContext();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(config()) }));

    await switchActiveTerrarium('terra', { now: () => 1_000 + CONFIG_CACHE_TTL_MS + 1 });

    const entry = appState.configCacheByTerrarium.get('gaia');
    expect(entry.fetchedAt).toBe(1_000);
    expect(entry.config.uploadInstructions).toBe('Saved after load');
    expect(cachedConfigForTerrarium('gaia', 1_000 + CONFIG_CACHE_TTL_MS + 1)).toBeNull();
  });

  it('invalidates the previous enclosure snapshot when switching away during a config write', async () => {
    appState.activeTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }, { id: 'terra' }];
    appState.currentConfigTerrarium = 'gaia';
    appState.currentConfig = config({ uploadInstructions: 'Pre-save' });
    appState.configCacheByTerrarium.set('gaia', {
      config: config({ uploadInstructions: 'Pre-save' }),
      fetchedAt: 1_000
    });
    const { deps } = initConfigContext();
    deps.hasPendingSettingsWrite.mockImplementation(terrariumId => terrariumId === 'gaia');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(config()) }));

    await switchActiveTerrarium('terra', { now: () => 2_000 });

    expect(appState.configCacheByTerrarium.has('gaia')).toBe(false);
  });

  it('clones cached configs on read and forces direct fetchConfig calls to replace the snapshot', async () => {
    appState.activeTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }];
    initConfigContext();
    appState.configCacheByTerrarium.set('gaia', {
      config: config({ uploadInstructions: 'Cached', nested: { value: 1 } }),
      fetchedAt: 100
    });
    const first = cachedConfigForTerrarium('gaia', 100);
    first.nested.value = 99;
    expect(cachedConfigForTerrarium('gaia', 100).nested.value).toBe(1);

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(config({ uploadInstructions: 'Fresh' })) });
    vi.stubGlobal('fetch', fetchMock);
    await fetchConfig({ now: () => 200 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(appState.currentConfig.uploadInstructions).toBe('Fresh');
    appState.currentConfig.uploadInstructions = 'Edited in memory';
    expect(cachedConfigForTerrarium('gaia', 200).uploadInstructions).toBe('Fresh');
  });

  it('does not cache failed config reads or apply a response after the active terrarium changes', async () => {
    appState.activeTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }, { id: 'terra' }];
    const { deps } = initConfigContext();
    const showToast = vi.fn();
    deps.showToast = showToast;
    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const staleLoad = fetchConfig({ now: () => 300 });
    appState.activeTerrarium = 'terra';
    resolveFetch({ ok: true, json: () => Promise.resolve(config({ uploadInstructions: 'Stale Gaia' })) });
    await staleLoad;
    expect(appState.currentConfig).toBeNull();
    expect(appState.configCacheByTerrarium.has('gaia')).toBe(false);

    appState.activeTerrarium = 'gaia';
    fetchMock.mockResolvedValueOnce({ ok: false, json: () => Promise.resolve({}) });
    await fetchConfig({ now: () => 400 });
    expect(appState.configCacheByTerrarium.has('gaia')).toBe(false);
    // A background load reports inline on the form, not as a toast the keeper cannot read.
    expect(showToast).not.toHaveBeenCalled();
    const status = document.getElementById('config-form-status');
    expect(status.hidden).toBe(false);
    expect(status.textContent).toContain('Temperature unit could not be loaded');
  });

  it('does not let an older same-enclosure response overwrite or re-cache a newer config', async () => {
    appState.activeTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }];
    initConfigContext();
    let resolveOlder;
    let resolveNewer;
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveOlder = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNewer = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const olderLoad = fetchConfig({ now: () => 500 });
    const newerLoad = fetchConfig({ now: () => 600 });
    resolveNewer({ ok: true, json: () => Promise.resolve(config({ uploadInstructions: 'Newer' })) });
    await newerLoad;
    resolveOlder({ ok: true, json: () => Promise.resolve(config({ uploadInstructions: 'Older' })) });
    await olderLoad;

    expect(appState.currentConfig.uploadInstructions).toBe('Newer');
    expect(cachedConfigForTerrarium('gaia', 600).uploadInstructions).toBe('Newer');
    expect(appState.configCacheByTerrarium.get('gaia').fetchedAt).toBe(600);
  });
});
