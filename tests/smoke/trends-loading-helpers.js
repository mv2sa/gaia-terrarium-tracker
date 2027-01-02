const fs = require('fs');
const path = require('path');
const { chromium, expect } = require('@playwright/test');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

function getSmokeTempDir() {
  return process.env.SMOKE_TEMP_DIR || path.join(__dirname, '..', '.tmp', 'smoke');
}
function getNotesDir() {
  return process.env.SMOKE_NOTES_DIR || path.join(getSmokeTempDir(), 'notes');
}
function getTimelapseDir() {
  return process.env.SMOKE_TIMELAPSE_DIR || path.join(getSmokeTempDir(), 'timelapse');
}

const trendsTerrarium = {
  id: 'smoke-enclosure',
  name: 'Smoke Enclosure',
  theme: 'tropical',
  has_camera: true,
  has_sensors: true,
  resident: 'Trends Resident',
  species: 'Smoke species'
};

const SENSOR_CHART_KEYS = ['sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta'];
const ALL_CHART_KEYS = SENSOR_CHART_KEYS;

function trendsResidentBaseline() {
  const legacy = {
    resident: { id: 'trends-resident', name: trendsTerrarium.resident, species: trendsTerrarium.species, gender: 'unknown_unsexed', gender_confirmed: false, active: true },
    residents: [{ id: 'trends-resident', name: trendsTerrarium.resident, species: trendsTerrarium.species, gender: 'unknown_unsexed', gender_confirmed: false, active: true }],
    primary_resident_id: 'trends-resident',
    care_profiles: [],
    care_sheet: '',
    general_instructions: '',
    enclosure: { dimensions: '36x18x36', door: 'front', camera: 'fixed', camera_location: 'top' },
    soil: { leaf_litter: '', deep_soil: '', drainage: '' },
    environment_targets: { temp_day_c: 26, temp_night_c: 20, humidity_day_pct: 75, humidity_night_pct: 85 },
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [], ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] },
    plants: { background: [], cork_mounted: [], ground: [] }
  };
  return migrateLegacyOccupancy({ baseline: legacy, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
}

const { isAuthProtectedPath } = require('../../lib/auth-data-protection');
const { isReservedOperationalRootName } = require('../../lib/backup-path-policy');

function resetNotesTerrariumEntries(notesDir) {
  for (const entry of fs.readdirSync(notesDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    if (isAuthProtectedPath(`notes/${entry.name}`) || isReservedOperationalRootName(entry.name)) continue;
    if (entry.name === 'terrariums.json' || entry.isDirectory()) {
      fs.rmSync(path.join(notesDir, entry.name), { recursive: true, force: true });
    }
  }
}

function seedTrendsWorkspace() {
  const notesDir = getNotesDir();
  const timelapseDir = getTimelapseDir();
  // Reset only fixture data, never wipe the live server's data root or upload directories.
  fs.mkdirSync(notesDir, { recursive: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
  resetNotesTerrariumEntries(notesDir);

  const terrariumDir = path.join(notesDir, trendsTerrarium.id);
  fs.mkdirSync(path.join(terrariumDir, 'observations'), { recursive: true });
  fs.mkdirSync(path.join(terrariumDir, 'photos'), { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
    default_terrarium: trendsTerrarium.id,
    terrariums: [trendsTerrarium]
  }, null, 2));
  fs.writeFileSync(
    path.join(terrariumDir, 'enclosure_baseline.json'),
    JSON.stringify(trendsResidentBaseline(), null, 2)
  );
  fs.writeFileSync(
    path.join(terrariumDir, 'config.json'),
    JSON.stringify({ temperatureUnit: 'c' }, null, 2)
  );
}

function seedDownloadWorkspace() {
  seedTrendsWorkspace();
  const root = getNotesDir();
  const terrariums = [trendsTerrarium, { ...trendsTerrarium, id: 'second', name: 'Second' }]
    .map(t => ({ ...t, has_sensors: false }));
  fs.writeFileSync(path.join(root, 'terrariums.json'), JSON.stringify({ default_terrarium: trendsTerrarium.id, terrariums }));
  for (const t of terrariums) {
    const dir = path.join(root, t.id, 'sensors');
    fs.mkdirSync(dir, { recursive: true });
    const rows = Array.from({ length: 24 }, (_, hour) => ({
      timestamp: `2026-06-19T${String(hour).padStart(2, '0')}:15:00Z`,
      probes: { [t.id === 'second' ? 'Fern' : 'Canopy']: { temp_c: 22 + hour / 4, humidity_pct: 81 - hour },
        Floor: { temp_c: 19 + hour / 5, humidity_pct: 89 - hour } }
    }));
    fs.writeFileSync(path.join(dir, '2026-06-19-sensors.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
}

async function stubExternalAssets(context) {
  await context.route('**/api/sensors/map', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ probes: [{ channel: 0, id: 'warm', name: 'Warm Side' }, { channel: 1, id: 'cool', name: 'Cool Side' }] })
  }));
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({
    contentType: 'text/css',
    body: ''
  }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({
    contentType: 'font/woff2',
    body: ''
  }));
}

function createDeterministicWindow(range = '1d', date = '2026-06-19') {
  return {
    id: `trend:rolling:${date}:${range}`,
    mode: 'rolling_24h',
    range,
    range_days: range === '7d' ? 7 : (range === '30d' ? 30 : 1),
    is_rolling: true,
    start_at: `${date}T00:00:00.000Z`,
    end_at: `${date}T23:59:59.000Z`,
    start_ms: Date.parse(`${date}T00:00:00.000Z`),
    end_ms: Date.parse(`${date}T23:59:59.000Z`),
    anchor_at: `${date}T23:59:59.000Z`,
    timezone: 'Etc/UTC',
    selected_date: date
  };
}

function createSensorPayload(window, { empty = false, ambientAvailable = true, bucketCount = 5 } = {}) {
  if (empty) {
    return {
      contract_version: 'sensor-telemetry-v2',
      window,
      range: window.range,
      aggregation: 'hourly averages',
      probe_series: [{ series_id: 'warm', name: 'Warm Side' }],
      metadata: { ambient_available: ambientAvailable, usable_rows: 0, source_policy: 'server_sensor_authority' },
      buckets: []
    };
  }
  const buckets = Array.from({ length: bucketCount }, (_, i) => {
    const hour = String(i * 4).padStart(2, '0');
    return {
      key: `${window.selected_date}T${hour}:00:00.000Z`,
      local_date: window.selected_date,
      local_time: `${hour}:00`,
      temp_c: 25 + (i * 0.5),
      humidity_pct: 70 - i,
      temp_gradient_c: 3.2,
      humidity_spread_pct: 7.5,
      ambient_temp_delta_c: ambientAvailable ? 2.1 : null,
      ambient_humidity_delta_pct: ambientAvailable ? -3.5 : null,
      probes: {
        warm: { temp_c: 26 + (i * 0.5), humidity_pct: 68 - i }
      }
    };
  });
  return {
    contract_version: 'sensor-telemetry-v2',
    window,
    range: window.range,
    aggregation: 'hourly averages',
    probe_series: [{ series_id: 'warm', name: 'Warm Side' }],
    metadata: {
      ambient_available: ambientAvailable,
      usable_rows: buckets.length,
      source_policy: 'server_sensor_authority'
    },
    buckets
  };
}

function createEnvironmentEventsPayload(window, { unavailable = false } = {}) {
  if (unavailable) {
    return {
      contract_version: 'trend-window-v1',
      window,
      unavailable: true,
      events: [],
      error: 'Environmental events unavailable'
    };
  }
  return {
    contract_version: 'trend-window-v1',
    window,
    events: [
      {
        type: 'lights',
        systemLabel: 'Day Lights',
        kind: 'span',
        starts_ms: window.start_ms + (7 * 3600000),
        ends_ms: window.start_ms + (19 * 3600000),
        starts_at: `${window.selected_date}T07:00:00.000Z`,
        ends_at: `${window.selected_date}T19:00:00.000Z`,
        color: 'rgba(255,255,255,0.3)',
        shortLabel: 'Lights'
      }
    ]
  };
}

async function installChartPaintInstrumentation(page, { delay = false } = {}) {
  await page.addInitScript((initialDelay) => {
    window.__delayAfterRender = initialDelay;
    window.__afterRenderCalls = [];
    window.__deferredAfterRenders = [];
    window.__chartConstructedCount = 0;

    let realChart = undefined;
    function instrument(ChartClass) {
      if (!ChartClass || !ChartClass.prototype || ChartClass.__instrumented) return;
      ChartClass.__instrumented = true;

      const origInit = ChartClass.prototype._initialize;
      ChartClass.prototype._initialize = function(...args) {
        window.__chartConstructedCount = (window.__chartConstructedCount || 0) + 1;
        return origInit.apply(this, args);
      };

      const origNotify = ChartClass.prototype.notifyPlugins;
      ChartClass.prototype.notifyPlugins = function(hook, ...args) {
        if (hook === 'afterRender') {
          const callInfo = {
            id: this.id,
            canvasId: this.canvas?.id || null,
            width: this.width,
            height: this.height,
            chartArea: this.chartArea ? { ...this.chartArea } : null
          };
          window.__afterRenderCalls.push(callInfo);

          if (window.__delayAfterRender) {
            window.__deferredAfterRenders.push({
              chart: this,
              hook,
              args,
              call: () => origNotify.call(this, hook, ...args)
            });
            return false;
          }
        }
        return origNotify.call(this, hook, ...args);
      };
    }

    Object.defineProperty(window, 'Chart', {
      configurable: true,
      enumerable: true,
      get() {
        return realChart;
      },
      set(val) {
        realChart = val;
        instrument(val);
      }
    });

    window.releaseAfterRender = () => {
      window.__delayAfterRender = false;
      const deferred = [...window.__deferredAfterRenders];
      window.__deferredAfterRenders.length = 0;
      for (const item of deferred) {
        item.call();
      }
    };
  }, delay);
}

async function assertAllCardsCovered(page, { state = 'loading', keys = ALL_CHART_KEYS } = {}) {
  for (const key of keys) {
    const card = page.locator(`.trend-chart-card[data-chart-key="${key}"]`);
    await expect(card, `Card ${key} must exist`).toBeVisible();
    await expect(card, `Card ${key} outcome must be ${state}`).toHaveAttribute('data-chart-outcome', state);

    const layer = card.locator('[data-chart-state-layer]');
    await expect(layer, `State layer for ${key} must be visible`).toBeVisible();
    await expect(layer, `State layer for ${key} must have state ${state}`).toHaveAttribute('data-chart-state', state);

    const canvas = card.locator('canvas');
    await expect(canvas, `Canvas for ${key} must be aria-hidden`).toHaveAttribute('aria-hidden', 'true');

    // Verify opacity and plot geometry coverage
    const coverage = await layer.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const parentRect = el.parentElement?.getBoundingClientRect();
      return {
        opacity: style.opacity,
        visibility: style.visibility,
        pointerEvents: style.pointerEvents,
        width: rect.width,
        height: rect.height,
        parentWidth: parentRect?.width || 0,
        parentHeight: parentRect?.height || 0,
        coversParent: Math.abs(rect.width - (parentRect?.width || 0)) <= 1 && Math.abs(rect.height - (parentRect?.height || 0)) <= 1
      };
    });
    expect(coverage.opacity, `State layer ${key} must be opaque`).toBe('1');
    expect(coverage.visibility, `State layer ${key} must be visible`).toBe('visible');
    expect(coverage.width, `State layer ${key} must have non-zero width`).toBeGreaterThan(0);
    expect(coverage.height, `State layer ${key} must have non-zero height`).toBeGreaterThan(0);
    expect(coverage.coversParent, `State layer ${key} must fully cover its wrapper`).toBe(true);
  }
}

