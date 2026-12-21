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
test('leaving Trends retires an outstanding refresh and rejects its late reply', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const delay = gate();
  const finished = gate();
  await page.route('**/api/sensor-trends?*', route => {
    const params = new URL(route.request().url()).searchParams;
    const window = { ...createDeterministicWindow(), anchor_at: params.get('as_of'), selected_date: params.get('date') };
    return route.fulfill({ json: createSensorPayload(window) });
  });
  await page.route('**/api/environment-events?*', route => {
    const params = new URL(route.request().url()).searchParams;
    const window = { ...createDeterministicWindow(), anchor_at: params.get('as_of'), selected_date: params.get('date') };
    return route.fulfill({ json: createEnvironmentEventsPayload(window) });
  });
  try {
    await page.goto('/?tab=tab-trends&date=2026-06-19', { waitUntil: 'domcontentloaded' });
    await settled(page);
    await expect(page.locator('#trend-download')).toBeEnabled();
    await page.route('**/api/sensor-trends?*', async route => {
      await delay.promise;
      try { await route.fulfill({ status: 503, json: { error: 'Synthetic late failure' } }); }
      catch { /* Leaving the tab aborts the request. */ }
      finally { finished.release(); }
    });
    const requested = page.waitForRequest('**/api/sensor-trends?*');
    await page.locator('[data-trend-range="7d"]').click();
    await requested;
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('#sensor-trends-card')).toHaveAttribute('aria-busy', 'false');
    delay.release(); await finished.promise;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    await expect(page.locator('#sensor-trends-meta')).toBeEmpty();
    await expect(page.locator('#trends-workspace-status')).toBeEmpty();
    await expect(page.locator('#sensor-trends-state')).toBeEmpty();
    await expect(page.locator('#trend-download')).toBeDisabled();
    await expect(page.locator('#sensor-trends-grid canvas[aria-hidden="false"]')).toHaveCount(0);
    await expect(page.locator('#toast-container')).not.toContainText('Synthetic late failure');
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
    await assertSensorMetadata(page);
    await expect(page.locator('#sensor-trends-grid .chart-series-controls:visible')).toHaveCount(0);
    const pending = await collectLayoutMetrics(page, 'refreshing');
    for (const [index, card] of before.cards.entries()) expect(Math.abs(card.wrapperHeight - pending.cards[index].wrapperHeight)).toBeLessThanOrEqual(2);
    delay.release(); await settled(page);
  } finally { delay.release(); await cleanup(); }
});
for (const outcome of ['success', 'failure', 'focus moved']) {
  test(`a focused Series switch survives a refresh without stealing focus: ${outcome}`, async ({}, info) => {
    const { page, cleanup } = await createSmokePage(test, info);
    const delay = gate();
    try {
      await routeStandardTrends(page);
      await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' });
      await settled(page);
      const card = page.locator('[data-chart-key="sensorTemp"]');
      await card.locator('.chart-series-controls summary').click();
      const series = card.locator('input[data-series-key="temp:warm"]');
      await series.focus();
      await expect(series).toBeFocused();
      await page.route('**/api/sensor-trends?*', async route => {
        await delay.promise;
        return outcome === 'failure' ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: createSensorPayload(createDeterministicWindow('7d')) });
      });
      const chip = page.locator('[data-trend-range="7d"]');
      await chip.evaluate(el => el.click());
      await expect(page.locator('#sensor-trends-card')).toHaveAttribute('aria-busy', 'true');
      const comparison = page.locator('#trend-comparison-select');
      if (outcome === 'focus moved') await comparison.focus();
      delay.release(); await settled(page);
      await expect(outcome === 'success' ? series : outcome === 'failure' ? chip : comparison).toBeFocused();
    } finally { delay.release(); await cleanup(); }
  });
}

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
  await page.route('**/api/sensor-trends?*', route => route.fulfill({ status: failed ? 503 : 200, contentType: 'application/json', body: JSON.stringify(failed ? { error: 'bad URL ?token=PRIVATE' } : createSensorPayload(createDeterministicWindow())) }));
  try {
    await page.goto('/?tab=tab-trends', { waitUntil: 'domcontentloaded' }); await settled(page);
    const card = page.locator('[data-chart-key="sensorTemp"]');
    expect(await page.locator('body').evaluate(el => el.textContent.includes('PRIVATE'))).toBe(false);
    await expect(page.locator('[data-chart-state="error"]')).toHaveCount(4);
    await expect(page.locator('#trends-workspace-status')).toContainText('Check');
    await assertWorkspaceLiveRegion(page);
    await assertSensorMetadata(page, 'Unavailable');
    const retry = page.locator('[data-action="retry-trends"]');
    await expect(retry).toHaveCount(1);
    await retry.focus(); await page.keyboard.press('Enter'); await settled(page);
    await expect(retry).toBeFocused();
    failed = false; await page.keyboard.press('Enter'); await settled(page);
    await expect(page.locator('[data-trend-range="1d"]')).toBeFocused();
    await expect(card).toHaveAttribute('data-chart-outcome', 'populated');
    await assertSensorMetadata(page, /hourly averages · 5 usable rows · server authority/);
    await page.route('**/app/features/trends/sensor-charts.js*', route => route.abort());
    await page.reload({ waitUntil: 'domcontentloaded' }); await settled(page);
    await expect(page.locator('[data-action="reload-app"]')).toBeVisible();
    await expect(page.locator('#tab-trends')).not.toContainText('http');
  } finally { await cleanup(); }
});
test('a failed canvas leaves working plots accessible, with one recovery action', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const sensor = createSensorPayload(createDeterministicWindow());
  Object.assign(sensor.metadata, { source_policy: 'pi_sensor_history', cache_available: true, cache_partial: true });
  await routeStandardTrends(page, { sensor });
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (...args) {
      if (this.id === 'chart-sensor-humidity') throw new Error('private canvas error');
      return original.apply(this, args);
    };
  });
  try {
    await page.goto('/?tab=tab-trends'); await settled(page);
    await assertSensorMetadata(page, /live sensor history/);
    await expect(page.locator('[data-chart-key="sensorHumidity"]')).toHaveAttribute('data-chart-outcome', 'unavailable');
    await expect(page.locator('#sensor-trends-card canvas[aria-hidden="false"]')).toHaveCount(3);
    await expect(page.locator('#sensor-trends-state [data-action="reload-app"]')).toHaveCount(1);
    await expect(page.locator('#trends-workspace-status')).toContainText('partially loaded');
    await expect(page.locator('#tab-trends')).not.toContainText(/partial cache|restored|private canvas/i);
  } finally { await cleanup(); }
});

