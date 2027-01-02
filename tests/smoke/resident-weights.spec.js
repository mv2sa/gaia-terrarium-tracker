const { test, expect } = require('@playwright/test');
const { startWeightFixture } = require('./ex04-fixture');
const { expectMeasurementChart } = require('./measurement-chart-evidence');
const { expectResidentClose, historyFocus } = require('../helpers/resident-dialog-close');
const { checkMeasurementScope } = require('../helpers/resident-scope-focus');
const { warningLayouts, checkDiscardWarning } = require('../helpers/resident-discard-warning');
const { travelWidths, discardFlows, checkTabOrder, checkLoadingStatus, checkInterruptedDiscard } = require('../helpers/resident-invalidation');

let fixture, context, page, resident, terrarium;
const password = 'synthetic-composed-password';
test.beforeEach(async ({ browser }) => {
  fixture = await startWeightFixture({ sensorMap: true });
  context = await browser.newContext({ baseURL: fixture.baseURL });
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await context.request.get('/api/auth/status');
  expect((await context.request.post('/api/auth/setup', { data: { setupToken: await fixture.command('token'), username: 'WeightOwner', email: 'weight-owner@example.test', password, confirmPassword: password } })).status()).toBe(200);
  terrarium = 'weight-habitat';
  const baseline = await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json();
  expect(baseline.outcome, JSON.stringify(baseline)).toBe('active'); resident = baseline.data.residents[0].id;
  page = await context.newPage();
});
test.afterEach(async () => { try { await context?.close(); } finally { await fixture?.stop(); } });
const weightUrl = (suffix = '') => `/api/resident-weights${suffix}?terrarium=${terrarium}&resident_id=${resident}`;
for (const choice of ['export', 'reload', 'confirm', 'revoke', 'switch', 'preference']) {
  test(`weight measurement handoff ${choice}`, async ({}, info) => {
    await checkMeasurementScope(page, info, { kind: 'weight', choice, url: weightUrl(), open: openHistory });
  });
}
for (const [width, height, scale] of warningLayouts) {
  test(`weight keyboard discard warning ${width}x${height} ${scale}%`, async ({}, info) => {
    await checkDiscardWarning(page, info, { kind: 'weight', terrarium, width, height, scale });
  });
}

for (const width of [320, 568]) {
  test(`Weight chart status traversal during loading at ${width}px`, async ({}, info) => {
    await checkLoadingStatus(page, info, { kind: 'weight', url: weightUrl(), terrarium, width });
  });
}
for (const width of travelWidths) {
  test(`Weight chart status traversal and redacted notice at ${width}px`, async ({}, info) => {
    await checkTabOrder(page, info, { kind: 'weight', terrarium, width });
  });
}
for (const flow of discardFlows.weight) for (const accept of [true, false]) {
  test(`Weight ${flow} discard during access loss: ${accept ? 'accept' : 'keep'}`, async ({}, info) => {
    await checkInterruptedDiscard(page, info, { kind: 'weight', url: weightUrl(), terrarium, flow, accept });
  });
}

async function openHistory() {
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const trigger = page.getByRole('button', { name: 'Measurements for Fern', exact: true });
  expect(await trigger.evaluate(button => button.nextElementSibling.matches('[data-resident-notes]'))).toBe(true);
  expect(await trigger.evaluate(button => (button.closest('.resident-card-actions') || button.nextElementSibling) === button.closest('.resident-card').lastElementChild)).toBe(true);
  await trigger.click(); await expect(page.locator('#weight-save')).toBeEnabled();
}
async function measure(value, unit, date = '2026-01-03') {
  await page.locator('#weight-measured').fill(date);
  await expect(page.locator('#weight-entry-fields')).toBeEnabled();
  await page.locator('#weight-value').fill(value);
  await page.locator('#weight-unit').selectOption(unit);
  await page.locator('#weight-note').fill('Synthetic scale reading');
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resident-weights' && response.request().method() === 'POST');
  await page.locator('#weight-save').click();
  expect((await saved).status()).toBe(201);
  await expect(page.locator('#weight-save-status')).toHaveText('Weight saved.');
}
async function correct(date = '2026-01-03') {
  await page.getByRole('button', { name: 'Edit weight', exact: true }).click();
  await expect(page.locator('#weight-recorded-date')).toBeFocused();
  await page.locator('#weight-measured').fill(date);
  await expect(page.locator('#weight-save')).toBeEnabled();
  await expect(page.locator('#weight-save')).toHaveText('Save correction');
}
async function edges() {
  return page.locator('.weight-dialog-card').evaluate(card => {
    const rect = selector => { const box = card.querySelector(selector).getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom }; };
    return { close: rect('[data-weight-close]'), title: rect('#weight-title'), json: rect('#weight-export-json'), csv: rect('#weight-export-csv') };
  });
}
async function aligned() {
  const value = await edges();
  for (const key of ['json', 'csv']) {
    expect(Math.abs(value.title.left - value[key].left)).toBeLessThanOrEqual(1);
    expect(Math.abs(value.close.right - value[key].right)).toBeLessThanOrEqual(1);
  }
}

async function setTarget(lower = '40', upper = '48.5') {
  await page.locator('#weight-target-lower').fill(lower);
  await page.locator('#weight-target-upper').fill(upper);
  await page.locator('#weight-target-unit').selectOption('g');
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resident-weights/target' && response.request().method() === 'PUT');
  await page.locator('#weight-target-save').click();
  expect((await saved).status()).toBe(200);
  await expect(page.locator('#weight-target-status')).toHaveText('Target saved.');
}

async function targetChart() {
  return page.locator('#weight-chart').evaluate(canvas => {
    const chart = window.Chart.getChart(canvas);
    return { bands: chart.options.plugins.telemetryOverlays.targetBands.map(band => ({ min: band.min, max: band.max, label: band.label, referenceLine: band.referenceLine })),
      points: chart.data.datasets[0].data, color: chart.data.datasets[0].backgroundColor, min: chart.scales.y.min, max: chart.scales.y.max };
  });
}

async function targetLayout() {
  expect(await page.locator('.weight-dialog-card').evaluate(card => [card, card.querySelector('.weight-dialog-body'), card.querySelector('.weight-target-group')].every(node => node.scrollWidth <= node.clientWidth))).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expectResidentClose(page.locator('#resident-weight-modal'));
  const sizes = await page.locator('#weight-target-group input, #weight-target-group select, #weight-target-group button:visible').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
  expect(sizes.every(height => height >= 44)).toBe(true);
}

