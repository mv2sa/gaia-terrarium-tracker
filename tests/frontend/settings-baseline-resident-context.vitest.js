import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { appState } from '../../public/app/app-state.js';
import { renderEmptyState, renderErrorState } from '../../public/components.js';
import { captureRequestContext, requestContextIsCurrent } from '../../public/app/features/core/request-context.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { bindResidentNotes, invalidateResidentNotes } from '../../public/app/features/resident-notes/index.js';
import { bindResidentWeights, invalidateResidentWeights } from '../../public/app/features/weights/index.js';
import { init as initResidents, renderResidentRoster, collectResidentsForBaseline } from '../../public/app/features/residents/index.js';
import { edit, el, history as noteHistory, ready as notesReady } from './notes-fixture.js';
import { deferred, epoch, fill, history as weightHistory, ready as weightReady, response } from './weight-fixture.js';
import { fillLength, lengthHistory, lengthReady } from './length-fixture.js';
import {
  init as initBaseline,
  acceptCommittedRoster,
  collectBaselineDraftForSave,
  loadBaseline,
  saveBaseline
} from '../../public/app/features/settings/baseline.js';
import { init as initSettingsState, invalidateSettingsForms, refreshSettingsFormsForTerrarium, isSettingsFormDirty, markSettingsFormClean,
  notifySettingsTabHidden, activateSettingsSubPage } from '../../public/app/features/settings/state.js';

