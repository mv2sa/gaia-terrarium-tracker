'use strict';

const { test, expect } = require('./smoke-server-fixture');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { mergeSettingsFields } = require('../../lib/baseline-settings');
const { validateAndNormalizeHardwareCards } = require('../../lib/hardware-cards');

const ownerStatus = { enabled: true, authenticated: true, user: { id: 'synthetic-owner', role: 'owner' } };
const envUrl = '/?tab=tab-settings&settings=environmental-setup&section=settings-environmental-hardware-section';
const setupUrl = '/?tab=tab-settings&settings=setup-hardware&section=experimental-features-section';

async function setupHardwareCardsBrowser(page, { smartPlugOn = false, hardwareCardsOn = true } = {}) {
  const state = {
    hardwareCardsOn,
    smartPlugOn,
    patches: [],
    plugChanges: [],
    savedBaseline: {
      primary_resident_id: 'resident',
      resident: { id: 'resident', name: 'Fern', species: 'Abronia graminea', active: true },
      residents: [{ id: 'resident', name: 'Fern', species: 'Abronia graminea', active: true }],
      schedules: {
        main_lights: [{ id: 'main-1', label: 'Daylight LED', start_time: '08:00', end_time: '20:00', action: 'ON', max_intensity_pct: 100, timing_mode: 'wall_clock_end' }],
        uvb_lights: { bulb: 'Arcadia 6% T5', last_changed_date: '2026-08-01', timer: [{ id: 'uvb-1', label: 'Midday UV', start_time: '10:00', end_time: '16:00', action: 'ON', max_intensity_pct: 100, timing_mode: 'wall_clock_end' }] },
        ventilation: { fans: 'Noctua 120mm', airflow: 'Rear exhaust', timer: [] }
      }
    },
    plugs: [{ id: 'plug-1', name: 'Bench Fan Plug', model: 'S4PL-00116US' }],
    bindings: []
  };
  const logs = await setupGhostEditsFixture(page, { baseline: state.savedBaseline, authStatus: ownerStatus });
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  await page.route(url => url.pathname === '/api/experimental-features', async route => {
    const req = route.request();
    if (req.method() === 'PUT') {
      const { feature, enabled } = req.postDataJSON();
      if (feature === 'hardware_cards') state.hardwareCardsOn = enabled;
      if (feature === 'smart_plug_sync') state.smartPlugOn = enabled;
    }
    return route.fulfill({
      json: {
        features: {
          keeper_ai: false,
          blue_whale: false,
          ...(state.hardwareCardsOn ? { hardware_cards: true } : {}),
          ...(state.smartPlugOn ? { smart_plug_sync: true } : {})
        }
      }
    });
  });
  await page.route(url => url.pathname === '/api/baseline', async route => {
    const req = route.request();
    const headers = { 'X-Baseline-Revision': contextEpoch(state.savedBaseline) };
    if (state.collapsedLighting && !state.savedBaseline.hardware) headers['X-Baseline-Hardware-Import'] = 'lighting-transitions';
    if (req.method() === 'POST') {
      expect(req.headers()['x-baseline-revision']).toBe(headers['X-Baseline-Revision']);
      const patch = req.postDataJSON();
      state.patches.push(patch);
      const saved = { ...state.savedBaseline, ...patch, ...mergeSettingsFields(state.savedBaseline, patch, {}) };
      if (patch.hardware) {
        expect(Object.keys(patch)).toEqual(['hardware']);
        saved.hardware = validateAndNormalizeHardwareCards(patch.hardware);
        expect(saved).toEqual({ ...state.savedBaseline, hardware: patch.hardware });
      }
      // Feature flags may finish loading after the baseline. Regardless of timing,
      // applying the actual sparse write must preserve the entire legacy schedule.
      state.savedBaseline = saved;
      return route.fulfill({ headers: { 'X-Baseline-Revision': contextEpoch(state.savedBaseline) },
        json: { ok: true, baseline: state.savedBaseline, baseline_markdown_status: 'current' } });
    }
    return route.fulfill({ headers, json: state.savedBaseline });
  });
  await page.route(url => url.pathname.startsWith('/api/smart-plug-sync'), async route => {
    const req = route.request();
    if (req.method() !== 'GET') state.plugChanges.push(req.method());
    if (req.method() === 'PATCH') {
      if (state.holdChange) await state.holdChange;
      if (state.failChange) return route.fulfill({ status: 503, json: {} });
      const { bindingId, output } = req.postDataJSON();
      state.bindings = state.bindings.map(b => b.id === bindingId ? { ...b, desiredOutput: output, output, status: 'synced' } : b);
    }
    return route.fulfill({ json: { available: true, timezone: 'UTC', plugs: state.plugs, bindings: state.bindings } });
  });
  return { state, logs };
}