async function targetCapture(state, name, info) {
  // Normal smoke/CI artifacts stay in Playwright's isolated output directory.
  // Opt in to the shared review folder only for this manual evidence pass.
  const pathFor = filename => process.env.LB02_REVIEW_DIR ? require('path').join(process.env.LB02_REVIEW_DIR, filename) : info.outputPath(filename);
  await page.evaluate(() => { document.querySelector('.weight-dialog-body').scrollTop = 0; });
  await page.mouse.move(0, 0);
  await targetLayout();
  await page.screenshot({ path: pathFor(`lb02-${state}-${name}.png`), animations: 'disabled' });
  if (name !== 'desktop' && ['target-set', 'equal-bounds'].includes(state)) {
    await page.locator('#weight-target-summary').scrollIntoViewIfNeeded();
    await page.locator('#weight-chart').scrollIntoViewIfNeeded();
    await page.screenshot({ path: pathFor(`lb02-${state}-${name}-chart.png`), animations: 'disabled' });
  }
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`observed weight connections render chronologically without new copy at ${name}`, async ({}, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await openHistory();
    await expect(page.locator('#weight-tab')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#weight-chart-state')).toHaveText('No weights recorded yet.');
    await measure('44.00', 'g', '2026-04-02');
    await expectMeasurementChart(page, 'weight', [{ date: '2026-04-02', title: 'Apr 2, 2026', value: '44 g', y: 44 }]);
    await measure('00042.500000', 'g', '2026-01-03'); await measure('43.25', 'g', '2026-02-14');
    const expected = [
      { date: '2026-01-03', title: 'Jan 3, 2026', value: '42.5 g', y: 42.5 },
      { date: '2026-02-14', title: 'Feb 14, 2026', value: '43.25 g', y: 43.25 },
      { date: '2026-04-02', title: 'Apr 2, 2026', value: '44 g', y: 44 }
    ];
    await expectMeasurementChart(page, 'weight', expected);
    await setTarget(); await expectMeasurementChart(page, 'weight', expected);
    const before = await (await context.request.get(weightUrl())).json();
    await correct('2026-02-14'); await page.locator('#weight-value').fill('43.750001'); await page.locator('#weight-save').click();
    await expect(page.locator('#weight-save-status')).toHaveText('Weight saved.');
    expected[1] = { ...expected[1], value: '43.750001 g', y: 43.750001 };
    await expectMeasurementChart(page, 'weight', expected);
    const corrected = await (await context.request.get(weightUrl())).json();
    expect(corrected.items).toHaveLength(3); expect(corrected.records).toHaveLength(4); expect(before.records).toHaveLength(3);
    await page.locator('#weight-display-unit').selectOption('kg'); await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
    const converted = expected.map((item, index) => ({ ...item, value: ['0.043 kg', '0.044 kg', '0.044 kg'][index], y: item.y / 1000 }));
    const pixels = await expectMeasurementChart(page, 'weight', converted);
    await info.attach('weight-line-pixels', { body: JSON.stringify(pixels), contentType: 'application/json' });
    await page.locator('#weight-chart').scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
    await page.screenshot({ path: info.outputPath(`measurement-weight-line-${name}.png`), animations: 'disabled' });
    await expect(page.locator('#resident-weight-modal')).not.toContainText(/visual trend|estimated|interpolat|straight segments|connecting line|disclaimer/i);
    await page.getByRole('button', { name: 'Close measurements' }).click();
    await page.getByRole('button', { name: 'Measurements for Fern', exact: true }).click(); await expect(page.locator('#weight-save')).toBeEnabled();
    await expect(page.locator('#weight-tab')).toHaveAttribute('aria-selected', 'true'); await expectMeasurementChart(page, 'weight', converted);
    const after = await (await context.request.get(weightUrl())).json(); expect(after.items).toEqual(corrected.items); expect(after.records).toEqual(corrected.records);
    await targetLayout(); expect(errors).toEqual([]);
  });
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`keeper-set weight target real API set convert reference line clear validation and archival at ${name}`, async ({}, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await openHistory(); await measure('00042.500000', 'g');
    const before = await (await context.request.get(weightUrl())).json();
    expect(before.records).toMatchObject([{ source_value: '00042.500000' }]);
    const originalChart = await targetChart();
    await setTarget();
    await expect(page.locator('#weight-target-summary')).toHaveText('Current keeper-set target: 40–48.5 g');
    await expect(page.locator('#weight-accessible-values')).toContainText('Current keeper-set target: 40–48.5 g');
    const band = await targetChart();
    expect(band.bands).toEqual([{ min: 40, max: 48.5, label: 'Current keeper-set target', referenceLine: false }]);
    expect(band.min).toBeLessThan(40); expect(band.max).toBeGreaterThan(48.5);
    expect(band.points).toEqual(originalChart.points); expect(band.color).toBe(originalChart.color);
    await targetCapture('target-set', name, info);
    await page.locator('#weight-display-unit').selectOption('kg'); await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
    await expect(page.locator('#weight-target-summary')).toHaveText('Current keeper-set target: 0.04–0.049 kg');
    await expect(page.locator('#weight-recorded-date option').nth(1)).toContainText('0.043 kg');
    await expect(page.locator('#weight-target-lower')).toHaveValue('40'); await expect(page.locator('#weight-target-unit')).toHaveValue('g');
    let history = await (await context.request.get(weightUrl())).json();
    expect(history.items).toEqual(before.items); expect(history.records).toEqual(before.records);
    expect(history.target).toEqual({ lower: '40', upper: '48.5', unit: 'g' });
    expect((await targetChart()).bands[0]).toMatchObject({ min: 0.04, max: 0.0485 });
    await setTarget('42.50', '42.500000');
    await expect(page.locator('#weight-target-summary')).toHaveText('Current keeper-set target: 0.043–0.043 kg');
    expect((await targetChart()).bands).toEqual([{ min: 0.0425, max: 0.0425, label: 'Current keeper-set target', referenceLine: true }]);
    await targetCapture('equal-bounds', name, info);
    const cleared = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resident-weights/target' && response.request().method() === 'PUT');
    await page.locator('#weight-target-clear').click(); expect((await cleared).status()).toBe(200);
    await expect(page.locator('#weight-target-status')).toHaveText('Target cleared.');
    await expect(page.locator('#weight-target-summary')).toBeHidden(); await expect(page.locator('#weight-target-summary')).toHaveText('');
    await expect(page.locator('#weight-accessible-values')).not.toContainText('Current keeper-set target');
    expect((await targetChart()).bands).toEqual([]);
    let writes = 0; page.on('request', request => { if (new URL(request.url()).pathname === '/api/resident-weights/target' && request.method() === 'PUT') writes++; });
    await page.locator('#weight-target-lower').fill('48.5'); await page.locator('#weight-target-upper').fill('40');
    // Settle the blur error before the pointer submit, whose hit box otherwise
    // moves while the error is first inserted. Then verify submit focus itself.
    await page.locator('#weight-target-upper').press('Tab'); await expect(page.locator('#weight-target-upper-error')).toBeVisible();
    await page.locator('#weight-target-save').click();
    await expect(page.locator('#weight-target-upper')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#weight-target-upper')).toBeFocused();
    await expect(page.locator('#weight-target-upper-error')).toHaveText('Upper value must be at least the lower value.');
    expect(writes).toBe(0); await targetCapture('validation-error', name, info);
    await setTarget(); await page.getByRole('button', { name: 'Close measurements' }).click();
    const baseline = await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json();
    const archived = await context.request.post(`/api/residents/${resident}/archive?terrarium=${terrarium}`, { data: { operation_id: require('crypto').randomUUID(), expected_context_epoch: baseline.data.context_epoch, reason: 'rehomed', departure_date: null } });
    expect(archived.status(), await archived.text()).toBe(200); await page.reload();
    await page.getByRole('button', { name: 'Measurements for archived resident Fern', exact: true }).click();
    await expect(page.locator('#weight-target-readonly')).toHaveText('40–48.5 g');
    await expect(page.locator('#weight-target-group input, #weight-target-group select, #weight-target-group button')).toHaveCount(0);
    await expect(page.locator('#weight-target-summary')).toHaveText('Current keeper-set target: 0.04–0.049 kg');
    await targetCapture('archived-readonly', name, info);
    history = await (await context.request.get(weightUrl())).json(); expect(history.items).toEqual(before.items); expect(history.records).toEqual(before.records);
    expect(history.target).toEqual({ lower: '40', upper: '48.5', unit: 'g' }); expect(errors).toEqual([]);
  });
}

