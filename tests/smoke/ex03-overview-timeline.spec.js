const { expect, test } = require('./smoke-server-fixture');
const fs = require('fs/promises');
const { expectPickerNameReachable } = require('./header-picker-geometry');

// UI-only synthetic responses: no provisioning, disk writes or live records. The integration
// owner runs this against the integrated server; separate API suites own the backend contract.
const stamp = '2026-07-10T12:00:00Z';
const enclosure = { id: 'ex03-arbitrary-enclosure', name: 'Example woodland', icon: '🌿', theme: 'treebark', has_camera: true, has_sensors: true };
const media = { id: 'fixture', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };

async function settleLayout(page) {
  await page.evaluate(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    await frame(); await frame();
    // Font-size changes can start the shell's CSS transitions after the first reflow.
    // Wait for those finite transitions, not the decorative infinite animations.
    await Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition)
      .map(animation => animation.finished.catch(() => {})));
    await frame(); await frame();
  });
}

async function navigationGeometry(nav) {
  return nav.evaluate(el => ({
    documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
    panelWidth: el.closest('.control-panel').scrollWidth,
    panelClientWidth: el.closest('.control-panel').clientWidth,
    rows: new Set([...el.querySelectorAll('.tab-btn')].map(button => button.offsetTop)).size,
    buttons: [...el.querySelectorAll('.tab-btn')].map(button => {
      const rect = button.getBoundingClientRect();
      const label = button.querySelector('.nav-label');
      const text = document.createRange();
      text.selectNodeContents(label);
      return { label: label.textContent, width: rect.width, height: rect.height,
        scrollWidth: button.scrollWidth, clientWidth: button.clientWidth,
        labelWidth: label.scrollWidth, labelClientWidth: label.clientWidth,
        labelLines: new Set([...text.getClientRects()].map(line => line.top)).size };
    })
  }));
}

async function fixture(page, { demo = false, blueWhale = false } = {}) {
  const requests = [];
  const errors = [];
  let preparing = true;
  let expire = false;
  let setupChecks = { overall_status: 'ok', global_checks: [
    { id: 'storage-notes', label: 'Record storage', summary: 'Records can be saved.', status: 'ok' }
  ], terrariums: [{ terrarium_id: enclosure.id, name: enclosure.name, status: 'ok', capability_checks: [
    { id: 'camera', label: 'Camera connection', summary: 'Camera source is configured.', status: 'ok' },
    { id: 'sensors', label: 'Sensor connection', summary: 'Sensor source is configured.', status: 'ok' }
  ] }] };
  page.on('pageerror', error => errors.push(error.message));
  let generation = 'a'.repeat(32);
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    requests.push(url);
    const json = (data, status = 200, headers = {}) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/auth/status') return json({ enabled: demo, authenticated: demo, configured: demo, role: 'owner',
      user: demo ? { id: 'synthetic', role: 'owner' } : undefined });
    if (url.pathname === '/api/experimental-features') return json({ features: { keeper_ai: false, blue_whale: blueWhale } });
    if (url.pathname === '/api/demo/status') return json({ provisioned: demo, terrariumId: enclosure.id, generation });
    if (url.pathname === '/api/demo/reset') {
      expect(route.request().headers()['x-gaia-demo-generation']).toBe(generation);
      generation = 'b'.repeat(32);
      return json({ terrariumId: enclosure.id, generation, anchorDate: '2026-07-10' });
    }
    if (url.pathname === '/api/terrariums') return json({ scope: demo ? 'demo' : 'real', default_terrarium: enclosure.id, terrariums: [enclosure], needs_setup: false });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/setup-checks') return json(setupChecks);
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'in_progress', total: 1 }, items: [{ id: 'example-setup', label: 'Example setup task', action: 'Review this enclosure’s sensor source.', status: 'optional', complete: false }] });
    if (url.pathname === '/api/caretaker-note') return json({ note: 'Latest saved note' });
    if (url.pathname === '/api/overview') return json({ scope: 'installation', checked_at: stamp, timezone: 'UTC', next_cursor: null, items: [{
      terrarium: enclosure,
      sensors: { status: 'ok', source: 'pi', checked_at: stamp, probes: [{ series_id: 'upper', label: 'Upper ledge', purpose: 'Canopy', observed_at: stamp, timestamp_basis: 'source_payload', freshness: 'fresh', temperature_c: 28.2, humidity_pct: 67 }, { series_id: 'lower', label: 'Lower ledge', observed_at: stamp, timestamp_basis: 'source_payload', freshness: 'stale', temperature_c: 21.1, humidity_pct: 79 }] },
      targets: { status: 'unavailable', values: null },
      camera: { status: 'ok', checked_at: stamp, freshness: 'unknown', source_time: stamp, timestamp_basis: 'filesystem_mtime', media }
    }] });
    if (url.pathname === '/api/timeline') {
      if (preparing) { preparing = false; return json({ code: 'TIMELINE_PREPARING' }, 202, { 'Retry-After': '1' }); }
      if (expire && url.searchParams.has('cursor')) { expire = false; return json({ code: 'TIMELINE_EXPIRED' }, 409); }
      const types = url.searchParams.get('types').split(',');
      const second = url.searchParams.has('cursor');
      if (second) await new Promise(resolve => setTimeout(resolve, 250));
      const items = [
        { id: second ? 'camera-2' : 'camera-1', type: 'camera', date: '2026-07-10', time: { at: stamp, basis: 'filesystem_mtime', precision: 'second' }, media },
        { id: 'upload-undated', type: 'upload', date: null, time: { at: null, basis: null }, media },
        { id: 'note-earlier', type: 'note', date: '2026-07-10', time: { at: stamp, basis: 'recorded_at' }, note: 'Original caretaker text', revision: { current: false } },
        { id: 'note-latest', type: 'note', date: '2026-07-10', time: { at: stamp, basis: 'recorded_at' }, note: 'Latest saved note', revision: { current: true } }
      ].filter(item => types.includes(item.type));
      return json({ terrarium_id: enclosure.id, timezone: 'UTC', window: { start_date: '2026-07-10', end_date: '2026-07-10' }, snapshot_at: stamp, items, sources: { camera: { status: 'ok' }, upload: { status: 'partial' }, note: { status: 'ok' } }, next_cursor: second ? null : 'opaque-next' });
    }
    // Nonessential retained shell reads are stubbed, never forwarded to a live installation.
    return json({});
  });
  return { requests, errors, expire: () => { expire = true; }, setSetupChecks: data => { setupChecks = data; } };
}