const pulse = { id: 'pulse', start_time: '23:59', end_time: '23:59', timing_mode: 'duration',
  duration_minutes: 0.5, desc: 'Brief mist', chart_visible: false, action: 'run' };

for (const cards of [false, true]) {
  test(`Short mist stays exact on an unrelated save (cards ${cards})`, async ({ page }) => {
    const { state } = await setupHardwareCardsBrowser(page, { hardwareCardsOn: cards });
    state.savedBaseline.schedules.mist_king = [pulse];
    const original = structuredClone(state.savedBaseline.schedules);
    await page.goto(cards ? envUrl : envUrl.replace('environmental-hardware', 'water-cycles'));
    if (cards) {
      await expect(page.locator('#hardware-cards-projection-notice')).toContainText(/Cannot import Rain \/ Mister, row 1: .*duration/);
      await expect(page.locator('#btn-add-hardware-card')).toBeDisabled();
      await page.locator('#settings-environmental-hardware-section').screenshot({ path: test.info().outputPath('blocked-import.png'), animations: 'disabled' });
    } else {
      await expect(page.locator('#table-mist-king .schedule-preview')).toContainText('30 sec');
      await expect(page.locator('#table-mist-king .schedule-preview')).toContainText('Hidden');
      await expect(page.locator('#table-mist-king .input-end')).toHaveValue('23:59:30');
      const table = page.locator('#table-mist-king');
      await expect(table).toBeVisible();
      for (const [width, zoom] of [[390, 100], [320, 200]]) {
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate(pct => { document.documentElement.style.fontSize = `${pct}%`; }, zoom);
        await expect.poll(() => table.evaluate(el => [...el.querySelectorAll('tbody input, .schedule-preview, button')]
          .every(node => node.getBoundingClientRect().left >= 0 && node.getBoundingClientRect().right <= innerWidth))).toBe(true);
        await expect(table.getByLabel('End', { exact: true })).toHaveValue('23:59:30');
        await expect(table.locator('.schedule-preview')).toBeVisible();
        expect(await table.evaluate(el => el.closest('.sub-section').scrollWidth - el.closest('.sub-section').clientWidth)).toBeLessThanOrEqual(1);
      }
      await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await page.getByRole('button', { name: 'Environment Targets', exact: true }).click();
    await page.locator('#target-humidity-min').fill('50');
    await page.locator('#target-humidity-max').fill('75');
    await page.locator('#btn-save-baseline').click();
    await expect(page.locator('#settings-dirty-status')).toBeHidden();
    expect(state.patches.map(Object.keys)).toEqual([['environment_targets']]);
    expect(state.savedBaseline.schedules).toEqual(original);
    expect(state.savedBaseline.hardware).toBeUndefined();
  });
}

test('No partial or zero-intensity plan can become a linkable preview', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
  const [row] = state.savedBaseline.schedules.main_lights;
  for (const rows of [Array.from({ length: 11 }, (_, n) => ({ ...row, id: `cycle-${n}` })), [{ ...row, max_intensity_pct: 0 }]]) {
    state.savedBaseline.schedules.main_lights = rows;
    await page.goto(envUrl);
    await expect(page.locator('#hardware-cards-projection-notice')).toContainText('Cannot import');
    await expect(page.locator('[data-hw-card]')).toHaveCount(0);
    await expect(page.locator('#btn-add-hardware-card')).toBeDisabled();
  }
  expect(state.patches).toEqual([]);
});

