'use strict';
const { test, expect } = require('@playwright/test');
const { createHash } = require('crypto');
const { startComposedFixture } = require('../helpers/ex03-composed-fixture');
const { getInventoryOriginal, settleInventoryRequests } = require('../helpers/ex03-inventory-transport');

let fixture, context, page;
const owner = { email: 'composed-owner@example.test', password: 'synthetic-composed-password' };

test.beforeEach(async ({ browser }) => {
  fixture = await startComposedFixture();
  context = await browser.newContext({ baseURL: fixture.baseURL, viewport: { width: 1280, height: 900 } });
  // Fonts only. All application endpoints and media are served by real composition.
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  page = await context.newPage();
  expect((await context.request.get('/api/overview')).status()).toBe(401);
  expect((await context.request.get('/api/auth/status')).ok()).toBe(true);
  const setup = await context.request.post('/api/auth/setup', { data: { setupToken: await fixture.command('token'), username: 'ComposedOwner', ...owner, confirmPassword: owner.password } });
  expect(setup.status(), await setup.text()).toBe(200);
});

test.afterEach(async () => {
  try { await context?.close(); } finally { await fixture?.stop(); }
});

async function timeline(query) {
  let result;
  const retryAfterValues = [];
  await expect.poll(async () => {
    result = await context.request.get(`/api/timeline?${new URLSearchParams(query)}`);
    if (result.status() === 202) retryAfterValues.push(result.headers()['retry-after']);
    return result.status();
  }, { timeout: 3000, intervals: [100] }).not.toBe(202);
  expect(result.status(), await result.text()).toBe(200);
  expect(retryAfterValues.every(value => value === '1')).toBe(true);
  return result.json();
}

async function assertMedia(media, expectedBytes) {
  const original = await context.request.get(media.original_url);
  expect(original.status(), await original.text().catch(() => '')).toBe(200);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  expect(hash(await original.body())).toBe(hash(expectedBytes));
  const thumbnail = await context.request.get(media.thumbnail_url);
  expect(thumbnail.status()).toBe(200);
  expect(thumbnail.headers()['content-type']).toMatch(/image\/jpeg/);
  expect((await thumbnail.body()).subarray(0, 2)).toEqual(Buffer.from([255, 216]));
}

