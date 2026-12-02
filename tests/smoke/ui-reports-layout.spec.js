const { expect, test } = require('./smoke-server-fixture');
const { enclosure, secondEnclosure, fixture, report, snapshot, expectReadableReportsLayout } = require('./helpers/reports-fixture');
const { RAPID_CHANGE_CRITERIA } = require('../../lib/sensor-report-rapid-changes');

async function expectNoEstimate(page) {
  await expect(page.locator('#reports-generation-help')).toHaveCount(0);
  await expect(page.locator('#reports-form')).not.toContainText(/About \d|remaining|Still working|ETA/);
  expect(await page.locator('#btn-generate-report').getAttribute('aria-describedby')).toBeNull();
  expect(await page.locator('#reports-form [aria-describedby]').evaluateAll(fields => fields.flatMap(field =>
    field.getAttribute('aria-describedby').split(/\s+/).filter(id => !document.getElementById(id))))).toEqual([]);
}

function limitedReport() {
  const data = report(enclosure);
  const row = data.changes.climate.comparisons[0];
  Object.assign(row, { comparison_basis: 'limited_windows', coverage_limited: true, supported_window_count: 2,
    comparable_complete_dates: 1, limitations: ['limited_temporal_coverage', 'partial_date_window'] });
  Object.assign(row.from, { start_ms: Date.parse('2026-06-11T00:00:00Z'), end_ms: Date.parse('2026-06-12T00:00:00Z'), partial_date: false });
  Object.assign(row.to, { start_ms: Date.parse('2026-07-09T00:00:00Z'), end_ms: Date.parse('2026-07-09T12:00:00Z'),
    partial_date: true, supported_ms: 32400000, duration_ms: 43200000 });
  return data;
}

async function expectControlGeometry(page, wide) {
  const geometry = await page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const timeframe = box('#reports-timeframe');
    const range = box('.reports-range-controls');
    const context = box('.reports-enclosure-context');
    const start = box('#reports-start-date');
    const end = box('#reports-end-date');
    const controls = [...document.querySelectorAll('#reports-sections label, #reports-timeframe, #reports-start-date, #reports-end-date')];
    return {
      timeframeLeft: timeframe.left, contextLeft: context.left, contextTop: context.top, rangeBottom: range.bottom,
      datesInRange: [start, end].every(rect => rect.left >= range.left && rect.right <= range.right + 1 && rect.top > timeframe.bottom),
      controlsReachable: controls.every(control => {
        const rect = control.getBoundingClientRect();
        return rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth;
      }),
      noFormOverflow: document.querySelector('#reports-form').scrollWidth <= document.querySelector('#reports-form').clientWidth,
      noPageOverflow: document.documentElement.scrollWidth <= innerWidth
    };
  });
  expect(geometry.datesInRange).toBe(true);
  expect(geometry.controlsReachable).toBe(true);
  expect(geometry.noFormOverflow).toBe(true);
  expect(geometry.noPageOverflow).toBe(true);
  if (wide) expect(geometry.timeframeLeft).toBeLessThan(geometry.contextLeft);
  else expect(geometry.contextTop).toBeGreaterThanOrEqual(geometry.rangeBottom);
  await expectReadableReportsLayout(page);
}

