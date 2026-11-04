const { expect, test } = require('./smoke-server-fixture');

const PORTRAIT = { width: 390, height: 844 };
const LANDSCAPE = { width: 844, height: 390 };
const EFFECTIVE_320 = { width: 320, height: 692 };
const ROTATION_SEQUENCE = [PORTRAIT, LANDSCAPE, PORTRAIT];

// Fixed 24h window so event instant/timezone math and timeline percentages are deterministic
// across runs (the harness runs with TZ=Etc/UTC per the smoke server command).
const WINDOW_START_MS = Date.parse('2026-06-19T00:00:00.000Z');
const WINDOW_END_MS = Date.parse('2026-06-20T00:00:00.000Z');

const trendFixture = `
  <div class="glass-bg"></div>
  <main class="app-layout" id="trends-responsive-fixture">
    <div class="main-content">
      <section class="tab-pane" id="tab-trends">
        <div class="trends-container">
          <div class="trends-grid" data-grid="observations">
            <article class="glass-card trend-chart-card" data-chart-key="moisture">
              <h3>Enclosure Wetness &amp; Moisture Drift</h3>
              <p class="chart-card-meta">Fixed-camera percentages and wetness indices.</p>
              <div class="chart-wrapper"><canvas></canvas></div>
            </article>
            <article class="glass-card trend-chart-card" data-chart-key="activity">
              <h3>Resident Activity</h3>
              <p class="chart-card-meta">Sightings, events, and keeper uploads.</p>
              <div class="chart-wrapper"><canvas></canvas></div>
            </article>
          </div>
          <section class="glass-card sensor-trends-card">
            <div class="sensor-trends-grid" data-grid="sensors">
              <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorTemp">
                <h3>Temperature</h3>
                <p class="chart-card-meta">Probe and enclosure averages.</p>
                <div class="chart-wrapper"><canvas></canvas></div>
              </article>
              <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorHumidity">
                <h3>Humidity</h3>
                <p class="chart-card-meta">Probe and enclosure averages.</p>
                <div class="chart-wrapper"><canvas></canvas></div>
              </article>
              <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorGradient">
                <h3>Gradient &amp; Spread</h3>
                <p class="chart-card-meta">Co-temporal temperature gradient and humidity spread.</p>
                <div class="chart-wrapper"><canvas></canvas></div>
              </article>
              <article class="trend-chart-card sensor-chart-card" data-chart-key="sensorDelta">
                <h3>Room Reference Delta</h3>
                <p class="chart-card-meta">Enclosure average compared with the room reference.</p>
                <div class="chart-wrapper"><canvas></canvas></div>
              </article>
            </div>
          </section>
        </div>
      </section>
    </div>
  </main>`;

async function waitForLayout(page) {
  await page.evaluate(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
  }));
}

async function setResponsiveViewport(page, viewport) {
  await page.setViewportSize(viewport);
  await waitForLayout(page);
}