for (const reason of ['short pulse', 'collapsed lighting']) {
  test(`Separate manual setup preserves originals and requires final review: ${reason}`, async ({ page }, info) => {
    const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: reason === 'short pulse' });
    state.collapsedLighting = reason === 'collapsed lighting';
    if (!state.collapsedLighting) state.savedBaseline.schedules.mist_king = [pulse];
    const original = structuredClone(state.savedBaseline.schedules);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(envUrl);
    const section = page.locator('#settings-environmental-hardware-section');
    const start = section.getByRole('button', { name: 'Start with empty cards' });
    const add = section.locator('#btn-add-hardware-card');
    const review = section.locator('#hardware-cards-reviewed');
    const notice = section.locator('#hardware-cards-projection-notice');
    await expect(notice).toContainText('Cannot import');
    await expect(start).toBeVisible();
    await start.click();
    const dialog = page.getByRole('dialog', { name: 'Set up hardware separately?' });
    await expect(dialog).toContainText('example-treebark');
    await expect(dialog).toContainText('original schedules');
    await expect(dialog).toContainText('No plugs will be linked');
    await dialog.screenshot({ path: info.outputPath('manual-dialog.png'), animations: 'disabled' });
    await page.setViewportSize({ width: 320, height: 844 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(start).toBeFocused();
    await expect(add).toBeDisabled();
    expect(await section.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await page.setViewportSize({ width: 390, height: 844 });
    await start.press('Enter');
    await dialog.getByRole('button', { name: 'Start with empty cards' }).click();
    await expect(add).toBeFocused();
    await expect(notice).toContainText('Only the cards you save');
    await expect(review).toBeHidden();
    await expect(section.locator('[data-hw-card]')).toHaveCount(0);
    await section.screenshot({ path: info.outputPath('manual-empty.png'), animations: 'disabled' });
    await add.click();
    await section.locator('#hardware-card-type-picker [data-hw-type="fan"]').click();
    const name = section.locator('[data-hw-field="name"]');
    await name.fill('Separate fan');
    await expect(review).toBeVisible();
    await expect(review).not.toBeChecked();
    await page.locator('#btn-save-baseline').click();
    await expect(page.locator('#baseline-validation-error')).toContainText('Review and confirm');
    await review.check();
    await name.fill('Reviewed fan');
    await expect(review).not.toBeChecked();
    expect(state.patches).toEqual([]);
    await review.check();
    await page.locator('#btn-save-baseline').click();
    await expect(review).toBeHidden();
    await expect(notice).toBeHidden();
    expect(state.patches).toHaveLength(1);
    expect(state.savedBaseline.hardware.map(card => card.name)).toEqual(['Reviewed fan']);
    expect(state.savedBaseline.schedules).toEqual(original);
    await page.reload();
    await expect(name).toHaveValue('Reviewed fan');
    await expect(start).toBeHidden();
    state.hardwareCardsOn = false;
    await page.goto(envUrl.replace('environmental-hardware', state.collapsedLighting ? 'lighting' : 'water-cycles'));
    const originalEnd = state.collapsedLighting ? '#table-main-lights .input-end' : '#table-mist-king .input-end';
    await expect(page.locator(originalEnd)).toHaveValue(state.collapsedLighting ? '20:00' : '23:59:30');
    expect(state.plugChanges).toEqual([]);
  });
}

test('A reviewed midnight schedule can be accepted without fabricating an edit', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page);
  state.savedBaseline.schedules.main_lights[0].end_time = '00:00';
  state.savedBaseline.schedules.main_lights[0].chart_visible = false;
  const original = structuredClone(state.savedBaseline.schedules);
  await page.goto(envUrl);
  const review = page.locator('#hardware-cards-reviewed');
  await expect(review).toBeVisible();
  await expect(review).not.toBeChecked();
  await review.check();
  await page.locator('#btn-save-baseline').click();
  await expect(review).toBeHidden();
  expect(state.savedBaseline.schedules).toEqual(original);
  expect(state.patches[0].hardware[0].timers[0]).toMatchObject({ start_time: '08:00', end_time: '00:00', chart_visible: false });
});

test('An edited name survives a feature change and cannot disappear in a legacy save', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page);
  await page.goto(envUrl);
  const name = page.locator('[data-hw-field="name"]').first();
  await name.fill('Upper light');
  state.hardwareCardsOn = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#settings-lighting-section')).toBeVisible();
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#baseline-validation-error')).toContainText('Hardware edits are hidden');
  expect(state.patches).toEqual([]);
  state.hardwareCardsOn = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(name).toBeVisible();
  await expect(name).toHaveValue('Upper light');
});

test('A partially entered legacy timer stays protected when hardware cards appear', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { hardwareCardsOn: false });
  await page.goto(envUrl.replace('environmental-hardware', 'lighting'));
  await page.locator('[data-schedule-add="table-main-lights"]').click();
  const name = page.locator('#table-main-lights .input-label').last();
  await name.fill('New evening timer');
  state.hardwareCardsOn = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#settings-environmental-hardware-section')).toBeVisible();
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#baseline-validation-error')).toContainText('Schedule edits are hidden');
  expect(state.patches).toEqual([]);
  await expect(name).toHaveValue('New evening timer');
});

