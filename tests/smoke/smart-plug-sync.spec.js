'use strict';

const { writeFile } = require('node:fs/promises');
const { test, expect } = require('./smoke-server-fixture');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { mergeSettingsFields } = require('../../lib/baseline-settings');

const API = '/api/smart-plug-sync';
const scope = 'example-treebark';
const timezone = 'America/New_York';
const model = 'S4PL-00116US';
const fanTiming = { id: 'fan-2', label: 'Evening ventilation', start_time: '17:30', end_time: '19:45', desc: 'Evening air exchange', max_intensity_pct: 100, action: 'run', timing_mode: 'wall_clock_end' };
const plug = { id: 'bench-plug', name: 'Bench bulb', model };
const backupPlug = { id: 'spare-plug', name: 'Spare bulb', model };
const binding = { id: 'binding-1', terrariumId: scope, target: 'ventilation', plugId: plug.id, status: 'synced' };
const ownerStatus = { enabled: true, authenticated: true, user: { id: 'synthetic-owner', role: 'owner' } };
const setupUrl = '/?tab=tab-settings&settings=setup-hardware';
const fansUrl = '/?tab=tab-settings&settings=environmental-setup&section=settings-fans-section';

async function mockHardware(page, initial = {}) {
  const mock = { enabled: false, available: true, plugs: [], bindings: [], baseline: {
    primary_resident_id: null, resident: null, residents: [], care_profiles: [], schedules: {
    main_lights: [{ id: 'main-1', label: 'Daylight LED', start_time: '08:00', end_time: '20:00', action: 'ON', max_intensity_pct: 100, timing_mode: 'wall_clock_end' }],
    uvb_lights: { bulb: 'T5 5%', last_changed_date: '2026-01-15', timer: [{ id: 'uvb-1', label: 'Midday UVB', start_time: '10:00', end_time: '16:00', action: 'ON', max_intensity_pct: 100, timing_mode: 'wall_clock_end' }] },
    fogger: [{ id: 'fog-1', label: 'Dawn fog', start_time: '06:45', end_time: '06:55', desc: 'Morning humidity', action: 'run', timing_mode: 'wall_clock_end' }],
    mist_king: [
      { id: 'mist-1', label: 'Morning mist', start_time: '07:00', end_time: '07:02', desc: 'Morning soak', action: 'run', timing_mode: 'wall_clock_end' },
      { id: 'mist-2', label: 'Evening mist', start_time: '19:00', end_time: '19:02', desc: 'Evening soak', action: 'run', timing_mode: 'wall_clock_end' }
    ],
    ventilation: { fans: 'Dual exhaust', airflow: 'Front to rear', timer: [
      { id: 'fan-1', label: 'Morning ventilation', start_time: '08:00', end_time: '08:30', desc: 'Morning air exchange', max_intensity_pct: 80, action: 'run', timing_mode: 'wall_clock_end' },
      fanTiming
    ] }
  } }, ...initial };
  const logs = await setupGhostEditsFixture(page, { baseline: mock.baseline, authStatus: initial.authStatus || ownerStatus });
  // The shared fixture otherwise answers {}. An authenticated foreground must explicitly verify real scope.
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  await page.route(url => url.pathname === '/api/experimental-features', async route => {
    const request = route.request();
    if (request.method() === 'PUT') {
      const { feature, enabled } = request.postDataJSON();
      expect(feature).toBe('smart_plug_sync');
      if (!enabled && mock.bindings.length > 0) return route.fulfill({ status: 409, json: { code: 'SMART_PLUG_SYNC_ACTIVE' } });
      mock.enabled = enabled;
    }
    return route.fulfill({ json: { features: { keeper_ai: false, blue_whale: false, smart_plug_sync: mock.enabled } } });
  });
  const calls = [];
  await page.route(url => url.pathname.startsWith(API), async route => {
    const request = route.request();
    const address = new URL(request.url());
    const method = request.method();
    const payload = request.postDataJSON();
    calls.push({ method, path: address.pathname, query: address.search, payload });
    expect(mock.enabled).toBe(true);
    if (address.pathname === `${API}/plugs`) {
      if (method === 'POST') {
        if (mock.registerError) {
          const { status, code } = mock.registerError;
          mock.registerError = null;
          return route.fulfill({ status, json: { code } });
        }
        mock.plugs = [{ ...plug, name: payload.name }, backupPlug];
      } else {
        expect(method).toBe('DELETE');
        expect(address.search).toBe('');
        mock.plugs = mock.plugs.filter(item => item.id !== payload.plugId);
      }
    } else if (address.pathname === `${API}/plugs/probe`) {
      expect(method).toBe('POST');
      expect(address.search).toBe('');
      mock.plugs = mock.plugs.map(item => item.id === payload.plugId ? {
        ...item,
        health: { reachability: 'reachable', lastSeenMs: Date.now(), lastCheckedMs: Date.now(), consecutiveFailures: 0, lastErrorCode: null, hasElectricalFault: false },
        telemetry: { sampledAtMs: Date.now(), output: true, apowerW: 14.2, voltageV: 120.4, aenergyWh: 145.7, internalTempC: 36.5, errors: [] }
      } : item);
    } else if (address.pathname === `${API}/audit`) {
      expect(method).toBe('GET');
      return route.fulfill({ json: mock.audit || {
        events: [], hasMore: false, nextCursor: null, unparseableLines: 0,
        storage: { activeBytes: 0, rotatedBytes: 0, maxTotalBytes: 4 * 1024 * 1024, writeErrorCount: 0 },
        summary24h: { faults: 0, criticals: 0, overrides: 0, triggerRuns: 0 }
      } });
    } else if (address.pathname === `${API}/override`) {
      expect(address.searchParams.get('terrarium')).toBe(scope);
      if (method === 'POST') {
        const now = Date.now();
        mock.bindings = mock.bindings.map(item => item.id === payload.bindingId ? {
          ...item, status: 'synced', output: payload.output,
          override: {
            id: 'ov-smoke-1', output: payload.output, durationSec: payload.durationSec,
            requestedAtMs: now, appliedAtMs: now, expiresAtMs: now + payload.durationSec * 1000,
            state: 'active', hardwareTimerExpected: true
          }
        } : item);
      } else {
        expect(method).toBe('DELETE');
        mock.bindings = mock.bindings.map(item => {
          if (item.id !== payload.bindingId) return item;
          const next = { ...item };
          delete next.override;
          return next;
        });
      }
    } else if (address.pathname === `${API}/binding`) {
      expect(address.searchParams.get('terrarium')).toBe(scope);
      expect(payload.target).toBeTruthy();
      if (method === 'PUT') {
        expect(payload).toEqual({ target: expect.any(String), plugId: expect.any(String), bulbOnly: true,
          expectedSchedule: { intervals: expect.any(Array), timezone } });
        mock.bindings = mock.bindings.filter(item => item.terrariumId !== scope || item.target !== payload.target);
        mock.bindings.push({ id: `binding-${payload.target}`, terrariumId: scope, target: payload.target, plugId: payload.plugId, status: 'pending' });
      } else {
        expect(method).toBe('DELETE');
        expect(payload).toEqual({ target: expect.any(String), bindingId: expect.any(String) });
        expect(mock.bindings.some(item => item.id === payload.bindingId && item.target === payload.target)).toBe(true);
        mock.bindings = mock.bindings.map(item => item.terrariumId === scope && item.target === payload.target && item.id === payload.bindingId ? { ...item, status: 'stop_pending' } : item);
      }
    } else {
      expect(method).toBe('GET');
      if (mock.holdStatus) await mock.holdStatus;
      if (mock.failStatus) return route.fulfill({ status: 503, json: { code: 'SMART_PLUG_SYNC_UNAVAILABLE' } });
    }
    return route.fulfill({ json: { available: mock.available, timezone, plugs: mock.plugs, bindings: mock.bindings } });
  });
  await page.route(url => url.pathname === '/api/baseline', async route => {
    const request = route.request();
    const revision = contextEpoch(mock.baseline);
    if (request.method() === 'GET') return route.fulfill({ headers: { 'X-Baseline-Revision': revision }, json: mock.baseline });
    expect(request.headers()['x-baseline-revision']).toBe(revision);
    const posted = request.postDataJSON();
    expect(posted).toEqual({ schedules: { ventilation: { timer: [mock.baseline.schedules.ventilation.timer[0], { ...fanTiming, end_time: '20:00' }] } } });
    expect(posted.schedules.ventilation.timer[1].id).toBe(fanTiming.id);
    if (mock.saveReply === 'lost before commit') return route.abort('failed');
    mock.baseline = { ...mock.baseline, ...mergeSettingsFields(mock.baseline, posted, {}) };
    mock.writes = (mock.writes || 0) + 1;
    mock.bindings = mock.bindings.map(item => ({ ...item, override: undefined, status: 'pending' }));
    if (mock.saveReply === 'lost') return route.abort('failed');
    if (mock.saveReply === 'unreadable') return route.fulfill({ status: 200, contentType: 'application/json', body: '{' });
    if (mock.saveReply === 'server error') return route.fulfill({ status: 500, json: { error: 'Save unconfirmed' } });
    return route.fulfill({ headers: { 'X-Baseline-Revision': contextEpoch(mock.baseline) },
      json: { ok: true, baseline: mock.baseline, baseline_markdown_status: 'current' } });
  });
  return { mock, calls, ...logs };
}

