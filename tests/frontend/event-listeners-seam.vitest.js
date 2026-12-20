import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { bindShellListeners } from '../../public/app/features/core/event-listeners.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');

function registeredAppContextNames() {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app.js'), 'utf8');
  const names = new Set();
  const assignPattern = /Object\.assign\(appContext\.(deps|actions),\s*\{([\s\S]*?)\n\}\);/g;
  for (const match of source.matchAll(assignPattern)) {
    for (const line of match[2].split('\n')) {
      const name = line.match(/^\s*([A-Za-z_$][\w$]*)\s*,?\s*$/)?.[1];
      if (name) names.add(name);
    }
  }
  return names;
}

function createDummyPorts(overrides = {}) {
  return {
    getActiveTabId: vi.fn(() => 'tab-report'),
    switchTab: vi.fn(),
    syncStateToUrl: vi.fn(),
    loadStateFromUrl: vi.fn(),
    fetchConfig: vi.fn(),
    fetchData: vi.fn(),
    loadTrends: vi.fn(),
    showConfirmDialog: vi.fn(),
    closeCaretakerModal: vi.fn(),
    confirmDiscardSettingsChanges: vi.fn(),
    confirmSettingsSubPageSwitch: vi.fn(),
    activateSettingsSubPage: vi.fn(),
    isValidSettingsSectionId: vi.fn(),
    resolveSettingsSubPageId: vi.fn(),
    settingsSubPageById: vi.fn(),
    openModal: vi.fn(),
    closeModal: vi.fn(),
    isModalOpen: vi.fn(() => false),
    lockBodyScroll: vi.fn(),
    unlockBodyScroll: vi.fn(),
    setLightboxMedia: vi.fn(),
    closeImageLightbox: vi.fn(),
    ...overrides
  };
}

