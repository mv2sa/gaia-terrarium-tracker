import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApp } from './helpers/load-app.js';
import { appContext } from '../../public/app/runtime-context.js';
import {
  closeOnboarding,
  openOnboarding,
  setupOnboardingWizard
} from '../../public/app/features/onboarding/index.js';

function unloadPrevented() {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

// Mirrors the resident-relevant subset of public/html/16-onboarding-wizard-scripts-close.html
// (Step 2 + Step 3), enough to exercise the real switch/fields-visibility wiring end to end.
function mountOnboardingWizardFixture() {
  document.body.innerHTML += `
    <div class="onboarding-overlay" id="onboarding-overlay" data-draft-policy="fields" data-draft-owner="settings" data-draft-surface="onboarding" hidden>
      <div class="onboarding-modal glass-card" role="dialog" aria-modal="true" aria-labelledby="onboarding-title">
        <div class="onboarding-header">
          <h2 id="onboarding-title">🌱 New Terrarium Setup</h2>
          <button type="button" id="onboarding-close" class="onboarding-close" aria-label="Close">×</button>
        </div>
        <div class="onboarding-steps" id="onboarding-steps">
          <span class="onboarding-step active" data-step="1">1 · Basics</span>
          <span class="onboarding-step" data-step="2">2 · Resident</span>
          <span class="onboarding-step" data-step="3">3 · Care Sheet</span>
        </div>
        <p id="onboarding-step-status" class="visually-hidden" aria-live="polite"></p>
        <div id="onboarding-error" class="onboarding-error" role="alert" hidden></div>
        <div class="onboarding-body">
          <div class="onboarding-pane active" data-pane="1">
            <div class="form-group"><label for="ob-name">Terrarium Name</label><input type="text" id="ob-name"></div>
            <div class="form-group"><label for="ob-theme">Theme</label><select id="ob-theme"><option value="tropical" selected>Tropical</option><option value="savannah">Savannah</option></select></div>
            <label class="ob-check"><input type="checkbox" id="ob-camera"> Has camera</label>
            <label class="ob-check"><input type="checkbox" id="ob-sensors"> Has sensors</label>
          </div>
          <div class="onboarding-pane" data-pane="2">
            <label class="ob-check">
              <input type="checkbox" id="ob-has-resident" class="switch-input" role="switch" checked>
              This enclosure has an active resident
            </label>
            <div id="ob-resident-fields">
              <div class="form-group"><label for="ob-species">Resident Species</label><input type="text" id="ob-species"></div>
              <div class="form-group"><label for="ob-resident">Resident Name</label><input type="text" id="ob-resident"></div>
              <select id="ob-gender"><option value="unknown_unsexed" selected>Unknown</option></select>
              <input type="checkbox" id="ob-gender-confirmed">
              <input type="text" id="ob-origin">
              <input type="date" id="ob-dob">
              <input type="checkbox" id="ob-dob-confirmed">
              <textarea id="ob-diet"></textarea>
            </div>
            <p class="section-desc" id="ob-residentless-note" hidden>You can add a resident anytime in Settings.</p>
          </div>
          <div class="onboarding-pane" data-pane="3">
            <div id="ob-care-sheet-fields">
              <button type="button" id="ob-generate-care-sheet">✨ Generate from species</button>
              <input type="file" id="ob-care-sheet-file">
              <textarea id="ob-care-sheet"></textarea>
            </div>
            <p class="section-desc" id="ob-care-sheet-residentless-note" hidden>Care sheets need a resident species.</p>
          </div>
        </div>
        <div class="onboarding-footer">
          <button type="button" id="onboarding-back" disabled>Back</button>
          <span class="onboarding-spacer"></span>
          <button type="button" id="onboarding-next" class="btn primary">Next</button>
          <button type="button" id="onboarding-create" class="btn primary" hidden>Create Terrarium</button>
        </div>
      </div>
    </div>
  `;
}

describe('Onboarding wizard resident-less switch (EV-01A2)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('defaults the switch to checked and shows the resident fields on open (existing occupied setup, zero extra clicks)', async () => {
    await loadApp();
    mountOnboardingWizardFixture();
    setupOnboardingWizard();

    openOnboarding(false);

    expect(document.getElementById('ob-has-resident').checked).toBe(true);
    expect(document.getElementById('ob-resident-fields').hidden).toBe(false);
    expect(document.getElementById('ob-residentless-note').hidden).toBe(true);
    expect(document.getElementById('ob-care-sheet-fields').hidden).toBe(false);
    expect(document.getElementById('ob-care-sheet-residentless-note').hidden).toBe(true);
  });

  it('hides the resident-detail fields and Step 3 care-sheet controls, and shows the explanatory notes, when unchecked', async () => {
    await loadApp();
    mountOnboardingWizardFixture();
    setupOnboardingWizard();
    openOnboarding(false);

    const toggle = document.getElementById('ob-has-resident');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));

    expect(document.getElementById('ob-resident-fields').hidden).toBe(true);
    expect(document.getElementById('ob-residentless-note').hidden).toBe(false);
    expect(document.getElementById('ob-care-sheet-fields').hidden).toBe(true);
    expect(document.getElementById('ob-care-sheet-residentless-note').hidden).toBe(false);
  });

  it('lets Next proceed past Step 2 with a blank species once resident-less is chosen', async () => {
    await loadApp();
    mountOnboardingWizardFixture();
    setupOnboardingWizard();
    openOnboarding(false);

    document.getElementById('ob-name').value = 'Plant-only Vivarium';
    document.querySelector('.onboarding-step[data-step="1"]');
    // Advance to step 2 the same way the real Next button does.
    document.getElementById('onboarding-next').click();
    expect(document.querySelector('.onboarding-pane[data-pane="2"]').classList.contains('active')).toBe(true);

    const toggle = document.getElementById('ob-has-resident');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    // Species stays blank -- proceeding must not require it once resident-less is chosen.
    expect(document.getElementById('ob-species').value).toBe('');

    document.getElementById('onboarding-next').click();

    expect(document.querySelector('.onboarding-pane[data-pane="3"]').classList.contains('active')).toBe(true);
    expect(document.getElementById('ob-species').getAttribute('aria-invalid')).not.toBe('true');
  });

  it('resets the switch to checked and re-shows the fields the next time the wizard opens', async () => {
    await loadApp();
    mountOnboardingWizardFixture();
    setupOnboardingWizard();
    openOnboarding(false);
    const toggle = document.getElementById('ob-has-resident');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    closeOnboarding(true);

    openOnboarding(false);

    expect(document.getElementById('ob-has-resident').checked).toBe(true);
    expect(document.getElementById('ob-resident-fields').hidden).toBe(false);
  });

  it('submits the frozen `occupancy: "residentless"` payload (never an inferred blank species) when creating a plant-only terrarium', async () => {
    await loadApp();
    const { openOnboarding: open, setupOnboardingWizard: setup } = await import('../../public/app/features/onboarding/index.js');
    const { appContext: context } = await import('../../public/app/runtime-context.js');
    mountOnboardingWizardFixture();
    setup();
    open(false);
    document.getElementById('ob-name').value = 'Plant-only Vivarium';
    const toggle = document.getElementById('ob-has-resident');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ terrariums: [{ id: 'plant-only-vivarium', name: 'Plant-only Vivarium' }], default_terrarium: 'plant-only-vivarium', created: 'plant-only-vivarium' })
    });
    vi.stubGlobal('fetch', fetchMock);
    context.actions.fetchLastSighting = vi.fn();
    context.actions.fetchAvailableReports = vi.fn();
    context.actions.fetchUnconfirmedSightings = vi.fn();
    context.actions.fetchConfig = vi.fn();
    context.actions.fetchData = vi.fn();
    context.actions.refreshVisionReview = vi.fn();
    context.actions.loadSensorAssignment = vi.fn();
    context.actions.populateSwitcher = vi.fn();
    context.actions.applyTerrariumSettings = vi.fn();
    context.actions.setSelectedDateAndSync = vi.fn();
    context.actions.getActiveTabId = vi.fn(() => 'tab-report');

    document.getElementById('onboarding-create').click();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledWith('/api/terrariums', expect.objectContaining({ method: 'POST' }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ name: 'Plant-only Vivarium', occupancy: 'residentless' });
    expect(body).not.toHaveProperty('species');
    expect(body).not.toHaveProperty('resident');
  });

  it('applies theme preview immediately on selection and auto resets to current theme on cancel', async () => {
    await loadApp();
    const { closeOnboarding: close, openOnboarding: open, setupOnboardingWizard: setup } = await import('../../public/app/features/onboarding/index.js');
    const { appState } = await import('../../public/app/app-state.js');
    mountOnboardingWizardFixture();
    setup();
    appState.activeTerrariumTheme = 'wetlands';
    document.body.className = 'theme-wetlands';
    open(false);
    expect(document.body.classList.contains('theme-tropical')).toBe(true);
    expect(document.body.classList.contains('theme-wetlands')).toBe(false);

    const themeSelect = document.getElementById('ob-theme');
    themeSelect.value = 'savannah';
    themeSelect.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.body.classList.contains('theme-savannah')).toBe(true);
    expect(document.body.classList.contains('theme-wetlands')).toBe(false);

    await close(true);
    expect(document.body.classList.contains('theme-wetlands')).toBe(true);
    expect(document.body.classList.contains('theme-savannah')).toBe(false);
  });

  describe('Bounded onboarding idle draft ownership (#969)', () => {
    let stopIdleReturn;
    let uninstallGuard;

    afterEach(() => {
      stopIdleReturn?.();
      stopIdleReturn = null;
      uninstallGuard?.();
      uninstallGuard = null;
    });

    it('preserves dirty draft state and keeps overlay open when discard prompt is declined', async () => {
      await loadApp();
      const {
        closeOnboarding: close,
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const { bindIdleReturn, hasUnsavedDrafts } = await import('../../public/app/core/idle-return.js');
      const { installUnloadGuard, blockingReasons } = await import('../../public/app/core/unload-guard.js');
      uninstallGuard = installUnloadGuard(window);
      stopIdleReturn = bindIdleReturn(appContext, { reload: vi.fn(), rendered: field => !field.closest('[hidden]') });
      mountOnboardingWizardFixture();
      setup();
      const confirmSpy = vi.fn().mockResolvedValue(false);
      appContext.deps.showConfirmDialog = confirmSpy;

      open(false);
      const nameInput = document.getElementById('ob-name');
      nameInput.focus();
      nameInput.value = 'Incomplete terrarium';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(true);

      await close();

      expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Discard terrarium setup?',
        variant: 'danger'
      }));
      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);
      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(true);
      expect(nameInput.value).toBe('Incomplete terrarium');
    });

    it('releases only drafts owned by onboarding overlay on confirmed close and preserves unrelated drafts', async () => {
      await loadApp();
      const {
        closeOnboarding: close,
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const { bindIdleReturn, hasUnsavedDrafts } = await import('../../public/app/core/idle-return.js');
      const { installUnloadGuard, blockingReasons } = await import('../../public/app/core/unload-guard.js');
      uninstallGuard = installUnloadGuard(window);
      stopIdleReturn = bindIdleReturn(appContext, { reload: vi.fn(), rendered: field => !field.closest('[hidden]') });
      mountOnboardingWizardFixture();
      const unrelated = document.createElement('input');
      unrelated.id = 'unrelated-field';
      unrelated.value = 'clean-baseline';
      unrelated.dataset.draftPolicy = 'fields';
      unrelated.dataset.draftOwner = 'settings';
      unrelated.dataset.draftSurface = 'settings';
      document.body.appendChild(unrelated);
      setup();

      const confirmSpy = vi.fn().mockResolvedValue(true);
      appContext.deps.showConfirmDialog = confirmSpy;

      unrelated.focus();
      unrelated.value = 'dirty-unrelated';
      unrelated.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      open(false);
      const nameInput = document.getElementById('ob-name');
      nameInput.focus();
      nameInput.value = 'Discardable terrarium';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      await close();

      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(document.getElementById('onboarding-overlay').hidden).toBe(true);
      // Unrelated draft outside overlay remains protected
      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(true);

      // Reverting unrelated field heals the remaining draft
      unrelated.value = 'clean-baseline';
      unrelated.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(false);
      expect(blockingReasons()).not.toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(false);
    });

    it('releases overlay drafts when close is confirmed with no unrelated drafts', async () => {
      await loadApp();
      const {
        closeOnboarding: close,
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const { bindIdleReturn, hasUnsavedDrafts } = await import('../../public/app/core/idle-return.js');
      const { installUnloadGuard, blockingReasons } = await import('../../public/app/core/unload-guard.js');
      uninstallGuard = installUnloadGuard(window);
      stopIdleReturn = bindIdleReturn(appContext, { reload: vi.fn(), rendered: field => !field.closest('[hidden]') });
      mountOnboardingWizardFixture();
      setup();
      const confirmSpy = vi.fn().mockResolvedValue(true);
      appContext.deps.showConfirmDialog = confirmSpy;

      open(false);
      const nameInput = document.getElementById('ob-name');
      nameInput.focus();
      nameInput.value = 'Another terrarium';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(true);

      await close();

      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(document.getElementById('onboarding-overlay').hidden).toBe(true);
      expect(hasUnsavedDrafts()).toBe(false);
      expect(blockingReasons()).not.toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(false);
    });

    it('does not close or prompt when initial mandatory onboarding is active', async () => {
      await loadApp();
      const {
        closeOnboarding: close,
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const { bindIdleReturn, hasUnsavedDrafts } = await import('../../public/app/core/idle-return.js');
      const { installUnloadGuard, blockingReasons } = await import('../../public/app/core/unload-guard.js');
      uninstallGuard = installUnloadGuard(window);
      stopIdleReturn = bindIdleReturn(appContext, { reload: vi.fn(), rendered: field => !field.closest('[hidden]') });
      mountOnboardingWizardFixture();
      setup();
      const confirmSpy = vi.fn().mockResolvedValue(true);
      appContext.deps.showConfirmDialog = confirmSpy;

      open(true);
      const nameInput = document.getElementById('ob-name');
      nameInput.focus();
      nameInput.value = 'Mandatory terrarium';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');

      await close();

      expect(confirmSpy).not.toHaveBeenCalled();
      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);
      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');
    });

    it('retains genuine onboarding drafts when hidden without release and does not discard on reentry', async () => {
      await loadApp();
      const {
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const { bindIdleReturn, hasUnsavedDrafts } = await import('../../public/app/core/idle-return.js');
      const { installUnloadGuard, blockingReasons } = await import('../../public/app/core/unload-guard.js');
      uninstallGuard = installUnloadGuard(window);
      stopIdleReturn = bindIdleReturn(appContext, { reload: vi.fn(), rendered: field => !field.closest('[hidden]') });
      mountOnboardingWizardFixture();
      setup();

      open(false);
      const nameInput = document.getElementById('ob-name');
      nameInput.focus();
      nameInput.value = 'Draft In Progress';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));

      expect(hasUnsavedDrafts()).toBe(true);

      // Programmatic/external hiding without admitted release retains genuine draft
      const overlay = document.getElementById('onboarding-overlay');
      overlay.hidden = true;
      expect(hasUnsavedDrafts()).toBe(true);
      expect(blockingReasons()).toContain('unsaved-field-draft');
      expect(unloadPrevented()).toBe(true);

      // Re-entry while open and dirty does not silently discard
      overlay.hidden = false;
      open(false);
      expect(nameInput.value).toBe('Draft In Progress');
      expect(hasUnsavedDrafts()).toBe(true);
    });

    it('releases stale drafts on clean open before focusing fields', async () => {
      await loadApp();
      const {
        closeOnboarding: close,
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const { bindIdleReturn, hasUnsavedDrafts } = await import('../../public/app/core/idle-return.js');
      const { installUnloadGuard } = await import('../../public/app/core/unload-guard.js');
      uninstallGuard = installUnloadGuard(window);
      stopIdleReturn = bindIdleReturn(appContext, { reload: vi.fn(), rendered: field => !field.closest('[hidden]') });
      mountOnboardingWizardFixture();
      setup();
      const confirmSpy = vi.fn().mockResolvedValue(true);
      appContext.deps.showConfirmDialog = confirmSpy;

      open(false);
      const nameInput = document.getElementById('ob-name');
      nameInput.focus();
      nameInput.value = 'Discarded Terrarium';
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      expect(hasUnsavedDrafts()).toBe(true);

      await close();
      expect(hasUnsavedDrafts()).toBe(false);

      // Reopening starts completely clean and releases baseline
      open(false);
      expect(nameInput.value).toBe('');
      expect(hasUnsavedDrafts()).toBe(false);
    });
  });

  describe('Settings draft lifecycle during onboarding enclosure creation (#969)', () => {
    it('declining discard confirmation prevents POST, preserves Settings draft, and keeps onboarding open', async () => {
      await loadApp();
      const {
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const {
        markSettingsFormClean,
        isSettingsFormDirty
      } = await import('../../public/app/features/settings/state.js');

      mountOnboardingWizardFixture();
      document.body.innerHTML += `
        <form id="baseline-form">
          <input id="res-name" value="Original Resident">
        </form>
      `;
      setup();

      markSettingsFormClean('enclosureBaseline');
      const resInput = document.getElementById('res-name');
      resInput.value = 'Unsaved Edit';
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

      const confirmSpy = vi.fn().mockResolvedValue(false);
      appContext.deps.showConfirmDialog = confirmSpy;

      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      open(false);
      document.getElementById('ob-name').value = 'New Terrarium';
      document.getElementById('ob-has-resident').checked = false;

      document.getElementById('onboarding-create').click();
      await vi.waitFor(() => {
        expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
          title: 'Discard unsaved Settings changes?',
          variant: 'danger'
        }));
        expect(document.getElementById('onboarding-create').disabled).toBe(false);
      });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      expect(resInput.value).toBe('Unsaved Edit');
      expect(document.getElementById('onboarding-create').textContent).toBe('Create Terrarium');
    });

    it('failed creation POST preserves Settings draft and keeps onboarding open', async () => {
      await loadApp();
      const {
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const {
        markSettingsFormClean,
        isSettingsFormDirty
      } = await import('../../public/app/features/settings/state.js');

      mountOnboardingWizardFixture();
      document.body.innerHTML += `
        <form id="baseline-form">
          <input id="res-name" value="Original Resident">
        </form>
      `;
      setup();

      markSettingsFormClean('enclosureBaseline');
      const resInput = document.getElementById('res-name');
      resInput.value = 'Unsaved Edit';
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

      const confirmSpy = vi.fn().mockResolvedValue(true);
      appContext.deps.showConfirmDialog = confirmSpy;

      const fetchMock = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.resolve({ error: 'Creation failed' })
      });
      vi.stubGlobal('fetch', fetchMock);

      open(false);
      document.getElementById('ob-name').value = 'New Terrarium';
      document.getElementById('ob-has-resident').checked = false;

      document.getElementById('onboarding-create').click();
      await vi.waitFor(() => {
        expect(document.getElementById('onboarding-error').textContent).toBe('Creation failed');
      });

      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      expect(resInput.value).toBe('Unsaved Edit');
      expect(document.getElementById('onboarding-create').disabled).toBe(false);
      expect(document.getElementById('onboarding-create').textContent).toBe('Create Terrarium');
    });

    it('synchronously guards concurrent clicks while confirmation is pending and restores create button on decline and success', async () => {
      await loadApp();
      const {
        closeOnboarding: close,
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const {
        markSettingsFormClean,
        isSettingsFormDirty
      } = await import('../../public/app/features/settings/state.js');

      mountOnboardingWizardFixture();
      document.body.innerHTML += `
        <form id="baseline-form">
          <input id="res-name" value="Original Resident">
        </form>
      `;
      setup();

      markSettingsFormClean('enclosureBaseline');
      document.getElementById('res-name').value = 'Unsaved Edit';
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

      let resolveConfirm;
      const confirmPromise = new Promise(resolve => { resolveConfirm = resolve; });
      const confirmSpy = vi.fn(() => confirmPromise);
      appContext.deps.showConfirmDialog = confirmSpy;

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({
          terrariums: [{ id: 'guarded-enclosure', name: 'Guarded Enclosure' }],
          created: 'guarded-enclosure',
          default_terrarium: 'guarded-enclosure'
        })
      });
      vi.stubGlobal('fetch', fetchMock);
      appContext.deps.fetch = fetchMock;

      appContext.actions.fetchConfig = vi.fn();
      appContext.actions.fetchData = vi.fn();
      appContext.actions.loadBaseline = vi.fn();
      appContext.actions.loadSensorAssignment = vi.fn();
      appContext.actions.loadOnboardingChecklist = vi.fn();
      appContext.actions.populateSwitcher = vi.fn();
      appContext.actions.applyTerrariumSettings = vi.fn();
      appContext.actions.setSelectedDateAndSync = vi.fn();
      appContext.deps.showToast = vi.fn();

      open(false);
      document.getElementById('ob-name').value = 'Guarded Enclosure';
      document.getElementById('ob-has-resident').checked = false;

      const createBtn = document.getElementById('onboarding-create');

      createBtn.click();
      createBtn.click();

      expect(confirmSpy).toHaveBeenCalledTimes(1);
      const terrariumPosts = () => fetchMock.mock.calls.filter(([url, opts]) => url === '/api/terrariums' && opts?.method === 'POST');
      expect(terrariumPosts()).toHaveLength(0);
      expect(createBtn.disabled).toBe(true);
      expect(createBtn.textContent).toBe('Creating...');

      // Attempt forced close and reopen while the prompt is pending
      await close(true);
      open(false);

      // Assert overlay remains open, fields not reset, and Create remains disabled
      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);
      expect(document.getElementById('ob-name').value).toBe('Guarded Enclosure');
      expect(createBtn.disabled).toBe(true);
      expect(createBtn.textContent).toBe('Creating...');

      resolveConfirm(true);

      await vi.waitFor(() => {
        expect(terrariumPosts()).toHaveLength(1);
        expect(createBtn.disabled).toBe(false);
        expect(document.getElementById('onboarding-overlay').hidden).toBe(true);
      });
      expect(createBtn.textContent).toBe('Create Terrarium');

      markSettingsFormClean('enclosureBaseline');
      document.getElementById('res-name').value = 'Another Edit';
      open(false);
      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);
      document.getElementById('ob-name').value = 'Second Enclosure';
      document.getElementById('ob-has-resident').checked = false;

      let resolveDecline;
      confirmSpy.mockImplementationOnce(() => new Promise(resolve => { resolveDecline = resolve; }));
      fetchMock.mockClear();

      createBtn.click();
      expect(createBtn.disabled).toBe(true);
      expect(createBtn.textContent).toBe('Creating...');

      resolveDecline(false);
      await vi.waitFor(() => {
        expect(createBtn.disabled).toBe(false);
      });
      expect(createBtn.textContent).toBe('Create Terrarium');
      expect(terrariumPosts()).toHaveLength(0);
      expect(document.getElementById('onboarding-overlay').hidden).toBe(false);

      // Verify normal non-in-flight close works
      await close(true);
      expect(document.getElementById('onboarding-overlay').hidden).toBe(true);
    });

    it('successful creation invalidates old snapshots, reloads camera live config when Settings is active, and prevents false discard warnings', async () => {
      await loadApp();
      const {
        openOnboarding: open,
        setupOnboardingWizard: setup
      } = await import('../../public/app/features/onboarding/index.js');
      const {
        isSettingsFormDirty,
        anySettingsFormDirty,
        confirmDiscardSettingsChanges
      } = await import('../../public/app/features/settings/state.js');
      const { appState } = await import('../../public/app/app-state.js');

      mountOnboardingWizardFixture();
      document.body.innerHTML += `
        <div class="settings-section" id="live-camera-section" hidden>
          <div id="live-camera-demo-unavailable" hidden></div>
          <div id="live-camera-live-controls">
            <p id="live-camera-loading" role="status">Loading live camera settings…</p>
            <div id="live-camera-error" hidden>
              <span id="live-camera-error-detail"></span>
              <button type="button" id="btn-live-camera-retry">Retry</button>
            </div>
            <form id="live-camera-form" hidden>
              <input type="text" id="live-camera-host">
              <input type="number" id="live-camera-port" value="443">
              <div id="live-camera-username-field">
                <input type="text" id="live-camera-username">
              </div>
              <div id="live-camera-password-field">
                <input type="password" id="live-camera-password" autocomplete="new-password">
                <button type="button" id="btn-live-camera-password-clear" hidden>Clear</button>
              </div>
              <div id="live-camera-credentials-saved" hidden>
                <p id="live-camera-credentials-saved-status">Username <strong id="live-camera-saved-username"></strong></p>
                <button type="button" id="btn-live-camera-credentials-change">Change</button>
              </div>
              <select id="live-camera-quality"><option value="720p">720p</option></select>
              <button type="submit" id="btn-live-camera-save">Save camera</button>
            </form>
          </div>
        </div>
      `;
      setup();

      appState.activeTerrarium = 'gaia';
      appContext.deps.getActiveTabId = vi.fn(() => 'tab-settings');
      appContext.actions.getActiveTabId = appContext.deps.getActiveTabId;

      const cameraConfigData = {
        host: 'camera.local',
        port: 443,
        username: 'admin',
        configured: true,
        pinnedFingerprint: '',
        snapshotQuality: 85,
        credentialsEditing: false
      };

      const fetchMock = vi.fn(async (url, options) => {
        if (typeof url === 'string' && url.includes('/api/terrariums') && options?.method === 'POST') {
          return {
            ok: true,
            json: () => Promise.resolve({
              terrariums: [{ id: 'new-enclosure', name: 'New Enclosure' }],
              created: 'new-enclosure',
              default_terrarium: 'new-enclosure'
            })
          };
        }
        if (typeof url === 'string' && url.includes('/api/cameras/new-enclosure/config')) {
          return {
            ok: true,
            headers: new Headers({ 'X-Camera-Revision': 'initial' }),
            json: () => Promise.resolve(cameraConfigData)
          };
        }
        return {
          ok: true,
          json: () => Promise.resolve({})
        };
      });
      vi.stubGlobal('fetch', fetchMock);
      appContext.deps.fetch = fetchMock;

      appContext.actions.fetchConfig = vi.fn();
      appContext.actions.fetchData = vi.fn();
      appContext.actions.loadBaseline = vi.fn();
      appContext.actions.loadSensorAssignment = vi.fn();
      appContext.actions.loadOnboardingChecklist = vi.fn();
      appContext.actions.populateSwitcher = vi.fn();
      appContext.actions.applyTerrariumSettings = vi.fn();
      appContext.actions.setSelectedDateAndSync = vi.fn();
      appContext.deps.showToast = vi.fn();

      const showConfirmSpy = vi.fn().mockResolvedValue(true);
      appContext.deps.showConfirmDialog = showConfirmSpy;

      open(false);
      document.getElementById('ob-name').value = 'New Enclosure';
      document.getElementById('ob-has-resident').checked = false;

      document.getElementById('onboarding-create').click();
      await vi.waitFor(() => {
        expect(appState.activeTerrarium).toBe('new-enclosure');
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          expect.stringContaining('/api/cameras/new-enclosure/config')
        );
      });

      expect(isSettingsFormDirty('liveCamera')).toBe(false);
      expect(anySettingsFormDirty()).toBe(false);

      showConfirmSpy.mockClear();
      const canSwitch = await confirmDiscardSettingsChanges({ reason: 'switch tabs' });
      expect(canSwitch).toBe(true);
      expect(showConfirmSpy).not.toHaveBeenCalled();
    });
  });
});
