const { expect, test } = require('./smoke-server-fixture');
const {
  ALL_CHART_KEYS, seedTrendsWorkspace, createSensorPayload,
  assertWorkspaceLiveRegion, assertSensorMetadata, collectLayoutMetrics, createSmokePage
} = require('./trends-loading-helpers');

const ANCHOR = '2026-06-19T14:37:42.123Z';
const TODAY = '2026-06-19';
const HOUR = 3600000;
const SERIES_FIELDS = {
  sensorTemp: { 'temp:mean': 'temp_c', 'temp:warm': 'probes.warm.temp_c', 'temp:cool': 'probes.cool.temp_c' },
  sensorHumidity: { 'humidity:mean': 'humidity_pct', 'humidity:warm': 'probes.warm.humidity_pct', 'humidity:cool': 'probes.cool.humidity_pct' },
  sensorGradient: { 'temp:gradient': 'temp_gradient_c', 'humidity:spread': 'humidity_spread_pct' },
  sensorDelta: { 'ambient:temp_delta': 'ambient_temp_delta_c', 'ambient:humidity_delta': 'ambient_humidity_delta_pct' }
};

test.beforeEach(seedTrendsWorkspace);

// Frontend-only authority fixture: the parent lane verifies the real resolver/source bounds.
// Deliberately keep this independent of the production resolver, and use real Chart.js rendering.
function rollingWindow(anchor, id) {
  const end = Date.parse(anchor);
  return {
    id, mode: 'rolling_24h', range: '1d', range_days: 1, is_rolling: true,
    start_at: new Date(end - 24 * HOUR).toISOString(), end_at: anchor,
    start_ms: end - 24 * HOUR, end_ms: end, anchor_at: anchor,
    timezone: 'Etc/UTC', selected_date: anchor.slice(0, 10),
    civil_start_date: new Date(end - 24 * HOUR).toISOString().slice(0, 10),
    civil_end_date: anchor.slice(0, 10)
  };
}

function hourlyBuckets(window, comparison = false) {
  return Array.from({ length: 24 }, (_, index) => {
    const starts = new Date(window.start_ms + index * HOUR).toISOString();
    const missing = index === (comparison ? 8 : 5);
    const value = n => missing ? null : n;
    const temp = (comparison ? 20 : 25) + index % 4;
    return {
      key: starts, starts_at: starts,
      ends_at: new Date(window.start_ms + (index + 1) * HOUR).toISOString(),
      label: `${starts.slice(0, 10)} ${starts.slice(11, 16)}`,
      local_date: starts.slice(0, 10), local_time: starts.slice(11, 16),
      local_hour: Number(starts.slice(11, 13)), local_minute: 37,
      utc_offset: '+00:00', repeated_hour: false,
      window_offset_ms: index * HOUR, window_offset_index: index,
      temp_c: value(temp), humidity_pct: value(70 + index % 5),
      temp_gradient_c: value(3 + index % 2), humidity_spread_pct: value(8 + index % 3),
      ambient_temp_delta_c: value(temp - 22), ambient_humidity_delta_pct: value(-5 + index % 3),
      probes: {
        warm: { temp_c: value(temp + 2), humidity_pct: value(66 + index % 5) },
        cool: { temp_c: value(temp - 2), humidity_pct: value(74 + index % 5) }
      }
    };
  });
}

function authorityFixture() {
  const window = rollingWindow(ANCHOR, 'frontend-rolling-current');
  const previous = {
    ...rollingWindow('2026-06-18T14:37:42.123Z', 'frontend-rolling-comparison'),
    key: 'previous_day', label: 'Previous day', offset: '-1d'
  };
  const sensor = {
    ...createSensorPayload(window),
    buckets: hourlyBuckets(window),
    probe_series: [{ series_id: 'warm', name: 'Warm Side' }, { series_id: 'cool', name: 'Cool Side' }],
    metadata: { usable_rows: 2760, ambient_available: true, source_policy: 'server_sensor_authority' }
  };
  // Reversed sparse comparison proves alignment uses offsets, never array index or clock labels.
  const comparison = {
    ...createSensorPayload(previous), window: previous,
    buckets: hourlyBuckets(previous, true).filter(bucket => bucket.window_offset_index !== 11).reverse()
  };
  const events = [
    { type: 'lights', system_label: 'Lights', label: 'Across midnight', lane: 0, is_duration: true,
      starts_at: '2026-06-18T23:37:42.123Z', ends_at: '2026-06-19T01:37:42.123Z' },
    { type: 'fan', system_label: 'Fan', label: 'Brief ventilation', lane: 4, is_duration: true,
      starts_at: '2026-06-19T02:37:42.123Z', ends_at: '2026-06-19T02:38:42.123Z' }
  ];
  return { sensor, comparison, events };
}