test('composed fleet → paged timeline preserves every revision, real thumbnails and refreshed original references', async () => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const overviewResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/overview');
  await page.goto(`/?date=${fixture.day}`);
  const overview = await (await overviewResponse).json();
  expect(overview.items.map(item => item.terrarium.id).sort()).toEqual(['dune-house', 'fern-house']);
  const fern = overview.items.find(item => item.terrarium.id === 'fern-house');
  const dune = overview.items.find(item => item.terrarium.id === 'dune-house');
  expect(fern.sensors.probes).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Canopy', temperature_c: 27.3, humidity_pct: 68 })]));
  expect(fern.sensors.probes).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Forest floor', temperature_c: 22.4, humidity_pct: 81 })]));
  expect(fern.sensors.probes[0].observed_at).toBe(`${fixture.day}T11:00:00.000Z`);
  expect(fern.camera.source_time).toBe(`${fixture.day}T13:00:00.000Z`);
  expect(fern.camera.timestamp_basis).toBe('filesystem_mtime');
  expect(dune.targets.status).toBe('unavailable');
  expect(dune.sensors.status).toBe('unavailable');
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  await expect(page.locator('[data-overview-refresh]')).toBeHidden();
  await expect(page.locator('#overview-status')).toHaveClass('visually-hidden');
  await expect(page.locator('#date-select')).toBeHidden();
  const card = page.locator('[data-enclosure="fern-house"]');
  await expect(card).toContainText('27°C');
  await expect(card).toContainText('68%');
  await expect(card.locator('.overview-camera .photo-details')).toHaveCount(0);
  const overviewPhoto = card.locator('.overview-camera .evidence-image-button');
  await expect(overviewPhoto).toHaveAccessibleName(/Open photo:.*File modified/);
  await expect(overviewPhoto).toHaveAttribute('data-caption', /File modified/);
  await card.locator('.overview-probe-disclosure summary').click();
  await expect(card).toContainText('Forest floor');
  await card.locator('.overview-targets summary').click();
  await expect(card).toContainText('22°C');
  await expect(card.locator('img')).toHaveJSProperty('complete', true);
  await expect.poll(() => card.locator('img').evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
  expect(await card.locator('img').evaluate(image => image.naturalWidth)).toBeLessThanOrEqual(512);
  await assertMedia(fern.camera.media, Buffer.from(fixture.original, 'base64'));

  const preparations = [];
  page.on('response', response => { if (new URL(response.url()).pathname === '/api/timeline') preparations.push(response.status()); });
  await card.locator('[data-scoped-view="tab-timeline"]').click();
  await expect(page.locator('#timeline-list .timeline-entry')).toHaveCount(50);
  expect(preparations).toContain(202);
  await expect(page.locator('#timeline-list')).toContainText('Earlier revision');
  const more = page.locator('[data-timeline-more]');
  await more.click();
  await expect(page.locator('#timeline-list .timeline-entry')).toHaveCount(57);
  await expect(more).toBeFocused();
  for (let i = 1; i <= 55; i++) await expect(page.locator('.raw-note-text', { hasText: new RegExp(`^Synthetic caretaker revision ${i}$`) })).toHaveCount(1);
  await expect(page.locator('#timeline-list')).toContainText('Undated uploads');
  const originalButton = page.locator('.timeline-entry-upload [data-evidence-original]');
  const before = await originalButton.getAttribute('data-evidence-original');
  await originalButton.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#lightbox-img')).toHaveJSProperty('naturalWidth', 960);
  await page.keyboard.press('Escape');
  await expect(originalButton).toBeFocused();
  await expect(page.locator('.timeline-entry-camera .photo-caption-date')).toContainText('12:00:00');
  await expect(page.locator('[data-timeline-refresh]')).toBeHidden();
  await expect(page.locator('[data-timeline-stop], #timeline-sources')).toHaveCount(0);
  await page.locator('[data-timeline-type="camera"]').click();
  await page.locator('[data-timeline-type="note"]').click();
  await expect(page.locator('.timeline-entry-upload')).toHaveCount(1);
  // A successful note save triggers the callable refresh path; success has no
  // routine Refresh control. Exercise that same path without changing records.
  await page.evaluate(async () => { const moduleUrl = new URL('/app/runtime-context.js', location.href); const module = await import(moduleUrl.href); await module.appContext.actions.refreshTimeline(); });
  await expect(originalButton).not.toHaveAttribute('data-evidence-original', before);
  const renewed = await originalButton.getAttribute('data-evidence-original');
  expect(await (await context.request.get(renewed)).body()).toEqual(Buffer.from(fixture.original, 'base64'));
  expect((await context.request.get('/api/timeline?terrarium=not-registered')).status()).toBe(404);
  expect((await context.request.get(renewed.replace('fern-house', 'dune-house'))).status()).toBe(404);
  expect((await context.request.get('/api/overview?terrarium=fern-house')).status()).toBe(400);
  expect(errors).toEqual([]);
});