test('Draft name and blank threshold survive a focus recheck; a real zero saves', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
  state.savedBaseline.hardware = [];
  await page.goto(envUrl);
  await page.locator('#btn-add-hardware-card').click();
  await page.locator('#hardware-card-type-picker [data-hw-type="fan"]').click();
  const card = page.locator('[data-hw-card]');
  await card.locator('select[data-hw-field="mode"]').selectOption('trigger');
  await card.locator('[data-hw-trigger-field="sensor_label"]').fill('Upper');
  const threshold = card.locator('[data-hw-trigger-field="threshold"]');
  await threshold.fill('');
  const name = card.locator('[data-hw-field="name"]');
  await name.fill('Bench fan');
  const rechecked = page.waitForResponse(res => new URL(res.url()).pathname === '/api/experimental-features');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await rechecked;
  await expect(name).toBeVisible();
  await expect(name).toHaveValue('Bench fan');
  await expect(threshold).toHaveValue('');
  await page.locator('#btn-save-baseline').click();
  await expect(threshold).toHaveAttribute('aria-invalid', 'true');
  expect(state.patches).toEqual([]);
  await threshold.fill('0');
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.savedBaseline.hardware[0].triggers[0].threshold).toBe(0);
  await threshold.fill('');
  await expect(card.locator('[data-plug-toggle]')).toHaveAttribute('aria-disabled', 'true');
});

test('a plug feature change cannot silently save a hidden trigger draft', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
  state.savedBaseline.hardware = [];
  await page.goto(envUrl);
  await page.locator('#btn-add-hardware-card').click();
  await page.locator('#hardware-card-type-picker [data-hw-type="fan"]').click();
  const card = page.locator('[data-hw-card]');
  await card.locator('select[data-hw-field="mode"]').selectOption('trigger');
  await card.locator('[data-hw-trigger-field="sensor_label"]').fill('Upper');
  const threshold = card.locator('[data-hw-trigger-field="threshold"]');
  await threshold.fill('55');
  await card.locator('[data-hw-field="name"]').fill('Bench fan');
  const recheck = async enabled => {
    state.smartPlugOn = enabled;
    const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/experimental-features');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await response;
    await expect(card).toBeVisible();
  };
  await recheck(false);
  await expect(threshold).toBeHidden();
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#toast-container .toast')).toBeVisible();
  expect(state.patches).toEqual([]);
  await expect(page.locator('#baseline-validation-error')).toContainText('Trigger edits are hidden');
  await recheck(true);
  await expect(threshold).toBeVisible();
  await expect(threshold).toHaveValue('55');
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.patches).toHaveLength(1);
  expect(state.savedBaseline.hardware[0].triggers[0].threshold).toBe(55);
  await threshold.fill('');
  await recheck(false);
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#baseline-validation-error')).toContainText('Trigger edits are hidden');
  expect(state.patches).toHaveLength(1);
  await recheck(true);
  await expect(threshold).toHaveValue('');
  await threshold.fill('55');
  await recheck(false);
  await card.locator('[data-hw-field="name"]').fill('Renamed bench fan');
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.patches).toHaveLength(2);
  expect(state.savedBaseline.hardware[0].triggers).toEqual(state.patches[0].hardware[0].triggers);
});

for (const smartPlugOn of [false, true]) {
  test(`Renaming a sibling preserves inactive timers and triggers (plug sync ${smartPlugOn})`, async ({ page }) => {
    const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn });
    const card = { type: 'fan', icon: 'fan', name: 'Example fan', mode: 'always_on', timers: [], triggers: [] };
    const timers = [{ id: 't_12345678', label: 'Morning', start_time: '08:00', end_time: '08:30', chart_visible: false }];
    const triggers = [{ id: 'tr_12345678', sensor_label: 'Upper', metric: 'temperature_c', direction: 'above',
      threshold: 0, release_deadband: 1, max_duration_sec: 45, cooldown_sec: 600, max_runs_per_24h: 4, max_stale_sec: 120 }];
    const saved = validateAndNormalizeHardwareCards([
      { ...card, id: 'hw_11111111', name: 'Rename me' },
      { ...card, id: 'hw_22222222', timers, triggers, trigger_precedence: 'timer_plus_override' },
      { ...card, id: 'hw_33333333', name: 'Timer', mode: 'timer', timers, triggers },
      { ...card, id: 'hw_44444444', name: 'Trigger', mode: 'trigger', timers, triggers }
    ]);
    state.savedBaseline.hardware = saved;
    await page.goto(envUrl);
    await page.locator('[data-hw-id="hw_11111111"] [data-hw-field="name"]').fill('Renamed');
    await page.locator('#btn-save-baseline').click();
    await expect(page.locator('#settings-dirty-status')).toBeHidden();
    expect(state.patches).toHaveLength(1);
    expect(state.savedBaseline.hardware).toEqual([{ ...saved[0], name: 'Renamed' }, ...saved.slice(1)]);
  });
}

