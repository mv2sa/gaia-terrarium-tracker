import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { appState, createInitialAppState, createAppContext } from '../../public/app/app-state.js';
import { initializeAppShell } from '../../public/app/core/app-shell-initialization.js';
import { captureRequestContext, init as initRequestContext, requestContextIsCurrent } from '../../public/app/features/core/request-context.js';
import {
  bindOnboardingControls,
  init as initOnboarding,
  loadOnboardingChecklist,
  renderOnboardingChecklist,
  setupOnboardingWizard
} from '../../public/app/features/onboarding/index.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { init as initTerrariumManager, fetchTerrariums } from '../../public/app/features/terrarium-manager/index.js';

const require = createRequire(import.meta.url);
const { createRegistryService } = require('../../lib/services/registry.js');
const { createTerrariumsService } = require('../../lib/services/terrariums.js');

const response = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data
});

function registry(terrariums, needsSetup, scope = 'real', defaultTerrarium = null) {
  return { scope, terrariums, needs_setup: needsSetup, default_terrarium: defaultTerrarium };
}

function setupState() {
  Object.assign(appState, createInitialAppState());
  document.body.innerHTML = `
    <select id="terrarium-switcher"></select><div id="terrarium-picker-list"></div>
    <section class="tab-pane active" id="tab-overview"><h2 id="tab-overview-heading" tabindex="-1">Overview</h2>
      <div id="overview-grid"><p id="overview-source-warning">Camera source warning remains visible.</p></div>
      <div id="onboarding-checklist-card" hidden><span id="onboarding-checklist-summary"></span>
        <div id="onboarding-checklist-items"></div></div>
    </section>
    <section class="tab-pane" id="tab-settings"><h2>Settings</h2><button id="btn-view-setup-checklist">First-run checklist</button>
      <div id="setup-validation-body">Storage validation warning remains visible.</div>
      <button id="btn-refresh-setup-validation"></button></section>`;
  const ctx = createAppContext({
    state: appState,
    deps: {
      document,
      captureRequestContext,
      requestContextIsCurrent,
      apiPathForTerrarium: (url, terrariumId) => terrariumId ? `${url}?terrarium=${encodeURIComponent(terrariumId)}` : url,
      escapeHtml: value => String(value ?? ''),
      escapeAttr: value => String(value ?? ''),
      confirmDiscardSettingsChanges: vi.fn(async () => true),
      getActiveTabId: vi.fn(() => 'tab-overview'),
      syncStateToUrl: vi.fn(),
      setSelectedDateAndSync: vi.fn(),
      populateSwitcher: vi.fn(),
      applyTerrariumSettings: vi.fn(),
      fetchConfig: vi.fn(),
      fetchData: vi.fn(),
      loadBaseline: vi.fn(),
      loadSetupValidation: vi.fn(),
      loadOverviewReading: vi.fn(),
      checkRenderStatus: vi.fn(),
      loadLiveMonitorModeSetting: vi.fn(),
      loadCameraLiveConfig: vi.fn(),
      loadSensorAssignment: vi.fn(),
      lockBodyScroll: vi.fn(),
      unlockBodyScroll: vi.fn(),
      showToast: vi.fn()
    },
    actions: { invalidateEvidenceViews: options => invalidateEvidenceViews(ctx, options) }
  });
  initRequestContext(ctx);
  initTerrariumManager(ctx);
  initOnboarding(ctx);
  vi.stubGlobal('fetch', vi.fn());
  return ctx;
}

function setFirstRunReady({ activeTerrarium = null } = {}) {
  appState.activeTerrarium = activeTerrarium;
  appState.terrariumsRegistry = [];
  appState.registryReadinessKnown = true;
  appState.registryNeedsSetup = true;
  appState.registryReadinessScope = 'real';
  appState.registryReadinessGeneration += 1;
}

function checklistPayload(label = 'Review the source setup') {
  return {
    summary: { total: 1, complete: 0, status: 'in_progress' },
    items: [{ id: 'source-setup', label, action: 'Review setup guidance.', status: 'needs_review', complete: false }]
  };
}