test('composed Keeper reads and demo reset keep workspace-only registry, cursors and media isolated', async () => {
  await fixture.command('keeper');
  await context.request.post('/api/auth/logout');
  const login = await context.request.post('/api/auth/login', { data: { email: 'composed-keeper@example.test', password: owner.password } });
  expect(login.status(), await login.text()).toBe(200);
  expect((await context.request.get('/api/overview')).status()).toBe(200);
  const real = await timeline({ terrarium: 'fern-house', start: fixture.day, end: fixture.day, types: 'upload', limit: '1' });
  await assertMedia(real.items[0].media, Buffer.from(fixture.original, 'base64'));
  await context.request.post('/api/auth/logout');
  expect((await context.request.post('/api/auth/login', { data: owner })).status()).toBe(200);
  // UI Reset uses the server's default anchor. Provision with that same default,
  // rather than comparing two intentionally different calendar scenarios.
  const provision = await context.request.post('/api/demo/provision');
  expect(provision.status(), await provision.text()).toBe(201);
  const workspace = await provision.json();
  const registryResponse = await context.request.get('/api/terrariums');
  const registry = await registryResponse.json();
  expect(registry.scope).toBe('demo');
  expect(registry.terrariums.map(row => row.id)).not.toContain('fern-house');
  const piBefore = await fixture.command('pi-count');
  const query = { terrarium: 'demo-arcadia', start: workspace.anchorDate, end: workspace.anchorDate, types: 'camera', limit: '1' };
  const first = await timeline(query);
  expect(first.next_cursor).toBeTruthy();
  const beforeReset = await timeline({ ...query, limit: '100' });
  expect(beforeReset.next_cursor).toBeNull();
  // A pooled client socket can be reused at the server idle-timeout boundary; close only these inventory GETs.
  const originalInventory = async items => settleInventoryRequests(items.map(async item => {
    const response = await getInventoryOriginal(context.request, item.media.original_url);
    expect(response.status()).toBe(200);
    return `${item.time.at}|${createHash('sha256').update(await response.body()).digest('hex')}`;
  }));
  const beforeInventory = (await originalInventory(beforeReset.items)).sort();
  const old = first.items[0].media;
  const demoBytes = await (await context.request.get(old.original_url)).body();
  await assertMedia(old, demoBytes);
  expect((await context.request.get(real.items[0].media.original_url)).status()).toBe(404);
  await page.goto(`/?date=${workspace.anchorDate}`);
  await expect(page.locator('#overview-grid .overview-card')).toHaveCount(1);
  await expect(page.locator('#overview-grid')).toContainText('Arcadia');
  await expect(page.locator('#overview-grid')).not.toContainText('Fern House');
  await page.locator('#btn-reset-demo-mode').click();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#btn-reset-demo-mode')).toHaveText('Reset Demo');
  await expect(page.locator('#overview-grid')).toContainText('Arcadia');
  expect((await context.request.get(`/api/timeline?${new URLSearchParams({ ...query, cursor: first.next_cursor })}`)).status()).toBe(409);
  expect((await context.request.get(old.original_url)).status()).toBe(404);
  const next = await timeline(query);
  expect(next.items[0].media.id).not.toBe(old.id);
  // Scope-bound event IDs change on reset, so tied timestamps may have a new
  // first item. Compare the complete timestamp/hash inventory, not array position.
  const afterReset = await timeline({ ...query, limit: '100' });
  expect(afterReset.next_cursor).toBeNull();
  expect((await originalInventory(afterReset.items)).sort()).toEqual(beforeInventory);
  const refreshedBytes = await (await context.request.get(next.items[0].media.original_url)).body();
  await assertMedia(next.items[0].media, refreshedBytes);
  expect(await fixture.command('pi-count')).toBe(piBefore);
});