async function capture(locator, info, name) {
  const page = locator.page();
  // An element screenshot scrolls tall cards underneath the sticky app header. Measure the
  // card in normal document flow instead; take the crop without moving or hiding the chrome.
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    const finiteAnimations = document.getAnimations().filter(animation => animation.playState === 'running'
      && Number.isFinite(animation.effect?.getComputedTiming().endTime));
    await Promise.allSettled(finiteAnimations.map(animation => animation.finished));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const measure = () => locator.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return { x: bounds.left + scrollX, y: bounds.top + scrollY, width: bounds.width, height: bounds.height,
      scroll: [scrollX, scrollY], viewport: [innerWidth, innerHeight] };
  });
  const origin = await measure();
  expect(origin.scroll).toEqual([0, 0]);
  const x = Math.floor(origin.x), y = Math.floor(origin.y);
  const clip = { x, y, width: Math.ceil(origin.x + origin.width) - x, height: Math.ceil(origin.y + origin.height) - y };
  const path = info.outputPath(`${name}.png`);
  await page.screenshot({ path, clip, fullPage: true, animations: 'disabled', caret: 'hide' });
  expect(await measure()).toEqual(origin);
  const originPath = info.outputPath(`${name}-origin.json`);
  await writeFile(originPath, JSON.stringify({ origin, clip }));
  await info.attach(name, { path, contentType: 'image/png' });
  await info.attach(`${name}-origin`, { path: originPath, contentType: 'application/json' });
}

const fanControl = page => page.getByRole('switch', { name: 'Smart Plug Sync for Ventilation' });
const fanHeading = page => page.getByRole('button', { name: 'Fans & Ventilation', exact: true });
const setup = page => page.locator('#smart-plug-sync-section');
const fans = page => page.locator('#settings-fans-section');
const fanStatus = page => page.locator('#smart-plug-fan-section [data-plug-status]');
const experiment = page => page.getByRole('switch', { name: 'Smart Plug Sync', exact: true });