for (const existing of [true, false]) {
  test(`Mode changes preserve edited and added rules across reload (existing ${existing})`, async ({ page }) => {
    const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
    state.savedBaseline.hardware = existing ? validateAndNormalizeHardwareCards([{
      id: 'hw_11111111', type: 'fan', icon: 'fan', name: 'Bench fan', mode: 'timer_and_trigger',
      timers: [{ id: 't_12345678', label: 'Morning', start_time: '08:00', end_time: '08:30', chart_visible: false }],
      triggers: [{ id: 'tr_12345678', sensor_label: 'Upper', metric: 'temperature_c', direction: 'above',
        threshold: 20, release_deadband: 1, max_duration_sec: 45, cooldown_sec: 600, max_runs_per_24h: 4, max_stale_sec: 120 }]
    }]) : [];
    await page.goto(envUrl);
    const card = page.locator('[data-hw-card]');
    const mode = card.locator('select[data-hw-field="mode"]');
    if (!existing) {
      await page.locator('#btn-add-hardware-card').click();
      await page.locator('#hardware-card-type-picker [data-hw-type="fan"]').click();
      await card.locator('[data-hw-field="name"]').fill('Bench fan');
      await mode.selectOption('timer_and_trigger');
    }
    const starts = card.locator('[data-hw-timer-field="start_time"]');
    const labels = card.locator('[data-hw-trigger-field="sensor_label"]');
    const priority = card.locator('[data-hw-field="trigger_precedence"]');
    await starts.first().fill('07:00');
    await labels.first().fill('Canopy');
    await priority.selectOption('timer_plus_override');
    await card.locator('[data-hw-action="add-timer"]').click();
    await card.locator('[data-hw-action="add-trigger"]').click();
    await starts.last().fill('21:00');
    await labels.last().fill('Floor');
    await mode.selectOption('always_on');
    await page.locator('#btn-save-baseline').click();
    await expect(page.locator('#settings-dirty-status')).toBeHidden();
    expect(state.patches).toHaveLength(1);
    const saved = state.savedBaseline.hardware[0];
    expect(saved.timers.map(t => t.start_time)).toEqual(['07:00', '21:00']);
    expect(saved.triggers.map(rule => rule.sensor_label)).toEqual(['Canopy', 'Floor']);
    expect(saved.trigger_precedence).toBe('timer_plus_override');
    await page.reload();
    await expect(mode).toHaveValue('always_on');
    await mode.selectOption('timer_and_trigger');
    await expect(starts.first()).toHaveValue('07:00');
    await expect(starts.last()).toHaveValue('21:00');
    await expect(labels.first()).toHaveValue('Canopy');
    await expect(labels.last()).toHaveValue('Floor');
    await expect(priority).toHaveValue('timer_plus_override');
  });
}

test('incomplete inactive rows stay editable, and a hidden feature cannot commit them', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
  state.savedBaseline.hardware = [];
  await page.goto(envUrl);
  await page.locator('#btn-add-hardware-card').click();
  await page.locator('#hardware-card-type-picker [data-hw-type="fan"]').click();
  const card = page.locator('[data-hw-card]');
  const mode = card.locator('[data-hw-field="mode"]');
  const save = page.locator('#btn-save-baseline');
  const message = page.locator('#baseline-validation-error');
  await card.locator('[data-hw-field="name"]').fill('Draft fan');
  await card.locator('[data-hw-timer-field="end_time"]').fill('');
  await mode.selectOption('always_on');
  await save.click();
  await expect(message).toContainText('incomplete timer');
  await mode.selectOption('timer_and_trigger');
  await expect(card.locator('[data-hw-timer-field="end_time"]')).toHaveValue('');
  await card.locator('[data-hw-timer-field="end_time"]').fill('11:00');
  await card.locator('[data-hw-trigger-field="sensor_label"]').fill('Floor');
  await card.locator('[data-hw-trigger-field="threshold"]').fill('');
  await mode.selectOption('always_on');
  await save.click();
  await expect(message).toContainText('incomplete rule');
  await mode.selectOption('timer_and_trigger');
  await expect(card.locator('[data-hw-trigger-field="threshold"]')).toHaveValue('');
  await card.locator('[data-hw-trigger-field="threshold"]').fill('0');
  await card.locator('[data-hw-field="trigger_precedence"]').selectOption('timer_plus_override');
  await mode.selectOption('timer');
  state.smartPlugOn = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(mode.locator('option[value="trigger"]')).toHaveCount(0);
  await save.click();
  await expect(message).toContainText('Trigger edits are hidden');
  expect(state.patches).toEqual([]);
  state.smartPlugOn = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(mode.locator('option[value="trigger"]')).toHaveCount(1);
  await save.click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.savedBaseline.hardware[0]).toMatchObject({ mode: 'timer', trigger_precedence: 'timer_plus_override',
    timers: [{ end_time: '11:00' }], triggers: [{ sensor_label: 'Floor', threshold: 0 }] });
});

