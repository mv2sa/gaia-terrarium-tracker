const { expect, test } = require('./smoke-server-fixture');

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

async function fixture(page, { demo = false } = {}) {
  const requests = [];
  const errors = [];
  let preparing = true;
  let expire = false;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    requests.push(url);
    const json = (data, status = 200, headers = {}) => route.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/auth/status') return json({ enabled: demo, authenticated: demo, configured: demo, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: demo, terrariumId: enclosure.id });
    if (url.pathname === '/api/demo/reset') return json({ terrariumId: enclosure.id, anchorDate: '2026-07-10' });
    if (url.pathname === '/api/terrariums') return json({ scope: demo ? 'demo' : 'real', default_terrarium: enclosure.id, terrariums: [enclosure] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/setup-checks') return json({ overall_status: 'ok', global_checks: [
      { id: 'storage-notes', label: 'Record storage', summary: 'Records can be saved.', status: 'ok' }
    ], terrariums: [{ terrarium_id: enclosure.id, name: enclosure.name, status: 'ok', capability_checks: [
      { id: 'camera', label: 'Camera connection', summary: 'Camera source is configured.', status: 'ok' },
      { id: 'sensors', label: 'Sensor connection', summary: 'Sensor source is configured.', status: 'ok' }
    ] }] });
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
  return { requests, errors, expire: () => { expire = true; } };
}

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
    await expect(page.locator('.overview-card')).toContainText('File modified');
    await page.locator('.overview-probe-disclosure summary').click();
    await expect(page.getByText('Lower ledge', { exact: true })).toBeVisible();
    await expect(page.locator('#onboarding-checklist-card')).toContainText('Example setup task');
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
      await expect(page.locator('.reports-enclosure-context h4')).toHaveText(enclosure.name);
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
    expect(requests.filter(url => url.pathname === '/api/reports')).toHaveLength(0);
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
    expect(requests.filter(url => url.pathname === '/api/reports')).toHaveLength(0);
    expect(errors).toEqual([]);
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

test('checklist A controls retire before a failed B load and cannot mutate B or revive on ABA', async ({ page }) => {
  const controls = await fixture(page);
  const other = { ...enclosure, id: 'other-enclosure', name: 'Other enclosure' };
  await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ default_terrarium: enclosure.id, terrariums: [enclosure, other] }) }));
  await page.route('**/api/onboarding-checklist?**', async route => {
    const id = new URL(route.request().url()).searchParams.get('terrarium');
    if (id !== other.id) return route.fallback();
    await new Promise(resolve => setTimeout(resolve, 300));
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  });
  await page.goto('/?date=2026-07-10');
  await expect(page.locator('[data-action="dismiss-onboarding-checklist"]')).toBeVisible();
  await page.evaluate(() => { window.oldChecklistControl = document.querySelector('[data-action="dismiss-onboarding-checklist"]'); });
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${other.id}"]`).click();
  await expect(page.locator('[data-action="dismiss-onboarding-checklist"]')).toHaveCount(0);
  await expect(page.locator('#onboarding-checklist-items')).toContainText('could not be loaded');
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${enclosure.id}"]`).click();
  await expect(page.locator('[data-action="dismiss-onboarding-checklist"]')).toBeVisible();
  await page.evaluate(() => { document.getElementById('onboarding-checklist-items').append(window.oldChecklistControl); window.oldChecklistControl.click(); });
  expect(controls.requests.some(url => /onboarding-checklist\/(ack|dismiss)$/.test(url.pathname))).toBe(false);
});