test('invalid Timeline dates keep the last valid day through clearing and Back', async ({ page }) => {
  const { requests, errors } = await fixture(page);
  const timeline = `/?tab=tab-timeline&terrarium=${enclosure.id}&types=note&date=`;
  await page.goto(`${timeline}2026-02-30`);
  const date = page.locator('#date-select');
  await expect(page.locator('#toast-container')).toContainText('Invalid date');
  const initial = await date.inputValue();
  expect(initial).toMatch(/^\d{4}-\d\d-\d\d$/);
  expect(new URL(page.url()).searchParams.get('date')).toBe(initial);
  await date.fill('2024-02-29');
  await expect(page.locator('#timeline-context')).toContainText('2024-02-29');
  const validUrl = page.url();
  await date.fill('');
  await expect(date).toHaveValue('2024-02-29');
  expect(page.url()).toBe(validUrl);
  await page.evaluate(target => {
    const current = location.href;
    history.pushState({}, '', target);
    history.pushState({}, '', current);
  }, `${timeline}2025-02-29#records`);
  await page.goBack();
  await expect(page).toHaveURL(/date=2024-02-29#records$/);
  await expect(date).toHaveValue('2024-02-29');
  await expect(page.locator('[data-timeline-type="note"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-timeline-type="camera"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#timeline-list')).toContainText('Latest saved note');
  const days = requests.filter(url => url.pathname === '/api/timeline').map(url => url.searchParams.get('start'));
  expect(days).toContain('2024-02-29');
  expect(days.every(day => day === initial || day === '2024-02-29')).toBe(true);
  expect(errors).toEqual([]);
});

for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 820, height: 1180 }, { width: 844, height: 390 }]) {
  test(`EX03 fleet to scoped timeline at ${viewport.width}×${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { requests, errors } = await fixture(page);
    await page.goto('/?date=2026-07-10');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('#date-select')).toBeHidden();
    await expect(page.locator('.sidebar-nav .tab-btn')).toHaveText(['Overview', 'Timeline', 'Trends', 'Reports', 'Settings']);
    await expect(page.locator('.sidebar-nav .tab-btn .nav-icon')).toHaveCount(5);
    await expect(page.locator('.overview-card')).toContainText('28°C');
    await expect(page.locator('.overview-card')).toContainText('67%');
    await expect(page.locator('[data-overview-refresh]')).toBeHidden();
    await expect(page.locator('#overview-status')).toHaveClass('visually-hidden');
    await expect(page.locator('[data-overview-settings]')).toHaveCount(0);
    const overviewCamera = page.locator('.overview-card .overview-camera');
    await expect(overviewCamera.locator('.photo-details')).toHaveCount(0);
    const overviewPhoto = overviewCamera.locator('.evidence-image-button');
    await expect(overviewPhoto).toHaveAccessibleName(/Open photo:.*File modified/);
    await expect(overviewPhoto).toHaveAttribute('data-caption', /File modified/);
    await page.locator('.overview-probe-disclosure summary').click();
    await expect(page.getByText('Lower ledge', { exact: true })).toBeVisible();
    await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
    await expect(page.locator('[data-overview-source-retry]')).toBeVisible();
    expect(requests.filter(url => url.pathname === '/api/onboarding-checklist')).toHaveLength(0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath('overview.png'), fullPage: true, animations: 'disabled' });
    await page.locator('[data-scoped-view="tab-timeline"]').click();
    await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
    await expect(page.locator('#date-select')).toBeVisible();
    await expect(page.locator('#timeline-list')).toContainText('Earlier revision');
    await expect(page.locator('#timeline-list')).toContainText('Undated uploads');
    await expect(page.locator('[data-timeline-stop], #timeline-sources')).toHaveCount(0);
    await expect(page.locator('#timeline-list button').first()).toHaveAccessibleName(/Open photo/);
    await expect(page.locator('#timeline-status')).toContainText('Uploads could not be fully loaded');
    for (const control of await page.locator('.timeline-refresh-controls button:visible, .timeline-source-filters button').all()) {
      expect((await control.boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath('timeline.png'), fullPage: true, animations: 'disabled' });
    await page.locator('#timeline-list [data-evidence-original]').first().click();
    await expect(page.locator('#lightbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#lightbox')).toBeHidden();
    const more = page.locator('[data-timeline-more]');
    await page.locator('[data-event-id="camera-1"]').evaluate(el => { el.dataset.retainedPage = 'true'; });
    await more.click();
    await expect(page.locator('[data-event-id="camera-2"]')).toBeVisible();
    await expect(more).toBeFocused();
    await expect(page.locator('[data-event-id="camera-1"]')).toHaveAttribute('data-retained-page', 'true');
    await page.locator('#btn-caretaker-toggle').click();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Latest saved note');
    await page.locator('#txt-caretaker-note').fill('Unsaved keeper draft');
    await page.locator('#btn-caretaker-cancel-secondary').click();
    await page.locator('#btn-caretaker-toggle').click();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Unsaved keeper draft');
    await page.keyboard.press('Escape');
    await expect(page.locator('#caretaker-modal')).toBeHidden();
    await page.locator('#date-select').fill('2026-07-09');
    await page.locator('#date-select').dispatchEvent('change');
    await expect(page.locator('#timeline-context')).toContainText('2026-07-09');
    await page.locator('#date-select').fill('2026-07-10');
    await page.locator('#date-select').dispatchEvent('change');
    await page.locator('#btn-caretaker-toggle').click();
    await expect(page.locator('#txt-caretaker-note')).toHaveValue('Unsaved keeper draft');
    await page.keyboard.press('Escape');
    await expect(page.locator('#caretaker-modal')).toBeHidden();
    for (const type of ['camera', 'upload', 'note']) {
      const btn = page.locator(`[data-timeline-type="${type}"]`);
      await btn.click();
      await expect(btn).toHaveAttribute('aria-pressed', 'false');
    }
    await expect(page.locator('#timeline-status')).toContainText('Choose at least one source');
    expect(requests.filter(url => url.pathname === '/api/overview').every(url => !url.searchParams.has('terrarium'))).toBe(true);
    expect(requests.filter(url => url.pathname === '/api/timeline').every(url => url.searchParams.get('terrarium') === enclosure.id)).toBe(true);
    expect(requests.some(url => ['/api/observations', '/api/uploads'].includes(url.pathname))).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.evaluate(() => window.scrollTo(0, 0));
    await settleLayout(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('timeline-text-zoom.png'), fullPage: true, animations: 'disabled' });
    expect(errors).toEqual([]);
  });
}

test.describe('EX03 navigation five-view geometry', () => {
  const labels = ['Overview', 'Timeline', 'Trends', 'Reports', 'Settings'];
  const views = ['overview', 'timeline', 'reports', 'settings'];
  const normalRows = { 320: [3, 2], 330: [3, 2], 340: [3, 2], 390: [5], 480: [5], 600: [5] };
  async function measureNavigation(nav) {
    const geometry = await navigationGeometry(nav);
    const typography = await nav.evaluate(el => {
      const reference = document.createElement('span');
      reference.style.fontSize = 'var(--text-sm)';
      reference.style.position = 'absolute';
      el.append(reference);
      const minimumLabelSize = parseFloat(getComputedStyle(reference).fontSize);
      reference.remove();
      const rows = new Map();
      const fontSizes = [...el.querySelectorAll('.tab-btn')].map(button => {
        rows.set(button.offsetTop, (rows.get(button.offsetTop) || 0) + 1);
        return parseFloat(getComputedStyle(button.querySelector('.nav-label')).fontSize);
      });
      return { rowPattern: [...rows.values()], minimumLabelSize, fontSizes };
    });
    return { ...geometry, ...typography };
  }
  async function activateView(page, tab) {
    await page.locator(`[data-tab="tab-${tab}"]`).click();
    await expect(page.locator(`#tab-${tab}`)).toHaveClass(/active/);
    if (tab === 'timeline') await expect(page.locator('#timeline-list')).toContainText('Original caretaker text');
    if (tab === 'settings') await expect(page.locator('#setup-validation-body')).toContainText('Record storage');
    if (tab === 'reports') {
      await expect(page.locator('#date-select')).toBeHidden();
      await expect(page.locator('#terrarium-logo-name')).toHaveText(enclosure.name);
      await expect(page.locator('.reports-enclosure-context')).toHaveCount(0);
    }
    await settleLayout(page);
  }
  function expectReadable(geometry, context) {
    expect(geometry.buttons.map(button => button.label)).toEqual(labels);
    expect(geometry.documentWidth, `${context} document fits the viewport`).toBeLessThanOrEqual(geometry.viewportWidth);
    expect(geometry.panelWidth, `${context} control panel does not overflow`).toBeLessThanOrEqual(geometry.panelClientWidth);
    geometry.buttons.forEach((button, index) => {
      expect(button.width).toBeGreaterThanOrEqual(44); expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.scrollWidth).toBeLessThanOrEqual(button.clientWidth);
      expect(button.labelWidth).toBeLessThanOrEqual(button.labelClientWidth);
      expect(button.labelLines, `${context} ${button.label} stays a single whole word`).toBe(1);
      expect(geometry.fontSizes[index], `${context} ${button.label} retains at least --text-sm`).toBeGreaterThanOrEqual(geometry.minimumLabelSize);
    });
  }
  async function openNavigation(page) {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const controls = await fixture(page);
    await page.goto('/?date=2026-07-10');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('.overview-card')).toBeVisible();
    await settleLayout(page);
    return { ...controls, nav: page.locator('.sidebar-nav') };
  }
  async function captureNavigation(nav, info, tab, scale) {
    const image = await nav.screenshot({ path: info.outputPath(`${tab}-320-navigation-${scale}.png`), animations: 'disabled' });
    if (tab === 'reports') {
      // Shared Playwright output can be cleared by another browser lane. Retain two bounded,
      // synthetic nav-only review artifacts without touching any visual golden.
      const directory = '.local-ci-tmp/keeper-reports-navigation';
      require('node:fs').mkdirSync(directory, { recursive: true });
      require('node:fs').writeFileSync(`${directory}/reports-320-${scale}.png`, image);
    }
  }
  // Separate normal/enlarged passes retain the suite's 45s timeout while checking all 28 layouts.
  test('normal text at 320,330,340,390,480,600 across Overview Timeline Reports Settings', async ({ page }, info) => {
    const { errors, requests, nav } = await openNavigation(page);
    const normalLayouts = [];
    for (const width of [320, 330, 340, 390, 480, 600]) {
      await page.setViewportSize({ width, height: 720 });
      for (const tab of views) {
        await activateView(page, tab);
        const geometry = await measureNavigation(nav);
        normalLayouts.push({ width, tab, ...geometry });
        console.log(`NAVIGATION_GEOMETRY ${JSON.stringify(normalLayouts.at(-1))}`);
        expectReadable(geometry, `${width}px ${tab}`);
        expect(geometry.rowPattern, `${width}px ${tab} intentional five-view row pattern`).toEqual(normalRows[width]);
        expect(geometry.rows).toBe(normalRows[width].length);
        for (const button of geometry.buttons) {
          expect(button.height, `${width}px ${button.label} retains the 48px normal tier`).toBeCloseTo(48, 1);
        }
        await expect(nav.locator('.nav-icon')).toHaveCount(5);
        for (const icon of await nav.locator('.nav-icon').all()) await expect(icon).toBeVisible();
        if (width === 320) await captureNavigation(nav, info, tab, 'normal');
      }
    }
    await info.attach('normal-navigation-geometry', { body: JSON.stringify(normalLayouts), contentType: 'application/json' });
    expect(requests.filter(url => url.pathname === '/api/reports' && url.searchParams.get('archive') !== 'weekly')).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test('200% text at320 across Overview Timeline Reports Settings', async ({ page }, info) => {
    const { errors, requests, nav } = await openNavigation(page);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await settleLayout(page);
    for (const tab of views) {
      await activateView(page, tab);
      const geometry = await measureNavigation(nav);
      console.log(`NAVIGATION_GEOMETRY_200 ${JSON.stringify({ tab, ...geometry })}`);
      await info.attach(`${tab}-text-zoom-geometry`, { body: JSON.stringify(geometry), contentType: 'application/json' });
      expectReadable(geometry, `${tab} 200% text`);
      expect(geometry.rowPattern, '200% text uses three complete-word rows, two/two/one').toEqual([2, 2, 1]);
      expect(geometry.rows).toBe(3);
      for (const button of geometry.buttons) {
        // Measured 73.390625px: the 200% icon/label keep their full content height, not a 48px cap.
        expect(button.height, 'Enlarged icon and label receive their natural content height').toBeCloseTo(73.4, 1);
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`${tab}-320-text-zoom.png`), fullPage: true, animations: 'disabled' });
      await captureNavigation(nav, info, tab, '200');
    }
    expect(requests.filter(url => url.pathname === '/api/reports' && url.searchParams.get('archive') !== 'weekly')).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test.describe('header picker focus and reflow', () => {
  test.use({ hasTouch: true });
  for (const scenario of [
    { width: 320, height: 692, scale: 2, short: true },
    { width: 700, height: 320, scale: 1, short: true },
    { width: 700, height: 320, scale: 2, short: true },
    { width: 700, height: 320, scale: 2, short: true, activeLast: true },
    { width: 1280, height: 900, scale: 2, short: false }
  ]) test(`picker focus order and real scroll reachability ${scenario.width}x${scenario.height} text ${scenario.scale} active ${scenario.activeLast ? 'last' : 'first'}`, async ({ page }, info) => {
    const { errors } = await fixture(page);
    const name = 'NorthConservatoryCloudForestHabitatWithAnExceptionallyLongUnbrokenName';
    await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      default_terrarium: enclosure.id,
      terrariums: Array.from({ length: 24 }, (_, index) => ({ ...enclosure, name,
        id: index ? `arbitrary-enclosure-${index}` : enclosure.id }))
    }) }));
    await page.route('**/api/timeline?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      terrarium_id: new URL(route.request().url()).searchParams.get('terrarium'), timezone: 'UTC', items: [],
      sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } }, next_cursor: null
    }) }));
    const activeId = scenario.activeLast ? 'arbitrary-enclosure-23' : enclosure.id;
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    await page.goto(`/?tab=tab-timeline&date=2026-07-09&terrarium=${activeId}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.evaluate(({ scale, short }) => {
      document.documentElement.style.fontSize = `${scale * 100}%`;
      if (short) {
        // A genuinely short document, not a fake viewport/scrollbar or hidden overflowing content.
        document.querySelector('.app-layout').remove();
        document.querySelector('#app-footer')?.remove();
      }
    }, scenario);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const trigger = page.locator('#terrarium-picker-trigger');
    const panel = page.locator('#terrarium-picker-panel');
    const logo = page.getByRole('link', { name: 'Gaia — Overview', exact: true });
    const date = page.locator('#date-select');
    const first = page.locator(`[data-terrarium-id="${enclosure.id}"]`);
    const last = page.locator('[data-terrarium-id="arbitrary-enclosure-23"]');
    const active = page.locator(`[data-terrarium-id="${activeId}"]`);
    const initial = await page.evaluate(() => ({ scroll: scrollY, range: document.documentElement.scrollHeight - innerHeight }));
    if (scenario.short) {
      expect(initial.range, 'The closed fixture has little/no document scroll range').toBeLessThan(40);
    } else {
      expect(initial.range, 'The populated fixture has actual document scroll range').toBeGreaterThanOrEqual(20);
    }
    await expect(logo).toBeInViewport({ ratio: 1 });
    await expect(trigger).toBeInViewport({ ratio: 1 });
    await expect(date).toBeInViewport({ ratio: 1 });
    await expect(trigger).toHaveAccessibleName(`Current enclosure ${name}`);
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    await expect(active).toBeFocused();
    await expect(active).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => scrollY), 'Opening never forces document scrolling').toBe(initial.scroll);
    const opening = await panel.evaluate(el => {
      const style = getComputedStyle(el), frame = el.getBoundingClientRect();
      const name = el.querySelector('.terrarium-picker-option-name'), range = document.createRange();
      range.selectNodeContents(name);
      return { panel: frame.toJSON(), innerHeight: el.clientHeight - 2 * parseFloat(style.paddingTop),
        nameLineHeight: range.getClientRects()[0].height, viewportHeight: innerHeight,
        documentHeight: document.documentElement.scrollHeight, documentScroll: scrollY };
    });
    const openingPath = info.outputPath('picker-opening-geometry.json');
    await fs.writeFile(openingPath, JSON.stringify(opening, null, 2));
    await info.attach('picker-opening-geometry', { path: openingPath, contentType: 'application/json' });
    await page.screenshot({ path: info.outputPath('picker-open-without-scrolling.png'), animations: 'disabled' });
    expect(opening.innerHeight, 'The anchored picker fits a readable name line and a native touch target').toBeGreaterThanOrEqual(Math.max(44, opening.nameLineHeight));
    expect(opening.documentHeight, 'The complete picker participates in the actual document scroll range').toBeGreaterThanOrEqual(opening.panel.bottom);
    const activeRead = await expectPickerNameReachable(page, active, true);
    await page.screenshot({ path: info.outputPath('picker-active-after-user-scroll.png'), animations: 'disabled' });
    await page.keyboard.press('Tab');
    await expect(panel).toBeHidden();
    await expect(date).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(logo).toBeFocused();
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Shift+Tab');
    await expect(trigger).toBeFocused();
    await expect(panel).toBeHidden();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('End');
    await expect(last).toBeFocused();
    const lastRead = await expectPickerNameReachable(page, last, true);
    await page.screenshot({ path: info.outputPath('picker-last-after-user-scroll.png'), animations: 'disabled' });
    await page.keyboard.press('Home');
    await expect(first).toBeFocused();
    const firstRead = await expectPickerNameReachable(page, first, true);
    const reachabilityPath = info.outputPath('picker-first-last-reachability.json');
    await fs.writeFile(reachabilityPath, JSON.stringify({ opening, activeRead, lastRead, firstRead }, null, 2));
    await info.attach('picker-first-last-reachability', { path: reachabilityPath, contentType: 'application/json' });
    await page.screenshot({ path: info.outputPath('reachable-picker.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    expect(await page.evaluate(() => scrollY), 'Closing returns to the opening viewport after deliberate option traversal').toBe(initial.scroll);
    await expect(logo).toBeInViewport({ ratio: 1 });
    await expect(date).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('compact-header-after-close.png'), animations: 'disabled' });

    await trigger.tap();
    await page.evaluate(() => window.scrollTo(0, 80));
    await page.evaluate(() => window.scrollTo(0, 20));
    const followed = await expectPickerPlacement(panel);
    expect(followed.picker.height).toBeLessThanOrEqual(followed.viewport.height);
    if (!scenario.short) {
      expect(followed.scroll, 'The populated document actually scrolled down and back up').toBe(20);
    } else {
      expect(followed.scroll, 'The short document honors the native scroll-range clamp').toBe(Math.min(20, followed.range));
    }
    // Closing from outside honors the user's current scroll, subject only to the shortened document's native clamp.
    await page.mouse.click(scenario.width - 2, 2);
    await expect(panel).toBeHidden();
    const closed = await page.evaluate(() => ({ scroll: scrollY, range: Math.max(0, document.documentElement.scrollHeight - innerHeight) }));
    expect(closed.scroll).toBe(Math.min(followed.scroll, closed.range));
    await expect(logo).toBeInViewport({ ratio: 1 });
    await trigger.tap();
    await page.keyboard.press('Home');
    await page.keyboard.press('End');
    await page.keyboard.press(scenario.activeLast ? 'End' : 'Home');
    await tapPickerOption(page, active);
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(logo).toBeInViewport({ ratio: 1 });
    expect(errors).toEqual([]);
  });
  });
});

test('EX03 legacy upload link and expired cursor retain filter intent', async ({ page }) => {
  const controls = await fixture(page);
  await page.goto(`/?tab=tab-uploads&terrarium=${enclosure.id}&date=2026-07-10`);
  await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
  await expect(page.locator('[data-timeline-type="upload"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-timeline-type="camera"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-type="note"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('#timeline-list')).toContainText('Undated uploads');
  controls.expire();
  await page.locator('[data-timeline-more]').click();
  await expect(page.locator('#timeline-status')).toContainText('expired');
  await page.locator('[data-timeline-refresh]').click();
  await expect(page.locator('#timeline-list')).toContainText('Undated uploads');
  await expect(page.locator('[data-timeline-type="upload"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#file-input').setInputFiles({ name: 'synthetic-example.jpg', mimeType: 'image/jpeg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) });
  await expect.poll(() => controls.requests.filter(url => url.pathname === '/api/upload').length).toBe(1);
  await expect(page.locator('#timeline-upload-dropzone')).toBeVisible();
  await expect(page.locator('#timeline-upload-dropzone')).not.toHaveAttribute('aria-busy', 'true');
  expect(controls.requests.find(url => url.pathname === '/api/upload').searchParams.get('terrarium')).toBe(enclosure.id);
});

test('EX03 timeline dropzone highlights while dragging and uploads dropped images to the captured enclosure', async ({ page }) => {
  const controls = await fixture(page);
  await page.goto(`/?tab=tab-timeline&terrarium=${enclosure.id}&date=2026-07-10`);
  await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
  const dropzone = page.locator('#timeline-upload-dropzone');
  await expect(dropzone).toBeVisible();
  await expect(dropzone).toHaveAttribute('role', 'button');
  expect(await page.evaluate(() => {
    const zone = document.getElementById('timeline-upload-dropzone');
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'synthetic-dragged.jpg', { type: 'image/jpeg' }));
    zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    return zone.classList.contains('drag-over');
  })).toBe(true);
  await page.evaluate(() => {
    const zone = document.getElementById('timeline-upload-dropzone');
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'synthetic-dropped.jpg', { type: 'image/jpeg' }));
    zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  });
  await expect.poll(() => controls.requests.filter(url => url.pathname === '/api/upload').length).toBe(1);
  expect(controls.requests.find(url => url.pathname === '/api/upload').searchParams.get('terrarium')).toBe(enclosure.id);
  await expect(dropzone).not.toHaveClass(/drag-over/);
  await expect(page.locator('#timeline-upload-dropzone')).toBeVisible();
  await expect(page.locator('#timeline-upload-dropzone')).not.toHaveAttribute('aria-busy', 'true');
});

test('expired original announces failure and reacquires source links without retrying the expired URL', async ({ page }) => {
  const controls = await fixture(page);
  let originals = 0;
  await page.route('**/assets/brand/gaia-full.svg', route => { originals++; return route.fulfill({ status: 410, body: '' }); });
  await page.goto('/?tab=tab-timeline&date=2026-07-10');
  const original = page.locator('#timeline-list [data-evidence-original]').first();
  await original.click();
  await expect(page.locator('#lightbox-media-status')).toContainText('reference may have expired');
  await expect(page.locator('#lightbox-img')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page.locator('#lightbox')).toBeHidden();
  await expect(original).toBeFocused();
  await original.click();
  await expect(page.locator('#lightbox-refresh-source')).toBeVisible();
  await page.locator('#lightbox-refresh-source').click();
  await expect(page.locator('#lightbox')).toBeHidden();
  await expect.poll(() => controls.requests.some(url => url.pathname === '/api/timeline' && url.searchParams.get('refresh') === 'true')).toBe(true);
  expect(originals).toBe(2);
  await expect(page.locator('#tab-timeline-heading')).toBeFocused();
});

test('EX03 Settings edits require confirmation before Overview navigation', async ({ page }) => {
  await fixture(page);
  await page.goto('/');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('[data-tab="tab-settings"]').click();
  const section = page.locator('#dashboard-config-section');
  const toggle = section.locator('.settings-section-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await page.locator('#terrarium-display-name').fill('Unsaved example name');
  await page.locator('[data-tab="tab-overview"]').click();
  const dialog = page.getByRole('dialog').filter({ hasText: /unsaved|discard/i });
  await expect(dialog).toBeVisible();
  await dialog.locator('#system-dialog-cancel').click();
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await expect(page.locator('#terrarium-display-name')).toHaveValue('Unsaved example name');
});

test('same-workspace demo reset retires an open original and prevents stale forward-history reload', async ({ page }) => {
  await fixture(page, { demo: true });
  let originals = 0;
  page.on('request', request => { if (request.url().endsWith('/assets/brand/gaia-full.svg')) originals++; });
  await page.goto(`/?tab=tab-timeline&date=2026-07-10&terrarium=${enclosure.id}&types=camera%2Cupload%2Cnote`);
  await page.locator('#timeline-list [data-evidence-original]').first().click();
  await expect(page.locator('#lightbox')).toBeVisible();
  await page.evaluate(() => {
    const moduleUrl = new URL('/app/features/backup-restore/index.js', window.location.href);
    import(moduleUrl.href).then(module => module.resetDemoMode());
  });
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#lightbox-media-status')).toContainText('workspace changed');
  await expect(page.locator('#lightbox-refresh-source')).toBeHidden();
  await expect(page.locator('#lightbox-img')).toBeHidden();
  await expect(page.locator('#btn-reset-demo-mode')).toHaveText('Reset Demo');
  await page.keyboard.press('Escape');
  await expect(page.locator('#lightbox')).toBeHidden();
  await expect.poll(() => page.evaluate(() => !!history.state?.lightboxOpen)).toBe(false);
  await page.goForward();
  await expect(page.locator('#lightbox-media-status')).toContainText('workspace changed');
  expect(originals).toBe(1);
  await page.keyboard.press('Escape');
  await expect(page.locator('#lightbox')).toBeHidden();
});

test('established A-B-A scopes keep the retired checklist hidden and preserve Setup Validation warnings', async ({ page }) => {
  const controls = await fixture(page);
  const other = { ...enclosure, id: 'other-enclosure', name: 'Other enclosure' };
  await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure, other], needs_setup: false }) }));
  const checklistRequests = [];
  await page.route('**/api/onboarding-checklist**', async route => {
    const id = new URL(route.request().url()).searchParams.get('terrarium');
    checklistRequests.push({ id, method: route.request().method() });
    if (id !== other.id) return route.fallback();
    await new Promise(resolve => setTimeout(resolve, 300));
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  });
  controls.setSetupChecks({
    overall_status: 'warning', global_checks: [{ id: 'storage', label: 'Record storage', summary: 'Storage requires review.', status: 'warning' }],
    terrariums: [{ terrarium_id: enclosure.id, name: enclosure.name, status: 'warning', capability_checks: [
      { id: 'camera', label: 'Camera source', summary: 'The current source requires review.', status: 'warning', check_state: 'unavailable' }
    ] }]
  });
  await page.goto('/?date=2026-07-10');
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  await expect(page.locator('[data-overview-source-retry]')).toBeVisible();
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${other.id}"]`).click();
  await expect(page.locator(`#terrarium-picker-option-${other.id}`)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${enclosure.id}"]`).click();
  await expect(page.locator(`#terrarium-picker-option-${enclosure.id}`)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  await page.locator('[data-tab="tab-settings"]').click();
  await expect(page.locator('#setup-validation-body')).toContainText('Check unavailable');
  await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
  expect(checklistRequests).toEqual([]);
  expect(controls.requests.some(url => /onboarding-checklist\/(ack|dismiss)$/.test(url.pathname))).toBe(false);
});