function addWizardMarkup() {
  document.body.insertAdjacentHTML('beforeend', `
    <div id="onboarding-overlay" hidden>
      <button id="onboarding-close" type="button">Close</button>
      <div class="onboarding-pane" data-pane="1"><input id="ob-name" value="First enclosure"></div>
      <div class="onboarding-pane" data-pane="2"><input id="ob-species" value="Gecko"></div>
      <div class="onboarding-pane" data-pane="3"></div>
      <input id="ob-resident" value="Resident"><select id="ob-gender"><option value="unknown_unsexed">Unknown</option></select>
      <input id="ob-gender-confirmed" type="checkbox"><input id="ob-origin" value=""><input id="ob-dob" value="">
      <input id="ob-dob-confirmed" type="checkbox"><input id="ob-diet" value=""><textarea id="ob-care-sheet"></textarea>
      <select id="ob-theme"><option value="tropical">Tropical</option></select>
      <input id="ob-camera" type="checkbox"><input id="ob-sensors" type="checkbox"><input id="ob-has-resident" type="checkbox" checked>
      <button id="onboarding-back" type="button"></button><button id="onboarding-next" type="button"></button>
      <button id="onboarding-create" type="button">Create Terrarium</button>
      <div id="onboarding-step-status"></div><div id="onboarding-error" hidden></div>
    </div>`);
}

async function triggerSuccessfulCreation(ctx) {
  const newTerrarium = { id: 'first-animal', name: 'First enclosure', role: 'animal' };
  fetch.mockImplementation(async (url, options = {}) => {
    if (url === '/api/terrariums' && options.method === 'POST') {
      return response({ created: newTerrarium.id, default_terrarium: newTerrarium.id, terrariums: [...appState.terrariumsRegistry, newTerrarium] });
    }
    if (url === '/api/onboarding-checklist') return response(checklistPayload('Stale first-run response'));
    throw new Error(`Unexpected request: ${url}`);
  });
  appState.onboardingStep = 3;
  const actions = {
    ...ctx.actions,
    getActiveTabId: vi.fn(() => 'tab-overview'),
    loadOnboardingChecklist
  };
  const wizardCtx = createAppContext({ state: appState, deps: ctx.deps, actions });
  bindOnboardingControls(wizardCtx);
  setupOnboardingWizard();
  document.getElementById('onboarding-create').click();
  await vi.waitFor(() => expect(appState.activeTerrarium).toBe(newTerrarium.id));
}

