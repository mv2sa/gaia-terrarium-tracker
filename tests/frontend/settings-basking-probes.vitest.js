import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import {
  MAX_BASKING_PROBES,
  bindBaskingProbes,
  collectBaskingProbesDraft,
  initBaskingProbes,
  invalidateBaskingProbesDiscovery,
  maybeRefreshBaskingProbesDiscovery,
  populateBaskingProbes,
  refreshBaskingProbesDiscovery,
  resetBaskingProbes
} from '../../public/app/features/settings/basking-probes.js';
import {
  collectBaselineDraftForSave,
  init as initBaseline,
  loadBaseline,
  populateBaselineForm
} from '../../public/app/features/settings/baseline.js';
import {
  activateSettingsSubPage,
  init as initSettingsState,
  invalidateSettingsForms,
  isSettingsFormDirty,
  markSettingsFormClean,
  openSettingsSection,
  registerSettingsSectionExpandHook,
  notifySettingsTabHidden,
  setupSettingsCollapsibles
} from '../../public/app/features/settings/state.js';
import { init as initSettings } from '../../public/app/features/settings/index.js';
import { init as initTabs, switchTab } from '../../public/app/features/core/tab-url-controller.js';

const envFragment = readFileSync('public/html/13-tab-settings-environment-schedules-crew.html', 'utf8');
const resFragment = readFileSync('public/html/12-tab-settings-residents-hardware-camera-soil.html', 'utf8');