test('established Overview preserves loading recovery and source warnings while the checklist stays retired', async ({ page }, info) => {
  const { requests } = await fixture(page);
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  let fail = true;
  await page.route('**/api/overview?**', async route => {
    await waiting;
    if (fail) return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
    return route.fallback();
  });
  await page.goto('/?date=2026-07-10');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-grid .chart-plot-state-body .chart-state-spinner')).toBeVisible();
  await expect(page.locator('#overview-grid .evidence-loading-branded')).toBeVisible();
  await expect(page.locator('#overview-grid .evidence-loading-mark')).toBeVisible();
  await expect(page.locator('[data-overview-refresh]')).toBeHidden();
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  expect(requests.filter(url => url.pathname === '/api/onboarding-checklist')).toHaveLength(0);
  await page.screenshot({ path: info.outputPath('overview-loading.png'), animations: 'disabled' });
  release();
  await expect(page.locator('[data-overview-refresh]')).toBeVisible();
  await expect(page.locator('#overview-grid .chart-state-spinner')).toHaveCount(0);
  await expect(page.locator('#overview-grid .evidence-loading-mark')).toHaveCount(0);
  await expect(page.locator('#overview-status')).toHaveAttribute('role', 'alert');
  fail = false;
  await page.locator('[data-overview-refresh]').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
  await expect(page.locator('#overview-grid .overview-card')).toBeVisible();
  await expect(page.locator('[data-overview-refresh]')).toBeHidden();
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
  await expect(page.locator('#overview-grid .overview-card')).toContainText('Unavailable');
  await expect(page.locator('[data-overview-source-retry]')).toBeVisible();
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  await page.locator('[data-tab="tab-timeline"]').click();
  await page.locator('[data-tab="tab-overview"]').click();
  await expect(page.locator('#overview-grid .overview-card')).toBeVisible();
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
  expect(requests.filter(url => url.pathname === '/api/onboarding-checklist')).toHaveLength(0);
  await expect(page.locator('#overview-status')).toHaveClass('visually-hidden');
  await expect(page.locator('#tab-overview')).not.toContainText(/enclosures shown|snapshot prepared|times are independent/i);
});

