import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { captureRequestContext, requestContextIsCurrent } from '../../public/app/features/core/request-context.js';
import {
  init as initBaseline,
  loadBaseline,
  saveBaseline,
  validateBaselineFormFields
} from '../../public/app/features/settings/baseline.js';
import { init as initSettingsState } from '../../public/app/features/settings/state.js';

describe('Enclosure Settings save validation', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    appState.activeTerrarium = 'gaia';
    appState.currentConfigTerrarium = 'gaia';
    appState.baselineFormTerrarium = 'gaia';
    appState.currentBaseline = null;
    appState.pendingSettingsWrites.clear();
    appState.pendingSettingsGenerators = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses app validation so invalid fields cannot silently suppress the submit handler', () => {
    const html = fs.readFileSync(path.join(process.cwd(), 'public', 'index.html'), 'utf8');
    const form = new DOMParser().parseFromString(html, 'text/html').querySelector('form#baseline-form');
    expect(form).not.toBeNull();
    expect(form.hasAttribute('novalidate')).toBe(true);
  });

  it('opens and focuses the invalid section with an actionable message', () => {
    document.body.innerHTML = `
      <form id="baseline-form">
        <p id="baseline-validation-error" role="alert"></p>
        <section id="settings-environment-targets" class="settings-section collapsed">
          <label for="target-humidity-min">Day Humidity Min (%)</label>
          <input id="target-humidity-min" type="number" min="0" max="100" value="101">
        </section>
      </form>
    `;
    const input = document.getElementById('target-humidity-min');
    const focus = vi.spyOn(input, 'focus');

    expect(validateBaselineFormFields({ focus: true })).toEqual({
      ok: false,
      message: 'Enter Day Humidity Min (%) within the allowed range (0–100) before saving.'
    });
    expect(document.getElementById('settings-environment-targets').classList.contains('collapsed')).toBe(false);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.classList.contains('field-invalid')).toBe(true);
    // per-field inline error linked via aria-describedby
    expect(input.getAttribute('aria-describedby')).toContain('target-humidity-min-error');
    expect(document.getElementById('target-humidity-min-error').textContent)
      .toBe('Enter Day Humidity Min (%) within the allowed range (0–100) before saving.');
    // supplementary hidden live region announces the first message
    expect(document.getElementById('baseline-validation-error').textContent)
      .toBe('Enter Day Humidity Min (%) within the allowed range (0–100) before saving.');
  });

  it('blocks the save request and explains invalid fields through the save path', async () => {
    document.body.innerHTML = `
      <form id="baseline-form" novalidate>
        <p id="baseline-validation-error" role="alert"></p>
        <section id="settings-environment-targets" class="settings-section collapsed">
          <label for="target-humidity-min">Day Humidity Min (%)</label>
          <input id="target-humidity-min" type="number" min="0" max="100" value="101">
        </section>
        <button id="btn-save-baseline" type="submit">Save Enclosure Settings</button>
      </form>
    `;
    const showToast = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    initBaseline({
      deps: {
        getTerrariumName: () => 'Gaia',
        showToast,
        temperatureUnit: () => 'c',
        convertTempC: value => value,
        collectResidentsForBaseline: () => ({ resident: null, residents: [], primary_resident_id: null }),
        collectCareProfilesForBaseline: () => []
      },
      actions: {}
    });

    await saveBaseline();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      'Enter Day Humidity Min (%) within the allowed range (0–100) before saving.',
      'error'
    );
  });

  it('keeps the specific schedule-row guidance ahead of generic field validation', async () => {
    document.body.innerHTML = `
      <form id="baseline-form" novalidate>
        <p id="baseline-validation-error" role="alert"></p>
        <section id="settings-water-cycles-section" class="settings-section collapsed">
          <table id="table-fogger">
            <tbody>
              <tr>
                <td><input class="input-label" value="Fog"></td>
                <td><input class="input-start" value="08:00" required></td>
                <td><input class="input-end" value=""></td>
                <td><input class="input-desc" value="" required></td>
              </tr>
            </tbody>
          </table>
        </section>
        <button id="btn-save-baseline" type="submit">Save Enclosure Settings</button>
      </form>
    `;
    const showToast = vi.fn();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    initBaseline({
      deps: {
        getTerrariumName: () => 'Gaia',
        showToast,
        temperatureUnit: () => 'c',
        convertTempC: value => value,
        collectResidentsForBaseline: () => ({ resident: null, residents: [], primary_resident_id: null }),
        collectCareProfilesForBaseline: () => []
      },
      actions: {}
    });

    await saveBaseline();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      'Complete Cycle description in Fogger & Misting Schedules before saving.',
      'error'
    );
    const description = document.querySelector('#table-fogger .input-desc');
    expect(description.getAttribute('aria-invalid')).toBe('true');
    expect(description.classList.contains('field-invalid')).toBe(true);
    // per-field inline error rendered next to the schedule cell
    const inlineError = description.nextElementSibling;
    expect(inlineError.classList.contains('field-error')).toBe(true);
    expect(inlineError.textContent)
      .toBe('Complete Cycle description in Fogger & Misting Schedules before saving.');
    expect(document.getElementById('baseline-validation-error').textContent)
      .toBe('Complete Cycle description in Fogger & Misting Schedules before saving.');
  });

  it('accepts valid enabled fields and clears stale marks on disabled fields', () => {
    document.body.innerHTML = `
      <form id="baseline-form">
        <p id="baseline-validation-error" role="alert">Old error</p>
        <input type="number" min="0" max="100" value="75">
        <input id="stale" type="number" min="0" max="100" value="101" disabled class="field-invalid" aria-invalid="true" aria-describedby="existing-help stale-error">
        <span id="stale-error" class="field-error" data-field-error="inline">Old range error.</span>
      </form>
    `;

    expect(validateBaselineFormFields()).toEqual({ ok: true });
    const disabled = document.querySelector('input[disabled]');
    expect(disabled.hasAttribute('aria-invalid')).toBe(false);
    expect(disabled.classList.contains('field-invalid')).toBe(false);
    expect(disabled.getAttribute('aria-describedby')).toBe('existing-help');
    expect(document.getElementById('stale-error')).toBeNull();
    expect(document.getElementById('baseline-validation-error').textContent).toBe('');
  });
});