async function recoverAfterChangingDates(date, resident, draft) {
  const target = page.locator('#caretaker-note-target');
  const picker = page.locator('#date-select');
  const previous = new Date(`${date}T12:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  for (const value of [previous.toISOString().slice(0, 10), date]) {
    await page.locator('#btn-caretaker-cancel-secondary').click();
    const loaded = page.waitForResponse(r => r.url().includes('/api/caretaker-note?') &&
      new URL(r.url()).searchParams.get('date') === value && r.request().method() === 'GET');
    await picker.fill(value);
    await picker.dispatchEvent('change');
    expect((await loaded).status()).toBe(404);
    await page.locator('#btn-caretaker-toggle').click();
    await expect(target).toBeEnabled();
    await expect(target).toHaveValue('');
    await expect(target.locator('option')).toHaveCount(value === date ? 2 : 1);
  }
  await target.selectOption(resident);
  const input = page.locator('#txt-caretaker-note');
  await expect(input).toHaveValue(draft);
  await expect(input).toHaveJSProperty('readOnly', true);
  await expect(page.locator('#btn-save-note')).toBeDisabled();
  await expect(page.locator('#caretaker-resident-status')).toContainText('Copy your note before reloading.');
}

for (const [action, editor] of [['provision', 'enclosure'], ['reset', 'enclosure'], ['exit', 'enclosure'],
  ['exit', 'resident day log'], ['exit', 'resident Notes']]) {
  test(`reload before a late Demo ${action} keeps the ${editor} draft in its original workspace`, async () => {
    const demo = action === 'provision' ? null : await (await context.request.post('/api/demo/provision')).json();
    const exit = action === 'exit';
    const path = exit ? '/api/demo' : `/api/demo/${action}`;
    const enclosure = demo?.terrariumId || 'fern-house';
    const date = demo?.anchorDate || fixture.day;
    const dialog = editor === 'resident Notes';
    const tab = dialog ? 'tab-settings&settings=residents-care' : 'tab-timeline';
    await page.goto(`/?tab=${tab}&terrarium=${enclosure}&date=${date}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    // Only the timeout is simulated. Deliver the captured operation to the same
    // session after reload and the original editor's canonical read.
    const changes = [];
    await page.route(`**${path}`, route => {
      changes.push(route.request().headers()['x-gaia-demo-generation']);
      return route.fulfill({ status: 504, json: {} });
    });
    await page.locator(demo ? `#btn-${action}-demo-mode` : '#btn-start-demo-mode').dispatchEvent('click');
    if (action === 'reset') await page.locator('#system-dialog-confirm').click();
    const retry = page.locator('#app-loading-splash-retry');
    await expect(retry).toBeFocused();
    await Promise.all([page.waitForEvent('domcontentloaded'), retry.click()]);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    if (dialog) {
      await page.locator('#resident-roster [data-resident-notes]').first().click();
      await page.locator('#notes-add').click();
    } else {
      await page.locator('#btn-caretaker-toggle').click();
      if (editor === 'resident day log') await page.locator('#caretaker-note-target').selectOption({ index: 1 });
    }
    const note = page.locator(dialog ? '#notes-text' : '#txt-caretaker-note');
    const save = page.locator(dialog ? '#notes-save' : '#btn-save-note');
    await expect(save).toBeEnabled();
    const overwriting = Boolean(await note.inputValue());
    const draft = 'Synthetic unsaved note from the previous workspace';
    await note.fill(draft);
    expect(changes).toEqual([demo?.generation]);
    const late = await context.request.fetch(path, { method: exit ? 'DELETE' : 'POST',
      headers: demo ? { 'X-Gaia-Demo-Generation': changes[0] } : {} });
    expect(late.ok()).toBe(true);
    const replacement = await late.json();
    expect(replacement.generation).not.toBe(demo?.generation);
    const read = async () => {
      const status = await (await context.request.get('/api/demo/status')).json();
      expect(status.provisioned).toBe(!exit);
      const target = exit ? 'fern-house' : replacement.terrariumId;
      const response = await context.request.get(`/api/caretaker-note?terrarium=${target}&date=${date}`);
      expect(response.ok()).toBe(true);
      const logs = await fixture.command('observation-logs');
      expect(logs.length).toBeGreaterThan(0);
      return { note: await response.json(), logs };
    };
    const before = await read();
    const endpoint = editor === 'enclosure' ? '/api/caretaker-note?' : '/api/resident-notes';
    const posted = page.waitForResponse(r => r.url().includes(endpoint) && r.request().method() === 'POST');
    await save.click();
    if (overwriting) await page.locator('#system-dialog-confirm').click();
    const response = await posted;
    expect(new URL(response.url()).searchParams.get('terrarium')).toBe(enclosure);
    expect(response.request().headers()['x-gaia-workspace']).toBe(demo ? `demo:${demo.generation}` : 'real');
    expect(response.status()).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'DEMO_WORKSPACE_STALE' });
    await expect(note).toHaveValue(draft);
    const status = editor === 'enclosure' ? '#toast-container' : dialog ? '#notes-save-status' : '#caretaker-resident-status';
    await expect(page.locator(status)).toContainText('The workspace changed. Copy your note before reloading.');
    await expect(save).not.toHaveText(/Retry/);
    await expect(save).toBeEnabled({ enabled: editor === 'enclosure' });
    await expect(note).toHaveJSProperty('readOnly', editor !== 'enclosure');
    await expect(note).toBeEnabled();
    expect(await note.evaluate(el => { el.select(); return el.value.slice(el.selectionStart, el.selectionEnd); })).toBe(draft);
    if (editor === 'resident day log') await recoverAfterChangingDates(date, await page.locator('#caretaker-note-target').inputValue(), draft);
    expect(await read()).toEqual(before);
  });
}