describe('event listener seam contract', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    appState.auth = { role: null };
  });

  it('eliminates all string service locators from event-listeners.js', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'public', 'app', 'features', 'core', 'event-listeners.js'), 'utf8');
    const callMatches = [...source.matchAll(/\b(?:call|dep|action)\('([^']+)'/g)].map(m => m[1]);
    expect(callMatches).toEqual([]);
  });

  it('routes representative click, keyboard, and change handlers through explicit ports', async () => {
    document.body.innerHTML = `
      <input id="date-select" value="2026-07-08">
      <button class="tab-btn" data-tab="tab-trends">Trends</button>
      <div id="lightbox"></div>
      <button id="close-lightbox"></button>
    `;
    const state = {
      selectedDate: '2026-07-08',
      activeTerrarium: 'gaia',
      activeSettingsSubPage: 'setup-hardware'
    };
    const ctx = { state };
    const ports = createDummyPorts({
      getActiveTabId: vi.fn(() => 'tab-report'),
      switchTab: vi.fn(),
      syncStateToUrl: vi.fn(),
      fetchData: vi.fn()
    });

    const controller = new AbortController();
    bindShellListeners(ctx, ports, { signal: controller.signal });

    document.querySelector('.tab-btn').click();
    expect(ports.switchTab).toHaveBeenCalledWith('tab-trends');
    expect(ports.syncStateToUrl).toHaveBeenCalledWith('2026-07-08', 'tab-trends', 'gaia');

    const dateInput = document.getElementById('date-select');
    dateInput.value = '2026-07-09';
    dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();

    expect(state.selectedDate).toBe('2026-07-09');
    expect(ports.fetchData).toHaveBeenCalled();
    expect(ports.syncStateToUrl).toHaveBeenCalledWith('2026-07-09', 'tab-report', 'gaia');
    controller.abort();
  });

  it('keeps the previous day and open log when a date is cleared, then accepts a leap day', async () => {
    document.body.innerHTML = '<input type="date" id="date-select" value="2024-02-28"><div id="caretaker-modal"></div>';
    const controller = new AbortController();
    const state = { selectedDate: '2024-02-28', activeTerrarium: 'fern' };
    const showToast = vi.fn();
    const ports = createDummyPorts({ getActiveTabId: () => 'tab-timeline', closeCaretakerModal: vi.fn(async () => true) });
    bindShellListeners({ state, actions: { showToast } }, ports, { signal: controller.signal });
    try {
      const date = document.getElementById('date-select');
      date.value = '';
      date.dispatchEvent(new Event('change'));
      await Promise.resolve();
      expect(date.value).toBe('2024-02-28');
      expect(state.selectedDate).toBe(date.value);
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('2024-02-28'), 'error');
      expect(ports.closeCaretakerModal).not.toHaveBeenCalled();
      expect(ports.syncStateToUrl).not.toHaveBeenCalled();
      expect(ports.fetchData).not.toHaveBeenCalled();
      date.value = '2024-02-29';
      date.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(ports.fetchData).toHaveBeenCalledOnce());
      expect(ports.syncStateToUrl).toHaveBeenCalledWith('2024-02-29', 'tab-timeline', 'fern');
      expect(ports.closeCaretakerModal).toHaveBeenCalledOnce();
    } finally { controller.abort(); }
  });

  it('corrects an invalid history date before deciding whether to discard a Settings draft', () => {
    const controller = new AbortController();
    const state = { activeTerrarium: 'fern', selectedDate: '2024-02-29', activeSettingsSubPage: 'residents-care', activeSettingsSection: null };
    const showToast = vi.fn();
    const ports = createDummyPorts({ getActiveTabId: () => 'tab-settings', resolveSettingsSubPageId: value => value });
    bindShellListeners({ state, actions: { showToast } }, ports, { signal: controller.signal });
    const previous = location.href;
    try {
      history.replaceState({ extra: true }, '', '/?tab=tab-settings&settings=residents-care&terrarium=fern&date=bad#draft');
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
      expect(ports.confirmDiscardSettingsChanges).not.toHaveBeenCalled();
      expect(showToast).toHaveBeenCalledOnce();
      expect(new URL(location.href).searchParams.get('date')).toBe('2024-02-29');
      expect(location.hash).toBe('#draft');
      expect(history.state).toMatchObject({ date: '2024-02-29', extra: true });
    } finally {
      controller.abort();
      history.replaceState(null, '', previous);
    }
  });

  it('fails early at initialization if any required shell port is missing', () => {
    const ports = createDummyPorts();
    delete ports.closeImageLightbox;

    expect(() => bindShellListeners({ state: {} }, ports)).toThrow(/shell: missing required port closeImageLightbox/);
  });

  it.each(['logo', 'sidebar'])('protects Settings drafts through the shared %s navigation guard', async entry => {
    document.body.innerHTML = `
      <a id="gaia-overview-link" href="/?tab=tab-overview" aria-label="Gaia — Overview">Gaia</a>
      <button class="tab-btn" data-tab="tab-overview">Overview</button>
      <h2 id="tab-overview-heading" tabindex="-1">Overview</h2>
      <input id="draft" value="Unsaved keeper draft">
    `;
    const controller = new AbortController();
    const state = { selectedDate: '2026-07-09', activeTerrarium: 'arbitrary-enclosure' };
    const ports = createDummyPorts({
      getActiveTabId: vi.fn(() => 'tab-settings'),
      showConfirmDialog: vi.fn().mockResolvedValue(false),
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(false)
    });
    bindShellListeners({ state }, ports, { signal: controller.signal });
    const trigger = document.querySelector(entry === 'logo' ? '#gaia-overview-link' : '.tab-btn');
    const url = location.href;
    trigger.click();
    await vi.waitFor(() => expect(ports.confirmDiscardSettingsChanges).toHaveBeenCalledOnce());
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(ports.switchTab).not.toHaveBeenCalled();
    expect(ports.syncStateToUrl).not.toHaveBeenCalled();
    expect(location.href).toBe(url);
    expect(document.getElementById('draft').value).toBe('Unsaved keeper draft');
    expect(state.activeTerrarium).toBe('arbitrary-enclosure');
    expect(state.selectedDate).toBe('2026-07-09');
    ports.confirmDiscardSettingsChanges.mockResolvedValue(true);
    trigger.click();
    await vi.waitFor(() => expect(ports.switchTab).toHaveBeenCalledWith('tab-overview'));
    expect(ports.syncStateToUrl).toHaveBeenCalledWith('2026-07-09', 'tab-overview', 'arbitrary-enclosure');
    if (entry === 'logo') expect(document.activeElement.id).toBe('tab-overview-heading');
    controller.abort();
  });

  it('keeps the existing report-generation navigation guard active for the Reports workspace', async () => {
    document.body.innerHTML = '<button class="tab-btn" data-tab="tab-overview">Overview</button>';
    const controller = new AbortController();
    const state = {
      selectedDate: '2026-10-12',
      activeTerrarium: 'header-enclosure',
      reportsView: { busy: true, scopeId: 'room-reference' },
      dataReportGenerating: true
    };
    const ports = createDummyPorts({
      getActiveTabId: vi.fn(() => 'tab-reports'),
      showConfirmDialog: vi.fn().mockResolvedValue(false)
    });
    bindShellListeners({ state }, ports, { signal: controller.signal });

    document.querySelector('.tab-btn').click();
    await vi.waitFor(() => expect(ports.showConfirmDialog).toHaveBeenCalledOnce());
    expect(ports.switchTab).not.toHaveBeenCalled();

    ports.showConfirmDialog.mockResolvedValue(true);
    document.querySelector('.tab-btn').click();
    await vi.waitFor(() => expect(ports.switchTab).toHaveBeenCalledWith('tab-overview'));
    expect(ports.syncStateToUrl).toHaveBeenCalledWith('2026-10-12', 'tab-overview', 'header-enclosure');
    controller.abort();
  });

  it('leaves modified and middle clicks native and makes current Overview a no-op', () => {
    // Hash-only href avoids jsdom's unsupported native navigation; browser coverage uses real URLs.
    document.body.innerHTML = '<a id="gaia-overview-link" href="#native-overview">Gaia</a>';
    const controller = new AbortController();
    const ports = createDummyPorts({ getActiveTabId: vi.fn(() => 'tab-overview') });
    bindShellListeners({ state: { reportsView: { generating: true } } }, ports, { signal: controller.signal });
    const link = document.getElementById('gaia-overview-link');
    const nativeDefaults = [];
    // Observe the production handler's decision, then cancel jsdom's unsupported browser default.
    link.addEventListener('click', event => {
      nativeDefaults.push(event.defaultPrevented);
      event.preventDefault();
    });
    for (const options of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...options });
      link.dispatchEvent(event);
      expect(nativeDefaults.at(-1)).toBe(false);
    }
    link.click();
    expect(ports.switchTab).not.toHaveBeenCalled();
    expect(ports.syncStateToUrl).not.toHaveBeenCalled();
    expect(ports.showConfirmDialog).not.toHaveBeenCalled();
    controller.abort();
  });

  it('routes Reports scope Back/Forward through URL restoration', async () => {
    document.body.innerHTML = '<input id="date-select">';
    const state = {
      selectedDate: '2026-10-12',
      activeTerrarium: 'header-enclosure',
      terrariumsRegistry: [{ id: 'header-enclosure', role: 'animal' }],
      defaultTerrarium: 'header-enclosure'
    };
    const controller = new AbortController();
    const ports = createDummyPorts({
      getActiveTabId: vi.fn(() => 'tab-overview'),
      syncStateToUrl: vi.fn(),
      loadStateFromUrl: vi.fn(),
      fetchConfig: vi.fn()
    });
    bindShellListeners({ state }, ports, { signal: controller.signal });

    window.history.replaceState({}, '', '/?tab=tab-reports&terrarium=header-enclosure&reportScope=unknown-explicit');
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    await vi.waitFor(() => expect(ports.loadStateFromUrl).toHaveBeenCalledOnce());
    expect(ports.fetchConfig).toHaveBeenCalledOnce();

    window.history.replaceState({}, '', '/?tab=tab-overview&terrarium=header-enclosure');
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    await vi.waitFor(() => expect(ports.loadStateFromUrl).toHaveBeenCalledTimes(2));
    expect(ports.fetchConfig).toHaveBeenCalledTimes(2);
    controller.abort();
  });

  it('traps Tab focus within lightbox and closes on Escape via explicit port', () => {
    document.body.innerHTML = `
      <input id="date-select">
      <div id="lightbox" role="dialog" aria-modal="true" aria-label="Photo viewer">
        <button id="close-lightbox" class="btn-close">Close</button>
        <button id="lightbox-refresh-source" class="btn secondary">Refresh</button>
      </div>
    `;
    const ports = createDummyPorts({
      isModalOpen: vi.fn(id => id === 'lightbox'),
      closeImageLightbox: vi.fn()
    });
    const ctx = { state: {} };

    bindShellListeners(ctx, ports);

    const lightbox = document.getElementById('lightbox');
    const closeBtn = document.getElementById('close-lightbox');
    const refreshBtn = document.getElementById('lightbox-refresh-source');

    // Tab trap: from last element to first
    refreshBtn.focus();
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    lightbox.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Escape closes lightbox
    const escEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    window.dispatchEvent(escEvent);
    expect(escEvent.defaultPrevented).toBe(true);
    expect(ports.closeImageLightbox).toHaveBeenCalled();
  });

  it('honors abort signal so listeners are cleaned up or skipped when aborted', async () => {
    document.body.innerHTML = `
      <button class="tab-btn" data-tab="tab-trends">Trends</button>
    `;
    const controller = new AbortController();
    controller.abort();

    const ports = createDummyPorts();
    bindShellListeners({ state: {} }, ports, { signal: controller.signal });

    document.querySelector('.tab-btn').click();
    expect(ports.switchTab).not.toHaveBeenCalled();
  });
});
