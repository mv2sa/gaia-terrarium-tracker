import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { lastLoadedFetchMock, loadApp } from './helpers/load-app.js';

function pathOf(input) {
  return new URL(typeof input === 'string' ? input : input?.url || '', window.location.origin).pathname;
}

afterEach(() => {
  vi.resetModules();
  window.localStorage.clear();
  document.body.innerHTML = '';
  window.history.pushState({}, '', '/');
});

describe('experimental production composition seams', () => {
  it('keeps the shared app loader closed by default and requires an explicit experimental opt-in', async () => {
    await loadApp('?terrarium=gaia');
    const defaultState = (await import('../../public/app/app-state.js')).appState.experimentalFeatures;
    expect(defaultState?.status).not.toBe('on');
    expect(lastLoadedFetchMock.mock.calls.some(([input]) => {
      const path = pathOf(input);
      return path.startsWith('/api/backup/') || path.startsWith('/api/keeper-ai');
    })).toBe(false);

    await loadApp('?terrarium=gaia', { experimental: true });
    const optedInState = (await import('../../public/app/app-state.js')).appState.experimentalFeatures;
    expect(optedInState).toMatchObject({ status: 'on', enabled: true });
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

  it('keeps native report navigation alive across persisted pagehide/pageshow', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await loadApp('?terrarium=gaia', { generated: true });
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockImplementation(input => pathOf(input) === '/api/terrariums'
      ? Promise.resolve({ ok: true, json: async () => ({ scope: 'real', default_terrarium: 'gaia', terrariums: [{ id: 'gaia', name: 'Synthetic enclosure', role: 'animal' }] }) })
      : Promise.resolve({ ok: true, json: async () => ({}) }));
    const shellReady = new Promise(resolve => window.addEventListener('terrarium-app-shell-ready', resolve, { once: true }));
    document.dispatchEvent(new Event('DOMContentLoaded'));
    await shellReady;

    const persistedHide = new Event('pagehide');
    Object.defineProperty(persistedHide, 'persisted', { value: true });
    window.dispatchEvent(persistedHide);
    window.dispatchEvent(new Event('pageshow'));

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
      if (path === '/api/experimental-features') return Promise.resolve(response({ enabled: false }));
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
