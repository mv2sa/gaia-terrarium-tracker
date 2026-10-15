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
  for (let i = 0; i < 30; i++) {
    const result = await context.request.get(`/api/timeline?${new URLSearchParams(query)}`);
    if (result.status() !== 202) { expect(result.status(), await result.text()).toBe(200); return result.json(); }
    expect(result.headers()['retry-after']).toBe('1');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Composed timeline did not finish within the bounded preparation wait');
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
  await card.locator('.overview-probe-disclosure summary').click();
  await expect(card).toContainText('Forest floor');
  await card.locator('.overview-targets summary').click();
  await expect(card).toContainText('22°C');
  await expect(card).toContainText('File modified, not capture time');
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
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/caretaker-note' && response.request().method() === 'POST');
  await page.locator('#btn-save-note').click();
  await page.locator('#system-dialog-confirm').click();
  const saveResponse = await saved;
  expect(saveResponse.status()).toBe(200);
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
  await expect(card).toContainText('Selected probe mean');
  const actual = await (await context.request.get('/api/overview')).json();
  const mean = actual.items.find(item => item.terrarium.id === 'fern-house').sensors.overview.mean;
  await expect(card.locator('.overview-mean-metric').first()).toContainText(`${mean.temperature.count} of 2`);
  // The fixture's deliberately historical sensor clock may be stale: never manufacture
  // contributors simply to obtain a nonempty mean in this real-service journey.
  if (mean.temperature_c === null) await expect(card.locator('.overview-mean-metric').first()).toContainText('Not recorded');
  else await expect(card.locator('.overview-mean-metric').first()).toContainText(`${Math.round(mean.temperature_c)}°C`);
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
  expect((await context.request.post('/api/demo/provision')).status()).toBe(201);
  await page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    await ctx.deps.fetchTerrariums();
    document.getElementById('overview-reading-form').dispatchEvent(new Event('submit', { cancelable: true }));
  });
  await expect(page.locator('#overview-reading-form [type="submit"]')).toBeDisabled();
  expect(posts).toHaveLength(0);
  expect((await context.request.post('/api/demo/reset')).status()).toBe(200);
  await page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    await ctx.deps.fetchTerrariums();
    document.getElementById('overview-reading-form').dispatchEvent(new Event('submit', { cancelable: true }));
  });
  expect(posts).toHaveLength(0);
});