function jsonReply(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe('Settings basking zone probes', () => {
  let lifecycle;
  let fetchMock;
  let ctx;

  beforeEach(() => {
    lifecycle = new AbortController();
    Object.assign(appState, createInitialAppState());
    appState.activeTerrarium = 'fern';
    appState.baselineFormTerrarium = 'fern';
    appState.terrariumsRegistry = [
      { id: 'fern', name: 'Fern House', has_sensors: true },
      { id: 'moss', name: 'Moss Box', has_sensors: false }
    ];

    document.body.innerHTML = `<div class="settings-container">${resFragment}${envFragment}</div>`;
    fetchMock = vi.fn();

    ctx = {
      state: appState,
      deps: {
        document,
        fetch: fetchMock,
        apiPathForTerrarium: (path, id) => `${path}${path.includes('?') ? '&' : '?'}terrarium=${encodeURIComponent(id)}`,
        captureRequestContext: () => ({ terrarium: appState.activeTerrarium }),
        requestContextIsCurrent: reqCtx => reqCtx?.terrarium === appState.activeTerrarium,
        renderErrorState: ({ title, message }) => `<div class="error-state">${title}: ${message}</div>`,
        escapeAttr: value => String(value ?? ''),
        escapeHtml: value => String(value ?? ''),
        temperatureUnit: () => 'c',
        temperatureUnitLabel: () => '°C',
        convertTempC: value => value,
        renderResidentRoster: vi.fn(),
        renderCareProfiles: vi.fn(),
        collectResidentsForBaseline: () => ({ resident: {}, residents: [], primary_resident_id: null }),
        collectCareProfilesForBaseline: () => []
      },
      actions: {}
    };

    initSettingsState(ctx);
    initBaseline(ctx);
    initBaskingProbes(ctx);
    bindBaskingProbes(ctx, { signal: lifecycle.signal });
  });

  afterEach(() => {
    lifecycle.abort();
    resetBaskingProbes();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function setupVisibilityFixture() {
    const markup = document.getElementById('settings-basking-probes').outerHTML;
    document.body.innerHTML = `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <button class="tab-btn" data-tab="tab-overview"></button>
      <div id="tab-overview" class="tab-pane"></div>
      <div id="tab-settings" class="tab-pane active">
        <div id="settings-subpage-environmental-setup-baseline">
          <div id="settings-environment-targets" class="settings-section" data-default-expanded="true">
            <h3>Targets</h3>${markup}
          </div>
        </div>
      </div>`;
    appState.activeSettingsSubPage = 'environmental-setup';
    appState.activeSettingsSection = null;
    populateBaskingProbes({}, 'fern');
    initSettings(ctx);
    setupSettingsCollapsibles();
  }

  it('cancels on real section collapse and rediscovers on expansion', async () => {
    let resolveOld;
    let oldSignal;
    fetchMock.mockImplementationOnce((_url, { signal }) => {
      oldSignal = signal;
      return new Promise(resolve => { resolveOld = resolve; });
    }).mockResolvedValueOnce(jsonReply({ probe_series: [{ label: 'Fresh' }] }));
    setupVisibilityFixture();
    const button = document.querySelector('#settings-environment-targets button');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    button.click();
    expect(oldSignal.aborted).toBe(true);
    expect(document.getElementById('basking-probes-status').textContent).toBe('');
    resolveOld(jsonReply({ probe_series: [{ label: 'Stale' }] }));
    await Promise.resolve();
    await Promise.resolve();
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Stale');
    button.click();
    await vi.waitFor(() => expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Fresh'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/sensors/latest?format=v2&terrarium=fern');
  });

  it('cancels on subpage change and rediscovers when returning', async () => {
    let signal;
    let resolveOld;
    fetchMock.mockImplementationOnce((_url, options) => {
      signal = options.signal;
      return new Promise(resolve => { resolveOld = resolve; });
    }).mockResolvedValueOnce(jsonReply({ probe_series: [{ label: 'Returned' }] }));
    setupVisibilityFixture();
    activateSettingsSubPage('residents-care', { sectionId: null });
    expect(signal.aborted).toBe(true);
    expect(document.getElementById('basking-probes-status').textContent).toBe('');
    resolveOld(jsonReply({ probe_series: [{ label: 'Stale' }] }));
    activateSettingsSubPage('environmental-setup', { sectionId: null });
    await vi.waitFor(() => expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Returned'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Stale');
  });

  it('cancels when leaving Settings through the tab controller and rediscovers on return', async () => {
    let signal;
    let resolveOld;
    fetchMock.mockImplementationOnce((_url, options) => {
      signal = options.signal;
      return new Promise(resolve => { resolveOld = resolve; });
    }).mockResolvedValueOnce(jsonReply({ probe_series: [{ label: 'Reentered' }] }));
    setupVisibilityFixture();
    ctx.actions.notifySettingsTabHidden = vi.fn(notifySettingsTabHidden);
    initTabs(ctx);
    switchTab('tab-overview');
    expect(ctx.actions.notifySettingsTabHidden).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(true);
    expect(document.getElementById('basking-probes-status').textContent).toBe('');
    resolveOld(jsonReply({ probe_series: [{ label: 'Stale' }] }));
    switchTab('tab-settings');
    await vi.waitFor(() => expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Reentered'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Stale');
  });

  it.each(['fetch', 'json'])('discards hidden discovery after awaiting %s without a visibility hook', async stage => {
    let resolvePending;
    const pendingValue = new Promise(resolve => { resolvePending = resolve; });
    fetchMock.mockReturnValueOnce(stage === 'fetch'
      ? pendingValue
      : Promise.resolve({ ok: true, json: () => pendingValue }));
    populateBaskingProbes({}, 'fern');
    const pending = refreshBaskingProbesDiscovery('fern');
    if (stage === 'json') await Promise.resolve();
    document.getElementById('settings-basking-probes').hidden = true;
    const payload = { probe_series: [{ label: 'Hidden' }] };
    resolvePending(stage === 'fetch' ? jsonReply(payload) : payload);
    await pending;
    expect(document.getElementById('basking-probes-status').textContent).toBe('');
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Hidden');
    document.getElementById('settings-basking-probes').hidden = false;
    fetchMock.mockResolvedValueOnce(jsonReply({ probe_series: [{ label: 'Visible' }] }));
    await maybeRefreshBaskingProbesDiscovery('fern');
    expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Visible');
  });

  it('discovers non-reference v2 probes, never auto-selects by name, and shows SHT31 safety copy', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply({
      has_sensors: true,
      probe_series: [
        { recorded_label: 'Basking Spot', name: 'Basking Spot', role: 'enclosure' },
        { recorded_label: 'Cool Side', name: 'Cool Side', role: 'enclosure' },
        { recorded_label: 'Room Ref', name: 'Room Ref', role: 'reference' }
      ]
    }));

    populateBaskingProbes({ baskingProbes: [] }, 'fern');
    markSettingsFormClean('enclosureBaseline');
    await refreshBaskingProbesDiscovery('fern');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sensors/latest?format=v2&terrarium=fern',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    const checkboxes = [...document.querySelectorAll('#settings-basking-probes-list input[type="checkbox"]')];
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes.every(box => box.checked === false)).toBe(true);
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Room Ref');
    expect(document.getElementById('basking-probes-safety').textContent).toBe(
      'SHT31 probes measure local air temperature and relative humidity at the probe. They do not measure surface or basking-surface temperature.'
    );
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
  });

  it('marks baseline dirty on toggle, caps selection at 16, and serializes baskingProbes on save draft', async () => {
    const series = Array.from({ length: 18 }, (_, i) => ({
      recorded_label: `Probe ${i + 1}`,
      name: `Probe ${i + 1}`
    }));
    fetchMock.mockResolvedValueOnce(jsonReply({ has_sensors: true, probe_series: series }));

    populateBaselineForm({ environment_targets: {}, baskingProbes: [] });
    markSettingsFormClean('enclosureBaseline');
    await refreshBaskingProbesDiscovery('fern');

    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);

    for (let i = 0; i < MAX_BASKING_PROBES; i++) {
      const box = document.querySelector(`#settings-basking-probes-list input[data-basking-probe-index="${i}"]`);
      box.click();
    }

    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(collectBaskingProbesDraft()).toHaveLength(MAX_BASKING_PROBES);
    expect(document.getElementById('basking-probes-count').textContent).toContain('16 / 16 selected');

    const seventeenth = document.querySelector('#settings-basking-probes-list input[data-basking-probe-index="16"]');
    expect(seventeenth.disabled).toBe(true);

    // Deselect first probe to re-enable remaining checkboxes
    document.querySelector('#settings-basking-probes-list input[data-basking-probe-index="0"]').click();
    expect(collectBaskingProbesDraft()).toHaveLength(15);
    expect(document.querySelector('#settings-basking-probes-list input[data-basking-probe-index="16"]').disabled).toBe(false);

    const payload = collectBaselineDraftForSave({ baskingProbes: [] });
    expect(payload.baskingProbes).toHaveLength(15);
    expect(payload.baskingProbes[0]).toEqual({ terrarium: 'fern', label: 'Probe 2' });
  });

  it('retains unavailable saved selections verbatim with exact label text until explicitly unchecked', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply({
      has_sensors: true,
      probe_series: [{ recorded_label: 'Canopy', name: 'Canopy' }]
    }));

    const savedBaseline = {
      environment_targets: {},
      baskingProbes: [
        { terrarium: 'fern', label: 'Canopy' },
        { terrarium: 'fern', label: 'Old Rock' }
      ]
    };

    populateBaselineForm(savedBaseline);
    markSettingsFormClean('enclosureBaseline');
    await refreshBaskingProbesDiscovery('fern');

    const listText = document.getElementById('settings-basking-probes-list').textContent;
    expect(listText).toContain('Old Rock · Unavailable (saved selection)');
    expect(document.querySelector('.basking-probe-choice-unavailable .basking-probe-pill-warning')).not.toBeNull();

    // Unrelated save keeps unavailable saved entry verbatim
    const retainedPayload = collectBaselineDraftForSave(savedBaseline);
    expect(retainedPayload.baskingProbes).toEqual([
      { terrarium: 'fern', label: 'Canopy' },
      { terrarium: 'fern', label: 'Old Rock' }
    ]);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);

    // Explicitly unchecking removes it from the draft and marks form dirty
    const unavailableBox = document.querySelector('.basking-probe-choice-unavailable input[type="checkbox"]');
    expect(unavailableBox.checked).toBe(true);
    unavailableBox.click();

    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(collectBaselineDraftForSave(savedBaseline).baskingProbes).toEqual([
      { terrarium: 'fern', label: 'Canopy' }
    ]);
  });

  it('shows calm empty state when enclosure has no sensors and no saved selections', async () => {
    appState.activeTerrarium = 'moss';
    appState.baselineFormTerrarium = 'moss';

    populateBaskingProbes({ baskingProbes: [] }, 'moss');
    await refreshBaskingProbesDiscovery('moss');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.getElementById('settings-basking-probes-list').textContent).toContain(
      'No probes found for this enclosure yet.'
    );
  });

  it('immediately aborts and invalidates in-flight discovery when populateBaskingProbes switches enclosure scope', async () => {
    let resolveFern;
    let fernSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      fernSignal = options?.signal;
      return new Promise(resolve => { resolveFern = resolve; });
    });

    populateBaskingProbes({ baskingProbes: [] }, 'fern');
    const pendingFern = refreshBaskingProbesDiscovery('fern');

    expect(fernSignal?.aborted).toBe(false);
    expect(document.getElementById('basking-probes-status').textContent).toBe('Checking available probes...');

    // Switch enclosure before fern discovery settles
    appState.activeTerrarium = 'moss';
    appState.baselineFormTerrarium = 'moss';
    populateBaskingProbes({ baskingProbes: [{ terrarium: 'moss', label: 'Moss Rock' }] }, 'moss');

    expect(fernSignal?.aborted).toBe(true);
    expect(document.getElementById('basking-probes-status').textContent).toBe('');
    expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Moss Rock');

    // Late resolution from fern must never leak into moss
    resolveFern(jsonReply({
      has_sensors: true,
      probe_series: [{ recorded_label: 'Fern Canopy', name: 'Fern Canopy', role: 'enclosure' }]
    }));
    await pendingFern;

    const listText = document.getElementById('settings-basking-probes-list').textContent;
    expect(listText).not.toContain('Fern Canopy');
    expect(listText).toContain('Moss Rock');
    expect(collectBaskingProbesDraft()).toEqual([{ terrarium: 'moss', label: 'Moss Rock' }]);
  });

  it('invalidateBaskingProbesDiscovery aborts in-flight discovery and rejects stale awaited JSON', async () => {
    let resolveJson;
    let capturedSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      capturedSignal = options?.signal;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => new Promise(resolve => { resolveJson = resolve; })
      });
    });

    populateBaskingProbes({ baskingProbes: [] }, 'fern');
    const pending = refreshBaskingProbesDiscovery('fern');
    await vi.waitFor(() => expect(typeof resolveJson).toBe('function'));

    invalidateBaskingProbesDiscovery();
    expect(capturedSignal?.aborted).toBe(true);
    expect(document.getElementById('basking-probes-status').textContent).toBe('');

    resolveJson({
      has_sensors: true,
      probe_series: [{ recorded_label: 'Stale Fern', name: 'Stale Fern', role: 'enclosure' }]
    });
    await pending;

    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Stale Fern');
  });

  it('rejects stale awaited discovery JSON when activeTerrarium switches mid-flight without explicit invalidation', async () => {
    let resolveJson;
    fetchMock.mockImplementationOnce(() => Promise.resolve({
      ok: true,
      status: 200,
      json: () => new Promise(resolve => { resolveJson = resolve; })
    }));

    populateBaskingProbes({ baskingProbes: [] }, 'fern');
    const pending = refreshBaskingProbesDiscovery('fern');
    await vi.waitFor(() => expect(typeof resolveJson).toBe('function'));

    appState.activeTerrarium = 'moss';
    resolveJson({
      has_sensors: true,
      probe_series: [{ recorded_label: 'Leaked Fern', name: 'Leaked Fern', role: 'enclosure' }]
    });
    await pending;

    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Leaked Fern');
    expect(document.getElementById('basking-probes-status').textContent).toBe('');
  });

  it('loadBaseline and invalidateSettingsForms immediately abort in-flight basking discovery even when the next baseline load fails', async () => {
    let resolveFern;
    let fernSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      fernSignal = options?.signal;
      return new Promise(resolve => { resolveFern = resolve; });
    });

    populateBaskingProbes({ baskingProbes: [] }, 'fern');
    const pendingFern = refreshBaskingProbesDiscovery('fern');
    expect(fernSignal?.aborted).toBe(false);

    // Switch enclosure and fail the next baseline load: old discovery must still be aborted immediately
    appState.activeTerrarium = 'moss';
    const globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network down'));
    await loadBaseline();

    expect(globalFetchSpy).toHaveBeenCalledWith('/api/baseline?terrarium=moss');
    expect(fernSignal?.aborted).toBe(true);
    expect(document.getElementById('basking-probes-status').textContent).toBe('');

    resolveFern(jsonReply({
      has_sensors: true,
      probe_series: [{ recorded_label: 'Ghost Fern', name: 'Ghost Fern', role: 'enclosure' }]
    }));
    await pendingFern;
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Ghost Fern');

    // invalidateSettingsForms also immediately cancels in-flight basking discovery on scope reset
    appState.activeTerrarium = 'fern';
    let secondSignal;
    let resolveSecond;
    fetchMock.mockImplementationOnce((_url, options) => {
      secondSignal = options?.signal;
      return new Promise(resolve => { resolveSecond = resolve; });
    });
    const pendingSecond = refreshBaskingProbesDiscovery('fern');
    expect(secondSignal?.aborted).toBe(false);

    invalidateSettingsForms();
    expect(secondSignal?.aborted).toBe(true);
    resolveSecond(jsonReply({
      has_sensors: true,
      probe_series: [{ recorded_label: 'After Reset Fern', name: 'After Reset Fern', role: 'enclosure' }]
    }));
    await pendingSecond;
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('After Reset Fern');
  });

  it('normalizes saved probes and falls back to the baseline before hydration or without the fieldset', () => {
    resetBaskingProbes();
    expect(collectBaskingProbesDraft({ baskingProbes: null })).toEqual([]);
    const baseline = { baskingProbes: [
      null, 'bad', {}, { label: '  ' }, { label: ' Rock ' },
      { terrarium: ' fern ', label: 'Rock' },
      { terrarium: 'moss', label: ' Rock ' }
    ] };
    const expected = [{ terrarium: 'fern', label: 'Rock' }, { terrarium: 'moss', label: 'Rock' }];
    expect(collectBaskingProbesDraft(baseline)).toEqual(expected);
    populateBaskingProbes(baseline, 'fern');
    expect(collectBaskingProbesDraft()).toEqual(expected);
    document.getElementById('settings-basking-probes').remove();
    expect(collectBaskingProbesDraft(baseline)).toEqual(expected);
    resetBaskingProbes();
    appState.activeTerrarium = '';
    expect(collectBaskingProbesDraft({ baskingProbes: [{ label: 'No scope' }] })).toEqual([]);
    invalidateBaskingProbesDiscovery();
  });

  it('filters malformed and duplicate discovered probes and displays recorded-label metadata', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply({ probe_series: [
      null, 'bad', {}, { recorded_label: 'Rock', name: 'Warm spot' },
      { recorded_label: 'Rock', name: 'Duplicate' },
      { label: 'Canopy', name: 'Canopy' }, { role: 'reference', label: 'Room' }
    ] }));
    populateBaskingProbes({}, 'fern');
    await refreshBaskingProbesDiscovery('fern');
    const list = document.getElementById('settings-basking-probes-list');
    expect(list.querySelectorAll('input')).toHaveLength(2);
    expect(list.textContent).toContain('Warm spot');
    expect(list.textContent).toContain('Recorded label: Rock');
    expect(list.textContent).toContain('Canopy');
    expect(list.textContent).not.toContain('Recorded label: Canopy');
    expect(list.textContent).not.toContain('Duplicate');
  });

  it('shows discovery errors, retains selections, and retries from the retry control', async () => {
    fetchMock.mockResolvedValueOnce(jsonReply({}, 503));
    let resolveRetry;
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveRetry = resolve; }));
    populateBaskingProbes({ baskingProbes: [{ label: 'Saved' }] }, 'fern');
    await refreshBaskingProbesDiscovery('fern');
    expect(document.getElementById('basking-probes-status').textContent).toBe(
      'Probe list could not be loaded. Saved selections are retained. Retry to check again.'
    );
    const retry = document.getElementById('btn-basking-probes-retry');
    expect(retry.hidden).toBe(false);
    retry.click();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.getElementById('basking-probes-status').textContent).toBe('Checking available probes...');
    resolveRetry(jsonReply({ probe_series: [{ label: 'New' }] }));
    await vi.waitFor(() => expect(document.getElementById('settings-basking-probes-list').textContent).toContain('New'));
    expect(retry.hidden).toBe(true);
    expect(collectBaskingProbesDraft()).toEqual([{ terrarium: 'fern', label: 'Saved' }]);
  });

  it('keeps saved probes visible when sensors are unavailable from registry or response', async () => {
    appState.activeTerrarium = 'moss';
    populateBaskingProbes({ baskingProbes: [{ label: 'Saved' }] }, 'moss');
    await refreshBaskingProbesDiscovery('moss');
    const status = document.getElementById('basking-probes-status');
    expect(status.textContent).toBe(
      'Sensors are not configured for this enclosure. Saved selections remain listed until unchecked and saved.'
    );
    expect(fetchMock).not.toHaveBeenCalled();
    appState.activeTerrarium = 'fern';
    populateBaskingProbes({ baskingProbes: [{ label: 'Saved' }] }, 'fern');
    fetchMock.mockResolvedValueOnce(jsonReply({ has_sensors: false }));
    await refreshBaskingProbesDiscovery('fern');
    expect(status.textContent).toContain('Saved selections remain listed');
    expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Unavailable');
  });

  it('ignores invalid changes and refuses a forced seventeenth selection', async () => {
    const saved = Array.from({ length: 16 }, (_, i) => ({ label: `Probe ${i}` }));
    fetchMock.mockResolvedValueOnce(jsonReply({
      probe_series: Array.from({ length: 17 }, (_, i) => ({ label: `Probe ${i}` }))
    }));
    populateBaskingProbes({ baskingProbes: saved }, 'fern');
    await refreshBaskingProbesDiscovery('fern');
    const fieldset = document.getElementById('settings-basking-probes');
    expect(document.getElementById('basking-probes-count').textContent).toBe('16 / 16 selected · Limit reached');
    expect(document.getElementById('basking-probes-status').textContent).toBe('Maximum of 16 basking probes selected.');
    const change = target => target.dispatchEvent(new Event('change', { bubbles: true }));
    change(fieldset);
    const stray = document.createElement('input');
    stray.type = 'checkbox';
    fieldset.append(stray);
    change(stray);
    stray.dataset.baskingProbeIndex = '999';
    change(stray);
    const selected = fieldset.querySelector('[data-basking-probe-index="0"]');
    change(selected);
    const extra = fieldset.querySelector('[data-basking-probe-index="16"]');
    expect(extra.disabled).toBe(true);
    extra.checked = true;
    change(extra);
    expect(extra.checked).toBe(false);
    expect(collectBaskingProbesDraft()).toHaveLength(16);
    expect(fieldset.querySelector('[data-basking-probe-index="16"]').disabled).toBe(true);
  });

  it('handles missing controls, aborted binding, inactive scope and unavailable fetch', async () => {
    const fieldset = document.getElementById('settings-basking-probes');
    const list = document.getElementById('settings-basking-probes-list');
    list.remove();
    populateBaskingProbes({}, 'fern');
    fieldset.remove();
    bindBaskingProbes(ctx);
    await refreshBaskingProbesDiscovery('fern');
    document.body.append(fieldset);
    const aborted = new AbortController();
    aborted.abort();
    bindBaskingProbes(ctx, { signal: aborted.signal });
    await refreshBaskingProbesDiscovery('');
    await refreshBaskingProbesDiscovery('moss');
    expect(fetchMock).not.toHaveBeenCalled();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = undefined;
      ctx.deps.fetch = undefined;
      await refreshBaskingProbesDiscovery('fern');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('uses the fallback URL and silently ignores AbortError', async () => {
    delete ctx.deps.apiPathForTerrarium;
    appState.activeTerrarium = 'fern & moss';
    populateBaskingProbes({}, appState.activeTerrarium);
    const error = new Error('cancelled');
    error.name = 'AbortError';
    fetchMock.mockRejectedValueOnce(error);
    await refreshBaskingProbesDiscovery();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sensors/latest?format=v2&terrarium=fern%20%26%20moss',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(document.getElementById('btn-basking-probes-retry').hidden).toBe(true);
  });

  it('aborts discovery on lifecycle abort and resets all draft and discovery state', async () => {
    let resolveRequest;
    let requestSignal;
    fetchMock.mockImplementationOnce((_url, options) => {
      requestSignal = options.signal;
      return new Promise(resolve => { resolveRequest = resolve; });
    });
    populateBaskingProbes({ baskingProbes: [{ label: 'Saved' }] }, 'fern');
    const pending = refreshBaskingProbesDiscovery('fern');
    lifecycle.abort();
    expect(requestSignal.aborted).toBe(true);
    resolveRequest(jsonReply({ probe_series: [{ label: 'Stale' }] }));
    await pending;
    resetBaskingProbes();
    expect(document.getElementById('basking-probes-draft-value').value).toBe('[]');
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Saved');
    expect(document.getElementById('settings-basking-probes-list').textContent).not.toContain('Stale');
    expect(collectBaskingProbesDraft({ baskingProbes: [{ label: 'Baseline' }] })).toEqual([
      { terrarium: 'fern', label: 'Baseline' }
    ]);
  });

  it('skips /api/sensors/latest when tab-settings is inactive or environment-targets is hidden or collapsed, and fetches when expanded', async () => {
    const baskingMarkup = document.getElementById('settings-basking-probes').outerHTML;
    document.body.innerHTML = `
      <div id="tab-settings">
        <div id="settings-subpage-environmental-setup-baseline" hidden>
          <div id="settings-environment-targets" class="settings-section collapsed">
            <div class="settings-section-content" hidden>${baskingMarkup}</div>
          </div>
        </div>
      </div>
    `;
    lifecycle.abort();
    lifecycle = new AbortController();
    bindBaskingProbes(ctx, { signal: lifecycle.signal });
    registerSettingsSectionExpandHook(section => {
      if (section?.id === 'settings-environment-targets') void maybeRefreshBaskingProbesDiscovery();
    });
    populateBaskingProbes({ baskingProbes: [] }, 'fern');

    // Inactive tab-settings, hidden subpage, and collapsed section all skip fetching
    await refreshBaskingProbesDiscovery('fern');
    expect(fetchMock).not.toHaveBeenCalled();

    document.getElementById('tab-settings').classList.add('active');
    await refreshBaskingProbesDiscovery('fern');
    expect(fetchMock).not.toHaveBeenCalled();

    document.getElementById('settings-subpage-environmental-setup-baseline').hidden = false;
    await refreshBaskingProbesDiscovery('fern');
    expect(fetchMock).not.toHaveBeenCalled();

    // Expanding #settings-environment-targets on active #tab-settings triggers lazy discovery once
    fetchMock.mockResolvedValueOnce(jsonReply({
      probe_series: [{ recorded_label: 'Upper ledge', name: 'Upper ledge' }]
    }));
    openSettingsSection('settings-environment-targets');
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Upper ledge');
    });

    // Subsequent lazy call while already ready does not re-fetch; explicit force retry does
    await maybeRefreshBaskingProbesDiscovery('fern');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(jsonReply({
      probe_series: [{ recorded_label: 'Upper ledge', name: 'Upper ledge' }]
    }));
    await refreshBaskingProbesDiscovery('fern', { force: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('resets interrupted discovery to idle when hidden refresh aborts in-flight fetch so re-expansion retries', async () => {
    const baskingMarkup = document.getElementById('settings-basking-probes').outerHTML;
    document.body.innerHTML = `
      <div id="tab-settings" class="tab-content active">
        <div id="settings-subpage-environmental-setup-baseline">
          <div id="settings-environment-targets" class="settings-section">
            <h3 class="settings-section-toggle" aria-expanded="true">Environmental Targets</h3>
            <div class="settings-section-content">${baskingMarkup}</div>
          </div>
        </div>
      </div>
    `;
    lifecycle.abort();
    lifecycle = new AbortController();
    bindBaskingProbes(ctx, { signal: lifecycle.signal });
    populateBaskingProbes({ baskingProbes: [] }, 'fern');

    fetchMock.mockImplementationOnce((_url, { signal }) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
    }));

    // Start discovery while section is expanded and visible
    const pending = refreshBaskingProbesDiscovery('fern');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Collapse section before fetch settles, then trigger a non-forced refresh (e.g. baseline load completion)
    const section = document.getElementById('settings-environment-targets');
    section.classList.add('collapsed');
    section.querySelector('.settings-section-content').hidden = true;
    await refreshBaskingProbesDiscovery('fern');
    await pending;

    // Re-expand section: discovery must have reset to idle so maybeRefreshBaskingProbesDiscovery retries
    fetchMock.mockResolvedValueOnce(jsonReply({
      probe_series: [{ recorded_label: 'Basking branch', name: 'Basking branch' }]
    }));
    section.classList.remove('collapsed');
    section.querySelector('.settings-section-content').hidden = false;
    await maybeRefreshBaskingProbesDiscovery('fern');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(document.getElementById('settings-basking-probes-list').textContent).toContain('Basking branch');
  });
});
