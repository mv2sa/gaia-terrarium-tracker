const fs = require('fs');
const path = require('path');
const { expect, test } = require('./smoke-server-fixture');
const { overviewSensorSummaryKey } = require('../../lib/overview-sensor-selection');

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
const meanSelection = { mode: 'mean', selectedProbe: null, meanProbes: [
  { terrarium: enclosure.id, label: 'upper' }, { terrarium: enclosure.id, label: 'lower' }
] };
const meanSelectionKey = overviewSensorSummaryKey(meanSelection);
const summaryDayMs = 86400000;

function meanSummary() {
  const [upper, lower] = meanSelection.meanProbes;
  const contributor = (pair, value, supportedMs, reason) => ({ ...pair, value, supported_ms: supportedMs,
    coverage_pct: supportedMs / summaryDayMs * 100, reason });
  const tempContributors = [contributor(upper, 22, summaryDayMs / 2, 'partial_coverage'),
    contributor(lower, 28, summaryDayMs / 2, 'partial_coverage')];
  const humidityContributors = [contributor(upper, 65, summaryDayMs / 2, 'partial_coverage'),
    contributor(lower, null, 0, 'no_supported_data')];
  const metric = (name, value, count, supportedMs, min, max, minProbe, maxProbe, contributors, excluded) => ({
    value, unit: name === 'temperature' ? 'C' : '%RH', status: 'partial', count, expected: 2,
    coverage_pct: supportedMs / (2 * summaryDayMs) * 100, supported_ms: supportedMs,
    expected_ms: 2 * summaryDayMs, min, max, min_probe: minProbe, max_probe: maxProbe, contributors, excluded
  });
  return {
    contract_version: 'overview-sensor-summary-v1', terrarium_id: enclosure.id, selection_key: meanSelectionKey,
    status: 'partial', reason: 'insufficient_support', method: 'equal_probe_supported_time_means',
    source: 'server_sensor_authority',
    window: { start_at: '2026-07-09T12:00:00.000Z', end_at: '2026-07-10T12:00:00.000Z', duration_ms: summaryDayMs },
    metrics: {
      temperature: metric('temperature', 25, 2, summaryDayMs, 22, 28, upper, lower, tempContributors, []),
      humidity: metric('humidity', 65, 1, summaryDayMs / 2, 65, 65, upper, upper, humidityContributors,
        [{ ...lower, reason: 'no_supported_data' }])
    }
  };
}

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
      summary_key: meanSelectionKey,
      selected_probe: null,
      mean_probes: meanSelection.meanProbes,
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
  let releaseSummary;
  const overviewGate = state === 'loading' ? new Promise(resolve => { releaseOverview = resolve; }) : null;
  const summaryGate = state === 'mean-cohort' ? new Promise(resolve => { releaseSummary = resolve; }) : null;
  const summaryRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  await installGuards(page);
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure.id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', needs_setup: false, default_terrarium: enclosure.id, terrariums: [enclosure] });
    if (url.pathname === '/api/config') {
      const overviewSensor = state === 'mean-cohort'
        ? meanSelection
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
    if (url.pathname === '/api/overview/sensor-summary') {
      const request = { terrarium: url.searchParams.get('terrarium'), selection: url.searchParams.get('selection') };
      summaryRequests.push(request);
      if (state !== 'mean-cohort' || request.terrarium !== enclosure.id || request.selection !== meanSelectionKey) {
        return json({ error: { code: 'OVERVIEW_SUMMARY_QUERY_INVALID' } }, 400);
      }
      await summaryGate;
      return json(meanSummary());
    }
    return json({});
  });
  return { errors, releaseOverview, releaseSummary: () => releaseSummary?.(), summaryRequests };
}