async function assertWorkspaceLiveRegion(page) {
  const liveRegions = page.locator('#tab-trends [role="status"], #tab-trends [role="alert"], #tab-trends[aria-live], #tab-trends [aria-live]:not([aria-live="off"])');
  await expect(liveRegions).toHaveCount(1);
  const statusEl = liveRegions.first();
  await expect(statusEl).toHaveId('trends-workspace-status');
  await expect(statusEl).toHaveAttribute('role', 'status');
  await expect(statusEl).toHaveAttribute('aria-live', 'polite');
  await expect(statusEl).toHaveAttribute('aria-atomic', 'true');

  const plotStateRegions = page.locator('#tab-trends .chart-plot-state[role="status"], #tab-trends .chart-plot-state[role="alert"], #tab-trends .chart-plot-state[aria-live]');
  await expect(plotStateRegions).toHaveCount(0);
}

async function assertSensorMetadata(page, text) {
  const meta = page.locator('#sensor-trends-meta');
  if (text) {
    await expect(meta).toBeVisible();
    await expect(meta).toHaveText(text);
    return;
  }
  await expect(meta).toBeEmpty();
  await expect(meta).toBeHidden();
  const geometry = await meta.evaluate(element => ({
    boxes: element.getClientRects().length,
    width: element.getBoundingClientRect().width,
    height: element.getBoundingClientRect().height,
    headerItems: [...element.parentElement.children].filter(child => getComputedStyle(child).display !== 'none').length
  }));
  expect(geometry, 'An empty metadata slot must not paint a pill or reserve a flex item/gap').toEqual({ boxes: 0, width: 0, height: 0, headerItems: 1 });
}