test('Overview holds the checklist until loading settles and shows Retry only after failure', async ({ page }, info) => {
  await fixture(page);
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
  await expect(page.locator('#onboarding-checklist-items')).toContainText('Example setup task');
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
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
  await expect(page.locator('#onboarding-checklist-card')).toBeVisible();
  // A completed checklist must not reappear, even transiently, during a retry.
  await page.route('**/api/onboarding-checklist?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ summary: { status: 'complete', complete: 1, total: 1 }, items: [{ id: 'done', complete: true }] }) }));
  await page.locator('[data-tab="tab-timeline"]').click();
  await page.locator('[data-tab="tab-overview"]').click();
  await expect(page.locator('#overview-grid .overview-card')).toBeVisible();
  await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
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
    await expect(mark).toHaveAttribute('aria-hidden', 'true');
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
  await page.addInitScript(() => {
    window.overviewPaintEvidence = [];
    new MutationObserver(() => {
      if (document.querySelector('#overview-grid .evidence-loading-mark')) window.overviewPaintEvidence.push('loading-mark-created');
      if (document.querySelector('#overview-grid .overview-card') && !document.body.classList.contains('app-shell-ready')) window.overviewPaintEvidence.push('settled-before-handoff');
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto('/?date=2026-07-10');
  await expect(page.locator('.overview-card')).toHaveCount(1);
  expect(await page.evaluate(() => window.overviewPaintEvidence)).toEqual(expect.arrayContaining(['loading-mark-created', 'settled-before-handoff']));
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('.overview-card')).toBeVisible();
  await expect(page.locator('.evidence-loading-mark')).toHaveCount(0);
  await info.attach('fast-overview-handoff', { body: JSON.stringify(await page.evaluate(() => window.overviewPaintEvidence)), contentType: 'application/json' });
});

test('header Gaia link preserves context, native new tabs, draft cancellation, picker focus and Overview no-op', async ({ page }, info) => {
  const { requests, errors } = await fixture(page);
  const other = { ...enclosure, id: 'other-arbitrary-enclosure', name: 'Other enclosure' };
  await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ default_terrarium: enclosure.id, terrariums: [enclosure, other] }) }));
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
    expect(box.width).toBe(48); expect(box.height).toBe(48);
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

test.describe('header long-name touch geometry', () => {
  test.use({ hasTouch: true });

  test('long names leave the native logo hitbox independent with and without enclosure switching', async ({ page }, info) => {
    const { errors } = await fixture(page);
    const longName = 'North Conservatory Cloud Forest Habitat With An Exceptionally Long Enclosure Name';
    const longEnclosure = { ...enclosure, name: longName };
    let switchable = true;
    await page.route('**/api/terrariums', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      default_terrarium: enclosure.id,
      terrariums: switchable ? [longEnclosure, { ...longEnclosure, id: 'another-long-name-enclosure' }] : [longEnclosure]
    }) }));
    const measurements = [];
    for (const width of [320, 390, 700, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const canSwitch of [true, false]) {
        switchable = canSwitch;
        await page.goto(`/?tab=tab-timeline&date=2026-07-09&terrarium=${enclosure.id}`);
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        const shell = page.locator('.terrarium-switcher-shell');
        if (canSwitch) await expect(shell).not.toHaveClass(/no-switch/);
        else await expect(shell).toHaveClass(/no-switch/);
        await expect(page.locator('#terrarium-logo-name')).toHaveText(longName);
        const link = page.getByRole('link', { name: 'Gaia — Overview', exact: true });
        const geometry = await link.evaluate(anchor => {
          const box = anchor.getBoundingClientRect();
          const points = [
            [1, 1], [box.width - 1, 1], [1, box.height - 1], [box.width - 1, box.height - 1],
            [box.width / 2, box.height / 2], [1, box.height / 2], [box.width - 1, box.height / 2],
            [box.width / 2, 1], [box.width / 2, box.height - 1],
            ...[40, 46].flatMap(x => [12, 24, 36].map(y => [x, y]))
          ];
          return { width: box.width, height: box.height, points: points.map(([x, y]) => {
            const hit = document.elementFromPoint(box.x + x, box.y + y);
            return { x, y, hitsLink: anchor.contains(hit), hit: hit?.id || hit?.className || hit?.tagName };
          }) };
        });
        measurements.push({ viewport: width, switchable: canSwitch, ...geometry });
        expect(geometry.width).toBe(48); expect(geometry.height).toBe(48);
        expect(geometry.points.every(point => point.hitsLink), JSON.stringify(measurements.at(-1))).toBe(true);
        await page.screenshot({ path: info.outputPath(`header-long-name-${width}-${canSwitch ? 'switchable' : 'no-switch'}.png`), animations: 'disabled' });
        if (canSwitch) {
          const trigger = page.locator('#terrarium-picker-trigger');
          await trigger.tap();
          const panel = page.locator('#terrarium-picker-panel');
          await expect(panel).toBeVisible();
          const stacking = await panel.evaluate(popover => {
            const anchor = document.getElementById('gaia-overview-link');
            const logo = anchor.getBoundingClientRect();
            const picker = popover.getBoundingClientRect();
            const left = Math.max(logo.left, picker.left), right = Math.min(logo.right, picker.right);
            const top = Math.max(logo.top, picker.top), bottom = Math.min(logo.bottom, picker.bottom);
            const overlaps = right > left && bottom > top;
            const hit = overlaps ? document.elementFromPoint((left + right) / 2, (top + bottom) / 2) : null;
            return { linkLayer: Number(getComputedStyle(anchor).zIndex), pickerLayer: Number(getComputedStyle(popover).zIndex),
              overlaps, pickerHit: overlaps ? popover.contains(hit) : null };
          });
          expect(stacking.linkLayer).toBeLessThan(stacking.pickerLayer);
          if (stacking.overlaps) expect(stacking.pickerHit).toBe(true);
          measurements.at(-1).picker = stacking;
          await page.screenshot({ path: info.outputPath(`header-long-name-${width}-picker-open.png`), animations: 'disabled' });
          // A genuine option tap remains available above the raised logo and closes the picker.
          await page.locator(`[data-terrarium-id="${enclosure.id}"]`).tap();
          await expect(panel).toBeHidden();
          await expect(trigger).toHaveAttribute('aria-expanded', 'false');
        }
        // A real touch near the logo's right edge must navigate, never open the enclosure picker.
        const box = await link.boundingBox();
        await page.touchscreen.tap(box.x + 46, box.y + 24);
        await expect(page.locator('#tab-overview')).toHaveClass(/active/);
        await expect(page.locator('#tab-overview-heading')).toBeFocused();
        await expect(page.locator('#terrarium-picker-panel')).toBeHidden();
        expect(new URL(page.url()).searchParams.get('terrarium')).toBe(enclosure.id);
        expect(new URL(page.url()).searchParams.get('date')).toBe('2026-07-09');
      }
    }
    await info.attach('long-name-logo-hit-tests', { body: JSON.stringify(measurements), contentType: 'application/json' });
    expect(errors).toEqual([]);
  });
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
  await expect(camera.locator('.photo-details p')).toBeHidden();
  await expect(page.locator('#timeline-list')).not.toContainText(/snapshot|source_payload|local_clock|a-very-long-synthetic/);
  await expect(page.locator('[data-timeline-refresh]')).toBeHidden();
  await expect(page.locator('#timeline-status')).toHaveClass('visually-hidden');
  await expect(page.getByRole('button', { name: 'Open original', exact: true })).toHaveCount(0);
  const photo = camera.locator('button');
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
  await fixture(page);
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
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await setup.scrollIntoViewIfNeeded();
    const geometry = await setup.evaluate(el => ({
      overflow: el.scrollWidth > el.clientWidth,
      buttons: [...el.querySelectorAll('.setup-validation-controls button, [data-action="setup-retest"]')].map(button => {
        const rect = button.getBoundingClientRect(); return { width: rect.width, height: rect.height };
      }),
      gap: parseFloat(getComputedStyle(el.querySelector('.setup-check-list')).rowGap)
    }));
    expect(geometry.overflow).toBe(false); expect(geometry.gap).toBeGreaterThanOrEqual(12);
    for (const button of geometry.buttons) { expect(button.width).toBeGreaterThanOrEqual(44); expect(button.height).toBeGreaterThanOrEqual(44); }
    // Full-page capture at the top avoids a sticky header being composited over
    // a scrolled element screenshot; no production surface is hidden for capture.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`setup-validation-${width}.png`), fullPage: true, animations: 'disabled' });
  }
  await page.locator('#dashboard-config-section .settings-section-toggle').click();
  await page.locator('#terrarium-display-name').fill('Unsaved category draft');
  await page.locator('#settings-subpage-chip-data-support').click();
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