for (const [name, width, textSize] of [['desktop', 1280, '100%'], ['tablet', 768, '100%'],
  ['mobile', 390, '100%'], ['narrow', 320, '100%'], ['narrow-large-text', 320, '200%']]) {
  test(`Reports controls and closed measurement details remain readable at ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const state = await fixture(page, { saved: true });
    const data = limitedReport();
    state.snapshots.set(enclosure.id, snapshot(data));
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#reports-result')).toBeVisible();
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, textSize);
    const sectionDisclosure = page.locator('#reports-sections-disclosure');
    await expect(sectionDisclosure).not.toHaveAttribute('open');
    await expect(page.locator('#reports-sections-count')).toHaveText('11/11 selected');
    await expect(page.locator('#reports-sections')).toBeHidden();
    await expect(page.locator('#btn-generate-report')).toBeVisible();
    await expect(page.locator('#btn-reload-report')).toBeVisible();
    const summary = sectionDisclosure.locator(':scope > summary');
    expect((await summary.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await page.locator('#reports-form').evaluate(form => form.scrollWidth <= form.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`reports-sections-closed-${name}.png`), fullPage: true, animations: 'disabled' });
    await summary.focus(); await page.keyboard.press('Enter');
    await expect(sectionDisclosure).toHaveAttribute('open', '');
    await expectNoEstimate(page);
    await page.getByLabel('Timeframe', { exact: true }).selectOption('custom');
    await expect(page.locator('#reports-custom-range')).toBeVisible();
    await page.locator('#reports-timeframe').focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#reports-start-date')).toBeFocused();
    await page.getByLabel('Start date', { exact: true }).fill('2026-06-11');
    await page.getByLabel('End date', { exact: true }).fill('2026-07-10');
    await expectControlGeometry(page, width > 600);
    await expectNoEstimate(page);
    await expect(page.locator('#reports-sections input[type="checkbox"].switch-input[role="switch"]')).toHaveCount(11);
    const card = page.locator('.reports-change-card');
    const details = card.locator('details');
    await expect(card).toHaveCount(1);
    await expect(details).toHaveCount(1);
    await expect(details).not.toHaveAttribute('open');
    await expect(details.locator('summary')).toHaveText('Measurement details');
    await expect(card.locator('.reports-change-delta')).toBeVisible();
    await expect(card.locator('.reports-change-delta')).toHaveText('+<0.1 °C');
    await expect(card.locator('.reports-change-endpoint time')).toHaveText(['2026-06-11', '2026-07-09']);
    for (const endpoint of await card.locator('.reports-change-endpoint').all()) await expect(endpoint).toBeVisible();
    const caution = card.locator('.reports-coverage-notice');
    await expect(caution).toBeVisible();
    await expect(caution).toContainText('Requested range: 2026-06-11 – 2026-07-10');
    expect(await caution.evaluate(node => node.closest('details') === null)).toBe(true);
    expect((await caution.boundingBox()).y).toBeLessThan((await details.boundingBox()).y);
    await expect(card.locator('.reports-endpoint-window').first()).toBeHidden();
    await expect(card.locator('.reports-comparison-dates')).toBeHidden();
    await details.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(details).toHaveAttribute('open', '');
    for (const text of ['50% coverage', '75% coverage', '12 h supported of 24 h', '9 h supported of 12 h', '10 samples', '12 samples',
      '2026-06-11T00:00:00.000Z', '2026-06-12T00:00:00.000Z', '2026-07-09T00:00:00.000Z', '2026-07-09T12:00:00.000Z',
      'Partial date', '1 comparable of 29 expected complete dates', '2 supported windows']) await expect(details).toContainText(text);
    for (const metadata of await card.locator('.reports-endpoint-window, .reports-comparison-dates').all()) await expect(metadata).toBeVisible();
    expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`reports-layout-${name}.png`), fullPage: true, animations: 'disabled' });
    await page.keyboard.press('Space');
    await expect(details).not.toHaveAttribute('open');
    await expect(caution).toBeVisible();
    expect(state.requests).toHaveLength(0);
    expect(state.errors).toEqual([]);
  });
}

test('drift and unexpected rapid changes fit a narrow enlarged-text report', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  const state = await fixture(page, { saved: true });
  const data = report(enclosure);
  const startMs = Date.parse('2026-06-11T00:00:00Z');
  const eventMs = Date.parse('2026-06-25T00:00:00Z');
  Object.assign(data.period, { timeframe: 30, startMs, endMs: Date.parse(data.period.instantIso) });
  data.telemetry.details.rapid_changes = {
    contract_version: 'report-rapid-changes-v2', criteria: RAPID_CHANGE_CRITERIA,
    probes: [{ series_id: 'west-rack', name: 'West canopy probe', recorded_label: 'west-rack', metrics: {
      temp_c: { status: 'detected', evaluated_ms: 1_800_000, candidate_count: 1, compared_count: 1, changes: [{
        start_ms: eventMs, end_ms: eventMs + 1_800_000, start_value: 20, end_value: 24,
        delta: 4, elapsed_ms: 1_800_000, reading_count: 3, baseline_days: 12, baseline_upper: 1
      }], drift: [{ phase: 'day', status: 'available', target: { min: 22, max: 28 }, from: 23, to: 25,
        expected_days: 9, early_days: 9, late_days: 8, early_start: '2026-06-11', early_end: '2026-06-19',
        late_start: '2026-07-01', late_end: '2026-07-09' }] },
      humidity_pct: { status: 'insufficient_evidence', evaluated_ms: 0, changes: [], candidate_count: 0, compared_count: 0, drift: [] }
    } }]
  };
  state.snapshots.set(enclosure.id, snapshot(data));
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#reports-result')).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  const drift = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Temperature and humidity drift', exact: true }) }).last();
  await expect(drift.getByText('Currently saved target · 22 °C to 28 °C')).toBeVisible();
  expect(await drift.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Unexpected rapid changes', exact: true }) }).last();
  const details = panel.locator('details').filter({ hasText: '1 unexpected change' });
  await expect(details).not.toHaveAttribute('open');
  await expect(panel.getByText('Insufficient comparable readings.')).toBeVisible();
  await details.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(details.getByRole('listitem')).toContainText('+4 °C over 30 min · 3 readings');
  await expect(details.locator('time')).toHaveText(['2026-06-25T00:00:00.000Z', '2026-06-25T00:30:00.000Z']);
  await expect(details.getByRole('listitem')).toContainText('12 comparable days');
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expectReadableReportsLayout(page);
  expect(state.requests).toHaveLength(0);
  expect(state.errors).toEqual([]);
});

test('Reports switches toggle independently with Space, preserve per-enclosure preferences and submit checked payloads', async ({ page }) => {
  const state = await fixture(page);
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const disclosure = page.locator('#reports-sections-disclosure');
  await expect(disclosure).not.toHaveAttribute('open');
  const stored = await page.evaluate(() => ({ ...localStorage }));
  await disclosure.locator(':scope > summary').focus();
  await page.keyboard.press('Enter');
  await expect(disclosure).toHaveAttribute('open', '');
  expect(await page.evaluate(() => ({ ...localStorage }))).toEqual(stored);
  const switches = page.locator('#reports-sections [role="switch"]');
  await expect(switches).toHaveCount(11);
  for (const control of await switches.all()) {
    await expect(control).toBeChecked();
    const name = await control.evaluate(input => input.labels[0].querySelector('span').textContent);
    await expect(page.getByRole('switch', { name, exact: true })).toHaveCount(1);
    await control.focus();
    await page.keyboard.press('Space');
    await expect(control).not.toBeChecked();
    await expect(page.locator('#reports-sections input:checked')).toHaveCount(10);
    await expect(page.locator('#reports-sections-count')).toHaveText('10/11 selected');
    await expect(disclosure).toHaveAttribute('open', '');
    expect(await control.evaluate(input => getComputedStyle(input.parentElement.querySelector('.switch-state'), '::after').content)).toBe('"Off"');
    await page.keyboard.press('Space');
    await expect(control).toBeChecked();
  }
  await page.getByRole('switch', { name: 'Plants', exact: true }).focus();
  await page.keyboard.press('Space');
  await page.getByRole('switch', { name: 'Resident lengths', exact: true }).focus();
  await page.keyboard.press('Space');
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${secondEnclosure.id}"]`).click();
  await expect(page.getByRole('switch', { name: 'Plants', exact: true })).toBeChecked();
  await page.getByRole('switch', { name: 'Notes', exact: true }).uncheck();
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${enclosure.id}"]`).click();
  await expect(page.getByRole('switch', { name: 'Plants', exact: true })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Resident lengths', exact: true })).not.toBeChecked();
  await expect(page.getByRole('switch', { name: 'Notes', exact: true })).toBeChecked();
  await expect(page.locator('#reports-sections-count')).toHaveText('9/11 selected');
  await disclosure.locator(':scope > summary').focus(); await page.keyboard.press('Space');
  await expect(disclosure).not.toHaveAttribute('open');
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-result')).toBeVisible();
  expect(state.requests).toHaveLength(1);
  expect(state.requests[0].searchParams.get('plants')).toBe('false');
  expect(state.requests[0].searchParams.get('lengths')).toBe('false');
  expect(state.requests[0].searchParams.get('notes')).toBe('true');
  const acknowledgment = page.locator('#reports-recovery-ack');
  await expect(acknowledgment).toHaveAttribute('type', 'checkbox');
  expect(await acknowledgment.getAttribute('role')).toBeNull();
  await expect(acknowledgment).not.toHaveClass(/switch-input/);
  await expectNoEstimate(page);
  expect(state.errors).toEqual([]);
});

