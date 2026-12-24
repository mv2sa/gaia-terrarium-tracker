const { test, expect } = require('@playwright/test');
const { startWeightFixture } = require('./ex04-fixture');
const { expectMeasurementChart } = require('./measurement-chart-evidence');
const { expectResidentClose, historyFocus } = require('../helpers/resident-dialog-close');
const { checkMeasurementScope } = require('../helpers/resident-scope-focus');
const { warningLayouts, checkDiscardWarning } = require('../helpers/resident-discard-warning');
const { travelWidths, discardFlows, checkTabOrder, checkLoadingStatus, checkInterruptedDiscard } = require('../helpers/resident-invalidation');
const { randomUUID } = require('crypto');
const path = require('path');

let fixture, context, page, resident;
const terrarium = 'weight-habitat';
test.beforeEach(async ({ browser }) => {
  fixture = await startWeightFixture({ sensorMap: true });
  context = await browser.newContext({ baseURL: fixture.baseURL });
  await context.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await context.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await context.request.get('/api/auth/status');
  const auth = await context.request.post('/api/auth/setup', { data: { setupToken: await fixture.command('token'), username: 'LengthOwner', email: 'length-owner@example.test', password: 'synthetic-composed-password', confirmPassword: 'synthetic-composed-password' } });
  expect(auth.status()).toBe(200);
  resident = (await (await context.request.get(`/api/baseline?terrarium=${terrarium}`)).json()).data.residents[0].id;
  page = await context.newPage();
});
test.afterEach(async () => { try { await context?.close(); } finally { await fixture?.stop(); } });
const url = suffix => `/api/resident-lengths${suffix || ''}?terrarium=${terrarium}&resident_id=${resident}`;
for (const choice of ['export', 'reload', 'confirm', 'revoke', 'switch', 'preference']) {
  test(`length measurement handoff ${choice}`, async ({}, info) => {
    await checkMeasurementScope(page, info, { kind: 'length', choice, url: url(), open: openLength });
  });
}
async function seed(type, label, value, date) {
  const metadata = await (await context.request.get(url())).json();
  const result = await context.request.post(url(), { data: { operation_id: randomUUID(), context_epoch: metadata.context_epoch, measurement_type: type, measurement_label: label, source_value: value, source_unit: 'mm', measured_date: date, note: 'Synthetic ruler reading' } });
  expect(result.status(), await result.text()).toBe(201); return (await result.json()).record;
}
for (const [width, height, scale] of warningLayouts) {
  test(`length keyboard discard warning ${width}x${height} ${scale}%`, async ({}, info) => {
    await checkDiscardWarning(page, info, { kind: 'length', terrarium, width, height, scale });
  });
}

for (const width of [320, 568]) {
  test(`Length chart status traversal during loading at ${width}px`, async ({}, info) => {
    await checkLoadingStatus(page, info, { kind: 'length', url: url(), terrarium, width });
  });
}
for (const width of travelWidths) {
  test(`Length chart status traversal and redacted notice at ${width}px`, async ({}, info) => {
    await checkTabOrder(page, info, { kind: 'length', terrarium, width });
  });
}
for (const flow of discardFlows.length) for (const accept of [true, false]) {
  test(`Length ${flow} discard during access loss: ${accept ? 'accept' : 'keep'}`, async ({}, info) => {
    await checkInterruptedDiscard(page, info, { kind: 'length', url: url(), terrarium, flow, accept });
  });
}