test('EX03 Overview branded loading mark requests, decodes and paints at 1440, 390 and 320 then clears on settle', async ({ page }, info) => {
  const { requests, errors } = await fixture(page);
  const markResponses = [];
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/assets/brand/gaia-full.svg') markResponses.push(response.status());
  });
  // Gate every Overview read so the branded loading state is observable at each viewport.
  let release;
  let gate = null;
  await page.route('**/api/overview?**', async route => {
    if (gate) await gate;
    return route.fallback();
  });
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 720 }]) {
    await page.setViewportSize(viewport);
    gate = new Promise(resolve => { release = resolve; });
    await page.goto('/?date=2026-07-10');
    await expect(page.locator('#app-loading-splash')).toBeHidden();

    const loading = page.locator('#overview-grid .evidence-loading');
    await expect(loading).toHaveClass(/evidence-loading-branded/);
    const mark = page.locator('#overview-grid .evidence-loading-mark');
    await expect(mark).toBeVisible();
    await expect(mark).toHaveAttribute('src', '/assets/brand/gaia-full.svg');
    await expect(mark).toHaveAttribute('alt', '');
    await expect(mark).not.toHaveAttribute('aria-hidden');
    const decoded = await mark.evaluate(async image => {
      await image.decode();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = image.getBoundingClientRect();
      return { complete: image.complete, naturalWidth: image.naturalWidth, width: rect.width, height: rect.height,
        painted: document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === image };
    });
    expect(decoded).toEqual({ complete: true, naturalWidth: 1024, width: 128, height: 128, painted: true });
    expect(markResponses).toContain(200);
    await page.screenshot({ path: info.outputPath(`overview-loading-decoded-${viewport.width}.png`), animations: 'disabled' });
    // The existing spinner/status contract stays intact alongside the mark.
    await expect(page.locator('#overview-grid .chart-state-spinner')).toBeVisible();
    await expect(page.locator('[data-overview-refresh]')).toBeHidden();
    await expect(page.locator('#overview-status')).toHaveClass('visually-hidden');

    if (viewport.width === 320) {
      expect(await page.locator('#overview-grid').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(await loading.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }

    release();
    gate = null;
    await expect(page.locator('#overview-grid .evidence-loading-mark')).toHaveCount(0);
    await expect(page.locator('#overview-grid .chart-state-spinner')).toHaveCount(0);
    await expect(page.locator('#overview-grid .overview-card')).toBeVisible();
    await expect(page.locator('#overview-grid .overview-card')).toContainText('28°C');
    await expect(page.locator('#overview-status')).toHaveClass('visually-hidden');
  }
  expect(requests.filter(url => url.pathname === '/api/overview').every(url => !url.searchParams.has('terrarium'))).toBe(true);
  expect(errors).toEqual([]);
});