test('converted oz and lb target, tooltips and accessible values are rounded without changing source entries or exports', async ({}, info) => {
  await page.setViewportSize({ width: 1280, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
  await openHistory(); await measure('000920.000001', 'g'); await setTarget('000880.00', '980.000000');
  const before = await (await context.request.get(weightUrl())).json();
  expect(before.records).toMatchObject([{ source_value: '000920.000001' }]);
  for (const [unit, bounds, value] of [['oz', '31.04–34.57', '32.45'], ['lb', '1.94–2.161', '2.028']]) {
    await page.locator('#weight-display-unit').selectOption(unit); await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
    await expect(page.locator('#weight-target-summary')).toHaveText(`Current keeper-set target: ${bounds} ${unit}`);
    await expect(page.locator('#weight-accessible-values')).toContainText(`${value} ${unit}`);
    await expect(page.locator('#weight-recorded-date option').nth(1)).toContainText(`${value} ${unit}`);
    const label = await page.locator('#weight-chart').evaluate(canvas => window.Chart.getChart(canvas).options.plugins.tooltip.callbacks.label({ dataIndex: 0 }));
    expect(label).toBe(`${value} ${unit}`);
    await expect(page.locator('#weight-target-lower')).toHaveValue('000880.00'); await expect(page.locator('#weight-target-upper')).toHaveValue('980.000000');
    await expect(page.locator('#weight-target-unit')).toHaveValue('g');
    if (unit === 'oz') {
      await page.evaluate(() => { document.querySelector('.weight-dialog-body').scrollTop = 0; }); await page.mouse.move(0, 0);
      await page.locator('#resident-weight-modal').screenshot({ path: info.outputPath('polish-weights-oz.png'), animations: 'disabled' });
    }
  }
  await correct(); await expect(page.locator('#weight-value')).toHaveValue('000920.000001'); await expect(page.locator('#weight-unit')).toHaveValue('g');
  await expect(page.locator('#weight-amendments')).toContainText('000920.000001 g');
  const after = await (await context.request.get(weightUrl())).json();
  expect(after.items).toEqual(before.items); expect(after.records).toEqual(before.records); expect(after.target).toEqual(before.target);
  const exported = await (await context.request.get(weightUrl('/export') + '&format=json')).json(); expect(exported.records).toEqual(before.records);
  expect(await (await context.request.get(weightUrl('/export') + '&format=csv')).text()).toContain('000920.000001');
});

for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['narrow', { width: 320, height: 760 }]]) {
  test(`resident date-only weight entry correction accessible values preference and export on ${name}`, async ({}, info) => {
    await page.setViewportSize(viewport);
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    await openHistory();
    await expect(page.locator('#baseline-form #weight-entry-form, .weight-table, #weight-table, .weight-history caption')).toHaveCount(0);
    await expect(page.locator('[data-weight-reload]')).toBeHidden();
    await expect(page.locator('#weight-draft-status')).toBeHidden();
    await expect(page.locator('#weight-measured')).toHaveAttribute('type', 'date');
    if (name === 'narrow') await aligned();
    await measure('0.000001', 'oz');
    let history = await (await context.request.get(weightUrl())).json();
    expect(history.items[0].source_value).toBe('0.000001'); expect(history.items[0].grams).toBe('0.000028349523125');
    expect(history.items[0].measured_date).toBe('2026-01-03'); expect(history.items[0].version).toBe(2);
    await expect(page.locator('#weight-history-status')).toBeHidden();
    expect(await page.locator('#weight-chart').evaluate(canvas => window.Chart.getChart(canvas).data.datasets[0].data.length)).toBe(1);
    const labels = await page.locator('#weight-chart').evaluate(canvas => { const chart = window.Chart.getChart(canvas); return { tooltip: chart.options.plugins.tooltip.callbacks.title([{ dataIndex: 0 }]), ticks: chart.scales.x.ticks.map(tick => tick.label) }; });
    expect(JSON.stringify(labels)).not.toMatch(/AM|PM|\d:\d/);
    await correct();
    await expect(page.locator('#weight-value')).toHaveValue('0.000001'); await expect(page.locator('#weight-unit')).toHaveValue('oz');
    await page.locator('#weight-value').fill('42.50'); await page.locator('#weight-unit').selectOption('g');
    if (name === 'narrow') { await aligned(); await expect(page.locator('#weight-draft-status')).toBeVisible(); }
    await page.locator('#weight-save').click(); await expect(page.locator('#weight-save-status')).toHaveText('Weight saved.');
    history = await (await context.request.get(weightUrl())).json();
    expect(history.items).toHaveLength(1); expect(history.records).toHaveLength(2); expect(history.records[0].source_value).toBe('0.000001');
    await page.locator('#weight-display-unit').selectOption('lb');
    await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
    await correct();
    await page.locator('#weight-amendments summary').focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#weight-amendments')).toContainText('Earlier version');
    await expect(page.locator('#weight-amendments')).toContainText('0.000001 oz');
    await expect(page.locator('#weight-recorded-date option').nth(1)).toContainText('lb');
    const exported = await context.request.get(weightUrl('/export') + '&format=json');
    expect(exported.status()).toBe(200); expect((await exported.json()).records).toHaveLength(2);
    const csv = await context.request.get(weightUrl('/export') + '&format=csv');
    expect(await csv.text()).toContain('42.50'); expect(csv.headers()['content-disposition']).toContain('resident-weights.csv');
    expect(await page.locator('.weight-dialog-card').evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
    if (name === 'narrow') await aligned();
    await page.screenshot({ path: info.outputPath(`resident-weight-${name}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape'); await expect(page.locator('#resident-weight-modal')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Measurements for Fern', exact: true })).toBeFocused();
    expect(errors).toEqual([]);
  });
}

test('one date has one effective value and occupied-day entry requires a deliberate correction', async () => {
  await openHistory(); await measure('00042.500000', 'g');
  await page.locator('#weight-measured').fill('2026-01-03');
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#weight-save')).toHaveText('Save correction');
  await expect(page.locator('#weight-value')).toHaveValue('00042.500000');
  let history = await (await context.request.get(weightUrl())).json(); expect(history.records).toHaveLength(1);
  await page.locator('#weight-value').fill('43.50'); await page.locator('#weight-save').click();
  await expect(page.locator('#weight-save-status')).toHaveText('Weight saved.');
  history = await (await context.request.get(weightUrl())).json();
  expect(history.items).toHaveLength(1); expect(history.records).toHaveLength(2); expect(history.items[0].source_value).toBe('43.50');
  const conflict = await context.request.post(weightUrl(), { data: { operation_id: require('crypto').randomUUID(), context_epoch: history.context_epoch, source_value: '44', source_unit: 'g', measured_date: '2026-01-03' } });
  expect(conflict.status()).toBe(409); expect((await conflict.json()).code).toBe('WEIGHT_DATE_CONFLICT');
});

test('date lookup reaches beyond one hundred dates and saved history loads automatically', async () => {
  test.setTimeout(90000);
  const history = await (await context.request.get(weightUrl())).json();
  for (let index = 0; index < 101; index++) {
    const result = await context.request.post(weightUrl(), { data: { operation_id: require('crypto').randomUUID(), context_epoch: history.context_epoch, source_value: index === 100 ? '045.500' : '40.00', source_unit: 'g', measured_date: new Date(Date.UTC(2024, 0, index + 1)).toISOString().slice(0, 10) } });
    expect(result.status(), await result.text()).toBe(201);
  }
  await openHistory(); await expect(page.locator('#weight-history-status')).toContainText('100 of 101');
  const day = new Date(Date.UTC(2024, 0, 101)).toISOString().slice(0, 10);
  const lookup = page.waitForResponse(response => new URL(response.url()).searchParams.get('measured_date') === day);
  await correct(day); expect((await lookup).status()).toBe(200); await expect(page.locator('#weight-value')).toHaveValue('045.500');
  await page.locator('#weight-value').fill('46.500'); await page.locator('#weight-save').click();
  await expect(page.locator('#weight-save-status')).toHaveText('Weight saved.');
  expect(await page.locator('#weight-chart').evaluate(canvas => window.Chart.getChart(canvas).data.datasets[0].data.length)).toBe(101);
  await expect(page.locator('#weight-recorded-date option').last()).toContainText('46.5 g');
  await measure('47.500', 'g');
  expect(await page.locator('#weight-chart').evaluate(canvas => window.Chart.getChart(canvas).data.datasets[0].data.length)).toBe(102);
});

test('Keeper authorization and demo isolation use the date-only real APIs', async () => {
  expect((await context.request.get('/api/resident-weights')).status()).toBe(400);
  expect((await context.request.get(weightUrl().replace(resident, 'missing'))).status()).toBe(404);
  await fixture.command('keeper'); await context.request.post('/api/auth/logout');
  expect((await context.request.post('/api/auth/login', { data: { email: 'composed-keeper@example.test', password } })).status()).toBe(200);
  expect((await context.request.get(weightUrl())).status()).toBe(200);
  const provision = await context.request.post('/api/demo/provision', { data: { anchorDate: '2026-08-01' } }); expect(provision.status()).toBe(201);
  const workspace = await provision.json();
  const baseline = await (await context.request.get(`/api/baseline?terrarium=${workspace.terrariumId}`)).json();
  const demoUrl = `/api/resident-weights?terrarium=${workspace.terrariumId}&resident_id=${baseline.data.residents[0].id}`;
  const history = await (await context.request.get(demoUrl)).json(); expect(history.items).toEqual([]);
  expect((await context.request.get(weightUrl())).status()).not.toBe(200);
  const saved = await context.request.post(demoUrl, { data: { operation_id: require('crypto').randomUUID(), context_epoch: history.context_epoch, source_value: '1.250000', source_unit: 'kg', measured_date: workspace.anchorDate } });
  expect(saved.status(), await saved.text()).toBe(201); expect((await saved.json()).record.actor.kind).toBe('demo');
  expect((await context.request.post('/api/demo/reset', { headers: { 'X-Gaia-Demo-Generation': workspace.generation } })).status()).toBe(200);
  expect((await (await context.request.get(demoUrl)).json()).items).toEqual([]);
  await context.request.post('/api/auth/logout'); expect((await context.request.get(demoUrl)).status()).toBe(401);
});

test('archived card keeps Weight history before Notes and the dialog fits themes, zoom and landscape', async ({}, info) => {
  await openHistory(); await measure('12.50', 'g'); await page.getByRole('button', { name: 'Close measurements' }).click();
  const baseline = await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json();
  const archived = await context.request.post(`/api/residents/${resident}/archive?terrarium=${terrarium}`, { data: { operation_id: require('crypto').randomUUID(), expected_context_epoch: baseline.data.context_epoch, reason: 'rehomed', departure_date: null } });
  expect(archived.status(), await archived.text()).toBe(200); await page.reload();
  const card = page.locator(`#resident-roster-archived .resident-card-archived[data-resident-id="${resident}"]`);
  await expect(card.locator(':scope > .section-desc')).toContainText('Reason: Rehomed');
  const actions = card.locator(':scope > .section-desc + .resident-archived-actions:last-child');
  const trigger = actions.getByRole('button', { name: 'Measurements for archived resident Fern', exact: true });
  expect(await trigger.evaluate(button => button.nextElementSibling?.matches('[data-resident-notes]'))).toBe(true);
  await trigger.click(); await expect(page.locator('#weight-context')).toContainText('Archived resident');
  await correct(); await expect(page.locator('#weight-value')).toHaveValue('12.50');
  for (const [theme, width, height] of [['tropical', 390, 844], ['savannah', 820, 1180], ['treebark', 844, 390], ['wetlands', 320, 760]]) {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(theme => { for (const name of ['tropical', 'savannah', 'treebark', 'wetlands']) document.body.classList.remove(`theme-${name}`); document.body.classList.add(`theme-${theme}`); }, theme);
    const close = await expectResidentClose(page.locator('#resident-weight-modal'));
    expect(await page.locator('.weight-dialog-card').evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
    if (width <= 600) await aligned();
    await close.focus();
    await page.locator('#weight-value').focus(); await expect(page.locator('#weight-value')).toBeInViewport();
    await page.screenshot({ path: info.outputPath(`resident-weight-${theme}-${width}.png`), animations: 'disabled' });
  }
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await page.locator('.weight-dialog-card').evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
  const done = await expectResidentClose(page.locator('#resident-weight-modal'));
  await done.focus(); await page.keyboard.press('Shift+Tab'); await expect(page.locator('[data-weight-new]')).toBeFocused();
  await page.keyboard.press('Tab'); await expect(done).toBeFocused();
  await expect(done).toHaveCSS('outline-style', 'solid');
});

async function preparePhotoHistory(extraResidents = 0) {
  const mutate = async (suffix, body) => {
    const baseline = await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json();
    const response = await context.request.post(`/api/residents${suffix}?terrarium=${terrarium}`, { data: {
      operation_id: require('crypto').randomUUID(), expected_context_epoch: baseline.data.context_epoch, ...body
    } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await mutate('', { resident: { id: 'iris', name: 'Iris', species: 'Synthetic' }, arrival_date: '2026-01-01' });
  await mutate('/iris/archive', { reason: 'rehomed', departure_date: '2026-01-02' });
  for (let i = 0; i < extraResidents; i++) {
    await mutate('', { resident: { id: `plant-${i}`, name: `Fern ${i}`, species: 'Synthetic' }, arrival_date: '2026-01-03' });
  }
  await page.route('**/api/residents/*/media-catalogue*', route => route.fulfill({ json: { media: [{
    media_id: 'resident-reference:profile', slot: 'profile', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg'
  }] } }));
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('.resident-legacy-profile').click();
  const image = page.locator('#legacy-profile-media-list .evidence-image-button');
  await image.press('Enter');
  await expect(page.locator('#close-lightbox')).toBeFocused();
  const length = await page.evaluate(() => history.length);
  await page.goBack();
  await expect(image).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('#legacy-profile-modal')).toBeHidden();
  return length;
}

for (const pending of [true, false]) {
  test(`protected export denial retires reference photos, catalogue pending: ${pending}`, async () => {
    expect((await context.request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } })).ok()).toBe(true);
    await preparePhotoHistory();
    const release = Promise.withResolvers();
    const list = page.locator('#legacy-profile-media-list');
    const photo = list.locator('[data-evidence-original]');
    const denied = route => route.fulfill({ status: pending ? 401 : 403, json: { error: 'Permission changed' } });
    await page.route('**/api/residents/*/media-catalogue*', async route => {
      if (pending) await release.promise;
      await route.fallback();
    });
    await page.route('**/api/backup/export/jobs/protected-resident-profile*', pending ? denied :
      route => route.fulfill({ status: 202, json: { job_id: 'synthetic-job' } }));
    await page.route('**/api/backup/export/jobs/synthetic-job*', denied);
    await page.locator('.resident-legacy-profile').click();
    await expect(page.locator('#legacy-profile-story')).toBeEditable();
    const original = pending ? null : await photo.elementHandle();
    try {
      await page.locator('#btn-create-protected-export').click();
      await page.locator('#protected-export-acknowledge').check();
      await page.locator('#system-dialog-confirm').click();
      await expect(page.locator('#legacy-profile-export-status')).toContainText('Permission changed');
    } finally { release.resolve(); }
    await expect(list).not.toContainText('Loading reference images');
    if (original) await original.evaluate(button => button.click());
    await expect(page.locator('#lightbox')).toBeHidden();
    await expect(photo).toHaveCount(0);
    await list.getByRole('button', { name: 'Retry' }).click();
    await photo.press('Enter');
    await expect(page.locator('#close-lightbox')).toBeFocused();
  });
}

test('adding a fifth resident under a history photo returns to Settings navigation', async () => {
  await preparePhotoHistory(3);
  const add = page.locator('#btn-add-resident');
  await add.press('Enter');
  await page.locator('#lifecycle-create-name').fill('Fifth');
  await page.locator('#lifecycle-create-species').fill('Synthetic');
  const pending = Promise.withResolvers(), release = Promise.withResolvers();
  await page.route('**/api/residents?*', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    pending.resolve();
    await release.promise;
    await route.continue();
  });
  try {
    await page.locator('#resident-lifecycle-modal-submit').press('Enter');
    await pending.promise;
    await page.goForward();
    await expect(page.locator('#close-lightbox')).toBeFocused();
  } finally { release.resolve(); }
  await expect(add).toBeDisabled();
  await expect(page.locator('#resident-lifecycle-modal')).toBeHidden();
  await page.keyboard.press('Escape');
  const active = page.locator('.tab-btn.active[data-tab="tab-settings"]');
  await expect(active).toBeFocused();
  await expect(active).toBeInViewport();
});

for (const scenario of ['queued', 'Back', '18 alerts']) {
  test(`Legacy denial during photo navigation: ${scenario}`, async () => {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await preparePhotoHistory();
    const trigger = page.locator('.resident-legacy-profile');
    // Keep the launcher already in view. No later scroll event should be
    // required to refit the stack after the history traversal settles.
    if (scenario === '18 alerts') await trigger.evaluate(el => {
      history.scrollRestoration = 'manual';
      el.scrollIntoView({ block: 'center' });
    });
    await trigger.press('Enter');
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    await page.route('**/api/residents/iris/profile?*', async route => {
      if (route.request().method() !== 'PUT') return route.continue();
      pending.resolve();
      await release.promise;
      await route.fulfill({ status: scenario === 'Back' ? 401 : 403, json: {} });
    });
    const field = page.locator('#legacy-profile-story');
    const stack = scenario === '18 alerts';
    const confirm = page.locator('#system-dialog-confirm');
    await field.fill('Private draft');
    await page.locator('#btn-save-legacy-profile').press('Enter');
    try {
      await pending.promise;
      if (!stack) {
        await field.press('Escape');
        await expect(page.locator('#system-dialog-title')).toHaveText('Close while saving?');
        await expect(confirm).toBeFocused();
      } else await expect(page.locator('#system-dialog-modal')).toBeHidden();
      await page.goForward();
      if (scenario === 'Back') await page.goBack();
      if (stack) {
        await expect(page.locator('#close-lightbox')).toBeFocused();
        await page.evaluate(async () => {
          const { showToast } = await import('/app/core/ui-primitives.js');
          for (let i = 1; i <= 17; i++) showToast(`Earlier alert ${i}`, 'error');
        });
      } else await expect(confirm).toBeFocused();
    } finally { release.resolve(); }
    await expect(page.locator('#legacy-profile-modal')).toBeHidden();
    await expect(field).toHaveValue('');
    const hub = page.locator('#toast-container');
    await expect(hub.getByRole('alert').last()).toContainText('Access to the legacy profile ended');
    if (stack) {
      await expect(hub.getByRole('alert')).toHaveCount(18);
      await hub.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)));
      await expect(page.locator('#close-lightbox')).toBeFocused();
    } else {
      await expect(confirm).toBeFocused();
      await expect(page.locator('#lightbox')).toBeHidden();
    }
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await expect.poll(() => page.evaluate(() => !!history.state?.lightboxOpen)).toBe(false);
    await expect(page.locator('#lightbox-img')).not.toHaveAttribute('src');
    await expect(page.locator('#lightbox-caption')).toHaveText('');
    await expect(page.locator('body')).not.toHaveClass(/modal-open/);
    if (stack) {
      expect(await trigger.evaluate(async target => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const container = document.getElementById('toast-container');
        const bounds = target.getBoundingClientRect(), style = getComputedStyle(target);
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        const alerts = container.getBoundingClientRect(), latest = container.lastElementChild.getBoundingClientRect();
        return container.childElementCount === 18 && container.scrollHeight > container.clientHeight &&
          document.activeElement === target && target.matches(':focus-visible') && ring > 0 &&
          (bounds.bottom + ring <= alerts.top || bounds.top - ring >= alerts.bottom) &&
          latest.bottom <= alerts.bottom + 1 && latest.top >= alerts.top - 1 &&
          target.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
      })).toBe(true);
    } else {
      await expect(page.locator('#lightbox')).toBeHidden();
      await expect(trigger).toBeInViewport();
      await expect(trigger).toBeFocused();
    }
  });
}