test('Reports never recreates generation estimates in idle, custom, generating, failed, retry or saved states', async ({ page }) => {
  const state = await fixture(page, { delayed: true, failure: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  for (const preset of ['3', '7', '14', '30', '90', '365', 'custom']) {
    await page.locator('#reports-timeframe').selectOption(preset);
    await expectNoEstimate(page);
  }
  await page.locator('#reports-start-date').fill('2026-03-01');
  await page.locator('#reports-end-date').fill('2026-03-14');
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-progress')).toBeVisible();
  await expect(page.locator('#reports-progress-elapsed')).not.toHaveText('0s elapsed');
  await expectNoEstimate(page);
  state.release();
  await expect(page.locator('#reports-error')).toBeVisible();
  await expectNoEstimate(page);
  await page.getByRole('button', { name: 'Retry report', exact: true }).click();
  await expect(page.locator('#reports-result')).toBeVisible();
  await expect(page.locator('#reports-progress')).toBeHidden();
  await expectNoEstimate(page);
  expect(state.requests).toHaveLength(2);
  expect(state.errors).toEqual([]);
});

test('Reports disclosure toggles without storage, network or form edits; all-off choices remain valid when closed', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const state = await fixture(page);
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-snapshot-status')).toContainText('No saved report');
  const disclosure = page.locator('#reports-sections-disclosure'), summary = disclosure.locator(':scope > summary');
  const stored = await page.evaluate(() => ({ ...localStorage }));
  const reads = { latest: state.latestRequests.length, progress: state.progressRequests.length };
  await page.evaluate(() => { window.reportFormEdits = 0; document.getElementById('reports-form').addEventListener('change', () => window.reportFormEdits++); });
  await summary.focus(); await page.keyboard.press('Enter');
  await expect(disclosure).toHaveAttribute('open', '');
  await page.keyboard.press('Space');
  await expect(disclosure).not.toHaveAttribute('open');
  await summary.click();
  await expect(disclosure).toHaveAttribute('open', '');
  expect(await page.evaluate(() => ({ ...localStorage }))).toEqual(stored);
  expect(await page.evaluate(() => window.reportFormEdits)).toBe(0);
  expect(state.latestRequests).toHaveLength(reads.latest); expect(state.progressRequests).toHaveLength(reads.progress);
  expect(state.requests).toHaveLength(0);
  for (const control of await page.locator('#reports-sections input').all()) await control.uncheck();
  await expect(page.locator('#reports-sections-count')).toHaveText('0/11 selected');
  await expect(disclosure).toHaveAttribute('open', '');
  await summary.click();
  await expect(disclosure).not.toHaveAttribute('open');
  await expect(page.locator('#btn-generate-report')).toBeEnabled();
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-result')).toBeVisible();
  expect(state.requests).toHaveLength(1);
  for (const key of ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate']) expect(state.requests[0].searchParams.get(key)).toBe('false');
  expect(state.errors).toEqual([]);
});