test('Saved hours lose previous verification immediately and a failed check requires fresh status', async ({ page }) => {
  const { mock, calls } = await mockHardware(page, { enabled: true, plugs: [plug], bindings: [binding] });
  await page.goto(fansUrl);
  await expect(fanStatus(page)).toContainText('Synced');
  const before = calls.length;
  await fans(page).getByLabel('End', { exact: true }).last().fill('20:00');
  mock.failStatus = true;
  const check = Promise.withResolvers();
  mock.holdStatus = check.promise;
  try {
    await page.locator('#btn-save-baseline').click();
    await expect(fans(page).locator('[data-plug-hours]')).toContainText('17:30–20:00');
    await expect(fanStatus(page)).toContainText('Pending');
    await expect(fanStatus(page)).not.toContainText('Synced');
  } finally { check.resolve(); }
  await expect(fanStatus(page)).toContainText('Status unverified');
  expect(calls.slice(before).filter(call => call.method === 'GET' && call.path === API)).toHaveLength(1);
  mock.failStatus = false;
  await fans(page).locator('[data-plug-retry]').click();
  await expect(fanStatus(page)).toContainText('Pending');
});

for (const output of [true, false]) {
  test(`A lost save before commit keeps the original ${output ? 'On' : 'Off'} override visible but unverified`, async ({ page }) => {
    const active = { ...binding, output, override: { id: 'temporary', output, state: 'active',
      hardwareTimerExpected: true, expiresAtMs: Date.now() + 900000 } };
    const { mock, calls } = await mockHardware(page, { enabled: true, plugs: [plug], bindings: [active], saveReply: 'lost before commit' });
    await page.goto(fansUrl);
    const panel = page.locator('#smart-plug-fan-section');
    const override = panel.locator('[data-plug-override]');
    await expect(override).toContainText(output ? 'Plug auto-off verified' : 'Plug auto-resume verified');
    await fans(page).getByLabel('End', { exact: true }).last().fill('20:00');
    await page.locator('#btn-save-baseline').click();
    await expect(panel).toContainText('Save status unknown');
    const check = async () => {
      await expect(override).toBeVisible();
      await expect(override).toContainText(output ? /override.*On.*unverified/i : /override.*Off.*unverified/i);
      await expect(override.locator('[data-plug-override-countdown], [data-plug-override-start]')).toHaveCount(0);
      await expect(panel).not.toContainText(/auto-off verified|auto-resume verified|active on plug|Synced/);
    };
    await check();
    mock.bindings = [{ ...active, override: { ...active.override, overdue: !output } }];
    const response = page.waitForResponse(res => new URL(res.url()).pathname === API);
    await panel.locator('[data-plug-retry]').dispatchEvent('click');
    await response;
    await expect(panel.locator('[data-plug-retry]')).toHaveAttribute('aria-disabled', 'false');
    await check();
    expect(mock.baseline.schedules.ventilation.timer[1].end_time).toBe('19:45');
    expect(calls.filter(call => call.method !== 'GET')).toEqual([]);
  });
}