test('a fast Overview settles behind the success splash rather than forcing an extra branding screen', async ({ page }, info) => {
  await fixture(page);
  const clockTime = new Date('2026-07-10T12:00:00Z');
  await page.clock.install({ time: clockTime });
  await page.clock.pauseAt(clockTime);
  await page.addInitScript(() => {
    window.overviewPaintEvidence = [];
    new MutationObserver(() => {
      if (document.querySelector('#overview-grid .evidence-loading-mark')) window.overviewPaintEvidence.push('loading-mark-created');
      if (document.querySelector('#overview-grid .overview-card') && !document.body.classList.contains('app-shell-ready')) window.overviewPaintEvidence.push('settled-before-handoff');
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/?date=2026-07-10');
  expect(await page.evaluate(() => Date.now())).toBe(clockTime.getTime());
  await expect(page.locator('.overview-card')).toHaveCount(1);
  expect(await page.evaluate(() => window.overviewPaintEvidence)).toEqual(expect.arrayContaining(['loading-mark-created', 'settled-before-handoff']));
  await page.clock.runFor(1499);
  await expect(page.locator('#app-loading-splash')).toBeVisible();
  await expect(page.locator('body')).not.toHaveClass(/app-shell-ready/);
  await page.clock.runFor(1);
  await expect(page.locator('body')).toHaveClass(/app-shell-ready/);
  await page.clock.runFor(240);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('.overview-card')).toBeVisible();
  await expect(page.locator('.evidence-loading-mark')).toHaveCount(0);
  await info.attach('fast-overview-handoff', { body: JSON.stringify(await page.evaluate(() => window.overviewPaintEvidence)), contentType: 'application/json' });
});

test('header Gaia link preserves context, native new tabs, draft cancellation, picker focus and Overview no-op', async ({ page }, info) => {
  const { requests, errors } = await fixture(page);
  const other = { ...enclosure, id: 'other-arbitrary-enclosure', name: 'Other enclosure' };
  await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure, other], needs_setup: false }) }));
  await page.route('**/api/timeline?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
    terrarium_id: new URL(route.request().url()).searchParams.get('terrarium'), timezone: 'UTC',
    items: [{ id: 'header-navigation-note', type: 'note', date: '2026-07-09', time: { at: stamp, basis: 'recorded_timestamp', precision: 'instant' }, note: 'Synthetic navigation record' }],
    sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } }, next_cursor: null
  }) }));
  await page.goto(`/?tab=tab-timeline&date=2026-07-09&terrarium=${other.id}&types=note`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const link = page.getByRole('link', { name: 'Gaia — Overview', exact: true });
  await expect(link).not.toHaveClass(/tab-btn/);
  const href = new URL(await link.getAttribute('href'), page.url());
  expect(Object.fromEntries(href.searchParams)).toEqual({ tab: 'tab-overview', date: '2026-07-09', terrarium: other.id });
  const beforeNativeClick = page.url();
  // Middle-click opens a native new tab. Observe the context's new page rather than
  // assuming the browser associates a modified link activation with an opener popup. Ctrl/Meta
  // default-prevention decisions are independently covered by the shell's Vitest seam.
  const [popup] = await Promise.all([
    page.context().waitForEvent('page'),
    link.click({ button: 'middle' })
  ]);
  expect(page.url()).toBe(beforeNativeClick);
  await popup.waitForURL(href.href);
  await popup.close();

  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const box = await link.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeCloseTo(box.width, 2);
    await page.locator('#terrarium-picker-trigger').click();
    await expect(page.locator('#terrarium-picker-panel')).toBeVisible();
    await link.focus();
    // Exercise keyboard focus, not programmatic focus following a pointer click:
    // :focus-visible intentionally follows the browser's keyboard modality.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(link).toBeFocused();
    expect(await link.evaluate(el => getComputedStyle(el).outlineStyle)).not.toBe('none');
    await page.screenshot({ path: info.outputPath(`header-link-focus-${width}.png`), animations: 'disabled' });
    await page.keyboard.press('Enter');
    await expect(page.locator('#terrarium-picker-panel')).toBeHidden();
    await expect(page.locator('#tab-overview-heading')).toBeFocused();
    await page.locator('[data-tab="tab-timeline"]').click();
  }
  await page.locator('[data-tab="tab-settings"]').click();
  const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await page.locator('#terrarium-display-name').fill('Unsaved header navigation draft');
  const settingsUrl = page.url();
  await link.click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-cancel').click();
  expect(page.url()).toBe(settingsUrl);
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await expect(page.locator('#terrarium-display-name')).toHaveValue('Unsaved header navigation draft');
  await link.click();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({ tab: 'tab-overview', date: '2026-07-09', terrarium: other.id });
  await expect(page.locator('.overview-card')).toBeVisible();
  const overviewCount = requests.filter(url => url.pathname === '/api/overview').length;
  const historyLength = await page.evaluate(() => history.length);
  await link.click();
  expect(requests.filter(url => url.pathname === '/api/overview')).toHaveLength(overviewCount);
  expect(await page.evaluate(() => history.length)).toBe(historyLength);
  await page.goBack();
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await page.goForward();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  expect(new URL(await link.getAttribute('href'), page.url()).searchParams.get('terrarium')).toBe(other.id);
  expect(errors).toEqual([]);
});

