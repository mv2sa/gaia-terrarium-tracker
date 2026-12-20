import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderIcon } from '../../public/components.js';
import {
  HARDWARE_TYPES,
  HARDWARE_TYPE_LIST,
  CURATED_ICON_CATEGORIES,
  CURATED_ICON_CATALOG,
  CURATED_ICON_SET,
  LEGACY_CARD_IDS,
  allowedModesForType,
  createEmptyHardwareCard,
  createEmptyTimerRow,
  createEmptyTriggerRule,
  projectLegacySchedulesToHardware,
  resolvePhotoperiodIntervals,
  validateHardwareCardDraft,
  scheduleIntervalsForHardwareCard,
  hardwareTargetKey
} from '../../public/app/domain/hardware-cards.js';
import { lightingWindowMinutes, isDayBucket } from '../../public/app/domain/target-bands.js';
import { buildScheduleOverlayEventsFromPayload } from '../../public/app/features/environmental-event-overlays.js';
import { init as initSettingsState, isSettingsFormDirty, loadedBaselineForms, markSettingsFormClean } from '../../public/app/features/settings/state.js';
import {
  initHardwareCards,
  bindHardwareCards,
  syncHardwareCardsSurface,
  populateHardwareCards,
  collectHardwareCardsDraft,
  validateHardwareCardsDom,
  updateHardwareCardLinkLocks
} from '../../public/app/features/settings/hardware-cards.js';
import { initializeSmartPlugSync, syncSmartPlugSync } from '../../public/app/features/settings/smart-plug-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, '..', '..');
const SETUP_HTML = fs.readFileSync(path.join(REPO_ROOT, 'public/html/09-tab-settings-shell-setup-dashboard.html'), 'utf8');
const ENV_HTML = fs.readFileSync(path.join(REPO_ROOT, 'public/html/13-tab-settings-environment-schedules-crew.html'), 'utf8');