async function routeAuthority(page, fixture) {
  const requests = { sensor: [], environment: [] };
  const windowFor = request => request.searchParams.has('comparison')
    ? { ...fixture.sensor.window, comparison: fixture.comparison.window } : fixture.sensor.window;
  await page.route('**/api/sensor-trends?*', route => {
    const url = new URL(route.request().url());
    requests.sensor.push(Object.fromEntries(url.searchParams));
    return route.fulfill({ json: {
      ...fixture.sensor, window: windowFor(url),
      ...(url.searchParams.has('comparison') ? { comparison: fixture.comparison } : {})
    } });
  });
  await page.route('**/api/environment-events?*', async route => {
    const url = new URL(route.request().url());
    requests.environment.push(Object.fromEntries(url.searchParams));
    // Both requests have captured T. Let the real Chart.js Date-based animations finish;
    // advancing the display clock must not alter any returned bounds, buckets or timing.
    await page.clock.setSystemTime(new Date(ANCHOR));
    return route.fulfill({ json: { contract_version: 'trend-window-v1', window: windowFor(url), events: fixture.events } });
  });
  return requests;
}

async function chartEvidence(page) {
  return page.evaluate(() => [...document.querySelectorAll('.trend-chart-card')].map(card => {
    const chart = window.Chart.getChart(card.querySelector('canvas'));
    return {
      key: card.dataset.chartKey, labels: [...chart.data.labels],
      area: { ...chart.chartArea }, width: chart.width, height: chart.height,
      xBounds: [chart.scales.x.min, chart.scales.x.max],
      tooltipTitles: [9, 10].map(dataIndex => chart.options.plugins.tooltip.callbacks.title([{ dataIndex }])),
      datasets: chart.data.datasets.map((dataset, index) => ({
        key: dataset.seriesKey, data: [...dataset.data], comparison: !!dataset.comparison,
        spanGaps: chart.getDatasetMeta(index).dataset.options.spanGaps,
        skipped: chart.getDatasetMeta(index).data.map(point => !!point.skip),
        dash: dataset.borderDash || [], compactLabel: dataset.compactLabel || ''
      }))
    };
  }));
}

function assertChartData(charts, fixture) {
  expect(charts.map(chart => chart.key)).toEqual(ALL_CHART_KEYS);
  for (const chart of charts) {
    expect(chart.labels).toEqual([
      '14:37', '15:37', '16:37', '17:37', '18:37', '19:37', '20:37', '21:37', '22:37', '23:37',
      'Jun 19 00:37', '01:37', '02:37', '03:37', '04:37', '05:37', '06:37', '07:37',
      '08:37', '09:37', '10:37', '11:37', '12:37', '13:37'
    ]);
    expect(chart.xBounds).toEqual([0, 23]);
    expect(chart.tooltipTitles).toEqual([
      '2026-06-18 23:37 (+00:00) · Etc/UTC', '2026-06-19 00:37 (+00:00) · Etc/UTC'
    ]);
    expect(chart.area.right).toBeGreaterThan(chart.area.left);
    expect(chart.area.bottom).toBeGreaterThan(chart.area.top);
    const fields = SERIES_FIELDS[chart.key];
    expect(chart.datasets).toHaveLength(Object.keys(fields).length * 2);
    for (const dataset of chart.datasets) {
      const field = fields[dataset.key.replace(/^compare:/, '')];
      expect(field, dataset.key).toBeTruthy();
      const expected = fixture.sensor.buckets.map(bucket => {
        const source = dataset.comparison
          ? fixture.comparison.buckets.find(other => other.window_offset_ms === bucket.window_offset_ms) : bucket;
        return field.split('.').reduce((value, part) => value?.[part], source) ?? null;
      });
      expect(dataset.data, dataset.key).toEqual(expected);
      expect(dataset.spanGaps, dataset.key).toBe(false);
      expect(dataset.skipped).toEqual(expected.map(value => value === null));
      if (dataset.comparison) {
        expect(dataset.dash).toEqual([6, 4]);
        expect(dataset.compactLabel).toMatch(/^-1d /);
      }
    }
  }
}

async function timelineEvidence(page) {
  return page.evaluate(() => [...document.querySelectorAll('.chart-event-timeline')].map(timeline => {
    const chart = window.Chart.getChart(timeline.closest('.trend-chart-card').querySelector('canvas'));
    const canvas = chart.canvas.getBoundingClientRect();
    const track = timeline.querySelector('.chart-event-track').getBoundingClientRect();
    return {
      key: timeline.closest('.trend-chart-card').dataset.chartKey,
      plotLeft: canvas.left + chart.chartArea.left, plotWidth: chart.chartArea.width,
      track: { left: track.left, width: track.width },
      markers: [...timeline.querySelectorAll('.chart-event-track i')].map(marker => ({
        left: parseFloat(marker.style.getPropertyValue('--event-left')),
        width: parseFloat(marker.style.getPropertyValue('--event-width')),
        short: marker.classList.contains('short-context-event')
      }))
    };
  }));
}