test('An explicit timer removal survives a return to the original mode', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page);
  state.savedBaseline.hardware = validateAndNormalizeHardwareCards([{
    id: 'hw_11111111', type: 'fan', icon: 'fan', name: 'Example fan', mode: 'always_on',
    timers: ['08:00', '09:00'].map(start_time => ({ start_time, end_time: '09:15' }))
  }]);
  await page.goto(envUrl);
  const mode = page.locator('[data-hw-field="mode"]');
  await mode.selectOption('timer');
  await page.locator('[data-hw-action="remove-timer"]').first().click();
  await mode.selectOption('always_on');
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.patches).toHaveLength(1);
  expect(state.savedBaseline.hardware[0].timers.map(row => row.start_time)).toEqual(['09:00']);
});

test('Timer and trigger labels retain unique targets after removing the first and appending', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
  state.savedBaseline.hardware = [];
  await page.goto(envUrl);
  await page.locator('#btn-add-hardware-card').click();
  await page.locator('#hardware-card-type-picker [data-hw-type="fan"]').click();
  const card = page.locator('[data-hw-card]');
  await card.locator('select[data-hw-field="mode"]').selectOption('timer_and_trigger');
  for (const kind of ['timer', 'trigger']) {
    const add = card.locator(`[data-hw-action="add-${kind}"]`);
    await add.click();
    await card.locator(`[data-hw-action="remove-${kind}"]`).first().click();
    await add.click();
    const rows = card.locator(`[data-hw-${kind}-row]`);
    await expect(rows).toHaveCount(2);
    expect(await rows.evaluateAll(nodes => nodes.every(row => [...row.querySelectorAll('label[for]')].every(label =>
      row.contains(label.control) && document.querySelectorAll(`[id="${label.htmlFor}"]`).length === 1)))).toBe(true);
  }
});

test('Hardware Cards toggle, legacy projection, icon picker, Heat safety notice, and responsive layout fit desktop, 390px, and 200% text', async ({ page }) => {
  const { state, logs } = await setupHardwareCardsBrowser(page, { hardwareCardsOn: false });
  const original = structuredClone(state.savedBaseline);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(setupUrl, { waitUntil: 'domcontentloaded' });

  const toggle = page.locator('#experimental-hardware-cards-enabled');
  await expect(toggle).toBeVisible();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  await page.goto(envUrl, { waitUntil: 'domcontentloaded' });
  const section = page.locator('#settings-environmental-hardware-section');
  await expect(section).toBeVisible();
  await expect(page.locator('#settings-lighting-section')).toBeHidden();
  await expect(page.locator('#settings-water-cycles-section')).toBeHidden();
  await expect(page.locator('#settings-fans-section')).toBeHidden();

  // Projected legacy cards appear non-destructively (Main Lights, UVB Lights, Ventilation)
  await expect(section.locator('[data-hw-card]')).toHaveCount(3);
  await expect(page.locator('#hardware-cards-projection-notice')).toBeVisible();

  // Add a Heat / Basking card and inspect icon picker (41 icons across 6 categories)
  await page.locator('#btn-add-hardware-card').click();
  await expect(page.locator('#hardware-card-type-picker')).toBeVisible();
  await page.locator('#hardware-card-type-picker [data-hw-type="heat"]').click();
  await expect(section.locator('[data-hw-card]')).toHaveCount(4);

  const heatCard = section.locator('[data-hw-card]').last();
  await expect(heatCard.locator('.env-hardware-safety-callout')).toContainText('External thermostat required');
  await heatCard.locator('[data-hw-field="name"]').fill('Basking Halogen');
  await heatCard.locator('[data-hw-action="toggle-icon-picker"]').click();
  await expect(heatCard.locator('.env-hardware-icon-popover')).toBeVisible();
  await expect(heatCard.locator('[role="radio"]')).toHaveCount(41);
  await heatCard.locator('[data-hw-icon="flame"]').click();
  await expect(heatCard.locator('.env-hardware-icon-popover')).toBeHidden();

  // Save baseline and verify zero console/page errors
  await page.locator('#btn-save-baseline').click();
  const review = page.locator('#hardware-cards-reviewed');
  await expect(review).toHaveAttribute('aria-invalid', 'true');
  expect(state.patches).toEqual([]);
  await review.check();
  await page.locator('#btn-save-baseline').click();
  await expect(page.locator('#hardware-cards-projection-notice')).toBeHidden();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.savedBaseline).toMatchObject(original);
  expect(state.savedBaseline.hardware).toHaveLength(4);
  expect(state.savedBaseline.hardware[3]).toMatchObject({ type: 'heat', name: 'Basking Halogen', icon: 'flame' });

  // Check zero horizontal overflow at desktop (1280px), mobile (390px), and 200% enlarged text
  for (const [width, height, fontPct] of [[1280, 900, 100], [390, 844, 100], [390, 844, 200], [320, 800, 200]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(pct => { document.documentElement.style.fontSize = `${pct}%`; }, fontPct);
    await page.waitForFunction(pct => getComputedStyle(document.documentElement).fontSize === `${16 * pct / 100}px`, fontPct);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    }));
    expect(metrics.scrollWidth, `overflow at ${width}px @ ${fontPct}%`).toBeLessThanOrEqual(metrics.innerWidth + 1);
  }
  expect(logs.consoleErrors).toEqual([]);
  expect(logs.errors).toEqual([]);
});