for (const [legacy, width, keyboard] of [[false, 1280, false], [false, 320, true], [true, 1280, false], [true, 390, false], [true, 320, true], [true, 390, true]]) {
  test(`a delayed ${legacy ? 'legacy refusal' : 'archive save'} returns through a history photo at ${width}px${keyboard ? ' by keyboard' : ''}`, async () => {
    if (width < 1280) await page.setViewportSize({ width, height: width === 320 ? 760 : 844 });
    await preparePhotoHistory();
    const trigger = page.locator(legacy ? '.resident-legacy-profile' : '#resident-roster .resident-archive');
    const activate = target => keyboard ? target.press('Enter') : target.click();
    await activate(trigger);
    const editor = page.locator(legacy ? '#legacy-profile-modal' : '#resident-lifecycle-modal');
    const pending = Promise.withResolvers(), release = Promise.withResolvers();
    const calls = [];
    await page.route(legacy ? '**/api/residents/iris/profile?*' : '**/api/residents/fern/archive?*', async route => {
      if (route.request().method() === 'GET') return route.continue();
      calls.push(route.request().method());
      const response = legacy ? null : await route.fetch();
      pending.resolve();
      await release.promise;
      await route.fulfill(legacy ? { status: 403, json: {} } : { response });
    });
    if (legacy) await page.locator('#legacy-profile-story').fill('Private draft');
    else await page.locator('#lifecycle-archive-reason').selectOption('rehomed');
    await activate(page.locator(legacy ? '#btn-save-legacy-profile' : '#resident-lifecycle-modal-submit'));
    const close = page.locator('#close-lightbox');
    try {
      await pending.promise;
      await page.goForward();
      await expect(close).toBeFocused();
    } finally { release.resolve(); }
    await expect(editor).toBeHidden();
    await expect(close).toBeFocused();
    await expect(page.locator('body')).toHaveCSS('position', 'fixed');
    if (legacy) await page.goBack();
    else await page.keyboard.press('Escape');
    const target = legacy ? trigger : page.locator('#btn-add-resident');
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    const notice = page.locator('#toast-container .toast').last();
    await expect(notice).toContainText(legacy ? 'Access to the legacy profile ended' : 'Resident archived');
    await notice.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    expect(await target.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const box = el.getBoundingClientRect(), toast = document.getElementById('toast-container').getBoundingClientRect();
      const style = getComputedStyle(el), ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return box.bottom + ring <= innerHeight && (box.right + ring <= toast.left || box.bottom + ring <= toast.top) &&
        [...range.getClientRects()].filter(r => r.width && r.height).every(r => el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)));
    })).toBe(true);
    await expect(notice).toBeVisible();
    if (legacy && keyboard) {
      const next = page.locator('.resident-reactivate');
      for (const key of ['Tab', 'Shift+Tab', 'Tab']) {
        await page.keyboard.press(key);
        const current = key === 'Tab' ? next : trigger;
        await expect(current).toBeFocused();
        expect(await current.evaluate(async el => {
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          const toast = document.querySelector('#toast-container [role="alert"]');
          const box = el.getBoundingClientRect(), alert = toast?.getBoundingClientRect();
          const style = getComputedStyle(el), ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
          const range = document.createRange();
          range.selectNodeContents(el);
          const rects = [box, ...range.getClientRects()].filter(r => r.width && r.height);
          return document.activeElement === el && el.matches(':focus-visible') && style.outlineStyle === 'solid' && ring > 0 &&
            alert?.height > 0 && alert.top >= 0 && alert.bottom <= innerHeight &&
            (box.bottom + ring <= alert.top || box.top - ring >= alert.bottom) &&
            rects.every(r => [0.05, 0.5, 0.95].every(x => el.contains(document.elementFromPoint(r.x + r.width * x, r.y + r.height / 2))));
        })).toBe(true);
      }
      const position = await page.evaluate(() => scrollY);
      await expect(notice).toHaveCount(0, { timeout: 6000 });
      await expect(next).toBeFocused();
      expect(await page.evaluate(() => scrollY)).toBe(position);
    } else {
      // Without a Tab move the launcher must keep focus through the animation.
      await expect(target).toBeFocused();
      await expect(notice).toHaveRole(legacy ? 'alert' : 'status');
    }
    await expect(page.locator('body')).not.toHaveClass(/modal-open/);
    expect(calls).toEqual([legacy ? 'PUT' : 'POST']);
    if (legacy) await expect(page.locator('#legacy-profile-story')).toHaveValue('');
    else await expect(page.locator('#resident-roster-archived .resident-card')).toHaveCount(2);
  });
}