async function collectLayoutMetrics(page, label) {
  return page.evaluate((metricLabel) => {
    const round = v => Math.round(v * 100) / 100;
    const cards = Array.from(document.querySelectorAll('.trend-chart-card')).map(card => {
      const rect = card.getBoundingClientRect();
      const wrapper = card.querySelector('.chart-wrapper');
      const wRect = wrapper ? wrapper.getBoundingClientRect() : null;
      return {
        key: card.dataset.chartKey,
        cardWidth: round(rect.width),
        cardHeight: round(rect.height),
        wrapperWidth: wRect ? round(wRect.width) : null,
        wrapperHeight: wRect ? round(wRect.height) : null,
        overflowX: getComputedStyle(card).overflowX
      };
    });
    return {
      label: metricLabel,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      documentClientWidth: document.documentElement.clientWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyClientWidth: document.body.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      hasHorizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      cards
    };
  }, label);
}

async function createSmokePage(test, testInfo, {
  viewport = { width: 1280, height: 900 },
  reducedMotion,
  instrumentation = false,
  delayPaint = false
} = {}) {
  const chromiumPath = chromium.executablePath();
  if (!fs.existsSync(chromiumPath)) {
    throw new Error(`Chromium is not installed at ${chromiumPath}; run npx playwright install chromium.`);
  }
  const browser = await chromium.launch();
  const baseURL = testInfo?.project?.use?.baseURL || process.env.SMOKE_BASE_URL;
  const context = await browser.newContext({
    baseURL,
    viewport,
    ...(reducedMotion ? { reducedMotion } : {})
  });
  await stubExternalAssets(context);
  const page = await context.newPage();
  if (instrumentation) {
    await installChartPaintInstrumentation(page, { delay: delayPaint });
  }
  const consoleErrors = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', err => consoleErrors.push(err.message));
  const cleanup = async () => {
    await context.close();
    if (browser) await browser.close();
  };
  return { browser, context, page, consoleErrors, cleanup };
}

async function routeStandardTrends(page, {
  window: win,
  gate,
  sensor = null,
  env = null
} = {}) {
  const targetWindow = win || createDeterministicWindow('1d');
  const sensorPayload = sensor || createSensorPayload(targetWindow);
  const envPayload = env || createEnvironmentEventsPayload(targetWindow);

  await page.route('**/api/sensor-trends?*', async route => {
    if (gate) await gate;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(sensorPayload) });
  });
  await page.route('**/api/environment-events?*', async route => {
    if (gate) await gate;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(envPayload) });
  });
}

module.exports = {
  ALL_CHART_KEYS,
  seedTrendsWorkspace,
  seedDownloadWorkspace,
  createDeterministicWindow,
  createSensorPayload,
  createEnvironmentEventsPayload,
  assertAllCardsCovered,
  assertWorkspaceLiveRegion,
  assertSensorMetadata,
  collectLayoutMetrics,
  createSmokePage,
  routeStandardTrends
};
