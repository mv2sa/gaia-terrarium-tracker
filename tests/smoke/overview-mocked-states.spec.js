const fs = require('fs');
const path = require('path');
const { expect, test } = require('./smoke-server-fixture');

const stamp = '2026-07-10T12:00:00Z';
const olderStamp = '2026-07-10T10:55:00Z';
const enclosure = { id: 'example-treebark', name: 'Example treebark', icon: '🌿', theme: 'treebark', has_camera: true, has_sensors: true };
const media = { id: 'fixture', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };
const artifactRoot = path.join(__dirname, '..', '.tmp', 'overview-states');
const states = ['populated', 'empty', 'sensors-offline', 'camera-unavailable', 'partial', 'mean-cohort', 'loading', 'overview-failure'];
const viewports = [
  ['desktop', { width: 1440, height: 1000 }],
  ['mobile', { width: 390, height: 844 }]
];
const namedSelection = { mode: 'named', selected_probe: null, mean_probes: [], status: 'available', probe: null, mean: null };

function namedProbe(overrides = {}) {
  return {
    series_id: 'upper',
    recorded_label: 'upper',
    label: 'Upper ledge',
    purpose: 'Canopy',
    observed_at: stamp,
    timestamp_basis: 'source_payload',
    freshness: 'fresh',
    temperature_c: 28,
    humidity_pct: 67,
    ...overrides
  };
}

function targets(status = 'available') {
  return {
    status,
    source: 'saved_baseline',
    values: {
      temperature_day: { min_c: 24, max_c: 30 },
      temperature_night: { min_c: 20, max_c: 24 },
      temperature_basking: { min_c: 28, max_c: 34 },
      humidity_day: { min_pct: 60, max_pct: 80 },
      humidity_night: { min_pct: 70, max_pct: 90 }
    }
  };
}

function camera(overrides = {}) {
  return {
    status: 'available',
    source: 'pi',
    checked_at: stamp,
    source_time: stamp,
    timestamp_basis: 'filesystem_mtime',
    freshness: 'fresh',
    media,
    ...overrides
  };
}

function itemFor(state) {
  const probe = namedProbe();
  const sensors = {
    status: 'available',
    source: 'pi',
    checked_at: stamp,
    live_basis: 'live',
    observed_at: stamp,
    probes: [probe],
    overview: { ...namedSelection, probe }
  };
  if (state === 'sensors-offline') {
    sensors.live_basis = 'offline';
    sensors.observed_at = olderStamp;
    sensors.probes[0] = namedProbe({ observed_at: olderStamp, freshness: 'offline' });
    sensors.overview.probe = sensors.probes[0];
  }
  if (state === 'partial') {
    sensors.status = 'partial';
    sensors.overview.status = 'partial';
  }
  if (state === 'mean-cohort') {
    const upper = namedProbe();
    const lower = namedProbe({ series_id: 'lower', recorded_label: 'lower', label: 'Lower ledge', temperature_c: 20, humidity_pct: null });
    sensors.probes = [upper, lower];
    sensors.overview = {
      mode: 'mean',
      selected_probe: null,
      mean_probes: [
        { terrarium: enclosure.id, label: 'upper' },
        { terrarium: enclosure.id, label: 'lower' }
      ],
      status: 'partial',
      probe: null,
      mean: {
        temperature_c: 24,
        humidity_pct: 67,
        temperature: { count: 2, expected: 2, min: 20, max: 28, min_probe: { terrarium: enclosure.id, label: 'lower' }, max_probe: { terrarium: enclosure.id, label: 'upper' }, status: 'available' },
        humidity: { count: 1, expected: 2, min: 67, max: 67, min_probe: { terrarium: enclosure.id, label: 'upper' }, max_probe: { terrarium: enclosure.id, label: 'upper' }, status: 'partial' },
        excluded: [{ terrarium: enclosure.id, label: 'lower', metric: 'humidity', reason: 'missing' }]
      }
    };
  }
  const base = { terrarium: enclosure, sensors, targets: targets(), camera: camera() };
  if (state === 'camera-unavailable') {
    base.camera = { status: 'unavailable', error: { code: 'OVERVIEW_CAMERA_UNAVAILABLE' } };
  }
  if (state === 'partial') {
    base.targets = targets('unavailable');
    base.camera = { status: 'not_configured' };
  }
  return base;
}

function overviewPayload(state) {
  if (state === 'empty') return { scope: 'installation', checked_at: stamp, timezone: 'UTC', next_cursor: null, items: [] };
  return { scope: 'installation', checked_at: stamp, timezone: 'UTC', next_cursor: null, items: [itemFor(state)] };
}

async function installGuards(page) {
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: Buffer.alloc(0) }));
}

