const { expect, test } = require('./smoke-server-fixture');

const WIDTHS = [320, 390, 700, 768, 769, 1440, 1920, 2560];
const CHART_KEYS = ['sensorTemp', 'sensorHumidity', 'sensorGradient', 'sensorDelta'];

async function mountTrendsSource(page, textScale) {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await page.goto('/style-guide', { waitUntil: 'domcontentloaded' });
  const source = await page.request.get('/html/08-tab-trends.html');
  expect(source.ok()).toBe(true);
  // Use the real, permanent chart shells and source CSS, not a second hand-written layout or a
  // generated bundle that might not yet have been rebuilt during scoped frontend development.
  await page.evaluate(({ markup, scale }) => {
    document.body.className = '';
    document.body.style.overflowX = 'visible';
    document.documentElement.style.overflowX = 'visible';
    document.documentElement.style.fontSize = `${scale * 100}%`;
    document.body.innerHTML = `<main class="app-layout"><div class="main-content">${markup}</div></main>`;
    document.getElementById('tab-trends').classList.add('active');
    document.getElementById('sensor-insights-grid').innerHTML = [
      ['Coverage', '1,440 usable rows · 4 heater rows excluded · 2 fault values dropped'],
      ['Target range', '84% temperature buckets in range · humidity target not configured'],
      ['Gradient health', 'Temperature gradient unavailable · max humidity spread 12% RH'],
      ['Latest room context', 'Room reference delta unavailable — no ambient reference configured'],
      ['Active overlays', 'Environmental timing unavailable']
    ].map(([title, body]) => `<div class="sensor-insight-card"><strong>${title}</strong><span>${body}</span></div>`).join('') +
      '<div class="sensor-insight-card sensor-timing-summary-card"><strong>Events in view</strong><span>Scheduled timing, not observed device activity.</span><ul class="sensor-timing-summary-list"><li><b>07:00–19:00</b><span>Lights</span></li><li><b>08:00–08:01</b><span>Mist / rain</span></li></ul></div>';
  }, { markup: await source.text(), scale: textScale });
  await page.addStyleTag({ url: '/css/09-trends.css' });
}

async function geometry(page) {
  return page.evaluate(() => {
    const box = element => {
      const { x, y, width, height, bottom } = element.getBoundingClientRect();
      return { tag: element.tagName, className: element.className, x, y, width, height, bottom, clientWidth: element.clientWidth, scrollWidth: element.scrollWidth };
    };
    const grid = document.getElementById('sensor-trends-grid');
    const insights = document.getElementById('sensor-insights-grid');
    return {
      grid: box(grid), insights: box(insights),
      gap: parseFloat(getComputedStyle(grid).rowGap),
      insightMargin: parseFloat(getComputedStyle(insights).marginTop),
      cards: [...grid.querySelectorAll('.sensor-chart-card')].map(card => ({
        ...box(card), key: card.dataset.chartKey, plot: box(card.querySelector('.chart-wrapper')),
        state: box(card.querySelector('[data-chart-state-layer]'))
      })),
      insightCards: [...insights.children].map(box),
      descendants: [...grid.querySelectorAll('*')].map(box)
    };
  });
}

function expectFullWidthRows(metrics, width) {
  expect(metrics.cards.map(card => card.key)).toEqual(CHART_KEYS);
  for (const [index, card] of metrics.cards.entries()) {
    expect(card.x, `${card.key} left edge at ${width}px`).toBeCloseTo(metrics.grid.x, 1);
    expect(card.width, `${card.key} full width at ${width}px`).toBeCloseTo(metrics.grid.width, 1);
    if (index) expect(card.y - metrics.cards[index - 1].bottom).toBeCloseTo(metrics.gap, 1);
    const height = width <= 768 ? Math.min(340, Math.max(300, width * 0.82)) : 280;
    expect(card.plot.height, `${card.key} unchanged plot height at ${width}px`).toBeCloseTo(height, 1);
    expect(card.state.width).toBeCloseTo(card.plot.width, 1);
    expect(card.state.height).toBeCloseTo(card.plot.height, 1);
  }
  expect(metrics.insights.x).toBeCloseTo(metrics.grid.x, 1);
  expect(metrics.insights.width).toBeCloseTo(metrics.grid.width, 1);
  expect(metrics.insights.y - metrics.cards.at(-1).bottom).toBeCloseTo(metrics.gap + metrics.insightMargin, 1);
  // Every summary is usable without horizontal clipping, including the full-width timing summary.
  for (const element of [metrics.insights, ...metrics.insightCards, ...metrics.descendants]) {
    expect(element.scrollWidth, `intrinsic overflow at ${width}px: ${JSON.stringify(element)}`).toBeLessThanOrEqual(element.clientWidth + 1);
  }
  expect(metrics.insightCards.at(-1).width).toBeCloseTo(metrics.insights.width, 1);
  if (width >= 1440) {
    expect(metrics.insightCards[0].y).toBeCloseTo(metrics.insightCards[1].y, 1);
    expect(metrics.insightCards[0].width).toBeLessThan(metrics.insights.width / 2);
  }
}

for (const textScale of [1, 2]) {
  test(`all four sensor graphs keep their own full-width rows with ${textScale * 100}% text`, async ({ page }, testInfo) => {
    await mountTrendsSource(page, textScale);
    const evidence = [];
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const metrics = await geometry(page);
      expectFullWidthRows(metrics, width);
      evidence.push({ width, ...metrics });
    }
    await testInfo.attach('trends-full-width-geometry', { body: JSON.stringify(evidence), contentType: 'application/json' });
  });
}