for (const saveReply of ['lost', 'unreadable', 'server error']) {
  test(`Uncertain schedule after a committed save (${saveReply}) retires previous verification until reconciled`, async ({ page }) => {
    const sample = (sampledAtMs, output) => ({ ...plug, telemetry: { output, sampledAtMs, errors: [] },
      health: { reachability: 'reachable', lastCheckedMs: sampledAtMs, lastSeenMs: sampledAtMs } });
    const observed = Date.now();
    const active = { ...binding, output: true, override: { id: 'temporary', output: true, state: 'active',
      hardwareTimerExpected: true, expiresAtMs: Date.now() + 900000 } };
    const { mock, calls } = await mockHardware(page, { enabled: true, plugs: [sample(observed, true)], bindings: [active], saveReply });
    await page.goto(fansUrl);
    const panel = page.locator('#smart-plug-fan-section');
    await expect(panel).toContainText('Plug auto-off verified');
    const old = Promise.withResolvers();
    const started = Promise.withResolvers();
    const sent = Promise.withResolvers();
    await page.route(url => url.pathname === API, async route => {
      started.resolve();
      await old.promise;
      try { await route.fulfill({ json: { available: true, timezone, plugs: [sample(observed, true)], bindings: [active] } }); }
      finally { sent.resolve(); }
    }, { times: 1 });
    // Start a refresh before the POST. Its cached observation may arrive after
    // the server has accepted the new hours and cancelled the override.
    await panel.locator('[data-plug-retry]').dispatchEvent('click');
    await started.promise;
    try {
      await fans(page).getByLabel('End', { exact: true }).last().fill('20:00');
      await page.locator('#btn-save-baseline').click();
      await expect(page.locator('#btn-save-baseline')).toBeEnabled();
      await expect(page.locator('#settings-dirty-status')).toBeVisible();
      expect(mock.writes).toBe(1);
      await expect(fanStatus(page)).toContainText(/unverified|unknown/i);
    } finally { old.resolve(); }
    await sent.promise;
    await expect(panel).not.toContainText(/auto-off verified|do not change the plug|active on plug|Synced/);
    await expect(fans(page).getByLabel('End', { exact: true }).last()).toHaveValue('20:00');
    await page.locator('#btn-save-baseline').click();
    await expect(page.locator('#settings-dirty-status')).toBeHidden();
    await expect(panel.locator('[data-plug-hours]')).toContainText('17:30–20:00');
    await expect(fanStatus(page)).toContainText('Pending');
    mock.plugs = [sample(observed + 1000, false)];
    mock.bindings = [{ ...binding, output: false }];
    await panel.locator('[data-plug-retry]').dispatchEvent('click');
    await expect(fanStatus(page)).toContainText('Synced');
    await expect(panel).not.toContainText('Plug auto-off verified');
    expect(mock.writes).toBe(1);
    expect(calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
}

test('Returning to Settings after a tab change requires fresh plug status', async ({ page }) => {
  const { mock } = await mockHardware(page, { enabled: true, plugs: [plug], bindings: [{ ...binding, status: 'pending' }] });
  await page.goto(fansUrl);
  await expect(fanStatus(page)).toContainText('Pending');
  await page.locator('[data-tab="tab-overview"]').click();
  await expect(page.locator('#tab-settings')).toBeHidden();
  mock.bindings = [binding];
  await page.locator('[data-tab="tab-settings"]').click();
  await expect(fanStatus(page)).toContainText('Synced');
});

test('Owner registers, explicitly arms one saved timing, edits it, and requests a retained stop', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { mock, calls, errors, consoleErrors } = await mockHardware(page);
  await page.goto(setupUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(experiment(page)).toHaveAttribute('aria-disabled', 'false');
  await expect(experiment(page)).not.toBeChecked();
  expect((await experiment(page).locator('xpath=..').boundingBox()).height).toBeGreaterThanOrEqual(44);
  await expect(setup(page)).toBeHidden();
  expect(calls).toEqual([]);
  await experiment(page).focus();
  await page.keyboard.press('Space');
  await expect(experiment(page)).toBeChecked();
  await expect(setup(page).getByRole('status').first()).toHaveText('Ready to add a local bench plug.');
  const guide = setup(page).locator('.smart-plug-setup-guide');
  await expect(guide).not.toHaveAttribute('open', '');
  await guide.locator('summary').click();
  await expect(guide).toHaveAttribute('open', '');
  await expect(guide.locator('.smart-plug-setup-steps li')).toHaveCount(2);
  await expect(guide).toContainText('Device password');
  await expect(guide).not.toContainText('QR code note');
  await expect(guide).not.toContainText('Matter pairing');
  await guide.locator('summary').click();
  await expect(guide).not.toHaveAttribute('open', '');

  await setup(page).getByLabel('Plug name').fill(plug.name);
  await setup(page).getByLabel('Local IPv4 address').fill('192.168.254.21');
  const password = setup(page).getByLabel('Device password');
  await expect(password).toHaveAttribute('type', 'password');
  mock.registerError = { status: 400, code: 'SMART_PLUG_SYNC_AUTH_FAILED' };
  await password.fill('wrong bench password');
  await setup(page).getByRole('button', { name: 'Register plug' }).click();
  await expect(password).toHaveValue('');
  await expect(setup(page).locator('#smart-plug-register-status')).toHaveText('The plug rejected the device password. Re-enter the password and try again.');
  await expect(setup(page).locator('#smart-plug-register-fields')).toBeEnabled();

  await password.fill('synthetic bench password');
  await setup(page).getByRole('button', { name: 'Register plug' }).click();
  await expect(password).toHaveValue('');
  await expect(setup(page).locator('#smart-plug-inventory-heading')).toHaveText('Registered plugs (2 of 20)');
  await expect(setup(page).getByRole('list')).toContainText('Bench bulb');
  const registered = calls.filter(call => call.method === 'POST')[1];
  expect(registered).toMatchObject({ path: `${API}/plugs`, query: '', payload: { name: plug.name, address: '192.168.254.21', password: 'synthetic bench password' } });
  await capture(setup(page), info, 'setup-desktop');

  await page.getByRole('button', { name: 'Environmental Setup', exact: true }).click();
  await expect(fanHeading(page)).toBeVisible();
  await fanHeading(page).click();
  const switcher = fanControl(page);
  const picker = fans(page).locator('[data-plug-choice]');
  await expect(switcher).toHaveCount(1);
  await expect(fans(page).locator('[data-plug-hours]')).toHaveText('2 daily cycles: 08:00–08:30, 17:30–19:45');
  await expect(switcher).toHaveAttribute('aria-disabled', 'false');
  await expect(picker.locator('option')).toHaveText(['Choose a plug', plug.name, backupPlug.name]);
  await picker.selectOption(plug.id);
  await capture(fans(page), info, 'fans-desktop');
  await switcher.focus();
  await page.keyboard.press('Space');
  const dialog = page.getByRole('dialog', { name: 'Link a dedicated test bulb?' });
  const confirm = dialog.getByRole('button', { name: 'Link bench plug' });
  await expect(confirm).toBeDisabled();
  await expect(dialog).toContainText('08:00–08:30');
  await expect(dialog).toContainText('17:30–19:45');
  await page.keyboard.press('Escape');
  await expect(switcher).toBeFocused();
  expect(calls.filter(call => call.method === 'PUT')).toHaveLength(0);
  await page.keyboard.press('Space');
  await dialog.getByRole('checkbox', { name: /physically separate from any enclosure/ }).check();
  await confirm.click();
  await expect(switcher).toBeChecked();
  await expect(fanStatus(page)).toContainText('Pending');
  expect(calls.find(call => call.method === 'PUT')).toMatchObject({ payload: { target: 'ventilation', plugId: plug.id, bulbOnly: true,
    expectedSchedule: { intervals: expect.any(Array), timezone } } });

  const end = fans(page).getByLabel('End', { exact: true }).last();
  await end.fill('20:00');
  await expect(fans(page)).toContainText('Unsaved schedule changes do not change');
  const save = page.getByRole('button', { name: 'Save Environmental Setup Settings' });
  await save.click();
  await expect(fans(page).locator('[data-plug-hours]')).toHaveText('2 daily cycles: 08:00–08:30, 17:30–20:00');
  expect(mock.baseline.schedules.ventilation).toMatchObject({ fans: 'Dual exhaust', airflow: 'Front to rear' });
  expect(mock.baseline.schedules.main_lights[0].id).toBe('main-1');
  await expect(page.locator('#toast-container .toast.success').filter({ hasText: 'Enclosure baseline configuration saved successfully' })).toBeVisible();
  await expect(fanStatus(page)).toContainText('Pending');
  expect(calls.filter(call => call.method === 'PUT')).toHaveLength(1);
  mock.bindings = [{ ...binding, status: 'synced' }];
  await expect(fanStatus(page)).toContainText('Schedule verified on the plug', { timeout: 14000 });
  await expect(fanStatus(page)).toContainText('This is not a power reading.');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertSurfaceFits(fans(page), { hasTable: true });
  await capture(fans(page), info, 'fans-mobile');
  await page.setViewportSize({ width: 1280, height: 900 });

  await switcher.focus();
  await page.keyboard.press('Space');
  await expect(fanStatus(page)).toContainText('Stop pending');
  await expect(fanStatus(page)).toContainText('Unplug the test load if you need it to stop now.');
  expect(calls.find(call => call.method === 'DELETE')).toMatchObject({ payload: { target: 'ventilation', bindingId: 'binding-1' } });
  await page.getByRole('button', { name: 'Setup & Hardware', exact: true }).click();
  await expect(setup(page)).toContainText('Stop pending');
  await expect(setup(page).locator('#smart-plug-list li').first()).toContainText('Reserved (Ventilation) · Stop sync to remove');
  await expect(setup(page).locator('#smart-plug-list li').first().getByRole('button', { name: /Remove/ })).toHaveCount(0);
  const removeSpare = setup(page).getByRole('button', { name: `Remove ${backupPlug.name}` });
  await removeSpare.click();
  const removeDialog = page.getByRole('dialog', { name: 'Remove registered plug?' });
  await expect(removeDialog).toContainText(`Remove “${backupPlug.name}” from Gaia?`);
  await removeDialog.getByRole('button', { name: 'Remove plug' }).click();
  await expect(setup(page).locator('#smart-plug-inventory-status')).toHaveText('Plug removed.');
  await expect(setup(page).locator('#smart-plug-inventory-heading')).toHaveText('Registered plugs (1 of 20)');
  expect(calls.find(call => call.method === 'DELETE' && call.path === `${API}/plugs`)).toMatchObject({ query: '', payload: { plugId: backupPlug.id } });
  await expect(setup(page).locator('#smart-plug-name')).toBeFocused();

  await experiment(page).click();
  await expect(page.locator('#experimental-smart-plug-sync-status')).toContainText('Stop all linked schedules first.');
  await expect(experiment(page)).toBeChecked();
  await expect(setup(page)).toContainText('Stop pending');
  expect(calls.filter(call => call.method === 'GET').every(call => call.query === '')).toBe(true);
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('one control per equipment schedule supports simultaneous target links', async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { mock, calls, errors, consoleErrors } = await mockHardware(page, { enabled: true, plugs: [plug, backupPlug] });
  await page.goto(fansUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(fanControl(page)).toHaveCount(1);
  await expect(fans(page).getByRole('table', { name: 'Fan Schedule' }).locator('tbody tr')).toHaveCount(2);
  await expect(fans(page).locator('[data-plug-hours]')).toHaveText('2 daily cycles: 08:00–08:30, 17:30–19:45');
  await capture(fans(page), info, 'fans-desktop');

  async function link(section, plugId) {
    await section.locator('[data-plug-choice]').selectOption(plugId);
    await section.getByRole('switch').click();
    const dialog = page.getByRole('dialog', { name: 'Link a dedicated test bulb?' });
    await dialog.getByRole('checkbox', { name: /physically separate from any enclosure/ }).check();
    await dialog.getByRole('button', { name: 'Link bench plug' }).click();
    await expect(section.getByRole('switch')).toBeChecked();
  }

  await link(page.locator('#smart-plug-fan-section'), plug.id);
  await page.getByRole('button', { name: 'Lighting Schedules', exact: true }).click();
  const lighting = page.locator('#settings-lighting-section');
  const main = page.locator('#smart-plug-main-lights-section');
  const uvb = page.locator('#smart-plug-uvb-lights-section');
  await expect(main.getByRole('switch')).toHaveCount(1);
  await expect(uvb.getByRole('switch')).toHaveCount(1);
  await expect(main.locator('[data-plug-choice] option')).toHaveText(['Choose a plug', backupPlug.name]);
  await capture(lighting, info, 'lighting-desktop');
  await link(main, backupPlug.id);
  expect(calls.filter(call => call.method === 'PUT').map(call => call.payload.target)).toEqual(['ventilation', 'main_lights']);

  await page.getByRole('button', { name: 'Fogger & Misting Schedules', exact: true }).click();
  const water = page.locator('#settings-water-cycles-section');
  await expect(page.locator('#smart-plug-fogger-section').getByRole('switch')).toHaveCount(1);
  const mist = page.locator('#smart-plug-mist-king-section');
  await expect(mist.getByRole('switch')).toHaveCount(1);
  await expect(mist.locator('[data-plug-hours]')).toHaveText('2 daily cycles: 07:00–07:02, 19:00–19:02');
  await capture(water, info, 'water-desktop');

  await page.getByRole('button', { name: 'Setup & Hardware', exact: true }).click();
  const assignments = page.locator('#smart-plug-assignment-list');
  await expect(assignments.locator('li')).toHaveCount(2);
  await expect(assignments).toContainText('Ventilation');
  await expect(assignments).toContainText('Main Lights');
  await expect(assignments).toContainText(plug.name);
  await expect(assignments).toContainText(backupPlug.name);
  await expect(assignments.getByRole('button', { name: /Stop sync/ })).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await assertSurfaceFits(setup(page));
  await capture(setup(page), info, 'setup-mobile');
  const mainItem = assignments.locator('li').filter({ hasText: 'Main Lights' });
  await mainItem.getByRole('button', { name: /Stop sync/ }).click();
  await expect(mainItem).toContainText('Stop pending');
  const mainStatus = mainItem.locator('[data-plug-status]');
  await expect(mainStatus).toBeFocused();
  // When an earlier assignment disappears on the next poll, focus stays on the surviving Main Lights status.
  mock.bindings = mock.bindings.filter(item => item.target !== 'ventilation');
  await expect(assignments.locator('li')).toHaveCount(1, { timeout: 12000 });
  await expect(mainStatus).toBeFocused();
  expect(calls.find(call => call.method === 'DELETE')).toMatchObject({ payload: { target: 'main_lights', bindingId: 'binding-main_lights' } });
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

async function assertSurfaceFits(panel, { hasTable = false } = {}) {
  const layout = await panel.evaluate((section, checkTable) => {
    const bounds = section.getBoundingClientRect();
    const table = checkTable ? section.querySelector('#table-ventilation') : null;
    return { left: bounds.left, right: bounds.right, viewport: innerWidth,
      localOverflow: section.scrollWidth - section.clientWidth,
      tableOverflow: table ? table.scrollWidth - table.clientWidth : 0,
      root: parseFloat(getComputedStyle(document.documentElement).fontSize) };
  }, hasTable);
  expect(layout.left, JSON.stringify(layout)).toBeGreaterThanOrEqual(0);
  expect(layout.right, JSON.stringify(layout)).toBeLessThanOrEqual(layout.viewport + 1);
  expect(layout.localOverflow, JSON.stringify(layout)).toBeLessThanOrEqual(1);
  expect(layout.tableOverflow, JSON.stringify(layout)).toBeLessThanOrEqual(1);
  return layout;
}

async function assertSetupRhythm(panel, { stacked }) {
  const gaps = await panel.evaluate(card => {
    const box = selector => card.querySelector(selector).getBoundingClientRect();
    const gap = (above, below) => box(below).top - box(above).bottom;
    const inputs = ['smart-plug-name', 'smart-plug-address', 'smart-plug-password'];
    const label = id => `label[for="${id}"]`;
    const lastInputBottom = Math.max(...inputs.map(id => box(`#${id}`).bottom));
    return {
      headingToBench: gap('#smart-plug-sync-heading', '.smart-plug-bench'),
      explanationToStatus: gap('.smart-plug-bench + .section-desc', '#smart-plug-setup-status'),
      statusToRefresh: gap('#smart-plug-setup-status', '#smart-plug-setup-retry'),
      registerTitleToCopy: gap('.smart-plug-register h4', '.smart-plug-register h4 + p'),
      copyToGuide: gap('.smart-plug-register h4 + p', '.smart-plug-setup-guide'),
      guideToFields: gap('.smart-plug-setup-guide', label(inputs[0])),
      guideSummaryHeight: box('.smart-plug-setup-guide > summary').height,
      labelsToInputs: inputs.map(id => gap(label(id), `#${id}`)),
      betweenFields: inputs.slice(1).map((id, index) => gap(`#${inputs[index]}`, label(id))),
      fieldsToAction: box('.smart-plug-register button[type="submit"]').top - lastInputBottom
    };
  });
  expect(gaps.headingToBench).toBeGreaterThanOrEqual(16);
  expect(gaps.explanationToStatus).toBeGreaterThanOrEqual(20);
  expect(gaps.statusToRefresh).toBeGreaterThanOrEqual(8);
  expect(gaps.statusToRefresh).toBeLessThanOrEqual(12);
  expect(gaps.registerTitleToCopy).toBeGreaterThanOrEqual(8);
  expect(gaps.copyToGuide).toBeGreaterThanOrEqual(8);
  expect(gaps.guideToFields).toBeGreaterThanOrEqual(16);
  expect(gaps.guideSummaryHeight).toBeGreaterThanOrEqual(44);
  gaps.labelsToInputs.forEach(gap => expect(gap).toBeGreaterThanOrEqual(8));
  if (stacked) gaps.betweenFields.forEach(gap => expect(gap).toBeGreaterThanOrEqual(16));
  expect(gaps.fieldsToAction).toBeGreaterThanOrEqual(20);
  return gaps;
}

test('setup and registration keep their spacing when a plug status check fails', async ({ page }, info) => {
  const { mock, calls, errors, consoleErrors } = await mockHardware(page, { enabled: true, plugs: [plug] });
  const card = setup(page);
  const status = card.locator('#smart-plug-setup-status');
  const refresh = card.getByRole('button', { name: 'Refresh plug status' });
  const sizes = [
    { name: 'desktop', width: 1280, height: 900 },
    { name: '390', width: 390, height: 844 },
    { name: '320-text-200', width: 320, height: 844, enlarged: true }
  ];
  const measurements = {};
  await page.goto(setupUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  for (const { name, width, height, enlarged } of sizes) {
    await page.setViewportSize({ width, height });
    if (enlarged) await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    await expect.poll(async () => (await assertSurfaceFits(card)).root).toBe(enlarged ? 32 : 16);
    await expect(status).toHaveText('Ready to add a local bench plug.');
    await expect(refresh).toBeVisible();
    const options = { stacked: width < 500 };
    measurements[`${name}-ready`] = await assertSetupRhythm(card, options);
    await capture(card, info, `setup-spacing-${name}-ready`);

    mock.failStatus = true;
    await refresh.click();
    await expect(status).toContainText('Couldn’t load plug status.');
    await expect(refresh).toBeEnabled();
    await assertSurfaceFits(card);
    measurements[`${name}-stale`] = await assertSetupRhythm(card, options);
    await capture(card, info, `setup-spacing-${name}-stale`);

    mock.failStatus = false;
    await refresh.click();
    await expect(status).toHaveText('Ready to add a local bench plug.');
  }
  await writeFile(info.outputPath('setup-spacing-measurements.json'), JSON.stringify(measurements));
  expect(calls.every(call => call.method === 'GET')).toBe(true);
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('bench controls reflow at 320px and 390px, including at 200% text', async ({ page }, info) => {
  const { errors, consoleErrors } = await mockHardware(page, { enabled: true, plugs: [plug], bindings: [{ ...binding, status: 'stop_pending' }] });
  await page.goto(fansUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(fanStatus(page)).toContainText('Stop pending');
  await expect(fans(page).getByLabel('Start', { exact: true }).last()).toHaveValue('17:30');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const scale of [100, 200]) {
      const tag = scale === 200 ? await page.addStyleTag({ content: 'html { font-size: 200% !important; }' }) : null;
      await expect.poll(async () => (await assertSurfaceFits(fans(page), { hasTable: true })).root).toBe(scale === 200 ? 32 : 16);
      const table = fans(page).getByRole('table', { name: 'Fan Schedule', exact: true });
      await expect(table.getByRole('rowgroup')).toHaveCount(2);
      await expect(table.getByRole('row').first().getByRole('columnheader')).toHaveText(['Label', 'Start', 'End', 'Venting Description', 'Max %', 'Chart Preview', 'Actions']);
      const timingRow = table.getByRole('row').last();
      await expect(timingRow).toHaveCSS('display', 'grid');
      await expect(timingRow.getByRole('cell')).toHaveCount(7);
      await expect(timingRow.getByRole('cell').nth(1).getByLabel('Start', { exact: true })).toHaveValue('17:30');
      await expect(fanControl(page)).toHaveAttribute('aria-disabled', 'true');
      await expect(fanStatus(page)).toHaveAttribute('role', 'status');
      await capture(fans(page), info, `fan-stop-${width}-${scale}`);
      await page.getByRole('button', { name: 'Setup & Hardware', exact: true }).click();
      await expect(setup(page)).toContainText('Stop pending');
      await assertSurfaceFits(setup(page));
      await capture(setup(page), info, `setup-stop-${width}-${scale}`);
      await page.getByRole('button', { name: 'Environmental Setup', exact: true }).click();
      await expect(fanStatus(page)).toContainText('Stop pending');
      if (tag) await tag.evaluate(element => element.remove());
    }
  }
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('the legacy auth-disabled Owner never sees or requests smart-plug capability', async ({ page }) => {
  const { calls } = await mockHardware(page, { enabled: true, authStatus: { enabled: false, authenticated: false, role: 'owner' } });
  await page.goto(fansUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(fans(page).getByLabel('Start', { exact: true }).last()).toHaveValue('17:30');
  await expect(page.locator('#smart-plug-fan-section')).toBeHidden();
  await page.getByRole('button', { name: 'Setup & Hardware', exact: true }).click();
  await expect(page.locator('#experimental-features-section')).toBeVisible();
  await expect(experiment(page)).toHaveCount(0);
  await expect(setup(page)).toBeHidden();
  expect(calls).toEqual([]);
});

test('Fans & Ventilation offers a shortcut to Setup & Hardware when no plugs are registered', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { errors, consoleErrors } = await mockHardware(page, { enabled: true, plugs: [] });
  await page.goto(fansUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const shortcut = page.locator('#smart-plug-fan-section [data-plug-open-setup]');
  await expect(shortcut).toBeVisible();
  await expect(shortcut).toHaveText('Go to Setup & Hardware');

  // Dirty the fan timing form first, then verify unsaved-changes confirmation protects the draft on Cancel.
  const endInput = fans(page).getByLabel('End', { exact: true }).last();
  await endInput.fill('20:15');
  await shortcut.click();
  const switchDialog = page.getByRole('dialog', { name: 'Switch Settings page?' });
  await expect(switchDialog).toBeVisible();
  await switchDialog.getByRole('button', { name: 'Stay here' }).click();
  await expect(switchDialog).toBeHidden();
  await expect(setup(page)).toBeHidden();
  await expect(endInput).toHaveValue('20:15');

  // Clicking again and confirming switches to Setup & Hardware and moves focus into Smart Plug Sync.
  await shortcut.click();
  await expect(switchDialog).toBeVisible();
  await switchDialog.getByRole('button', { name: 'Switch page' }).click();
  await expect(setup(page)).toBeVisible();
  await expect(setup(page).locator('#smart-plug-setup-status')).toHaveText('Ready to add a local bench plug.');
  await expect(page.locator('#smart-plug-sync-heading, #smart-plug-name').first()).toBeVisible();
  expect(await page.evaluate(() => ['smart-plug-sync-heading', 'smart-plug-name'].includes(document.activeElement?.id))).toBe(true);
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('live power telemetry, bounded manual override, and operational audit log work and reflow cleanly', async ({ page }, info) => {
  const now = Date.now();
  const meteredPlug = {
    ...plug,
    health: { reachability: 'reachable', lastSeenMs: now - 4000, lastCheckedMs: now - 4000, consecutiveFailures: 0, lastErrorCode: null, hasElectricalFault: false },
    telemetry: { sampledAtMs: now - 4000, output: true, apowerW: 14.2, voltageV: 120.4, aenergyWh: 145.7, internalTempC: 36.5, errors: [] }
  };
  const faultPlug = {
    ...backupPlug,
    health: { reachability: 'unreachable', lastSeenMs: now - 240000, lastCheckedMs: now - 4000, consecutiveFailures: 3, lastErrorCode: 'transport', hasElectricalFault: true },
    telemetry: { sampledAtMs: now - 240000, output: false, apowerW: 0, voltageV: 120.0, internalTempC: 82.0, errors: ['overtemp'] }
  };
  const audit = {
    events: [
      {
        v: 1, id: 'ev-smoke-1', ts: '2026-12-14T14:30:05.000Z', severity: 'info', category: 'override',
        event: 'override_applied', outcome: 'ok', actor: { type: 'owner', userId: 'synthetic-owner' },
        terrariumId: scope, target: 'ventilation', bindingId: binding.id, plugId: plug.id, plugName: plug.name, reason: null,
        details: { output: true, hardwareToggleAfterSec: 900 }
      },
      {
        v: 1, id: 'ev-smoke-2', ts: '2026-12-14T14:26:10.000Z', severity: 'critical', category: 'telemetry',
        event: 'power_fault_detected', outcome: 'failed', actor: { type: 'device', userId: null },
        terrariumId: scope, target: null, bindingId: null, plugId: backupPlug.id, plugName: backupPlug.name, reason: 'overtemp',
        details: { faults: ['overtemp'], apowerW: 45.2 }
      }
    ],
    hasMore: false, nextCursor: null, unparseableLines: 0,
    storage: { activeBytes: 14540, rotatedBytes: 0, maxTotalBytes: 4 * 1024 * 1024, writeErrorCount: 0 },
    summary24h: { faults: 1, criticals: 1, overrides: 1, triggerRuns: 4 }
  };
  const { calls, errors, consoleErrors } = await mockHardware(page, {
    enabled: true, plugs: [meteredPlug, faultPlug], bindings: [{ ...binding, status: 'synced', output: true }], audit
  });

  // 1. Setup & Hardware: live telemetry, fault badge, Check now probe, and collapsible Operational Audit Log
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(setupUrl);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(setup(page)).toContainText('14.2 W');
  await expect(setup(page)).toContainText('Plug 36.5 °C');
  await expect(setup(page)).toContainText('Fault: Overtemp');
  await setup(page).getByRole('button', { name: `Check health for ${plug.name}` }).click();
  await expect(setup(page).locator('#smart-plug-inventory-status')).toHaveText('Plug health readback updated.');
  expect(calls.some(c => c.path === `${API}/plugs/probe` && c.method === 'POST')).toBe(true);

  const auditDetails = setup(page).locator('#smart-plug-audit-details');
  await auditDetails.locator('summary').click();
  await expect(setup(page).locator('#smart-plug-audit-list li')).toHaveCount(2);
  await expect(setup(page).locator('#smart-plug-audit-summary')).toContainText('1 fault');
  await assertSurfaceFits(setup(page));
  await capture(setup(page), info, 'babylon-setup-telemetry-audit-desktop');

  // 2. Environmental Setup: telemetry disclaimer + bounded manual override start, active countdown, and cancel
  await page.getByRole('button', { name: 'Environmental Setup', exact: true }).click();
  await page.getByRole('button', { name: 'Fans & Ventilation', exact: true }).click();
  const fanPanel = page.locator('#smart-plug-fan-section');
  await expect(fanPanel.locator('[data-plug-telemetry]')).toContainText('Plug electrical readback only');
  await fanPanel.locator('[data-plug-override-disclosure] > summary').click();
  await fanPanel.locator('[data-plug-override-start]').click();
  const ovDialog = page.getByRole('dialog', { name: /Start temporary override/ });
  await expect(ovDialog).toContainText('auto-off countdown');
  await ovDialog.getByRole('button', { name: /Override ON/i }).click();
  await expect(fanPanel.locator('.smart-plug-override-active')).toContainText('Manual override · On');
  await expect(fanPanel.locator('[data-plug-override-countdown]')).toContainText('left');
  await assertSurfaceFits(fans(page), { hasTable: true });
  await capture(fans(page), info, 'babylon-override-active-desktop');

  // 3. Mobile 390px and narrow 320px + 200% text reflow
  await page.setViewportSize({ width: 390, height: 844 });
  await assertSurfaceFits(fans(page), { hasTable: true });
  await capture(fans(page), info, 'babylon-override-active-390');
  await page.setViewportSize({ width: 320, height: 844 });
  const tag = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  await expect.poll(async () => (await assertSurfaceFits(fans(page), { hasTable: true })).root).toBe(32);
  await capture(fans(page), info, 'babylon-override-active-320-200');
  await tag.evaluate(el => el.remove());

  // 4. Cancel override resumes schedule cleanly
  await page.setViewportSize({ width: 1280, height: 900 });
  await fanPanel.locator('[data-plug-override-cancel]').click();
  await expect(fanPanel.locator('.smart-plug-override-active')).toHaveCount(0);
  expect(calls.some(c => c.path === `${API}/override` && c.method === 'POST')).toBe(true);
  expect(calls.some(c => c.path === `${API}/override` && c.method === 'DELETE')).toBe(true);
  expect(errors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
