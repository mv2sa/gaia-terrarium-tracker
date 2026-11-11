const { expect, test } = require('./smoke-server-fixture');
const { startComposedFixture } = require('../helpers/ex03-composed-fixture');
const fs = require('fs/promises');

const DAY = 86400000, KEY = 'a'.repeat(64);
function item(id) {
  return { terrarium: { id, name: `Example ${id}`, icon: '🌿', theme: 'tropical' },
    sensors: { status: 'available', source: 'pi_latest', live_basis: 'logged', checked_at: '2026-07-10T12:00:00Z',
      probes: [{ label: 'Upper ledge', recorded_label: 'Upper ledge', observed_at: '2026-07-10T11:00:00Z', temperature_c: 28, humidity_pct: 67 }],
      overview: { mode: 'mean', summary_key: KEY, mean_probes: ['Upper ledge', 'Lower ledge', 'Shelter'].map(label => ({ terrarium: id, label })),
        mean: { temperature_c: 84, humidity_pct: 99 } } },
    targets: { status: 'available', source: 'saved_baseline', values: { temperature_day: { min: 22, max: 28 } } },
    camera: { status: 'available', source_time: '2026-07-10T11:00:00Z', timestamp_basis: 'filesystem_mtime',
      media: { thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' } } };
}
function dto(id) {
  const contributors = (values, supports) => item(id).sensors.overview.mean_probes.map((pair, i) => ({ ...pair, value: values[i],
    supported_ms: supports[i], coverage_pct: supports[i] / DAY * 100, reason: supports[i] === DAY ? null : supports[i] ? 'partial_coverage' : 'missing_probe' }));
  const metric = (unit, values) => ({ value: (values[0] + values[1]) / 2, unit, status: 'partial', count: 2, expected: 3,
    coverage_pct: 50, supported_ms: DAY * 1.5, expected_ms: DAY * 3, min: values[0], max: values[1],
    min_probe: { terrarium: id, label: 'Upper ledge' }, max_probe: { terrarium: id, label: 'Lower ledge' },
    contributors: contributors(values, [DAY, DAY / 2, 0]), excluded: [{ terrarium: id, label: 'Shelter', reason: 'missing_probe' }] });
  return { contract_version: 'overview-sensor-summary-v1', terrarium_id: id, selection_key: KEY,
    status: 'partial', reason: 'insufficient_support', method: 'equal_probe_supported_time_means', source: 'server_sensor_authority',
    window: { start_at: '2026-07-09T12:00:00Z', end_at: '2026-07-10T12:00:00Z', duration_ms: DAY },
    metrics: { temperature: metric('C', [20, 28, null]), humidity: metric('%RH', [60, 80, null]) } };
}
async function fonts(page) {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

async function mount(page) {
  const requests = [], errors = [];
  let release, held;
  const holdSummary = () => { held = new Promise(resolve => { release = resolve; }); };
  holdSummary();
  page.on('pageerror', error => errors.push(error.message));
  await fonts(page);
  await page.route('**/api/overview?*', route => route.fulfill({ json: { scope: 'real', timezone: 'UTC', items: [item('fern'), item('dune')], next_cursor: null } }));
  await page.route('**/api/overview/sensor-summary?*', async route => {
    const url = new URL(route.request().url()); requests.push(url);
    if (url.searchParams.get('terrarium') === 'dune') return route.fulfill({ status: 503, json: { error: 'Do not render arbitrary backend text' } });
    await held;
    return route.fulfill({ json: dto('fern') });
  });
  await page.goto('/style-guide', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async () => {
    const markup = await (await fetch('/html/06-tab-report.html')).text();
    document.body.className = 'view-overview';
    document.body.innerHTML = `<main class="app-layout">${markup}</main>`;
    document.body.style.overflowX = 'visible'; document.documentElement.style.overflowX = 'visible';
    const moduleUrl = new URL('/app/features/overview/index.js', location.href).href;
    const overview = await import(moduleUrl);
    const ctx = { state: { activeTerrarium: 'fern', selectedDate: '2026-07-10', evidenceEpoch: 0 },
      deps: { document, window, fetch: window.fetch.bind(window), convertTempC: value => value, temperatureUnitLabel: () => '°C' }, actions: {} };
    window.__summaryFixture = { ctx, overview };
    // Do not start a polling timer in this focused fixture; real application lifecycle is covered
    // by the composed test below and the assigned live-readings unit suite.
    await overview.loadOverview(ctx);
  });
  await page.addStyleTag({ url: '/css/22-overview-timeline.css' });
  return { requests, errors, release: () => release(), holdSummary };
}

function measureCard(card) {
  return card.evaluate(element => {
    const bounds = selector => { const box = element.querySelector(selector).getBoundingClientRect(); return { top: box.top + scrollY, height: box.height }; };
    return { summary: bounds('[data-overview-summary]'), disclosures: bounds('.overview-summary-history'),
      camera: bounds('.overview-camera'), links: bounds('.overview-card-links') };
  });
}

async function settleGeometry(card) {
  return card.evaluate(async element => {
    const readFooter = () => ({ height: element.querySelector('.overview-card-links').getBoundingClientRect().height,
      rootFontSize: getComputedStyle(document.documentElement).fontSize,
      buttons: [...element.querySelectorAll('.overview-card-links .btn')].map(button => {
        const style = getComputedStyle(button);
        return { fontSize: style.fontSize, padding: style.padding, lineHeight: style.lineHeight,
          transitionProperty: style.transitionProperty, transitionDuration: style.transitionDuration };
      }) });
    const before = readFooter();
    // Scaling the root starts the shared buttons' finite font-size/padding transitions, even
    // with reduced-motion card reveals. Measure result states, not an arbitrary animation frame.
    await document.fonts.ready;
    const twoFrames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await twoFrames();
    const animations = element.getAnimations({ subtree: true }).filter(animation =>
      Number.isFinite(animation.effect?.getComputedTiming().endTime));
    const finite = animations.map(animation => ({ property: animation.transitionProperty || animation.animationName || 'animation',
      duration: animation.effect.getComputedTiming().endTime, state: animation.playState }));
    await Promise.allSettled(animations.map(animation => animation.finished));
    await twoFrames();
    return { before, finite, after: readFooter(), fonts: document.fonts.status };
  });
}

function expectStableGeometry(before, after) {
  for (const key of Object.keys(before)) {
    expect(Math.abs(after[key].top - before[key].top), `${key} top`).toBeLessThanOrEqual(1);
    expect(Math.abs(after[key].height - before[key].height), `${key} height`).toBeLessThanOrEqual(1);
  }
}

for (const width of [320, 390, 820, 1440]) {
  for (const scale of [100, 200]) {
  test(`deferred means preserve latest evidence, keyboard disclosures and closed geometry at ${width}px / ${scale}% text`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const fixture = await mount(page);
    const card = page.locator('[data-enclosure="fern"]'), region = card.locator('[data-overview-summary]');
    await expect(region).toContainText('24 hrs Temperature Mean');
    await expect(region).toContainText('24 hrs Humidity Mean');
    await expect(region.locator('dd')).toHaveText(['Loading…', 'Loading…']);
    await expect(region).not.toContainText('Unavailable');
    await expect(region).not.toContainText(/84|99%|Live probe/);
    await page.evaluate(value => { document.documentElement.style.fontSize = `${value}%`; }, scale);
    const history = region.locator('[data-overview-detail="history"]');
    await expect(history).not.toHaveAttribute('open');
    await expect(history.locator(':scope > summary')).toHaveText('History summary');
    await expect(history.locator(':scope > summary')).toBeVisible();
    await expect(region.locator('[data-summary-phase]')).toHaveText('Loading');
    await expect(region.locator('[data-summary-phase]')).toBeVisible();
    const details = history.locator('details');
    await expect(details).toHaveCount(5);
    await expect(details.locator('summary')).toHaveText(['Sources & timing', 'Temperature details', 'Humidity details', 'Methodology', 'Probe coverage & exclusions']);
    for (const detail of await details.all()) await expect(detail).not.toHaveAttribute('open');
    const scaleSettlement = await settleGeometry(card);
    const pendingGeometry = await measureCard(card);
    const all = card.locator('.overview-probe-disclosure summary');
    await all.focus(); await page.keyboard.press('Enter');
    await expect(card.locator('.overview-probe-disclosure')).toHaveAttribute('open');
    await expect(card.locator('.overview-probes')).toContainText('28°C');
    await expect(card.locator('.overview-camera')).toBeVisible();
    await expect(card.locator('.overview-targets summary')).toBeVisible();
    await expect(history.locator('.overview-probe-disclosure, .overview-targets')).toHaveCount(0);
    await expect.poll(() => fixture.requests.length).toBe(2);
    await expect(page.locator('[data-enclosure="dune"] [data-overview-summary]')).toHaveAttribute('data-summary-state', 'unavailable');
    const failed = page.locator('[data-enclosure="dune"] [data-overview-summary]');
    await expect(failed.locator('[data-overview-detail="history"]')).not.toHaveAttribute('open');
    await expect(failed.locator('[data-summary-message]')).toBeVisible();
    await expect(failed.locator('[data-summary-retry]')).toBeVisible();
    await card.evaluate(element => { element.dataset.retainedCard = 'true'; });
    fixture.release();
    await expect(region).toHaveAttribute('data-summary-state', 'partial');
    await expect(card).toHaveAttribute('data-retained-card', 'true');
    await expect(all).toBeFocused();
    await expect(card.locator('.overview-probe-disclosure')).toHaveAttribute('open');
    await expect(region.locator('dd')).toHaveText(['24°C', '70% RH']);
    // Closing manually opened All probes makes this a pending/settled closed-state measurement.
    await all.focus(); await page.keyboard.press('Enter');
    await settleGeometry(card);
    const settledGeometry = await measureCard(card);
    expectStableGeometry(pendingGeometry, settledGeometry);
    const initialRequests = fixture.requests.map(url => url.searchParams.get('terrarium')).sort();
    fixture.holdSummary();
    await page.evaluate(() => window.__summaryFixture.overview.loadOverview(window.__summaryFixture.ctx, { background: true }));
    await expect(region).toHaveAttribute('data-summary-state', 'refreshing');
    await expect(region.locator('[data-summary-phase]')).toHaveText('Refreshing');
    await expect(region.locator('[data-summary-phase]')).toBeVisible();
    await expect(region.locator('[data-summary-metric="temperature"]')).toContainText('Partial history');
    await expect(region.locator('[data-summary-metric="humidity"]')).toContainText('Partial history');
    await settleGeometry(card);
    const refreshingGeometry = await measureCard(card);
    expectStableGeometry(settledGeometry, refreshingGeometry);
    expect(await region.locator('time').evaluateAll(times => times.map(time => time.dateTime))).toEqual(['2026-07-09T12:00:00Z', '2026-07-10T12:00:00Z']);
    fixture.release(); await expect(region).toHaveAttribute('data-summary-state', 'partial');
    await settleGeometry(card);
    const refreshedGeometry = await measureCard(card);
    expectStableGeometry(settledGeometry, refreshedGeometry);
    await card.screenshot({ path: info.outputPath(`overview-history-closed-${width}-${scale}.png`), animations: 'disabled' });
    const geometryPath = info.outputPath('overview-closed-geometry.json');
    await fs.writeFile(geometryPath, JSON.stringify({ width, scale, scaleSettlement,
      pendingGeometry, settledGeometry, refreshingGeometry, refreshedGeometry }, null, 2));
    await info.attach('overview-closed-geometry', { path: geometryPath, contentType: 'application/json' });
    await expect(region).toContainText('2 of 3 selected probes contributing · 50% selected probe-time coverage');
    await expect(region).toContainText('lowest 20°C (Upper ledge); highest 28°C (Lower ledge)');
    await expect(region).toContainText('Different probes may cover different hours');
    await expect(history).not.toHaveAttribute('open');
    await history.locator(':scope > summary').focus(); await page.keyboard.press('Enter');
    await expect(history).toHaveAttribute('open');
    expect((await history.locator(':scope > summary').boundingBox()).height).toBeGreaterThanOrEqual(44);
    for (const key of ['sources', 'temperature', 'humidity', 'methodology', 'coverage']) {
      const detail = region.locator(`[data-overview-detail="${key}"]`), summary = detail.locator('summary');
      await expect(detail).not.toHaveAttribute('open');
      await summary.focus(); await page.keyboard.press(key === 'humidity' ? 'Space' : 'Enter');
      await expect(detail).toHaveAttribute('open');
      expect((await summary.boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    const methodology = region.locator('[data-overview-detail="methodology"]');
    await expect(methodology).toContainText('equal weight');
    await expect(methodology.locator('ul')).toHaveCount(0);
    const coverage = region.locator('[data-overview-detail="coverage"]');
    await expect(coverage).toContainText('Shelter · Unavailable · 0% coverage');
    // Independent disclosures all remain open and intentionally grow the card on user request.
    for (const detail of await details.all()) await expect(detail).toHaveAttribute('open');
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const geometry = await region.evaluate(element => ({
        viewport: innerWidth, pageWidth: document.documentElement.scrollWidth,
        widths: [element, ...element.querySelectorAll('*')].filter(node => node.clientWidth > 0 && !node.closest('.visually-hidden'))
          .map(node => ({ tag: node.tagName, client: node.clientWidth, scroll: node.scrollWidth, right: node.getBoundingClientRect().right }))
      }));
      for (const bounds of geometry.widths) {
        expect(bounds.scroll, `${scale}% ${JSON.stringify(bounds)}`).toBeLessThanOrEqual(bounds.client + 1);
        expect(bounds.right).toBeLessThanOrEqual(width + 1);
      }
      expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.viewport);
    expect(fixture.requests.every(url => url.searchParams.get('selection') === KEY)).toBe(true);
    expect(initialRequests).toEqual(['dune', 'fern']);
    expect(fixture.requests.map(url => url.searchParams.get('terrarium')).sort()).toEqual(['dune', 'dune', 'fern', 'fern']);
    expect(fixture.errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`overview-means-${width}-${scale}.png`), fullPage: true, animations: 'disabled' });
  });
  }
}

test('same-context refresh keeps historical values, actual old window and disclosure focus; a new epoch starts closed', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fixture = await mount(page); fixture.release();
  const region = page.locator('[data-enclosure="fern"] [data-overview-summary]');
  await expect(region).toHaveAttribute('data-summary-state', 'partial');
  const history = region.locator('[data-overview-detail="history"]');
  await history.locator(':scope > summary').click();
  const sources = region.locator('[data-overview-detail="sources"]');
  const humidity = region.locator('[data-overview-detail="humidity"]');
  const coverage = region.locator('[data-overview-detail="coverage"]');
  await sources.locator('summary').click(); await humidity.locator('summary').click();
  await coverage.locator('summary').focus(); await page.keyboard.press('Space');
  fixture.holdSummary();
  await page.evaluate(() => window.__summaryFixture.overview.loadOverview(window.__summaryFixture.ctx, { background: true }));
  await expect(region).toHaveAttribute('data-summary-state', 'refreshing');
  await expect(region.locator('dd')).toHaveText(['24°C', '70% RH']);
  await expect(region).toContainText('Refreshing');
  await expect(history).toHaveAttribute('open');
  await expect(sources).toHaveAttribute('open'); await expect(humidity).toHaveAttribute('open');
  await expect(coverage).toHaveAttribute('open'); await expect(coverage.locator('summary')).toBeFocused();
  expect(await region.locator('time').evaluateAll(times => times.map(time => time.dateTime))).toEqual(['2026-07-09T12:00:00Z', '2026-07-10T12:00:00Z']);
  fixture.release(); await expect(region).toHaveAttribute('data-summary-state', 'partial');
  await expect(history).toHaveAttribute('open');
  await expect(coverage).toHaveAttribute('open'); await expect(coverage.locator('summary')).toBeFocused();
  fixture.holdSummary();
  await page.evaluate(async () => {
    const pagingUrl = new URL('/app/features/evidence/paging.js', location.href).href;
    const { invalidateEvidenceViews } = await import(pagingUrl);
    const { ctx, overview } = window.__summaryFixture;
    invalidateEvidenceViews(ctx); ctx.state.activeTerrarium = 'new-context';
    await overview.loadOverview(ctx);
  });
  await expect(region.locator('dd')).toHaveText(['Loading…', 'Loading…']);
  for (const detail of await region.locator('details').all()) await expect(detail).not.toHaveAttribute('open');
  fixture.release(); await expect(region).toHaveAttribute('data-summary-state', 'partial');
  expect(fixture.errors).toEqual([]);
});

test('native Response streams retain summary capacity until unused-body cancellation settles', async ({ page }) => {
  await fonts(page);
  await page.goto('/style-guide', { waitUntil: 'domcontentloaded' });
  await page.evaluate(async ({ rows, lastSummary }) => {
    const markup = await (await fetch('/html/06-tab-report.html')).text();
    document.body.className = 'view-overview';
    document.body.innerHTML = `<main class="app-layout">${markup}</main>`;
    const moduleUrl = new URL('/app/features/overview/index.js', location.href).href;
    const overview = await import(moduleUrl);
    const state = { requests: [], cancellations: [], releases: [], responses: [] };
    const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    const fetchSummary = async url => {
      if (new URL(url, location.href).pathname === '/api/overview') return json({ scope: 'real', timezone: 'UTC', items: rows, next_cursor: null });
      const index = state.requests.push(url) - 1;
      if (index >= 3) return json(lastSummary);
      const body = new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"unused":"synthetic response body"')); },
        cancel() {
          state.cancellations.push(index);
          return new Promise(resolve => { state.releases[index] = resolve; });
        }
      });
      const response = new Response(body, { status: 503, headers: { 'Content-Type': 'application/json' } });
      state.responses.push(response);
      return response;
    };
    const ctx = { state: { activeTerrarium: rows[0].terrarium.id, selectedDate: '2026-07-10', evidenceEpoch: 0 },
      deps: { document, window, fetch: fetchSummary, convertTempC: value => value, temperatureUnitLabel: () => '°C' }, actions: {} };
    window.__unusedBodyFixture = state;
    await overview.loadOverview(ctx);
  }, { rows: Array.from({ length: 4 }, (_, i) => item(`stream-${i}`)), lastSummary: dto('stream-3') });
  await expect.poll(() => page.evaluate(() => window.__unusedBodyFixture.cancellations)).toEqual([0, 1, 2]);
  const slots = page.locator('[data-overview-summary]');
  for (let index = 0; index < 3; index++) {
    await expect(slots.nth(index)).toHaveAttribute('data-summary-state', 'unavailable');
    await expect(slots.nth(index)).toHaveAttribute('aria-busy', 'false');
  }
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.__unusedBodyFixture.requests.length)).toBe(3);
  expect(await page.evaluate(() => window.__unusedBodyFixture.responses.every(response => response.bodyUsed))).toBe(true);
  await expect(slots.nth(3)).toHaveAttribute('data-summary-state', 'loading');
  await page.evaluate(() => window.__unusedBodyFixture.releases[0]());
  await expect(slots.nth(3)).toHaveAttribute('data-summary-state', 'partial');
  await expect(slots.nth(3).locator('[data-summary-metric="temperature"] dd')).toHaveText('24°C');
  expect(await page.evaluate(() => window.__unusedBodyFixture.requests.length)).toBe(4);
  await page.evaluate(() => { window.__unusedBodyFixture.releases[1](); window.__unusedBodyFixture.releases[2](); });
});