// Issue #279: the shared baseline save button is one form/one action, but its label (and its
// post-save reset) must follow the active baseline Settings sub-page instead of a generic
// "Enclosure Settings" name, so the button matches the menu item the keeper is looking at.
describe('Enclosure Settings save resets the shared button to the active baseline sub-page label', () => {
  function baselineFormFixture() {
    document.body.innerHTML = `
      <form id="baseline-form" novalidate>
        <p id="baseline-validation-error" role="alert"></p>
        <input id="enc-dim"><input id="enc-door"><input id="enc-camera">
        <input id="soil-litter"><input id="soil-deep"><input id="soil-drainage">
        <input id="target-temp-day-min"><input id="target-temp-day-max">
        <input id="target-temp-night-min"><input id="target-temp-night-max">
        <input id="target-temp-basking-min"><input id="target-temp-basking-max">
        <input id="target-humidity-min"><input id="target-humidity-max">
        <input id="target-humidity-night-min"><input id="target-humidity-night-max">
        <textarea id="gen-instructions"></textarea>
        <table id="table-main-lights"><tbody></tbody></table>
        <table id="table-uvb-lights"><tbody></tbody></table>
        <table id="table-fogger"><tbody></tbody></table>
        <table id="table-mist-king"><tbody></tbody></table>
        <table id="table-ventilation"><tbody></tbody></table>
        <input id="uvb-bulb"><input id="uvb-last-changed">
        <input id="fan-desc"><input id="fan-airflow">
        <textarea id="cc-springtails"></textarea><textarea id="cc-isopods"></textarea>
        <textarea id="cc-other"></textarea>
        <textarea id="plant-bg"></textarea><textarea id="plant-cork"></textarea><textarea id="plant-ground"></textarea>
        <div class="settings-actions">
          <button id="btn-save-baseline" type="submit">Save</button>
        </div>
      </form>
    `;
  }

  beforeEach(async () => {
    baselineFormFixture();
    appState.activeTerrarium = 'gaia';
    appState.currentConfigTerrarium = 'gaia';
    appState.baselineFormTerrarium = 'gaia';
    appState.terrariumsRegistry = [{ id: 'gaia' }];
    appState.pendingSettingsWrites.clear();
    appState.pendingSettingsGenerators = 0;
    appState.currentBaseline = {};
    // request-context.js reads/writes the real shared appState directly, so registering it as
    // a dep on Settings state.js's ctx is enough; no extra terrarium/date wiring is needed here.
    initSettingsState({ deps: { captureRequestContext, requestContextIsCurrent } });
    initBaseline({
      deps: {
        getTerrariumName: () => 'Gaia',
        showToast: vi.fn(),
        apiPathForTerrarium: (apiPath, terrarium) => `${apiPath}?terrarium=${terrarium}`,
        temperatureUnit: () => 'c',
        temperatureUnitLabel: () => '°C',
        convertTempC: value => value,
        collectResidentsForBaseline: () => ({ resident: {}, residents: [], primary_resident_id: null }),
        collectCareProfilesForBaseline: () => []
      },
      actions: {}
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, headers: { get: () => 'a'.repeat(64) },
      json: async () => ({ resident: null, residents: [], primary_resident_id: null }) }));
    await loadBaseline();
    document.getElementById('enc-door').value = 'Hinged';
  });

  const receipt = () => ({ ok: true, headers: { get: () => 'b'.repeat(64) },
    json: async () => ({ ok: true, baseline: { resident: null, residents: [], primary_resident_id: null, enclosure: { door: 'Hinged' } } }) });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['residents-care', 'Save Residents & Care Settings'],
    ['environmental-setup', 'Save Environmental Setup Settings'],
    ['bioactive-inventory', 'Save Bioactive Inventory Settings']
  ])('resets to "%s" -> "💾 %s" after a successful save while that sub-page is active', async (subPageId, expectedLabel) => {
    appState.activeSettingsSubPage = subPageId;
    const fetchMock = vi.fn().mockResolvedValue(receipt());
    vi.stubGlobal('fetch', fetchMock);

    await saveBaseline();

    expect(fetchMock).toHaveBeenCalledWith('/api/baseline?terrarium=gaia', expect.objectContaining({ method: 'POST' }));
    expect(appState.currentBaseline.enclosure.door).toBe('Hinged');
    const btnSave = document.getElementById('btn-save-baseline');
    expect(btnSave.disabled).toBe(false);
    expect(btnSave.textContent.trim()).toBe(expectedLabel);
    expect(btnSave.querySelector('.ph-floppy-disk')).not.toBeNull();
  });

  it('shows the generic "Saving..." progress text regardless of the active sub-page', async () => {
    appState.activeSettingsSubPage = 'bioactive-inventory';
    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);

    const savePromise = saveBaseline();
    await Promise.resolve();
    expect(document.getElementById('btn-save-baseline').textContent).toBe('Saving...');

    resolveFetch(receipt());
    await savePromise;
    expect(document.getElementById('btn-save-baseline').textContent.trim()).toBe('Save Bioactive Inventory Settings');
    expect(document.querySelector('#btn-save-baseline .ph-floppy-disk')).not.toBeNull();
  });
});