test('an unavailable current period never borrows previous readings or reports live coverage', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const prior = { ...createDeterministicWindow('1d', '2026-06-12'), key: 'previous_week' };
  const win = { ...createDeterministicWindow(), comparison: prior };
  const sensor = createSensorPayload(win, { empty: true, ambientAvailable: false });
  Object.assign(sensor.metadata, { source_policy: 'pi_sensor_history', available: false, reason: 'no_sensors' });
  sensor.comparison = createSensorPayload(prior);
  await routeStandardTrends(page, { sensor, window: win });
  try {
    await page.goto('/?tab=tab-trends'); await settled(page);
    await page.locator('#trend-comparison-select').selectOption('previous_week'); await settled(page);
    await assertSensorMetadata(page, 'Unavailable');
    await expect(page.locator('#sensor-trends-card canvas[aria-hidden="true"]')).toHaveCount(4);
    await expect(page.locator('#trends-workspace-status')).toContainText('Sensors are not enabled');
    await expect(page.locator('#sensor-trends-state')).toContainText('Comparison unavailable for this period.');
    await expect(page.locator('#trend-download')).toBeDisabled();
  } finally { await cleanup(); }
});

test('absent comparison keeps current plots, explicit gaps and accurate source and event notes', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const sensor = createSensorPayload(createDeterministicWindow(), { ambientAvailable: false });
  sensor.buckets[2] = { ...sensor.buckets[2], temp_c: null, humidity_pct: null, probes: {} };
  Object.assign(sensor.metadata, { source_policy: 'demo_session_cache', cache_partial: true, cache_days: 1, cache_expected_days: 3 });
  await routeStandardTrends(page, { sensor });
  await page.route('**/api/baseline?*', route => route.fulfill({ json: { environment_targets: {
    temperature_day: { min_c: null, max_c: null }, temperature_night: { min_c: '', max_c: 25 },
    temperature_basking: { min_c: null, max_c: 32 }, humidity: { min_pct: ' ', max_pct: null }
  } } }));
  try {
    await page.goto('/?tab=tab-trends'); await settled(page);
    const insights = page.locator('#sensor-insights-grid');
    await expect(insights).toContainText('No target set');
    const bounds = () => page.locator('#chart-sensor-temp').evaluate(el => {
      const chart = window.Chart.getChart(el);
      return [chart.scales.y.min, chart.scales.y.max, chart.options.plugins.telemetryOverlays.targetBands.length];
    });
    const enabled = await bounds();
    expect(enabled[0]).toBeGreaterThan(0);
    expect(enabled[2]).toBe(0);
    await page.locator('#trend-overlay-targets').uncheck(); await settled(page);
    expect(await bounds()).toEqual(enabled);
    await expect(insights).toContainText('Event tracks off');
    await expect(page.locator('#sensor-trends-card')).not.toContainText(/restored/i);
    await expect(page.locator('#sensor-trends-state')).toContainText('1 of 3');
    await page.locator('#trend-overlay-schedules').check(); await settled(page);
    await expect(page.locator('.chart-event-timeline')).toHaveCount(2);
    await expect(insights).toContainText('Temperature and Humidity');
    await page.locator('#trend-comparison-select').selectOption('previous_week'); await settled(page);
    await expect(page.locator('#sensor-trends-state')).toContainText('Comparison unavailable for this period.');
    await expect(page.locator('#trends-workspace-status')).toContainText('Comparison unavailable');
    const evidence = await page.locator('#chart-sensor-temp').evaluate(el => {
      const chart = window.Chart.getChart(el);
      return chart.data.datasets.map((d, i) => [!!d.comparison, d.data[2], chart.getDatasetMeta(i).data[2].skip, !!d.spanGaps]);
    });
    expect(evidence).toEqual([[false, null, true, false], [false, null, true, false]]);
    await page.locator('#trend-overlay-schedules').uncheck(); await settled(page);
    await expect(page.locator('.chart-event-timeline')).toHaveCount(0);
    await expect(insights).toContainText('Event tracks off');
    await expect(insights).not.toContainText('shown below');
  } finally { await cleanup(); }
});