async function assertState(page, state, fixture) {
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
    const region = card.locator('[data-overview-summary]');
    const history = region.locator('[data-overview-detail="history"]');
    const historySummary = history.locator(':scope > summary');
    await expect(region).toHaveAttribute('data-summary-key', meanSelectionKey);
    await expect.poll(() => fixture.summaryRequests.length).toBe(1);
    expect(fixture.summaryRequests).toEqual([{ terrarium: enclosure.id, selection: meanSelectionKey }]);
    await expect(region).toHaveAttribute('data-summary-state', 'loading');
    await expect(region).toContainText('Loading selected-probe history');
    await expect(region.locator('.overview-mean-metric dd')).toHaveText(['Loading…', 'Loading…']);
    await expect(region).not.toContainText('Unavailable');
    await expect(history).not.toHaveAttribute('open');
    const disclosures = history.locator('.overview-summary-details > details');
    await expect(disclosures).toHaveCount(5);
    await expect(disclosures.locator('summary')).toHaveText(['Sources & timing', 'Temperature details', 'Humidity details', 'Methodology', 'Probe coverage & exclusions']);
    for (const disclosure of await disclosures.all()) await expect(disclosure).not.toHaveAttribute('open');
    fixture.releaseSummary();
    await expect(region).toHaveAttribute('data-summary-state', 'partial');
    await expect(region).toContainText('Recorded server sensor history');
    await expect(region).toContainText('Calculation window (24 elapsed hours)');
    const temperature = region.locator('[data-summary-metric="temperature"]');
    await expect(temperature.locator('dd')).toHaveText('25°C');
    await expect(temperature).toContainText('Partial history');
    const temperatureDetails = region.locator('[data-overview-detail="temperature"]');
    await expect(temperatureDetails).toContainText('2 of 2 selected probes contributing');
    await expect(temperatureDetails).toContainText('50% selected probe-time coverage');
    await expect(temperatureDetails).toContainText('lowest 22°C (upper); highest 28°C (lower)');
    const humidity = region.locator('[data-summary-metric="humidity"]');
    await expect(humidity.locator('dd')).toHaveText('65% RH');
    const humidityDetails = region.locator('[data-overview-detail="humidity"]');
    await expect(humidityDetails).toContainText('1 of 2 selected probes contributing');
    await expect(humidityDetails).toContainText('25% selected probe-time coverage');
    await expect(humidityDetails).toContainText('lowest 65% RH (upper); highest 65% RH (upper)');
    await expect(region).not.toContainText('24°C');
    await expect(region).not.toContainText('67% RH');

    await expect(region.locator('[data-overview-detail="methodology"]')).toContainText('equal weight');
    await expect(region.locator('[data-overview-detail="methodology"] ul')).toHaveCount(0);
    const coverage = history.locator('details.overview-mean-details[data-overview-detail="coverage"]');
    const coverageControl = coverage.locator('summary');
    await expect(coverage).not.toHaveAttribute('open');
    return async () => {
      await historySummary.focus();
      await page.keyboard.press('Enter');
      await expect(history).toHaveAttribute('open', '');
      await coverageControl.focus();
      await page.keyboard.press('Enter');
      await expect(coverage).toHaveAttribute('open', '');
      await expect(coverage).toContainText('Probe coverage & exclusions');
      await expect(coverage.locator('ul').nth(0)).toContainText('upper · 22°C · 50% coverage · 12 of 24 h supported · Incomplete coverage');
      await expect(coverage.locator('ul').nth(0)).toContainText('lower · 28°C · 50% coverage · 12 of 24 h supported · Incomplete coverage');
      await expect(coverage.locator('ul').nth(1)).toContainText('upper · 65% RH · 50% coverage · 12 of 24 h supported · Incomplete coverage');
      await expect(coverage.locator('ul').nth(1)).toContainText('lower · Unavailable · 0% coverage · 0 of 24 h supported · No supported history');

      const allProbes = card.locator('.overview-probe-disclosure');
      await allProbes.locator('summary').click();
      await expect(allProbes).toContainText('Upper ledge');
      await expect(allProbes).toContainText('28°C');
      await expect(allProbes).toContainText('67%');
      await expect(allProbes).toContainText('Lower ledge');
      await expect(allProbes).toContainText('20°C');
      await expect(allProbes).toContainText('Not recorded');
    };
  }
}

async function assertOverviewFailure(page) {
  await expect(page.locator('#overview-grid .overview-card')).toHaveCount(0);
  await expect(page.locator('#overview-status')).toBeVisible();
  await expect(page.locator('#overview-status')).toContainText('could not be checked');
  await expect(page.locator('[data-overview-refresh]')).toBeVisible();
}

async function assertLoadingState(page) {
  await expect(page.locator('#overview-grid .chart-state-spinner')).toBeVisible();
  await expect(page.locator('#overview-grid .overview-card')).toHaveCount(0);
}

async function finishLoadingState(page, fixture) {
  fixture.releaseOverview();
  await expect(page.locator('#overview-grid .overview-card')).toBeVisible();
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
      await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
      await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();

      let afterCapture;
      if (state === 'loading') {
        await assertLoadingState(page);
      } else if (state === 'overview-failure') {
        await assertOverviewFailure(page);
      } else {
        afterCapture = await assertState(page, state, fixture);
      }

      await assertNoOverflow(page);
      await capture(page, testInfo, state, viewportName);
      if (afterCapture) {
        await afterCapture();
        await assertNoOverflow(page);
      }

      if (state === 'loading') {
        await finishLoadingState(page, fixture);
      }
      expect(fixture.errors).toEqual([]);
    });
  }
}