// EV-01A2: `GET`/`POST /api/baseline` speak one four-outcome authority envelope once the backend
// cutover is active, but stay their exact legacy raw shape while it is off (today's production
// default). These tests cover both, using the same real `classifyResidentContext` unwrap the
// production module uses.
function baselineFormFixture() {
  document.body.innerHTML = `
    <form id="baseline-form" novalidate>
      <p id="baseline-validation-error" role="alert"></p>
      <button type="button" id="btn-add-resident">Add resident</button>
      <button type="button" id="btn-start-succession">Start succession</button>
      <div id="resident-roster"></div>
      <p id="resident-roster-status" role="status"></p>
      <section id="resident-roster-archived-section"><div id="resident-roster-archived"></div></section>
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
      state: appState,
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
    it('gives wrapped fault text and the Retry focus outline separate space', () => {
      const sheet = document.createElement('style');
      sheet.textContent = readFileSync('public/css/11-settings-residents-care.css', 'utf8');
      document.body.append(sheet);
      const roster = el('resident-roster');
      roster.className = 'resident-roster';
      roster.innerHTML = renderErrorState({ title: 'Unavailable', message: 'Retry before editing.', retry: { label: 'Retry' } });
      const retry = roster.querySelector('button');
      retry.focus();
      const style = getComputedStyle(retry);
      expect(document.activeElement).toBe(retry);
      const spacing = [...sheet.sheet.cssRules].find(rule => rule.selectorText && retry.matches(rule.selectorText));
      expect(spacing?.style.getPropertyValue('margin-block-start')).toBe('var(--space-4)');
      expect(style.minBlockSize).toBe('44px');
      expect(style.minInlineSize).toBe('44px');
      expect(style.whiteSpace).toBe('normal');
      expect(getComputedStyle(roster.querySelector('.error-state')).overflowWrap).toBe('anywhere');
    });

    it.each(['unavailable', 'ambiguous', 'network', 'malformed'])('removes both rosters before fetching, including on %s', async failure => {
      const el = id => document.getElementById(id);
      el('resident-roster').innerHTML = '<button>Archive previous</button>';
      el('resident-roster-archived').innerHTML = '<button>Reactivate previous</button>';
      el('btn-add-resident').setAttribute('aria-describedby', 'resident-roster-topology-note');
      el('resident-roster-status').textContent = '1/5 active residents configured.';
      const request = vi.fn();
      if (failure === 'network') request.mockRejectedValue(new Error('Offline'));
      else request.mockResolvedValue({ ok: failure === 'malformed', json: async () => failure === 'malformed'
        ? null : { outcome: failure, data: null, code: `RESIDENT_CONTEXT_${failure.toUpperCase()}` } });
      vi.stubGlobal('fetch', request);
      const loading = loadBaseline();
      expect(el('resident-roster').textContent).not.toContain('previous');
      expect(el('resident-roster-archived').children).toHaveLength(0);
      expect(el('btn-add-resident').disabled).toBe(true);
      expect(el('btn-add-resident').hasAttribute('aria-describedby')).toBe(false);
      expect(el('btn-start-succession').hidden).toBe(true);
      await loading;
      expect(el('resident-roster-archived-section').hidden).toBe(true);
      expect(el('resident-roster-archived').children).toHaveLength(0);
      expect(el('resident-roster-status').textContent).not.toContain('1/5');
      expect(el('resident-roster').textContent).toContain('Retry');
      expect(appState.currentBaseline).toBeNull();
    });

    it.each([true, false])('ignores older same-scope loads and Back/Forward loads (late success: %s)', async ok => {
      const reply = name => ({ ok: true, json: async () => ({ residents: [{ id: 'same', name }], context_epoch: 'e'.repeat(64) }) });
      let resolveFirst, resolveSecond;
      vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }))
        .mockReturnValueOnce(new Promise(resolve => { resolveSecond = resolve; }))
        .mockResolvedValueOnce(reply('Current')));
      const initial = loadBaseline();
      appState.activeTerrarium = 'other';
      invalidateSettingsForms();
      appState.activeTerrarium = 'gaia';
      invalidateSettingsForms();
      const retry = loadBaseline();
      await loadBaseline();
      resolveFirst(reply('Obsolete'));
      resolveSecond(ok ? reply('Earlier') : { ok: false, json: async () => null });
      await Promise.all([initial, retry]);
      expect(appState.currentBaseline?.residents[0].name).toBe('Current');
      expect(document.getElementById('resident-roster').textContent).not.toContain('Retry');
    });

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
      expect(roster.querySelector('p').textContent).toBe('Check your connection and retry before editing.');
      await vi.waitFor(() => expect(el('resident-roster-status').textContent).toContain('Baseline settings unavailable'));
      fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ enclosure: { door: 'Side' } }) });
      roster.querySelector('.error-state button').click();
      await vi.waitFor(() => expect(el('enc-door').value).toBe('Side'));
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(roster.querySelector('.error-state')).toBeNull();
      expect(el('resident-roster-status').textContent).not.toContain('unavailable');
    });

    it('a retry before the polite update keeps the original clean roster free of stale errors', async () => {
      const frames = [];
      vi.stubGlobal('requestAnimationFrame', callback => frames.push(callback));
      vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ ok: true, json: async () => ({}) }));
      await loadBaseline();
      expect(el('resident-roster-status').textContent).toBe('');
      expect(frames.length).toBeGreaterThan(0);
      await loadBaseline();
      frames.splice(0).forEach(frame => frame());
      frames.splice(0).forEach(frame => frame());
      expect(el('resident-roster-status').textContent).toBe('');
      expect(el('resident-roster').querySelector('.error-state')).toBeNull();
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

  describe('archived history actions on the published roster', () => {
    const ctx = { state: appState, actions: { invalidateResidentNotes, invalidateResidentWeights }, deps: {
      document, window, escapeHtml: String, escapeAttr: String, renderResidentRoster, collectResidentsForBaseline,
      collectCareProfilesForBaseline: () => [], renderEmptyState, renderErrorState,
      apiPathForTerrarium: (path, terrarium) => `${path}?terrarium=${terrarium}`,
      temperatureUnit: () => 'c', temperatureUnitLabel: () => '°C', convertTempC: value => value,
      openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; },
      lockBodyScroll: vi.fn(), unlockBodyScroll: vi.fn(), showConfirmDialog: vi.fn(async () => true)
    } };
    function navigate(terrarium) {
      appState.activeTerrarium = terrarium;
      invalidateEvidenceViews(ctx);
      invalidateSettingsForms();
    }
    const trigger = kind => el('resident-roster-archived').querySelector(`[data-resident-${kind === 'notes' ? 'notes' : 'weights'}]`);
    const roster = () => {
      const resident = { id: 'other', name: 'Active', species: 'Synthetic', active: true };
      return { context_epoch: epoch, primary_resident_id: resident.id, resident, residents: [resident,
        { id: 'same--id', name: appState.activeTerrarium, species: 'Synthetic', active: false }
      ] };
    };
    beforeAll(() => {
      bindResidentNotes(ctx);
      bindResidentWeights(ctx);
    });
    beforeEach(async () => {
      initBaseline(ctx);
      initResidents(ctx);
      vi.stubGlobal('fetch', vi.fn(async () => response(roster())));
      ctx.deps.fetch = vi.fn(async path => {
        const scope = { terrarium_id: appState.activeTerrarium, resident_id: 'same--id', context_epoch: appState.currentBaseline.context_epoch };
        if (path.startsWith('/api/resident-notes')) return response(noteHistory([], scope));
        if (path.startsWith('/api/resident-lengths')) return response(lengthHistory([], 'total', scope));
        return response(weightHistory([], scope));
      });
      await loadBaseline();
    });
    afterEach(() => {
      invalidateResidentNotes();
      invalidateResidentWeights();
      document.querySelector('[data-notes-close], [data-weight-close]')?.click();
    });

    it.each([0, 1])('settles Retry with %i active residents and retains the legacy roster restrictions', async count => {
      const fragment = readFileSync('public/html/12-tab-settings-residents-hardware-camera-soil.html', 'utf8');
      const template = document.createElement('template');
      template.innerHTML = fragment;
      const note = template.content.querySelector('#resident-roster-topology-note');
      el('resident-roster').before(note);
      const status = el('resident-roster-status');
      const frames = [];
      vi.stubGlobal('requestAnimationFrame', fn => frames.push(fn));
      fetch.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) });
      await loadBaseline();
      const fault = el('resident-roster').querySelector('.error-state');
      expect(fault.querySelectorAll('button')).toHaveLength(1);
      expect(fault.querySelector('p').textContent).toBe('Retry before editing or saving changes.');
      expect(note.hidden).toBe(true);
      expect(status.textContent).toBe('');
      const data = { residents: roster().residents.slice(0, count), primary_resident_id: count ? 'other' : null };
      fetch.mockResolvedValueOnce({ ok: true, json: async () => data });
      const retry = fault.querySelector('button');
      retry.focus();
      expect(document.activeElement).toBe(retry);
      retry.click();
      await vi.waitFor(() => expect(appState.currentBaseline).toBe(data));
      frames.splice(0).forEach(fn => fn());
      frames.splice(0).forEach(fn => fn());
      expect(fault.isConnected).toBe(false);
      expect(status.role).toBe('status');
      expect(status.closest('[hidden], [inert], [aria-hidden=true]')).toBeNull();
      expect(status.textContent).toBe(`${count}/5 active residents configured.`);
      expect(Boolean(status.querySelector('.visually-hidden'))).toBe(!count);
      expect(note.hidden).toBe(false);
      expect(note.querySelector('[data-resident-editable]').hidden).toBe(!count);
      expect(note.textContent).toContain('changing the primary resident');
      expect(el('btn-add-resident').disabled).toBe(true);
      expect(el('btn-add-resident').getAttribute('aria-describedby')).toBe(note.id);
      expect(el('resident-roster').querySelectorAll('.resident-card')).toHaveLength(count);
      expect(el('resident-roster').querySelectorAll('.empty-state')).toHaveLength(1 - count);
    });

    describe('focus after an inline roster Retry', () => {
      const fault = { ok: false, status: 503, json: async () => ({}) };
      const empty = { residents: [], primary_resident_id: null };
      const frames = [];
      const frame = () => frames.splice(0).forEach(fn => fn());
      const result = () => el('resident-roster').querySelector('.empty-state h3, .resident-card-title > span, .error-state button');
      const loading = () => el('baseline-load-status');
      const rect = (top, bottom) => ({ top, bottom, height: bottom - top, left: 16, right: 280 });
      let prior, request, retry, scroll, heading, originalStatus;
      beforeEach(async () => {
        prior = { activeSettingsSubPage: appState.activeSettingsSubPage, activeSettingsSection: appState.activeSettingsSection,
          auth: appState.auth, currentConfigTerrarium: appState.currentConfigTerrarium };
        appState.activeSettingsSubPage = 'residents-care';
        appState.activeSettingsSection = null;
        const form = el('baseline-form');
        form.insertAdjacentHTML('beforebegin', `<div id="settings-subpage-panels"></div><button id="other">Other</button>
          <div id="baseline-load-status" role="status" tabindex="-1" hidden><p></p><button hidden>Retry</button></div>`);
        form.insertAdjacentHTML('afterbegin', '<h2 id="baseline-settings-title">Enclosure Care & Setup</h2>');
        heading = vi.fn();
        el('baseline-settings-title').addEventListener('focus', heading);
        originalStatus = el('resident-roster-status');
        scroll = vi.fn();
        vi.stubGlobal('scrollBy', scroll);
        vi.stubGlobal('requestAnimationFrame', fn => frames.push(fn));
        fetch.mockResolvedValueOnce(fault);
        await loadBaseline();
        frame(); frame();
        retry = result();
        request = deferred();
        fetch.mockReturnValueOnce(request.promise);
      });
      afterEach(() => {
        notifySettingsTabHidden();
        Object.assign(appState, prior);
        frames.length = 0;
      });
      function start() {
        retry.focus();
        retry.click();
        expect(document.activeElement).toBe(loading());
        expect(el('baseline-form').hidden).toBe(true);
      }
      async function settle(data = empty) {
        request.resolve({ ok: true, json: async () => data });
        await vi.waitFor(() => expect(appState.currentBaseline).toBe(data));
      }
      function viewport(width, height, notify = true) {
        vi.stubGlobal('innerWidth', width);
        vi.stubGlobal('innerHeight', height);
        if (notify) window.dispatchEvent(new Event('resize'));
      }
      function key(target, value, type = 'keydown') {
        const event = new KeyboardEvent(type, { key: value, bubbles: true, cancelable: true });
        target.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
      }
      function focusFault() {
        viewport(1280, 900, false);
        retry.getBoundingClientRect = () => rect(681.6875, 725.6875);
        retry.focus();
        expect(document.activeElement).toBe(retry);
      }
      it.each(['Enter', ' '])('reveals the whole focused fault before %j even ahead of resize delivery', async value => {
        viewport(390, 844, false);
        vi.stubGlobal('scrollY', 203);
        scroll.mockImplementation(({ top }) => vi.stubGlobal('scrollY', window.scrollY + top));
        retry.style.cssText = 'outline-width: 2px; outline-style: solid; outline-offset: 2px';
        retry.getBoundingClientRect = () => rect(664.875, 708.875);
        retry.focus();
        retry.getBoundingClientRect = () => rect(1111.2, 1155.2);
        viewport(1280, 900);
        frame();
        expect(scroll).not.toHaveBeenCalled();
        vi.stubGlobal('scrollY', 0);
        retry.getBoundingClientRect = () => rect(681.6875, 725.6875);
        window.dispatchEvent(new Event('scroll'));
        frame(); frame();
        expect(scroll).not.toHaveBeenCalled();
        viewport(390, 844, false);
        retry.getBoundingClientRect = () => rect(847.875 - window.scrollY, 891.875 - window.scrollY);
        const reads = fetch.mock.calls.length;
        key(retry, value);
        expect(scroll.mock.calls).toEqual([[{ top: 52, behavior: 'instant' }]]);
        expect(retry.getBoundingClientRect().bottom + 4).toBeLessThanOrEqual(window.innerHeight);
        expect(document.activeElement).toBe(retry);
        expect(fetch).toHaveBeenCalledTimes(reads);
        if (value === ' ') key(retry, value, 'keyup');
        // jsdom has no native key activation. Supply only its separate click.
        retry.click();
        expect(fetch).toHaveBeenCalledTimes(reads + 1);
        expect(document.activeElement).toBe(loading());
        window.dispatchEvent(new Event('resize'));
        frame(); frame();
        expect(scroll).toHaveBeenCalledOnce();
        await settle();
        expect(document.activeElement).toBe(result());
      });
      it.each([
        [568, 320, 580, 624, 314],
        [390, 900, 1340, 1412, 522],
        [1280, 720, 670.5, 714.5, 5],
        [390, 844, 650, 694, 0]
      ])('rechecks settled Retry and enlarged ring after resize to %i×%i', (width, height, top, bottom, delta) => {
        focusFault();
        retry.style.cssText = 'outline-width: 6px; outline-style: solid; outline-offset: 4px';
        expect(getComputedStyle(retry).outlineWidth).toBe('6px');
        expect(getComputedStyle(retry).outlineOffset).toBe('4px');
        retry.getBoundingClientRect = () => rect(top, bottom);
        viewport(width, height);
        frame();
        expect(scroll).not.toHaveBeenCalled();
        frame();
        expect(scroll.mock.calls).toEqual(delta ? [[{ top: delta, behavior: 'instant' }]] : []);
        expect(document.activeElement).toBe(retry);
      });
      it('uses current sticky geometry on Space release during a pending resize', () => {
        focusFault();
        key(retry, ' ');
        document.body.insertAdjacentHTML('afterbegin', '<header class="app-header" style="position:sticky"></header>');
        document.querySelector('header').getBoundingClientRect = () => rect(0, 85.5);
        retry.getBoundingClientRect = () => rect(31, 75);
        viewport(568, 320);
        key(retry, ' ', 'keyup');
        expect(scroll.mock.calls).toEqual([[{ top: -59, behavior: 'instant' }]]);
        expect(document.activeElement).toBe(retry);
      });
      it('tracks the replacement Retry after an unsuccessful read', async () => {
        viewport(1280, 900, false);
        start();
        request.resolve(fault);
        await vi.waitFor(() => expect(result()?.tagName).toBe('BUTTON'));
        const replacement = result();
        expect(replacement).not.toBe(retry);
        replacement.getBoundingClientRect = () => rect(480, 524);
        frame(); frame();
        expect(scroll).not.toHaveBeenCalled();
        viewport(568, 320, false);
        key(replacement, 'Enter');
        expect(scroll.mock.calls).toEqual([[{ top: 208, behavior: 'instant' }]]);
        expect(document.activeElement).toBe(replacement);
      });
      it.each(['wheel', 'pointerdown', 'touchmove', 'PageDown', 'scroll', 'focus', 'tab', 'section',
        'actor', 'terrarium', 'hidden', 'inert', 'disabled', 'removed', 'pagehide', 'splash'])(
        'leaves the reflowed fault alone after %s', change => {
          focusFault();
          retry.getBoundingClientRect = () => rect(910, 954);
          viewport(390, 844);
          frame();
          if (change === 'focus') el('other').focus();
          else if (change === 'PageDown') key(retry, change);
          else if (change === 'tab') notifySettingsTabHidden();
          else if (change === 'section') activateSettingsSubPage('environmental-setup');
          else if (change === 'actor') appState.auth = { userId: 'other' };
          else if (change === 'terrarium') navigate('other');
          else if (change === 'hidden' || change === 'inert') el('baseline-form').setAttribute(change, '');
          else if (change === 'disabled') retry.disabled = true;
          else if (change === 'removed') retry.remove();
          else if (change === 'splash') document.body.insertAdjacentHTML('afterbegin', '<div id="app-loading-splash"></div>');
          else {
            if (change === 'scroll') vi.stubGlobal('scrollY', 75);
            window.dispatchEvent(new Event(change));
          }
          key(retry, 'Enter');
          frame(); frame();
          expect(scroll).not.toHaveBeenCalled();
          expect(document.activeElement === el('other')).toBe(change === 'focus');
        });
      it('does not scroll an unchanged viewport or follow pointer focus on resize', () => {
        focusFault();
        retry.getBoundingClientRect = () => rect(940, 984);
        key(retry, 'Enter');
        const matches = retry.matches.bind(retry);
        retry.matches = selector => selector !== ':focus-visible' && matches(selector);
        viewport(390, 844);
        frame(); frame();
        expect(scroll).not.toHaveBeenCalled();
      });
      it.each([
        [390, 844, 936.875, 954.875, 115],
        [568, 320, 586.69, 604.69, 289],
        [390, 844, 1659.19, 1733.19, 894],
        [1280, 900, 714.69, 732.69, 0],
        [390, 844, 820, 844.33, 5]
      ])('reveals the empty heading and outline at %i×%i, y=%f', async (width, height, top, bottom, delta) => {
        vi.stubGlobal('innerWidth', width);
        vi.stubGlobal('innerHeight', height);
        start();
        await settle();
        const label = result();
        label.style.cssText = 'outline: 2px solid; outline-offset: 2px';
        label.getBoundingClientRect = () => rect(top, bottom);
        frame(); frame();
        expect(scroll.mock.calls).toEqual(delta ? [[{ top: delta, behavior: 'instant' }]] : []);
        expect(document.activeElement).toBe(label);
        expect(label.textContent).toBe('No active residents');
        expect(heading).not.toHaveBeenCalled();
        expect(originalStatus).toBe(el('resident-roster-status'));
        expect(originalStatus.textContent).toBe('0/5 active residents configured.');
        expect(label.closest('[role="status"]')).toBeNull();
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
      });
      it.each([44, 400])('settles reflow against sticky chrome for a %i px result', async height => {
        vi.stubGlobal('innerHeight', 320);
        document.body.insertAdjacentHTML('afterbegin', '<header class="app-header" style="position:sticky"></header>');
        document.querySelector('header').getBoundingClientRect = () => rect(0, 85.5);
        start();
        await settle({ residents: roster().residents.slice(0, 1), primary_resident_id: 'other' });
        const title = result();
        title.style.cssText = 'outline: 2px solid; outline-offset: 2px';
        const top = height > 320 ? 164 : 24;
        title.getBoundingClientRect = vi.fn(() => rect(top, top + height)).mockReturnValueOnce(rect(300, 300 + height));
        frame(); frame();
        expect(scroll).not.toHaveBeenCalled();
        frame();
        expect(document.activeElement).toBe(title);
        expect(title.closest('.resident-card')).not.toBeNull();
        expect(originalStatus.textContent).toBe('1/5 active residents configured.');
        expect(scroll.mock.calls).toEqual([[{ top: height > 320 ? 74 : -66, behavior: 'instant' }]]);
        expect(el('btn-add-resident').disabled).toBe(true);
      });
      it('returns to the only Retry on repeat failure and reveals it', async () => {
        start();
        request.resolve(fault);
        await vi.waitFor(() => expect(result()?.tagName).toBe('BUTTON'));
        result().getBoundingClientRect = () => rect(900, 944);
        frame(); frame();
        expect(document.activeElement).toBe(result());
        expect(el('resident-roster').querySelectorAll('button')).toHaveLength(1);
        expect(originalStatus.textContent).toContain('Baseline settings unavailable');
        expect(scroll).toHaveBeenCalledOnce();
      });
      it.each(['focus', 'wheel', 'scroll', 'section', 'tab', 'pagehide', 'locked', 'splash'])(
        'does not take back focus or scroll after %s during the read', async change => {
          start();
          if (change === 'focus') el('other').focus();
          if (change === 'scroll') vi.stubGlobal('scrollY', 91);
          if (change === 'section') activateSettingsSubPage('environmental-setup');
          if (change === 'tab') notifySettingsTabHidden();
          if (change === 'locked') el('baseline-form').setAttribute('inert', '');
          if (change === 'splash') document.body.insertAdjacentHTML('afterbegin', '<div id="app-loading-splash"></div>');
          if (['wheel', 'pagehide'].includes(change)) window.dispatchEvent(new Event(change));
          await settle();
          result().getBoundingClientRect = () => rect(970, 990);
          frame(); frame();
          expect(document.activeElement).not.toBe(result());
          expect(document.activeElement === el('other')).toBe(change === 'focus');
          expect(heading).not.toHaveBeenCalled();
          expect(scroll).not.toHaveBeenCalled();
          expect(el('baseline-form').hasAttribute('inert')).toBe(change === 'locked');
        });
      it.each(['pointerdown', 'keydown', 'touchmove', 'focus', 'actor', 'terrarium', 'removed'])(
        'retires delayed reveal on %s', async change => {
          start();
          await settle();
          const target = result();
          target.getBoundingClientRect = () => rect(1000, 1020);
          frame();
          if (change === 'focus') el('other').focus();
          else if (change === 'actor') appState.auth = { userId: 'other' };
          else if (change === 'terrarium') navigate('other');
          else if (change === 'removed') target.remove();
          else window.dispatchEvent(new Event(change));
          frame();
          expect(scroll).not.toHaveBeenCalled();
          expect(document.activeElement === el('other')).toBe(change === 'focus');
        });
      it('does not transfer Retry ownership to a newer background read', async () => {
        start();
        const data = { residents: [] };
        fetch.mockResolvedValueOnce({ ok: true, json: async () => data });
        await loadBaseline();
        request.resolve(fault);
        await request.promise;
        frame(); frame();
        expect(appState.currentBaseline).toBe(data);
        expect(document.activeElement).not.toBe(result());
        expect(heading).not.toHaveBeenCalled();
        expect(scroll).not.toHaveBeenCalled();
      });
      it('retains ordinary loading-status focus return outside inline Retry', async () => {
        const read = loadBaseline();
        loading().focus();
        await settle();
        await read;
        expect(heading).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(el('baseline-settings-title'));
        expect(scroll).not.toHaveBeenCalled();
      });
    });

    it.each(['cancel', 'switch', 'confirm'])('preserves dirty fields while confirming an in-place Settings reload: %s', async outcome => {
      const prompt = deferred();
      const confirm = vi.fn(() => prompt.promise);
      initSettingsState({ deps: { captureRequestContext, requestContextIsCurrent, showConfirmDialog: confirm } });
      markSettingsFormClean('enclosureBaseline');
      const original = trigger('weight'); edit('enc-dim', 'Unsaved size');
      expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      fetch.mockClear();
      const loading = loadBaseline();
      expect(original.isConnected).toBe(true); expect(fetch).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledOnce();
      if (outcome === 'switch') navigate('second');
      prompt.resolve(outcome !== 'cancel'); await loading;
      if (outcome === 'confirm') {
        expect(fetch).toHaveBeenCalledOnce(); expect(original.isConnected).toBe(false);
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
      } else {
        expect(fetch).not.toHaveBeenCalled();
        if (outcome === 'cancel') {
          expect(trigger('weight')).toBe(original); expect(el('enc-dim').value).toBe('Unsaved size');
          expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
        } else {
          expect(appState.activeTerrarium).toBe('second');
          expect(appState.baselineFormTerrarium).toBeNull();
          expect(original.isConnected).toBe(false);
        }
      }
    });

    it.each(['notes', 'weight'])('rejects a detached or superseded %s button during lazy open', async kind => {
      const button = trigger(kind);
      button.click();
      renderResidentRoster(appState.currentBaseline);
      await vi.dynamicImportSettled();
      expect(ctx.deps.fetch).not.toHaveBeenCalled();
      trigger(kind).click();
      appState.currentBaseline.context_epoch = 'b'.repeat(64);
      await vi.dynamicImportSettled();
      expect(ctx.deps.fetch).not.toHaveBeenCalled();
      trigger(kind).click();
      await vi.dynamicImportSettled();
      expect(ctx.deps.fetch).not.toHaveBeenCalled();
    });

    it('shows Retry without either roster when the read revision disagrees with the authority', async () => {
      fetch.mockResolvedValueOnce({ ...response(roster()), headers: { get: () => 'b'.repeat(64) } });
      await loadBaseline();
      expect(el('resident-roster').textContent).toContain('Retry');
      expect(document.querySelector('.resident-card')).toBeNull();
      expect(el('btn-add-resident').disabled).toBe(true);
      expect(appState.currentBaseline).toBeNull();
      await loadBaseline();
      expect(trigger('notes').dataset.residentName).toBe('gaia');
    });

    it('opens Timeline notes without a mounted Settings roster and keeps the Timeline scope', async () => {
      navigate('second');
      const button = document.createElement('button');
      button.dataset.residentNotes = 'same--id';
      button.dataset.residentName = 'Fern';
      document.body.append(button);
      ctx.deps.fetch.mockResolvedValueOnce(response(noteHistory([], { terrarium_id: 'second', resident_id: 'same--id' })));
      button.click();
      await notesReady();
      expect(el('notes-title').textContent).toBe('Notes: Fern');
      expect(ctx.deps.fetch.mock.calls[0][0]).toBe('/api/resident-notes?terrarium=second&resident_id=same--id');
    });

    it.each(['notes', 'weight', 'length'])('refuses %s history from another revision with matching IDs', async kind => {
      const stale = { terrarium_id: 'gaia', resident_id: 'same--id', context_epoch: 'b'.repeat(64) };
      if (kind === 'length') {
        trigger(kind).click(); await weightReady();
        ctx.deps.fetch.mockResolvedValueOnce(response(lengthHistory([], 'total', stale)));
        el('length-tab').click();
      } else {
        ctx.deps.fetch.mockResolvedValueOnce(response(kind === 'notes' ? noteHistory([], stale) : weightHistory([], stale)));
        trigger(kind).click();
      }
      const status = kind === 'notes' ? 'notes-load-status' : `${kind}-history-status`;
      await vi.waitFor(() => expect(el(status)?.textContent).toMatch(/refresh Settings/i));
      expect(document.querySelector(`[data-${kind}-reload]`).hidden).toBe(true);
      expect(el(kind === 'notes' ? 'notes-add' : `${kind}-save`).disabled).toBe(true);
    });

    it.each(['notes', 'weight', 'length'])('blocks an already-open %s draft after a same-enclosure roster refresh', async kind => {
      trigger(kind).click();
      if (kind === 'notes') {
        await notesReady(); el('notes-add').click(); edit('notes-text', 'Unsubmitted draft');
      } else {
        await weightReady();
        if (kind === 'length') { el('length-tab').click(); await lengthReady(); fillLength('total'); }
        else fill();
      }
      const draft = el(kind === 'notes' ? 'notes-text' : `${kind}-value`);
      const value = draft.value;
      await loadBaseline();
      ctx.deps.fetch.mockClear();
      el(kind === 'notes' ? 'notes-editor' : `${kind}-entry-form`).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(el(`${kind}-save-status`).textContent).toMatch(/refresh Settings/i));
      expect(ctx.deps.fetch).not.toHaveBeenCalled();
      expect(draft.value).toBe(value);
      expect(draft.readOnly).toBe(true); draft.focus(); expect(document.activeElement).toBe(draft);
      expect(el(`${kind}-save`).disabled).toBe(true);
    });

    it.each(['weight', 'length'])('revokes %s exports and keeps the exact draft selectable on remote changes', async kind => {
      trigger(kind).click(); await weightReady();
      if (kind === 'length') { el('length-tab').click(); await lengthReady(); fillLength('other', '007.200', '2026-01-03', 'Shell'); }
      else fill('007.200');
      edit(`${kind}-note`, 'Keep all of this');
      for (const format of ['json', 'csv']) {
        const url = new URL(el(`${kind}-export-${format}`).href);
        expect(url.searchParams.get('context_epoch')).toBe(epoch);
        expect(url.searchParams.get('format')).toBe(format);
      }
      ctx.deps.fetch.mockResolvedValueOnce(response({ context_epoch: 'b'.repeat(64) }));
      const submit = () => el(`${kind}-entry-form`).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      submit();
      await vi.waitFor(() => expect(el(`${kind}-save-status`).textContent).toMatch(/refresh Settings/i));
      for (const [id, value] of [['value', '007.200'], ['note', 'Keep all of this'], ...(kind === 'length' ? [['label','Shell']] : [])]) {
        const field = el(`${kind}-${id}`); field.focus(); field.select();
        expect(document.activeElement).toBe(field); expect(field.readOnly).toBe(true);
        expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(value);
      }
      expect(el(`${kind}-save`).disabled).toBe(true);
      expect(document.querySelector(`[data-${kind}-reload]`).hidden).toBe(true);
      expect(document.querySelector(`[data-${kind}-date-retry]`).hidden).toBe(true);
      for (const fmt of ['json', 'csv']) expect(el(`${kind}-export-${fmt}`).hasAttribute('href')).toBe(false);
      ctx.deps.fetch.mockClear(); submit(); expect(ctx.deps.fetch).not.toHaveBeenCalled();
    });

    it.each(['notes', 'weight', 'length'])('blocks stale archived %s submissions through Back, delayed load and Forward', async kind => {
      trigger(kind).click();
      if (kind === 'notes') {
        await notesReady();
        el('notes-add').click();
        edit('notes-date', '2025-01-03');
        edit('notes-text', 'Private note');
      } else {
        await weightReady();
        if (kind === 'weight') fill();
        else {
          el('length-tab').click();
          await lengthReady();
          fillLength('total');
        }
      }
      const form = el(kind === 'notes' ? 'notes-editor' : `${kind}-entry-form`);
      const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const lookup = deferred();
      if (kind !== 'notes') {
        // Navigation after Save starts, while the submitted date is still being checked.
        ctx.deps.fetch.mockReturnValueOnce(lookup.promise);
        submit();
      }
      const [lastRead, options] = ctx.deps.fetch.mock.calls.at(-1);
      expect(new URL(lastRead, 'http://localhost').searchParams.get('measured_date')).toBe(kind === 'notes' ? null : '2026-01-03');
      const reads = ctx.deps.fetch.mock.calls.length;
      expect(reads).toBe({ notes: 1, weight: 2, length: 3 }[kind]);
      for (const [url] of ctx.deps.fetch.mock.calls) {
        expect(url).toContain('terrarium=gaia');
        expect(url).toContain('resident_id=same--id');
      }
      navigate('second');
      expect(options.signal.aborted).toBe(kind !== 'notes');
      expect(el('resident-roster-archived').children).toHaveLength(0);
      expect(el('resident-roster').children).toHaveLength(0);
      const pending = deferred();
      fetch.mockReturnValueOnce(pending.promise);
      const loading = loadBaseline();
      submit();
      pending.resolve(response(roster()));
      await loading;
      expect(trigger(kind).dataset.residentName).toBe('second');
      submit();
      navigate('gaia');
      await loadBaseline();
      expect(trigger(kind).dataset.residentName).toBe('gaia');
      const measurement = { terrarium_id: 'gaia', resident_id: 'same--id', measured_date: '2026-01-03' };
      lookup.resolve(response(kind === 'length' ? lengthHistory([], 'total', measurement) : weightHistory([], measurement)));
      submit();
      await lookup.promise;
      expect(ctx.deps.fetch).toHaveBeenCalledTimes(reads);
      expect(fetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
    });

    it('uses the committed roster revision for both new actions and the next sparse Settings save', async () => {
      const next = { ...roster(), context_epoch: 'b'.repeat(64) };
      next.residents[1].name = 'Updated';
      appState.currentBaseline = next;
      renderResidentRoster(next);
      acceptCommittedRoster(epoch, next);
      trigger('notes').click();
      await notesReady();
      expect(el('notes-title').textContent).toBe('Notes: Updated');
      document.querySelector('[data-notes-close]').click();
      el('enc-door').value = 'Hinged';
      const saved = { ...next, context_epoch: 'c'.repeat(64), enclosure: { door: 'Hinged' } };
      fetch.mockResolvedValueOnce(response({ ok: true, baseline: saved }));
      await saveBaseline();
      expect(fetch).toHaveBeenLastCalledWith('/api/baseline?terrarium=gaia', expect.objectContaining({
        headers: expect.objectContaining({ 'X-Baseline-Revision': next.context_epoch }),
        body: JSON.stringify({ enclosure: { door: 'Hinged' } })
      }));
      expect(appState.currentBaseline).toEqual(saved);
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

    it.each(['pending', 'changed actor'])('requires separate verified Save after a %s check during reconciliation', async phase => {
      const previous = appState.experimentalFeatures;
      appState.experimentalFeatures = { recordCheckRequired: false, scopeChanged: false };
      try {
        const original = envelope({ ...empty, context_epoch: revision });
        const request = await editDoor(original);
        request.mockRejectedValueOnce(new Error('Lost acknowledgement'));
        await saveBaseline();
        expectEdit(request);
        const gate = Promise.withResolvers();
        request.mockReturnValueOnce(gate.promise);
        const retry = saveBaseline();
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
        appState.experimentalFeatures.recordCheckRequired = true;
        appState.experimentalFeatures.scopeChanged = phase === 'changed actor';
        gate.resolve(reply(original, revision));
        await retry;
        expect(request).toHaveBeenCalledTimes(3);
        expect(document.getElementById('enc-door').value).toBe('Hinged');
        expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);
      } finally { appState.experimentalFeatures = previous; }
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