for (const [precedence, width, expected] of [
  ['timer_plus_override', 1280, 'even offline'],
  ['window_gated', 390, 'No autonomous schedule']
]) {
  test(`Hybrid pairing explains ${precedence} and uncertain writes require isolation`, async ({ page }, info) => {
    const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
    const id = 'hw_33333333-3333-4333-8333-333333333333';
    state.savedBaseline.hardware = [{
      id, type: 'fan', name: 'Bench fan', icon: 'fan', description: '', mode: 'timer_and_trigger',
      trigger_precedence: precedence,
      timers: [{ id: 't_33333333-3333-4333-8333-333333333333', label: 'Day', start_time: '07:00', end_time: '21:00', chart_visible: true }],
      triggers: [{ id: 'tr_11111111-1111-4111-8111-111111111111', sensor_label: 'Canopy Upper', metric: 'humidity_pct',
        direction: 'below', threshold: 65, release_deadband: 5, max_duration_sec: 120, cooldown_sec: 900,
        max_runs_per_24h: 8, max_stale_sec: 600 }]
    }];
    await page.setViewportSize({ width, height: 900 });
    await page.goto(envUrl, { waitUntil: 'domcontentloaded' });
    const card = page.locator(`[data-hw-card][data-hw-id="${id}"]`);
    await card.locator('[data-plug-choice]').selectOption('plug-1');
    await card.locator('[data-plug-toggle]').click();
    const dialog = page.getByRole('dialog', { name: 'Link a dedicated test bulb?' });
    await expect(dialog).toContainText(expected);
    await expect(dialog).toContainText('07:00–21:00');
    await expect(dialog).toContainText('UTC');
    await dialog.screenshot({ path: info.outputPath(`pair-${width}.png`), animations: 'disabled' });
    state.bindings = [{ id: 'b1', terrariumId: 'example-treebark', target: `hardware:${id}`, plugId: 'plug-1',
      status: 'attention', kind: 'timer_and_trigger', reason: 'unknown-mutation' }];
    await page.reload({ waitUntil: 'domcontentloaded' });
    const status = card.locator('[data-plug-status]');
    await expect(status).toContainText('Unplug the test bulb now');
    await expect(status).toHaveAttribute('data-state', 'attention');
    await card.locator('[data-plug-target-control]').screenshot({ path: info.outputPath(`isolate-${width}.png`), animations: 'disabled' });
  });
}