for (const kind of ['Notes', 'Measurements']) {
  for (const back of [true, false]) {
    test(`history photo returns to redacted ${kind} on ${back ? 'Back' : 'Escape'}`, async () => {
      await preparePhotoHistory();
      const notes = kind === 'Notes';
      const modal = page.locator(notes ? '#resident-notes-modal' : '#resident-weight-modal');
      const field = page.locator(notes ? '#notes-text' : '#weight-value');
      const heading = modal.locator(notes ? '#notes-title' : '#weight-title');
      await page.getByRole('button', { name: `${kind} for Fern`, exact: true }).click();
      if (notes) await page.locator('#notes-add').click();
      await expect(field).toBeEditable();
      await field.fill(notes ? 'Synthetic private draft' : '42.75');
      await page.goForward();
      await expect(page.locator('#close-lightbox')).toBeFocused();
      await page.evaluate(async accessLost => {
        const { appContext } = await import(new URL('/app/runtime-context.js', location.href).href);
        const { invalidateEvidenceViews } = await import(new URL('/app/features/evidence/paging.js', location.href).href);
        invalidateEvidenceViews(appContext, { accessLost });
      }, back);
      await expect(heading).toHaveText(`${kind} unavailable`);
      await expect(field).toHaveCount(0);
      await expect(modal).toHaveJSProperty('inert', true);
      if (back) await page.goBack();
      else await page.keyboard.press('Escape');
      await expect(modal).toHaveJSProperty('inert', false);
      await expect(heading).toBeFocused();
      for (const key of ['Tab', 'Shift+Tab']) {
        await page.keyboard.press(key);
        expect(await modal.evaluate(el => el.contains(document.activeElement))).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
    });
  }
}

for (const kind of ['measurement', 'lifecycle']) {
  test(`history photo keeps keys above the ${kind} editor`, async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const length = await preparePhotoHistory();
    const lifecycle = kind === 'lifecycle';
    const trigger = lifecycle ? page.locator('#btn-add-resident') : page.getByRole('button', { name: 'Measurements for Fern', exact: true });
    const input = page.locator(lifecycle ? '#lifecycle-create-name' : '#weight-value');
    const draft = lifecycle ? 'Draft name' : '42.75';
    const writes = [];
    page.on('request', r => { if (r.method() !== 'GET') writes.push(new URL(r.url()).pathname); });
    await trigger.click();
    await expect(input).toBeEditable();
    await input.fill(draft);
    const lock = await page.evaluate(() => document.body.style.top);
    const prompt = page.locator('#system-dialog-modal');
    const close = page.locator('#close-lightbox');
    const viewer = async back => {
      await expect(close).toBeFocused();
      await expect(close).toBeInViewport();
      // A later update trying to recover focus must not enter the covered editor.
      await input.evaluate(el => new Promise(resolve => requestAnimationFrame(() => { el.focus(); resolve(); })));
      expect(await page.evaluate(() => document.activeElement.id)).toBe('close-lightbox');
      for (const key of ['Tab', 'Shift+Tab']) {
        await page.keyboard.press(key);
        expect(await page.evaluate(() => document.activeElement.id)).toBe('close-lightbox');
      }
      if (back) await page.goBack();
      else await page.keyboard.press('Escape');
      await expect(close).toBeHidden();
      await expect(prompt).toBeHidden();
      await expect(page.locator('body')).toHaveCSS('top', lock);
      await expect(page.locator('body')).toHaveCSS('position', 'fixed');
      await expect(input).toHaveValue(draft);
      expect(await page.evaluate(() => history.length)).toBe(length);
    };
    // A wheel scroll can leave the focused control outside its editor's scrollport.
    // Returning from the photo must reveal that control without moving the page.
    if (!lifecycle) {
      await page.mouse.move(200, 450);
      await page.mouse.wheel(0, -360);
      await expect(input).not.toBeInViewport();
    } else {
      await expect(input).toBeInViewport({ ratio: 1 });
    }
    await expect(input).toBeFocused();
    await page.goForward();
    await viewer(true);
    await expect(input).toBeFocused();
    await expect(input).toBeInViewport({ ratio: 1 });
    await expect.poll(() => input.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const bounds = el.closest('.weight-dialog-body, #resident-lifecycle-modal').getBoundingClientRect();
      const style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return style.outlineStyle !== 'none' && rect.top - ring >= bounds.top && rect.bottom + ring <= bounds.bottom;
    })).toBe(true);
    expect(writes).toEqual([]);
    if (lifecycle) {
      await page.locator('#lifecycle-create-species').fill('Synthetic');
      await page.route('**/api/residents?*', route => route.abort());
      await page.locator('#resident-lifecycle-modal-submit').click();
      await expect(page.locator('#resident-lifecycle-modal-error')).toContainText('Retry');
    } else {
      await expect(page.locator('#weight-draft-status')).toHaveText('Unsaved weight changes');
    }
    const resume = lifecycle ? page.locator('#resident-lifecycle-modal-submit') : input;
    for (const backFirst of [true, false]) {
      await resume.press('Escape');
      await expect(prompt).toBeVisible();
      await expect.poll(() => prompt.evaluate(el => el.contains(document.activeElement))).toBe(true);
      await page.goForward();
      await expect(close).toBeHidden();
      if (backFirst) await page.goBack();
      await page.keyboard.press('Escape');
      if (!backFirst) await viewer(false);
      await expect(resume).toBeFocused();
      await expect(input).toHaveValue(draft);
      expect(writes).toEqual(lifecycle ? ['/api/residents'] : []);
    }
    await page.keyboard.press('Escape');
    await page.locator('#system-dialog-confirm').click();
    await expect(trigger).toBeFocused();
    await expect(page.locator('body')).not.toHaveClass(/modal-open/);
    expect(writes).toEqual(lifecycle ? ['/api/residents'] : []);
  });
}