async function tapPickerOption(page, option) {
  const evidence = await expectPickerNameReachable(page, option);
  if (evidence.rowHeight <= evidence.frameHeight) await option.tap();
  else {
    const point = evidence.visited.at(-1).point;
    await page.touchscreen.tap(point.x, point.y);
  }
}

async function expectPickerPlacement(panel) {
  const geometry = await panel.evaluate(popover => {
    const header = document.querySelector('.app-header');
    const picker = popover.getBoundingClientRect();
    return { reflow: header.classList.contains('picker-reflow'), headerPosition: getComputedStyle(header).position,
      picker: picker.toJSON(), header: header.getBoundingClientRect().toJSON(),
      trigger: document.querySelector('#terrarium-picker-trigger').getBoundingClientRect().toJSON(),
      gap: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-2')),
      viewport: { width: innerWidth, height: innerHeight }, scroll: scrollY,
      range: Math.max(0, document.documentElement.scrollHeight - innerHeight), scrolls: popover.scrollHeight > popover.clientHeight };
  });
  expect(geometry.picker.left).toBeGreaterThanOrEqual(0);
  expect(geometry.picker.right).toBeLessThanOrEqual(geometry.viewport.width);
  await expect(panel).toHaveCSS('position', 'absolute');
  expect(geometry.picker.width, 'The menu border-box width matches the actual name CTA').toBeCloseTo(geometry.trigger.width, 1);
  expect(geometry.picker.left, 'The menu aligns with the CTA left edge').toBeCloseTo(geometry.trigger.left, 1);
  expect(geometry.picker.right, 'The menu aligns with the CTA right edge').toBeCloseTo(geometry.trigger.right, 1);
  expect(geometry.picker.top - geometry.trigger.bottom, 'Every picker anchors directly below its trigger, including short landscape').toBeCloseTo(geometry.gap, 1);
  expect((geometry.picker.left + geometry.picker.right) / 2, 'The picker centers beneath its trigger').toBeCloseTo((geometry.trigger.left + geometry.trigger.right) / 2, 1);
  expect(geometry.picker.bottom, 'The bounded picker fits inside the viewport').toBeLessThanOrEqual(geometry.viewport.height);
  if (geometry.reflow) expect(geometry.headerPosition, 'Constrained headers scroll naturally while keeping the picker above navigation').toBe('relative');
  return geometry;
}

