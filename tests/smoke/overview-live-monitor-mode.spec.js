const fs = require('fs');
const path = require('path');
const { expect, test } = require('./smoke-server-fixture');

const stamp = '2026-07-10T12:00:00Z';
const media = { id: 'fixture', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };
const liveFrame = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'demo', 'arcadia', 'media', 'arcadia-overview-night.jpg'));

function enclosure(n) {
  return { id: `monitor-${n}`, name: `Monitor enclosure ${n}`, icon: '🦎', theme: 'tropical', has_camera: true, has_live_camera: true, has_sensors: true };
}

function overviewPayload(count) {
  return {
    scope: 'installation',
    checked_at: stamp,
    timezone: 'UTC',
    next_cursor: null,
    items: Array.from({ length: count }, (_, index) => ({
      terrarium: enclosure(index),
      sensors: { status: 'available', source: 'pi', checked_at: stamp, live_basis: 'live', observed_at: stamp, probes: [] },
      targets: { status: 'available', source: 'saved_baseline', values: {} },
      camera: { status: 'available', source: 'pi', checked_at: stamp, source_time: stamp, timestamp_basis: 'filesystem_mtime', freshness: 'fresh', media }
    }))
  };
}

async function installFixture(page, { enabled }) {
  const errors = [];
  const liveRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: Buffer.alloc(0) }));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/live-monitor-mode') return json({ enabled });
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) {
      liveRequests.push(url.href);
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: liveFrame });
    }
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure(0).id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure(0).id, terrariums: [enclosure(0)] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/sensors/map') return json({ probes: [] });
    if (url.pathname === '/api/sensors/latest') return json({ contract_version: 'sensor-telemetry-v2', probe_series: [] });
    if (url.pathname === '/api/setup-checks') return json({ live_checks_performed: true, overall_status: 'ok', global_checks: [], terrariums: [] });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/caretaker-note') return json({ note: '' });
    if (url.pathname === '/api/overview') return json(overviewPayload(4));
    return json({});
  });
  return { errors, liveRequests };
}

test('Overview live monitor mode starts the wall without a click', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await installFixture(page, { enabled: true });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  // The wall starts on its own: every camera card reaches LIVE with no per-card click.
  await expect(page.locator('#overview-monitor-bar')).toBeVisible();
  await expect(page.locator('#overview-monitor-text')).toContainText('Live monitor mode');
  await expect(page.locator('#overview-grid .overview-card [data-overview-live-badge]')).toHaveCount(4);
  for (const badge of await page.locator('[data-overview-live-badge]').all()) {
    await expect(badge).toBeVisible();
  }
  await expect(page.locator('[data-overview-live]').first()).toHaveText('Stop');
  await expect(page.locator('.overview-camera-media [data-overview-live]:visible')).toHaveCount(0);
  const stop = page.locator('[data-overview-live]').first();
  await stop.focus(); await page.keyboard.press('Enter');
  await expect(stop).toBeHidden();
  await expect(page.locator('[data-overview-snapshot-frame] button').first()).toBeFocused();
  await expect(page.locator('.overview-camera-media [data-overview-live]:visible')).toHaveCount(0);
  expect(fixture.liveRequests.length).toBeGreaterThanOrEqual(4);
  expect(fixture.errors).toEqual([]);
});

test('Overview live monitor mode stays manual when the setting is off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await installFixture(page, { enabled: false });
  const monitorModeResponsePromise = page.waitForResponse(response => response.url().includes('/api/live-monitor-mode'));
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-grid .overview-card [data-overview-live]').first()).toBeVisible();

  await monitorModeResponsePromise;
  await expect(page.locator('#overview-monitor-bar')).toBeHidden();
  await expect(page.locator('[data-overview-live-badge]').first()).toBeHidden();
  expect(fixture.liveRequests).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test('Overview live monitor mode pauses from the indicator without breaking the 390 layout', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await installFixture(page, { enabled: true });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('[data-overview-live-badge]').first()).toBeVisible();

  const toggle = page.locator('#btn-overview-monitor-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveText('Resume');
  await expect(page.locator('[data-overview-live]').first()).toHaveText('Play live view');
  await expect(page.locator('[data-overview-live]:visible')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await toggle.click();
  await expect(toggle).toHaveText('Pause');
  await expect(page.locator('[data-overview-live-badge]').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(fixture.errors).toEqual([]);
});
