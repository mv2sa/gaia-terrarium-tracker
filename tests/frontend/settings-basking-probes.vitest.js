import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import {
  MAX_BASKING_PROBES,
  bindBaskingProbes,
  collectBaskingProbesDraft,
  initBaskingProbes,
  invalidateBaskingProbesDiscovery,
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
  init as initSettingsState,
  invalidateSettingsForms,
  isSettingsFormDirty,
  markSettingsFormClean
} from '../../public/app/features/settings/state.js';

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
});