test.describe('header long-name touch geometry', () => {
  test.use({ hasTouch: true });

  for (const viewport of [
    { width: 320, height: 692 }, { width: 390, height: 900 }, { width: 700, height: 900 },
    { width: 768, height: 900 }, { width: 769, height: 900 }, { width: 1280, height: 900 },
    { width: 700, height: 320 }
  ]) test(`responsive header containment, whole-target touch and picker at ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    const { errors } = await fixture(page);
    const longName = 'North Conservatory Cloud Forest Habitat With An Exceptionally Long Enclosure Name';
    let scenario;
    await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      scope: 'real', needs_setup: false, default_terrarium: enclosure.id,
      terrariums: Array.from({ length: scenario.count }, (_, index) => ({ ...enclosure,
        id: index ? `arbitrary-enclosure-${index}` : enclosure.id, name: scenario.name }))
    }) }));
    await page.route('**/api/timeline?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      terrarium_id: new URL(route.request().url()).searchParams.get('terrarium'), timezone: 'UTC', items: [],
      sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } }, next_cursor: null
    }) }));
    const measurements = [];
    await page.setViewportSize(viewport);
    for (scenario of [
      { name: 'Fern', count: 1 }, { name: 'Fern', count: 24 },
      { name: longName, count: 1 }, { name: longName, count: 24 },
      { name: 'NorthConservatoryCloudForestHabitatWithAnExceptionallyLongUnbrokenName', count: 24, scale: 2 }
    ]) {
        const canSwitch = scenario.count > 1;
        await page.goto(`/?tab=tab-timeline&date=2026-07-09&terrarium=${enclosure.id}`);
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        await page.evaluate(scale => { document.documentElement.style.fontSize = `${(scale || 1) * 100}%`; }, scenario.scale);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const shell = page.locator('.terrarium-switcher-shell');
        if (canSwitch) await expect(shell).not.toHaveClass(/no-switch/);
        else await expect(shell).toHaveClass(/no-switch/);
        await expect(page.locator('#terrarium-logo-name')).toHaveText(scenario.name);
        const link = page.getByRole('link', { name: 'Gaia — Overview', exact: true });
        const initialScroll = await page.evaluate(() => scrollY);
        await expect(link).toBeInViewport({ ratio: 1 });
        const geometry = await link.evaluate(anchor => {
          const box = anchor.getBoundingClientRect();
          const points = [
            [1, 1], [box.width - 1, 1], [1, box.height - 1], [box.width - 1, box.height - 1],
            [box.width / 2, box.height / 2], [1, box.height / 2], [box.width - 1, box.height / 2],
            [box.width / 2, 1], [box.width / 2, box.height - 1],
            ...[0.1, 0.25, 0.5, 0.75, 0.9].flatMap(x => [0.1, 0.25, 0.5, 0.75, 0.9].map(y => [box.width * x, box.height * y]))
          ];
          return { width: box.width, height: box.height, points: points.map(([x, y]) => {
            const hit = document.elementFromPoint(box.x + x, box.y + y);
            return { x, y, hitsLink: anchor.contains(hit), hit: hit?.id || hit?.className || hit?.tagName };
          }) };
        });
        measurements.push({ viewport, ...scenario, ...geometry });
        expect(geometry.width).toBeGreaterThanOrEqual(44); expect(geometry.height).toBeCloseTo(geometry.width, 2);
        expect(geometry.points.every(point => point.hitsLink), JSON.stringify(measurements.at(-1))).toBe(true);
        await page.screenshot({ path: info.outputPath(`header-${scenario.count}-${scenario.name === 'Fern' ? 'short' : 'long'}-${scenario.scale || 1}.png`), animations: 'disabled' });
        if (canSwitch) {
          const trigger = page.locator('#terrarium-picker-trigger');
          await trigger.tap();
          expect(await page.evaluate(() => scrollY), 'Opening does not scroll away the header').toBe(initialScroll);
          await expect(link).toBeInViewport({ ratio: 1 });
          await expect(trigger).toBeInViewport({ ratio: 1 });
          const panel = page.locator('#terrarium-picker-panel');
          await expect(panel).toBeVisible();
          const stacking = await expectPickerPlacement(panel);
          expect(stacking.picker.height).toBeLessThanOrEqual(stacking.viewport.height);
          expect(stacking.picker.height).toBeGreaterThan(44);
          expect(stacking.scrolls, 'Many enclosures use a bounded scrolling picker').toBe(true);
          measurements.at(-1).picker = stacking;
          await page.screenshot({ path: info.outputPath(`header-${scenario.count}-${scenario.name === 'Fern' ? 'short' : 'long'}-${scenario.scale || 1}-picker.png`), animations: 'disabled' });
          // Traverse the complete bounded list; Escape restores trigger focus.
          await page.keyboard.press('End');
          await expect(page.locator('[data-terrarium-id="arbitrary-enclosure-23"]')).toBeFocused();
          await page.keyboard.press('Escape');
          await expect(trigger).toBeFocused();
          expect(await page.evaluate(() => scrollY), 'Escape preserves/returns to the opening viewport').toBe(initialScroll);
          await expect(link).toBeInViewport({ ratio: 1 });
          await trigger.tap();
          // A genuine option tap closes the picker, including outside-shell click handling.
          await tapPickerOption(page, page.locator('[data-terrarium-id="arbitrary-enclosure-1"]'));
          await expect(panel).toBeHidden();
          await expect(trigger).toHaveAttribute('aria-expanded', 'false');
          await expect(page.locator('#terrarium-switcher')).toHaveValue('arbitrary-enclosure-1');
          expect(await page.evaluate(() => scrollY), 'Touch selection keeps the header in view').toBe(initialScroll);
          await expect(link).toBeInViewport({ ratio: 1 });
        } else {
          await expect(page.locator('#terrarium-picker-trigger')).toBeDisabled();
          await expect(page.locator('#terrarium-picker-trigger')).toHaveAttribute('aria-expanded', 'false');
          await expect(page.locator('#terrarium-picker-panel')).toBeHidden();
          await expect(page.locator('#terrarium-switcher')).toHaveValue(enclosure.id);
        }
        // A real touch near the logo's right edge must navigate, never open the enclosure picker.
        const visibleBox = await link.boundingBox();
        await page.touchscreen.tap(visibleBox.x + visibleBox.width - 2, visibleBox.y + visibleBox.height / 2);
        await expect(page.locator('#tab-overview')).toHaveClass(/active/);
        await expect(page.locator('#tab-overview-heading')).toBeFocused();
        await expect(page.locator('#terrarium-picker-panel')).toBeHidden();
        expect(new URL(page.url()).searchParams.get('terrarium')).toBe(canSwitch ? 'arbitrary-enclosure-1' : enclosure.id);
        expect(new URL(page.url()).searchParams.get('date')).toBe('2026-07-09');
        // Scroll a real content surface and ensure sticky navigation cannot cover the header.
        await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        const scrolled = await page.evaluate(() => {
          const header = document.querySelector('.app-header');
          const nav = document.querySelector('.control-panel');
          return { header: header.getBoundingClientRect().toJSON(), nav: nav.getBoundingClientRect().toJSON(),
            headerPosition: getComputedStyle(header).position, navPosition: getComputedStyle(nav).position };
        });
         expect(scrolled.headerPosition, 'Short/tall headers scroll normally; other headers remain sticky').toBe(
           viewport.height <= 500 || scrolled.header.height > viewport.height / 2 ? 'static' : 'sticky'
         );
         expect(scrolled.navPosition, 'Navigation follows its desktop sticky and short-screen reflow rules').toBe(
           viewport.width >= 1025 && scrolled.headerPosition === 'sticky' ? 'sticky' : 'static'
         );
         if (scrolled.navPosition === 'sticky') {
           expect(scrolled.nav.top).toBeGreaterThanOrEqual(scrolled.header.bottom);
         } else {
           expect(scrolled.navPosition).toBe('static');
           expect(scrolled.nav.height, 'Nonsticky navigation stays rendered in the document').toBeGreaterThan(0);
           await expect(page.locator('.sidebar-nav .tab-btn')).toHaveCount(5);
         }
    }
    await info.attach('long-name-logo-hit-tests', { body: JSON.stringify(measurements), contentType: 'application/json' });
    expect(errors).toEqual([]);
  });

  for (const viewport of [{ width: 320, height: 692 }, { width: 700, height: 320 }]) {
    test(`same-prefix picker names remain fully readable and selectable at ${viewport.width}x${viewport.height} 200% text`, async ({ page }, info) => {
      const { errors } = await fixture(page);
      const prefix = 'NorthConservatoryCloudForestHabitat with a shared upper canopy corridor and identical keeper context '
        + 'continuing past the west conservatory nursery and the sheltered woodland planting area to the final enclosure ';
      const names = [prefix + 'Amber', prefix + 'Violet'];
      const ids = [enclosure.id, 'same-prefix-sibling'];
      await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        scope: 'real', needs_setup: false, default_terrarium: ids[0], terrariums: names.map((name, index) => ({ ...enclosure, id: ids[index], name }))
      }) }));
      await page.route('**/api/timeline?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        terrarium_id: new URL(route.request().url()).searchParams.get('terrarium'), timezone: 'UTC', items: [],
        sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } }, next_cursor: null
      }) }));
      await page.setViewportSize(viewport);
      await page.goto(`/?tab=tab-overview&date=2026-07-09&terrarium=${ids[0]}`);
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const trigger = page.locator('#terrarium-picker-trigger');
      const panel = page.locator('#terrarium-picker-panel');
      const options = ids.map(id => page.locator(`[data-terrarium-id="${id}"]`));
      const originalScroll = await page.evaluate(() => scrollY);
      await trigger.tap();
      expect(await page.evaluate(() => scrollY)).toBe(originalScroll);
      const records = [];
      for (const [index, option] of options.entries()) {
        if (index) await page.keyboard.press('ArrowDown');
        await expect(option).toBeFocused();
        const evidence = await expectPickerNameReachable(page, option, true);
        expect(evidence.text).toBe(names[index]);
        expect(evidence.lines).toBeGreaterThan(1);
        expect(evidence.rowHeight, 'The fixture exercises a row taller than its bounded picker').toBeGreaterThan(evidence.frameHeight);
        expect(evidence.visited).toHaveLength(evidence.lines);
        expect(evidence.documentWidth, 'The whole chooser view has no horizontal overflow').toBeLessThanOrEqual(evidence.viewportWidth);
        expect(evidence.visited.at(-1).scroll).toBeGreaterThan(evidence.visited[0].scroll);
        records.push({ name: names[index], ...evidence });
        await page.screenshot({ path: info.outputPath(`full-name-${index ? 'Violet' : 'Amber'}-suffix.png`), animations: 'disabled' });
      }
      const bounds = await expectPickerPlacement(panel);
      expect(bounds.picker.bottom).toBeLessThanOrEqual(bounds.viewport.height);
      // Touch the actually visible distinguishing suffix, not an offscreen row center.
      await tapPickerOption(page, options[1]);
      await expect(panel).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(page.locator('#terrarium-switcher')).toHaveValue(ids[1]);
      await expect(trigger).toHaveAccessibleName(`Timeline & Settings enclosure ${names[1]}`);
      expect(new URL(page.url()).searchParams.get('terrarium')).toBe(ids[1]);
      await page.keyboard.press('ArrowDown');
      await expect(options[1]).toBeFocused();
      await page.keyboard.press('Home');
      await expect(options[0]).toBeFocused();
      await expectPickerNameReachable(page, options[0], true);
      await page.keyboard.press('Enter');
      await expect(panel).toBeHidden();
      await expect(trigger).toBeFocused();
      await expect(page.locator('#terrarium-switcher')).toHaveValue(ids[0]);
      await expect(trigger).toHaveAccessibleName(`Timeline & Settings enclosure ${names[0]}`);
      expect(new URL(page.url()).searchParams.get('terrarium')).toBe(ids[0]);
      expect(await page.evaluate(() => scrollY)).toBe(originalScroll);
      await expect(page.getByRole('link', { name: 'Gaia — Overview', exact: true })).toBeInViewport({ ratio: 1 });
      await info.attach('complete-picker-name-reachability', { body: JSON.stringify(records), contentType: 'application/json' });
      expect(errors).toEqual([]);
    });
  }
});

test('Timeline local clocks, independent toggles and image keyboard activation stay concise', async ({ page }, info) => {
  const { requests } = await fixture(page);
  await page.route('**/api/timeline?**', route => {
    const query = new URL(route.request().url()).searchParams;
    const items = [
      { id: 'local-camera', type: 'camera', date: '2026-07-10', time: { at: null, basis: 'filename', precision: 'local_clock', localTime: '17:42:09', timezone: 'America/Los_Angeles', offset: null, ambiguity: 'unresolved' }, media },
      { id: 'timestamp-upload', type: 'upload', date: '2026-07-10', time: { at: stamp, basis: 'historical_image_time', precision: 'instant' }, filename: 'a-very-long-synthetic-upload-filename-that-should-not-be-visible.jpg', media },
      { id: 'manual-note', type: 'note', date: '2026-07-10', time: { at: stamp, basis: 'recorded_timestamp', precision: 'instant' }, note: 'Synthetic keeper note' }
    ].filter(item => query.get('types').split(',').includes(item.type));
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ terrarium_id: enclosure.id, timezone: 'America/Los_Angeles', items, next_cursor: null, sources: { camera: { status: 'available' }, upload: { status: 'available' }, note: { status: 'available' } } }) });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?tab=tab-timeline&date=2026-07-10');
  const camera = page.locator('[data-event-id="local-camera"]');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(camera.locator('.photo-caption-date')).toHaveText('5:42:09 PM');
  await expect(camera.locator('time')).toHaveAttribute('datetime', '2026-07-10T17:42:09');
  await expect(camera).toContainText('UTC offset not recorded');
  await expect(camera.locator('.photo-caption > .photo-caption-meta')).toHaveText('Camera local time');
  const photo = camera.locator('button[data-evidence-original]');
  const timeDetails = camera.locator('.photo-details');
  await expect(timeDetails).toHaveCount(1);
  await expect(timeDetails.locator('summary')).toHaveText('Time details');
  await expect(timeDetails.locator('p')).toBeHidden();
  await expect(timeDetails.locator('p')).toContainText('Filename clock; no instant inferred.');
  await expect(photo).toHaveAccessibleName(/Open photo:.*Camera clock.*UTC offset not recorded/);
  await expect(photo).toHaveAttribute('data-caption', /Camera clock.*UTC offset not recorded/);
  await expect(page.locator('#timeline-list')).not.toContainText(/snapshot|source_payload|local_clock|a-very-long-synthetic/);
  await expect(page.locator('[data-timeline-refresh]')).toBeHidden();
  await expect(page.locator('#timeline-status')).toHaveClass('visually-hidden');
  await expect(page.getByRole('button', { name: 'Open original', exact: true })).toHaveCount(0);
  await photo.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#lightbox')).toBeVisible();
  await page.keyboard.press('Escape'); await expect(photo).toBeFocused();
  const upload = page.locator('[data-timeline-type="upload"]');
  await upload.click(); await expect(upload).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-timeline-type="camera"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-timeline-type="note"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.timeline-entry-upload')).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get('types')).toBe('camera,note');
  await page.reload(); await expect(upload).toHaveAttribute('aria-pressed', 'false');
  await expect(camera).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: info.outputPath('timeline-local-clock.png'), fullPage: true, animations: 'disabled' });
  expect(requests.some(url => url.pathname === '/api/uploads')).toBe(false);
});

test('Settings opens each category first card, preserves deep links and uses spaced 44px setup controls', async ({ page }, info) => {
  await fixture(page, { blueWhale: true });
  await page.goto('/?tab=tab-settings&settings=environmental-setup&section=settings-fans-section');
  await expect(page.locator('#settings-fans-section .settings-section-toggle')).toHaveAttribute('aria-expanded', 'true');
  expect(new URL(page.url()).searchParams.get('section')).toBe('settings-fans-section');
  for (const [category, first] of [
    ['setup-hardware', 'setup-validation-section'], ['timelapse-capture', 'timelapse-settings-section'],
    ['residents-care', 'settings-residents-section'], ['environmental-setup', 'settings-hardware-section'],
    ['bioactive-inventory', 'settings-bioactive-section'], ['data-support', 'data-protection-section']
  ]) {
    await page.locator(`#settings-subpage-chip-${category}`).click();
    if (category === 'residents-care') {
      await expect(page.locator(`#${first} .resident-roster-header`)).toBeVisible();
      await expect(page.locator(`#${first} #resident-roster`)).toBeVisible();
    } else if (category === 'setup-hardware') {
      await expect(page.locator(`#${first} #setup-validation-body`)).toBeVisible();
    } else if (category === 'bioactive-inventory') {
      await expect(page.locator(`#${first} #baseline-bioactive`)).toBeVisible();
    } else {
      await expect(page.locator(`#${first} .settings-section-toggle`).first()).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator(`#${first} > .settings-section-content`)).toBeVisible();
    }
    expect(new URL(page.url()).searchParams.has('section')).toBe(false);
  }
  await page.locator('#settings-subpage-chip-setup-hardware').click();
  const setup = page.locator('#setup-validation-section');
  await expect(setup.locator('[data-setup-check-id]')).toHaveCount(3);
  await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await setup.scrollIntoViewIfNeeded();
    const geometry = await setup.evaluate(el => ({
      overflow: el.scrollWidth > el.clientWidth,
      buttons: [...el.querySelectorAll('.setup-validation-controls button, [data-action="setup-retest"]')]
        .filter(button => button.getClientRects().length > 0).map(button => {
        const rect = button.getBoundingClientRect(); return { width: rect.width, height: rect.height };
      }),
      gap: parseFloat(getComputedStyle(el.querySelector('.setup-check-list')).rowGap)
    }));
    expect(geometry.overflow).toBe(false); expect(geometry.gap).toBeGreaterThanOrEqual(12);
    expect(geometry.buttons.length).toBeGreaterThan(0);
    for (const button of geometry.buttons) { expect(button.width).toBeGreaterThanOrEqual(44); expect(button.height).toBeGreaterThanOrEqual(44); }
    // Full-page capture at the top avoids a sticky header being composited over
    // a scrolled element screenshot; no production surface is hidden for capture.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`setup-validation-${width}.png`), fullPage: true, animations: 'disabled' });
  }
  await page.locator('#dashboard-config-section .settings-section-toggle').click();
  await page.locator('#terrarium-display-name').fill('Unsaved category draft');
  await page.locator('#settings-subpage-chip-data-support').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator('#settings-subpage-chip-data-support')).toHaveAttribute('aria-current', 'page');
  await page.locator('#settings-subpage-chip-setup-hardware').click();
  await page.locator('.tab-btn[data-tab="tab-timeline"]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#terrarium-display-name')).toHaveValue('Unsaved category draft');
  await expect(page.locator('#settings-subpage-chip-setup-hardware')).toHaveAttribute('aria-current', 'page');
});

