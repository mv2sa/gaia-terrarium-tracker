import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApp } from './helpers/load-app.js';
import { appContext } from '../../public/app/runtime-context.js';
import {
  closeOnboarding,
  openOnboarding,
  setupOnboardingWizard
} from '../../public/app/features/onboarding/index.js';

// Mirrors the resident-relevant subset of public/html/16-onboarding-wizard-scripts-close.html
// (Step 2 + Step 3), enough to exercise the real switch/fields-visibility wiring end to end.
function mountOnboardingWizardFixture() {
  document.body.innerHTML += `
    <div class="onboarding-overlay" id="onboarding-overlay" hidden>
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
    mountOnboardingWizardFixture();
    setupOnboardingWizard();
    openOnboarding(false);
    document.getElementById('ob-name').value = 'Plant-only Vivarium';
    const toggle = document.getElementById('ob-has-resident');
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ terrariums: [{ id: 'plant-only-vivarium', name: 'Plant-only Vivarium' }], default_terrarium: 'plant-only-vivarium', created: 'plant-only-vivarium' })
    });
    vi.stubGlobal('fetch', fetchMock);
    appContext.actions.fetchLastSighting = vi.fn();
    appContext.actions.fetchAvailableReports = vi.fn();
    appContext.actions.fetchUnconfirmedSightings = vi.fn();
    appContext.actions.fetchConfig = vi.fn();
    appContext.actions.fetchData = vi.fn();
    appContext.actions.refreshVisionReview = vi.fn();
    appContext.actions.loadSensorAssignment = vi.fn();
    appContext.actions.populateSwitcher = vi.fn();
    appContext.actions.applyTerrariumSettings = vi.fn();
    appContext.actions.setSelectedDateAndSync = vi.fn();
    appContext.actions.getActiveTabId = vi.fn(() => 'tab-report');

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
});