test('real caretaker save refreshes Timeline automatically without changing selected sources or date', async () => {
  await page.goto(`/?tab=tab-timeline&terrarium=fern-house&date=${fixture.day}&types=camera,note`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#timeline-list .timeline-entry')).toHaveCount(50);
  const refreshes = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/timeline') refreshes.push(Object.fromEntries(url.searchParams));
  });
  await page.locator('#btn-caretaker-toggle').click();
  await page.locator('#txt-caretaker-note').fill('Real composed automatic note refresh');
  const logs = await fixture.command('observation-logs');
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/caretaker-note' && response.request().method() === 'POST');
  await page.locator('#btn-save-note').click();
  await page.locator('#system-dialog-confirm').click();
  const saveResponse = await saved;
  expect(saveResponse.status()).toBe(200);
  expect(await fixture.command('observation-logs')).not.toEqual(logs);
  expect((await saveResponse.json()).entry).toMatchObject({ timestamp: fixture.saveAt, note: 'Real composed automatic note refresh' });
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await expect(page.locator('#timeline-list .raw-note-text', { hasText: 'Real composed automatic note refresh' })).toHaveCount(1, { timeout: 12000 });
  await expect(page.locator('#timeline-list .timeline-entry')).toHaveCount(50);
  const firstEntry = page.locator('#timeline-list .timeline-entry').first();
  await expect(firstEntry.locator('.raw-note-text')).toHaveText('Real composed automatic note refresh');
  await expect(firstEntry.locator('.evidence-revision')).toHaveCount(0);
  await expect(firstEntry.locator('time')).toHaveAttribute('datetime', fixture.saveAt);
  await expect(page.locator('#date-select')).toHaveValue(fixture.day);
  // Recorded on a later day, still saved and displayed under the captured date.
  expect(fixture.saveAt.slice(0, 10)).not.toBe(fixture.day);
  expect(refreshes.filter(query => query.refresh === 'true')).toHaveLength(1);
  expect(refreshes.every(query => query.terrarium === 'fern-house' && query.start === fixture.day && query.end === fixture.day && query.types === 'camera,note')).toBe(true);
  await expect(page.locator('[data-timeline-type="note"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-timeline-type="upload"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-refresh]')).toBeHidden();
});

test('authenticated composed shared mean save reaches Overview; unavailable source GET retains saved cohort', async () => {
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const summaryRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/overview/sensor-summary') summaryRequests.push(url);
  });
  await page.goto('/?tab=tab-settings&terrarium=fern-house&section=dashboard-config-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-reading-mode')).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Load probe choices', exact: true })).toHaveCount(0);
  await page.locator('#overview-reading-mode').selectOption('mean');
  await page.getByLabel('Canopy', { exact: true }).check();
  await page.getByLabel('Forest floor', { exact: true }).check();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/config' && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Save reading display', exact: true }).click();
  expect((await saved).status()).toBe(200);
  const config = await (await context.request.get('/api/config?terrarium=fern-house')).json();
  expect(config.overviewSensor).toEqual({ mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'fern-house', label: 'Canopy' }, { terrarium: 'fern-house', label: 'Forest floor' }] });
  await page.locator('[data-tab="tab-overview"]').click();
  const card = page.locator('[data-enclosure="fern-house"]');
  await expect(card.locator('[data-summary-metric="temperature"]')).toContainText('24 hrs Temperature Mean');
  const actual = await (await context.request.get('/api/overview')).json();
  const overview = actual.items.find(item => item.terrarium.id === 'fern-house').sensors.overview;
  const selectionKey = overview.summary_key;
  expect(selectionKey).toMatch(/^[a-f0-9]{64}$/);
  await expect.poll(() => summaryRequests.some(url => url.searchParams.get('terrarium') === 'fern-house' && url.searchParams.get('selection') === selectionKey)).toBe(true);
  const summaryResponse = await context.request.get(`/api/overview/sensor-summary?${new URLSearchParams({ terrarium: 'fern-house', selection: selectionKey })}`);
  expect(summaryResponse.status()).toBe(200);
  const summary = await summaryResponse.json();
  expect(summary).toMatchObject({ contract_version: 'overview-sensor-summary-v1', terrarium_id: 'fern-house',
    selection_key: selectionKey, method: 'equal_probe_supported_time_means', window: { duration_ms: 86400000 } });
  expect(summary.source).toBe('pi_sensor_history');
  expect(summary.status).toBe('unavailable');
  expect(summary.reason).toBe('no_supported_data');
  expect(Date.parse(summary.window.end_at) - Date.parse(summary.window.start_at)).toBe(86400000);
  expect(summary.metrics.temperature.expected).toBe(2);
  expect(summary.metrics.humidity.expected).toBe(2);
  const historyDetails = card.locator('[data-overview-detail="history"]');
  const historySummary = historyDetails.locator(':scope > summary');
  await expect(historyDetails).not.toHaveAttribute('open', '');
  await historySummary.focus();
  await page.keyboard.press('Enter');
  await expect(historyDetails).toHaveAttribute('open', '');
  for (const [metric, name, label] of [
    [summary.metrics.temperature, 'temperature', '24 hrs Temperature Mean'],
    [summary.metrics.humidity, 'humidity', '24 hrs Humidity Mean']
  ]) {
    expect(metric).toMatchObject({ status: 'unavailable', value: null, count: 0, expected: 2,
      supported_ms: 0, expected_ms: 2 * 86400000, coverage_pct: 0 });
    expect(metric.contributors).toHaveLength(2);
    expect(metric.contributors.map(contributor => contributor.label)).toEqual(['Canopy', 'Forest floor']);
    expect(metric.contributors.every(contributor => contributor.value === null && contributor.supported_ms === 0 && contributor.coverage_pct === 0 && contributor.reason === 'missing_probe')).toBe(true);
    const metricView = card.locator(`[data-summary-metric="${name}"]`);
    await expect(metricView).toContainText(label);
    await expect(metricView).toContainText('Unavailable');
    const metricDetails = card.locator(`[data-overview-detail="${name}"]`);
    await expect(metricDetails).not.toHaveAttribute('open', '');
    await metricDetails.locator('summary').click();
    await expect(metricDetails).toHaveAttribute('open', '');
    const detailBody = metricDetails.locator('.overview-summary-detail-body');
    await expect(detailBody).toBeVisible();
    await expect(detailBody).toContainText(`${metric.count} of ${metric.expected}`);
  }
  expect((await context.request.get('/api/sensors/latest?terrarium=dune-house&format=v2')).status()).toBe(503);
  const missing = { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'dune-house', label: 'Saved missing probe' }] };
  expect((await context.request.post('/api/config?terrarium=dune-house', { data: { overviewSensor: missing } })).status()).toBe(200);
  await page.goto('/?tab=tab-settings&terrarium=dune-house&section=dashboard-config-section');
  await expect(page.getByRole('button', { name: 'Load probe choices', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-reading-retry]')).toBeVisible();
  await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
  await expect(page.locator('[data-reading-cohort]')).toContainText('Saved missing probe · Unavailable');
  await page.locator('[data-reading-retry]').click();
  await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
  expect((await (await context.request.get('/api/config?terrarium=dune-house')).json()).overviewSensor).toEqual(missing);
  expect(errors).toEqual([]);
});

