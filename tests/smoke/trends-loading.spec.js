const { expect, test } = require('./smoke-server-fixture');
const { ALL_CHART_KEYS, seedTrendsWorkspace, createDeterministicWindow, createSensorPayload, createEnvironmentEventsPayload, assertAllCardsCovered, assertWorkspaceLiveRegion, assertSensorMetadata, collectLayoutMetrics, createSmokePage, routeStandardTrends } = require('./trends-loading-helpers');
test.beforeEach(seedTrendsWorkspace);
const settled = page => expect(page.locator('#sensor-trends-card')).toHaveAttribute('aria-busy', 'false', { timeout: 15000 });
function gate() { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }

test('sensor first frame stays opaque, dimensioned and announced while data is delayed', async ({}, info) => {
  const { page, consoleErrors, cleanup } = await createSmokePage(test, info);
  const delay = gate(); await routeStandardTrends(page, { gate: delay.promise });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' });
    await assertAllCardsCovered(page); await assertWorkspaceLiveRegion(page);
    const headerCapture = info.outputPath('sensor-metadata-first-frame.png');
    await page.locator('.sensor-trends-header').screenshot({ path: headerCapture });
    await info.attach('sensor metadata first frame', { path: headerCapture, contentType: 'image/png' });
    await assertSensorMetadata(page);
    await expect(page.locator('#trends-workspace-status')).toHaveText('Loading sensor trends…');
    await expect(page.locator('#observation-trends-group')).toHaveCount(0);
    delay.release(); await settled(page);
    await assertSensorMetadata(page, /hourly averages · 5 usable rows · server authority/);
    for (const key of ALL_CHART_KEYS) await expect(page.locator(`[data-chart-key="${key}"]`)).toHaveAttribute('data-chart-outcome', 'populated');
    expect(consoleErrors).toEqual([]);
  } finally { delay.release(); await cleanup(); }
});
test('delayed sensor module keeps the loading shell stable after the network finishes', async ({}, info) => {
  const { page, consoleErrors, cleanup } = await createSmokePage(test, info);
  const delay = gate(); await routeStandardTrends(page);
  await page.route('**/app/features/trends/sensor-charts.js*', async route => { await delay.promise; await route.continue(); });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await assertAllCardsCovered(page);
    const before = await collectLayoutMetrics(page, 'pending');
    expect(before.hasHorizontalOverflow).toBe(false);
    expect(before.cards.every(card => card.wrapperHeight >= 200)).toBe(true);
    delay.release(); await settled(page);
    const after = await collectLayoutMetrics(page, 'ready');
    for (const [index, card] of before.cards.entries()) expect(Math.abs(card.wrapperHeight - after.cards[index].wrapperHeight)).toBeLessThanOrEqual(2);
    expect(consoleErrors).toEqual([]);
  } finally { delay.release(); await cleanup(); }
});
test('sensor charts publish only after afterRender, not network or construction', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info, { instrumentation: true, delayPaint: true });
  await routeStandardTrends(page);
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' });
    await expect.poll(() => page.evaluate(() => window.__deferredAfterRenders.length), { timeout: 15000 }).toBeGreaterThanOrEqual(4);
    await assertAllCardsCovered(page);
    await page.evaluate(() => window.releaseAfterRender()); await settled(page);
    for (const key of ALL_CHART_KEYS) await expect(page.locator(`[data-chart-key="${key}"] canvas`)).toHaveAttribute('aria-hidden', 'false');
  } finally { await cleanup(); }
});
test('refresh covers stale plots without collapsing their geometry and retains focus', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info); await routeStandardTrends(page);
  const delay = gate();
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await settled(page);
    const before = await collectLayoutMetrics(page, 'before');
    await page.route('**/api/sensor-trends?*', async route => { await delay.promise; await route.fulfill({ contentType: 'application/json', body: JSON.stringify(createSensorPayload(createDeterministicWindow('7d'))) }); });
    const chip = page.locator('[data-trend-range="7d"]'); await chip.click();
    await assertAllCardsCovered(page, { state: 'refreshing' }); await expect(chip).toBeFocused();
    const pending = await collectLayoutMetrics(page, 'refreshing');
    for (const [index, card] of before.cards.entries()) expect(Math.abs(card.wrapperHeight - pending.cards[index].wrapperHeight)).toBeLessThanOrEqual(2);
    delay.release(); await settled(page);
  } finally { delay.release(); await cleanup(); }
});
test('a stale delayed response cannot replace a newer range', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info); await routeStandardTrends(page);
  const delay = gate(); let requested = false; let staleRouteSettled = false;
  await page.route('**/api/sensor-trends?*', async route => {
    const range = new URL(route.request().url()).searchParams.get('range');
    if (range === '7d') { requested = true; await delay.promise; }
    try {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(createSensorPayload(createDeterministicWindow(range))) });
    } catch (_) {
      /* aborted old request */
    } finally {
      if (range === '7d') staleRouteSettled = true;
    }
  });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await settled(page);
    await page.locator('[data-trend-range="7d"]').click(); await expect.poll(() => requested).toBe(true);
    await page.locator('[data-trend-range="30d"]').click(); await settled(page);
    const text = await page.locator('#sensor-trends-meta').textContent();
    delay.release();
    await expect.poll(() => staleRouteSettled).toBe(true);
    await page.evaluate(() => new Promise(r => requestAnimationFrame(r)));
    await expect(page.locator('#sensor-trends-meta')).toHaveText(text);
    await expect(page.locator('[data-trend-range="30d"]')).toHaveAttribute('aria-pressed', 'true');
  } finally { delay.release(); await cleanup(); }
});
test('empty data and missing ambient reference settle into truthful sensor states', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  await routeStandardTrends(page, { sensor: createSensorPayload(createDeterministicWindow(), { empty: true, ambientAvailable: false }) });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await settled(page);
    await expect(page.locator('[data-chart-key="sensorTemp"]')).toHaveAttribute('data-chart-outcome', 'empty');
    await expect(page.locator('[data-chart-key="sensorHumidity"]')).toHaveAttribute('data-chart-outcome', 'empty');
    await expect(page.locator('[data-chart-key="sensorDelta"]')).toContainText('Room reference unavailable');
    await assertSensorMetadata(page, /hourly averages · 0 usable rows · server authority/);
    await assertWorkspaceLiveRegion(page);
  } finally { await cleanup(); }
});
test('sensor API failures expose working retry and module failures expose reload', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info); await routeStandardTrends(page);
  let failed = true;
  await page.route('**/api/sensor-trends?*', route => route.fulfill({ status: failed ? 503 : 200, contentType: 'application/json', body: JSON.stringify(failed ? { error: 'Sensor unavailable' } : createSensorPayload(createDeterministicWindow())) }));
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await settled(page);
    const card = page.locator('[data-chart-key="sensorTemp"]'); await expect(card).toContainText('Sensor unavailable');
    await assertSensorMetadata(page, 'Unavailable');
    failed = false; await card.locator('[data-action="retry-trends"]').click(); await settled(page);
    await expect(card).toHaveAttribute('data-chart-outcome', 'populated');
    await assertSensorMetadata(page, /hourly averages · 5 usable rows · server authority/);
    await page.route('**/app/features/trends/sensor-charts.js*', route => route.abort());
    await page.reload({ waitUntil: 'domcontentloaded' }); await settled(page);
    await expect(card.locator('[data-action="reload-app"]')).toBeVisible();
  } finally { await cleanup(); }
});
test('partial restored cache keeps metadata, coverage and unavailable-source notices', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const sensor = createSensorPayload(createDeterministicWindow(), { ambientAvailable: false });
  Object.assign(sensor.metadata, { source_policy: 'restored_sensor_cache', live_pi_unavailable: true, cache_partial: true, cache_days: 1, cache_expected_days: 3 });
  await routeStandardTrends(page, { sensor, env: createEnvironmentEventsPayload(sensor.window, { unavailable: true }) });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await settled(page);
    await assertSensorMetadata(page, /hourly averages · 5 usable rows · restored local cache/);
    const notes = page.locator('#sensor-trends-state');
    await expect(notes).toContainText('Showing restored sensor history from local cache; live sensor telemetry is unavailable.');
    await expect(notes).toContainText('Instrumentation gap: restored cache covers 1 of 3 day(s)');
    await expect(notes).toContainText('Room Reference delta unavailable');
    await expect(notes).toContainText('Environmental timing unavailable');
    for (const key of ['sensorTemp', 'sensorHumidity', 'sensorGradient']) {
      const card = page.locator(`[data-chart-key="${key}"]`);
      await expect(card).toHaveAttribute('data-chart-outcome', 'partial');
      await expect(card.locator('[data-chart-slot="notes"]')).toContainText('Partial cache');
      await expect(card.locator('canvas')).toHaveAttribute('aria-hidden', 'false');
    }
    await expect(page.locator('[data-chart-key="sensorDelta"]')).toHaveAttribute('data-chart-outcome', 'unavailable');
    await assertWorkspaceLiveRegion(page);
  } finally { await cleanup(); }
});
test('hidden-tab activation resynchronizes sensor chart geometry', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info); const delay = gate(); await routeStandardTrends(page, { gate: delay.promise });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await assertAllCardsCovered(page);
    await page.locator('[data-tab="tab-timeline"]').click(); await page.setViewportSize({ width: 390, height: 844 }); delay.release();
    await page.locator('[data-tab="tab-trends"]').click(); await settled(page);
    expect((await collectLayoutMetrics(page, 'activated')).hasHorizontalOverflow).toBe(false);
    for (const key of ALL_CHART_KEYS) await expect(page.locator(`[data-chart-key="${key}"] canvas`)).toHaveAttribute('aria-hidden', 'false');
  } finally { delay.release(); await cleanup(); }
});
test('loading and populated sensor states stay contained across responsive viewports', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info); const delay = gate(); await routeStandardTrends(page, { gate: delay.promise });
  const viewports = [{ width: 320, height: 700 }, { width: 390, height: 844 }, { width: 700, height: 900 }, { width: 844, height: 390 }, { width: 1280, height: 900 }];
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' });
    for (const viewport of viewports) { await page.setViewportSize(viewport); await assertAllCardsCovered(page); expect((await collectLayoutMetrics(page, 'loading')).hasHorizontalOverflow).toBe(false); }
    delay.release(); await settled(page);
    for (const viewport of viewports) { await page.setViewportSize(viewport); expect((await collectLayoutMetrics(page, 'populated')).hasHorizontalOverflow).toBe(false); }
  } finally { delay.release(); await cleanup(); }
});
test('reduced motion preserves a static loading ring and text', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info, { reducedMotion: 'reduce' }); const delay = gate(); await routeStandardTrends(page, { gate: delay.promise });
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await assertAllCardsCovered(page);
    const spinner = page.locator('[data-chart-key="sensorTemp"] .chart-state-spinner');
    await expect(spinner).toBeVisible(); await expect(spinner).toHaveCSS('animation-name', 'none');
  } finally { delay.release(); await cleanup(); }
});
