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
  removeActiveTerrarium,
  replaceRemovedSelection,
  switchActiveTerrarium
} from '../../public/app/features/terrarium-manager/index.js';

function resetAppState() {
  const next = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
  delete appState.experimentalFeatures;
  delete appState.caretakerDraftActor;
  delete appState.caretakerDrafts;
  delete appState.caretakerResidentDrafts;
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

  describe('removal receipts', () => {
    const east = { id: 'east', name: 'East' }, west = { id: 'west', name: 'West' };
    const room = { id: 'room', name: 'Room', role: 'reference' }, fern = { id: 'fern', name: 'Fern' };
    const reply = data => ({ ok: true, json: async () => data });
    const removed = (id, rows, defaultId, preserve = true) => reply({
      removed: id, preservedData: preserve, terrariums: rows, default_terrarium: defaultId
    });
    function setup() {
      document.body.insertAdjacentHTML('beforeend', `<section id="terrarium-remove-panel" data-terrarium="east">
        <input type="checkbox" id="preserve-terrarium-data" checked><button id="btn-remove-terrarium"></button></section>`);
      Object.assign(appState, { activeTerrarium: 'east', defaultTerrarium: 'east', terrariumsRegistry: [east, west, fern] });
      const { deps } = initConfigContext();
      deps.showToast = vi.fn();
      deps.showConfirmDialog = vi.fn(async () => true);
      const first = Promise.withResolvers();
      const latest = vi.fn(async () => reply({ default_terrarium: 'fern', terrariums: [room, fern] }));
      const fetch = vi.fn(async (url, options) => {
        if (url === '/api/terrariums') return latest();
        if (options?.method !== 'DELETE') return reply(config());
        return url === '/api/terrariums/east' ? first.promise : removed('west', [room, fern], 'fern');
      });
      vi.stubGlobal('fetch', fetch);
      const ids = () => [...document.getElementById('terrarium-switcher').options].map(option => option.value);
      return { first, latest, fetch, ids, deps };
    }

    it.each(['remove', 'refresh', 'lost access'])('preserves only matching day drafts and retry identities on %s', async mode => {
      const { first, latest, fetch, deps } = setup();
      const draft = 'west:2026-05-01:enclosure';
      const resident = 'west:2026-05-01:resident:fern';
      const retry = { note: 'Synthetic story', operation: { operation_id: 'unchanged' } };
      appState.caretakerDraftActor = () => mode !== 'lost access';
      appState.caretakerDrafts = new Map([[draft, 'Synthetic draft']]);
      appState.caretakerResidentDrafts = new Map([[resident, retry]]);
      if (mode === 'remove') {
        first.resolve(removed('east', [west, fern], 'west'));
        await removeActiveTerrarium();
      } else {
        latest.mockResolvedValueOnce(reply({ default_terrarium: 'east', terrariums: [east, west] }));
        await fetchTerrariums();
      }
      expect(deps.showConfirmDialog).toHaveBeenCalledTimes(Number(mode === 'remove'));
      expect(fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(Number(mode === 'remove'));
      expect(appState.caretakerDrafts.get(draft)).toBe(mode === 'lost access' ? undefined : 'Synthetic draft');
      expect(appState.caretakerResidentDrafts.get(resident)).toBe(mode === 'lost access' ? undefined : retry);
    });

    it('asks before retiring day drafts and clears only the removed enclosure after success', async () => {
      const { first, fetch, deps } = setup();
      appState.caretakerDraftActor = () => true;
      const key = 'east:2026-05-01:enclosure';
      const other = 'east-west:2026-05-01:enclosure';
      appState.caretakerDrafts = new Map([[key, 'Unsaved'], [other, 'Unaffected']]);
      deps.showConfirmDialog.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await removeActiveTerrarium();
      expect(fetch).not.toHaveBeenCalled();
      expect(deps.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Discard unfinished day notes?' }));
      expect(appState.caretakerDrafts.get(key)).toBe('Unsaved');
      first.resolve(removed('east', [west, fern], 'west'));
      await removeActiveTerrarium();
      expect([...appState.caretakerDrafts]).toEqual([[other, 'Unaffected']]);
    });

    it.each(['late change', 'registry refresh'])('retains day notes outside the removal confirmation: %s', async mode => {
      const { first, fetch } = setup();
      appState.caretakerDraftActor = () => true;
      const key = 'east:2026-05-01:resident:fern';
      const draft = { note: 'Initial', operation: null };
      appState.caretakerResidentDrafts = new Map([[key, draft]]);
      if (mode === 'late change') {
        const started = Promise.withResolvers();
        fetch.mockImplementationOnce(() => { started.resolve(); return first.promise; });
        const pending = removeActiveTerrarium();
        await started.promise;
        draft.note = 'Later draft';
        draft.operation = { operation_id: 'later' };
        first.resolve(removed('east', [west, fern], 'west'));
        await pending;
      } else {
        appState.terrariumsRegistry = [west, fern];
        appState.defaultTerrarium = 'west';
        replaceRemovedSelection();
      }
      expect(appState.activeTerrarium).toBe('west');
      expect(fetch.mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(Number(mode === 'late change'));
      expect(appState.caretakerResidentDrafts.get(key)).toBe(draft);
    });

    it.each([true, false])('uses the first animal when removal returns a null default (preserve=%s)', async preserve => {
      const { first, latest, fetch, ids, deps } = setup();
      document.getElementById('preserve-terrarium-data').checked = preserve;
      first.resolve(removed('east', [room, west, fern], null, preserve));
      await removeActiveTerrarium();
      expect(deps.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringMatching(/disconnect.*live camera.*saved credentials/i)
      }));
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ preserveData: preserve });
      expect(appState.defaultTerrarium).toBe('west');
      expect(appState.activeTerrarium).toBe('west');
      expect(ids()).toEqual(['west', 'fern']);
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringContaining('East'), 'success');
      expect(latest).not.toHaveBeenCalled();
    });

    it.each(['dataCleanupPending', 'videoCleanupPending'])('reconciles selection and warns after %s', async flag => {
      const { first, ids, deps } = setup();
      document.getElementById('preserve-terrarium-data').checked = false;
      first.resolve(reply({ removed: 'east', preservedData: false, default_terrarium: 'west', terrariums: [west, fern],
        cameraCleanupPending: true, [flag]: true }));
      await removeActiveTerrarium();
      expect(ids()).toEqual(['west', 'fern']);
      expect(appState.activeTerrarium).toBe('west');
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringMatching(/Removed East.*cleanup.*camera disconnected/i), 'warning');
      expect(deps.showToast.mock.calls.at(-1)[0]).not.toContain('were deleted');
    });

    it('publishes a committed removal even when private camera storage still needs cleanup', async () => {
      const { first, ids, deps, fetch } = setup();
      first.resolve(reply({ removed: 'east', preservedData: true, default_terrarium: 'west', terrariums: [west, fern],
        cameraCleanupPending: true }));
      await removeActiveTerrarium();
      expect(ids()).toEqual(['west', 'fern']);
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringMatching(/Removed East.*disconnected.*cleanup/i), 'warning');
      expect(fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(1);
    });

    it.each(['removed', 'created', 'refresh failed'])('a late response cannot overwrite a newer registry: %s', async change => {
      const { first, latest, fetch, ids, deps } = setup();
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await switchActiveTerrarium('west');
      if (change === 'created') {
        const created = { id: 'moss', name: 'Moss' };
        appState.terrariumsRegistry = [west, fern, created];
        appState.activeTerrarium = 'moss';
        latest.mockResolvedValueOnce(reply({ terrariums: [room, west, fern, created], default_terrarium: 'fern' }));
      } else await removeActiveTerrarium();
      if (change === 'refresh failed') latest.mockRejectedValueOnce(new Error('Offline'));
      deps.syncStateToUrl.mockClear();
      first.resolve(removed('east', [west, fern], 'west'));
      await pending;
      expect(appState.activeTerrarium).toBe(change === 'created' ? 'moss' : 'fern');
      expect(ids()).toEqual(change === 'created' ? ['west', 'fern', 'moss'] : ['fern']);
      expect(appState.defaultTerrarium).toBe('fern');
      expect(deps.syncStateToUrl).not.toHaveBeenCalled();
      expect(latest).toHaveBeenCalledTimes(change === 'refresh failed' ? 2 : 1);
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringMatching(/Removed East.*kept/i), 'success');
      expect(fetch.mock.calls.filter(([, options]) => options?.method === 'DELETE')).toHaveLength(change === 'created' ? 1 : 2);
    });

    it.each([
      ['Fern', 'ready'], ['West', 'ready'], ['Fern', 'first read failed'], ['West', 'first read failed']
    ])('acknowledges all three removals when %s refreshes first (%s)', async (firstRead, outcome) => {
      const { first, latest, fetch, ids, deps } = setup();
      const last = { id: 'moss', name: 'Moss' };
      appState.terrariumsRegistry = [east, west, fern, last];
      const westReply = Promise.withResolvers(), fernReply = Promise.withResolvers(), fernRefresh = Promise.withResolvers();
      const regular = fetch.getMockImplementation();
      fetch.mockImplementation((url, options) => {
        if (url === '/api/terrariums/west') return westReply.promise;
        if (url === '/api/terrariums/fern') return fernReply.promise;
        return regular(url, options);
      });
      latest.mockReturnValueOnce(fernRefresh.promise);
      if (outcome === 'first read failed') latest.mockResolvedValueOnce({ ok: false, status: 503 });
      const westRefresh = Promise.withResolvers();
      latest.mockReturnValueOnce(westRefresh.promise);
      const writes = () => fetch.mock.calls.filter(([, o]) => o?.method === 'DELETE').map(([url]) => url);
      const a = removeActiveTerrarium();
      await vi.waitFor(() => expect(writes()).toHaveLength(1));
      await switchActiveTerrarium('west');
      const b = removeActiveTerrarium();
      await vi.waitFor(() => expect(writes()).toHaveLength(2));
      await switchActiveTerrarium('fern');
      document.getElementById('preserve-terrarium-data').checked = false;
      const c = removeActiveTerrarium();
      await vi.waitFor(() => expect(writes()).toHaveLength(3));
      first.resolve(removed('east', [west, fern, last], 'west'));
      await a;
      fernReply.resolve(removed('fern', [last], 'moss', false));
      await vi.waitFor(() => expect(latest).toHaveBeenCalledOnce());
      westReply.resolve(removed('west', [fern, last], 'fern'));
      const reads = outcome === 'ready' ? 2 : 3;
      await vi.waitFor(() => expect(latest).toHaveBeenCalledTimes(reads));
      const finishFern = () => {
        fernRefresh.resolve(reply({ terrariums: [west, last], default_terrarium: 'west' }));
        return c;
      };
      const finishWest = () => {
        westRefresh.resolve(reply({ terrariums: [room, last], default_terrarium: null }));
        return b;
      };
      const order = firstRead === 'Fern' ? [finishFern, finishWest] : [finishWest, finishFern];
      for (const finish of order) await finish();
      expect(appState.activeTerrarium).toBe('moss');
      expect(document.getElementById('terrarium-logo-name').textContent).toBe('Moss');
      expect(ids()).toEqual(['moss']);
      expect(document.getElementById('terrarium-switcher').value).toBe('moss');
      expect(deps.syncStateToUrl).toHaveBeenLastCalledWith(appState.selectedDate, 'tab-report', 'moss');
      expect(writes()).toEqual(['/api/terrariums/east', '/api/terrariums/west', '/api/terrariums/fern']);
      expect(latest).toHaveBeenCalledTimes(reads);
      const notices = deps.showToast.mock.calls.filter(([text]) => text.startsWith('Removed '));
      expect(notices).toHaveLength(3);
      for (const [name, files] of [['East', 'kept'], ['West', 'kept'], ['Fern', 'deleted']]) {
        expect(notices).toContainEqual([expect.stringMatching(new RegExp(`^Removed ${name} .*were ${files}\\.`)), 'success']);
      }
    });

    it('keeps a verified removal private if the account changes during the refresh', async () => {
      const { first, fetch, latest, deps } = setup();
      const delayed = Promise.withResolvers();
      latest.mockReturnValueOnce(delayed.promise);
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      appState.terrariumsRegistry = [east, west, fern];
      first.resolve(removed('east', [west, fern], 'west'));
      await vi.waitFor(() => expect(latest).toHaveBeenCalledOnce());
      appState.auth = { ...appState.auth, userId: 'new-owner' };
      delayed.resolve(reply({ terrariums: [west, fern], default_terrarium: 'west' }));
      await pending;
      expect(deps.showToast).not.toHaveBeenCalled();
      expect(appState.activeTerrarium).toBe('east');
    });

    it.each(['offline', 'http', 'invalid'])('distinguishes a committed deletion from a failed refresh (%s)', async failure => {
      const { first, fetch, latest, deps } = setup();
      appState.caretakerDraftActor = () => true;
      appState.caretakerDrafts = new Map([['east:2026-05-01:enclosure', 'Reviewed'], ['west:2026-05-01:enclosure', 'Retained']]);
      document.getElementById('preserve-terrarium-data').checked = false;
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await switchActiveTerrarium('west');
      const current = [west, fern];
      appState.terrariumsRegistry = current;
      if (failure === 'offline') latest.mockRejectedValue(new Error('Failed to fetch'));
      else latest.mockResolvedValue(failure === 'http' ? { ok: false, status: 503 } : reply({ terrariums: 'invalid' }));
      first.resolve(removed('east', [west, fern], 'west', false));
      await pending;
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringMatching(/Removed East.*deleted.*could not refresh.*reload/i), 'error');
      expect(deps.showToast.mock.calls.filter(([text]) => text.startsWith('Removed East'))).toHaveLength(1);
      expect(appState.terrariumsRegistry).toBe(current);
      expect(appState.activeTerrarium).toBe('west');
      expect([...appState.caretakerDrafts]).toEqual([['west:2026-05-01:enclosure', 'Retained']]);
      await removeActiveTerrarium();
      expect(fetch.mock.calls.filter(([, o]) => o?.method === 'DELETE')).toHaveLength(1);
    });

    it.each([true, false])('acknowledges removal after switching enclosures (preserve=%s)', async preserve => {
      const { first, fetch, deps } = setup();
      document.getElementById('preserve-terrarium-data').checked = preserve;
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await switchActiveTerrarium('west');
      first.resolve(removed('east', [west, fern], 'west', preserve));
      await pending;
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringMatching(preserve ? /Removed East.*kept/i : /Removed East.*deleted/i), 'success');
      expect(appState.activeTerrarium).toBe('west');
    });

    it('holds a confirmed removal until the returning account has been checked', async () => {
      const { deps, first, fetch } = setup();
      deps.showConfirmDialog.mockImplementationOnce(async () => {
        appState.experimentalFeatures = { recordCheckRequired: true, recordProbe: {} };
        return true;
      });
      first.resolve(removed('east', [west, fern], 'west'));
      await removeActiveTerrarium();
      expect(fetch).not.toHaveBeenCalled();
      expect(appState.activeTerrarium).toBe('east');
    });

    it('keeps a still-valid selection made during reconciliation and updates its picker options', async () => {
      const { first, fetch, latest, ids } = setup();
      const delayed = Promise.withResolvers();
      latest.mockReturnValueOnce(delayed.promise);
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await switchActiveTerrarium('west');
      appState.terrariumsRegistry = [east, west, fern, { id: 'cedar', name: 'Cedar' }];
      populateSwitcher('west');
      first.resolve(removed('east', [west, fern], 'west'));
      await vi.waitFor(() => expect(latest).toHaveBeenCalledOnce());
      await switchActiveTerrarium('fern');
      delayed.resolve(reply({ terrariums: [west, fern], default_terrarium: 'west' }));
      await pending;
      expect(ids()).toEqual(['west', 'fern']);
      expect(appState.activeTerrarium).toBe('fern');
      expect(document.getElementById('terrarium-switcher').value).toBe('fern');
    });

    it('never turns an unregistered explicit selection into a real enclosure on a late receipt', async () => {
      const { first, fetch, deps } = setup();
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      appState.activeTerrarium = 'not-registered';
      first.resolve(removed('east', [west, fern], 'west'));
      await pending;
      expect(appState.activeTerrarium).toBe('not-registered');
      expect(deps.syncStateToUrl).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
    });

    it('does not replace a newer registry while fetching the list after a late removal', async () => {
      const { first, fetch, latest } = setup();
      const delayed = Promise.withResolvers();
      latest.mockReturnValueOnce(delayed.promise);
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      await switchActiveTerrarium('west');
      await removeActiveTerrarium();
      first.resolve(removed('east', [west, fern], 'west'));
      await vi.waitFor(() => expect(latest).toHaveBeenCalledOnce());
      const newest = [fern, { id: 'cedar', name: 'Cedar' }];
      appState.terrariumsRegistry = newest;
      delayed.resolve(reply({ terrariums: [fern], default_terrarium: 'fern' }));
      await pending;
      expect(appState.terrariumsRegistry).toBe(newest);
    });

    it('keeps the list on an unverified non-null default', async () => {
      const { first, deps } = setup();
      const initial = appState.terrariumsRegistry;
      first.resolve(removed('east', [room, west], 'missing'));
      await removeActiveTerrarium();
      expect(appState.terrariumsRegistry).toBe(initial);
      expect(deps.showToast).toHaveBeenCalledWith(expect.stringContaining('could not be verified'), 'error');
    });

    it('restores the current picker when a registry refresh supersedes switch consent', async () => {
      const { deps } = setup();
      populateSwitcher('east');
      const select = document.getElementById('terrarium-switcher');
      select.value = 'west';
      deps.confirmDiscardSettingsChanges.mockImplementationOnce(async () => {
        appState.evidenceEpoch++;
        return true;
      });
      expect(await switchActiveTerrarium('west')).toBe(false);
      expect(appState.activeTerrarium).toBe('east');
      expect(select.value).toBe('east');
      expect(document.getElementById('terrarium-picker-trigger').getAttribute('aria-expanded')).toBe('false');
    });

    it('retires a destructive confirmation when the account changes before the answer', async () => {
      const { deps, first, fetch } = setup();
      document.getElementById('preserve-terrarium-data').checked = false;
      deps.showConfirmDialog.mockImplementationOnce(async () => {
        appState.auth = { ...appState.auth, userId: 'another-owner' };
        return true;
      });
      first.resolve(removed('east', [west, fern], null, false));
      await removeActiveTerrarium();
      expect(fetch).not.toHaveBeenCalled();
      expect(appState.activeTerrarium).toBe('east');
    });

    it('ignores the previous workspace after switching to Demo with the same active ID', async () => {
      const { first, fetch, latest } = setup();
      const pending = removeActiveTerrarium();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
      const demo = [{ ...east, name: 'Demo East' }];
      Object.assign(appState, { demoModeActive: true, demoWorkspaceGeneration: 'demo', terrariumsRegistry: demo });
      first.resolve(removed('east', [west, fern], 'west'));
      await pending;
      expect(appState.terrariumsRegistry).toBe(demo);
      expect(appState.activeTerrarium).toBe('east');
      expect(latest).not.toHaveBeenCalled();
    });
  });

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
