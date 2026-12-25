import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { showToast } from '../../public/app/core/ui-primitives.js';
import {
  init,
  loadLiveMonitorModeSetting,
  resetLiveMonitorModeSetting,
  saveLiveMonitorModeSetting,
  setupLiveMonitorModeControls
} from '../../public/app/features/settings/live-monitor-mode.js';
import { appState, createInitialAppState } from '../../public/app/app-state.js';
import {
  confirmDiscardSettingsChanges,
  init as initSettingsState,
  invalidateSettingsForms,
  isSettingsFormDirty,
  resetSettingsDirtyTrackers
} from '../../public/app/features/settings/state.js';
import { init as initTerrariumManager, switchActiveTerrarium } from '../../public/app/features/terrarium-manager/index.js';
import { installScopedFetch } from '../../public/app/core/browser-compatibility.js';

const FORM_HTML = `
  <form id="live-monitor-mode-form" hidden>
    <h4>Live monitor mode</h4>
    <label class="form-check"><input type="checkbox" id="live-monitor-mode-toggle" class="switch-input" role="switch" aria-describedby="live-monitor-mode-status"> Live monitor mode <span class="switch-state" aria-hidden="true"></span></label>
    <p id="live-monitor-mode-status" role="status" aria-live="polite"></p>
    <button type="submit" class="btn secondary full-width">Save monitor mode</button>
  </form>
`;

const json = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

function boot({ role = 'owner', demoModeActive = false, activeTerrarium = 'custom-enclosure', fetchImpl } = {}) {
  document.body.innerHTML = FORM_HTML;
  // The module reads the shared app state (like the other Settings cards) for demo scope.
  appState.demoModeActive = demoModeActive;
  appState.activeTerrarium = activeTerrarium;
  const ctx = {
    state: appState,
    actions: { resetLiveMonitorModeSetting, loadLiveMonitorModeSetting },
    deps: {
      document,
      currentRole: () => role,
      getActiveTabId: () => 'tab-settings',
      fetch: fetchImpl || vi.fn(async () => json({ enabled: false })),
      showToast: vi.fn(),
      showConfirmDialog: vi.fn(async () => true),
      syncLiveMonitorMode: vi.fn()
    }
  };
  initSettingsState(ctx);
  init(ctx);
  setupLiveMonitorModeControls();
  return ctx;
}

const $ = id => document.getElementById(id);
const saveButton = () => $('live-monitor-mode-form').querySelector('button[type="submit"]');
const submit = () => saveLiveMonitorModeSetting({ preventDefault: vi.fn() });
const edit = enabled => {
  $('live-monitor-mode-toggle').checked = enabled;
  $('live-monitor-mode-toggle').dispatchEvent(new Event('change', { bubbles: true }));
};

beforeEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  Object.assign(appState, createInitialAppState());
});

afterEach(() => {
  appState.demoModeActive = false;
});

