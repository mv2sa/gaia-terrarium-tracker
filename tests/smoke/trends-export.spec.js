const fs = require('fs');
const { expect, test } = require('./smoke-server-fixture');
const { seedDownloadWorkspace, createSmokePage, assertWorkspaceLiveRegion } = require('./trends-loading-helpers');

test.beforeEach(seedDownloadWorkspace);
const start = '/?tab=tab-trends&date=2026-06-19&terrarium=smoke-enclosure';

async function download(page, format) {
  const button = page.getByRole('button', { name: 'Download', exact: true });
  const select = page.locator('#trend-export-format');
  await expect(button).toBeEnabled();
  await select.selectOption(format);
  await select.focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  const event = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  const file = await event;
  await expect(button).toBeFocused();
  await expect(page.locator('#trend-export-status')).toHaveText('Download started.');
  return { name: file.suggestedFilename(), body: fs.readFileSync(await file.path(), 'utf8') };
}

test('keyboard downloads use the settled primary window and all series across date, range and enclosure changes', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const charts = [], files = [], modules = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/sensor-trends') charts.push(Object.fromEntries(url.searchParams));
    if (url.pathname === '/api/sensor-trends/export') files.push(Object.fromEntries(url.searchParams));
    if (url.pathname.endsWith('/trends/export.js')) modules.push(url.pathname);
  });
  try {
    await page.goto(start);
    await expect(page.locator('#trend-download')).toBeEnabled();
    await assertWorkspaceLiveRegion(page);
    expect(modules).toHaveLength(0);
    const csv = await download(page, 'csv');
    expect(csv.name).toBe('gaia-sensor-trends-smoke-enclosure-1d-2026-06-19.csv');
    expect(csv.body).toContain('"Canopy"');
    expect(csv.body).toContain('"Floor"');
    expect(files.at(-1)).toEqual({ ...charts.at(-1), format: 'csv' });
    await page.locator('[data-trend-range="7d"]').click();
    await expect(page.locator('#trend-download')).toBeEnabled();
    await page.locator('#date-select').fill('2026-06-20');
    await expect(page.locator('#trend-download')).toBeEnabled();
    await page.locator('#trend-comparison-select').selectOption('previous_day');
    await expect(page.locator('#trend-download')).toBeEnabled();
    const plots = await page.locator('#chart-sensor-temp').evaluate(el =>
      window.Chart.getChart(el).data.datasets.map(d => ({ prior: !!d.comparison, values: d.data })));
    expect(plots).toHaveLength(6);
    for (const { prior, values } of plots) {
      expect(values).toHaveLength(7);
      expect(values.map(Number.isFinite)).toEqual([false, false, false, false, false, !prior, prior]);
    }
    await expect(page.locator('#sensor-trends-state')).toContainText('Comparison partial');
    const series = page.locator('[data-chart-key="sensorTemp"] .chart-series-controls');
    await series.locator('summary').click();
    await series.getByRole('button', { name: 'Hide all' }).click();
    const json = JSON.parse((await download(page, 'json')).body);
    expect(json).toMatchObject({ schema: 'gaia-sensor-trends', version: 1, telemetry: { range: '7d',
      window: { selected_date: '2026-06-20', anchor_at: charts.at(-1).as_of }, metadata: { cache_partial: true } } });
    expect(json.telemetry.probe_series).toHaveLength(2);
    expect(json.telemetry.buckets).toHaveLength(7);
    const hiddenCsv = await download(page, 'csv');
    expect(hiddenCsv.body.trim().split('\r\n')).toHaveLength(1 + 7 * 3);
    expect(hiddenCsv.body).toContain('"Canopy"');
    expect(hiddenCsv.body).toContain('"Floor"');
    expect(hiddenCsv.body).toContain(json.telemetry.window.anchor_at);
    expect(hiddenCsv.body).not.toContain('previous_day');
    expect(json.telemetry.comparison).toBeUndefined();
    expect(files.at(-1)).not.toHaveProperty('comparison');
    expect(modules).toHaveLength(1);
    await page.goto(start.replace('smoke-enclosure', 'second'));
    const other = JSON.parse((await download(page, 'json')).body);
    expect(other.terrarium_id).toBe('second');
    expect(other.telemetry.probe_series.map(p => p.name)).toContain('Fern');
  } finally { await cleanup(); }
});

test('download failure is local, stale responses are discarded and empty or unsupported periods disable download', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  const files = [];
  page.on('download', file => files.push(file));
  const button = page.locator('#trend-download');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  try {
    await page.goto(start);
    await page.route('**/api/sensor-trends/export?*', route => route.fulfill({ status: 503, json: { error: 'PRIVATE' } }), { times: 1 });
    await button.click();
    await expect(page.locator('#trend-export-status')).toHaveText('Download failed. Try again.');
    await expect(page.locator('[data-chart-key="sensorTemp"]')).toHaveAttribute('data-chart-outcome', 'populated');
    await page.locator('.trends-toolbar').screenshot({ path: info.outputPath('failure.png') });
    await download(page, 'csv');
    await page.route('**/api/sensor-trends/export?*', async route => {
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    });
    await button.click();
    await expect(button).toHaveAttribute('aria-busy', 'true');
    await page.locator('.trends-toolbar').screenshot({ path: info.outputPath('preparing.png') });
    await page.locator('[data-trend-range="2y"]').click();
    release();
    await expect(button).toBeDisabled();
    await expect(page.locator('#trend-export-status')).toContainText('1y');
    await expect(page.locator('#sensor-trends-meta')).toBeEmpty();
    await expect(page.locator('#sensor-trends-state')).toContainText('limited to 1 year');
    await expect(page.locator('.chart-series-controls')).toHaveCount(0);
    expect(await page.locator('#tab-trends canvas').evaluateAll(nodes => nodes.every(c => !window.Chart.getChart(c)))).toBe(true);
    await page.locator('.trends-toolbar').screenshot({ path: info.outputPath('unsupported.png') });
    await page.locator('#date-select').fill('2026-05-01');
    await page.locator('[data-trend-range="1d"]').click();
    await expect(page.locator('#trend-export-status')).toContainText('No readings');
    await expect(button).toBeDisabled();
    expect(files).toHaveLength(1);
  } finally { release(); await cleanup(); }
});

test('toolbar reflows with keyboard focus and full-size targets', async ({}, info) => {
  const { page, cleanup } = await createSmokePage(test, info);
  try {
    await page.goto(start);
    const button = page.locator('#trend-download');
    await expect(button).toBeEnabled();
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.locator('#trend-export-format').selectOption('json');
    await page.locator('#trend-export-format').focus();
    await page.keyboard.press('Tab');
    for (const width of [1280, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const scale of [100, 200]) {
        const style = await page.addStyleTag({ content: `html { font-size: ${scale}% !important; }` });
        await expect(button).toBeFocused();
        const toolbar = page.locator('.trends-toolbar');
        await toolbar.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.screenshot({ path: info.outputPath(`trends-${width}-${scale}.png`) });
        const geometry = await toolbar.evaluate(el => {
          const targets = [...el.querySelectorAll('.trend-export select, .trend-export button')];
          return { fits: el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth,
            targets: targets.map(t => t.offsetHeight >= 44 && t.offsetWidth >= 44 && t.scrollWidth <= t.clientWidth) };
        });
        expect(geometry, `${width}px at ${scale}%`).toEqual({ fits: true, targets: [true, true] });
        await style.evaluate(el => el.remove());
      }
    }
  } finally { await cleanup(); }
});