async function openLength(activation = 'click') {
  await page.goto(`/?tab=tab-settings&settings=residents-care&terrarium=${terrarium}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const trigger = page.getByRole('button', { name: 'Measurements for Fern', exact: true });
  expect(await trigger.evaluate(button => button.nextElementSibling.matches('[data-resident-notes]'))).toBe(true);
  await trigger.click(); await expect(page.locator('#weight-save')).toBeEnabled();
  await expect(page.locator('#weight-tab')).toHaveAttribute('aria-selected', 'true');
  let releaseHistory;
  const pendingHistory = new Promise(resolve => { releaseHistory = resolve; });
  await page.route('**/api/resident-lengths?**', async route => { await pendingHistory; await route.continue(); }, { times: 1 });
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resident-lengths' && response.request().method() === 'GET' && !new URL(response.url()).searchParams.has('measured_date'));
  const tab = page.getByRole('tab', { name: 'Length', exact: true });
  try {
    if (activation === 'click') await tab.click();
    else { await tab.focus(); await tab.press(activation); }
    await expect(page.locator('#length-chart-state')).toHaveAttribute('data-chart-state', 'loading');
    await expect(page.locator('#length-series')).toHaveValue('total');
    await expect(page.locator('#length-series option[value=""]')).toHaveCount(0);
    expect(await page.locator('#length-series option').evaluateAll(options => options.map(option => option.value))).toEqual(['svl', 'total']);
    await expect(page.locator('#length-type')).toHaveValue('');
  } finally { releaseHistory(); }
  const result = await loaded, query = new URL(result.url()).searchParams;
  expect(result.status()).toBe(200); expect(query.get('series')).toBe('total');
  expect(query.get('offset')).toBe('0'); expect(query.get('limit')).toBe('100');
  expect((await result.json()).series_key).toBe('total');
  await expect(page.locator('#length-save')).toBeEnabled();
  await expect(page.locator('#length-series')).toHaveValue('total'); await expect(page.locator('#length-type')).toHaveValue('');
  await expect(page.locator('#length-series option[value=""]')).toHaveCount(0);
  await expect(page.locator('#weight-panel')).toBeEmpty(); await expect(page.locator('#weight-panel')).toBeHidden();
}
async function selectSeries(series) {
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/resident-lengths' && new URL(response.url()).searchParams.get('series') === series && !new URL(response.url()).searchParams.has('measured_date'));
  await page.locator('#length-series').selectOption(series); expect((await loaded).status()).toBe(200); await expect(page.locator('#length-save')).toBeEnabled();
}
async function record(type, label, value, unit = 'mm', date = '2026-04-03') {
  await page.locator('#length-type').selectOption(type);
  if (type === 'other') await page.locator('#length-label').fill(label);
  await page.locator('#length-value').fill(value); await page.locator('#length-unit').selectOption(unit); await page.locator('#length-measured').fill(date);
  const saved = page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/api/resident-lengths') && response.request().method() === 'POST');
  await page.locator('#length-save').click(); const result = await saved; expect(result.status(), await result.text()).toBe(201);
  await expect(page.locator('#length-save-status')).toHaveText('Length saved.'); return result.request().postDataJSON();
}
async function layout() {
  const modal = page.locator('#resident-weight-modal');
  expect(await modal.evaluate(node => [node, node.querySelector('.weight-dialog-card'), node.querySelector('.weight-dialog-body')].every(element => element.scrollWidth <= element.clientWidth))).toBe(true);
  await expectResidentClose(modal);
  const height = await page.locator('[role="tab"], #length-panel input, #length-panel select, #length-panel button:visible').evaluateAll(nodes => nodes.filter(node => !node.closest('[hidden]')).map(node => node.getBoundingClientRect().height));
  expect(height.every(value => value >= 44)).toBe(true);
}
async function capture(name, info, position = 'top') {
  await page.evaluate(position => { const body = document.querySelector('.weight-dialog-body'); body.scrollTop = position === 'bottom' ? body.scrollHeight : 0; }, position); await page.mouse.move(0, 0); await layout();
  const destination = process.env.LENGTH_REVIEW_DIR ? path.join(process.env.LENGTH_REVIEW_DIR, name) : info.outputPath(name);
  await page.screenshot({ path: destination, animations: 'disabled' });
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`real classified lengths and shared Measurements shell at ${name}`, async ({}, info) => {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ reducedMotion: 'reduce' });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const first = await seed('svl', null, '000120.500000', '2026-01-03'); await seed('svl', null, '125.25', '2026-02-14'); await seed('svl', null, '130.00', '2026-04-02');
    await seed('other', 'Shell width', '24.50', '2026-01-03'); await seed('other', 'Shell height', '14.50', '2026-01-03');
    const weightUrl = `/api/resident-weights?terrarium=${terrarium}&resident_id=${resident}`;
    const weightContext = (await (await context.request.get(weightUrl)).json()).context_epoch;
    for (const [date, value] of [['2026-01-03', '42.50'], ['2026-02-14', '43.25'], ['2026-04-02', '44.00']]) {
      const saved = await context.request.post(weightUrl, { data: { operation_id: randomUUID(), context_epoch: weightContext, source_value: value, source_unit: 'g', measured_date: date } });
      expect(saved.status()).toBe(201);
    }
    const meta = await (await context.request.get(url())).json(); expect(meta.series_key).toBeNull(); expect(meta.items).toEqual([]); expect(meta.series).toHaveLength(3);
    await openLength(); await expect(page.locator('#length-type')).toHaveValue(''); await expect(page.locator('#length-series')).toHaveValue('total');
    await expect(page.locator('#length-chart-state')).toHaveText('No Total Length measurements recorded yet.');
    await expect(page.locator('#length-accessible-values li')).toHaveCount(0);
    await capture(`853-length-total-empty-${name}.png`, info); await selectSeries('svl');
    await expect(page.locator('#length-accessible-values li')).toHaveCount(3);
    const expected = [
      { date: '2026-01-03', title: 'Jan 3, 2026', value: '120.5 mm', y: 120.5 },
      { date: '2026-02-14', title: 'Feb 14, 2026', value: '125.25 mm', y: 125.25 },
      { date: '2026-04-02', title: 'Apr 2, 2026', value: '130 mm', y: 130 }
    ];
    const chart = await expectMeasurementChart(page, 'length', expected);
    await info.attach('length-line-pixels', { body: JSON.stringify(chart), contentType: 'application/json' });
    await capture(`842-length-svl-${name}.png`, info);
    await selectSeries('other:Shell width'); await expect(page.locator('#length-accessible-values li')).toHaveCount(1);
    await expectMeasurementChart(page, 'length', [{ date: '2026-01-03', title: 'Jan 3, 2026', value: '24.5 mm', y: 24.5 }]);
    await expect(page.locator('#length-accessible-values')).toContainText('24.5 mm'); await expect(page.locator('#length-accessible-values')).not.toContainText('14.5 mm');
    const before = await (await context.request.get(url() + '&series=svl')).json();
    expect(before.records).toHaveLength(3);
    expect(before.records).toContainEqual(expect.objectContaining({ record_id: first.record_id, source_value: '000120.500000' }));
    await page.locator('#length-display-unit').selectOption('in'); await expect(page.locator('#length-preference-status')).toHaveText('Saved.');
    await expect(page.locator('#length-accessible-values')).toContainText('0.965 in');
    await expectMeasurementChart(page, 'length', [{ date: '2026-01-03', title: 'Jan 3, 2026', value: '0.965 in', y: 24.5 / 25.4 }]);
    expect((await (await context.request.get(url() + '&series=svl')).json()).records).toEqual(before.records);
    await selectSeries('svl');
    await expectMeasurementChart(page, 'length', expected.map((item, index) => ({ ...item, value: ['4.744 in', '4.931 in', '5.118 in'][index], y: item.y / 25.4 })));
    await page.getByRole('button', { name: 'Edit length', exact: true }).click();
    await page.locator('#length-recorded-date').selectOption('2026-01-03'); await expect(page.locator('#length-value')).toHaveValue('000120.500000');
    await expect(page.locator('#length-type')).toHaveValue('svl'); await capture(`842-length-correction-${name}.png`, info);
    await capture(`842-length-correction-entry-${name}.png`, info, 'bottom');
    await page.locator('#length-type').selectOption('other'); await page.locator('#length-label').fill('Tail span');
    await page.locator('#length-value').fill('00012.500000'); await page.locator('#length-unit').selectOption('cm'); await page.locator('#length-measured').fill('2026-04-03');
    await capture(`842-length-entry-${name}.png`, info, 'bottom');
    const payload = await record('other', '  Tail   span  ', '00012.500000', 'cm', '2026-04-03');
    expect(payload.measurement_label).toBe('Tail span'); expect(payload.source_value).toBe('00012.500000');
    await expect(page.locator('#length-series')).toHaveValue('other:Tail span');
    const exported = await (await context.request.get(url('/export'))).json();
    const corrected = exported.items.find(row => row.series_key === 'other:Tail span'); expect(corrected.corrects).toBe(first.record_id); expect(corrected.millimetres).toBe('125');
    expect(exported.records.find(row => row.record_id === first.record_id).source_value).toBe('000120.500000');
    await expectMeasurementChart(page, 'length', [{ date: '2026-04-03', title: 'Apr 3, 2026', value: '4.921 in', y: 125 / 25.4 }]);
    await selectSeries('svl');
    await expectMeasurementChart(page, 'length', expected.slice(1).map((item, index) => ({ ...item, value: ['4.931 in', '5.118 in'][index], y: item.y / 25.4 })));
    expect(await (await context.request.get(url('/export') + '&format=csv')).text()).toContain('00012.500000');
    await page.getByRole('tab', { name: 'Weight', exact: true }).click(); await expect(page.locator('#weight-save')).toBeEnabled();
    await expect(page.locator('#length-panel')).toBeEmpty(); await capture(`842-weight-${name}.png`, info);
    await expectMeasurementChart(page, 'weight', [
      { date: '2026-01-03', title: 'Jan 3, 2026', value: '42.5 g', y: 42.5 },
      { date: '2026-02-14', title: 'Feb 14, 2026', value: '43.25 g', y: 43.25 },
      { date: '2026-04-02', title: 'Apr 2, 2026', value: '44 g', y: 44 }
    ]);
    await page.locator('#weight-value').fill('99.50'); await page.getByRole('tab', { name: 'Length', exact: true }).click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible(); await page.locator('#system-dialog-cancel').click(); await expect(page.locator('#weight-value')).toHaveValue('99.50');
    await page.getByRole('tab', { name: 'Length', exact: true }).click(); await page.locator('#system-dialog-confirm').click(); await expect(page.locator('#length-save')).toBeEnabled();
    await expect(page.locator('#length-type')).toHaveValue(''); await expect(page.locator('#length-series')).toHaveValue('total'); await expect(page.locator('#length-display-unit')).toHaveValue('in');
    await page.getByRole('button', { name: 'Close measurements' }).click(); await page.getByRole('button', { name: 'Measurements for Fern', exact: true }).click();
    await expect(page.locator('#weight-tab')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#resident-weight-modal')).not.toContainText(/visual trend|estimated|interpolat|straight segments|connecting line|disclaimer/i);
    expect(errors).toEqual([]);
  });
}

for (const activation of ['click', 'Enter', 'Space']) {
  test(`initial Total Length request via ${activation} shows only Total and keeps entry classification blank`, async ({}, info) => {
    await page.setViewportSize({ width: 1280, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' });
    await seed('svl', null, '120.50', '2026-01-03'); await seed('other', 'Shell width', '24.50', '2026-01-03');
    const totals = [];
    for (const [date, value] of [['2026-01-03', '000240.500000'], ['2026-02-14', '245.25'], ['2026-04-02', '250.00']]) totals.push(await seed('total', null, value, date));
    const metadata = await (await context.request.get(url())).json();
    expect(metadata.series_key).toBeNull(); expect(metadata.items).toEqual([]); expect(metadata.records).toEqual([]);
    expect(metadata.total).toBe(0); expect(metadata.bounds).toBeNull(); expect(metadata.next_offset).toBeNull(); expect(metadata.series).toHaveLength(3);
    const totalHistory = await (await context.request.get(url() + '&series=total')).json();
    expect(totalHistory.items).toEqual(totals.map(record => ({ ...record, effective: true, root_record_id: record.record_id })));
    await openLength(activation); await expect(page.locator('#length-accessible-values li')).toHaveCount(3);
    await expect(page.locator('#length-accessible-values')).not.toContainText('120.5 mm'); await expect(page.locator('#length-accessible-values')).not.toContainText('24.5 mm');
    await expectMeasurementChart(page, 'length', [
      { date: '2026-01-03', title: 'Jan 3, 2026', value: '240.5 mm', y: 240.5 },
      { date: '2026-02-14', title: 'Feb 14, 2026', value: '245.25 mm', y: 245.25 },
      { date: '2026-04-02', title: 'Apr 2, 2026', value: '250 mm', y: 250 }
    ]);
    await capture(`853-length-total-populated-${activation}.png`, info);
    await selectSeries('svl'); await expect(page.locator('#length-accessible-values li')).toHaveCount(1);
    await expect(page.locator('#length-accessible-values')).toContainText('120.5 mm'); await expect(page.locator('#length-type')).toHaveValue('');
    await selectSeries('other:Shell width'); await expect(page.locator('#length-accessible-values')).toContainText('24.5 mm');
    await page.locator('#length-type').selectOption('svl'); await page.locator('#length-value').fill('00099.500000');
    await page.locator('#length-series').selectOption('total'); await expect(page.locator('#system-dialog-modal')).toBeVisible(); await page.locator('#system-dialog-cancel').click();
    await expect(page.locator('#length-series')).toHaveValue('other:Shell width'); await expect(page.locator('#length-type')).toHaveValue('svl'); await expect(page.locator('#length-value')).toHaveValue('00099.500000');
    await page.getByRole('tab', { name: 'Weight', exact: true }).click(); await expect(page.locator('#system-dialog-modal')).toBeVisible(); await page.locator('#system-dialog-cancel').click();
    await expect(page.locator('#length-series')).toHaveValue('other:Shell width'); await expect(page.locator('#length-value')).toHaveValue('00099.500000');
    await page.getByRole('tab', { name: 'Weight', exact: true }).click(); await page.locator('#system-dialog-confirm').click(); await expect(page.locator('#weight-save')).toBeEnabled();
    await page.getByRole('tab', { name: 'Length', exact: true }).click(); await expect(page.locator('#length-save')).toBeEnabled();
    await expect(page.locator('#length-series')).toHaveValue('total'); await expect(page.locator('#length-type')).toHaveValue(''); await expect(page.locator('#length-value')).toHaveValue('');
    await page.getByRole('button', { name: 'Close measurements' }).click(); await page.getByRole('button', { name: 'Measurements for Fern', exact: true }).click();
    await expect(page.locator('#weight-tab')).toHaveAttribute('aria-selected', 'true'); await expect(page.locator('#length-panel')).toBeEmpty();
    expect(await (await context.request.get(url() + '&series=total')).json()).toEqual(totalHistory);
  });
}

test('zero-history metadata leaves the initial Total Length honestly empty with both standard types selectable', async ({}, info) => {
  const metadata = await (await context.request.get(url())).json();
  expect(metadata.series_key).toBeNull(); expect(metadata.series).toEqual([]); expect(metadata.items).toEqual([]); expect(metadata.records).toEqual([]);
  expect(metadata.total).toBe(0); expect(metadata.bounds).toBeNull(); expect(metadata.next_offset).toBeNull();
  await openLength('Enter'); await expect(page.locator('#length-chart-state')).toHaveText('No Total Length measurements recorded yet.');
  await expect(page.locator('#length-accessible-values li')).toHaveCount(0); await expect(page.locator('#length-recorded-date option')).toHaveCount(1);
  expect(await page.locator('#length-series option').evaluateAll(options => options.map(option => option.value))).toEqual(['svl', 'total']);
  await capture('853-length-total-zero-history.png', info);
  const writes = []; page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/api/resident-lengths') && request.method() === 'POST') writes.push(request); });
  await expect(page.locator('#length-type')).toHaveAttribute('required', '');
  await expect(page.locator('#length-type option[value=""]')).toHaveText('Choose a measurement type');
  await page.locator('#length-value').fill('000120.500000'); await page.locator('#length-measured').fill('2026-04-03');
  await page.locator('#length-save').click(); await expect(page.locator('#length-type')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#length-series')).toHaveValue('total'); expect(writes).toEqual([]);
  expect(await (await context.request.get(url())).json()).toEqual(metadata);
});

test('cancel recorded-date replacement preserves a manually moved Length correction and saves its draft day', async () => {
  const original = await seed('svl', null, '120.50', '2026-01-01');
  await seed('svl', null, '130.25', '2026-01-02'); await openLength(); await selectSeries('svl');
  await page.getByRole('button', { name: 'Edit length', exact: true }).click();
  await page.locator('#length-recorded-date').selectOption('2026-01-01'); await expect(page.locator('#length-value')).toHaveValue('120.50');
  await page.locator('#length-type').selectOption('other'); await page.locator('#length-label').fill('Tail span');
  await page.locator('#length-value').fill('00012.500000'); await page.locator('#length-unit').selectOption('cm'); await page.locator('#length-note').fill('Synthetic correction draft');
  await page.locator('#length-measured').fill('2026-01-04');
  await page.locator('#length-display-unit').selectOption('in'); await expect(page.locator('#length-preference-status')).toHaveText('Saved.');
  const lookups = [];
  page.on('request', request => { const query = new URL(request.url()); if (query.pathname === '/api/resident-lengths' && query.searchParams.has('measured_date')) lookups.push(query.searchParams.get('measured_date')); });
  await page.locator('#length-recorded-date').selectOption('2026-01-02'); await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#length-recorded-date')).toHaveValue('2026-01-01'); await expect(page.locator('#length-measured')).toHaveValue('2026-01-04');
  await expect(page.locator('#length-type')).toHaveValue('other'); await expect(page.locator('#length-label')).toHaveValue('Tail span');
  await expect(page.locator('#length-value')).toHaveValue('00012.500000'); await expect(page.locator('#length-unit')).toHaveValue('cm');
  await expect(page.locator('#length-note')).toHaveValue('Synthetic correction draft'); await expect(page.locator('#length-display-unit')).toHaveValue('in');
  expect(lookups).toEqual([]);
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === `/api/resident-lengths/${original.record_id}/corrections` && response.request().method() === 'POST');
  await page.locator('#length-save').click(); const result = await saved;
  expect(result.status(), await result.text()).toBe(201); expect(result.request().postDataJSON()).toMatchObject({ measured_date: '2026-01-04', measurement_type: 'other', measurement_label: 'Tail span', source_value: '00012.500000', source_unit: 'cm', note: 'Synthetic correction draft' });
  await expect(page.locator('#length-save-status')).toHaveText('Length saved.');
  const exported = await (await context.request.get(url('/export'))).json();
  const corrected = exported.items.find(item => item.corrects === original.record_id);
  expect(corrected.measured_date).toBe('2026-01-04'); expect(corrected.series_key).toBe('other:Tail span');
  expect(exported.records.find(item => item.record_id === original.record_id).measured_date).toBe('2026-01-01');
});

test('real length authority loss clears type labels notes and exports before any private body is rendered', async () => {
  await seed('other', 'Private synthetic label', '24.50', '2026-01-03'); await openLength(); await selectSeries('other:Private synthetic label');
  await page.locator('#length-type').selectOption('other'); await page.locator('#length-label').fill('Private draft label'); await page.locator('#length-value').fill('77.500000'); await page.locator('#length-note').fill('Private draft note');
  await context.request.post('/api/auth/logout'); await page.locator('#length-save').click();
  const modal = page.locator('#resident-weight-modal'); await expect(page.locator('#weight-title')).toHaveText('Measurements unavailable');
  await expect(modal).not.toContainText(/Fern|Private|77\.500000/); await expect(modal.locator('input,textarea,select,canvas,a,[role="tab"]')).toHaveCount(0);
});

test('Reports direct entry and Overview shortcut preserve per-scope length and weight section preferences', async () => {
  await seed('svl', null, '120.50', '2026-01-03');
  await page.addInitScript(() => {
    const key = 'gaia:data-report-sections:weight-habitat';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ weights: false, notes: true }));
  });
  const reportRequests = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/reports' && !(request.method() === 'GET' && url.searchParams.get('archive') === 'weekly')) reportRequests.push(url);
  });

  await page.goto(`/?tab=tab-reports&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-form')).toBeVisible();
  await expect(page.locator('#reports-form')).toBeVisible();
  await expect(page.locator('#terrarium-logo-name')).toBeVisible();
  await expect(page.locator('.reports-enclosure-context')).toHaveCount(0);
  const sectionsDisclosure = page.locator('#reports-sections-disclosure');
  const sectionsSummary = sectionsDisclosure.locator('summary');
  await expect(sectionsDisclosure).not.toHaveAttribute('open');
  await expect(sectionsSummary).toBeVisible();
  await expect(sectionsSummary).toContainText('Include sections');
  await sectionsSummary.click();
  await expect(sectionsDisclosure).toHaveAttribute('open', '');
  await expect(page.locator('#chk-report-lengths')).toBeVisible();
  await expect(page.locator('#chk-report-weights')).toBeVisible();
  await expect(page.locator('#chk-report-lengths')).toBeChecked();
  await expect(page.locator('#chk-report-weights')).not.toBeChecked();
  expect(reportRequests).toEqual([]);

  await page.goto(`/?tab=tab-overview&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
  const scopedLink = page.locator(`[data-scoped-view="tab-reports"][data-terrarium="${terrarium}"]`).first();
  await expect(scopedLink).toBeVisible();
  await scopedLink.click();
  await expect(page.locator('#tab-reports')).toHaveClass(/active/);
  await expect(page.locator('#reports-form')).toBeVisible();
  await expect(page.locator('#terrarium-logo-name')).toBeVisible();
  await expect(page.locator('.reports-enclosure-context')).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get('terrarium')).toBe(terrarium);
  expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
  await expect(sectionsDisclosure).not.toHaveAttribute('open');
  await expect(sectionsSummary).toBeVisible();
  await sectionsSummary.click();
  await expect(sectionsDisclosure).toHaveAttribute('open', '');
  await expect(page.locator('#chk-report-lengths')).toBeVisible();
  await expect(page.locator('#chk-report-weights')).toBeVisible();
  await expect(page.locator('#chk-report-lengths')).toBeChecked();
  await expect(page.locator('#chk-report-weights')).not.toBeChecked();
  expect(reportRequests).toEqual([]);

  await page.locator('#chk-report-lengths').uncheck();
  await page.goto(`/?tab=tab-overview&terrarium=${terrarium}`); await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator(`[data-scoped-view="tab-reports"][data-terrarium="${terrarium}"]`).first().click();
  await expect(page.locator('#reports-form')).toBeVisible();
  await expect(sectionsDisclosure).not.toHaveAttribute('open');
  await expect(sectionsSummary).toBeVisible();
  await sectionsSummary.click();
  await expect(sectionsDisclosure).toHaveAttribute('open', '');
  await expect(page.locator('#chk-report-lengths')).toBeVisible();
  await expect(page.locator('#chk-report-weights')).toBeVisible();
  await expect(page.locator('#chk-report-lengths')).not.toBeChecked();
  await expect(page.locator('#chk-report-weights')).not.toBeChecked();
  expect(reportRequests).toEqual([]);

  const requested = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/reports');
  await page.locator('#btn-generate-report').click();
  const request = await requested;
  const params = new URL(request.url()).searchParams;
  expect(params.get('terrarium')).toBe(terrarium);
  expect(params.get('lengths')).toBe('false');
  expect(params.get('weights')).toBe('false');
  await expect(page.locator('#reports-result')).toBeVisible();
  expect(reportRequests).toHaveLength(1);
});

test('MS-65 & TB-51: Length retry pins SVL over Total, failed switch clears accessible values, skipped-only is unreadable, and preference 409 reload preserves draft', async ({}, info) => {
  await seed('svl', null, '120.50', '2026-01-03');
  await seed('total', null, '240.50', '2026-01-03');
  await seed('other', 'Shell width', '24.50', '2026-01-03');

  await openLength();
  await expect(page.locator('#length-context')).toHaveText('Use dates when this resident lived here.');

  // 1. Pinned SVL date lookup retry while History dropdown is on Total Length.
  const dateLookups = [];
  let failFirstDate = true;
  await page.route('**/api/resident-lengths?**', async route => {
    const query = new URL(route.request().url()).searchParams;
    if (route.request().method() === 'GET' && query.has('measured_date')) {
      dateLookups.push({ date: query.get('measured_date'), series: query.get('series') });
      if (failFirstDate) {
        failFirstDate = false;
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Date lookup unavailable' }) });
      }
    }
    return route.continue();
  });
  await page.locator('#length-type').selectOption('svl');
  await page.locator('#length-value').fill('125.00');
  await page.locator('#length-measured').fill('2026-01-03');
  await page.locator('#length-save').click();
  await expect(page.locator('[data-length-date-retry]')).toBeVisible();
  await page.locator('[data-length-date-retry]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-confirm').click();
  expect(dateLookups).toEqual([
    { date: '2026-01-03', series: 'svl' },
    { date: '2026-01-03', series: 'svl' }
  ]);
  await expect(page.locator('#length-type')).toHaveValue('svl');
  await expect(page.locator('#length-value')).toHaveValue('120.50');
  await page.unroute('**/api/resident-lengths?**');
  await page.locator('[data-length-new]').click();
  await expect(page.locator('#length-value')).toHaveValue('');

  // 2. Switching series to a failing load clears obsolete accessible values.
  await selectSeries('svl');
  await expect(page.locator('#length-accessible-values li')).toHaveCount(1);
  await expect(page.locator('#length-accessible-values')).toContainText('120.5 mm');
  await page.route('**/api/resident-lengths?**', route => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Series unavailable' }) }), { times: 1 });
  await page.locator('#length-series').selectOption('other:Shell width');
  await expect(page.locator('#length-history-status')).toContainText('Series unavailable');
  await expect(page.locator('#length-accessible-values li')).toHaveCount(0);
  await expect(page.locator('#length-recorded-date option')).toHaveCount(1);

  // 3. Unreadable skipped-only history does not look empty.
  const meta = await (await context.request.get(url())).json();
  await page.route('**/api/resident-lengths?**', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ...meta, series_key: 'other:Shell width', items: [], records: [], total: 0, bounds: null, next_offset: null, skipped_lines: 2
    })
  }), { times: 1 });
  await page.locator('[data-length-reload]').click();
  await expect(page.locator('#length-chart-state')).toHaveAttribute('data-chart-state', 'error');
  await expect(page.locator('#length-history-status')).toContainText('2 history lines could not be read.');
  await expect(page.locator('#length-accessible-values')).toContainText('2 history lines could not be read.');

  // 4. Preference 409 offers Reload, preserves draft and unit choice, and Retry unit succeeds cleanly.
  await page.locator('[data-length-reload]').evaluate(btn => { btn.hidden = false; });
  await page.locator('[data-length-reload]').click();
  await expect(page.locator('#length-accessible-values')).toContainText('24.5 mm');
  await page.locator('#length-type').selectOption('svl');
  await page.locator('#length-value').fill('131.50');
  await page.locator('#length-note').fill('Keep length draft');
  await page.route('**/api/resident-lengths/preference?**', route => route.fulfill({
    status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'LENGTH_LOCK_BUSY', error: 'Lock busy.' })
  }), { times: 1 });
  await page.locator('#length-display-unit').selectOption('in');
  await expect(page.locator('[data-length-reload]')).toBeVisible();
  await page.setViewportSize({ width: 667, height: 320 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await page.locator('[data-length-reload]').press('Enter');
  await expect(page.locator('#length-save')).toBeEnabled();
  await expect(page.locator('#length-entry-title')).toBeFocused();
  await expect(page.locator('#length-entry-title')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#length-type')).toHaveValue('svl');
  await expect(page.locator('#length-value')).toHaveValue('131.50');
  await expect(page.locator('#length-note')).toHaveValue('Keep length draft');
  await expect(page.locator('#length-display-unit')).toHaveValue('in');
  const retryUnit = page.locator('[data-length-preference-retry]');
  await expect(retryUnit).toBeVisible();
  expect((await retryUnit.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await retryUnit.press('Enter');
  await expect(page.locator('#length-preference-status')).toHaveText('Saved.');
  expect(await historyFocus(page, info, 'length-retry')).toMatchObject({ visible: true, ring: 'solid', pageY: 0 });
  await expect(page.locator('#length-entry-title')).toBeFocused();
  await expect(page.locator('#length-entry-title')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#length-value')).toHaveValue('131.50');

  // Verify 320px + 200% text reflow.
  await page.setViewportSize({ width: 320, height: 760 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  expect(await page.locator('.weight-dialog-card').evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
});