test('composed workspace reset and ABA without loading B revoke reading authority before any save', async () => {
  await page.goto('/?tab=tab-settings&terrarium=fern-house&section=dashboard-config-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-reading-mode')).toBeEnabled();
  const posts = [];
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/config' && request.method() === 'POST') posts.push(request); });
  await page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const pagingUrl = new URL('/app/features/evidence/paging.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    const { invalidateEvidenceViews } = await import(pagingUrl.href);
    // Actual production invalidators, not the feature's reset method, and no intermediate load.
    ctx.state.activeTerrarium = 'dune-house'; invalidateEvidenceViews(ctx); ctx.actions.invalidateSettingsForms();
    ctx.state.activeTerrarium = 'fern-house'; invalidateEvidenceViews(ctx); ctx.actions.invalidateSettingsForms();
    document.getElementById('overview-reading-form').dispatchEvent(new Event('submit', { cancelable: true }));
  });
  await expect(page.locator('#overview-reading-form [type="submit"]')).toBeDisabled();
  expect(posts).toHaveLength(0);
  await page.locator('[data-reading-retry]').click();
  await expect(page.locator('#overview-reading-form [type="submit"]')).toBeEnabled();
  await page.locator('[data-tab="tab-settings"]').click();
  await page.locator('#settings-subpage-chip-setup-hardware').click();
  const manageToggle = page.locator('#manage-terrariums-section .settings-section-toggle');
  if (await manageToggle.getAttribute('aria-expanded') === 'false') await manageToggle.click();
  await page.locator('#btn-open-onboarding').click();
  await expect(page.locator('#onboarding-overlay')).toBeVisible();
  await expect(page.locator('#btn-start-demo-mode')).toBeEnabled();
  // Keep the wizard's required-name validation settled so blur cannot move the Demo button
  // between pointer-down and pointer-up. No create request is made on this Demo entry path.
  await page.locator('#ob-name').fill('Synthetic demo entry');
  await expect(page.locator('#ob-name')).not.toHaveAttribute('aria-invalid', 'true');
  let releaseDemoRegistry;
  let notifyDemoRegistry;
  let holdDemoRegistry = true;
  const demoRegistryGate = new Promise(resolve => { releaseDemoRegistry = resolve; });
  const demoRegistryRequest = new Promise(resolve => { notifyDemoRegistry = resolve; });
  await page.route('**/api/terrariums**', async route => {
    const response = await route.fetch();
    const registry = await response.json();
    if (holdDemoRegistry && registry.scope === 'demo') {
      holdDemoRegistry = false;
      notifyDemoRegistry(registry);
      await demoRegistryGate;
    }
    await route.fulfill({ response, body: JSON.stringify(registry) });
  });
  const provisionRequests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/demo/provision' && request.method() === 'POST') provisionRequests.push(request);
  });
  const terrariumCreates = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/terrariums' && request.method() === 'POST') terrariumCreates.push(request);
  });
  const provisionResponses = [];
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/api/demo/provision' && response.request().method() === 'POST') provisionResponses.push(response);
  });
  const demoButton = page.locator('#btn-start-demo-mode');
  await expect(demoButton).toBeVisible();
  await demoButton.scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    window.__trustedDemoStartClick = false;
    document.addEventListener('click', event => {
      if (event.target.closest('#btn-start-demo-mode')) window.__trustedDemoStartClick = event.isTrusted;
    }, { capture: true, once: true });
  });
  await demoButton.click();
  expect(await page.evaluate(() => window.__trustedDemoStartClick)).toBe(true);
  await expect(page.locator('#system-dialog-modal')).toContainText('Discard terrarium setup?');
  expect(provisionRequests).toHaveLength(0);
  await page.locator('#system-dialog-confirm').click();
  await expect.poll(() => provisionResponses.length).toBe(1);
  expect(provisionResponses[0].status()).toBe(201);
  expect(provisionRequests).toHaveLength(1);
  expect(terrariumCreates).toHaveLength(0);
  await expect(page.locator('#demo-mode-ribbon')).toBeVisible();
  const incomingRegistry = await demoRegistryRequest;
  expect(incomingRegistry.scope).toBe('demo');
  const demoScope = await page.evaluate(async () => {
    const { appContext: ctx } = await import(new URL('/app/runtime-context.js', location.href).href);
    return { active: ctx.state.demoModeActive, id: ctx.state.demoTerrariumId,
      known: ctx.state.registryReadinessKnown, scope: ctx.state.registryReadinessScope };
  });
  expect(demoScope.active).toBe(true);
  expect(demoScope.known).toBe(false);
  expect(demoScope.scope).toBeNull();
  await page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    document.getElementById('overview-reading-form').dispatchEvent(new Event('submit', { cancelable: true }));
  });
  await expect(page.locator('#overview-reading-form [type="submit"]')).toBeDisabled();
  expect(posts).toHaveLength(0);
  releaseDemoRegistry();
  await expect.poll(async () => page.evaluate(async () => {
    const { appContext: ctx } = await import(new URL('/app/runtime-context.js', location.href).href);
    return { known: ctx.state.registryReadinessKnown, scope: ctx.state.registryReadinessScope };
  })).toEqual({ known: true, scope: `demo:${demoScope.id}` });
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator('#onboarding-overlay')).toBeHidden();
  await page.evaluate(() => {
    history.pushState({}, '', '/?tab=tab-reports&terrarium=unrelated&reportScope=unrelated');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await expect(page.locator('#tab-reports')).toHaveClass(/active/);
  await expect(page.locator('#reports-scope-blocked')).toBeHidden();
  expect(new URL(page.url()).searchParams.get('terrarium')).toBe(demoScope.id);
  expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
  const reviewed = await provisionResponses[0].json();
  expect((await context.request.post('/api/demo/reset', { headers: { 'X-Gaia-Demo-Generation': reviewed.generation } })).status()).toBe(200);
  const resetScope = await page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    const result = await ctx.deps.fetchTerrariums();
    return { result, active: ctx.state.demoModeActive, scope: ctx.state.registryReadinessScope };
  });
  expect(resetScope.result.needsSetup).toBe(false);
  expect(resetScope.active).toBe(true);
  expect(resetScope.scope).toBe(`demo:${demoScope.id}`);
  expect(posts).toHaveLength(0);
});