describe('installation first-run checklist lifecycle', () => {
  let ctx;

  beforeEach(() => { ctx = setupState(); });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('does not request or publish the retired checklist for an established animal registry', async () => {
    fetch.mockResolvedValueOnce(response(registry([{ id: 'animal-a', role: 'animal' }], false, 'real', 'animal-a')));

    await expect(fetchTerrariums()).resolves.toEqual({ needsSetup: false });
    await loadOnboardingChecklist();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('/api/terrariums');
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
    expect(document.getElementById('btn-view-setup-checklist').hidden).toBe(true);
    expect(document.getElementById('setup-validation-body').textContent).toContain('Storage validation warning');
    expect(document.getElementById('overview-source-warning').textContent).toContain('Camera source warning');
  });

  it('does not treat a registry response without authoritative needs_setup as completed or checklist-eligible', async () => {
    fetch.mockResolvedValueOnce(response({ scope: 'real', default_terrarium: 'animal-a', terrariums: [{ id: 'animal-a', role: 'animal' }] }));

    await fetchTerrariums();
    await loadOnboardingChecklist();

    expect(appState.registryReadinessKnown).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
  });

  it.each([
    ['empty', []],
    ['reference-only', [{ id: 'ambient', role: 'reference' }]]
  ])('keeps mandatory setup independent and allows the first-run guidance flow for a %s registry', async (_label, scopes) => {
    fetch.mockResolvedValueOnce(response(registry(scopes, true)));
    const openOnboarding = vi.fn();
    const shell = await initializeAppShell({
      setupEventListeners: vi.fn(), appContext: ctx, fetchAuthRole: vi.fn(), refreshDemoModeRibbon: vi.fn(),
      fetchTerrariums, openOnboarding, loadStateFromUrl: vi.fn(), markAppShellReady: vi.fn(), startNonessentialWork: vi.fn()
    });

    expect(shell).toBe('onboarding');
    expect(openOnboarding).toHaveBeenCalledWith(true);
    expect(appState.registryReadinessKnown).toBe(true);
    expect(appState.registryNeedsSetup).toBe(true);
    fetch.mockResolvedValueOnce(response(checklistPayload()));
    await loadOnboardingChecklist();

    expect(fetch).toHaveBeenLastCalledWith('/api/onboarding-checklist');
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(false);
    expect(document.querySelector('[data-action="dismiss-onboarding-checklist"]')).toBeNull();
  });

  it('opens mandatory onboarding for an actual role-less reserved reference-only registry', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'gaia-first-run-registry-'));
    try {
      const notesDir = path.join(root, 'notes');
      mkdirSync(notesDir, { recursive: true });
      const registryFile = path.join(notesDir, 'terrariums.json');
      const reservedId = 'custom-reference-scope';
      writeFileSync(registryFile, JSON.stringify({
        default_terrarium: reservedId,
        terrariums: [{ id: reservedId, name: 'Room reference' }]
      }));
      const logger = { error: vi.fn() };
      const registryService = createRegistryService({
        fs: require('node:fs'), path, notesDir, publicDir: root, registryFile,
        terrariumIdPattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
        reservedTerrariumIds: new Set([reservedId]), referenceZoneId: reservedId,
        referenceRole: 'reference', logger
      });
      const terrariumsService = createTerrariumsService({
        fs: require('node:fs'), path, notesDir,
        loadRegistry: registryService.loadRegistry,
        getRegistryTerrariums: registryService.getRegistryTerrariums,
        isReferenceZone: registryService.isReferenceZone,
        getDemoTerrariumForSession: () => null,
        logger
      });
      const registryPayload = terrariumsService.registryPayload(null).body;
      expect(registryPayload.needs_setup).toBe(true);
      expect(registryPayload.terrariums).toEqual([{ id: reservedId, name: 'Room reference' }]);
      expect(registryPayload.terrariums[0]).not.toHaveProperty('role');

      fetch.mockResolvedValueOnce(response(registryPayload));
      const openOnboarding = vi.fn();
      const shell = await initializeAppShell({
        setupEventListeners: vi.fn(), appContext: ctx, fetchAuthRole: vi.fn(), refreshDemoModeRibbon: vi.fn(),
        fetchTerrariums, openOnboarding, loadStateFromUrl: vi.fn(), markAppShellReady: vi.fn(), startNonessentialWork: vi.fn()
      });

      expect(shell).toBe('onboarding');
      expect(openOnboarding).toHaveBeenCalledWith(true);
      expect(appState.registryReadinessKnown).toBe(true);
      expect(appState.registryNeedsSetup).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps eligible source failures visible without masking Overview warnings or Setup Validation', async () => {
    setFirstRunReady();
    fetch.mockResolvedValueOnce(response({ error: 'unavailable' }, 503));

    await loadOnboardingChecklist();

    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(false);
    expect(document.querySelector('#onboarding-checklist-items [role="alert"]')?.textContent).toContain('could not be loaded');
    expect(document.getElementById('setup-validation-body').textContent).toContain('Storage validation warning');
    expect(document.getElementById('overview-source-warning').textContent).toContain('Camera source warning');
  });

  it('keeps the existing enclosure’s day notes and exact retry when following another creation', async () => {
    appState.activeTerrarium = 'prior';
    appState.terrariumsRegistry = [{ id: 'prior', role: 'animal' }];
    const retry = { operation: { operation_id: 'only-retry' }, note: 'Draft' };
    appState.caretakerDraftActor = () => true;
    appState.caretakerDrafts = new Map([['prior:2026-05-01:enclosure', 'Earlier day']]);
    appState.caretakerResidentDrafts = new Map([['prior:2026-05-01:resident:fern', retry]]);
    try {
      addWizardMarkup();
      await triggerSuccessfulCreation(ctx);
      expect(appState.caretakerDrafts.get('prior:2026-05-01:enclosure')).toBe('Earlier day');
      expect(appState.caretakerResidentDrafts.get('prior:2026-05-01:resident:fern')).toBe(retry);
    } finally {
      delete appState.caretakerDraftActor;
      delete appState.caretakerDrafts;
      delete appState.caretakerResidentDrafts;
    }
  });

  it('loads all enclosure-bound Settings panels after following the first creation', async () => {
    setFirstRunReady();
    addWizardMarkup();
    ctx.deps.getActiveTabId.mockReturnValue('tab-settings');
    await triggerSuccessfulCreation(ctx);
    for (const key of ['loadSetupValidation', 'loadBaseline', 'loadOverviewReading', 'loadSensorAssignment',
      'checkRenderStatus', 'loadCameraLiveConfig', 'loadLiveMonitorModeSetting']) {
      expect(ctx.deps[key], key).toHaveBeenCalledOnce();
    }
  });

  it('fences a slow first-run response when the wizard creates the first animal enclosure', async () => {
    setFirstRunReady();
    document.getElementById('btn-view-setup-checklist').hidden = false;
    renderOnboardingChecklist(checklistPayload());
    addWizardMarkup();
    let resolveChecklist;
    fetch.mockImplementation((url, options = {}) => {
      if (url === '/api/onboarding-checklist') return new Promise(resolve => { resolveChecklist = resolve; });
      if (url === '/api/terrariums' && options.method === 'POST') {
        return Promise.resolve(response({ created: 'first-animal', default_terrarium: 'first-animal', terrariums: [{ id: 'first-animal' }] }));
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    const pending = loadOnboardingChecklist();
    await vi.waitFor(() => expect(resolveChecklist).toBeTypeOf('function'));

    await triggerSuccessfulCreation(ctx);
    expect(appState.registryReadinessKnown).toBe(false);
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
    expect(document.getElementById('btn-view-setup-checklist').hidden).toBe(true);
    resolveChecklist(response(checklistPayload('Late response from before creation')));
    await pending;

    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
    expect(document.getElementById('onboarding-checklist-items').textContent).toBe('');
    expect(fetch.mock.calls.filter(([url]) => url === '/api/onboarding-checklist')).toHaveLength(1);
  });

  it('keeps a first-run response from an earlier real/demo/ABA scope from reopening the retired card', async () => {
    setFirstRunReady({ activeTerrarium: null });
    let resolveFirstRun;
    fetch.mockImplementationOnce(() => new Promise(resolve => { resolveFirstRun = resolve; }));
    const pending = loadOnboardingChecklist();
    await vi.waitFor(() => expect(resolveFirstRun).toBeTypeOf('function'));

    appState.demoModeActive = true;
    appState.demoTerrariumId = 'demo-workspace';
    fetch.mockResolvedValueOnce(response(registry([{ id: 'demo-workspace', role: 'animal', demo: true }], false, 'demo', 'demo-workspace')));
    await fetchTerrariums();
    // Resetting the same synthetic workspace is a generation change even though its scope id is unchanged.
    fetch.mockResolvedValueOnce(response(registry([{ id: 'demo-workspace', role: 'animal', demo: true }], false, 'demo', 'demo-workspace')));
    await fetchTerrariums();
    appState.demoModeActive = false;
    appState.demoTerrariumId = null;
    fetch.mockResolvedValueOnce(response(registry([{ id: 'animal-a', role: 'animal' }], false, 'real', 'animal-a')));
    await fetchTerrariums();

    resolveFirstRun(response(checklistPayload('Late response from prior workspace')));
    await pending;
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
    expect(document.getElementById('onboarding-checklist-items').textContent).toBe('');
    expect(document.getElementById('btn-view-setup-checklist').hidden).toBe(true);
  });

  it('moves focus out of the checklist shortcut before hiding it on an established registry', async () => {
    const shortcut = document.getElementById('btn-view-setup-checklist');
    const settings = document.getElementById('tab-settings');
    document.getElementById('tab-overview').classList.remove('active');
    settings.classList.add('active');
    const heading = settings.querySelector('h2');
    shortcut.hidden = false;
    shortcut.focus();
    fetch.mockResolvedValueOnce(response(registry([{ id: 'animal-a', role: 'animal' }], false, 'real', 'animal-a')));

    await fetchTerrariums();

    expect(shortcut.hidden).toBe(true);
    expect(document.activeElement).toBe(heading);
  });
});
