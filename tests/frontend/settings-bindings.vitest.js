import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { appState, createAppContext, createInitialAppState } from '../../public/app/app-state.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';
import { initializeSmartPlugSync, syncSmartPlugSync } from '../../public/app/features/settings/smart-plug-sync.js';
import {
  bindSettingsControls,
  loadBaseline,
  markSettingsFormClean
} from '../../public/app/features/settings/index.js';

describe('settings control bindings and port requirements', () => {
  let abortController;

  beforeEach(() => {
    abortController = new AbortController();
    const nextState = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
    Object.assign(appState, nextState);
    appState.auth = { role: 'owner' };
    appState.activeSettingsSubPage = 'setup-hardware';

    document.body.innerHTML = `
      <div id="tab-settings" class="tab-panel">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <nav id="settings-subpage-nav"></nav>
          </div>
          <div id="settings-subpage-panels">
            <div id="settings-subpage-setup-hardware" class="settings-subpage-panel">
              <section id="setup-validation-section" class="settings-section">
                <h3>Setup Validation</h3>
              </section>
              <section id="dashboard-config-section" class="settings-section">
                <h3>Branding</h3>
                <form id="terrarium-branding-form">
                  <input id="branding-terrarium-name" value="Gaia">
                  <button type="submit">Save Branding</button>
                </form>
              </section>
            </div>
            <form id="baseline-form">
              <section id="settings-section-targets" class="settings-section">
                <h3>Targets</h3>
                <input id="target-temp-day" value="26">
              </section>
              <div id="baseline-save-actions" class="settings-actions">
                <button type="submit" id="btn-save-baseline">Save Baseline</button>
              </div>
            </form>
          </div>
        </div>
      </div>
      <form id="config-form">
        <select id="temperature-unit"><option value="c">C</option></select>
        <button type="submit">Save System</button>
      </form>
      <button id="btn-passkeys-enroll">Enroll Passkey</button>
    `;
  });

  afterEach(() => {
    abortController.abort();
    delete appState.experimentalFeatures;
    markSettingsFormClean('dashboardConfig');
    markSettingsFormClean('enclosureBaseline');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('fails explicitly with TypeError when required setupAccountManagementControls port is missing', () => {
    const ctx = createAppContext({ state: appState, deps: { document }, actions: {} });
    expect(() => bindSettingsControls(ctx)).toThrow(TypeError);
    expect(() => bindSettingsControls(ctx)).toThrow(/Settings: missing required port setupAccountManagementControls/);
    expect(() => bindSettingsControls(ctx, {})).toThrow(TypeError);
    expect(() => bindSettingsControls(ctx, { setupAccountManagementControls: 'notAFunction' })).toThrow(TypeError);
  });

  it('initializes subpages first, activates initial subpage, and runs required account management port', () => {
    const setupAccountManagementControls = vi.fn();
    const ctx = createAppContext({
      state: appState,
      deps: {
        document,
        currentRole: () => 'owner',
        getActiveTabId: () => 'tab-settings'
      },
      actions: {}
    });

    bindSettingsControls(ctx, { setupAccountManagementControls }, { signal: abortController.signal });

    expect(setupAccountManagementControls).toHaveBeenCalledTimes(1);
    const nav = document.getElementById('settings-subpage-nav');
    expect(nav.dataset.hydraReady).toBe('true');
    const chip = nav.querySelector('[data-settings-sub-page="setup-hardware"]');
    expect(chip).not.toBeNull();
    expect(chip.classList.contains('active')).toBe(true);
  });

  it('switching baselines immediately retires the old plug status read on the same Settings controller', async () => {
    const setup = readFileSync('public/html/09-tab-settings-shell-setup-dashboard.html', 'utf8');
    const pane = document.getElementById('tab-settings');
    pane.classList.add('active');
    pane.insertAdjacentHTML('beforeend', setup.match(/<section id="smart-plug-sync-section"[\s\S]*?<\/section>/)[0]);
    appState.activeTerrarium = 'fern';
    appState.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'test-owner' };
    const statusRead = vi.fn((_path, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ ok: false }), { once: true });
    }));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    const ctx = createAppContext({ state: appState, deps: {
      document, window, fetch: statusRead, currentRole: () => 'owner', getActiveTabId: () => 'tab-settings',
      captureRequestContext: () => ({ terrarium: appState.activeTerrarium }),
      requestContextIsCurrent: request => request.terrarium === appState.activeTerrarium,
      apiPathForTerrarium: (path, id) => `${path}?terrarium=${id}`
    } });
    appState.experimentalFeatures = { identity: experimentalIdentityKey(ctx), authorityVerified: true, features: { smart_plug_sync: true } };
    const options = { signal: abortController.signal };
    bindSettingsControls(ctx, { setupAccountManagementControls: vi.fn() }, options);
    initializeSmartPlugSync(ctx, options);
    syncSmartPlugSync(ctx);
    expect(statusRead).toHaveBeenCalledTimes(1);
    const first = statusRead.mock.calls[0][1].signal;
    appState.activeTerrarium = 'moss';
    const loading = loadBaseline();
    expect(first.aborted).toBe(true);
    await loading;
    expect(statusRead).toHaveBeenCalledTimes(2);
    expect(statusRead.mock.calls[1][1].signal.aborted).toBe(false);
  });

  it('registers settings-unsaved unload guard which reports when any settings form is dirty', () => {
    const ports = { setupAccountManagementControls: vi.fn() };
    const ctx = createAppContext({
      state: appState,
      deps: { document, currentRole: () => 'owner', getActiveTabId: () => 'tab-settings' },
      actions: {}
    });

    bindSettingsControls(ctx, ports, { signal: abortController.signal });

    markSettingsFormClean('dashboardConfig');
    expect(blockingReasons()).not.toContain('settings-unsaved');

    const brandingInput = document.getElementById('branding-terrarium-name');
    brandingInput.value = 'Different Name';
    expect(blockingReasons()).toContain('settings-unsaved');

    brandingInput.value = 'Gaia';
    markSettingsFormClean('dashboardConfig');
    expect(blockingReasons()).not.toContain('settings-unsaved');
  });

  it('binds branding submit and baseline submit with preventDefault', async () => {
    const ports = { setupAccountManagementControls: vi.fn() };
    const showToast = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true })
    });
    vi.stubGlobal('fetch', fetchMock);

    const ctx = createAppContext({
      state: appState,
      deps: {
        document,
        currentRole: () => 'owner',
        getActiveTabId: () => 'tab-settings',
        apiPathForTerrarium: (_path, t) => `/api/terrariums/${t}/baseline`,
        showToast,
        collectCareProfilesForBaseline: () => [],
        collectResidentsForBaseline: () => []
      },
      actions: {
        showToast,
        collectCareProfilesForBaseline: () => [],
        collectResidentsForBaseline: () => []
      }
    });

    bindSettingsControls(ctx, ports, { signal: abortController.signal });

    const baselineForm = document.getElementById('baseline-form');
    const submitEvent = new Event('submit', { cancelable: true, bubbles: true });
    baselineForm.dispatchEvent(submitEvent);
    expect(submitEvent.defaultPrevented).toBe(true);

    const brandingForm = document.getElementById('terrarium-branding-form');
    const brandingEvent = new Event('submit', { cancelable: true, bubbles: true });
    brandingForm.dispatchEvent(brandingEvent);
    expect(brandingEvent.defaultPrevented).toBe(true);
  });

  it('removes branding and baseline form submit listeners when abort signal fires', () => {
    const ports = { setupAccountManagementControls: vi.fn() };
    const ctx = createAppContext({
      state: appState,
      deps: { document, currentRole: () => 'owner', getActiveTabId: () => 'tab-settings' },
      actions: {}
    });

    bindSettingsControls(ctx, ports, { signal: abortController.signal });

    // Abort signal
    abortController.abort();

    const baselineForm = document.getElementById('baseline-form');
    const event = new Event('submit', { cancelable: true, bubbles: true });
    baselineForm.dispatchEvent(event);
    // After abort, our preventDefault listener is removed
    expect(event.defaultPrevented).toBe(false);
  });

  it('runs same-feature setup functions for sensors, system, camera, live-monitor, passkeys, and archive', () => {
    const ports = { setupAccountManagementControls: vi.fn() };
    const ctx = createAppContext({
      state: appState,
      deps: { document, currentRole: () => 'owner', getActiveTabId: () => 'tab-settings' },
      actions: {}
    });

    bindSettingsControls(ctx, ports, { signal: abortController.signal });

    // System form bound
    const configForm = document.getElementById('config-form');
    expect(configForm.dataset.settingsSystemBound).toBe('true');

    // Passkeys enroll button bound
    const passkeyBtn = document.getElementById('btn-passkeys-enroll');
    expect(passkeyBtn.dataset.passkeysBound).toBe('true');
  });
});
