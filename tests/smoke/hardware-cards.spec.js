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
    if (req.method() === 'POST') {
      expect(req.headers()['x-baseline-revision']).toBe(headers['X-Baseline-Revision']);
      const patch = req.postDataJSON();
      expect(Object.keys(patch)).toEqual(['hardware']);
      const saved = { ...state.savedBaseline, ...patch, ...mergeSettingsFields(state.savedBaseline, patch, {}),
        hardware: validateAndNormalizeHardwareCards(patch.hardware) };
      // Feature flags may finish loading after the baseline. Regardless of timing,
      // applying the actual sparse write must preserve the entire legacy schedule.
      expect(saved).toEqual({ ...state.savedBaseline, hardware: patch.hardware });
      state.savedBaseline = saved;
      return route.fulfill({ headers: { 'X-Baseline-Revision': contextEpoch(state.savedBaseline) },
        json: { ok: true, baseline: state.savedBaseline, baseline_markdown_status: 'current' } });
    }
    return route.fulfill({ headers, json: state.savedBaseline });
  });
  await page.route(url => url.pathname.startsWith('/api/smart-plug-sync'), async route => {
    const req = route.request();
    if (req.method() === 'PATCH') {
      const { bindingId, output } = req.postDataJSON();
      state.bindings = state.bindings.map(b => b.id === bindingId ? { ...b, desiredOutput: output, output, status: 'synced' } : b);
    }
    return route.fulfill({ json: { available: true, timezone: 'UTC', plugs: state.plugs, bindings: state.bindings } });
  });
  return { state, logs };
}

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
  await expect(page.locator('#hardware-cards-projection-notice')).toBeHidden();
  await expect(page.locator('#settings-dirty-status')).toBeHidden();
  expect(state.savedBaseline).toMatchObject(original);
  expect(state.savedBaseline.hardware).toHaveLength(4);
  expect(state.savedBaseline.hardware[3]).toMatchObject({ type: 'heat', name: 'Basking Halogen', icon: 'flame' });

  // Check zero horizontal overflow at desktop (1280px), mobile (390px), and 200% enlarged text
  for (const [width, height, fontPct] of [[1280, 900, 100], [390, 844, 100], [390, 844, 200]]) {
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