test('replacement requires discard and rapid triggers cannot bypass it', async () => {
  await openHistory(); await page.locator('#weight-value').fill('77.500'); await page.locator('#weight-display-unit').selectOption('kg');
  // Unit selection saves immediately; replacement is blocked while that write is pending.
  await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
  await expect(page.locator('#weight-save')).toBeEnabled();
  await expect(page.locator('#weight-draft-status')).toHaveText('Unsaved weight changes');
  const trigger = page.getByRole('button', { name: 'Measurements for Fern', exact: true });
  await expect(trigger).toHaveAttribute('data-resident-weights', resident);
  const invoke = () => trigger.evaluate(button => { button.click(); button.click(); });
  await invoke(); await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await expect(page.locator('#system-dialog-modal')).toHaveCount(1); await expect(page.locator('#resident-weight-modal')).toHaveCount(1);
  await expect(page.locator('#weight-value')).toHaveValue('77.500');
  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#weight-value')).toHaveValue('77.500'); await expect(page.locator('#weight-display-unit')).toHaveValue('kg');
  await expect(page.locator('#weight-draft-status')).toHaveText('Unsaved weight changes');
  await invoke(); await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await expect(page.locator('#system-dialog-modal')).toHaveCount(1); await expect(page.locator('#weight-value')).toHaveValue('77.500');
  await page.locator('#system-dialog-confirm').click(); await expect(page.locator('#weight-save')).toBeEnabled();
  await expect(page.locator('#weight-value')).toHaveValue(''); await expect(page.locator('#resident-weight-modal')).toHaveCount(1);
});