test('frontend-only: explicit today renders authoritative trailing buckets in all four real charts', async ({}, info) => {
  const { page, consoleErrors, cleanup } = await createSmokePage(test, info, { instrumentation: true });
  const fixture = authorityFixture();
  const requests = await routeAuthority(page, fixture);
  await page.clock.setFixedTime(new Date(ANCHOR));
  await page.addInitScript(() => localStorage.setItem('gaia-clock-format', '24'));
  const settled = () => expect(page.locator('#sensor-trends-card')).toHaveAttribute('aria-busy', 'false', { timeout: 15000 });
  try {
    await page.goto(`/?tab=tab-trends&date=${TODAY}&terrarium=smoke-enclosure`, { waitUntil: 'domcontentloaded' });
    await settled();
    await expect(page.locator('[data-trend-range="1d"]')).toHaveText('24h');
    await expect(page.locator('[data-trend-range="1d"]')).toHaveAttribute('aria-pressed', 'true');
    await assertSensorMetadata(page, 'Trailing 24 hours · hourly averages · 2760 usable rows · server authority');
    await assertWorkspaceLiveRegion(page);
    await expect(page.locator('.chart-event-timeline')).toHaveCount(0);
    await expect(page.locator('#trend-overlay-targets')).toBeChecked();
    await expect(page.locator('#trend-overlay-schedules')).not.toBeChecked();
    await page.clock.setFixedTime(new Date(ANCHOR));
    await page.locator('#trend-comparison-select').selectOption('previous_day');
    await expect.poll(() => requests.environment.some(request => request.comparison === 'previous_day')).toBe(true);
    await settled();
    await page.clock.setFixedTime(new Date(ANCHOR));
    await page.locator('#trend-overlay-schedules').check();
    await expect(page.locator('.chart-event-timeline')).toHaveCount(2);
    await settled();

    const charts = await chartEvidence(page);
    assertChartData(charts, fixture);
    for (const key of ALL_CHART_KEYS) {
      const card = page.locator(`[data-chart-key="${key}"]`);
      await expect(card).toHaveAttribute('data-chart-outcome', 'populated');
      await expect(card.locator('canvas')).toHaveAttribute('aria-hidden', 'false');
      await expect(card.locator('canvas')).toHaveAttribute('aria-label', new RegExp(`${fixture.sensor.window.start_at} to ${ANCHOR}`));
      await expect(card.locator('[data-chart-state-layer]')).toBeHidden();
      expect(await page.evaluate(chartKey => window.__afterRenderCalls.some(call => call.canvasId === document.querySelector(`[data-chart-key="${chartKey}"] canvas`).id), key)).toBe(true);
    }

    const geometry = [];
    for (const viewport of [{ width: 320, height: 700 }, { width: 390, height: 844 }, { width: 700, height: 900 }, { width: 1280, height: 900 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(async () => (await chartEvidence(page)).every(chart => chart.width <= viewport.width)).toBe(true);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const layout = await collectLayoutMetrics(page, `${viewport.width}px`);
      expect(layout.hasHorizontalOverflow).toBe(false);
      expect(layout.cards.every(card => card.wrapperHeight >= 200 && card.wrapperWidth > 0)).toBe(true);
      const resizedCharts = await chartEvidence(page);
      for (const [index, chart] of resizedCharts.entries()) {
        expect(Math.abs(chart.width - layout.cards[index].wrapperWidth)).toBeLessThanOrEqual(1);
        expect(Math.abs(chart.height - layout.cards[index].wrapperHeight)).toBeLessThanOrEqual(1);
        expect(chart.area.right).toBeLessThanOrEqual(chart.width);
        expect(chart.area.bottom).toBeLessThanOrEqual(chart.height);
      }
      const timelines = await timelineEvidence(page);
      expect(timelines.map(timeline => timeline.key)).toEqual(['sensorTemp', 'sensorHumidity']);
      for (const timeline of timelines) {
        expect(Math.abs(timeline.track.left - timeline.plotLeft)).toBeLessThanOrEqual(1);
        expect(Math.abs(timeline.track.width - timeline.plotWidth)).toBeLessThanOrEqual(1);
        expect(timeline.markers).toHaveLength(2);
        expect(timeline.markers[0].left).toBeCloseTo(37.5, 5);
        expect(timeline.markers[0].width).toBeCloseTo(100 * 2 / 24, 5);
        expect(timeline.markers[1]).toEqual({ left: 50, width: 1.6, short: true });
        expect(timeline.markers.every(marker => marker.left >= 0 && marker.left + marker.width <= 100)).toBe(true);
      }
      geometry.push({ layout, timelines });
    }
    expect(requests.sensor.length).toBeGreaterThanOrEqual(2);
    expect(requests.environment).toHaveLength(requests.sensor.length);
    for (const request of [...requests.sensor, ...requests.environment]) {
      expect(request).toMatchObject({ format: 'v2', terrarium: 'smoke-enclosure', range: '1d', date: TODAY, as_of: ANCHOR });
    }
    expect(requests.sensor.some(request => request.comparison === 'previous_day')).toBe(true);
    expect(consoleErrors).toEqual([]);
    await info.attach('frontend-only-rolling-chart-evidence', { body: JSON.stringify({ anchor: ANCHOR, requests, charts, geometry }), contentType: 'application/json' });
  } finally { await cleanup(); }
});
