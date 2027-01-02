import { afterEach, describe, expect, it, vi } from 'vitest';
import { response } from './backup-owner-test-fixtures.js';
import { pointer, path, stamp, q, saved, save, output, released, heldMiss, retryCopy, section, expectNotice, shell, setup, miss, held } from './backup-restore-reload-fixture.js';

let dispose;
afterEach(() => {
  dispose?.();
  localStorage.clear();
  document.body.innerHTML = '';
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('mounted restore workspace verification', () => {
  it.each([
    ['owner', 'tab-overview', false, false],
    ['keeper', 'tab-settings', false, false],
    ['owner', 'tab-settings', true, false],
    ['owner', 'tab-settings', true, true]
  ])('limits recovery reads for %s on %s (hardware %s, reading %s)', async (role, tab, hardware, reading) => {
    vi.resetModules();
    const settings = await import('../../public/app/features/settings/state.js');
    const { appState } = await import('../../public/app/app-state.js');
    const ctx = setup();
    ctx.state = Object.assign(appState, ctx.state);
    appState.auth.role = role;
    document.body.insertAdjacentHTML('beforeend', `<div id="sensor-assignment-body"></div>
      <p id="timelapse-render-status"></p><form id="overview-reading-form" ${reading ? '' : 'hidden'}></form>`);
    const sensors = vi.fn(async () => true);
    const status = vi.fn(async () => true);
    const readings = vi.fn(async () => true);
    ctx.actions = {
      getActiveTabId: () => tab,
      loadSensorAssignment: sensors, checkRenderStatus: status, loadOverviewReading: readings,
      fetchConfig() {
        appState.currentConfig = {};
        appState.currentConfigTerrarium = 'fern';
      },
      loadBaseline() {
        appState.baselineFormTerrarium = 'fern';
        return true;
      }
    };
    settings.init(ctx);
    const reload = () => settings.refreshSettingsFormsForTerrarium('fern', { confirmDirty: false, verifyRestore: true });
    expect(await reload()).toBe(true);
    expect(sensors).toHaveBeenCalledTimes(Number(hardware));
    expect(status).toHaveBeenCalledTimes(Number(hardware));
    expect(readings).toHaveBeenCalledTimes(Number(reading));
    sensors.mockResolvedValueOnce(undefined);
    expect(await reload()).toBe(!hardware);
    status.mockResolvedValueOnce(false);
    expect(await reload()).toBe(!hardware);
    readings.mockRejectedValueOnce(new Error('unavailable'));
    expect(await reload()).toBe(!reading);
    expect(await reload()).toBe(true);
    expect(sensors).toHaveBeenCalledTimes(hardware ? 5 : 0);
    expect(readings).toHaveBeenCalledTimes(reading ? 5 : 0);
  });

  it.each(['dirty', 'registry', 'configuration', 'baseline', 'dependent', 'writer',
    'camera', 'monitor', 'setup', 'overview', 'fleet', 'timeline', 'partial', 'note', 'trends'])(
    'mounts Off recovery, keeps the original pause on %s change or failure and retries only fresh reads', async boundary => {
      vi.resetModules();
      const backup = await import('../../public/app/features/backup-restore/index.js');
      const settings = await import('../../public/app/features/settings/state.js');
      const features = await import('../../public/app/features/experimental-features.js');
      const manager = await import('../../public/app/features/terrarium-manager/index.js');
      const { appState } = await import('../../public/app/app-state.js');
      const ctx = setup();
      ctx.state = Object.assign(appState, ctx.state);
      ctx.state.experimentalFeatures.features.blue_whale = false;
      appState.selectedDate = '2026-09-09';
      const setSelectedDateAndSync = vi.fn(date => { appState.selectedDate = date; });
      const requests = [];
      let retry = false;
      const active = boundary === 'fleet' ? 'overview' : ['partial', 'note'].includes(boundary) ? 'timeline'
        : ['overview', 'timeline', 'trends'].includes(boundary) ? boundary : 'settings';
      const trends = Promise.withResolvers();
      const loadTrends = vi.fn(() => retry ? true : trends.promise);
      const dependency = vi.fn(async () => {
        if (active === 'timeline' && (retry || boundary !== 'timeline')) {
          const status = !retry && boundary === 'partial' ? 'unavailable' : 'empty';
          return response({ terrarium_id: 'fern', items: [], sources: { note: { status } } });
        }
        if (boundary === 'fleet') return response({ items: [
          { terrarium: { id: 'fern' }, sensors: { status: 'not_configured' }, camera: { status: 'missing' }, targets: { status: 'empty' } },
          { terrarium: { id: 'orchid' }, sensors: { status: 'available' }, camera: { status: 'missing' }, targets: { status: retry ? 'empty' : 'partial' } }
        ] });
        if (retry && active === 'overview') return response({ items: [] });
        if (retry && boundary === 'monitor') return response({ enabled: false });
        if (retry && boundary === 'setup') return response({ global_checks: [], terrariums: [] });
        return response({}, false);
      });
      Object.assign(ctx.deps, { fetch: dependency, currentRole: () => 'owner', renderErrorState: () => 'Unavailable',
        getTerrariumName: () => 'Fern', escapeHtml: String, renderEmptyState: () => 'Empty',
        captureRequestContext: () => ({ terrarium: 'fern', date: appState.selectedDate }),
        requestContextIsCurrent: () => true, apiPathForTerrarium: url => url });
      const camera = await import('../../public/app/features/settings/camera-live.js');
      const monitor = await import('../../public/app/features/settings/live-monitor-mode.js');
      const setupChecks = await import('../../public/app/features/onboarding/index.js');
      const overview = await import('../../public/app/features/overview/index.js');
      const timeline = await import('../../public/app/features/timeline/index.js');
      const markup = {
        camera: '<div id="live-camera-section"></div>',
        monitor: '<form id="live-monitor-mode-form"><input type="checkbox" id="live-monitor-mode-toggle"></form>',
        setup: '<div id="setup-validation-body"></div>',
        overview: '<div id="overview-grid"></div><p id="overview-status"></p>',
        timeline: '<div id="timeline-list"></div><p id="timeline-status"></p><p id="timeline-context"></p><button data-timeline-more></button>'
      };
      const panel = markup[boundary] || markup[active];
      document.body.insertAdjacentHTML('beforeend', panel || '');
      camera.init(ctx);
      monitor.init(ctx);
      setupChecks.init(ctx);
      const loadBaseline = vi.fn(async ({ requireRevision }) => {
        if (!requireRevision || (!retry && boundary === 'baseline')) return false;
        appState.baselineFormTerrarium = appState.activeTerrarium;
        q('care').value = 'current from disk';
        settings.markSettingsFormClean('enclosureBaseline');
        return true;
      });
      const showConfirmDialog = vi.fn(async () => true);
      ctx.actions = {
        showConfirmDialog, loadBaseline, setSelectedDateAndSync, getActiveTabId: () => `tab-${active}`, showToast: vi.fn(),
        loadTrends, loadCameraLiveConfig: () => retry || camera.loadCameraLiveConfig(),
        loadLiveMonitorModeSetting: monitor.loadLiveMonitorModeSetting,
        loadSetupValidation: setupChecks.loadSetupValidation,
        fetchTerrariums: manager.fetchTerrariums, refreshSettingsFormsForTerrarium: settings.refreshSettingsFormsForTerrarium,
        anySettingsFormDirty: settings.anySettingsFormDirty, confirmDiscardSettingsChanges: settings.confirmDiscardSettingsChanges,
        fetchConfig({ verifyRestore }) {
          if (!verifyRestore) return;
          if (!retry && boundary === 'configuration') return;
          appState.currentConfigTerrarium = 'fern';
          appState.currentConfig = { temperature_unit: 'c' };
        },
        fetchData(options) {
          if (!retry && boundary === 'dependent') throw new Error('unavailable');
          if (active === 'overview') return overview.loadOverview(ctx, options);
          if (active === 'timeline') {
            appState.timelineTypes = ['note'];
            appState.selectedDate = '2026-10-01';
            return timeline.loadTimeline(ctx, { ...options, editor: boundary === 'note' });
          }
        }
      };
      let generation = stamp;
      vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
        requests.push([url, opts.method || 'GET']);
        if (url === path) return miss(opts, generation);
        if (url === '/api/setup-checks') return dependency(url);
        if (url.startsWith('/api/caretaker-note?')) return response({ note: '' }, retry);
        if (url === '/api/terrariums') {
          if (retry && boundary === 'registry') appState.selectedDate = '2026-09-10';
          if (opts.cache !== 'no-store' || opts.redirect !== 'error') return response({}, false);
          if (!retry && boundary === 'writer') generation = 'b'.repeat(64);
          if (!retry && boundary === 'dirty') q('care').value = 'newer edit';
          if (!retry && boundary === 'registry') return response({}, false);
          return response({ needs_setup: false, default_terrarium: 'orchid', terrariums: [{ id: 'orchid' }, { id: 'fern' }] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      manager.init(ctx);
      settings.init(ctx);
      backup.init(ctx);
      settings.markSettingsFormClean('enclosureBaseline');
      q('care').value = 'unsaved';
      save(pointer);
      settings.setupSettingsCollapsibles();
      settings.openSettingsSection('data-protection-section');
      const paint = shell(ctx, backup.experimentalBackupWorkStatus, features.syncExperimentalIdentity);
      ctx.actions.syncExperimentalBackupAvailability = backup.syncExperimentalBackupAvailability;
      paint();
      const owner = new AbortController();
      dispose = () => owner.abort();
      backup.bindBackupRestoreControls(ctx, {}, { signal: owner.signal });
      if (active === 'trends') {
        await vi.waitFor(() => expect(loadTrends).toHaveBeenCalledOnce());
        expect(saved()).toEqual(pointer);
        held();
        expect(requests.filter(([url]) => url === path)).toHaveLength(2);
        trends.resolve(false);
      } else expect(loadTrends).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(appState.dataProtectionBusy).toBe(false));
      expect(dependency).toHaveBeenCalledTimes(panel ? 1 : 0);
      if (boundary === 'note') expect(appState.caretakerNoteReady).toBe(false);
      else expect(requests.some(([url]) => url.startsWith('/api/caretaker-note?'))).toBe(false);
      expect(requests).toContainEqual(['/api/terrariums', 'GET']);
      expect(showConfirmDialog).toHaveBeenCalledOnce();
      held();
      paint();
      expectNotice(heldMiss + retryCopy, ['Refresh restore status']);
      expect(saved()).toEqual(pointer);
      expect(q('care').value).toBe(boundary === 'dirty' ? 'newer edit'
        : ['registry', 'configuration', 'baseline'].includes(boundary) ? 'unsaved' : 'current from disk');
      expect(loadBaseline).toHaveBeenCalledTimes(['dirty', 'registry', 'configuration'].includes(boundary) ? 0 : 1);
      retry = true;
      q('btn-staged-restore-refresh').click();
      await vi.waitFor(() => expect(appState.dataProtectionBusy).toBe(false));
      expect(output()).toContain('still unknown');
      expect(section().textContent).not.toContain('already-staged archive remains available');
      expectNotice(released);
      expect(backup.experimentalBackupWorkStatus()).toMatchObject({ active: false, selectiveRecoveryOnly: false });
      const publication = q('restore-preview-output').firstChild;
      paint();
      backup.syncExperimentalBackupAvailability(false);
      paint();
      expectNotice(released);
      expect(q('restore-preview-output').firstChild).toBe(publication);
      settings.notifySettingsTabHidden();
      paint();
      expect(section().hidden).toBe(true);
      expect(output()).not.toContain('Editing can resume');
      expect(requests.every(([, method]) => method === 'GET')).toBe(true);
      expect(requests.filter(([url]) => url === '/api/terrariums')).toHaveLength(2);
      expect(loadTrends).toHaveBeenCalledTimes(active === 'trends' ? 2 : 0);
      if (boundary === 'note') expect(appState.caretakerNoteReady).toBe(true);
      else expect(requests.some(([url]) => url.startsWith('/api/caretaker-note?'))).toBe(false);
      expect(q('care').value).toBe('current from disk');
      expect(appState.activeTerrarium).toBe('fern');
      expect(setSelectedDateAndSync).not.toHaveBeenCalled();
      expect(appState.selectedDate).toBe(active === 'timeline' ? '2026-10-01' : boundary === 'registry' ? '2026-09-10' : '2026-09-09');
      expect(saved()).toBeNull();
      held(false);
    });
});