async function installApiFixture(page, state) {
  const errors = [];
  let releaseOverview;
  const overviewGate = state === 'loading' ? new Promise(resolve => { releaseOverview = resolve; }) : null;
  page.on('pageerror', error => errors.push(error.message));
  await installGuards(page);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure.id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure] });
    if (url.pathname === '/api/config') {
      const overviewSensor = state === 'mean-cohort'
        ? { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: enclosure.id, label: 'upper' }, { terrarium: enclosure.id, label: 'lower' }] }
        : { mode: 'named', selectedProbe: null, meanProbes: [] };
      return json({ temperatureUnit: 'c', overviewSensor });
    }
    if (url.pathname === '/api/sensors/latest') return json({ contract_version: 'sensor-telemetry-v2', probe_series: [{ recorded_label: 'upper', name: 'Upper ledge' }, { recorded_label: 'lower', name: 'Lower ledge' }] });
    if (url.pathname === '/api/setup-checks') return json({ live_checks_performed: true, overall_status: 'ok', global_checks: [{ id: 'storage', label: 'Record storage', summary: 'Records can be saved.', status: 'ok' }], terrariums: [{ terrarium_id: enclosure.id, name: enclosure.name, status: 'ok', capability_checks: [{ id: 'camera', label: 'Camera connection', summary: 'Camera source is configured.', status: 'ok' }, { id: 'sensors', label: 'Sensor connection', summary: 'Sensor source is configured.', status: 'ok' }] }] });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete', complete: 1, total: 1 }, items: [{ id: 'done', complete: true, status: 'complete' }] });
    if (url.pathname === '/api/caretaker-note') return json({ note: '' });
    if (url.pathname === '/api/overview') {
      if (state === 'overview-failure') return json({ code: 'OVERVIEW_UNAVAILABLE' }, 503);
      if (overviewGate) await overviewGate;
      return json(overviewPayload(state));
    }
    return json({});
  });
  return { errors, releaseOverview };
}

async function assertState(page, state) {
  if (state === 'empty') {
    await expect(page.locator('#overview-grid .overview-card')).toHaveCount(0);
    await expect(page.locator('#overview-grid')).toContainText('No enclosures to show');
    return;
  }
  const card = page.locator('#overview-grid .overview-card');
  await expect(card).toBeVisible();
  if (state === 'populated') {
    await expect(card).toContainText('28°C');
    await expect(card).toContainText('67%');
    await expect(card).toContainText('Saved target ranges');
    await expect(card.locator('[data-overview-snapshot-frame] img')).toHaveAttribute('src', media.thumbnail_url);
  } else if (state === 'sensors-offline') {
    await expect(card).toContainText(/Sensors offline · last reading/);
  } else if (state === 'camera-unavailable') {
    await expect(card).toContainText('No camera preview available.');
  } else if (state === 'partial') {
    await expect(card).toContainText('Partly available');
    await expect(card.locator('[data-overview-source-retry]')).toBeVisible();
  } else if (state === 'mean-cohort') {
    await expect(card.locator('.overview-mean-metric')).toHaveCount(2);
    await expect(card).toContainText('Excluded readings');
  }
}

async function assertNoOverflow(page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

async function capture(page, testInfo, state, viewportName) {
  const fileName = `${state}-${viewportName}.png`;
  const screenshotPath = path.join(artifactRoot, fileName);
  const relativePath = path.relative(process.cwd(), screenshotPath);
  fs.mkdirSync(artifactRoot, { recursive: true });
  await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled', caret: 'hide' });
  await testInfo.attach(fileName, { path: screenshotPath, contentType: 'image/png' });
  console.log(`OVERVIEW_STATE_SCREENSHOT ${relativePath}`);
}

for (const [viewportName, viewport] of viewports) {
  for (const state of states) {
    test(`Overview mocked state ${state} at ${viewportName}`, async ({ page }, testInfo) => {
      await page.setViewportSize(viewport);
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const fixture = await installApiFixture(page, state);
      await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();

      if (state === 'loading') {
        await expect(page.locator('#overview-grid .chart-state-spinner')).toBeVisible();
        await expect(page.locator('#overview-grid .overview-card')).toHaveCount(0);
      } else if (state === 'overview-failure') {
        await expect(page.locator('#overview-grid .overview-card')).toHaveCount(0);
        await expect(page.locator('#overview-status')).toBeVisible();
        await expect(page.locator('#overview-status')).toContainText('could not be checked');
        await expect(page.locator('[data-overview-refresh]')).toBeVisible();
      } else {
        await assertState(page, state);
      }

      await assertNoOverflow(page);
      await capture(page, testInfo, state, viewportName);

      if (state === 'loading') {
        fixture.releaseOverview();
        await expect(page.locator('#overview-grid .overview-card')).toBeVisible();
      }
      expect(fixture.errors).toEqual([]);
    });
  }
}