describe('settings live monitor mode — Owner control', () => {
  it('loads and reveals the control for the Owner, reflecting an enabled setting', async () => {
    const fetchMock = vi.fn(async () => json({ enabled: true }));
    boot({ fetchImpl: fetchMock });

    const loaded = await loadLiveMonitorModeSetting();

    expect(loaded).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/live-monitor-mode');
    expect($('live-monitor-mode-form').hidden).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
    expect($('live-monitor-mode-status').textContent).toContain('On.');
  });

  it('reflects a disabled setting without a helper line', async () => {
    boot({ fetchImpl: vi.fn(async () => json({ enabled: false })) });
    await loadLiveMonitorModeSetting();
    expect($('live-monitor-mode-toggle').checked).toBe(false);
    // The retired "Off (default)…" helper must not render; the form's own description carries the
    // feature's persistent explanation instead.
    expect($('live-monitor-mode-status').textContent).toBe('');
    expect($('live-monitor-mode-status').textContent).not.toContain('Off (default)');
  });

  it('prevents interaction and submission before the initial authoritative GET finishes', async () => {
    const pending = deferred();
    const fetchMock = vi.fn(() => pending.promise);
    boot({ fetchImpl: fetchMock });
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();

    const loading = loadLiveMonitorModeSetting();
    expect($('live-monitor-mode-form').hidden).toBe(false);
    expect($('live-monitor-mode-status').textContent).toBe('Loading live monitor mode…');
    $('live-monitor-mode-toggle').click();
    saveButton().click();
    await submit();
    expect($('live-monitor-mode-toggle').checked).toBe(false);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);

    pending.resolve(json({ enabled: true }));
    expect(await loading).toBe(true);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(true);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
    $('live-monitor-mode-toggle').click();
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it.each(['http', 'network', 'invalid JSON', 'missing value'])(
    'keeps a failed initial GET (%s) read-only until reopening loads the saved value',
    async failure => {
      const failed = failure === 'http' ? json({}, { ok: false, status: 500 })
        : failure === 'invalid JSON' ? { ok: true, json: async () => { throw new Error('Invalid JSON'); } }
          : json({});
      const retry = deferred();
      const fetchMock = vi.fn();
      if (failure === 'network') fetchMock.mockRejectedValueOnce(new Error('Offline'));
      else fetchMock.mockResolvedValueOnce(failed);
      fetchMock.mockImplementationOnce(() => retry.promise);
      boot({ fetchImpl: fetchMock });

      expect(await loadLiveMonitorModeSetting()).toBe(false);
      expect($('live-monitor-mode-status').textContent).toBe(
        'Live monitor mode could not be loaded. Reopen Settings to retry. Editing is unavailable until it loads.'
      );
      expect($('live-monitor-mode-toggle').disabled).toBe(true);
      expect(saveButton().disabled).toBe(true);
      $('live-monitor-mode-toggle').click();
      saveButton().click();
      await submit();
      expect($('live-monitor-mode-toggle').checked).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);

      const reloading = loadLiveMonitorModeSetting();
      expect($('live-monitor-mode-toggle').disabled).toBe(true);
      expect(saveButton().disabled).toBe(true);
      retry.resolve(json({ enabled: true }));
      expect(await reloading).toBe(true);
      expect($('live-monitor-mode-toggle').checked).toBe(true);
      expect($('live-monitor-mode-toggle').disabled).toBe(false);
      expect(saveButton().disabled).toBe(false);
      expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
    }
  );

  it.each(['success', 'failure'])('fences a late initial GET %s after a newer load and current draft', async result => {
    const initial = deferred();
    const current = deferred();
    const fetchMock = vi.fn().mockImplementationOnce(() => initial.promise)
      .mockImplementationOnce(() => current.promise);
    boot({ fetchImpl: fetchMock });
    const oldLoading = loadLiveMonitorModeSetting();
    const newLoading = loadLiveMonitorModeSetting();
    current.resolve(json({ enabled: true }));
    expect(await newLoading).toBe(true);
    edit(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);

    if (result === 'failure') initial.reject(new Error('Offline'));
    else initial.resolve(json({ enabled: true }));
    expect(await oldLoading).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(false);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect($('live-monitor-mode-status').textContent).toBe('Unsaved change. Save to apply.');
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('does not enable the control when an older GET succeeds but the newer GET failed', async () => {
    const initial = deferred();
    const fetchMock = vi.fn().mockImplementationOnce(() => initial.promise)
      .mockResolvedValueOnce(json({}, { ok: false, status: 500 }));
    boot({ fetchImpl: fetchMock });
    const oldLoading = loadLiveMonitorModeSetting();
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    initial.resolve(json({ enabled: true }));
    expect(await oldLoading).toBe(false);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect($('live-monitor-mode-status').textContent).toContain('Reopen Settings to retry.');
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);
  });

  it('preserves a current dirty owner on Settings reentry without refetching or marking clean', async () => {
    const fetchMock = vi.fn(async () => json({ enabled: false }));
    boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    edit(true);
    const status = $('live-monitor-mode-status').textContent;
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect($('live-monitor-mode-status').textContent).toBe(status);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('does not repaint or mark clean a draft created after a loaded form starts reloading', async () => {
    const reload = deferred();
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ enabled: false }))
      .mockImplementationOnce(() => reload.promise);
    boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    const loading = loadLiveMonitorModeSetting();
    // Another draft-restoring owner may populate the DOM while the native control is locked.
    edit(true);
    reload.resolve(json({ enabled: false }));
    expect(await loading).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect($('live-monitor-mode-status').textContent).toBe('Unsaved change. Save to apply.');
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('never reveals or fetches the control for a non-Owner', async () => {
    const fetchMock = vi.fn();
    boot({ role: 'keeper', fetchImpl: fetchMock });
    const loaded = await loadLiveMonitorModeSetting();
    expect(loaded).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('live-monitor-mode-form').hidden).toBe(true);
  });

  it('never reveals or fetches the control in Demo Mode', async () => {
    const fetchMock = vi.fn();
    boot({ demoModeActive: true, fetchImpl: fetchMock });
    const loaded = await loadLiveMonitorModeSetting();
    expect(loaded).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect($('live-monitor-mode-form').hidden).toBe(true);
  });

  it('announces errors and On locally but keeps Off audible when the local status clears', async () => {
    const ctx = boot({ fetchImpl: vi.fn().mockResolvedValueOnce(json({ enabled: false }))
      .mockResolvedValueOnce(json({}, { ok: false })).mockResolvedValueOnce(json({ enabled: true }))
      .mockResolvedValueOnce(json({ enabled: false })) });
    ctx.deps.showToast = showToast;
    await loadLiveMonitorModeSetting();
    for (const [enabled, text] of [[true, 'could not be saved'], [true, 'On.'], [false, '']]) {
      edit(enabled);
      await submit();
      const local = $('live-monitor-mode-status');
      expect(local.textContent).toContain(text);
      expect(Boolean(local.textContent)).toBe(enabled);
      const toast = document.querySelector('.toast');
      expect.soft(toast.getAttribute('role')).toBe(enabled ? null : 'status');
      expect.soft(toast.getAttribute('aria-hidden')).toBe(enabled ? 'true' : null);
      toast.remove();
    }
  });

  it('saves the toggle with a PUT and propagates the change to the Overview', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return json({ enabled: true });
      return json({ enabled: false });
    });
    const ctx = boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    $('live-monitor-mode-toggle').checked = true;

    $('live-monitor-mode-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect($('live-monitor-mode-status').textContent).toContain('On.'));

    const put = fetchMock.mock.calls.find(([, options]) => options?.method === 'PUT');
    expect(put[0]).toBe('/api/live-monitor-mode');
    expect(JSON.parse(put[1].body)).toEqual({ enabled: true });
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect(ctx.deps.showToast).toHaveBeenCalledWith('Live monitor mode on.', 'success');
    expect(ctx.deps.syncLiveMonitorMode).toHaveBeenCalledWith(true);
    expect($('live-monitor-mode-form').querySelector('button[type="submit"]').disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
  });

  it('keeps the control usable and reports an honest error when saving fails', async () => {
    const fetchMock = vi.fn(async (url, options = {}) => {
      if (options.method === 'PUT') return json({ error: 'Live monitor mode could not be saved.' }, { ok: false, status: 500 });
      return json({ enabled: false });
    });
    const ctx = boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    $('live-monitor-mode-toggle').checked = true;

    $('live-monitor-mode-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(ctx.deps.showToast).toHaveBeenCalledWith('Live monitor mode could not be saved.', 'error'));

    expect($('live-monitor-mode-status').textContent).toContain('could not be saved');
    expect(ctx.deps.syncLiveMonitorMode).not.toHaveBeenCalled();
    expect($('live-monitor-mode-form').querySelector('button[type="submit"]').disabled).toBe(false);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('preserves a failed-save draft on reentry and allows a save retry despite a late initial GET', async () => {
    const initial = deferred();
    const saveRetry = deferred();
    const fetchMock = vi.fn().mockImplementationOnce(() => initial.promise)
      .mockResolvedValueOnce(json({ enabled: false }))
      .mockResolvedValueOnce(json({}, { ok: false, status: 500 }))
      .mockImplementationOnce(() => saveRetry.promise);
    const ctx = boot({ fetchImpl: fetchMock });
    const oldLoading = loadLiveMonitorModeSetting();
    await loadLiveMonitorModeSetting();
    edit(true);
    await submit();
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect($('live-monitor-mode-status').textContent).toBe('Live monitor mode could not be saved.');
    expect($('live-monitor-mode-toggle').checked).toBe(true);

    const saving = submit();
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(saveButton().textContent).toBe('Saving…');
    await submit();
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    initial.resolve(json({ enabled: false }));
    expect(await oldLoading).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
    saveRetry.resolve(json({ enabled: true }));
    await saving;
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
    expect(ctx.deps.syncLiveMonitorMode).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('ignores a late initial GET after a retry has saved the canonical setting', async () => {
    const initial = deferred();
    const fetchMock = vi.fn().mockImplementationOnce(() => initial.promise)
      .mockResolvedValueOnce(json({ enabled: false }))
      .mockResolvedValueOnce(json({ enabled: true }));
    boot({ fetchImpl: fetchMock });
    const oldLoading = loadLiveMonitorModeSetting();
    await loadLiveMonitorModeSetting();
    edit(true);
    await submit();
    initial.resolve(json({ enabled: false }));
    expect(await oldLoading).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-status').textContent).toContain('On.');
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
  });

  it('marks the toggle dirty until it is saved', async () => {
    boot({ fetchImpl: vi.fn(async () => json({ enabled: false })) });
    await loadLiveMonitorModeSetting();
    $('live-monitor-mode-toggle').checked = true;
    $('live-monitor-mode-toggle').dispatchEvent(new Event('change', { bubbles: true }));
    expect($('live-monitor-mode-status').textContent).toContain('Unsaved change');
  });

  it('never saves for a non-Owner', async () => {
    const fetchMock = vi.fn();
    boot({ role: 'keeper', fetchImpl: fetchMock });
    await saveLiveMonitorModeSetting({ preventDefault: () => {} });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never saves in Demo Mode even if a real setting was previously loaded', async () => {
    const fetchMock = vi.fn(async () => json({ enabled: false }));
    boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    appState.demoModeActive = true;
    await submit();
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect($('live-monitor-mode-form').hidden).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('settings live monitor mode — snapshot reset lifecycle', () => {
  it.each(['explicit reset', 'form invalidation', 'registry reinitialization'])(
    'revokes editing on %s until authoritative reload establishes a new dirty owner',
    async reset => {
      const reload = deferred();
      const fetchMock = vi.fn().mockResolvedValueOnce(json({ enabled: true }))
        .mockImplementationOnce(() => reload.promise);
      const ctx = boot({ fetchImpl: fetchMock });
      await loadLiveMonitorModeSetting();
      const oldTracker = appState.settingsDirtyTrackers.liveMonitorMode;

      if (reset === 'explicit reset') resetSettingsDirtyTrackers(['liveMonitorMode']);
      else if (reset === 'form invalidation') invalidateSettingsForms();
      else initSettingsState(ctx);
      expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);
      if (reset === 'registry reinitialization') expect(appState.settingsDirtyTrackers.liveMonitorMode).not.toBe(oldTracker);
      expect($('live-monitor-mode-toggle').checked).toBe(true);
      expect($('live-monitor-mode-toggle').disabled).toBe(true);
      expect(saveButton().disabled).toBe(true);
      $('live-monitor-mode-toggle').click();
      await submit();
      expect($('live-monitor-mode-toggle').checked).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const loading = loadLiveMonitorModeSetting();
      expect($('live-monitor-mode-toggle').disabled).toBe(true);
      reload.resolve(json({ enabled: false }));
      expect(await loading).toBe(true);
      expect($('live-monitor-mode-toggle').checked).toBe(false);
      expect($('live-monitor-mode-toggle').disabled).toBe(false);
      expect(saveButton().disabled).toBe(false);
      expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(true);
      expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
      $('live-monitor-mode-toggle').click();
      expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
    }
  );

  it('keeps monitor readiness and dirty protection when only an unrelated snapshot resets', async () => {
    boot();
    await loadLiveMonitorModeSetting();
    edit(true);
    resetSettingsDirtyTrackers(['sensorAssignment']);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('confirmed discard revokes readiness without accepting edited DOM as saved data', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ enabled: false }))
      .mockResolvedValueOnce(json({}, { ok: false, status: 500 }))
      .mockResolvedValueOnce(json({ enabled: false }));
    const ctx = boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    edit(true);

    expect(await confirmDiscardSettingsChanges({ dirtyKeys: ['liveMonitorMode'] })).toBe(true);
    expect(ctx.deps.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Discard unsaved Settings changes?',
      message: 'You have unsaved changes in Live monitor mode. Discard them and leave Settings?'
    }));
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);
    expect(await loadLiveMonitorModeSetting()).toBe(true);
    expect($('live-monitor-mode-toggle').checked).toBe(false);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
  });

  it('cancelling discard preserves the editable dirty owner and makes no reload request', async () => {
    const fetchMock = vi.fn(async () => json({ enabled: false }));
    const ctx = boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    edit(true);
    ctx.deps.showConfirmDialog.mockResolvedValue(false);

    expect(await confirmDiscardSettingsChanges({ dirtyKeys: ['liveMonitorMode'] })).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(false);
    expect(saveButton().disabled).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])('fences a stale GET %s crossing an actual snapshot reset', async result => {
    const initial = deferred();
    const fetchMock = vi.fn().mockImplementationOnce(() => initial.promise)
      .mockResolvedValueOnce(json({ enabled: false }));
    boot({ fetchImpl: fetchMock });
    const loading = loadLiveMonitorModeSetting();
    resetSettingsDirtyTrackers(['liveMonitorMode']);
    const status = $('live-monitor-mode-status').textContent;

    if (result === 'success') initial.resolve(json({ enabled: true }));
    else initial.reject(new Error('Offline'));
    expect(await loading).toBe(false);
    expect($('live-monitor-mode-toggle').checked).toBe(false);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect($('live-monitor-mode-status').textContent).toBe(status);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);

    expect(await loadLiveMonitorModeSetting()).toBe(true);
    $('live-monitor-mode-toggle').click();
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('Settings rebinding cannot retain readiness from a registry it replaced', async () => {
    const ctx = boot();
    await loadLiveMonitorModeSetting();
    initSettingsState(ctx);
    init(ctx);
    setupLiveMonitorModeControls();
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);
    expect(await loadLiveMonitorModeSetting()).toBe(true);
    $('live-monitor-mode-toggle').click();
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('switching enclosure while Settings stays open reloads authority before allowing new edits', async () => {
    const reload = deferred();
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ enabled: true }))
      .mockImplementationOnce(() => reload.promise);
    const ctx = boot({ fetchImpl: fetchMock });
    await loadLiveMonitorModeSetting();
    appState.terrariumsRegistry = [
      { id: 'custom-enclosure', name: 'First', theme: 'tropical' },
      { id: 'another-enclosure', name: 'Second', theme: 'wetlands' }
    ];
    ctx.deps.confirmDiscardSettingsChanges = confirmDiscardSettingsChanges;
    ctx.deps.captureSettingsContext = () => ({ terrarium: appState.activeTerrarium });
    // Keep the unrelated config read outside this bounded monitor fixture.
    ctx.deps.hasPendingSettingsWrite = () => true;
    initTerrariumManager(ctx);

    expect(await switchActiveTerrarium('another-enclosure')).toBe(true);
    expect(appState.activeTerrarium).toBe('another-enclosure');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);

    reload.resolve(json({ enabled: true }));
    await vi.waitFor(() => expect($('live-monitor-mode-toggle').disabled).toBe(false));
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
    $('live-monitor-mode-toggle').click();
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });

  it('fences a save crossing reset and resumes canonical loading only after its protected body read settles', async () => {
    const body = deferred();
    const reload = deferred();
    const readBody = vi.fn(() => body.promise);
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ enabled: false }))
      .mockResolvedValueOnce({ ok: true, json: readBody })
      .mockImplementationOnce(() => reload.promise);
    const ctx = boot({ fetchImpl: fetchMock });
    ctx.deps.fetch = installScopedFetch(ctx, { fetch: fetchMock });
    await loadLiveMonitorModeSetting();
    edit(true);
    const saving = submit();
    await vi.waitFor(() => expect(readBody).toHaveBeenCalledTimes(1));
    expect(appState.pendingBrowserWrites).toBe(1);

    invalidateSettingsForms();
    expect(await loadLiveMonitorModeSetting()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(saveButton().disabled).toBe(true);
    expect(appState.pendingBrowserWrites).toBe(1);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);

    body.resolve({ enabled: true });
    await saving;
    expect(appState.pendingBrowserWrites).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(ctx.deps.syncLiveMonitorMode).not.toHaveBeenCalled();
    expect(ctx.deps.showToast).not.toHaveBeenCalled();
    expect($('live-monitor-mode-toggle').checked).toBe(true);
    expect($('live-monitor-mode-toggle').disabled).toBe(true);
    expect(appState.settingsDirtyTrackers.liveMonitorMode.hasBaseline()).toBe(false);

    reload.resolve(json({ enabled: false }));
    await vi.waitFor(() => expect($('live-monitor-mode-toggle').disabled).toBe(false));
    expect($('live-monitor-mode-toggle').checked).toBe(false);
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(false);
    $('live-monitor-mode-toggle').click();
    expect(isSettingsFormDirty('liveMonitorMode')).toBe(true);
  });
});

describe('settings live monitor mode — markup contract', () => {
  const fragment = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');

  it('uses the concise auto-start helper copy and drops the long paragraph (IR-08)', () => {
    expect(fragment).toContain('Start live view for all configured cameras when Overview opens.');
    expect(fragment).not.toContain('a wall for checking many enclosures at once');
    expect(fragment).not.toContain('It keeps continuous camera bandwidth in use');
  });
});