test('correction date replacement protects an unsaved measurement draft and changing unit saves immediately', async () => {
  await openHistory(); await measure('042.500', 'g', '2026-01-03'); await measure('0.050000', 'kg', '2026-01-04');
  await correct('2026-01-03');
  await expect(page.locator('#weight-draft-status')).toBeHidden();
  await page.locator('#weight-display-unit').selectOption('lb');
  await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
  await page.locator('#weight-value').fill('99.99');
  await expect(page.locator('#weight-draft-status')).toHaveText('Unsaved weight changes');
  const lookups = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (!url.pathname.startsWith('/api/resident-weights')) return;
    if (url.searchParams.has('measured_date')) lookups.push(url.searchParams.get('measured_date'));
  });
  await page.locator('#weight-recorded-date').selectOption('2026-01-04');
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  expect(lookups).toEqual([]);
  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#weight-measured')).toHaveValue('2026-01-03');
  await expect(page.locator('#weight-recorded-date')).toHaveValue('2026-01-03');
  await expect(page.locator('#weight-value')).toHaveValue('99.99');
  await expect(page.locator('#weight-unit')).toHaveValue('g');
  await expect(page.locator('#weight-display-unit')).toHaveValue('lb');
  await expect(page.locator('#weight-save')).toHaveText('Save correction');
  await expect(page.locator('#weight-draft-status')).toHaveText('Unsaved weight changes');
  await page.locator('#weight-recorded-date').selectOption('2026-01-04');
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#weight-value')).toHaveValue('0.050000');
  await expect(page.locator('#weight-unit')).toHaveValue('kg');
  await expect(page.locator('#weight-measured')).toHaveValue('2026-01-04');
  await expect(page.locator('#weight-recorded-date')).toHaveValue('2026-01-04');
  await expect(page.locator('#weight-display-unit')).toHaveValue('lb');
  await expect(page.locator('#weight-draft-status')).toBeHidden();
  expect(lookups).toEqual(['2026-01-04']);
});

test('authority loss removes private correction and preserves the mobile Close edge', async () => {
  await page.setViewportSize({ width: 390, height: 844 }); await openHistory(); await measure('42.50', 'g'); await correct();
  await page.locator('#weight-note').fill('Private correction must disappear'); await aligned();
  const before = (await edges()).close;
  await context.request.post('/api/auth/logout'); await page.locator('#weight-save').click();
  const modal = page.locator('#resident-weight-modal'); await expect(modal).toContainText('Previous resident details have been cleared');
  await expect(modal).not.toContainText(/Fern|42\.50|Private correction|Synthetic scale reading/);
  await expect(modal.locator('input,textarea,select,canvas,a')).toHaveCount(0); await expect(modal.locator('#weight-title')).toBeFocused();
  const after = await (await expectResidentClose(modal)).boundingBox();
  expect(after.x).toBeCloseTo(before.left, 0); expect(after.x + after.width).toBeCloseTo(before.right, 0);
});

test('a weight draft blocks local Demo reset and is scrubbed on a verified workspace replacement', async () => {
  const initial = await (await context.request.post('/api/demo/provision', { data: { anchorDate: '2026-08-01' } })).json();
  await page.goto('/?tab=tab-settings&settings=residents-care&terrarium=demo-arcadia'); await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('[data-resident-weights]').first().click(); await expect(page.locator('#weight-save')).toBeEnabled();
  const title = await page.locator('#weight-title').textContent(); await page.locator('#weight-value').fill('37.123456'); await page.locator('#weight-note').fill('Private demo draft');
  await page.evaluate(() => { import(new URL('/app/features/backup-restore/index.js', window.location.origin).href).then(module => module.resetDemoMode()); });
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#toast-container')).toContainText('Finish saving or close the record editor');
  await expect(page.locator('#weight-note')).toHaveValue('Private demo draft');
  const reset = await context.request.post('/api/demo/reset', { headers: { 'X-Gaia-Demo-Generation': initial.generation } });
  expect(reset.status()).toBe(200);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const modal = page.locator('#resident-weight-modal'); await expect(modal).toContainText('Previous resident details have been cleared');
  await expect(modal).not.toContainText(title); await expect(modal).not.toContainText('Private demo draft');
});

test('returning to the same Demo enclosure after a separate workspace reset retires an unconfirmed weight', async () => {
  const data = { anchorDate: '2026-08-01' };
  const initial = await (await context.request.post('/api/demo/provision', { data })).json();
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${initial.terrariumId}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('[data-resident-weights]').first().click();
  const save = page.locator('#weight-save');
  await expect(save).toBeEnabled();
  let writes = 0;
  await page.route('**/api/resident-weights?**', route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes++;
    return route.abort('failed');
  });
  await page.locator('#weight-value').fill('37.123456');
  await page.locator('#weight-note').fill('Synthetic draft before reset');
  await save.click();
  await expect(save).toHaveText('Retry same weight');
  const replacement = await (await context.request.post('/api/demo/reset', { data, headers: { 'X-Gaia-Demo-Generation': initial.generation } })).json();
  expect(replacement.terrariumId).toBe(initial.terrariumId);
  expect(replacement.generation).toBeTruthy();
  expect(replacement.generation).not.toBe(initial.generation);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#resident-weight-modal')).toContainText('Previous resident details have been cleared');
  await expect(page.locator('#weight-note')).toHaveCount(0);
  await expect(save).toHaveCount(0);
  expect(writes).toBe(1);
});

test('a unit change can recheck the account in place without resubmitting a setting or measurement', async () => {
  await openHistory();
  await page.locator('#weight-value').fill('43.12');
  const requests = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (['/api/auth/status', '/api/demo/status', '/api/experimental-features'].includes(path) || path.startsWith('/api/resident-weights')) {
      requests.push(`${request.method()} ${path}`);
    }
  });
  await page.route(url => url.pathname === '/api/auth/status', route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/status' && response.status() === 503);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await failed;
  await page.locator('#weight-display-unit').selectOption('oz');
  const check = page.getByRole('button', { name: 'Recheck account', exact: true });
  await expect(check).toBeVisible();
  await expect(page.locator('#weight-preference-status')).not.toContainText('Reload history');
  await check.press('Enter');
  await expect(page.getByText('Account verified. Save when you’re ready.', { exact: true })).toBeVisible();
  expect(requests).toEqual(['GET /api/auth/status', 'GET /api/auth/status', 'GET /api/demo/status']);
  await expect(page.locator('#weight-display-unit')).toHaveValue('oz');
  await page.getByRole('button', { name: 'Retry unit' }).press('Enter');
  await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
  await expect(page.locator('#weight-entry-title')).toBeFocused();
  await expect(page.locator('#weight-value')).toHaveValue('43.12');
  expect(requests.slice(3)).toEqual(['PUT /api/resident-weights/preference']);
});