test('composed authenticated Demo JSONL history reaches the real deferred summary endpoint and Overview card', async ({ browser }, info) => {
  const fixture = await startComposedFixture();
  let context;
  try {
    context = await browser.newContext({ baseURL: fixture.baseURL, viewport: { width: 1280, height: 900 } });
    const owner = { email: 'summary-owner@example.test', password: 'synthetic-summary-password' };
    expect((await context.request.get('/api/overview')).status()).toBe(401);
    expect((await context.request.get('/api/auth/status')).ok()).toBe(true);
    const setup = await context.request.post('/api/auth/setup', { data: { setupToken: await fixture.command('token'), username: 'SummaryOwner', ...owner, confirmPassword: owner.password } });
    expect(setup.status(), await setup.text()).toBe(200);
    const provision = await context.request.post('/api/demo/provision');
    expect(provision.status(), await provision.text()).toBe(201);
    const workspace = await provision.json();
    const before = await (await context.request.get('/api/overview')).json();
    const enclosure = before.items.find(item => item.terrarium.id === workspace.terrariumId);
    expect(enclosure).toBeTruthy();
    const pairs = enclosure.sensors.probes.filter(probe => probe.role !== 'reference' && probe.recorded_label)
      .slice(0, 2).map(probe => ({ terrarium: enclosure.terrarium.id, label: probe.recorded_label }));
    expect(pairs.length).toBeGreaterThan(0);
    const save = await context.request.post(`/api/config?terrarium=${enclosure.terrarium.id}`, { data: { overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: pairs } } });
    expect(save.status(), await save.text()).toBe(200);
    const fleet = await (await context.request.get('/api/overview')).json();
    const selection = fleet.items.find(item => item.terrarium.id === enclosure.terrarium.id).sensors.overview;
    expect(selection.summary_key).toMatch(/^[a-f0-9]{64}$/);
    const path = `/api/overview/sensor-summary?${new URLSearchParams({ terrarium: enclosure.terrarium.id, selection: selection.summary_key })}`;
    const real = await context.request.get(path);
    expect(real.status(), await real.text()).toBe(200);
    const summary = await real.json();
    expect(summary.source).toBe('demo_session_cache');
    expect(summary.metrics.temperature.count).toBeGreaterThan(0);
    expect(summary.window.duration_ms).toBe(DAY);
    const page = await context.newPage(), requests = [], errors = [];
    await fonts(page);
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/overview/sensor-summary') requests.push(request.url()); });
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('/?tab=tab-overview');
    await page.addStyleTag({ url: '/css/22-overview-timeline.css' });
    const region = page.locator(`[data-enclosure="${enclosure.terrarium.id}"] [data-overview-summary]`);
    await expect(region).toHaveAttribute('data-summary-state', summary.status);
    await expect(region).toContainText('Synthetic Demo sensor history');
    await expect(region).toContainText('24 hrs Temperature Mean');
    await expect(region).toContainText(`${summary.metrics.temperature.count} of ${pairs.length} selected probes contributing`);
    expect(await region.locator('time').evaluateAll(times => times.map(time => time.dateTime))).toEqual([summary.window.start_at, summary.window.end_at]);
    await expect(region.locator('[data-summary-metric="temperature"] dd')).not.toHaveText('Unavailable');
    await expect(region).not.toContainText('Live probe');
    expect(requests).toHaveLength(1); expect(errors).toEqual([]);
    await info.attach('composed-summary-contract', { body: JSON.stringify(summary), contentType: 'application/json' });
  } finally { try { await context?.close(); } finally { await fixture.stop(); } }
});