// Loads the real vendored Chart.js runtime and the production lifecycle + timeline modules, then
// builds a durable harness: real Chart.js charts (with the timelineLayoutPlugin), production-
// rendered event timelines, and the production lifecycle synchronizer bound to window resize.
async function mountTrendFixture(page, { active }) {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({
    contentType: 'text/css',
    body: ''
  }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({
    contentType: 'font/woff2',
    body: ''
  }));
  await page.goto('/style-guide', { waitUntil: 'domcontentloaded' });

  const sourceResponse = await page.request.get('/css/09-trends.css');
  expect(sourceResponse.ok()).toBe(true);
  const sourceCss = await sourceResponse.text();
  expect(sourceCss).toContain('minmax(min(100%, 450px), 1fr)');
  expect(sourceCss).toContain('min(var(--plot-left, 120px), 100%)');
  expect(sourceCss).toContain('min(var(--plot-width, 100%), 100%)');
  expect(sourceCss).toContain('.chart-wrapper > canvas');
  expect(sourceCss).toContain('.sensor-chart-card>.chart-wrapper');
  expect(sourceCss).toContain('clamp(300px, 82vw, 340px)');

  // Inject the fixture, apply the source partial, and load the vendored Chart.js runtime.
  await page.evaluate(({ markup, isActive }) => {
    document.body.className = '';
    document.body.style.overflowX = 'visible';
    document.documentElement.style.overflowX = 'visible';
    document.body.innerHTML = markup;
    document.getElementById('tab-trends').classList.toggle('active', isActive);
    document.getElementById('tab-trends').hidden = !isActive;
  }, { markup: trendFixture, isActive: active });

  await page.evaluate(() => new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/css/09-trends.css?phase-r2-source';
    link.dataset.trendsResponsiveSource = '';
    link.onload = resolve;
    link.onerror = () => reject(new Error('Unable to load the Trends source partial'));
    document.head.appendChild(link);
  }));
  await page.evaluate(() => new Promise((resolve, reject) => {
    if (typeof window.Chart !== 'undefined') return resolve();
    const script = document.createElement('script');
    script.src = '/vendor/chart.umd.min.js';
    script.onload = resolve;
    script.onerror = () => reject(new Error('Unable to load the vendored Chart.js runtime'));
    document.head.appendChild(script);
  }));

  // Build the chart + timeline harness from the production modules.
  await page.evaluate(async ({ windowStartMs, windowEndMs, lifecycleUrl, timelineUrl }) => {
    const lifecycle = await import(lifecycleUrl);
    const timeline = await import(timelineUrl);
    const Chart = window.Chart;
    const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    const ctx = {
      state: {
        trendCharts: {},
        activeTrendRange: '1d',
        currentTrendWindow: {
          mode: 'rolling_24h',
          start_ms: windowStartMs,
          end_ms: windowEndMs,
          start_at: '2026-06-19T00:00:00.000Z',
          end_at: '2026-06-20T00:00:00.000Z',
          timezone: 'Etc/UTC'
        }
      },
      deps: { document, window, escapeHtml, escapeAttr: escapeHtml },
      actions: {}
    };

    const labels = ['00:00', '06:00', '12:00', '18:00', '24:00'];
    for (const key of ['moisture', 'activity', 'sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta']) {
      const canvas = document.querySelector(`[data-chart-key="${key}"] canvas`);
      ctx.state.trendCharts[key] = new Chart(canvas.getContext('2d'), {
        type: 'line',
        data: {
          labels,
          datasets: [{ label: key, data: [1, 2, 3, 2, 1], borderColor: '#4fc3f7', backgroundColor: 'rgba(79,195,247,0.12)', fill: true, tension: 0.2 }]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: { legend: { display: false } },
          scales: {
            x: { grid: { color: 'rgba(255,255,255,0.06)' }, ticks: { color: 'rgba(255,255,255,0.72)' } },
            y: { grid: { color: 'rgba(255,255,255,0.06)' }, ticks: { color: 'rgba(255,255,255,0.72)' }, min: 0 }
          }
        },
        plugins: [lifecycle.timelineLayoutPlugin]
      });
    }

    const events = [
      { type: 'lights', systemLabel: 'Lights', lane: 0, kind: 'span', starts_ms: windowStartMs + 7 * 3600000, ends_ms: windowStartMs + 19 * 3600000, starts_at: '2026-06-19T07:00:00.000Z', ends_at: '2026-06-19T19:00:00.000Z', color: 'rgba(255,255,255,0.35)', shortLabel: 'Lights' },
      { type: 'fog', systemLabel: 'Fog', lane: 1, kind: 'span', starts_ms: windowStartMs + 8 * 3600000, ends_ms: windowStartMs + 9 * 3600000, starts_at: '2026-06-19T08:00:00.000Z', ends_at: '2026-06-19T09:00:00.000Z', color: 'rgba(144,202,249,0.35)', shortLabel: 'Fog' }
    ];
    for (const key of ['moisture', 'activity', 'sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta']) {
      timeline.renderEventTimelineForChart(ctx, key, events);
    }

    lifecycle.setupTrendLifecycle(ctx);
    window.__trendCtx = ctx;
    window.__trendLifecycle = lifecycle;
  }, {
    windowStartMs: WINDOW_START_MS,
    windowEndMs: WINDOW_END_MS,
    lifecycleUrl: '/app/features/trends/chart-lifecycle.js',
    timelineUrl: '/app/features/trends/event-timeline.js'
  });

  await waitForLayout(page);

  await expect(page.locator('link[data-trends-responsive-source]')).toHaveAttribute(
    'href',
    '/css/09-trends.css?phase-r2-source'
  );
  // Production code now creates the timeline DOM; every chart card should have a timeline.
  expect(await page.locator('.chart-event-timeline').count()).toBe(6);
}

