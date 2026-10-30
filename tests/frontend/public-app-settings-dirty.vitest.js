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
  return app;
}
describe('Settings forms snapshot-based dirty tracking', () => {
  it('snapshotFormFields() captures ordered field values/checked state and is unaffected by disabled state', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <div id="snapshot-fixture">
        <input id="f-text" value="hello">
        <input id="f-check" type="checkbox" checked>
        <select id="f-select"><option value="a">A</option><option value="b" selected>B</option></select>
      </div>
    `;
    const container = document.getElementById('snapshot-fixture');
    const snap1 = snapshotFormFields(container);
    expect(snap1).toEqual([
      { tag: 'input', type: 'text', key: 'f-text', value: 'hello' },
      { tag: 'input', type: 'checkbox', key: 'f-check', checked: true },
      { tag: 'select', type: 'select-one', key: 'f-select', value: 'b' }
    ]);

    // Disabling fields (e.g. while a save is pending) must not change the snapshot.
    container.querySelectorAll('input, select').forEach(el => { el.disabled = true; });
    expect(snapshotFormFields(container)).toEqual(snap1);

    expect(snapshotFormFields(null)).toEqual([]);
  });


  describe('Onboarding resident metadata', () => {
    it('buildOnboardingPayload() includes gender and confirmation fields from the Resident card', async () => {
      const app = await boot();
      document.body.innerHTML += `
        <input id="ob-name" value="Gecko Grove">
        <select id="ob-theme"><option value="tropical" selected>Tropical</option></select>
        <input id="ob-camera" type="checkbox" checked>
        <input id="ob-sensors" type="checkbox">
        <input id="ob-species" value="Correlophus ciliatus">
        <input id="ob-resident" value="Picasso">
        <select id="ob-gender"><option value="unknown_unsexed">Unknown</option><option value="female" selected>Female</option></select>
        <input id="ob-gender-confirmed" type="checkbox" checked>
        <input id="ob-origin" value="Captive bred">
        <input id="ob-dob" value="2025-01-15">
        <input id="ob-dob-confirmed" type="checkbox" checked>
        <textarea id="ob-diet">Pangea</textarea>
        <textarea id="ob-care-sheet">Care sheet</textarea>
      `;

      expect(buildOnboardingPayload()).toMatchObject({
        name: 'Gecko Grove',
        theme: 'tropical',
        hasCamera: true,
        hasSensors: false,
        species: 'Correlophus ciliatus',
        resident: 'Picasso',
        gender: 'female',
        gender_confirmed: true,
        origin: 'Captive bred',
        dob: '2025-01-15',
        dob_confirmed: true,
        diet: 'Pangea',
        careSheet: 'Care sheet'
      });
    });

    it('does not treat the default Unknown/Unsexed gender as a dirty onboarding edit', async () => {
      const app = await boot();
      document.body.innerHTML += `
        <input id="ob-name" value="">
        <input id="ob-species" value="">
        <input id="ob-resident" value="">
        <select id="ob-gender"><option value="unknown_unsexed" selected>Unknown</option><option value="female">Female</option></select>
        <input id="ob-gender-confirmed" type="checkbox">
        <input id="ob-origin" value="">
        <input id="ob-dob" value="">
        <input id="ob-dob-confirmed" type="checkbox">
        <textarea id="ob-diet"></textarea>
        <textarea id="ob-care-sheet"></textarea>
      `;

      expect(isOnboardingDirty()).toBe(false);
      document.getElementById('ob-gender').value = 'female';
      expect(isOnboardingDirty()).toBe(true);
    });

    it('sends an explicit occupancy: "residentless" marker and omits every resident field when the has-resident switch is unchecked (EV-01A2)', async () => {
      const app = await boot();
      document.body.innerHTML += `
        <input id="ob-name" value="Plant-only Vivarium">
        <select id="ob-theme"><option value="tropical" selected>Tropical</option></select>
        <input id="ob-camera" type="checkbox" checked>
        <input id="ob-sensors" type="checkbox">
        <input id="ob-has-resident" type="checkbox">
        <input id="ob-species" value="">
        <input id="ob-resident" value="">
        <select id="ob-gender"><option value="unknown_unsexed" selected>Unknown</option></select>
        <input id="ob-gender-confirmed" type="checkbox">
        <input id="ob-origin" value="">
        <input id="ob-dob" value="">
        <input id="ob-dob-confirmed" type="checkbox">
        <textarea id="ob-diet"></textarea>
        <textarea id="ob-care-sheet"></textarea>
      `;

      const payload = buildOnboardingPayload();

      expect(payload).toEqual({
        name: 'Plant-only Vivarium',
        theme: 'tropical',
        hasCamera: true,
        hasSensors: false,
        occupancy: 'residentless'
      });
      expect(payload).not.toHaveProperty('species');
      expect(payload).not.toHaveProperty('resident');
      expect(payload).not.toHaveProperty('careSheet');
    });

    it('still sends the full occupied payload shape (unchanged) when the has-resident switch is present and checked', async () => {
      const app = await boot();
      document.body.innerHTML += `
        <input id="ob-name" value="Gecko Grove">
        <select id="ob-theme"><option value="tropical" selected>Tropical</option></select>
        <input id="ob-camera" type="checkbox" checked>
        <input id="ob-sensors" type="checkbox">
        <input id="ob-has-resident" type="checkbox" checked>
        <input id="ob-species" value="Correlophus ciliatus">
        <input id="ob-resident" value="Picasso">
        <select id="ob-gender"><option value="unknown_unsexed">Unknown</option><option value="female" selected>Female</option></select>
        <input id="ob-gender-confirmed" type="checkbox" checked>
        <input id="ob-origin" value="Captive bred">
        <input id="ob-dob" value="2025-01-15">
        <input id="ob-dob-confirmed" type="checkbox" checked>
        <textarea id="ob-diet">Pangea</textarea>
        <textarea id="ob-care-sheet">Care sheet</textarea>
      `;

      const payload = buildOnboardingPayload();

      expect(payload).toMatchObject({
        name: 'Gecko Grove',
        species: 'Correlophus ciliatus',
        resident: 'Picasso',
        careSheet: 'Care sheet'
      });
      expect(payload).not.toHaveProperty('occupancy');
    });
  });


  it('Dashboard Configuration: populateBrandingForm() marks the form clean, edits become dirty, and reloading clears it again', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name">
        <input id="terrarium-icon">
        <select id="terrarium-theme">
          <option value="tropical">Tropical</option>
          <option value="savannah">Savannah</option>
        </select>
        <input id="terrarium-camera-prefix">
        <input id="edit-terrarium-camera" type="checkbox">
        <input id="edit-terrarium-sensors" type="checkbox">
      </form>
    `;

    // Programmatic population (as on load/terrarium switch) must not mark dirty.
    populateBrandingForm({ id: 'gaia', name: 'Gaia', icon: '🦎', theme: 'tropical', camera_prefix: 'Cloud Forest 4k', has_camera: true, has_sensors: true });
    expect(isSettingsFormDirty('dashboardConfig')).toBe(false);
    expect(document.getElementById('terrarium-camera-prefix').value).toBe('Cloud Forest 4k');

    // A user edit makes it dirty.
    document.getElementById('terrarium-camera-prefix').value = 'Cloud Forest 4k Front';
    expect(isSettingsFormDirty('dashboardConfig')).toBe(true);
    expect(anySettingsFormDirty()).toBe(true);

    // Re-populating with the just-saved values (as happens after a successful save) clears it.
    populateBrandingForm({ id: 'gaia', name: 'Gaia', icon: '🦎', theme: 'tropical', camera_prefix: 'Cloud Forest 4k Front', has_camera: true, has_sensors: true }, { force: true });
    expect(isSettingsFormDirty('dashboardConfig')).toBe(false);
    expect(anySettingsFormDirty()).toBe(false);
  });

  it('System Engine Settings: config-form fields are clean after markSettingsFormClean() and dirty after an edit', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <select id="analysis-mode"><option value="llm">LLM</option><option value="cv">CV</option></select>
      <input id="batch-hour" type="number" value="20">
    `;
    document.getElementById('config-form').append(
      document.getElementById('analysis-mode'),
      document.getElementById('batch-hour')
    );

    markSettingsFormClean('systemEngine');
    expect(isSettingsFormDirty('systemEngine')).toBe(false);

    document.getElementById('batch-hour').value = '21';
    expect(isSettingsFormDirty('systemEngine')).toBe(true);

    markSettingsFormClean('systemEngine');
    expect(isSettingsFormDirty('systemEngine')).toBe(false);
  });

  it('keeps inactive system timing controls disabled when system settings finish loading', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="config-form">
        <input id="batch-hour" class="inactive-system-setting" type="number" min="0" max="23" value="99" disabled>
        <input id="report-hour" class="inactive-system-setting" type="number" min="0" max="23" value="99" disabled>
        <input id="upload-instructions">
        <button type="submit">Save System Settings</button>
      </form>
    `;

    setConfigFormSaveReady(true);

    expect(document.getElementById('batch-hour').disabled).toBe(true);
    expect(document.getElementById('report-hour').disabled).toBe(true);
    expect(document.getElementById('upload-instructions').disabled).toBe(false);
    expect(document.getElementById('config-form').checkValidity()).toBe(true);
  });

  it('Enclosure Baseline Settings: baseline-form fields (including repeater rows) are clean after loading, dirty on edit', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="baseline-form">
        <input id="res-name" value="Ronia">
        <table id="table-main-lights"><tbody></tbody></table>
      </form>
    `;
    const tbody = document.querySelector('#table-main-lights tbody');

    markSettingsFormClean('enclosureBaseline');
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);

    // Editing an existing field is a change.
    document.getElementById('res-name').value = 'Ronia Jr.';
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

    markSettingsFormClean('enclosureBaseline');
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);

    // Adding a repeater row (e.g. a new schedule entry) is also a change, even
    // before any of its fields are filled in.
    tbody.innerHTML = '<tr><td><input class="input-start" type="time"></td></tr>';
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it('does not overwrite dirty dashboard camera prefix during unrelated settings refreshes', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="terrarium-branding-form">
        <input id="terrarium-display-name">
        <input id="terrarium-icon">
        <input id="terrarium-camera-prefix">
        <select id="terrarium-theme"><option value="tropical">Tropical</option></select>
        <input id="edit-terrarium-camera" type="checkbox">
        <input id="edit-terrarium-sensors" type="checkbox">
      </form>
    `;
    populateBrandingForm({ id: 'gaia', name: 'Gaia', icon: '🦎', theme: 'tropical', camera_prefix: 'Saved Prefix', has_camera: true, has_sensors: true }, { force: true });
    document.getElementById('terrarium-camera-prefix').value = 'Unsaved Prefix';
    expect(isSettingsFormDirty('dashboardConfig')).toBe(true);

    populateBrandingForm({ id: 'gaia', name: 'Gaia', icon: '🦎', theme: 'tropical', camera_prefix: 'Saved Prefix', has_camera: true, has_sensors: true });

    expect(document.getElementById('terrarium-camera-prefix').value).toBe('Unsaved Prefix');
    expect(isSettingsFormDirty('dashboardConfig')).toBe(true);
  });

  it('Sensor Assignment: renderSensorAssignment() marks rows clean, edits are dirty, and reloading clears it again', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <div id="sensor-assignment-section">
        <div id="sensor-assignment-body"></div>
        <div id="sensor-assignment-actions"></div>
      </div>
    `;

    const scan = { channels: [{ channel: 1, detected: true, terrarium: 'gaia', label: 'Warm Side' }] };
    await renderSensorAssignment(scan);
    expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

    const labelInput = document.querySelector('#sensor-assignment-body .sensor-probe-label');
    labelInput.value = 'Cool Side';
    expect(isSettingsFormDirty('sensorAssignment')).toBe(true);

    // Reloading from the server (as saveSensorMap does after a successful save)
    // re-renders and clears the dirty state again.
    await renderSensorAssignment(scan);
    expect(isSettingsFormDirty('sensorAssignment')).toBe(false);

    // No probes detected at all: the empty state is also a clean baseline.
    await renderSensorAssignment({ channels: [] });
    expect(isSettingsFormDirty('sensorAssignment')).toBe(false);
  });

  it('confirmDiscardSettingsChanges() asks before discarding dirty Settings and resets dirty state only on confirm', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="baseline-form">
        <input id="res-name" value="Ronia">
      </form>
    `;
    markSettingsFormClean('enclosureBaseline');
    document.getElementById('res-name').value = 'Ronia Jr.';
    expect(dirtySettingsLabels()).toEqual(['Enclosure Baseline Settings']);

    global.showConfirmDialog = vi.fn().mockResolvedValueOnce(false);
    await expect(confirmDiscardSettingsChanges({ reason: 'switch tabs' })).resolves.toBe(false);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
    expect(global.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Discard unsaved Settings changes?',
      confirmLabel: 'Discard changes',
      variant: 'danger'
    }));

    global.showConfirmDialog = vi.fn().mockResolvedValueOnce(true);
    await expect(confirmDiscardSettingsChanges({ reason: 'switch tabs' })).resolves.toBe(true);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
  });

  it('does not open overlapping discard confirmation dialogs', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="baseline-form">
        <input id="res-name" value="Ronia">
      </form>
    `;
    markSettingsFormClean('enclosureBaseline');
    document.getElementById('res-name').value = 'Ronia Jr.';

    let resolveConfirm;
    global.showConfirmDialog = vi.fn(() => new Promise(resolve => { resolveConfirm = resolve; }));
    const first = confirmDiscardSettingsChanges({ reason: 'switch tabs' });
    await Promise.resolve();
    await expect(confirmDiscardSettingsChanges({ reason: 'switch terrariums' })).resolves.toBe(false);
    expect(global.showConfirmDialog).toHaveBeenCalledTimes(1);

    resolveConfirm(true);
    await expect(first).resolves.toBe(true);
  });

  it('keeps dirty state when a discard confirmation is cancelled', async () => {
    const app = await boot();
    document.body.innerHTML += `
      <form id="baseline-form">
        <input id="res-name" value="Ronia">
      </form>
    `;
    markSettingsFormClean('enclosureBaseline');
    document.getElementById('res-name').value = 'Ronia Jr.';
    global.showConfirmDialog = vi.fn().mockResolvedValueOnce(false);

    await expect(confirmDiscardSettingsChanges({ reason: 'switch tabs' })).resolves.toBe(false);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
  });

  it('invalidateSettingsForms() preserves overviewReading by default but resets it when resetOverviewReading is true', async () => {
    await boot();
    const { invalidateSettingsForms } = await import('../../public/app/features/settings/state.js');
    document.body.innerHTML += `
      <form id="overview-reading-form">
        <input id="overview-reading-mode" value="mean">
      </form>
    `;
    markSettingsFormClean('overviewReading');
    document.getElementById('overview-reading-mode').value = 'named';
    expect(isSettingsFormDirty('overviewReading')).toBe(true);

    invalidateSettingsForms();
    expect(isSettingsFormDirty('overviewReading')).toBe(true);

    invalidateSettingsForms({ resetOverviewReading: true });
    expect(isSettingsFormDirty('overviewReading')).toBe(false);
  });

  it('does not refresh baseline target fields after config save when the baseline form is dirty', async () => {
    const app = await boot();
    const args = {
      baseline: { environment_targets: {} },
      baselineTerrarium: 'gaia',
      saveTerrarium: 'gaia',
      activeTabId: 'tab-settings'
    };

    expect(shouldRefreshBaselineTargetsAfterConfigSave({ ...args, baselineDirty: false })).toBe(true);
    expect(shouldRefreshBaselineTargetsAfterConfigSave({ ...args, baselineDirty: true })).toBe(false);
    expect(shouldRefreshBaselineTargetsAfterConfigSave({ ...args, activeTabId: 'tab-trends', baselineDirty: false })).toBe(false);
    expect(shouldRefreshBaselineTargetsAfterConfigSave({ ...args, baselineTerrarium: 'other', baselineDirty: false })).toBe(false);
    expect(shouldRefreshBaselineTargetsAfterConfigSave({ ...args, baseline: null, baselineDirty: false })).toBe(false);
  });

  it('converts dirty temperature target inputs when the display unit changes', async () => {
    const app = await boot('?terrarium=gaia');
    document.body.innerHTML += `
      <input id="target-temp-day-min" value="72">
      <input id="target-temp-day-max" value="80">
      <input id="target-temp-night-min" value="">
      <input id="target-temp-night-max" value="68">
      <input id="target-temp-basking-min" value="bad">
      <input id="target-temp-basking-max" value="95">
    `;

    convertTargetTemperatureInputsUnit('f', 'c');

    expect(document.getElementById('target-temp-day-min').value).toBe('22.2');
    expect(document.getElementById('target-temp-day-max').value).toBe('26.7');
    expect(document.getElementById('target-temp-night-min').value).toBe('');
    expect(document.getElementById('target-temp-night-max').value).toBe('20');
    expect(document.getElementById('target-temp-basking-min').value).toBe('bad');
    expect(document.getElementById('target-temp-basking-max').value).toBe('35');

    convertTargetTemperatureInputsUnit('c', 'f');
    expect(document.getElementById('target-temp-day-min').value).toBe('72');
    expect(document.getElementById('target-temp-day-max').value).toBe('80');
  });

  it('requires discard confirmation before rescanning sensors when assignment rows are dirty', async () => {
    const app = await boot();
    expect(shouldConfirmSensorRescan(false)).toBe(false);
    expect(shouldConfirmSensorRescan(true)).toBe(true);
  });

  it('removes and restores href/tab order when capability-disabling links', async () => {
    const app = await boot();
    document.body.innerHTML += '<a id="camera-link" href="/camera-only" tabindex="0">Camera action</a>';
    const link = document.getElementById('camera-link');

    setControlCapability(link, false, 'Camera unavailable');

    expect(link.getAttribute('aria-disabled')).toBe('true');
    expect(link.hasAttribute('href')).toBe(false);
    expect(link.getAttribute('tabindex')).toBe('-1');

    link.href = '/camera-only-updated';
    setControlCapability(link, false, 'Camera unavailable');
    expect(link.hasAttribute('href')).toBe(false);

    setControlCapability(link, true, '');

    expect(link.getAttribute('aria-disabled')).toBe('false');
    expect(link.getAttribute('href')).toBe('/camera-only-updated');
    expect(link.getAttribute('tabindex')).toBe('0');
  });

});