test('a saved note appears automatically after a mixed-source build takes more than four polls', async ({ page }) => {
  await fixture(page);
  let saved = false;
  let preparations = 0;
  const timelineRequests = [];
  await page.route('**/api/caretaker-note?**', async route => {
    if (route.request().method() === 'POST') saved = true;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ note: saved ? 'Slow build saved note' : '' }) });
  });
  await page.route('**/api/timeline?**', async route => {
    const query = new URL(route.request().url()).searchParams;
    timelineRequests.push(Object.fromEntries(query));
    if (saved && preparations++ < 5) return route.fulfill({ status: 202, headers: { 'Retry-After': '1' }, contentType: 'application/json', body: JSON.stringify({ code: 'TIMELINE_PREPARING' }) });
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ terrarium_id: enclosure.id, timezone: 'UTC', items: saved ? [{ id: 'new-note', type: 'note', date: '2026-07-10', time: { at: stamp, basis: 'recorded_timestamp', precision: 'instant' }, note: 'Slow build saved note', revision: { current: true } }] : [], sources: { camera: { status: 'available' }, upload: { status: 'available' }, note: { status: 'available' } }, next_cursor: null }) });
  });
  await page.goto(`/?tab=tab-timeline&terrarium=${enclosure.id}&date=2026-07-10`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  await page.locator('#txt-caretaker-note').fill('Slow build saved note');
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await expect(page.locator('#timeline-list .raw-note-text')).toHaveText('Slow build saved note', { timeout: 12000 });
  expect(preparations).toBeGreaterThan(4);
  expect(timelineRequests.filter(query => query.refresh === 'true')).toHaveLength(1);
  expect(timelineRequests.every(query => query.terrarium === enclosure.id && query.start === '2026-07-10' && query.types === 'camera,upload,note')).toBe(true);
  await expect(page.locator('[data-timeline-type="note"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-timeline-refresh]')).toBeHidden();
});

test('keyboard Retry keeps focus on the view heading for per-card and Timeline recovery', async ({ page }) => {
  await fixture(page);
  await page.goto('/?date=2026-07-10');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const cardRetry = page.locator('[data-overview-source-retry]');
  await expect(cardRetry).toBeVisible();
  await cardRetry.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
  await expect(cardRetry).toBeVisible();
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
  await page.locator('[data-tab="tab-timeline"]').click();
  const retry = page.locator('[data-timeline-refresh]');
  await expect(retry).toBeVisible();
  await retry.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#tab-timeline-heading')).toBeFocused();
  await expect(retry).toBeVisible();
  await expect(page.locator('#tab-timeline-heading')).toBeFocused();
});