async function layoutMetrics(page, label) {
  return page.evaluate(metricLabel => {
    const round = value => Math.round(value * 100) / 100;
    const splitGridTracks = value => {
      const tracks = [];
      let depth = 0;
      let track = '';
      for (const character of value.trim()) {
        if (character === '(') depth += 1;
        if (character === ')') depth -= 1;
        if (character === ' ' && depth === 0) {
          if (track) tracks.push(track);
          track = '';
        } else {
          track += character;
        }
      }
      if (track) tracks.push(track);
      return tracks;
    };
    const dimensions = element => {
      const rect = element.getBoundingClientRect();
      const parentRect = element.parentElement?.getBoundingClientRect();
      return {
        tag: element.tagName.toLowerCase(),
        id: element.id || null,
        classes: element.className || null,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        renderedWidth: round(rect.width),
        left: round(rect.left),
        right: round(rect.right),
        parentWidth: parentRect ? round(parentRect.width) : null,
        overflowX: getComputedStyle(element).overflowX,
        gridTemplateColumns: getComputedStyle(element).gridTemplateColumns
      };
    };
    const collect = selector => Array.from(document.querySelectorAll(selector), dimensions);
    const gridMetrics = selector => {
      const grid = document.querySelector(selector);
      const columns = splitGridTracks(getComputedStyle(grid).gridTemplateColumns);
      return {
        ...dimensions(grid),
        columnCount: columns.length,
        columns
      };
    };
    const plotGeometry = Array.from(document.querySelectorAll('.trend-chart-card')).map(card => {
      const key = card.dataset.chartKey;
      const chart = window.__trendCtx?.state?.trendCharts?.[key];
      const timeline = card.querySelector('.chart-event-timeline');
      const canvas = card.querySelector('canvas');
      const wrapper = card.querySelector('.chart-wrapper');
      const area = chart?.chartArea;
      return {
        key,
        chartArea: area && Number.isFinite(area.left) && Number.isFinite(area.right)
          ? { left: round(area.left), right: round(area.right), width: round(area.right - area.left) }
          : null,
        plotLeft: timeline ? parseFloat(timeline.style.getPropertyValue('--plot-left')) : null,
        plotWidth: timeline ? parseFloat(timeline.style.getPropertyValue('--plot-width')) : null,
        canvasWidth: canvas ? round(canvas.getBoundingClientRect().width) : null,
        canvasHeight: canvas ? round(canvas.getBoundingClientRect().height) : null,
        wrapperWidth: wrapper ? round(wrapper.getBoundingClientRect().width) : null,
        wrapperHeight: wrapper ? round(wrapper.getBoundingClientRect().height) : null
      };
    });

    return {
      label: metricLabel,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      visualViewport: window.visualViewport ? {
        width: round(window.visualViewport.width),
        height: round(window.visualViewport.height),
        scale: round(window.visualViewport.scale)
      } : null,
      page: {
        documentClientWidth: document.documentElement.clientWidth,
        documentScrollWidth: document.documentElement.scrollWidth,
        bodyClientWidth: document.body.clientWidth,
        bodyScrollWidth: document.body.scrollWidth,
        bodyOverflowX: getComputedStyle(document.body).overflowX
      },
      grids: {
        observations: gridMetrics('[data-grid="observations"]'),
        sensors: gridMetrics('[data-grid="sensors"]')
      },
      containers: collect('#tab-trends, .trends-container, .trends-grid, .sensor-trends-card, .sensor-trends-grid'),
      cards: collect('.trend-chart-card, .sensor-trends-card'),
      wrappers: collect('.chart-wrapper'),
      canvases: collect('.chart-wrapper > canvas'),
      eventRows: collect('.chart-event-timeline, .chart-event-row'),
      plotGeometry
    };
  }, label);
}

