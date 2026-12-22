import { describe, expect, it, vi } from 'vitest';
import { lastLoadedFetchMock, loadApp, loadAppModules } from './helpers/load-app.js';
import { buildOnboardingPayload, isOnboardingDirty } from '../../public/app/features/onboarding/index.js';
let activateSettingsSubPage;
let addLightsRow;
let anySettingsFormDirty;
let confirmDiscardSettingsChanges;
let convertTargetTemperatureInputsUnit;
let dirtySettingsLabels;
let isSettingsFormDirty;
let markSettingsFormClean;
let populateBrandingForm;
let reapplyBaselinePanelControlState;
let renderSensorAssignment;
let resetSettingsDirtyTrackers;
let saveTerrariumBranding;
let setConfigFormSaveReady;
let setControlCapability;
let setupSettingsCollapsibles;
let setupSettingsSubPages;
let shouldConfirmSensorRescan;
let shouldRefreshBaselineTargetsAfterConfigSave;
let snapshotFormFields;
let switchSettingsSubPage;
let updateCareSheetLabels;
let validateBaselineScheduleRows;

async function boot(search = '') {
  const app = await loadApp(search);
  ({ activateSettingsSubPage, addLightsRow, anySettingsFormDirty, confirmDiscardSettingsChanges, convertTargetTemperatureInputsUnit, dirtySettingsLabels, isSettingsFormDirty, markSettingsFormClean, populateBrandingForm, reapplyBaselinePanelControlState, renderSensorAssignment, resetSettingsDirtyTrackers, saveTerrariumBranding, setConfigFormSaveReady, setControlCapability, setupSettingsCollapsibles, setupSettingsSubPages, shouldConfirmSensorRescan, shouldRefreshBaselineTargetsAfterConfigSave, snapshotFormFields, switchSettingsSubPage, updateCareSheetLabels, validateBaselineScheduleRows } = await loadAppModules());
  ({ addLightsRow, validateBaselineScheduleRows } = await import('../../public/app/features/settings/baseline.js'));
  return app;
}
describe('Settings forms snapshot-based dirty tracking - pages and flows', () => {
  it('groups Settings cards into Hydra sub-pages while preserving the single baseline form', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div class="settings-subpage-heading">Settings sections</div>
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <div class="settings-section glass-card" id="setup-validation-section"><h3>Setup Validation</h3></div>
          <div class="settings-section glass-card" id="dashboard-config-section"><h3>Dashboard Configuration</h3></div>
          <div class="settings-section glass-card" id="sensor-assignment-section"><h3>Sensor Assignment</h3></div>
          <div class="settings-section glass-card" id="system-engine-section"><h3>System Engine Settings</h3></div>
          <div class="settings-section glass-card" id="sighting-profile-section"><h3>Sighting Detection</h3></div>
          <div class="settings-section glass-card" id="timelapse-settings-section"><h3>Timelapse Configuration</h3></div>
          <form id="baseline-form">
            <div class="settings-header"><h2>Enclosure Baseline Settings</h2></div>
            <div class="settings-section glass-card" id="settings-camera-setup-section"><h3>Camera Setup</h3></div>
            <div class="settings-section glass-card" id="settings-residents-section"><h3>Residents</h3></div>
            <div class="settings-section glass-card" id="settings-substrate-section"><h3>Substrate & Soil</h3></div>
            <div class="settings-section glass-card" id="settings-environment-targets"><h3>Environment Targets</h3></div>
            <div class="settings-actions"><button type="submit" id="btn-save-baseline" class="btn primary">Save Enclosure Settings</button></div>
          </form>
          <div class="settings-section glass-card" id="data-protection-section"><h3>Backup & Restore</h3></div>
          <div class="settings-section glass-card" id="support-diagnostics-section"><h3>Support & Diagnostics</h3></div>
          <div class="settings-section glass-card" id="manage-terrariums-section"><h3>Add / Remove Terrarium</h3></div>
        </div>
      </div>
    `;

    setupSettingsSubPages();
    setupSettingsCollapsibles();
    activateSettingsSubPage('setup-hardware');

    expect(document.getElementById('settings-subpage-setup-hardware').hidden).toBe(false);
    expect(document.querySelector('.settings-subpage-heading').textContent).toBe('Settings sections');
    expect(document.getElementById('settings-subpage-timelapse-capture').hidden).toBe(true);
    expect(document.getElementById('baseline-form').hidden).toBe(true);
    expect(document.getElementById('settings-subpage-chip-setup-hardware').getAttribute('aria-controls')).toBe('settings-subpage-setup-hardware');
    expect(document.getElementById('settings-subpage-chip-timelapse-capture').getAttribute('aria-controls')).toBe('settings-subpage-timelapse-capture');
    expect(document.getElementById('settings-subpage-chip-bioactive-inventory').getAttribute('aria-controls')).toBe('settings-subpage-bioactive-inventory-baseline');
    expect(document.getElementById('settings-subpage-setup-hardware').contains(document.getElementById('manage-terrariums-section'))).toBe(true);
    expect(document.getElementById('settings-subpage-setup-hardware').contains(document.getElementById('dashboard-config-section'))).toBe(true);
    // The shared save button's label follows the active baseline sub-page even while hidden, so
    // it is already correct the moment a keeper switches into a baseline sub-page.
    expect(document.getElementById('btn-save-baseline').textContent).toBe('Loading Residents & Care Settings...');

    await switchSettingsSubPage('timelapse-capture', { skipDirtyConfirm: true });
    expect(document.getElementById('settings-subpage-timelapse-capture').hidden).toBe(false);
    expect(document.getElementById('settings-subpage-timelapse-capture').contains(document.getElementById('timelapse-settings-section'))).toBe(true);
    expect(document.getElementById('settings-subpage-environmental-setup-baseline').contains(document.getElementById('settings-camera-setup-section'))).toBe(true);

    await switchSettingsSubPage('environmental-setup', { skipDirtyConfirm: true });
    expect(document.getElementById('baseline-form').hidden).toBe(false);
    expect(document.getElementById('settings-subpage-environmental-setup-baseline').hidden).toBe(false);
    expect(document.getElementById('settings-subpage-environmental-setup-baseline').contains(document.getElementById('settings-environment-targets'))).toBe(true);
    expect(document.getElementById('settings-subpage-bioactive-inventory-baseline').contains(document.getElementById('settings-substrate-section'))).toBe(true);
    expect(document.getElementById('baseline-save-actions')).not.toBeNull();
    // The button label follows the keeper to Environmental Setup, matching that menu item
    // instead of staying on the previous sub-page's name.
    expect(document.getElementById('btn-save-baseline').textContent).toBe('Loading Environmental Setup Settings...');

    await switchSettingsSubPage('bioactive-inventory', { skipDirtyConfirm: true });
    expect(document.getElementById('btn-save-baseline').textContent).toBe('Loading Bioactive Inventory Settings...');
  });

  it('opens a guided Settings section from a section query parameter', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&section=settings-substrate-section');
    document.body.innerHTML += `
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <form id="baseline-form">
            <div class="settings-section glass-card" id="settings-substrate-section"><h3>Substrate & Soil</h3><input id="soil-deep"></div>
            <div class="settings-actions"></div>
          </form>
        </div>
      </div>
    `;
    setupSettingsSubPages();
    setupSettingsCollapsibles();

    activateSettingsSubPage('setup-hardware', { sectionId: 'settings-substrate-section' });

    expect(document.getElementById('settings-subpage-bioactive-inventory-baseline').hidden).toBe(false);
    expect(document.getElementById('settings-substrate-section').classList.contains('collapsed')).toBe(false);
    expect(document.getElementById('settings-substrate-section').querySelector('.settings-section-toggle').getAttribute('aria-expanded')).toBe('true');
  });

  it('disables inactive baseline panel controls so hidden required fields do not block visible saves', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=environmental-setup');
    document.body.innerHTML += `
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <form id="baseline-form">
            <div class="settings-section glass-card" id="settings-camera-setup-section"><h3>Camera Setup</h3><input id="enc-camera"></div>
            <div class="settings-section glass-card" id="settings-lighting-section"><h3>Lighting</h3><input id="hidden-required-light" required></div>
            <div class="settings-actions"></div>
          </form>
        </div>
      </div>
    `;
    setupSettingsSubPages();
    setupSettingsCollapsibles();

    activateSettingsSubPage('environmental-setup');

    expect(document.getElementById('enc-camera').disabled).toBe(false);
    expect(document.getElementById('hidden-required-light').disabled).toBe(false);
  });

  it('re-disables inactive baseline controls added after baseline population', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=timelapse-capture');
    document.body.innerHTML += `
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <div class="settings-section glass-card" id="sighting-profile-section"><h3>Sighting Detection</h3></div>
          <div class="settings-section glass-card" id="timelapse-settings-section"><h3>Timelapse Configuration</h3></div>
          <form id="baseline-form">
            <div class="settings-section glass-card" id="settings-camera-setup-section"><h3>Camera Setup</h3><input id="enc-camera"></div>
            <div class="settings-section glass-card" id="settings-lighting-section"><h3>Lighting</h3><table id="table-main-lights"><tbody></tbody></table></div>
            <div class="settings-actions"></div>
          </form>
        </div>
      </div>
    `;
    setupSettingsSubPages();
    setupSettingsCollapsibles();
    activateSettingsSubPage('timelapse-capture');
    expect(document.getElementById('enc-camera').disabled).toBe(true);

    addLightsRow('table-main-lights', {});
    expect(document.querySelector('#table-main-lights .input-start').disabled).toBe(false);
    reapplyBaselinePanelControlState();

    expect(document.querySelector('#table-main-lights .input-start').disabled).toBe(true);
  });

  it('does not re-enable controls disabled for in-flight generation when a baseline panel becomes active', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=timelapse-capture');
    document.body.innerHTML += `
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <div class="settings-section glass-card" id="sighting-profile-section"><h3>Sighting Detection</h3></div>
          <div class="settings-section glass-card" id="timelapse-settings-section"><h3>Timelapse Configuration</h3></div>
          <form id="baseline-form">
            <div class="settings-section glass-card" id="settings-camera-setup-section"><h3>Camera Setup</h3><input id="enc-camera"></div>
            <div class="settings-section glass-card" id="settings-care-profiles-section"><h3>Care Profiles</h3><textarea id="care-sheet" disabled></textarea></div>
            <div class="settings-actions"></div>
          </form>
        </div>
      </div>
    `;
    setupSettingsSubPages();
    setupSettingsCollapsibles();
    activateSettingsSubPage('timelapse-capture');
    expect(document.getElementById('care-sheet').disabled).toBe(true);

    activateSettingsSubPage('residents-care');

    expect(document.getElementById('care-sheet').disabled).toBe(true);
  });

  it('opens hidden schedule sections instead of silently dropping incomplete rows', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=timelapse-capture');
    document.body.innerHTML += `
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <div class="settings-section glass-card" id="sighting-profile-section"><h3>Sighting Detection</h3></div>
          <div class="settings-section glass-card" id="timelapse-settings-section"><h3>Timelapse Configuration</h3></div>
          <form id="baseline-form">
            <div class="settings-section glass-card" id="settings-camera-setup-section"><h3>Camera Setup</h3><input id="enc-camera"></div>
            <div class="settings-section glass-card" id="settings-water-cycles-section"><h3>Fogger & Misting Schedules</h3><table id="table-fogger"><tbody><tr><td><input class="input-start" value="08:00"></td><td><input class="input-desc" value=""></td></tr></tbody></table></div>
            <div class="settings-actions"></div>
          </form>
        </div>
      </div>
    `;
    setupSettingsSubPages();
    setupSettingsCollapsibles();
    activateSettingsSubPage('timelapse-capture');

    const result = validateBaselineScheduleRows({ focus: true });

    expect(result.ok).toBe(false);
    expect(result.message).toContain('Cycle description');
    expect(document.getElementById('settings-subpage-environmental-setup-baseline').hidden).toBe(false);
    expect(document.getElementById('settings-water-cycles-section').classList.contains('collapsed')).toBe(false);
    expect(document.activeElement).toBe(document.querySelector('#table-fogger .input-desc'));
  });

  it('updates Care Profiles heading text without removing the collapsible toggle', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <div class="settings-section glass-card" id="settings-care-profiles-section">
        <h3 id="care-sheet-title">📋 Care Profiles</h3>
        <p id="care-sheet-description"></p>
        <button type="button" id="btn-generate-care-sheet"></button>
      </div>
    `;
    setupSettingsCollapsibles();
    const section = document.getElementById('settings-care-profiles-section');
    expect(section.classList.contains('collapsed')).toBe(true);

    updateCareSheetLabels('Abronias');

    const toggle = section.querySelector('.settings-section-toggle');
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.querySelector('.settings-section-title').textContent.trim()).toBe('Care Profiles');
    expect(toggle.querySelector('.settings-section-title .ph-book-open-text')).not.toBeNull();
  });

  it('keeps a dashboard draft across Settings panels and updates the URL without a discard dialog', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <div id="tab-settings" class="tab-pane active">
        <div class="settings-container">
          <div class="settings-subpage-shell">
            <div id="settings-subpage-nav" class="settings-subpage-nav"></div>
            <p id="settings-dirty-status" hidden></p>
          </div>
          <div class="settings-section glass-card" id="setup-validation-section"><h3>Setup Validation</h3></div>
          <form id="terrarium-branding-form"><input id="terrarium-display-name" value="Gaia"></form>
          <div class="settings-section glass-card" id="dashboard-config-section"><h3>Dashboard Configuration</h3></div>
          <div class="settings-section glass-card" id="sensor-assignment-section"><h3>Sensor Assignment</h3></div>
          <div class="settings-section glass-card" id="data-protection-section"><h3>Backup & Restore</h3></div>
          <div class="settings-section glass-card" id="support-diagnostics-section"><h3>Support & Diagnostics</h3></div>
          <div class="settings-section glass-card" id="manage-terrariums-section"><h3>Add / Remove Terrarium</h3></div>
          <form id="baseline-form"><div class="settings-actions"></div></form>
        </div>
      </div>
    `;
    setupSettingsSubPages();
    setupSettingsCollapsibles();
    activateSettingsSubPage('setup-hardware');
    markSettingsFormClean('dashboardConfig');
    document.getElementById('terrarium-display-name').value = 'Gaia Updated';
    const originalConfirm = global.showConfirmDialog;
    global.showConfirmDialog = vi.fn().mockResolvedValueOnce(false);

    try {
      await expect(switchSettingsSubPage('data-support', { syncUrl: true })).resolves.toBe(true);
      expect(document.getElementById('settings-subpage-setup-hardware').hidden).toBe(true);
      expect(document.getElementById('settings-subpage-data-support').hidden).toBe(false);
      expect(window.location.search).toContain('settings=data-support');
      await expect(switchSettingsSubPage('setup-hardware', { syncUrl: true })).resolves.toBe(true);
      expect(global.showConfirmDialog).not.toHaveBeenCalled();
    } finally {
      global.showConfirmDialog = originalConfirm;
    }

    expect(document.getElementById('settings-subpage-setup-hardware').hidden).toBe(false);
    expect(document.getElementById('settings-subpage-data-support').hidden).toBe(true);
    expect(window.location.search).toContain('settings=setup-hardware');
    expect(document.getElementById('terrarium-display-name').value).toBe('Gaia Updated');
    expect(isSettingsFormDirty('dashboardConfig')).toBe(true);
  });

  it('does not refresh dirty sensor assignments after saving unrelated dashboard settings', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name" value="Gaia">
        <input id="terrarium-icon" value="🦎">
        <input id="terrarium-camera-prefix" value="Cloud Forest 4k">
        <select id="terrarium-theme"><option value="tropical" selected>Tropical</option></select>
        <input type="checkbox" id="edit-terrarium-camera" checked>
        <input type="checkbox" id="edit-terrarium-sensors" checked>
        <button type="submit">Save Dashboard Configuration</button>
      </form>
      <div id="sensor-assignment-body"><input id="sensor-label" value="Top"></div>
      <div id="sensor-assignment-actions"></div>
    `;
    const prefix = document.getElementById('terrarium-camera-prefix');
    prefix.value = '';
    markSettingsFormClean('dashboardConfig');
    prefix.value = 'Cloud Forest 4k';
    markSettingsFormClean('sensorAssignment');
    document.getElementById('sensor-label').value = 'Upper Top';
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        terrariums: [{ id: 'gaia', name: 'Gaia', has_sensors: true, has_camera: true, theme: 'tropical' }],
        default_terrarium: 'gaia'
      })
    });

    await saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ cameraPrefix: 'Cloud Forest 4k' });
    expect(document.getElementById('sensor-label').value).toBe('Upper Top');
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  });

  it('a delayed dashboard save cannot restore a removed enclosure or overwrite new branding edits', async () => {
    await boot('?tab=tab-settings&terrarium=east');
    const { appState } = await import('../../public/app/app-state.js');
    const east = { id: 'east', name: 'East' }, west = { id: 'west', name: 'West' };
    Object.assign(appState, { activeTerrarium: 'east', defaultTerrarium: 'east', terrariumsRegistry: [east, west] });
    document.body.innerHTML += `<form id="terrarium-branding-form">
      <input id="terrarium-display-name" value="East garden"><input id="terrarium-icon" value="">
      <input id="terrarium-camera-prefix" value=""><select id="terrarium-theme"><option>tropical</option></select>
      <input type="checkbox" id="edit-terrarium-camera"><input type="checkbox" id="edit-terrarium-sensors" checked>
      <button type="submit">Save Dashboard Configuration</button></form>`;
    document.getElementById('terrarium-display-name').value = 'East';
    markSettingsFormClean('dashboardConfig');
    document.getElementById('terrarium-display-name').value = 'East garden';
    const pending = Promise.withResolvers();
    const fetch = lastLoadedFetchMock.mockClear().mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ terrariums: [west], default_terrarium: null }) });
    const original = appState.experimentalFeatures;
    appState.experimentalFeatures = { recordCheckRequired: true, recordProbe: {} };
    await saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });
    expect(fetch).not.toHaveBeenCalled();
    expect(document.getElementById('terrarium-display-name').disabled).toBe(false);
    appState.experimentalFeatures = original;
    const save = saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });
    expect(fetch.mock.calls[0][1].method).toBe('PATCH');
    Object.assign(appState, { activeTerrarium: 'west', defaultTerrarium: 'west', terrariumsRegistry: [west] });
    document.getElementById('terrarium-display-name').value = 'West unsaved';
    pending.resolve({ ok: true, json: async () => ({ terrariums: [east, west], default_terrarium: 'east' }) });
    await save;
    expect(fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['PATCH', 'GET']);
    expect(appState.terrariumsRegistry).toEqual([west]);
    expect(appState.activeTerrarium).toBe('west');
    expect(document.getElementById('terrarium-display-name').value).toBe('West unsaved');
  });

  it('disables dashboard configuration controls while saving', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name" value="Gaia">
        <input id="terrarium-icon" value="🦎">
        <input id="terrarium-camera-prefix" value="Cloud Forest 4k">
        <select id="terrarium-theme"><option value="tropical" selected>Tropical</option></select>
        <input type="checkbox" id="edit-terrarium-camera" checked>
        <input type="checkbox" id="edit-terrarium-sensors" checked>
        <button type="submit">Save Dashboard Configuration</button>
      </form>
      <div id="sensor-assignment-body"></div>
      <div id="sensor-assignment-actions"></div>
    `;
    markSettingsFormClean('dashboardConfig');
    document.getElementById('terrarium-display-name').value = 'Edited enclosure';
    let resolvePatch;
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolvePatch = resolve; }));

    const savePromise = saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });
    await Promise.resolve();

    expect(document.getElementById('terrarium-display-name').disabled).toBe(true);
    expect(document.getElementById('terrarium-camera-prefix').disabled).toBe(true);

    resolvePatch({
      ok: true,
      json: () => Promise.resolve({
        terrariums: [{ id: 'gaia', name: 'Gaia', has_sensors: true, has_camera: true, theme: 'tropical', camera_prefix: 'Cloud Forest 4k' }],
        default_terrarium: 'gaia'
      })
    });
    await savePromise;

    expect(document.getElementById('terrarium-display-name').disabled).toBe(false);
    expect(document.getElementById('terrarium-camera-prefix').disabled).toBe(false);
  });

  it('does not silently refresh sensor assignments that become dirty while dashboard settings save', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name" value="Gaia">
        <input id="terrarium-icon" value="🦎">
        <input id="terrarium-camera-prefix" value="Cloud Forest 4k">
        <select id="terrarium-theme"><option value="tropical" selected>Tropical</option></select>
        <input type="checkbox" id="edit-terrarium-camera" checked>
        <input type="checkbox" id="edit-terrarium-sensors" checked>
        <button type="submit">Save Dashboard Configuration</button>
      </form>
      <div id="sensor-assignment-body"><input id="sensor-label" value="Top"></div>
      <div id="sensor-assignment-actions"></div>
    `;
    markSettingsFormClean('dashboardConfig');
    document.getElementById('terrarium-display-name').value = 'Edited enclosure';
    markSettingsFormClean('sensorAssignment');
    let resolvePatch;
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolvePatch = resolve; }));
    const originalConfirm = global.showConfirmDialog;
    global.showConfirmDialog = vi.fn().mockResolvedValueOnce(false);

    const savePromise = saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });
    document.getElementById('sensor-label').value = 'Edited during save';
    resolvePatch({
      ok: true,
      json: () => Promise.resolve({
        terrariums: [{ id: 'gaia', name: 'Gaia', has_sensors: true, has_camera: true, theme: 'tropical' }],
        default_terrarium: 'gaia'
      })
    });

    try {
      await savePromise;
    } finally {
      global.showConfirmDialog = originalConfirm;
    }

    expect(document.getElementById('sensor-label').value).toBe('Edited during save');
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);
  });

  it('does not ask twice after confirming sensor disable with dirty assignments', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name" value="Gaia">
        <input id="terrarium-icon" value="🦎">
        <input id="terrarium-camera-prefix" value="Cloud Forest 4k">
        <select id="terrarium-theme"><option value="tropical" selected>Tropical</option></select>
        <input type="checkbox" id="edit-terrarium-camera" checked>
        <input type="checkbox" id="edit-terrarium-sensors">
        <button type="submit">Save Dashboard Configuration</button>
      </form>
      <div class="settings-section glass-card" id="sensor-assignment-section"><h3>Sensor Assignment</h3><div id="sensor-assignment-body"><input id="sensor-label" value="Top"></div><div id="sensor-assignment-actions"></div></div>
    `;
    document.getElementById('edit-terrarium-sensors').checked = true;
    markSettingsFormClean('dashboardConfig');
    document.getElementById('edit-terrarium-sensors').checked = false;
    markSettingsFormClean('sensorAssignment');
    document.getElementById('sensor-label').value = 'Upper Top';
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({
        terrariums: [{ id: 'gaia', name: 'Gaia', has_sensors: false, has_camera: true, theme: 'tropical' }],
        default_terrarium: 'gaia'
      })
    }).mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ probes: [] })
    });
    const originalConfirm = global.showConfirmDialog;
    const confirmMock = vi.fn().mockResolvedValueOnce(true);
    global.showConfirmDialog = confirmMock;

    try {
      await saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });
    } finally {
      global.showConfirmDialog = originalConfirm;
    }

    expect(confirmMock).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(document.getElementById('sensor-assignment-body').textContent).toBe(''));
    expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
  });

  it('disables dirty sensor assignment controls during a confirmed sensor-disable save', async () => {
    const app = await boot('?date=2026-01-01&tab=tab-settings&terrarium=gaia&settings=setup-hardware');
    document.body.innerHTML += `
      <button class="tab-btn active" data-tab="tab-settings"></button>
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name" value="Gaia">
        <input id="terrarium-icon" value="🦎">
        <input id="terrarium-camera-prefix" value="Cloud Forest 4k">
        <select id="terrarium-theme"><option value="tropical" selected>Tropical</option></select>
        <input type="checkbox" id="edit-terrarium-camera" checked>
        <input type="checkbox" id="edit-terrarium-sensors">
        <button type="submit">Save Dashboard Configuration</button>
      </form>
      <div class="settings-section glass-card" id="sensor-assignment-section"><h3>Sensor Assignment</h3><div id="sensor-assignment-body"><input id="sensor-label" value="Top"></div><div id="sensor-assignment-actions"><button id="btn-save-sensor-map">Save</button></div></div>
    `;
    document.getElementById('edit-terrarium-sensors').checked = true;
    markSettingsFormClean('dashboardConfig');
    document.getElementById('edit-terrarium-sensors').checked = false;
    markSettingsFormClean('sensorAssignment');
    document.getElementById('sensor-label').value = 'Upper Top';
    let resolvePatch;
    const fetchMock = lastLoadedFetchMock;
    fetchMock.mockClear();
    fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolvePatch = resolve; }));
    const originalConfirm = global.showConfirmDialog;
    global.showConfirmDialog = vi.fn().mockResolvedValueOnce(true);

    const savePromise = saveTerrariumBranding({ preventDefault: vi.fn(), target: document.getElementById('terrarium-branding-form') });
    await Promise.resolve();

    expect(document.getElementById('sensor-label').disabled).toBe(true);
    expect(document.getElementById('btn-save-sensor-map').disabled).toBe(true);

    resolvePatch({
      ok: true,
      json: () => Promise.resolve({
        terrariums: [{ id: 'gaia', name: 'Gaia', has_sensors: false, has_camera: true, theme: 'tropical' }],
        default_terrarium: 'gaia'
      })
    });

    try {
      await savePromise;
    } finally {
      global.showConfirmDialog = originalConfirm;
    }
  });

  it('can reset only the dirty sensor assignment tracker without clearing other dirty settings forms', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="baseline-form"><input id="res-name" value="Ronia"></form>
      <div id="sensor-assignment-body">
        <div class="sensor-probe-row"><input class="sensor-probe-label" value="Top"></div>
      </div>
    `;
    markSettingsFormClean('enclosureBaseline');
    markSettingsFormClean('sensorAssignment');

    document.getElementById('res-name').value = 'Ronia Jr.';
    document.querySelector('.sensor-probe-label').value = 'Upper Top';
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

    resetSettingsDirtyTrackers(['sensorAssignment']);
    expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });
});