function extractSection(html, id) {
  const start = html.indexOf(`id="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const tagStart = html.lastIndexOf('<', start);
  const tagName = html.slice(tagStart + 1, html.indexOf(' ', tagStart));
  let depth = 0;
  const openRe = new RegExp(`<${tagName}\\b`, 'g');
  const closeRe = new RegExp(`</${tagName}>`, 'g');
  let pos = tagStart;
  while (pos < html.length) {
    openRe.lastIndex = pos;
    closeRe.lastIndex = pos;
    const nextOpen = openRe.exec(html);
    const nextClose = closeRe.exec(html);
    if (!nextClose) break;
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth += 1;
      pos = openRe.lastIndex;
    } else {
      depth -= 1;
      pos = closeRe.lastIndex;
      if (depth === 0) return html.slice(tagStart, pos);
    }
  }
  throw new Error(`Could not extract ${id}`);
}

describe('hardware-cards pure domain & icon catalog', () => {
  it('defines 8 hardware types, 41 curated icons across 6 categories, and renders every icon via renderIcon()', () => {
    expect(HARDWARE_TYPE_LIST).toEqual(['light', 'uvb', 'fan', 'mister', 'fogger', 'pump', 'heat', 'custom']);
    expect(CURATED_ICON_CATEGORIES).toHaveLength(6);
    expect(CURATED_ICON_CATALOG).toHaveLength(41);
    expect(CURATED_ICON_SET.size).toBe(41);

    for (const icon of CURATED_ICON_CATALOG) {
      const rendered = renderIcon(icon);
      expect(rendered).toContain(`data-icon="${icon}"`);
      expect(rendered.startsWith('<span ')).toBe(true);
    }
    expect(renderIcon('heat-lamp')).toContain('<svg ');
    expect(renderIcon('uv-rays')).toContain('<svg ');
    expect(renderIcon('water-pump')).toContain('<svg ');
    expect(renderIcon('drops')).toContain('<svg ');
    expect(renderIcon('misting')).toContain('<svg ');
  });

  it('enforces operating mode matrix for Phase 1 (Smart Plug Sync OFF) and Phase 2 (ON)', () => {
    expect(allowedModesForType('light', { triggersAllowed: true })).toEqual(['timer']);
    expect(allowedModesForType('uvb', { triggersAllowed: true })).toEqual(['timer']);
    expect(allowedModesForType('heat', { triggersAllowed: true })).toEqual(['timer']);
    expect(allowedModesForType('mister', { triggersAllowed: false })).toEqual(['timer']);
    expect(allowedModesForType('mister', { triggersAllowed: true })).toEqual(['timer', 'trigger', 'timer_and_trigger']);
    expect(allowedModesForType('fogger', { triggersAllowed: false })).toEqual(['timer']);
    expect(allowedModesForType('fogger', { triggersAllowed: true })).toEqual(['timer', 'trigger', 'timer_and_trigger']);
    expect(allowedModesForType('fan', { triggersAllowed: false })).toEqual(['always_on', 'timer']);
    expect(allowedModesForType('fan', { triggersAllowed: true })).toEqual(['always_on', 'timer', 'trigger', 'timer_and_trigger']);
    expect(allowedModesForType('pump', { triggersAllowed: true })).toEqual(['always_on', 'timer', 'trigger', 'timer_and_trigger']);
    expect(allowedModesForType('custom', { triggersAllowed: true })).toEqual(['always_on', 'timer', 'trigger', 'timer_and_trigger']);
  });

  it('projects legacy schedules non-destructively and resolves photoperiod intervals for target bands', () => {
    const projected = projectLegacySchedulesToHardware({
      main_lights: [{ label: 'Day', start_time: '08:00', end_time: '20:00', max_intensity_pct: 100 }],
      uvb_lights: { bulb: 'Arcadia 6%', last_changed_date: '2026-09-01', timer: [{ start_time: '10:00', end_time: '14:00' }] },
      fogger: [{ start_time: '06:00', duration_minutes: 30 }],
      mist_king: [{ start_time: '07:00', duration_seconds: 60 }],
      ventilation: { fans: 'Noctua 120mm', airflow: 'Top exhaust', timer: [] }
    });
    expect(projected.map(c => c.id)).toEqual([
      LEGACY_CARD_IDS.main_lights,
      LEGACY_CARD_IDS.uvb_lights,
      LEGACY_CARD_IDS.fogger,
      LEGACY_CARD_IDS.mist_king,
      LEGACY_CARD_IDS.ventilation
    ]);
    expect(projected[0].photoperiod_primary).toBe(true);
    expect(projected[1].uvb_last_changed_date).toBe('2026-09-01');
    expect(projected[4].mode).toBe('always_on');

    const hwBaseline = {
      schedules: { main_lights: [{ action: 'ON', start_time: '06:00', end_time: '18:00' }] },
      hardware: [
        { id: 'hw_11111111-1111-4111-8111-111111111111', type: 'light', name: 'Left', mode: 'timer', photoperiod_primary: true, timers: [{ start_time: '08:00', end_time: '12:00' }] },
        { id: 'hw_22222222-2222-4222-8222-222222222222', type: 'light', name: 'Right', mode: 'timer', photoperiod_primary: true, timers: [{ start_time: '14:00', end_time: '20:00' }] }
      ]
    };
    expect(resolvePhotoperiodIntervals(hwBaseline)).toEqual([
      { start_min: 480, end_min: 720 },
      { start_min: 840, end_min: 1200 }
    ]);
    // Finding #12: hardware photoperiod applies ONLY when hardwareCardsEnabled=true; rollback OFF uses legacy schedules
    expect(lightingWindowMinutes(hwBaseline, { hardwareCardsEnabled: true })).toEqual({ start: 480, end: 1200 });
    expect(isDayBucket(600, hwBaseline, { hardwareCardsEnabled: true })).toBe(true);
    expect(isDayBucket(780, hwBaseline, { hardwareCardsEnabled: true })).toBe(false);
    expect(isDayBucket(960, hwBaseline, { hardwareCardsEnabled: true })).toBe(true);
    expect(lightingWindowMinutes(hwBaseline)).toEqual({ start: 360, end: 1080 });
    expect(isDayBucket(420, hwBaseline)).toBe(true);
    expect(isDayBucket(780, hwBaseline)).toBe(true);
    expect(isDayBucket(1140, hwBaseline)).toBe(false);
    // Finding #1: 22:00-00:00 omits empty [0,0] post-midnight span
    const midnightLight = { hardware: [{ type: 'light', timers: [{ start_time: '22:00', end_time: '00:00' }] }] };
    expect(resolvePhotoperiodIntervals(midnightLight)).toEqual([{ start_min: 1320, end_min: 1440 }]);
    expect(isDayBucket(60, midnightLight, { hardwareCardsEnabled: true })).toBe(false);
    expect(isDayBucket(1380, midnightLight, { hardwareCardsEnabled: true })).toBe(true);

    const card = createEmptyHardwareCard('mister');
    card.name = 'Canopy Mister';
    card.timers = [createEmptyTimerRow({ id: 't_11111111-1111-4111-8111-111111111111' })];
    expect(validateHardwareCardDraft(card)).toEqual([]);
    expect(scheduleIntervalsForHardwareCard(card).ok).toBe(true);
    const triggerRule = createEmptyTriggerRule('mister', { sensorLabel: 'Canopy' });
    card.mode = 'trigger';
    card.triggers = [triggerRule];
    expect(validateHardwareCardDraft(card)).toEqual([]);

    // Exercise validation errors, overlap detection, legacy AM/PM + ON/OFF projection, and photoperiod edge cases
    expect(validateHardwareCardDraft(null)).toHaveLength(1);
    expect(validateHardwareCardDraft({
      type: 'bad', name: '', icon: 'not-real', mode: 'always_on', timers: [], triggers: []
    }).length).toBeGreaterThanOrEqual(3);
    expect(validateHardwareCardDraft({
      type: 'uvb', name: 'x'.repeat(81), icon: 'sun', mode: 'timer', uvb_last_changed_date: '2026-02-30',
      timers: [{ start_time: '08:00', end_time: '08:00' }, { start_time: 'bad', end_time: 'bad' }]
    }).length).toBeGreaterThanOrEqual(4);
    expect(validateHardwareCardDraft({ type: 'uvb', name: 'UVB', icon: 'sun', mode: 'always_on' })).toHaveLength(1);
    expect(validateHardwareCardDraft({
      type: 'mister', name: 'Mister', icon: 'misting', mode: 'timer_and_trigger',
      timers: Array.from({ length: 11 }, () => ({ start_time: '08:00', end_time: '09:00' })),
      triggers: [
        { sensor_label: '', metric: 'temperature_c', direction: 'above', threshold: 90, release_deadband: 0.1, max_duration_sec: 999, cooldown_sec: 10, max_runs_per_24h: 99 },
        { sensor_label: 'Probe', metric: 'humidity_pct', direction: 'below', threshold: 150, release_deadband: 0.5, max_duration_sec: 0, cooldown_sec: 100000, max_runs_per_24h: 0 }
      ]
    }).length).toBeGreaterThanOrEqual(8);
    expect(validateHardwareCardDraft({ type: 'fan', name: 'Fan', mode: 'trigger', triggers: [] }).length).toBe(1);

    expect(scheduleIntervalsForHardwareCard({ timers: [] })).toMatchObject({ ok: false, reason: 'empty' });
    expect(scheduleIntervalsForHardwareCard({ timers: Array.from({ length: 11 }, () => ({ start_time: '08:00', end_time: '09:00' })) })).toMatchObject({ ok: false, reason: 'limit' });
    expect(scheduleIntervalsForHardwareCard({ timers: [{ start_time: '08:00', end_time: '08:00' }] })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(scheduleIntervalsForHardwareCard({ timers: [{ start_time: '08:00', end_time: '12:00' }, { start_time: '11:00', end_time: '14:00' }] })).toMatchObject({ ok: false, reason: 'overlap' });
    expect(scheduleIntervalsForHardwareCard({ timers: [{ start_time: '22:00', end_time: '06:00' }, { start_time: '08:00', end_time: '10:00' }] }).ok).toBe(true);

    expect(projectLegacySchedulesToHardware(null)).toEqual([]);
    const legacyAmPm = projectLegacySchedulesToHardware({
      main_lights: [{ action: 'ON', time: '7:30 AM', label: 'Morning' }, { action: 'OFF', time: '7:30 PM' }],
      uvb_lights: { bulb: 'T5', timer: [{ time: '12:00 PM - 2:00 PM' }] },
      ventilation: { fans: '120mm', timer: [{ time: '12:00 AM - 1:00 AM' }] }
    });
    expect(legacyAmPm[0].timers[0]).toMatchObject({ start_time: '07:30', end_time: '19:30' });
    expect(legacyAmPm[1].timers[0]).toMatchObject({ start_time: '12:00', end_time: '14:00' });
    expect(legacyAmPm[2].timers[0]).toMatchObject({ start_time: '00:00', end_time: '01:00' });
    expect(resolvePhotoperiodIntervals({})).toBeNull();
    expect(resolvePhotoperiodIntervals({ hardware: [{ type: 'light', timers: [{ start_time: '22:00', end_time: '06:00' }] }] })).toEqual([
      { start_min: 0, end_min: 360 }, { start_min: 1320, end_min: 1440 }
    ]);

    // Trends overlay color mapping supports heat and custom roles
    const events = buildScheduleOverlayEventsFromPayload({
      window: { timezone: 'UTC' },
      events: [
        { type: 'hardware:hw_1', system_label: 'Basking', color_role: 'heat', lane: 0, starts_at: '2026-12-10T08:00:00Z', ends_at: '2026-12-10T18:00:00Z', is_duration: true },
        { type: 'hardware:hw_2', system_label: 'Custom', color_role: 'custom', lane: 1, starts_at: '2026-12-10T09:00:00Z', ends_at: '2026-12-10T10:00:00Z', is_duration: true }
      ]
    }, { activeTrendRange: '1d', resolveColor: token => `var(${token})` });
    expect(events[0].color).toBe('var(--chart-event-heat)');
    expect(events[1].color).toBe('var(--chart-event-custom)');
  });
});

describe('hardware-cards UI, icon picker keyboard/ARIA, dirty state, and Smart Plug Sync steady control', () => {
  let abortController;

  afterEach(() => {
    abortController?.abort();
    abortController = null;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  function mountDom({ hardwareCardsOn = true, smartPlugOn = false, baseline = {} } = {}) {
    abortController = new AbortController();
    document.body.innerHTML = `
      <div class="tab-pane active" id="tab-settings">
        <div class="settings-container">
          <p id="settings-dirty-status" hidden></p>
          <div class="settings-subpage-panel" id="setup-subpage-panel" hidden>${extractSection(SETUP_HTML, 'smart-plug-sync-section')}</div>
          <form id="baseline-form">
            ${extractSection(ENV_HTML, 'settings-environmental-hardware-section')}
            ${extractSection(ENV_HTML, 'settings-lighting-section')}
            ${extractSection(ENV_HTML, 'settings-water-cycles-section')}
            ${extractSection(ENV_HTML, 'settings-fans-section')}
          </form>
        </div>
      </div>
    `;
    const confirmMock = vi.fn().mockResolvedValue(true);
    const fetchMock = vi.fn();
    const ctx = {
      state: {
        activeTerrarium: 'cloud',
        baselineFormTerrarium: 'cloud',
        currentBaseline: baseline,
        evidenceEpoch: 1,
        demoModeActive: false,
        auth: { enabled: true, authenticated: true, role: 'owner', userId: 'owner-1' },
        experimentalFeatures: {
          authorityVerified: true,
          suspended: false,
          needsRefresh: false,
          identity: JSON.stringify([true, true, 'owner', 'owner-1', false]),
          features: {
            keeper_ai: false,
            blue_whale: false,
            hardware_cards: hardwareCardsOn,
            smart_plug_sync: smartPlugOn
          }
        }
      },
      deps: {
        document,
        window,
        fetch: fetchMock,
        showConfirmDialog: confirmMock,
        hasPendingSettingsWrite: () => false,
        switchSettingsSubPage: vi.fn().mockResolvedValue(true)
      },
      actions: {}
    };
    initSettingsState(ctx);
    initHardwareCards(ctx);
    bindHardwareCards(ctx, { signal: abortController.signal });
    markSettingsFormClean('enclosureBaseline');
    return { ctx, confirmMock, fetchMock };
  }

  it.each(['enclosure', 'account', 'revision', 'replacement', 'feature'])('retires a manual setup confirmation on %s change', async change => {
    const baseline = { schedules: { mist_king: [{ time: '9am', duration: '20 seconds', desc: 'Mist' }] } };
    const { ctx, confirmMock, fetchMock } = mountDom({ baseline });
    const form = document.getElementById('baseline-form');
    const loaded = { terrarium: 'cloud', saved: baseline, revision: 'a'.repeat(64) };
    loadedBaselineForms.set(form, loaded);
    syncHardwareCardsSurface(ctx);
    const start = document.getElementById('hardware-cards-start-empty');
    const decision = Promise.withResolvers();
    confirmMock.mockReturnValueOnce(decision.promise);
    expect(start.hidden).toBe(false);
    start.click();
    start.click();
    expect(confirmMock).toHaveBeenCalledOnce();
    if (change === 'enclosure') ctx.state.activeTerrarium = 'fern';
    if (change === 'account') ctx.state.auth.userId = 'new-owner';
    if (change === 'revision') loaded.revision = 'b'.repeat(64);
    if (change === 'replacement') loadedBaselineForms.set(form, { ...loaded });
    if (change === 'feature') ctx.state.experimentalFeatures.features.hardware_cards = false;
    decision.resolve(true);
    await decision.promise;
    await Promise.resolve();
    expect(document.getElementById('btn-add-hardware-card').disabled).toBe(true);
    expect(document.getElementById('hardware-cards-review').hidden).toBe(true);
    expect(document.querySelectorAll('[data-hw-card]')).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('hides legacy schedule sections when ON, supports CRUD, keyboard icon picker, validation, and dirty tracking', async () => {
    const { ctx, confirmMock } = mountDom({
      hardwareCardsOn: true,
      smartPlugOn: false,
      baseline: {
        schedules: {
          main_lights: [{ label: 'Daylight', start_time: '08:00', end_time: '20:00', max_intensity_pct: 100 }]
        }
      }
    });

    syncHardwareCardsSurface(ctx);
    expect(document.getElementById('settings-environmental-hardware-section').hidden).toBe(false);
    expect(document.getElementById('settings-lighting-section').hidden).toBe(true);
    expect(document.getElementById('settings-water-cycles-section').hidden).toBe(true);
    expect(document.getElementById('settings-fans-section').hidden).toBe(true);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(false);
    expect(document.getElementById('hardware-cards-projection-notice').hidden).toBe(false);

    // Light card uses static mode label (no 1-option dropdown) and zero Max % inputs
    const projectedCard = document.querySelector('[data-hw-card]');
    expect(projectedCard.querySelector('select[data-hw-field="mode"]')).toBeNull();
    expect(projectedCard.querySelector('.env-hardware-mode-value').textContent).toBe('Timer');
    expect(projectedCard.querySelector('.input-max-intensity')).toBeNull();

    // Open Add hardware picker and create a Heat card
    document.getElementById('btn-add-hardware-card').click();
    const picker = document.getElementById('hardware-card-type-picker');
    expect(picker.hidden).toBe(false);
    expect(picker.querySelectorAll('[data-hw-action="create-card"]')).toHaveLength(8);
    picker.querySelector('[data-hw-type="heat"]').click();
    expect(picker.hidden).toBe(true);
    expect(document.querySelectorAll('[data-hw-card]')).toHaveLength(2);
    expect(isSettingsFormDirty('enclosureBaseline')).toBe(true);

    const heatCard = document.querySelectorAll('[data-hw-card]')[1];
    expect(heatCard.querySelector('.env-hardware-safety-callout').textContent).toContain('External thermostat required');
    // Missing name fails validation
    expect(validateHardwareCardsDom().some(i => i.message.includes('Heat / Basking'))).toBe(true);
    heatCard.querySelector('[data-hw-field="name"]').value = 'Basking Halogen';
    expect(validateHardwareCardsDom()).toEqual([]);

    // Keyboard-accessible grouped 41-icon radiogroup picker
    const iconBtn = heatCard.querySelector('[data-hw-action="toggle-icon-picker"]');
    iconBtn.click();
    const popover = heatCard.querySelector('.env-hardware-icon-popover');
    expect(popover.hidden).toBe(false);
    expect(popover.getAttribute('role')).toBe('radiogroup');
    const radios = popover.querySelectorAll('[role="radio"]');
    expect(radios).toHaveLength(41);
    radios[0].focus();
    radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(radios[1]);
    radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement).toBe(radios[40]);
    popover.querySelector('[data-hw-icon="flame"]').click();
    expect(popover.hidden).toBe(true);
    expect(heatCard.querySelector('[data-hw-field="icon"]').value).toBe('flame');

    // Collect draft produces canonical hardware[] without Max %
    const draft = collectHardwareCardsDraft();
    expect(draft).toHaveLength(2);
    expect(draft[1]).toMatchObject({ type: 'heat', name: 'Basking Halogen', icon: 'flame', mode: 'timer' });

    // Linked lock disables remove and mode changes
    updateHardwareCardLinkLocks([hardwareTargetKey(heatCard.dataset.hwId)]);
    expect(heatCard.querySelector('[data-hw-action="remove-card"]').disabled).toBe(true);
    expect(heatCard.querySelector('[data-hw-lock-note]').hidden).toBe(false);

    // Unlock and remove with showConfirmDialog
    updateHardwareCardLinkLocks([]);
    heatCard.querySelector('[data-hw-action="remove-card"]').click();
    await vi.waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.querySelectorAll('[data-hw-card]')).toHaveLength(1));

    // Flipping hardware_cards OFF restores legacy sections cleanly
    ctx.state.experimentalFeatures.features.hardware_cards = false;
    syncHardwareCardsSurface(ctx);
    expect(document.getElementById('settings-environmental-hardware-section').hidden).toBe(true);
    expect(document.getElementById('settings-lighting-section').hidden).toBe(false);
  });

  it('unlocks Phase 2 triggers and Always On permanent On/Off PATCH switch only when Smart Plug Sync is ON and linked', async () => {
    const fanCard = {
      id: 'hw_22222222-2222-4222-8222-222222222222',
      type: 'fan',
      name: 'Exhaust Fan',
      icon: 'fan',
      description: 'Noctua 120mm',
      mode: 'always_on',
      timers: [],
      triggers: []
    };
    const { ctx, fetchMock } = mountDom({
      hardwareCardsOn: true,
      smartPlugOn: true,
      baseline: { hardware: [fanCard] }
    });
    const steadySnapshot = {
      available: true,
      timezone: 'UTC',
      plugs: [{ id: 'p1', name: 'Fan Plug', model: 'S4PL-00116US' }],
      bindings: [{
        id: 'b1',
        terrariumId: 'cloud',
        target: hardwareTargetKey(fanCard.id),
        plugId: 'p1',
        status: 'synced',
        kind: 'steady',
        desiredOutput: false,
        output: false
      }]
    };
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => steadySnapshot })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          ...steadySnapshot,
          bindings: [{ ...steadySnapshot.bindings[0], status: 'pending', desiredOutput: true, output: undefined }]
        })
      });

    document.getElementById('smart-plug-sync-section').hidden = true;
    initializeSmartPlugSync(ctx, { signal: abortController.signal });
    populateHardwareCards(ctx.state.currentBaseline);
    syncHardwareCardsSurface(ctx);
    syncSmartPlugSync(ctx);

    const modeSelect = document.querySelector('select[data-hw-field="mode"]');
    await vi.waitFor(() => expect(modeSelect.disabled).toBe(true));
    expect(Array.from(modeSelect.options).map(o => o.value)).toEqual(['always_on', 'timer', 'trigger', 'timer_and_trigger']);

    // Permanent relay switch is visible for linked Always On card and sends PATCH /api/smart-plug-sync/binding
    const steadyWrap = document.querySelector('[data-plug-steady-control]');
    expect(steadyWrap.hidden).toBe(false);
    expect(steadyWrap.querySelector('[data-plug-steady-summary]').textContent).toContain('Verified Off on the plug');
    const steadyToggle = steadyWrap.querySelector('[data-plug-steady-toggle]');
    expect(steadyToggle.dataset.dirtyIgnore).toBe('true');
    expect(steadyToggle.dataset.draftPolicy).toBe('ignore');
    steadyToggle.checked = true;
    steadyToggle.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe('/api/smart-plug-sync/binding?terrarium=cloud');
    expect(fetchMock.mock.calls[1][1].method).toBe('PATCH');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      target: hardwareTargetKey(fanCard.id),
      bindingId: 'b1',
      output: true
    });
  });

  it('exercises timer CRUD, trigger mode CRUD/validation, icon picker Escape/Home/ArrowLeft, and trigger-linked Smart Plug Sync views', async () => {
    const trigRule = {
      id: 'tr_11111111-1111-4111-8111-111111111111',
      sensor_label: 'Canopy Upper',
      metric: 'humidity_pct',
      direction: 'below',
      threshold: 65,
      release_deadband: 5,
      max_duration_sec: 120,
      cooldown_sec: 900,
      max_runs_per_24h: 8,
      max_stale_sec: 600
    };
    const misterCard = {
      id: 'hw_33333333-3333-4333-8333-333333333333',
      type: 'mister',
      name: 'Canopy Mister',
      icon: 'misting',
      description: 'MistKing dual nozzles',
      mode: 'timer_and_trigger',
      trigger_precedence: 'window_gated',
      timers: [{ id: 't_33333333-3333-4333-8333-333333333333', label: 'Day', start_time: '07:00', end_time: '21:00', chart_visible: true }],
      triggers: [trigRule]
    };
    const uvbCard = {
      id: 'hw_44444444-4444-4444-8444-444444444444',
      type: 'uvb',
      name: 'T5 UVB',
      icon: 'sun',
      description: '6% UVB',
      mode: 'timer',
      uvb_last_changed_date: '2026-09-15',
      timers: [{ id: 't_44444444-4444-4444-8444-444444444444', label: 'Midday', start_time: '10:00', end_time: '15:00', chart_visible: true }],
      triggers: []
    };
    const { ctx, fetchMock } = mountDom({
      hardwareCardsOn: true,
      smartPlugOn: true,
      baseline: { hardware: [misterCard, uvbCard] }
    });
    const hybridSnap = {
      available: true,
      timezone: 'UTC',
      plugs: [
        { id: 'p1', name: 'Mister Plug', model: 'S4PL-00116US' },
        { id: 'p2', name: 'Spare Plug', model: 'S4PL-00116US' }
      ],
      bindings: [{
        id: 'b-mister',
        terrariumId: 'cloud',
        target: hardwareTargetKey(misterCard.id),
        plugId: 'p1',
        status: 'synced',
        kind: 'timer_and_trigger',
        triggerState: { activeRuleId: null, activeUntilMs: null, runs24hCount: 2, inhibitedReason: 'telemetry-stale' }
      }]
    };
    fetchMock.mockResolvedValue({ ok: true, json: async () => hybridSnap });
    initializeSmartPlugSync(ctx, { signal: abortController.signal });
    populateHardwareCards(ctx.state.currentBaseline);
    syncHardwareCardsSurface(ctx);
    syncSmartPlugSync(ctx);

    await vi.waitFor(() => {
      const detail = document.querySelector(`[data-hw-id="${misterCard.id}"] [data-plug-status-detail]`);
      expect(detail?.textContent).toContain('Sensor reading stale');
    });

    // Add & remove timers + add & remove trigger rules on a newly added fan card
    document.getElementById('btn-add-hardware-card').click();
    document.querySelector('[data-hw-action="close-add-picker"]').click();
    expect(document.getElementById('hardware-card-type-picker').hidden).toBe(true);
    document.getElementById('btn-add-hardware-card').click();
    document.querySelector('[data-hw-type="fan"]').click();

    const newFan = document.querySelectorAll('[data-hw-card]')[2];
    newFan.querySelector('[data-hw-field="name"]').value = 'Top Exhaust';
    // Icon picker ArrowLeft, Home, Escape, Close button
    const triggerBtn = newFan.querySelector('[data-hw-action="toggle-icon-picker"]');
    triggerBtn.click();
    const pop = newFan.querySelector('.env-hardware-icon-popover');
    const radios = pop.querySelectorAll('[role="radio"]');
    radios[2].focus();
    radios[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    expect(document.activeElement).toBe(radios[1]);
    radios[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(document.activeElement).toBe(radios[0]);
    radios[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(pop.hidden).toBe(true);
    triggerBtn.click();
    pop.querySelector('[data-hw-action="close-icon-picker"]').click();
    expect(pop.hidden).toBe(true);

    // Switch mode to timer -> add & remove timer row -> switch to timer_and_trigger -> add & remove trigger rule
    const modeSel = newFan.querySelector('select[data-hw-field="mode"]');
    modeSel.value = 'timer';
    modeSel.dispatchEvent(new Event('change', { bubbles: true }));
    newFan.querySelector('[data-hw-action="add-timer"]').click();
    expect(newFan.querySelectorAll('[data-hw-timer-row]')).toHaveLength(2);
    newFan.querySelector('[data-hw-action="remove-timer"]').click();
    expect(newFan.querySelectorAll('[data-hw-timer-row]')).toHaveLength(1);

    // Invalid identical timer times caught by validateHardwareCardsDom
    newFan.querySelector('[data-hw-timer-field="start_time"]').value = '09:00';
    newFan.querySelector('[data-hw-timer-field="end_time"]').value = '09:00';
    expect(validateHardwareCardsDom().some(i => i.message.includes('End time must differ'))).toBe(true);
    newFan.querySelector('[data-hw-timer-field="end_time"]').value = '17:00';

    modeSel.value = 'timer_and_trigger';
    modeSel.dispatchEvent(new Event('change', { bubbles: true }));
    expect(newFan.querySelector('[data-hw-triggers-section]').hidden).toBe(false);
    expect(newFan.querySelector('[data-hw-precedence-wrap]').hidden).toBe(false);
    newFan.querySelector('[data-hw-action="add-trigger"]').click();
    expect(newFan.querySelectorAll('[data-hw-trigger-row]')).toHaveLength(2);
    // Validate trigger errors (missing sensor label, out-of-range threshold/deadband/duration/cooldown/cap)
    const row0 = newFan.querySelector('[data-hw-trigger-row]');
    row0.querySelector('[data-hw-trigger-field="sensor_label"]').value = '';
    row0.querySelector('[data-hw-trigger-field="threshold"]').value = '999';
    row0.querySelector('[data-hw-trigger-field="release_deadband"]').value = '0.01';
    row0.querySelector('[data-hw-trigger-field="max_duration_sec"]').value = '0';
    row0.querySelector('[data-hw-trigger-field="cooldown_sec"]').value = '5';
    row0.querySelector('[data-hw-trigger-field="max_runs_per_24h"]').value = '0';
    expect(validateHardwareCardsDom().length).toBeGreaterThanOrEqual(6);

    row0.querySelector('[data-hw-action="remove-trigger"]').click();
    expect(newFan.querySelectorAll('[data-hw-trigger-row]')).toHaveLength(1);
    const remaining = newFan.querySelector('[data-hw-trigger-row]');
    remaining.querySelector('[data-hw-trigger-field="sensor_label"]').value = 'Upper Probe';
    expect(validateHardwareCardsDom()).toEqual([]);

    const draft = collectHardwareCardsDraft();
    expect(draft[0]).toMatchObject({ mode: 'timer_and_trigger', trigger_precedence: 'window_gated' });
    expect(draft[1]).toMatchObject({ type: 'uvb', uvb_last_changed_date: '2026-09-15' });
    expect(draft[2].triggers[0].sensor_label).toBe('Upper Probe');
  });

  it('preserves unsaved hardware-card drafts across transient UNKNOWN focus revalidation and clears on terrarium/identity change', () => {
    const savedCard = {
      id: 'hw_77777777-7777-4777-8777-777777777777',
      type: 'light',
      name: 'Saved Canopy LED',
      icon: 'lightbulb',
      description: 'Saved notes',
      mode: 'timer',
      photoperiod_primary: true,
      timers: [{ id: 't_77777777-7777-4777-8777-777777777777', label: 'Day', start_time: '08:00', end_time: '20:00', chart_visible: true }],
      triggers: []
    };
    const { ctx } = mountDom({
      hardwareCardsOn: true,
      smartPlugOn: false,
      baseline: { hardware: [savedCard] }
    });
    populateHardwareCards(ctx.state.currentBaseline);
    syncHardwareCardsSurface(ctx);

    // Keeper edits existing card and adds an unsaved card
    const nameInput = document.querySelector(`[data-hw-id="${savedCard.id}"] [data-hw-field="name"]`);
    nameInput.value = 'Unsaved Canopy LED Draft';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('btn-add-hardware-card').click();
    document.querySelector('[data-hw-type="heat"]').click();
    expect(document.querySelectorAll('[data-hw-card]')).toHaveLength(2);

    // Focus return sets experimental features transiently to UNKNOWN (null), then resolves back to true
    ctx.state.experimentalFeatures.features.hardware_cards = null;
    syncHardwareCardsSurface(ctx);
    expect(document.getElementById('settings-environmental-hardware-section').hidden).toBe(true);

    ctx.state.experimentalFeatures.features.hardware_cards = true;
    syncHardwareCardsSurface(ctx);
    expect(document.getElementById('settings-environmental-hardware-section').hidden).toBe(false);
    const preserved = collectHardwareCardsDraft();
    expect(preserved).toHaveLength(2);
    expect(preserved[0].name).toBe('Unsaved Canopy LED Draft');
    expect(preserved[1].type).toBe('heat');

    // Switching terrarium clears the prior terrarium's draft and repopulates from the new terrarium baseline
    ctx.state.activeTerrarium = 'meadow';
    ctx.state.baselineFormTerrarium = 'meadow';
    ctx.state.currentBaseline = { hardware: [] };
    syncHardwareCardsSurface(ctx);
    expect(collectHardwareCardsDraft()).toEqual([]);
  });
});