function expectContained(metrics, { oneColumn }) {
  expect(metrics.viewport.width, `${metrics.label}: effective viewport width`).toBe(
    metrics.page.documentClientWidth
  );
  expect(metrics.page.bodyOverflowX, `${metrics.label}: harness exposes page overflow`).toBe('visible');
  expect(
    metrics.page.documentScrollWidth,
    `${metrics.label}: document overflow (${JSON.stringify(metrics.page)})`
  ).toBeLessThanOrEqual(metrics.page.documentClientWidth);
  expect(
    metrics.page.bodyScrollWidth,
    `${metrics.label}: body overflow (${JSON.stringify(metrics.page)})`
  ).toBeLessThanOrEqual(metrics.page.bodyClientWidth);

  for (const [group, elements] of Object.entries({
    containers: metrics.containers,
    cards: metrics.cards,
    wrappers: metrics.wrappers,
    canvases: metrics.canvases,
    eventRows: metrics.eventRows
  })) {
    for (const [index, element] of elements.entries()) {
      const context = `${metrics.label}: ${group}[${index}] ${element.id || element.classes || element.tag}`;
      expect(element.scrollWidth, `${context} intrinsic overflow`).toBeLessThanOrEqual(element.clientWidth + 1);
      expect(element.right, `${context} right viewport edge`).toBeLessThanOrEqual(metrics.viewport.width + 0.5);
      expect(element.left, `${context} left viewport edge`).toBeGreaterThanOrEqual(-0.5);
      if (group === 'cards' || group === 'wrappers' || group === 'canvases') {
        expect(element.renderedWidth, `${context} parent containment`).toBeLessThanOrEqual(element.parentWidth + 0.5);
      }
      if (group === 'cards' || group === 'wrappers') {
        expect(['hidden', 'clip'], `${context} must not rely on clipping`).not.toContain(element.overflowX);
      }
    }
  }

  if (oneColumn) {
    expect(metrics.grids.observations.columnCount, `${metrics.label}: observation columns`).toBe(1);
  }
  expect(metrics.grids.sensors.columnCount, `${metrics.label}: sensor columns at every width`).toBe(1);
}

// The integration contract: every event timeline's CSS geometry follows its chart's live
// chartArea, and every canvas's rendered width tracks its wrapper.
function expectPlotGeometryTracksChartArea(metrics) {
  for (const plot of metrics.plotGeometry) {
    expect(plot.chartArea, `${metrics.label}: ${plot.key} has a live chartArea`).not.toBeNull();
    expect(plot.plotLeft, `${metrics.label}: ${plot.key} --plot-left`).not.toBeNull();
    expect(plot.plotWidth, `${metrics.label}: ${plot.key} --plot-width`).not.toBeNull();
    expect(
      Math.abs(plot.plotLeft - plot.chartArea.left),
      `${metrics.label}: ${plot.key} --plot-left (${plot.plotLeft}) vs chartArea.left (${plot.chartArea.left})`
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(plot.plotWidth - plot.chartArea.width),
      `${metrics.label}: ${plot.key} --plot-width (${plot.plotWidth}) vs chartArea width (${plot.chartArea.width})`
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(plot.canvasWidth - plot.wrapperWidth),
      `${metrics.label}: ${plot.key} canvas rendered width (${plot.canvasWidth}) vs wrapper (${plot.wrapperWidth})`
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs(plot.canvasHeight - plot.wrapperHeight),
      `${metrics.label}: ${plot.key} canvas rendered height (${plot.canvasHeight}) vs wrapper (${plot.wrapperHeight})`
    ).toBeLessThanOrEqual(1);
  }
}

function expectResponsiveChartHeights(metrics) {
  const observationPlots = metrics.plotGeometry.filter(plot => !plot.key.startsWith('sensor'));
  const sensorPlots = metrics.plotGeometry.filter(plot => plot.key.startsWith('sensor'));
  if (metrics.viewport.width <= 768) {
    for (const plot of observationPlots) {
      expect(plot.wrapperHeight, `${metrics.label}: ${plot.key} keeps the compact observation height`).toBeCloseTo(220, 1);
    }
    const expectedSensorHeight = Math.min(340, Math.max(300, metrics.viewport.width * 0.82));
    for (const plot of sensorPlots) {
      expect(plot.wrapperHeight, `${metrics.label}: ${plot.key} responsive sensor height`).toBeCloseTo(expectedSensorHeight, 1);
      expect(
        plot.wrapperHeight - observationPlots[0].wrapperHeight,
        `${metrics.label}: ${plot.key} gets substantially more vertical plotting space`
      ).toBeGreaterThanOrEqual(80);
    }
    return;
  }
  for (const plot of metrics.plotGeometry) {
    expect(plot.wrapperHeight, `${metrics.label}: ${plot.key} keeps desktop proportions`).toBeCloseTo(280, 1);
  }
}

