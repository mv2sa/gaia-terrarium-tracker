import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { renderEmptyState, renderErrorState } from '../../public/components.js';
import { captureRequestContext, requestContextIsCurrent } from '../../public/app/features/core/request-context.js';
import {
  init as initBaseline,
  collectBaselineDraftForSave,
  loadBaseline,
  saveBaseline
} from '../../public/app/features/settings/baseline.js';
import { init as initSettingsState, refreshSettingsFormsForTerrarium } from '../../public/app/features/settings/state.js';

// EV-01A2: `GET`/`POST /api/baseline` speak one four-outcome authority envelope once the backend
// cutover is active, but stay their exact legacy raw shape while it is off (today's production
// default). These tests cover both, using the same real `classifyResidentContext` unwrap the
// production module uses.
function baselineFormFixture() {
  document.body.innerHTML = `
    <form id="baseline-form" novalidate>
      <p id="baseline-validation-error" role="alert"></p>
      <div id="resident-roster"></div>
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

describe('Enclosure Settings baseline authority-envelope handling', () => {
  beforeEach(() => {
    baselineFormFixture();
    appState.activeTerrarium = 'gaia';
    appState.currentConfigTerrarium = 'gaia';
    appState.baselineFormTerrarium = null;
    appState.currentBaseline = null;
    appState.terrariumsRegistry = [{ id: 'gaia', name: 'Gaia', resident: 'Stale Name', species: 'Stale Species' }];
    appState.pendingSettingsWrites.clear();
    appState.pendingSettingsGenerators = 0;
    initSettingsState({ deps: { captureRequestContext, requestContextIsCurrent } });
    initBaseline({
      deps: {
        getTerrariumName: () => 'Gaia',
        showToast: vi.fn(),
        renderErrorState,
        renderEmptyState,
        apiPathForTerrarium: (apiPath, terrarium) => `${apiPath}?terrarium=${terrarium}`,
        temperatureUnit: () => 'c',
        temperatureUnitLabel: () => '°C',
        convertTempC: value => value,
        collectResidentsForBaseline: () => ({ resident: {}, residents: [], primary_resident_id: null }),
        collectCareProfilesForBaseline: () => []
      },
      actions: {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('loadBaseline()', () => {
    it.each(['markdown-only', 'unavailable'])('restore reload distinguishes %s from a verified baseline', async status => {
      initSettingsState({ deps: { captureRequestContext, requestContextIsCurrent, loadBaseline,
        applyTerrariumSettings: vi.fn(), getActiveTabId: () => 'tab-overview', fetchConfig: () => {
          appState.currentConfigTerrarium = 'gaia'; appState.currentConfig = { temperature_unit: 'c' };
        } } });
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, headers: { get: () => status },
        json: async () => ({ outcome: 'unavailable', code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'authority_unavailable', data: null }) })));
      const ready = await refreshSettingsFormsForTerrarium('gaia', { confirmDirty: false, verifyRestore: true });
      expect(ready).toBe(status === 'markdown-only');
      expect(appState.currentBaseline).toBeNull();
      expect(document.getElementById('btn-save-baseline').disabled).toBe(true);
      expect(document.getElementById('baseline-form').hasAttribute('data-markdown-only')).toBe(status === 'markdown-only');
    });
    it('accepts a legacy raw baseline object unchanged (cutover off, today\u2019s default)', async () => {
      const legacyBaseline = { resident: { id: 'gaia', name: 'Gaia' }, residents: [{ id: 'gaia', name: 'Gaia', active: true }] };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve(legacyBaseline) }));

      await loadBaseline();

      expect(appState.currentBaseline).toEqual(legacyBaseline);
      expect(appState.baselineFormTerrarium).toBe('gaia');
    });

    it('unwraps an active authority envelope\u2019s data field', async () => {
      const envelopeBaseline = { resident: { id: 'gaia', name: 'Gaia' }, residents: [{ id: 'gaia', name: 'Gaia', active: true }] };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ outcome: 'active', data: envelopeBaseline, context: { resident_id: 'gaia', context_epoch: 'e1' } })
      }));

      await loadBaseline();

      expect(appState.currentBaseline).toEqual(envelopeBaseline);
    });

    it('unwraps a not_applicable envelope\u2019s canonical null-primary data rather than treating it as a fault', async () => {
      const emptyBaseline = { resident: null, residents: [], primary_resident_id: null };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ outcome: 'not_applicable', data: emptyBaseline, context: { context_epoch: 'e2' } })
      }));

      await loadBaseline();

      expect(appState.currentBaseline).toEqual(emptyBaseline);
      expect(appState.baselineFormTerrarium).toBe('gaia');
      // The roster area renders its own real "No active residents" empty state via
      // populateBaselineForm -> renderResidentRoster, not an error.
      expect(document.getElementById('resident-roster').querySelector('.error-state')).toBeNull();
    });

    it('reports a failed background load inline and retryably, without a toast', async () => {
      const showToast = vi.fn();
      initBaseline({
        deps: {
          getTerrariumName: () => 'Gaia',
          showToast,
          renderErrorState,
          renderEmptyState,
          apiPathForTerrarium: (apiPath, terrarium) => `${apiPath}?terrarium=${terrarium}`,
          temperatureUnit: () => 'c',
          temperatureUnitLabel: () => '°C',
          convertTempC: value => value,
          collectResidentsForBaseline: () => ({ resident: {}, residents: [], primary_resident_id: null }),
          collectCareProfilesForBaseline: () => []
        },
        actions: {}
      });
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

      await loadBaseline();

      expect(showToast).not.toHaveBeenCalled();
      const roster = document.getElementById('resident-roster');
      expect(roster.textContent).toContain('Baseline settings unavailable');
      expect(roster.textContent).toContain('Failed to fetch');
      expect(roster.innerHTML).toContain('loadBaseline()');
    });

    it('renders an explicit error state (never the calm empty state) for an unavailable 503 envelope', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ outcome: 'unavailable', data: null, code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'authority_unavailable' })
      }));

      await loadBaseline();

      const roster = document.getElementById('resident-roster');
      expect(roster.querySelector('.error-state')).not.toBeNull();
      expect(roster.textContent).toContain('can\u2019t be determined');
      expect(roster.textContent).not.toContain('No active residents');
      expect(appState.currentBaseline).toBeNull();
    });

    it('renders a Settings-pointing error state for an ambiguous 503 envelope, distinct from unavailable', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ outcome: 'ambiguous', data: null, code: 'RESIDENT_CONTEXT_AMBIGUOUS', reason: 'overlapping_occupancy' })
      }));

      await loadBaseline();

      const roster = document.getElementById('resident-roster');
      expect(roster.textContent).toContain('ambiguous');
      expect(roster.textContent).toContain('Residents & Care');
    });

    it('still throws the generic failure message for a non-envelope, non-ok response', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: () => Promise.resolve({ error: 'boom' }) }));

      await loadBaseline();

      expect(appState.currentBaseline).toBeNull();
    });
  });

  describe('saveBaseline()', () => {
    const revision = 'a'.repeat(64);
    const updated = 'b'.repeat(64);
    const empty = { resident: null, residents: [], primary_resident_id: null };
    const envelope = data => ({ outcome: 'not_applicable', data, context: { context_epoch: data.context_epoch } });
    const reply = (body, version) => ({ ok: true, headers: { get: key => key === 'X-Baseline-Revision' ? version : null }, json: async () => body });
    async function editDoor(body = envelope({ ...empty, context_epoch: revision })) {
      const request = vi.fn().mockResolvedValueOnce(reply(body, revision));
      vi.stubGlobal('fetch', request);
      await loadBaseline();
      document.getElementById('enc-door').value = 'Hinged';
      return request;
    }

    function expectEdit(request) {
      expect(request).toHaveBeenNthCalledWith(2, '/api/baseline?terrarium=gaia', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Baseline-Revision': revision },
        body: JSON.stringify({ enclosure: { door: 'Hinged' } })
      });
    }

    beforeEach(() => {
      appState.baselineFormTerrarium = 'gaia';
    });

    it('preserves existing alias-only care guidance when no profile card represents it', () => {
      appState.currentBaseline = { resident: null, residents: [], primary_resident_id: null,
        care_profiles: [], care_sheet: 'Existing legacy guidance.' };

      expect(collectBaselineDraftForSave().care_sheet).toBe('Existing legacy guidance.');
    });

    it('reads the legacy nested `.baseline` response shape unchanged and syncs the switcher alias', async () => {
      const resident = { id: 'r', name: 'Gaia', species: 'Abronia graminea', active: true };
      const legacy = { resident, residents: [resident], primary_resident_id: resident.id };
      const request = await editDoor(legacy);
      const baseline = { ...legacy, enclosure: { door: 'Hinged' } };
      request.mockResolvedValueOnce(reply({ ok: true, baseline, baseline_markdown_status: 'current' }, updated));

      await saveBaseline();

      expectEdit(request);
      expect(appState.currentBaseline).toEqual(baseline);
      expect(appState.terrariumsRegistry[0]).toMatchObject({ resident: 'Gaia', species: 'Abronia graminea' });
    });

    it('unwraps a nullable-cutover save response (`{ outcome, data, context, ok }` spread) and clears the stale switcher alias', async () => {
      const request = await editDoor();
      const baseline = { ...empty, context_epoch: updated, enclosure: { door: 'Hinged' } };
      request.mockResolvedValueOnce(reply({ ...envelope(baseline), ok: true }, updated));

      await saveBaseline();

      expectEdit(request);
      expect(appState.currentBaseline).toEqual(baseline);
      // The registry's legacy alias must clear immediately -- not stay stale until a full
      // registry refetch -- once the saved authority has no active resident.
      expect(appState.terrariumsRegistry[0]).not.toHaveProperty('resident');
      expect(appState.terrariumsRegistry[0]).not.toHaveProperty('species');
    });

    it('surfaces a grounded message (not a generic failure) when the save is rejected as unavailable', async () => {
      const showToast = vi.fn();
      initBaseline({
        deps: {
          getTerrariumName: () => 'Gaia',
          showToast,
          renderErrorState,
          apiPathForTerrarium: (apiPath, terrarium) => `${apiPath}?terrarium=${terrarium}`,
          temperatureUnit: () => 'c',
          temperatureUnitLabel: () => '°C',
          convertTempC: value => value,
          collectResidentsForBaseline: () => ({ resident: {}, residents: [], primary_resident_id: null }),
          collectCareProfilesForBaseline: () => []
        },
        actions: {}
      });
      const request = await editDoor();
      request.mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: () => Promise.resolve({ outcome: 'unavailable', data: null, code: 'RESIDENT_CONTEXT_UNAVAILABLE', reason: 'authority_unavailable' })
      });

      await saveBaseline();

      expectEdit(request);
      expect(document.getElementById('enc-door').value).toBe('Hinged');
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('Try again'), 'error');
    });

    it('surfaces a topology-conflict message distinct from the generic failure', async () => {
      const showToast = vi.fn();
      initBaseline({
        deps: {
          getTerrariumName: () => 'Gaia',
          showToast,
          renderErrorState,
          apiPathForTerrarium: (apiPath, terrarium) => `${apiPath}?terrarium=${terrarium}`,
          temperatureUnit: () => 'c',
          temperatureUnitLabel: () => '°C',
          convertTempC: value => value,
          collectResidentsForBaseline: () => ({ resident: {}, residents: [], primary_resident_id: null }),
          collectCareProfilesForBaseline: () => []
        },
        actions: {}
      });
      const request = await editDoor();
      request.mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: () => Promise.resolve({ outcome: 'conflict', data: null, code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'stale_topology' })
      });

      await saveBaseline();

      expectEdit(request);
      expect(document.getElementById('enc-door').value).toBe('Hinged');
      expect(showToast).toHaveBeenCalledWith(expect.stringContaining('no longer matches'), 'error');
    });

    it('blocks save from another baseline panel and navigates to a cleared changed resident species', async () => {
      const showToast = vi.fn();
      const resident = { id: 'gaia-resident', name: 'Edited name', species: '', active: true };
      appState.currentBaseline = { primary_resident_id: resident.id,
        residents: [{ id: resident.id, name: 'Saved name', species: 'Species', active: true }] };
      initBaseline({
        deps: {
          getTerrariumName: () => 'Gaia', showToast, renderErrorState, renderEmptyState,
          apiPathForTerrarium: (apiPath, terrarium) => `${apiPath}?terrarium=${terrarium}`,
          temperatureUnit: () => 'c', temperatureUnitLabel: () => '°C', convertTempC: value => value,
          collectResidentsForBaseline: () => ({ resident, residents: [resident], primary_resident_id: resident.id }),
          collectCareProfilesForBaseline: () => []
        }, actions: {}
      });
      document.getElementById('baseline-form').insertAdjacentHTML('beforeend', `
        <div id="settings-subpage-residents-care-baseline" hidden>
          <section class="settings-section" id="settings-residents-section">
            <div class="resident-card" data-resident-id="gaia-resident">
              <input data-resident-field="name" value="Edited name">
              <input data-resident-field="species" disabled data-hydra-panel-disabled="true" value="">
            </div>
          </section>
        </div>`);
      const { activateSettingsSubPage } = await import('../../public/app/features/settings/state.js');
      activateSettingsSubPage('environmental-setup');
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await saveBaseline();

      const species = document.querySelector('[data-resident-field="species"]');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(species.getAttribute('aria-invalid')).toBe('true');
      expect(document.activeElement).toBe(species);
      expect(species.disabled).toBe(false);
      expect(document.getElementById('settings-subpage-residents-care-baseline').hidden).toBe(false);
      expect(appState.activeSettingsSubPage).toBe('residents-care');
      expect(species.value).toBe('');
      expect(showToast).toHaveBeenCalledWith('Enter the resident species before saving this identity.', 'error');
    });
  });

  it('validates Hydra-disabled presentation fields, marks every failure, reveals the owning subpage, and focuses the first', async () => {
    document.getElementById('baseline-form').insertAdjacentHTML('beforeend', `
      <div id="settings-subpage-environmental-setup-baseline" hidden>
        <section class="settings-section" id="settings-environment-targets">
          <input id="hidden-required-first" required disabled data-hydra-panel-disabled="true" value="">
          <input id="hidden-required-second" required disabled data-hydra-panel-disabled="true" value="">
          <input id="truly-disabled-required" required disabled value="">
        </section>
      </div>`);
    const { validateBaselineFormFields } = await import('../../public/app/features/settings/baseline-validation.js');

    const validation = validateBaselineFormFields({ focus: true });

    expect(validation.ok).toBe(false);
    expect(document.getElementById('hidden-required-first').getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById('hidden-required-second').getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById('truly-disabled-required').hasAttribute('aria-invalid')).toBe(false);
    expect(document.getElementById('settings-subpage-environmental-setup-baseline').hidden).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('hidden-required-first'));
  });

  describe('schedule table add-row delegation', () => {
    it.each([
      ['table-main-lights', '.input-label'],
      ['table-uvb-lights', '.input-label'],
      ['table-fogger', '.input-desc'],
      ['table-mist-king', '.input-desc'],
      ['table-ventilation', '.input-desc']
    ])('dispatches delegated click for %s', (tableId, probeSelector) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('data-schedule-add', tableId);
      document.body.appendChild(button);

      expect(document.querySelectorAll(`#${tableId} tbody tr`)).toHaveLength(0);
      button.click();
      expect(document.querySelectorAll(`#${tableId} tbody tr`)).toHaveLength(1);
      expect(document.querySelector(`#${tableId} tbody tr ${probeSelector}`)).not.toBeNull();
      button.remove();
    });
  });
});
