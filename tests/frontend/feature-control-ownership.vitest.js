import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState, createAppContext, createInitialAppState } from '../../public/app/app-state.js';
import { bindSettingsControls } from '../../public/app/features/settings/index.js';
import {
  bindTerrariumManagerControls,
  openTerrariumPicker,
  closeTerrariumPicker
} from '../../public/app/features/terrarium-manager/index.js';
import {
  bindOnboardingControls,
  closeOnboarding
} from '../../public/app/features/onboarding/index.js';
import {
  bindBackupRestoreControls
} from '../../public/app/features/backup-restore/index.js';
import {
  bindResidentsControls
} from '../../public/app/features/residents/index.js';
import { blockingReasons } from '../../public/app/core/unload-guard.js';

describe('feature control ownership and binding contracts', () => {
  let abortController;

  beforeEach(() => {
    abortController = new AbortController();
    const nextState = createInitialAppState({ now: () => new Date('2026-07-10T12:00:00Z') });
    Object.assign(appState, nextState);
    appState.auth = { role: 'owner' };
  });

  afterEach(() => {
    abortController.abort();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  describe('contract exports', () => {
    it('exports all 5 required feature binding entrypoints with expected signatures', () => {
      expect(typeof bindSettingsControls).toBe('function');
      expect(bindSettingsControls.length).toBeGreaterThanOrEqual(2);

      expect(typeof bindTerrariumManagerControls).toBe('function');
      expect(typeof bindOnboardingControls).toBe('function');
      expect(typeof bindBackupRestoreControls).toBe('function');
      expect(typeof bindResidentsControls).toBe('function');
    });
  });

  describe('terrarium-manager control ownership', () => {
    beforeEach(() => {
      document.body.innerHTML = `
        <div class="terrarium-switcher-shell">
          <button id="terrarium-picker-trigger" type="button" aria-expanded="false">
            <span class="terrarium-picker-label">Gaia</span>
          </button>
          <select id="terrarium-switcher">
            <option value="gaia">Gaia</option>
            <option value="terra">Terra</option>
          </select>
        </div>
          <div id="terrarium-picker-panel" hidden>
            <div id="terrarium-picker-list">
              <button type="button" data-terrarium="gaia">Gaia</button>
              <button type="button" data-terrarium="terra">Terra</button>
            </div>
          </div>
        <button id="btn-remove-terrarium" type="button">Remove Enclosure</button>
      `;
    });

    it('binds switcher change and picker trigger click/keydown/keyboard traversal', async () => {
      appState.activeTerrarium = 'gaia';
      appState.terrariumsRegistry = [
        { id: 'gaia', name: 'Gaia', resident: 'Picasso', theme: 'tropical', has_camera: true, has_sensors: true },
        { id: 'terra', name: 'Terra', resident: 'Fern', theme: 'wetlands', has_camera: true, has_sensors: true }
      ];

      const actions = {
        fetchData: vi.fn(),
        loadTrends: vi.fn(),
        fetchConfig: vi.fn().mockResolvedValue(),
        loadBaseline: vi.fn(),
        loadSensorAssignment: vi.fn(),
        checkRenderStatus: vi.fn()
      };
      const deps = {
        document,
        escapeHtml: v => String(v ?? ''),
        confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
        syncStateToUrl: vi.fn(),
        getActiveTabId: vi.fn(() => 'tab-report'),
        temperatureUnit: vi.fn(() => 'c'),
        updateTargetTemperatureControls: vi.fn(),
        refreshUnitSensitiveBaselineDisplays: vi.fn()
      };
      const ctx = createAppContext({ state: appState, deps, actions });

      bindTerrariumManagerControls(ctx, {}, { signal: abortController.signal });

      const trigger = document.getElementById('terrarium-picker-trigger');
      const panel = document.getElementById('terrarium-picker-panel');

      // Click trigger opens picker
      trigger.click();
      expect(panel.hidden).toBe(false);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');

      // Panel is a sibling, not part of the title shell. Its own clicks are inside.
      panel.querySelector('button').click();
      expect(panel.hidden).toBe(false);
      trigger.click();
      expect(panel.hidden).toBe(true);
      trigger.click();

      // Escape on panel closes picker
      const escEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      panel.dispatchEvent(escEvent);
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(trigger);

      // Keydown ArrowDown on trigger opens picker
      const downEvent = new KeyboardEvent('keydown', { key: 'ArrowDown', cancelable: true });
      trigger.dispatchEvent(downEvent);
      expect(panel.hidden).toBe(false);

      // Keydown Tab on panel closes picker
      const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
      panel.dispatchEvent(tabEvent);
      expect(panel.hidden).toBe(true);

      // Trigger Enter opens picker
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
      trigger.dispatchEvent(enterEvent);
      expect(panel.hidden).toBe(false);

      // Outside click closes picker
      const outside = document.createElement('div');
      document.body.appendChild(outside);
      outside.click();
      expect(panel.hidden).toBe(true);
    });

    it('binds switcher change to switchActiveTerrarium', async () => {
      appState.activeTerrarium = 'gaia';
      appState.terrariumsRegistry = [
        { id: 'gaia', name: 'Gaia', resident: 'Picasso', theme: 'tropical', has_camera: true, has_sensors: true },
        { id: 'terra', name: 'Terra', resident: 'Fern', theme: 'wetlands', has_camera: true, has_sensors: true }
      ];

      const actions = {
        fetchData: vi.fn(),
        loadTrends: vi.fn(),
        fetchConfig: vi.fn().mockResolvedValue(),
        loadBaseline: vi.fn(),
        loadSensorAssignment: vi.fn(),
        checkRenderStatus: vi.fn()
      };
      const deps = {
        document,
        escapeHtml: v => String(v ?? ''),
        confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
        syncStateToUrl: vi.fn(),
        getActiveTabId: vi.fn(() => 'tab-timeline'),
        captureSettingsContext: vi.fn(() => ({ terrarium: appState.activeTerrarium })),
        settingsContextIsCurrent: vi.fn(() => true),
        hasPendingSettingsWrite: vi.fn(() => false),
        temperatureUnit: vi.fn(() => 'c'),
        updateTargetTemperatureControls: vi.fn(),
        refreshUnitSensitiveBaselineDisplays: vi.fn()
      };
      const ctx = createAppContext({ state: appState, deps, actions });

      bindTerrariumManagerControls(ctx, {}, { signal: abortController.signal });

      const switcher = document.getElementById('terrarium-switcher');
      switcher.value = 'terra';
      switcher.dispatchEvent(new Event('change'));

      await Promise.resolve();
      expect(appState.activeTerrarium).toBe('terra');
    });

    it('binds remove button to removeActiveTerrarium', async () => {
      appState.activeTerrarium = 'gaia';
      appState.terrariumsRegistry = [
        { id: 'gaia', name: 'Gaia', resident: 'Picasso', theme: 'tropical', has_camera: true, has_sensors: true },
        { id: 'terra', name: 'Terra', resident: 'Fern', theme: 'wetlands', has_camera: true, has_sensors: true }
      ];
      const showConfirmDialog = vi.fn().mockResolvedValue(false);
      const ctx = createAppContext({
        state: appState,
        deps: {
          document,
          confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
          showConfirmDialog
        },
        actions: { showConfirmDialog }
      });

      bindTerrariumManagerControls(ctx, {}, { signal: abortController.signal });

      const btnRemove = document.getElementById('btn-remove-terrarium');
      btnRemove.click();
      await Promise.resolve();

      expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
        title: expect.stringContaining('Remove Gaia')
      }));
    });

    it('cleans up terrarium manager listeners when abort signal fires', () => {
      const ctx = createAppContext({ state: appState, deps: { document }, actions: {} });
      bindTerrariumManagerControls(ctx, {}, { signal: abortController.signal });

      abortController.abort();

      const trigger = document.getElementById('terrarium-picker-trigger');
      const panel = document.getElementById('terrarium-picker-panel');
      trigger.click();
      expect(panel.hidden).toBe(true);
    });

    it('contains the desktop panel on the header axis without narrowing the inner tabs', () => {
      const layout = readFileSync('public/css/04-layout-sidebar-controls.css', 'utf8');
      const header = readFileSync('public/css/03-cards-header.css', 'utf8');
      const panel = layout.match(/@media \(min-width: 1025px\) \{\s*\.control-panel \{([^}]+)\}/)[1];
      expect(header).toContain('--header-nav-inset: var(--space-2)');
      expect(panel).toContain('margin-inline: var(--space-2)');
      expect(panel).toContain('padding: var(--space-2) 0');
      expect(panel).not.toMatch(/overflow|clip-path/);
      expect(readFileSync('public/css/05-tabs-report.css', 'utf8')).toMatch(/\.sidebar-nav \{[^}]*padding: var\(--space-1-5\)/);
    });

    it('paints the entire measured sticky gap while retaining static short-screen rules', () => {
      const css = name => readFileSync(`public/css/${name}.css`, 'utf8');
      expect(css('01-tokens-reset-base')).toContain('--navigation-sticky-top: calc(var(--app-header-height, 0px) + var(--space-2))');
      expect(css('22-overview-timeline')).toMatch(/@media \(max-height: 500px\)[^@]*\.control-panel \{ position: static/);
      expect(css('03-cards-header')).toMatch(/\.app-header \{[^}]*background: var\(--theme-surface-canvas\);/);
      expect(css('04-layout-sidebar-controls')).toMatch(/\.control-panel \{[^}]*top: var\(--navigation-sticky-top\)[^}]*border-radius: 0 0 var\(--radius-card\) var\(--radius-card\)[^}]*box-shadow: 0 calc\(-1 \* var\(--space-2\)\) var\(--theme-surface-canvas\)/);
    });

    it('measures responsive header geometry for sticky navigation and releases its observer on abort', () => {
      const header = document.createElement('header');
      header.className = 'app-header';
      document.body.prepend(header);
      let height = 120;
      vi.spyOn(header, 'getBoundingClientRect').mockImplementation(() => ({ height, bottom: height }));
      const disconnect = vi.fn();
      const observe = vi.fn();
      let update;
      vi.stubGlobal('ResizeObserver', class {
        constructor(callback) { update = callback; }
        observe = observe;
        disconnect = disconnect;
      });
      bindTerrariumManagerControls(createAppContext({ state: appState, deps: { document } }), {}, { signal: abortController.signal });
      expect(observe).toHaveBeenCalledWith(header);
      expect(document.documentElement.style.getPropertyValue('--app-header-height')).toBe('120px');
      height = 160;
      update();
      expect(document.documentElement.style.getPropertyValue('--app-header-height')).toBe('160px');
      const write = vi.spyOn(document.documentElement.style, 'setProperty');
      update();
      document.dispatchEvent(new Event('scroll'));
      expect(write).not.toHaveBeenCalled();
      height = window.innerHeight;
      update();
      expect(header.classList.contains('header-scrolls')).toBe(true);
      abortController.abort();
      expect(disconnect).toHaveBeenCalledTimes(1);
    });

    it('does not create an observer or bind controls with an already-aborted signal', () => {
      const header = document.createElement('header');
      header.className = 'app-header';
      document.body.prepend(header);
      const constructor = vi.fn();
      vi.stubGlobal('ResizeObserver', constructor);
      abortController.abort();
      bindTerrariumManagerControls(createAppContext({ state: appState, deps: { document } }), {}, { signal: abortController.signal });
      expect(constructor).not.toHaveBeenCalled();
      document.getElementById('terrarium-picker-trigger').click();
      expect(document.getElementById('terrarium-picker-panel').hidden).toBe(true);
    });

    it('measures the injected document and disconnects its own window observer', () => {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      const injected = frame.contentDocument;
      injected.body.innerHTML = '<header class="app-header"></header>';
      vi.spyOn(injected.querySelector('header'), 'getBoundingClientRect').mockReturnValue({ height: 101, bottom: 101 });
      const disconnect = vi.fn();
      injected.defaultView.ResizeObserver = class { observe() {} disconnect = disconnect; };
      const controller = new injected.defaultView.AbortController();
      bindTerrariumManagerControls(createAppContext({ state: appState, deps: { document: injected } }), {}, { signal: controller.signal });
      expect(injected.documentElement.style.getPropertyValue('--app-header-height')).toBe('101px');
      controller.abort();
      expect(disconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe('onboarding control ownership', () => {
    beforeEach(() => {
      document.body.innerHTML = `
        <button id="btn-open-onboarding" type="button">New Setup</button>
        <div id="onboarding-overlay" hidden>
          <div id="onboarding-step-1" class="onboarding-step">
            <input id="ob-name" value="">
            <select id="ob-theme"><option value="tropical">Tropical</option></select>
            <input id="ob-camera" type="checkbox">
            <input id="ob-sensors" type="checkbox">
          </div>
          <div id="onboarding-step-2" class="onboarding-step" hidden>
            <input id="ob-species" value="">
            <input id="ob-resident" value="">
          </div>
          <button id="onboarding-close" type="button">Close</button>
          <button id="onboarding-back" type="button">Back</button>
          <button id="onboarding-next" type="button">Next</button>
          <button id="onboarding-create" type="button">Create</button>
        </div>
        <button id="btn-refresh-setup-validation" type="button">Retest</button>
        <div id="setup-validation-body"></div>
        <button id="btn-view-setup-checklist" type="button">View Checklist</button>
        <div id="onboarding-checklist-items"></div>
      `;
    });

    afterEach(() => {
      closeOnboarding();
    });

    it('binds #btn-open-onboarding to openOnboarding(false) and initializes wizard', () => {
      const ctx = createAppContext({ state: appState, deps: { document }, actions: {} });
      bindOnboardingControls(ctx, {}, { signal: abortController.signal });

      const btnOpen = document.getElementById('btn-open-onboarding');
      btnOpen.click();

      expect(appState.onboardingInitial).toBe(false);
      expect(appState.onboardingStep).toBe(1);
      const overlay = document.getElementById('onboarding-overlay');
      expect(overlay.hidden).toBe(false);
    });

    it('cleans up onboarding listeners when abort signal fires', () => {
      const ctx = createAppContext({ state: appState, deps: { document }, actions: {} });
      bindOnboardingControls(ctx, {}, { signal: abortController.signal });

      abortController.abort();

      const btnOpen = document.getElementById('btn-open-onboarding');
      btnOpen.click();

      // After abort, button click does not open onboarding
      const overlay = document.getElementById('onboarding-overlay');
      expect(overlay.hidden).toBe(true);
    });
  });

  describe('backup-restore control ownership', () => {
    beforeEach(() => {
      document.body.innerHTML = `
        <button id="btn-start-demo-mode" type="button">Start Demo</button>
        <button id="btn-reset-demo-mode" type="button">Reset Demo</button>
        <button id="btn-exit-demo-mode" type="button">Exit Demo</button>
        <select id="restore-mode"><option value="dry-run">Dry Run</option></select>
        <button id="btn-download-backup" type="button">Download</button>
        <button id="btn-restore-dry-run" type="button">Dry Run</button>
        <button id="btn-restore-apply" type="button">Apply</button>
        <input id="restore-archive-file" type="file">
      `;
    });

    it('binds demo mode controls and hides start/exit for demo role', () => {
      appState.auth = { role: 'demo' };
      const ctx = createAppContext({
        state: appState,
        deps: { document, currentRole: () => 'demo' },
        actions: {}
      });

      bindBackupRestoreControls(ctx, {}, { signal: abortController.signal });

      const btnStart = document.getElementById('btn-start-demo-mode');
      const btnExit = document.getElementById('btn-exit-demo-mode');
      expect(btnStart.hidden).toBe(true);
      expect(btnExit.hidden).toBe(true);
    });

    it('keeps start/exit buttons visible when role is owner', () => {
      appState.auth = { role: 'owner' };
      const ctx = createAppContext({
        state: appState,
        deps: { document, currentRole: () => 'owner' },
        actions: {}
      });

      bindBackupRestoreControls(ctx, {}, { signal: abortController.signal });

      const btnStart = document.getElementById('btn-start-demo-mode');
      const btnExit = document.getElementById('btn-exit-demo-mode');
      expect(btnStart.hidden).toBe(false);
      expect(btnExit.hidden).toBe(false);
    });

    it('registers data-protection unload guard when busy', () => {
      const ctx = createAppContext({
        state: appState,
        deps: { document, currentRole: () => 'owner' },
        actions: {}
      });

      bindBackupRestoreControls(ctx, {}, { signal: abortController.signal });

      appState.dataProtectionBusy = false;
      expect(blockingReasons()).not.toContain('data-protection');

      appState.dataProtectionBusy = true;
      expect(blockingReasons()).toContain('data-protection');

      appState.dataProtectionBusy = false;
    });

    it('cleans up demo control listeners when abort signal fires', async () => {
      appState.auth = { role: 'owner' };
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const ctx = createAppContext({
        state: appState,
        deps: { document, currentRole: () => 'owner' },
        actions: {}
      });

      bindBackupRestoreControls(ctx, {}, { signal: abortController.signal });

      abortController.abort();

      const btnStart = document.getElementById('btn-start-demo-mode');
      btnStart.click();
      await Promise.resolve();

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('residents control ownership', () => {
    beforeEach(() => {
      document.body.innerHTML = `
        <button id="btn-add-care-profile" type="button">Add Care Profile</button>
        <div id="care-profiles"></div>
        <div id="settings-environment-targets">
          <input id="target-temperature-day" value="28">
        </div>
        <button id="btn-add-resident" type="button">Add Resident</button>
        <button id="btn-start-succession" type="button">Succession</button>
        <div id="resident-roster"></div>
      `;
    });

    it('runs setupCareSheetControls, setupEnvironmentTargetControls, and setupResidentRosterControls', () => {
      const setEnvironmentTargetSource = vi.fn();
      const ctx = createAppContext({
        state: appState,
        deps: { document },
        actions: { setEnvironmentTargetSource }
      });

      bindResidentsControls(ctx, {}, { signal: abortController.signal });

      // Environment targets input listener is bound
      const input = document.getElementById('target-temperature-day');
      input.dispatchEvent(new Event('input'));
      expect(setEnvironmentTargetSource).toHaveBeenCalledWith('manual');

      // Care profiles container is ready
      const profiles = document.getElementById('care-profiles');
      expect(profiles.dataset.ready).toBe('true');

      // Resident roster container is ready
      const roster = document.getElementById('resident-roster');
      expect(roster.dataset.ready).toBe('true');
    });
  });
});