test.describe('touch and clock', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('touch shows and dismisses tooltips; labels, events and tooltip titles follow the clock', async ({ page }) => {
    await page.route('https://**', route => route.fulfill({ body: '' }));
    await page.route('**/api/sensors/map', route => route.fulfill({ json: { probes: [] } }));
    await routeStandardTrends(page);
    await page.goto('/?tab=tab-trends'); await settled(page);
    await expect(page.locator('.sensor-trends-header .section-desc')).toHaveText('Heater cycles and faulty readings are excluded.');
    await expect(page.locator('#chart-meta-sensor-gradient')).toHaveText('Temperature and humidity differences between probes at the same time.');
    const canvas = page.locator('#chart-sensor-temp');
    const title = () => canvas.evaluate(el => window.Chart.getChart(el).options.plugins.tooltip.callbacks.title([{ dataIndex: 4 }]));
    expect(await title()).toContain('4:00 PM');
    expect(await canvas.evaluate(el => window.Chart.getChart(el).data.labels[4])).toBe('4:00 PM');
    await expect(page.locator('.sensor-timing-summary-list')).toContainText('7:00 AM');
    await page.evaluate(() => localStorage.setItem('gaia-clock-format', '24'));
    await page.locator('#trend-overlay-schedules').tap(); await settled(page);
    expect(await title()).toContain('16:00');
    expect(await canvas.evaluate(el => window.Chart.getChart(el).data.labels[4])).toBe('16:00');
    await expect(page.locator('.sensor-timing-summary-list')).toContainText('07:00');
    const visible = () => canvas.evaluate(el => window.Chart.getChart(el).tooltip.opacity > 0);
    await canvas.tap(); await expect.poll(visible).toBe(true);
    await canvas.tap(); await expect.poll(visible).toBe(false);
    await canvas.tap(); await expect.poll(visible).toBe(true);
    await page.keyboard.press('Escape'); await expect.poll(visible).toBe(false);
    await canvas.tap(); await expect.poll(visible).toBe(true);
    await page.locator('#chart-heading-sensor-temp').tap(); await expect.poll(visible).toBe(false);
    await page.setViewportSize({ width: 320, height: 844 });
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    const series = page.locator('[data-chart-key="sensorTemp"] .chart-series-controls');
    await series.locator('summary').tap();
    expect(await series.locator('summary, label, button').evaluateAll(items =>
      items.every(el => el.offsetHeight >= 44 && el.scrollWidth <= el.clientWidth))).toBe(true);
    expect((await collectLayoutMetrics(page, 'touch')).hasHorizontalOverflow).toBe(false);
  });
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
    await expect(notes).toContainText('Instrumentation gap: restored cache covers 1 of 3 days');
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