test('native insecure HTTP randomness saves consecutive exact date records without randomUUID', async ({ browser }, info) => {
  const hostname = 'gaia-insecure.test', origin = new URL(fixture.baseURL); origin.hostname = hostname;
  const cookies = await context.cookies(fixture.baseURL); expect(cookies.every(cookie => !cookie.secure)).toBe(true); await context.close();
  const insecure = await browser.browserType().launch({ args: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1`, '--no-proxy-server'] });
  try {
    context = await insecure.newContext({ baseURL: origin.origin, serviceWorkers: 'block' });
    await context.addCookies(cookies.map(cookie => ({ ...cookie, domain: hostname })));
    const unexpected = [], errors = [];
    await context.route('**/*', route => { const url = new URL(route.request().url()); if (url.origin === origin.origin) return route.continue(); if (url.hostname === 'fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' }); if (url.hostname === 'fonts.gstatic.com') return route.fulfill({ contentType: 'font/woff2', body: '' }); unexpected.push(url.origin); return route.abort(); });
    page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await openHistory();
    const capabilities = await page.evaluate(() => ({ secure: isSecureContext, randomUUID: typeof crypto.randomUUID, getRandomValues: typeof crypto.getRandomValues }));
    expect(capabilities).toEqual({ secure: false, randomUUID: 'undefined', getRandomValues: 'function' });
    const ids = [];
    for (const [index, value] of ['00042.500000', '043.500001'].entries()) {
      const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resident-weights' && response.request().method() === 'POST');
      await measure(value, 'g', `2026-01-0${index + 2}`); const response = await saved, payload = response.request().postDataJSON();
      expect(response.status()).toBe(201); expect(payload.source_value).toBe(value); expect(payload.measured_date).toBe(`2026-01-0${index + 2}`);
      expect(Object.keys(payload).sort()).toEqual(['context_epoch', 'measured_date', 'note', 'operation_id', 'source_unit', 'source_value']);
      expect(payload.operation_id).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/); ids.push(payload.operation_id);
      await expect(page.locator('#weight-value')).toHaveValue('');
    }
    expect(new Set(ids).size).toBe(2); expect(errors).toEqual([]); expect(unexpected).toEqual([]);
    await page.evaluate(() => { Object.defineProperty(crypto, 'getRandomValues', { configurable: true, value: undefined }); });
    await page.locator('#weight-measured').fill('2026-01-04'); await page.locator('#weight-value').fill('44.500'); await page.locator('#weight-save').click();
    await expect(page.locator('#weight-save-status')).toContainText('secure request id'); await expect(page.locator('#weight-value')).toHaveValue('44.500');
    await page.screenshot({ path: info.outputPath('real-insecure-origin-date-weights.png'), animations: 'disabled' });
  } finally { await insecure.close(); }
});

test('v1 care restore uses one hash-bound upload and invalidates preview when another archive is selected', async () => {
  const experimental = await context.request.put('/api/experimental-features', { data: { feature: 'blue_whale', enabled: true } });
  expect(experimental.status()).toBe(200);
  expect(await experimental.json()).toEqual({ features: { keeper_ai: false, blue_whale: true } });
  await openHistory(); await measure('12.50', 'g'); await page.getByRole('button', { name: 'Close measurements' }).click();
  const backup = await context.request.get('/api/backup/export'); expect(backup.status()).toBe(200); const archive = await backup.body();
  await page.locator('#settings-subpage-chip-data-support').click();
  await expect(page.locator('#restore-mode')).toBeVisible();
  await page.locator('#restore-mode').selectOption('overwrite');
  const input = page.locator('#restore-archive-file'); await input.setInputFiles({ name: 'synthetic-care.zip', mimeType: 'application/zip', buffer: archive });
  const uploads = [];
  const applies = [];
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/backup/restore/jobs' && request.method() === 'POST') uploads.push(request);
    if (/\/api\/backup\/restore\/jobs\/[^/]+\/apply$/.test(pathname)) applies.push(request);
  });
  const previewResponse = page.waitForResponse(response => /\/api\/backup\/restore\/jobs\/[^/]+\/preview$/.test(new URL(response.url()).pathname));
  await page.locator('#btn-restore-dry-run').click(); const preview = await previewResponse; expect(preview.status()).toBe(200);
  const job = await preview.json();
  expect(job.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(job.preview.checksum_verified).toBe(true);
  expect(uploads).toHaveLength(1);
  const applied = page.waitForResponse(response => /\/api\/backup\/restore\/jobs\/[^/]+\/apply$/.test(new URL(response.url()).pathname));
  await page.locator('#btn-restore-apply').click(); await page.locator('#system-dialog-confirm').click(); const result = await applied;
  expect(result.request().postDataJSON()).toEqual({ sha256: job.sha256, mode: 'overwrite' });
  expect(new URL(result.url()).pathname).toBe(`/api/backup/restore/jobs/${job.id}/apply`);
  expect(result.status()).toBe(200);
  await expect(page.locator('#restore-preview-output')).toContainText('Restore applied:');
  await input.setInputFiles({ name: 'synthetic-care.zip', mimeType: 'application/zip', buffer: archive });
  await expect(page.locator('#btn-restore-apply')).toBeDisabled();
  await expect(page.locator('#restore-preview-output')).toContainText('Preview the selected archive');
  expect(applies).toHaveLength(1);
  expect(uploads).toHaveLength(1);
});

test('MS-65, TB-51, TB-52: Weight skipped-only history, failed reload accessible cleanup, and preference 409 reload preserving drafts', async ({}, info) => {
  await openHistory();
  await expect(page.locator('#weight-context')).toHaveText('Use dates when this resident lived here.');
  await expect(page.locator('#weight-target-help')).toHaveText('Reference only. Recorded weights stay unchanged.');

  await measure('42.50', 'g', '2026-01-03');
  await expect(page.locator('#weight-accessible-values li')).toHaveCount(1);

  // Fill weight + target drafts, hit 409 on preference PUT -> Reload becomes visible.
  await page.locator('#weight-value').fill('46.75');
  await page.locator('#weight-note').fill('Keep weight draft');
  await page.locator('#weight-target-lower').fill('40');
  await page.locator('#weight-target-upper').fill('50');
  await page.route('**/api/resident-weights/preference?**', route => route.fulfill({
    status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'WEIGHT_LOCK_BUSY', error: 'Lock busy.' })
  }), { times: 1 });
  await page.locator('#weight-display-unit').selectOption('oz');
  await expect(page.locator('[data-weight-reload]')).toBeVisible();

  // A failed fresh reload clears obsolete accessible values (never exposing stale 42.5 g).
  await page.setViewportSize({ width: 667, height: 320 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await page.route('**/api/resident-weights?**', route => route.fulfill({
    status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'History offline' })
  }), { times: 1 });
  await page.locator('[data-weight-reload]').click();
  await expect(page.locator('#weight-history-status')).toContainText('History offline');
  await expect(page.locator('#weight-accessible-values li')).toHaveCount(0);

  // Next reload succeeds, preserving weight draft, target draft and chosen unit without auto-resubmitting.
  await page.locator('[data-weight-reload]').press('Enter');
  await expect(page.locator('#weight-save')).toBeEnabled();
  await expect(page.locator('#weight-entry-title')).toBeFocused();
  await expect(page.locator('#weight-entry-title')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#weight-value')).toHaveValue('46.75');
  await expect(page.locator('#weight-note')).toHaveValue('Keep weight draft');
  await expect(page.locator('#weight-target-lower')).toHaveValue('40');
  await expect(page.locator('#weight-target-upper')).toHaveValue('50');
  await expect(page.locator('#weight-display-unit')).toHaveValue('oz');

  const retryUnit = page.locator('[data-weight-preference-retry]');
  await expect(retryUnit).toBeVisible();
  expect((await retryUnit.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await retryUnit.press('Enter');
  await expect(page.locator('#weight-preference-status')).toHaveText('Saved.');
  expect(await historyFocus(page, info, 'weight-retry')).toMatchObject({ visible: true, ring: 'solid', pageY: 0 });
  await expect(page.locator('#weight-entry-title')).toBeFocused();
  await expect(page.locator('#weight-entry-title')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#weight-accessible-values')).toContainText('1.5 oz');
  await expect(page.locator('#weight-value')).toHaveValue('46.75');

  // Unreadable skipped-only weight history is distinct from empty history.
  const currentHistory = await (await context.request.get(weightUrl())).json();
  await page.route('**/api/resident-weights?**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ...currentHistory, items: [], records: [], total: 0, bounds: null, next_offset: null, skipped_lines: 2 })
  }), { times: 1 });
  await page.locator('[data-weight-reload]').evaluate(btn => { btn.hidden = false; });
  await page.locator('[data-weight-reload]').click();
  await expect(page.locator('#weight-chart-state')).toHaveAttribute('data-chart-state', 'error');
  await expect(page.locator('#weight-chart-state')).not.toContainText('No weights recorded yet.');
  await expect(page.locator('#weight-history-status')).toContainText('2 history lines could not be read.');
  await expect(page.locator('#weight-accessible-values')).toContainText('2 history lines could not be read.');

  // Verify 320px + 200% text fits without horizontal overflow.
  await page.setViewportSize({ width: 320, height: 760 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await page.locator('.weight-dialog-card').evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
});