function metricSummary(metrics) {
  return {
    label: metrics.label,
    viewport: metrics.viewport,
    visualViewport: metrics.visualViewport,
    document: `${metrics.page.documentClientWidth}/${metrics.page.documentScrollWidth}`,
    body: `${metrics.page.bodyClientWidth}/${metrics.page.bodyScrollWidth}`,
    columns: `${metrics.grids.observations.columnCount}/${metrics.grids.sensors.columnCount}`,
    cardWidths: metrics.cards.map(card => card.renderedWidth),
    wrapperWidths: metrics.wrappers.map(wrapper => wrapper.renderedWidth),
    canvasWidths: metrics.canvases.map(canvas => canvas.renderedWidth),
    wrapperHeights: metrics.plotGeometry.map(plot => plot.wrapperHeight),
    canvasHeights: metrics.plotGeometry.map(plot => plot.canvasHeight),
    plotGeometry: metrics.plotGeometry
  };
}

test('Real Trend charts and event timelines stay sized and aligned through repeated rotation', async ({ page }, testInfo) => {
  await mountTrendFixture(page, { active: true });
  const evidence = [];

  for (let cycle = 1; cycle <= 2; cycle += 1) {
    for (const [step, viewport] of ROTATION_SEQUENCE.entries()) {
      await setResponsiveViewport(page, viewport);
      const metrics = await layoutMetrics(page, `cycle-${cycle}-step-${step + 1}-${viewport.width}x${viewport.height}`);
      expectContained(metrics, { oneColumn: viewport.width <= 768 });
      expectPlotGeometryTracksChartArea(metrics);
      expectResponsiveChartHeights(metrics);
      evidence.push(metrics);
    }
  }

  await setResponsiveViewport(page, EFFECTIVE_320);
  const minimumMetrics = await layoutMetrics(page, 'effective-320');
  expect(minimumMetrics.visualViewport.width).toBe(320);
  expectContained(minimumMetrics, { oneColumn: true });
  expectPlotGeometryTracksChartArea(minimumMetrics);
  expectResponsiveChartHeights(minimumMetrics);
  evidence.push(minimumMetrics);

  await testInfo.attach('trends-responsive-rotation-metrics', {
    body: JSON.stringify(evidence, null, 2),
    contentType: 'application/json'
  });
  console.log(`TREND_RESPONSIVE_METRICS ${JSON.stringify(evidence.map(metricSummary))}`);
});

test('Hidden-tab activation resynchronizes chart and timeline geometry without reloading data', async ({ page }, testInfo) => {
  await page.setViewportSize(PORTRAIT);
  await mountTrendFixture(page, { active: false });
  await expect(page.locator('#tab-trends')).toBeHidden();

  for (let cycle = 0; cycle < 2; cycle += 1) {
    for (const viewport of ROTATION_SEQUENCE) {
      await setResponsiveViewport(page, viewport);
      await expect(page.locator('#tab-trends')).toBeHidden();
    }
  }

  await setResponsiveViewport(page, EFFECTIVE_320);

  const before = await layoutMetrics(page, 'hidden-resize-pre-activation');
  // Activate the pane and run the production lifecycle synchronizer (the same seam the app calls
  // on tab activation) — no new data request, no chart recreation, just geometry resync.
  await page.evaluate(() => {
    const pane = document.getElementById('tab-trends');
    pane.classList.add('active');
    pane.hidden = false;
    window.__trendLifecycle.syncTrendChartsLayout(window.__trendCtx);
  });
  await expect(page.locator('#tab-trends')).toBeVisible();
  await waitForLayout(page);

  const metrics = await layoutMetrics(page, 'hidden-resize-activate-effective-320');
  expect(metrics.visualViewport.width).toBe(320);
  expectContained(metrics, { oneColumn: true });
  expectPlotGeometryTracksChartArea(metrics);
  expectResponsiveChartHeights(metrics);

  await testInfo.attach('trends-responsive-hidden-activation-metrics', {
    body: JSON.stringify({ before, after: metrics }, null, 2),
    contentType: 'application/json'
  });
  console.log(`TREND_RESPONSIVE_HIDDEN_METRICS ${JSON.stringify({
    before: before.plotGeometry,
    after: metricSummary(metrics)
  })}`);
});