test('Always On linked card exposes permanent relay switch (PATCH), locks mode/remove, and unlocks Phase 2 trigger modes only when Smart Plug Sync is ON', async ({ page }) => {
  const { state, logs } = await setupHardwareCardsBrowser(page, { hardwareCardsOn: true, smartPlugOn: true });
  const fanId = 'hw_22222222-2222-4222-8222-222222222222';
  state.savedBaseline.hardware = [{
    id: fanId,
    type: 'fan',
    name: 'Exhaust Fan',
    icon: 'fan',
    description: 'Noctua 120mm, rear exhaust',
    mode: 'always_on',
    timers: [],
    triggers: []
  }];
  state.bindings = [{
    id: 'binding-fan',
    terrariumId: 'example-treebark',
    target: `hardware:${fanId}`,
    plugId: 'plug-1',
    status: 'synced',
    kind: 'steady',
    desiredOutput: false,
    output: false
  }];

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(envUrl, { waitUntil: 'domcontentloaded' });

  const card = page.locator(`[data-hw-card][data-hw-id="${fanId}"]`);
  await expect(card).toBeVisible();
  // Mode select exposes all 4 modes when Smart Plug Sync is ON, and is locked while linked
  const modeSelect = card.locator('select[data-hw-field="mode"]');
  await expect(modeSelect.locator('option')).toHaveCount(4);
  await expect(modeSelect).toBeDisabled();
  await expect(card.locator('[data-hw-action="remove-card"]')).toBeDisabled();
  await expect(card.locator('[data-hw-lock-note]')).toBeVisible();

  // Linked Always On card reveals permanent Power switch and updates verified readback via PATCH
  const steadyWrap = card.locator('[data-plug-steady-control]');
  await expect(steadyWrap).toBeVisible();
  await expect(steadyWrap.locator('[data-plug-steady-summary]')).toContainText('Verified Off');
  const steadyToggle = steadyWrap.locator('[data-plug-steady-toggle]');
  await expect(steadyToggle).not.toBeChecked();
  await steadyToggle.click();
  await expect(steadyWrap.locator('[data-plug-steady-summary]')).toContainText('Verified On');
  await expect(steadyToggle).toBeChecked();

  expect(logs.consoleErrors).toEqual([]);
  expect(logs.errors).toEqual([]);
});

test('A failed On request leaves the relay unknown until a new read, and a foreign card never borrows its name', async ({ page }) => {
  const { state } = await setupHardwareCardsBrowser(page, { smartPlugOn: true });
  const id = 'hw_22222222-2222-4222-8222-222222222222';
  state.savedBaseline.hardware = [{ id, type: 'fan', name: 'Local fan', icon: 'fan', description: '', mode: 'always_on', timers: [], triggers: [] }];
  state.plugs.push({ ...state.plugs[0], id: 'plug-2', name: 'Other bulb' });
  const local = { id: 'local', terrariumId: 'example-treebark', target: `hardware:${id}`, plugId: 'plug-1',
    status: 'synced', kind: 'steady', desiredOutput: false, output: false };
  state.bindings = [local, { ...local, terrariumId: 'other', id: 'foreign', plugId: 'plug-2' }];
  await page.goto(envUrl);
  const card = page.locator('[data-hw-card]');
  const summary = card.locator('[data-plug-steady-summary]');
  await expect(summary).toContainText('Verified Off');
  state.failChange = true;
  const change = Promise.withResolvers();
  state.holdChange = change.promise;
  try {
    await card.locator('[data-plug-steady-toggle]').click();
    await expect(summary).toContainText('Pending: switching plug On');
    await expect(card.locator('[data-plug-status]')).not.toContainText('Synced');
  } finally { change.resolve(); }
  await expect(card.locator('[data-plug-target-status]')).toContainText('Couldn’t confirm');
  await expect(summary).toContainText('unknown');
  await expect(summary).toContainText('Last verified: Off');
  await expect(card.locator('[data-plug-status]')).not.toContainText('Synced');
  await expect(card.locator('[data-plug-steady-toggle]')).toHaveAttribute('aria-disabled', 'true');
  await expect(card.locator('[data-plug-steady-toggle]')).toHaveAccessibleName('Last known setting for Local fan');
  await expect(card.locator('[data-plug-steady-toggle]')).toHaveAccessibleDescription(/unknown.*Last verified: Off/);
  await card.locator('[data-hw-plug-panel]').screenshot({ path: test.info().outputPath('unknown-relay.png'), animations: 'disabled' });
  delete local.desiredOutput;
  await card.locator('[data-plug-retry]').click();
  await expect(card.locator('[data-plug-steady-toggle]')).toBeHidden();
  await expect(summary).toContainText('Relay state unknown');
  Object.assign(local, { desiredOutput: true, output: true });
  const sampledAtMs = Date.now();
  state.plugs[0].telemetry = { output: true, errors: [], sampledAtMs };
  state.plugs[0].health = { reachability: 'reachable', lastCheckedMs: sampledAtMs, lastSeenMs: sampledAtMs };
  await card.locator('[data-plug-retry]').click();
  await expect(summary).toContainText('Verified On');
  await expect(card.locator('[data-plug-steady-toggle]')).toBeChecked();
  await page.getByRole('button', { name: 'Setup & Hardware', exact: true }).click();
  await expect(page.locator('[data-plug-assignment-id="local"]')).toContainText('Local fan');
  const foreign = page.locator('[data-plug-assignment-id="foreign"]');
  await expect(foreign).toContainText('another enclosure');
  await expect(foreign).not.toContainText('Local fan');
  await expect(page.locator('#smart-plug-list li').last()).not.toContainText('Local fan');
  await expect(foreign.locator('[data-plug-stop]')).toBeHidden();
});
