import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import {
  demoAssetImageUrl,
  init,
  refreshDemoModeRibbon,
  resetDemoMode,
  startDemoModeFromOnboarding,
  autoEnterDemoSandboxForDemoRole,
  exitDemoMode
} from '../../public/app/features/backup-restore/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
  appState.auth = { role: null };
});

describe('backup/restore demo-mode feature seam', () => {
  it.each(['ob-theme', 'ob-camera', 'ob-sensors', 'ob-has-resident'])('confirms Demo entry for an isolated %s change', async id => {
    document.body.innerHTML = `<div id="onboarding-overlay"><select id="ob-theme"><option>tropical</option><option>wetlands</option></select>
      <input type="checkbox" id="ob-camera"><input type="checkbox" id="ob-sensors"><input type="checkbox" id="ob-has-resident" checked></div>`;
    const control = document.getElementById(id);
    if (id === 'ob-theme') control.value = 'wetlands';
    else control.checked = !control.checked;
    const showConfirmDialog = vi.fn(async () => false);
    init({ state: {}, deps: { document, window }, actions: { showConfirmDialog } });
    vi.stubGlobal('fetch', vi.fn());
    await startDemoModeFromOnboarding();
    expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Discard terrarium setup?' }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it('preserves active restore recovery and blocks Demo provisioning', async () => {
    const key = 'terrarium_selective_restore_job_v2';
    const recovery = JSON.stringify({ id: 'example-job', sha256: 'a'.repeat(64) });
    window.localStorage.setItem(key, recovery);
    try {
      const actions = { showToast: vi.fn(), invalidateEvidenceViews: vi.fn(), closeOnboarding: vi.fn() };
      init({ state: {}, deps: { document, window }, actions });
      vi.stubGlobal('fetch', vi.fn());
      await startDemoModeFromOnboarding();
      expect(fetch).not.toHaveBeenCalled();
      expect(actions.invalidateEvidenceViews).not.toHaveBeenCalled();
      expect(actions.closeOnboarding).not.toHaveBeenCalled();
      expect(actions.showToast).toHaveBeenCalledWith(expect.stringContaining('current operation'), 'info');
      expect(window.localStorage.getItem(key)).toBe(recovery);
    } finally { window.localStorage.removeItem(key); }
  });

  it('checks for a protected export that starts during Demo confirmation', async () => {
    let running = false;
    const actions = { anySettingsFormDirty: () => true, confirmDiscardSettingsChanges: async () => { running = true; return true; },
      invalidateEvidenceViews: vi.fn(), showToast: vi.fn() };
    const deps = { document, window, experimentalWorkStatus: () => ({ blue_whale: { legacyActive: running } }) };
    init({ state: {}, deps, actions });
    vi.stubGlobal('fetch', vi.fn());
    await startDemoModeFromOnboarding();
    expect(running).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    expect(actions.invalidateEvidenceViews).not.toHaveBeenCalled();
  });

  it.each(['provision', 'reset', 'exit', 'incomplete reset', 'unchanged generation'])(
    'holds outgoing editors through an unconfirmed %s without repeating the request', async action => {
      document.body.innerHTML = '<section class="tab-pane"><input id="draft" value="Private draft"></section>';
      const demo = action !== 'provision';
      const state = { demoModeActive: demo, demoTerrariumId: demo ? 'example' : null,
        demoWorkspaceGeneration: demo ? 'a'.repeat(32) : null, terrariumsRegistry: [{ id: 'example' }] };
      const actions = { showConfirmDialog: vi.fn(async () => true), showToast: vi.fn(), setOnboardingError: vi.fn(),
        invalidateSettingsForms: vi.fn(), fetchTerrariums: vi.fn() };
      const sent = [];
      vi.stubGlobal('fetch', vi.fn(async (url, options) => {
        if (url === '/api/auth/status') return { ok: true, json: async () => ({ enabled: true, authenticated: true }) };
        sent.push([url, options]);
        if (action === 'incomplete reset') return { ok: true, json: async () => ({ terrariumId: 'example' }) };
        if (action === 'unchanged generation') return { ok: true, json: async () => ({ terrariumId: 'example', generation: 'a'.repeat(32) }) };
        throw new Error('Committed, reply lost');
      }));
      init({ state, deps: { document, window }, actions });
      const change = !demo ? startDemoModeFromOnboarding : action === 'exit' ? exitDemoMode : resetDemoMode;
      await change();
      await change();
      expect(sent).toHaveLength(1);
      expect(sent[0][1].headers?.['X-Gaia-Demo-Generation']).toBe(demo ? 'a'.repeat(32) : undefined);
      expect(state.demoRecoveryRequired).toBe(true);
      expect(document.querySelector('.tab-pane').inert).toBe(true);
      expect(document.getElementById('draft').value).toBe('Private draft');
      expect(actions.invalidateSettingsForms).not.toHaveBeenCalled();
    });

  it.each(['provision', 'reset', 'exit'])('a gateway timeout cannot release editors before a late %s commit', async action => {
    document.body.innerHTML = `<section id="app-loading-splash" hidden><h1 id="app-loading-splash-title"></h1>
      <p id="app-loading-splash-copy"></p><button id="app-loading-splash-retry">Reload</button></section>
      <section class="tab-pane"><input id="draft" value="Original"></section>`;
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const demo = action !== 'provision';
    const user = { id: 'synthetic', role: 'owner' };
    const state = { auth: { userId: user.id, role: user.role }, activeTerrarium: 'example', demoModeActive: demo,
      demoTerrariumId: demo ? 'example' : null, demoWorkspaceGeneration: demo ? 'a'.repeat(32) : null,
      caretakerDraftActor: () => true, caretakerDrafts: new Map([['example:2026-05-01:enclosure', 'Unsent draft']]),
      terrariumsRegistry: [{ id: 'example', name: 'Example' }] };
    const actions = { showConfirmDialog: vi.fn(async () => true), showToast: vi.fn(), setOnboardingError: vi.fn() };
    let committed = false;
    const mutations = [];
    const ok = data => ({ ok: true, json: async () => data });
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      if (url === '/api/auth/status') return ok({ enabled: true, authenticated: true, user });
      if (url === '/api/demo/status') return ok({ provisioned: committed ? action !== 'exit' : demo,
        terrariumId: 'example', generation: committed ? 'b'.repeat(32) : state.demoWorkspaceGeneration });
      if (url === '/api/terrariums') return ok({ scope: demo ? 'demo' : 'real', terrariums: state.terrariumsRegistry });
      mutations.push(options.method);
      return { ok: false, status: 504, json: async () => ({ error: 'Gateway timeout' }) };
    }));
    init({ state, deps: { document, window }, actions });
    const change = !demo ? startDemoModeFromOnboarding : action === 'exit' ? exitDemoMode : resetDemoMode;
    await change();
    expect(state.demoRecoveryRequired).toBe(true);
    const review = document.querySelector('#app-loading-splash .btn');
    const notes = document.querySelector('#app-loading-splash textarea');
    review.click();
    await vi.waitFor(() => expect(notes.value).toContain('Unsent draft'));
    expect(notes.readOnly).toBe(true);
    expect(document.querySelector('.tab-pane').inert).toBe(true);
    window.dispatchEvent(new Event('blur'));
    expect(notes.value).toBe('');
    committed = true;
    await change();
    review.click();
    await vi.waitFor(() => expect(review.disabled).toBe(false));
    expect(notes.value).toBe('');
    expect(notes.hidden).toBe(true);
    expect(mutations).toEqual([action === 'exit' ? 'DELETE' : 'POST']);
    expect(document.querySelector('.tab-pane').inert).toBe(true);
    expect(document.getElementById('draft').value).toBe('Original');
  });

  it('provisions demo mode and refreshes dashboard actions through registered seams', async () => {
    document.body.innerHTML = `
      <button id="btn-start-demo-mode">🧪 Explore Demo</button>
      <div id="demo-mode-ribbon" hidden></div>
      <input id="date-select">
    `;
    const state = {
      onboardingInitial: true,
      demoModeActive: false,
      demoTerrariumId: null,
      selectedDate: '2026-07-10',
      activeTerrarium: 'gaia'
    };
    const actions = {
      closeOnboarding: vi.fn(),
      fetchTerrariums: vi.fn(() => {
        state.activeTerrarium = 'demo-arcadia';
        return Promise.resolve({ needsSetup: false });
      }),
      applyTerrariumSettings: vi.fn(),
      fetchConfig: vi.fn(() => Promise.resolve()),
      fetchData: vi.fn(() => Promise.resolve()),
      fetchLastSighting: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      loadOnboardingChecklist: vi.fn(),
      syncStateToUrl: vi.fn(),
      getActiveTabId: vi.fn(() => 'tab-report'),
      showToast: vi.fn(),
      setOnboardingError: vi.fn()
    };
    init({ state, deps: { document, window }, actions });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ enabled: true, authenticated: true })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          provisioned: true,
          terrariumId: 'demo-arcadia',
          generation: 'a'.repeat(32),
          anchorDate: '2026-07-12'
        })
      }));

    await startDemoModeFromOnboarding();

    expect(fetch).toHaveBeenCalledWith('/api/demo/provision', { method: 'POST' });
    expect(state.onboardingInitial).toBe(false);
    expect(state.demoModeActive).toBe(true);
    expect(state.demoTerrariumId).toBe('demo-arcadia');
    expect(state.demoWorkspaceGeneration).toBe('a'.repeat(32));
    expect(state.selectedDate).toBe('2026-07-12');
    expect(document.getElementById('demo-mode-ribbon').hidden).toBe(false);
    expect(document.getElementById('date-select').value).toBe('2026-07-12');
    expect(actions.fetchTerrariums).toHaveBeenCalled();
    expect(actions.fetchData).toHaveBeenCalled();
    expect(actions.fetchLastSighting).not.toHaveBeenCalled();
    expect(actions.syncStateToUrl).toHaveBeenCalledWith('2026-07-12', 'tab-report', 'demo-arcadia');
    expect(actions.showToast).toHaveBeenCalledWith(expect.stringContaining('Demo workspace is ready'), 'success');
  });

  it('keeps the launcher disabled when Local Auth authentication fails', async () => {
    document.body.innerHTML = `
      <button id="btn-start-demo-mode">🧪 Explore Demo</button>
      <p id="demo-launcher-status"></p>
    `;
    const actions = { setOnboardingError: vi.fn() };
    init({
      state: { demoModeActive: false },
      deps: { document, window },
      actions
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: false, authenticated: false })
    }));

    await startDemoModeFromOnboarding();

    const button = document.getElementById('btn-start-demo-mode');
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.dataset.demoLauncherAvailable).toBe('false');
    expect(document.getElementById('demo-launcher-status').textContent)
      .toBe('Enable Local Auth and sign in to use the demo.');
    expect(actions.setOnboardingError).toHaveBeenCalledWith(
      'Enable Local Auth and sign in to use the demo.'
    );
  });

  it('auto-enters demo sandbox for demo role with an unprovisioned session', async () => {
    document.body.innerHTML = `
      <div id="demo-mode-ribbon" hidden></div>
      <input id="date-select">
    `;
    appState.auth = { role: 'demo' };
    const state = {
      demoModeActive: false,
      demoTerrariumId: null,
      selectedDate: '2026-07-10',
      activeTerrarium: null
    };
    const actions = {
      fetchTerrariums: vi.fn(() => {
        state.activeTerrarium = 'demo-arcadia';
        return Promise.resolve({ needsSetup: false });
      }),
      applyTerrariumSettings: vi.fn(),
      fetchConfig: vi.fn(() => Promise.resolve()),
      fetchData: vi.fn(() => Promise.resolve()),
      fetchLastSighting: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      loadOnboardingChecklist: vi.fn(),
      syncStateToUrl: vi.fn(),
      getActiveTabId: vi.fn(() => 'tab-report'),
      showToast: vi.fn()
    };
    init({ state, deps: { document, window }, actions });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        provisioned: true,
        terrariumId: 'demo-arcadia',
        generation: 'a'.repeat(32),
        anchorDate: '2026-07-12'
      })
    }));

    await autoEnterDemoSandboxForDemoRole();

    expect(fetch).toHaveBeenCalledWith('/api/demo/provision', { method: 'POST' });
    expect(state.demoModeActive).toBe(true);
    expect(state.demoTerrariumId).toBe('demo-arcadia');
    expect(state.selectedDate).toBe('2026-07-12');
    expect(document.getElementById('demo-mode-ribbon').hidden).toBe(false);
    expect(document.getElementById('date-select').value).toBe('2026-07-12');
    expect(actions.fetchTerrariums).toHaveBeenCalled();
    expect(actions.fetchData).toHaveBeenCalled();
    expect(actions.fetchLastSighting).not.toHaveBeenCalled();
    expect(actions.syncStateToUrl).toHaveBeenCalledWith('2026-07-12', 'tab-report', 'demo-arcadia');
  });

  it('does not re-provision for demo role when demo mode is already active', async () => {
    appState.auth = { role: 'demo' };
    const state = { demoModeActive: true };
    init({ state, deps: { document, window }, actions: {} });
    vi.stubGlobal('fetch', vi.fn());

    await autoEnterDemoSandboxForDemoRole();

    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['expired', 'oversized'])('reprovisions the reviewed %s workspace without activating its old generation', async reason => {
    appState.auth = { role: 'demo' };
    const state = { demoModeActive: false, trendCharts: {} };
    const actions = { fetchTerrariums: async () => ({ needsSetup: false }), getActiveTabId: () => 'tab-overview' };
    init({ state, deps: { document, window }, actions });
    const old = '1'.repeat(32), next = '2'.repeat(32);
    const response = data => ({ ok: true, json: async () => data });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(response({ provisioned: true, terrariumId: 'example', generation: old, [reason]: true }))
      .mockResolvedValueOnce(response({ terrariumId: 'example', generation: next })));
    await refreshDemoModeRibbon({ enabled: true, authenticated: true });
    expect(state.demoWorkspaceGeneration).toBeNull();
    expect(state.demoModeActive).toBe(false);
    await autoEnterDemoSandboxForDemoRole();
    expect(fetch).toHaveBeenLastCalledWith('/api/demo/provision', { method: 'POST', headers: { 'X-Gaia-Demo-Generation': old } });
    expect(state.demoWorkspaceGeneration).toBe(next);
    expect(state.inactiveDemoGeneration).toBeNull();
  });

  it('does not auto-enter demo sandbox for owner role', async () => {
    appState.auth = { role: 'owner' };
    const state = { demoModeActive: false };
    init({ state, deps: { document, window }, actions: {} });
    vi.stubGlobal('fetch', vi.fn());

    await autoEnterDemoSandboxForDemoRole();

    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not auto-enter demo sandbox for keeper role', async () => {
    appState.auth = { role: 'keeper' };
    const state = { demoModeActive: false };
    init({ state, deps: { document, window }, actions: {} });
    vi.stubGlobal('fetch', vi.fn());

    await autoEnterDemoSandboxForDemoRole();

    expect(fetch).not.toHaveBeenCalled();
  });

  it('surfaces a toast without crashing when demo auto-provision fails', async () => {
    appState.auth = { role: 'demo' };
    const state = { demoModeActive: false };
    const actions = { showToast: vi.fn() };
    init({ state, deps: { document, window }, actions });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'Demo provisioning unavailable.' })
    }));

    await autoEnterDemoSandboxForDemoRole();

    expect(fetch).toHaveBeenCalledWith('/api/demo/provision', { method: 'POST' });
    expect(state.demoModeActive).not.toBe(true);
    expect(actions.showToast).toHaveBeenCalledWith('Demo provisioning unavailable.', 'error');
  });

  it('does not request demo status without authenticated Local Auth and resolves committed assets', async () => {
    document.body.innerHTML = `
      <button id="btn-start-demo-mode" title="stale title">Explore Demo</button>
      <p id="demo-launcher-status"></p>
      <div id="demo-mode-ribbon"></div>
    `;
    const state = { demoModeActive: true };
    init({ state, deps: { document, window }, actions: {} });
    window.localStorage.setItem('terrarium-demo-active', '1');
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ enabled: false, authenticated: false })
    })));

    await refreshDemoModeRibbon();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/auth/status');
    expect(state.demoModeActive).toBe(false);
    expect(document.getElementById('demo-mode-ribbon').hidden).toBe(true);
    expect(document.getElementById('btn-start-demo-mode')).toHaveProperty('disabled', true);
    expect(document.getElementById('btn-start-demo-mode').getAttribute('aria-describedby'))
      .toBe('demo-launcher-status');
    expect(document.getElementById('btn-start-demo-mode').hasAttribute('title')).toBe(false);
    expect(document.getElementById('demo-launcher-status').textContent)
      .toBe('Enable Local Auth and sign in to use the demo.');
    expect(demoAssetImageUrl('demo://assets/arcadia-overview-night'))
      .toBe('/api/images/timelapse/demo-asset/arcadia-overview-night');
    expect(demoAssetImageUrl('not-a-demo-asset')).toBe('');
  });

  it('replaces every real global control surface with accessible Demo Mode explanations', async () => {
    document.body.innerHTML = `
      <div id="demo-mode-ribbon" hidden></div>
      <div id="diagnostics-live-actions"></div>
      <div id="diagnostics-live-content"></div>
      <div id="diagnostics-demo-unavailable" hidden></div>
      <div id="data-protection-live-controls"></div>
      <div id="data-protection-demo-unavailable" hidden></div>
      <div id="support-diagnostics-live-controls"></div>
      <div id="support-diagnostics-demo-unavailable" hidden></div>
      <div id="manage-terrariums-live-controls"></div>
      <div id="manage-terrariums-demo-unavailable" hidden></div>
    `;
    const state = { demoModeActive: false };
    init({ state, deps: { document, window }, actions: {} });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ enabled: true, authenticated: true })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ provisioned: true, generation: 'b'.repeat(32) })
      }));

    await refreshDemoModeRibbon();

    expect(state.demoModeActive).toBe(true);
    expect(state.demoWorkspaceGeneration).toBe('b'.repeat(32));
    for (const id of [
      'diagnostics-live-actions',
      'diagnostics-live-content',
      'data-protection-live-controls',
      'support-diagnostics-live-controls',
      'manage-terrariums-live-controls'
    ]) {
      expect(document.getElementById(id).hidden).toBe(true);
    }
    for (const id of [
      'diagnostics-demo-unavailable',
      'data-protection-demo-unavailable',
      'support-diagnostics-demo-unavailable',
      'manage-terrariums-demo-unavailable'
    ]) {
      expect(document.getElementById(id).hidden).toBe(false);
    }
  });

  it('rejects expired Demo status and clears stale Demo content before registry loading', async () => {
    document.body.innerHTML = `
      <button id="btn-start-demo-mode">Explore Demo</button>
      <div id="demo-mode-ribbon"></div>
    `;
    const state = {
      demoModeActive: true,
      demoTerrariumId: 'demo-arcadia',
      currentObservations: [{ demo: true }],
      currentReport: { demo: true },
      trendCharts: {}
    };
    const actions = { invalidateSettingsForms: vi.fn() };
    init({ state, deps: { document, window }, actions });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ enabled: true, authenticated: true })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          provisioned: true,
          terrariumId: 'demo-arcadia',
          expired: true,
          oversized: false
        })
      }));

    await refreshDemoModeRibbon();

    expect(state.demoModeActive).toBe(false);
    expect(state.demoTerrariumId).toBeNull();
    expect(state.currentObservations).toEqual([]);
    expect(state.currentUploads).toEqual([]);
    expect(document.getElementById('demo-mode-ribbon').hidden).toBe(true);
  });

  for (const operation of [resetDemoMode, exitDemoMode]) {
    it.each(['pending', 'failed', 'changed generation', 'recheck during confirmation'])(
      `${operation.name} requires current verified access: %s`, async situation => {
        const state = { demoModeActive: true, demoTerrariumId: 'demo-arcadia', demoWorkspaceGeneration: 'a'.repeat(32),
          experimentalFeatures: { recordCheckRequired: ['pending', 'failed'].includes(situation), recordProbe: situation === 'pending' } };
        const answer = Promise.withResolvers();
        const actions = { showToast: vi.fn(), showConfirmDialog: vi.fn(() => answer.promise), anySettingsFormDirty: () => true,
          confirmDiscardSettingsChanges: vi.fn(() => answer.promise), recheckRecordAccount: vi.fn() };
        init({ state, deps: { document, window }, actions });
        vi.stubGlobal('fetch', vi.fn());
        const work = operation();
        if (situation === 'changed generation') state.demoWorkspaceGeneration = 'b'.repeat(32);
        if (situation === 'recheck during confirmation') state.experimentalFeatures.recordCheckRequired = true;
        answer.resolve(true);
        await work;
        expect(fetch).not.toHaveBeenCalled();
        expect(state.demoModeActive).toBe(true);
      });
  }

  it('confirms and restores the pristine scenario through the authenticated reset lifecycle', async () => {
    document.body.innerHTML = `
      <button id="btn-reset-demo-mode">Reset Demo</button>
      <input id="date-select">
    `;
    const state = {
      demoModeActive: true,
      demoTerrariumId: 'demo-arcadia',
      demoWorkspaceGeneration: 'b'.repeat(32),
      selectedDate: '2026-07-10',
      activeTerrarium: 'demo-arcadia'
    };
    const actions = {
      showConfirmDialog: vi.fn().mockResolvedValue(true),
      readJsonResponse: vi.fn(async resp => resp.json()),
      fetchTerrariums: vi.fn().mockResolvedValue({ needsSetup: false }),
      applyTerrariumSettings: vi.fn(),
      fetchConfig: vi.fn().mockResolvedValue(),
      fetchData: vi.fn().mockResolvedValue(),
      fetchLastSighting: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      loadOnboardingChecklist: vi.fn(),
      syncStateToUrl: vi.fn(),
      getActiveTabId: vi.fn(() => 'tab-report'),
      showToast: vi.fn()
    };
    init({ state, deps: { document, window }, actions });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ terrariumId: 'demo-arcadia', anchorDate: '2026-07-12', generation: 'c'.repeat(32) })
    }));

    await resetDemoMode();

    expect(actions.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Reset Arcadia demo?',
      confirmLabel: 'Reset Demo'
    }));
    expect(fetch).toHaveBeenCalledWith('/api/demo/reset', { method: 'POST', headers: { 'X-Gaia-Demo-Generation': 'b'.repeat(32) } });
    expect(state.demoWorkspaceGeneration).toBe('c'.repeat(32));
    expect(state.selectedDate).toBe('2026-07-12');
    expect(document.getElementById('date-select').value).toBe('2026-07-12');
    expect(actions.fetchData).toHaveBeenCalled();
    expect(actions.syncStateToUrl).toHaveBeenCalledWith('2026-07-12', 'tab-report', 'demo-arcadia');
    expect(document.getElementById('btn-reset-demo-mode')).toHaveProperty('disabled', false);
  });

  it('keeps current Demo state after a definitive refusal and verified original scope', async () => {
    document.body.innerHTML = `
      <button id="btn-reset-demo-mode">Reset Demo</button>
      <div id="demo-mode-ribbon"></div>
      <input id="date-select" value="2026-07-10">
    `;
    const state = {
      demoModeActive: true,
      demoTerrariumId: 'demo-arcadia',
      demoWorkspaceGeneration: 'a'.repeat(32),
      selectedDate: '2026-07-10',
      activeTerrarium: 'demo-arcadia'
    };
    const actions = {
      showConfirmDialog: vi.fn().mockResolvedValue(true),
      readJsonResponse: vi.fn(async resp => resp.json()),
      fetchTerrariums: vi.fn(),
      fetchData: vi.fn(),
      syncStateToUrl: vi.fn(),
      showToast: vi.fn()
    };
    init({ state, deps: { document, window }, actions });
    state.auth = { userId: 'synthetic', role: 'owner' };
    const ok = body => ({ ok: true, json: async () => body });
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, json: async () => ({ code: 'DEMO_AUTH_REQUIRED', error: 'Reset failed safely.' }) })
      .mockResolvedValueOnce(ok({ enabled: true, authenticated: true, user: { id: 'synthetic', role: 'owner' } }))
      .mockResolvedValueOnce(ok({ provisioned: true, terrariumId: 'demo-arcadia', generation: 'a'.repeat(32) }))
      .mockResolvedValueOnce(ok({ scope: 'demo', terrariums: [{ id: 'demo-arcadia' }] })));

    await resetDemoMode();

    expect(state.selectedDate).toBe('2026-07-10');
    expect(state.demoTerrariumId).toBe('demo-arcadia');
    expect(state.demoWorkspaceGeneration).toBe('a'.repeat(32));
    expect(state.demoTransition).toBe(false);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/demo/reset', '/api/auth/status', '/api/demo/status', '/api/terrariums']);
    expect(actions.fetchTerrariums).not.toHaveBeenCalled();
    expect(actions.fetchData).not.toHaveBeenCalled();
    expect(actions.syncStateToUrl).not.toHaveBeenCalled();
    expect(actions.showToast).toHaveBeenCalledWith('Reset failed safely.', 'error');
    expect(actions.showToast).not.toHaveBeenCalledWith(
      'Arcadia was restored to its pristine synthetic scenario.',
      'success'
    );
  });

  it('clears Demo caches and restores the real enclosure when exiting', async () => {
    document.body.innerHTML = `
      <div id="demo-mode-ribbon"></div>
      <input id="date-select">
    `;
    const destroy = vi.fn();
    const state = {
      demoModeActive: true,
      demoTerrariumId: 'demo-arcadia',
      demoWorkspaceGeneration: 'a'.repeat(32),
      selectedDate: '2026-07-12',
      activeTerrarium: 'demo-arcadia',
      currentObservations: [{ demo: true }],
      currentReport: { demo: true },
      trendCharts: { humidity: { destroy } }
    };
    const actions = {
      fetchTerrariums: vi.fn(async () => {
        state.activeTerrarium = 'gaia';
        return { needsSetup: false };
      }),
      applyTerrariumSettings: vi.fn(),
      fetchConfig: vi.fn(),
      fetchData: vi.fn(),
      fetchLastSighting: vi.fn(),
      fetchAvailableReports: vi.fn(),
      fetchUnconfirmedSightings: vi.fn(),
      loadOnboardingChecklist: vi.fn(),
      getActiveTabId: vi.fn(() => 'tab-report'),
      syncStateToUrl: vi.fn(),
      showToast: vi.fn(),
      invalidateSettingsForms: vi.fn()
    };
    init({ state, deps: { document, window }, actions });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ deleted: true }) })));

    await exitDemoMode();

    expect(state.demoModeActive).toBe(false);
    expect(state.demoTerrariumId).toBeNull();
    expect(state.demoWorkspaceGeneration).toBeNull();
    expect(state.currentObservations).toEqual([]);
    expect(state.currentUploads).toEqual([]);
    expect(destroy).toHaveBeenCalled();
    expect(actions.fetchData).toHaveBeenCalled();
    expect(actions.syncStateToUrl).toHaveBeenCalledWith(
      '2026-07-12',
      'tab-report',
      'gaia',
      { replace: true }
    );
  });
});
