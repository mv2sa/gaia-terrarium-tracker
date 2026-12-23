import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';

function pathOf(input) {
  return new URL(typeof input === 'string' ? input : input?.url || '', window.location.origin).pathname;
}

afterEach(() => {
  // Each fixture boots a new shell on the same window. Retire the preceding
  // shell's foreground subscriptions before replacing its document and fetch.
  window.dispatchEvent(new Event('pagehide'));
  vi.resetModules();
  window.localStorage.clear();
  document.body.innerHTML = '';
  window.history.pushState({}, '', '/');
});

describe('experimental production composition seams', () => {
  it('keeps the shared app loader closed by default and requires an explicit experimental opt-in', async () => {
    await loadApp('?terrarium=gaia');
    const defaultState = (await import('../../public/app/app-state.js')).appState.experimentalFeatures;
    expect(defaultState?.features?.keeper_ai).not.toBe(true);
    expect(defaultState?.features?.blue_whale).not.toBe(true);
    expect(lastLoadedFetchMock.mock.calls.some(([input]) => {
      const path = pathOf(input);
      return path.startsWith('/api/backup/') || path.startsWith('/api/keeper-ai');
    })).toBe(false);

    await loadApp('?terrarium=gaia', { experimental: 'blue_whale' });
    const optedInState = (await import('../../public/app/app-state.js')).appState.experimentalFeatures;
    expect(optedInState?.features).toEqual({ blue_whale: true });
  });

  it('does not read the real experimental setting for a Demo session during native shell boot', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadApp('', { generated: true });
    const fetchMock = lastLoadedFetchMock;
    let demoScope = false;
    fetchMock.mockReset();
    fetchMock.mockImplementation(input => {
      const path = pathOf(input);
      if (path === '/api/auth/status') {
        return Promise.resolve({ ok: true, json: async () => ({
          enabled: true, authenticated: true, user: { id: 'demo-owner', role: 'owner' }
        }) });
      }
      if (path === '/api/demo/status') {
        demoScope = true;
        return Promise.resolve({ ok: true, json: async () => ({
          provisioned: true, expired: false, oversized: false, terrariumId: 'demo-synthetic'
        }) });
      }
      if (path === '/api/terrariums') {
        return Promise.resolve({ ok: true, json: async () => ({
          scope: demoScope ? 'demo' : 'real', default_terrarium: demoScope ? 'demo-synthetic' : 'gaia',
          terrariums: [{ id: demoScope ? 'demo-synthetic' : 'gaia', name: 'Synthetic enclosure', role: 'animal' }]
        }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({}) });
    });

    const shellReady = new Promise(resolve => window.addEventListener('terrarium-app-shell-ready', resolve, { once: true }));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await shellReady;

    expect((await import('../../public/app/app-state.js')).appState.demoModeActive).toBe(true);
    expect(fetchMock.mock.calls.some(([input]) => pathOf(input) === '/api/experimental-features')).toBe(false);
    expect(fetchMock.mock.calls.some(([input]) => {
      const path = pathOf(input);
      return path.startsWith('/api/backup/') || path.startsWith('/api/keeper-ai');
    })).toBe(false);
  });

  it.each(['transport', 'http', 'malformed', 'missing identity', 'local auth disabled'])('keeps the registry and holds writes after a failed boot account read (%s)', async failure => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await loadApp('?tab=tab-reports', { generated: true });
    const { appState } = await import('../../public/app/app-state.js');
    const response = data => ({ ok: true, json: async () => data });
    const registry = Promise.withResolvers();
    const disabled = failure === 'local auth disabled';
    let checks = 0;
    const fetch = lastLoadedFetchMock.mockImplementation(async input => {
      switch (pathOf(input)) {
        case '/api/auth/status':
          if (++checks > 1) return response(disabled ? { enabled: false, authenticated: false, user: null }
            : { enabled: true, authenticated: true, user: { id: 'another-owner', role: 'owner' } });
          if (failure === 'transport' || disabled) throw new Error('Status unavailable');
          if (failure === 'missing identity') return response({ enabled: true, authenticated: true, user: { role: 'keeper' } });
          return failure === 'http' ? { ok: false, status: 503 } : response({});
        case '/api/terrariums': return registry.promise;
        case '/api/experimental-features': return response({ features: { keeper_ai: false, blue_whale: false } });
        default: return response({});
      }
    });
    const owner = new AbortController();
    const boot = app.initializeAppShell({ signal: owner.signal });
    try {
      await vi.waitFor(() => expect(fetch.mock.calls.some(([input]) => pathOf(input) === '/api/terrariums')).toBe(true));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
      registry.resolve(response({ scope: 'real', default_terrarium: 'garden', terrariums: [{ id: 'garden', name: 'Garden', role: 'animal' }] }));
      await boot;
      expect(appState.activeTerrarium).toBe('garden');
      expect(appState.experimentalFeatures.recordCheckRequired).toBe(true);
      expect(appState.experimentalFeatures.authorityVerified).toBe(false);
      expect(appState.experimentalFeatures.scopeChanged).not.toBe(true);
      expect(checks).toBe(1);
      const settingsReads = () => fetch.mock.calls.filter(([input]) => pathOf(input) === '/api/experimental-features');
      expect(settingsReads()).toHaveLength(0);
      window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() => expect(appState.experimentalFeatures.request).toBeNull());
      expect(checks).toBe(2);
      // A missing boot identity is not evidence of an account switch. The
      // malformed workspace response still cannot release the write hold.
      expect(appState.experimentalFeatures.scopeChanged).not.toBe(true);
      expect(appState.experimentalFeatures.recordCheckRequired).toBe(!disabled);
      expect(settingsReads()).toHaveLength(disabled ? 1 : 0);
    } finally { owner.abort(); }
  });

  it('keeps native report navigation alive and revalidates the decision after persisted pagehide/pageshow', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadApp('?terrarium=gaia', { generated: true });
    const fetchMock = lastLoadedFetchMock;
    const response = value => ({ ok: true, json: async () => value });
    let saved = true, holdAuth = false, finishAuth;
    const localDisabled = response({ enabled: false, authenticated: false, user: null });
    fetchMock.mockImplementation(async input => {
      switch (pathOf(input)) {
        case '/api/auth/status': return holdAuth ? new Promise(resolve => { finishAuth = resolve; }) : localDisabled;
        case '/api/experimental-features': return response({ features: { keeper_ai: saved, blue_whale: false } });
        case '/api/terrariums': return response({ scope: 'real', default_terrarium: 'gaia', terrariums: [{ id: 'gaia', name: 'Synthetic enclosure', role: 'animal' }] });
        default: return response({});
      }
    });
    const shellReady = new Promise(resolve => window.addEventListener('terrarium-app-shell-ready', resolve, { once: true }));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await shellReady;
    const { appState } = await import('../../public/app/app-state.js');
    const { experimentalRecoveryAuthorityVerified } = await import('../../public/app/core/experimental-access.js');
    const { appContext } = await import('../../public/app/runtime-context.js');
    await vi.waitFor(() => expect(appState.experimentalFeatures.features.keeper_ai).toBe(true));
    expect(experimentalRecoveryAuthorityVerified(appContext)).toBe(true);

    const persistedHide = new Event('pagehide');
    Object.defineProperty(persistedHide, 'persisted', { value: true });
    window.dispatchEvent(persistedHide);
    expect(appState.experimentalFeatures.features.keeper_ai).toBeNull();
    expect(experimentalRecoveryAuthorityVerified(appContext)).toBe(false);
    holdAuth = true;
    saved = false;
    const restored = new Event('pageshow');
    Object.defineProperty(restored, 'persisted', { value: true });
    window.dispatchEvent(restored);
    expect(appState.experimentalFeatures.features.keeper_ai).toBeNull();
    expect(fetchMock.mock.calls.filter(([input]) => pathOf(input) === '/api/experimental-features')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([input]) => pathOf(input) === '/api/demo/status')).toHaveLength(0);
    finishAuth(localDisabled);
    await vi.waitFor(() => expect(appState.experimentalFeatures.features.keeper_ai).toBe(false));
    expect(experimentalRecoveryAuthorityVerified(appContext)).toBe(true);
    expect(fetchMock.mock.calls.filter(([input]) => pathOf(input) === '/api/experimental-features')).toHaveLength(2);

    const reportsTab = document.querySelector('[data-tab="tab-reports"]');
    expect(reportsTab).toBeTruthy();
    reportsTab.click();
    await vi.waitFor(() => expect(reportsTab.classList.contains('active')).toBe(true));
  });

  it('uses the app-context action ports without requiring callers to pass the context manually', async () => {
    await loadApp('', { generated: true });
    const { appContext } = await import('../../public/app/runtime-context.js');
    expect(() => appContext.actions.setupDataProtectionControls({ recoveryOnly: false })).not.toThrow();
    expect(() => appContext.actions.syncExperimentalBackupAvailability(false)).not.toThrow();
    expect(() => appContext.actions.syncExperimentalIdentity()).not.toThrow();
    expect(() => appContext.actions.invalidateKeeperReview({ reason: 'scope', refresh: false })).not.toThrow();
    expect(() => appContext.actions.invalidateKeeperSettings({ access: true })).not.toThrow();
  });

  it('does not send an old review cleanup under a newly detected Demo scope', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await loadApp('?terrarium=gaia', { generated: true });
    const response = value => ({ ok: true, json: async () => value });
    let remoteDemo = false;
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockImplementation(async input => {
      switch (pathOf(input)) {
        case '/api/auth/status': return response({ enabled: true, authenticated: true, user: { role: 'owner', id: 'synthetic-owner' } });
        case '/api/demo/status': return response({ provisioned: remoteDemo, expired: false, oversized: false });
        case '/api/experimental-features': return response({ features: { keeper_ai: true, blue_whale: false } });
        case '/api/terrariums': return response({ scope: 'real', default_terrarium: 'gaia', terrariums: [{ id: 'gaia', name: 'Synthetic enclosure', role: 'animal' }] });
        default: return response({});
      }
    });
    const owner = new AbortController();
    const { appState } = await import('../../public/app/app-state.js');
    try {
      await app.initializeAppShell({ signal: owner.signal });
      await vi.waitFor(() => expect(appState.experimentalFeatures.features.keeper_ai).toBe(true));
      const review = appState.keeperReview;
      Object.assign(review, { prepared: { review_id: 'synthetic-old-review' }, scopeId: 'gaia', identityKey: review.ports.getIdentityKey() });
      expect(review.ports.canUseProvider()).toBe(true);
      fetchMock.mockClear();
      remoteDemo = true;
      window.dispatchEvent(new Event('focus'));
      await vi.waitFor(() => expect(review.prepared).toBeNull());
      expect(fetchMock.mock.calls.map(([url]) => pathOf(url))).toEqual(['/api/auth/status', '/api/demo/status']);
      expect(appState.demoModeActive).toBe(false); // The optional gate did not rewrite the stale dashboard scope.
    } finally { owner.abort(); }
  });

  it('owns cold off-state pointer recovery requests under the native shell abort signal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = await loadApp('?terrarium=gaia', { generated: true });
    const id = 'cold-staged-job', sha256 = 'a'.repeat(64);
    const job = { id, sha256, status: 'applied', completion_pending: true, mode: 'overwrite' };
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify(job));
    let holdRefresh = false, pendingSignal, releaseRefresh;
    const response = value => ({ ok: true, json: async () => value });
    lastLoadedFetchMock.mockImplementation((input, options = {}) => {
      const path = pathOf(input);
      if (path === '/api/auth/status') return Promise.resolve(response({
        enabled: true, authenticated: true, user: { id: 'synthetic-owner', role: 'owner' }
      }));
      if (path === '/api/demo/status') return Promise.resolve(response({ provisioned: false }));
      if (path === '/api/experimental-features') return Promise.resolve(response({ features: { keeper_ai: false, blue_whale: false } }));
      if (path === '/api/terrariums') return Promise.resolve(response({
        scope: 'real', default_terrarium: 'gaia',
        terrariums: [{ id: 'gaia', name: 'Synthetic enclosure', role: 'animal' }]
      }));
      if (path === `/api/backup/restore/jobs/${id}`) {
        if (!holdRefresh) return Promise.resolve(response(job));
        pendingSignal = options.signal;
        return new Promise(resolve => { releaseRefresh = resolve; });
      }
      return Promise.resolve(response({}));
    });
    const owner = new AbortController();
    const { appState } = await import('../../public/app/app-state.js');
    try {
      await app.initializeAppShell({ signal: owner.signal });
      await vi.waitFor(() => {
        expect(appState.stagedBackupRestore?.job?.completion_pending).toBe(true);
        expect(appState.stagedBackupRestore.busy).toBe(false);
      });
      holdRefresh = true;
      const refresh = document.getElementById('btn-staged-restore-refresh');
      expect(refresh.disabled).toBe(false);
      refresh.click();
      await vi.waitFor(() => expect(pendingSignal).toBeDefined());
      expect(pendingSignal.aborted).toBe(false);
      owner.abort();
      expect(pendingSignal.aborted).toBe(true);
    } finally {
      owner.abort();
      releaseRefresh?.(response(job));
      await vi.waitFor(() => {
        expect(appState.stagedBackupRestore).toMatchObject({ job: null, busy: false });
        expect(appState.dataProtectionBusy).toBe(false);
        expect(document.getElementById('restore-preview-output').textContent).toBe('No restore preview run yet.');
      });
    }
  });

  it('hides only new recovery choices/actions while retaining current progress, status, refresh, and cancel controls', () => {
    const source = readFileSync('public/index.html', 'utf8');
    const body = source.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] || '';
    const template = document.createElement('template');
    template.innerHTML = body;
    template.content.querySelectorAll('script').forEach(script => script.remove());
    document.body.replaceChildren(...template.content.childNodes);
    const style = document.createElement('style');
    style.textContent = readFileSync('public/index.css', 'utf8');
    document.head.appendChild(style);
    const section = document.getElementById('data-protection-section');
    const progress = document.getElementById('backup-export-progress');
    const destinations = document.getElementById('backup-destinations');
    const attempt = document.getElementById('backup-destination-attempt');
    progress.hidden = false;
    destinations.hidden = false;
    attempt.hidden = false;
    document.getElementById('backup-destination-cancel').hidden = false;
    document.getElementById('backup-destination-attempt-refresh').hidden = false;
    section.dataset.experimentalState = 'recovery-only';

    expect(getComputedStyle(document.getElementById('backup-selective')).display).not.toBe('none');
    expect(getComputedStyle(document.getElementById('backup-selection-fields')).display).toBe('none');
    expect(document.getElementById('backup-key-actions').matches('#data-protection-section[data-experimental-state="recovery-only"] #backup-key-workflow #backup-key-actions')).toBe(true);
    expect(style.textContent).toMatch(/#data-protection-section\[data-experimental-state=(?:"recovery-only"|recovery-only)\]\s*#backup-key-actions/);
    expect(getComputedStyle(document.getElementById('backup-key-actions')).display).toBe('none');
    expect(getComputedStyle(progress).display).not.toBe('none');
    expect(getComputedStyle(destinations).display).not.toBe('none');
    expect(getComputedStyle(document.getElementById('backup-destinations-refresh')).display).not.toBe('none');
    expect(getComputedStyle(document.getElementById('backup-destination-cancel')).display).not.toBe('none');
    expect(getComputedStyle(document.getElementById('backup-key-refresh')).display).not.toBe('none');
    style.remove();
  });
});
