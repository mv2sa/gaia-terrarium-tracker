const { expect, test, themes, fixture } = require('./feedback-fixture');
const { overviewSensorSummaryKey } = require('../../lib/overview-sensor-selection');

const SUMMARY_DAY_MS = 24 * 60 * 60 * 1000;
const SUMMARY_HALF_DAY_MS = SUMMARY_DAY_MS / 2;

function historicalSummary(selection, selectionKey) {
  const [upper, lower] = selection.meanProbes;
  const contributor = (pair, value, supportedMs) => ({
    ...pair,
    value,
    supported_ms: supportedMs,
    coverage_pct: supportedMs / SUMMARY_DAY_MS * 100,
    reason: supportedMs === SUMMARY_DAY_MS ? null : value === null ? 'no_supported_data' : 'partial_coverage'
  });
  const temperatureContributors = [contributor(upper, 22, SUMMARY_HALF_DAY_MS), contributor(lower, 28, SUMMARY_HALF_DAY_MS)];
  const humidityContributors = [contributor(upper, 65, SUMMARY_HALF_DAY_MS), contributor(lower, null, 0)];
  const metric = (name, value, count, supportedMs, min, max, minProbe, maxProbe, contributors, excluded) => ({
    value,
    unit: name === 'temperature' ? 'C' : '%RH',
    status: 'partial',
    count,
    expected: 2,
    coverage_pct: supportedMs / (2 * SUMMARY_DAY_MS) * 100,
    supported_ms: supportedMs,
    expected_ms: 2 * SUMMARY_DAY_MS,
    min,
    max,
    min_probe: minProbe,
    max_probe: maxProbe,
    contributors,
    excluded
  });
  return {
    contract_version: 'overview-sensor-summary-v1',
    terrarium_id: upper.terrarium,
    selection_key: selectionKey,
    status: 'partial',
    reason: 'insufficient_support',
    method: 'equal_probe_supported_time_means',
    source: 'server_sensor_authority',
    window: {
      start_at: '2026-10-31T12:00:00.000Z',
      end_at: '2026-11-01T12:00:00.000Z',
      duration_ms: SUMMARY_DAY_MS
    },
    metrics: {
      temperature: metric('temperature', 25, 2, SUMMARY_DAY_MS, 22, 28, upper, lower, temperatureContributors, []),
      humidity: metric('humidity', 65, 1, SUMMARY_HALF_DAY_MS, 65, 65, upper, upper, humidityContributors,
        [{ terrarium: lower.terrarium, label: lower.label, reason: 'no_supported_data' }])
    }
  };
}

for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
  test(`feedback mean selection shared Settings, missing probes and fleet unavailable checklist ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const theme = themes[[320, 390, 768, 844, 1440].indexOf(viewport.width) % themes.length];
    const controls = await fixture(page, theme);
    const checklistRequests = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/api/onboarding-checklist') checklistRequests.push(request.url());
    });
    const enclosures = themes.map(name => ({ id: `example-${name}`, name: `Example ${name}`, theme: name, icon: '🌿', has_camera: true, has_sensors: true }));
    await page.route('**/api/terrariums**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({
      scope: 'real', default_terrarium: `example-${theme}`, needs_setup: false, terrariums: enclosures
    }) }));
    await page.goto('/?tab=tab-settings&section=dashboard-config-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
    await expect(page.locator('#overview-reading-mode')).toBeEnabled();
    await expect(page.locator('#overview-reading-probe option:checked')).toContainText('Upper ledge');
    await expect(page.locator('#overview-reading-probe')).not.toContainText('Default named probe');
    await expect(page.getByRole('button', { name: 'Load probe choices', exact: true })).toHaveCount(0);
    await page.locator('#overview-reading-mode').selectOption('mean');
    await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(0);
    await page.getByRole('button', { name: 'Save reading display', exact: true }).click();
    await expect(page.locator('#overview-reading-error')).toHaveText('Choose between 1 and 64 comparable probes.');
    await page.getByLabel('Upper ledge · Recorded label: upper', { exact: true }).check();
    await page.getByLabel('Lower shelter · Recorded label: lower', { exact: true }).check();
    await expect(page.getByLabel('New probe · Recorded label: new', { exact: true })).not.toBeChecked();
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeVisible();
    await page.locator('#system-dialog-cancel').click();
    await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(2);
    await page.locator('#overview-reading-mode').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('mean-picker.png'), animations: 'disabled' });
    await page.getByRole('button', { name: 'Save reading display', exact: true }).click();
    await expect(page.locator('#overview-reading-form [role="status"]')).toHaveText('Shared reading display saved.');
    expect(controls.selection()).toEqual({ mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: `example-${theme}`, label: 'upper' }, { terrarium: `example-${theme}`, label: 'lower' }] });
    const selection = controls.selection();
    const terrariumId = `example-${theme}`;
    const selectionKey = overviewSensorSummaryKey(selection);
    const summaryRequests = [];
    await page.route('**/api/overview?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ timezone: 'UTC', items: [{
      terrarium: { id: terrariumId, name: `Example ${theme}`, theme },
      sensors: {
        status: 'available',
        probes: [
          { recorded_label: 'upper', label: 'Upper ledge', temperature_c: 28, humidity_pct: 60, observed_at: '2026-11-01T12:00:09Z', freshness: 'fresh', timestamp_basis: 'source_payload' },
          { recorded_label: 'lower', label: 'Lower shelter', temperature_c: 20, humidity_pct: null, observed_at: '2026-11-01T12:00:09Z', freshness: 'fresh', timestamp_basis: 'source_payload' }
        ],
        overview: { mode: 'mean', status: 'partial', summary_key: selectionKey, mean_probes: selection.meanProbes, probe: null }
      },
      camera: { status: 'not_configured' }, targets: { status: 'available', values: {} }
    }] }) }));
    await page.route('**/api/overview/sensor-summary**', async route => {
      const url = new URL(route.request().url());
      summaryRequests.push({ terrarium: url.searchParams.get('terrarium'), selection: url.searchParams.get('selection') });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(historicalSummary(selection, selectionKey)) });
    });
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page.locator('#onboarding-checklist-card')).toBeHidden();
    await expect(page.locator('#btn-view-setup-checklist')).toBeHidden();
    const card = page.locator(`[data-enclosure="${terrariumId}"]`);
    const temperature = card.locator('[data-summary-metric="temperature"]');
    await expect(temperature).toContainText('24 hrs Temperature Mean');
    await expect(temperature).toContainText('25°C');
    expect(checklistRequests).toEqual([]);
    expect(summaryRequests).toContainEqual({ terrarium: terrariumId, selection: selectionKey });
    await expect(temperature).toContainText(/partly available|partial/i);
    const humidity = card.locator('[data-summary-metric="humidity"]');
    await expect(humidity).toContainText('24 hrs Humidity Mean');
    await expect(humidity).toContainText('65%');
    await expect(humidity).toContainText(/partly available|partial/i);
    const historyDetails = card.locator('[data-overview-detail="history"]');
    const historySummary = historyDetails.locator(':scope > summary');
    await expect(historyDetails).not.toHaveAttribute('open', '');
    await historySummary.focus();
    await page.keyboard.press('Enter');
    await expect(historyDetails).toHaveAttribute('open', '');
    const temperatureDetails = card.locator('[data-overview-detail="temperature"]');
    await expect(temperatureDetails).not.toHaveAttribute('open', '');
    await temperatureDetails.locator('summary').click();
    await expect(temperatureDetails).toHaveAttribute('open', '');
    const temperatureBody = temperatureDetails.locator('.overview-summary-detail-body');
    await expect(temperatureBody).toBeVisible();
    await expect(temperatureBody).toContainText('2 of 2');
    await expect(temperatureBody).toContainText('50%');
    await expect(temperatureBody).toContainText('22°C');
    await expect(temperatureBody).toContainText('upper');
    await expect(temperatureBody).toContainText('28°C');
    await expect(temperatureBody).toContainText('lower');
    const humidityDetails = card.locator('[data-overview-detail="humidity"]');
    await expect(humidityDetails).not.toHaveAttribute('open', '');
    await humidityDetails.locator('summary').click();
    await expect(humidityDetails).toHaveAttribute('open', '');
    const humidityBody = humidityDetails.locator('.overview-summary-detail-body');
    await expect(humidityBody).toBeVisible();
    await expect(humidityBody).toContainText('1 of 2');
    await expect(humidityBody).toContainText('25%');
    await expect(humidityBody).toContainText('upper');
    await card.locator('.overview-probe-disclosure summary').focus();
    await page.keyboard.press('Enter');
    await expect(card.locator('.overview-probe-disclosure')).toContainText('Lower shelter');
    await historySummary.click();
    await expect(historyDetails).not.toHaveAttribute('open', '');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath('mean-overview.png'), animations: 'disabled' });
    expect(controls.errors).toEqual([]);
  });
}

test('mean saved missing cohort survives unavailable source and retry, without adding new probes', async ({ page }) => {
  const controls = await fixture(page);
  controls.setSelection({ mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'example-treebark', label: 'Missing saved probe' }] });
  let unavailable = true;
  await page.route('**/api/sensors/latest?**', route => unavailable ? route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }) : route.fallback());
  await page.goto('/?tab=tab-settings&section=dashboard-config-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Load probe choices', exact: true })).toHaveCount(0);
  await expect(page.locator('[data-reading-cohort]')).toContainText('Missing saved probe · Unavailable (saved selection)');
  await expect(page.locator('[data-reading-retry]')).toBeVisible();
  unavailable = false;
  await page.locator('[data-reading-retry]').click();
  await expect(page.locator('[data-reading-retry]')).toBeHidden();
  await expect(page.locator('#overview-reading-mode')).toBeFocused();
  await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
  await expect(page.getByLabel('New probe · Recorded label: new', { exact: true })).not.toBeChecked();
  expect(controls.requests.some(request => request.method === 'POST')).toBe(false);
});

test('setup retest toast and refreshed row agree on warning, unavailable and OK evidence', async ({ page }) => {
  await fixture(page);
  let check = { id: 'sensors', label: 'Sensors', status: 'warning', check_state: 'available', summary: 'One reading needs review.' };
  let refreshed = 0;
  await page.route('**/api/setup-checks**', route => {
    const retest = new URL(route.request().url()).pathname.endsWith('/retest');
    if (!retest) refreshed++;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(retest ? check : {
      live_checks_performed: true, overall_status: check.status, global_checks: [],
      terrariums: [{ terrarium_id: 'example-treebark', name: 'Example treebark', status: check.status, capability_checks: [check] }]
    }) });
  });
  await page.goto('/?tab=tab-settings&section=setup-validation-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const row = page.locator('[data-setup-check-id="sensors"]');
  for (const [status, state, label, tone] of [['warning', 'available', 'Needs review', 'warning'], ['warning', 'unavailable', 'Check unavailable', 'info'], ['ok', 'available', 'OK', 'ok']]) {
    check = { ...check, status, check_state: state };
    const before = refreshed;
    await row.getByRole('button', { name: 'Retest', exact: true }).click();
    await expect(page.locator('#toast-container')).toContainText(`Sensors: ${label}`);
    await expect.poll(() => refreshed).toBeGreaterThan(before);
    await expect(row.locator('.setup-check-badge')).toHaveText(label);
    await expect(row).toHaveClass(new RegExp(`\\b${tone}\\b`));
  }
});

for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
  test(`feedback themed photo provenance and clock controls ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { errors } = await fixture(page);
    await page.goto('/?tab=tab-overview&date=2026-11-01');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('body')).toHaveClass(/theme-treebark/);
    expect(await page.locator('body').evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim())).toBe('#a9743f');
    const colors = [];
    for (const theme of themes) {
      const card = page.locator(`.overview-card.theme-${theme}`);
      colors.push(await card.evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim()));
      await expect(card.locator('.overview-camera .photo-details')).toHaveCount(0);
      const photo = card.locator('.overview-camera .evidence-image-button');
      await expect(photo).toHaveAccessibleName(/Open photo:.*File modified/);
      await expect(photo).toHaveAttribute('data-caption', /File modified/);
    }
    expect(new Set(colors).size).toBe(4);
    await expect(page.locator('.overview-card.theme-savannah .overview-camera > .evidence-meta')).toHaveText('Older source time');
    const photo = page.locator('.overview-card').first().locator('.overview-camera .evidence-image-button');
    await photo.focus(); await expect(photo).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#lightbox')).toBeVisible();
    await expect(page.locator('#lightbox-caption')).toContainText('File modified');
    await page.keyboard.press('Escape');
    await expect(page.locator('#lightbox')).toBeHidden();
    await expect(photo).toBeFocused();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath('feedback-overview.png'), animations: 'disabled' });
    await page.locator('[data-tab="tab-settings"]').click();
    const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
    await expect(page.locator('#clock-format')).toHaveValue('12');
    await page.locator('#clock-format').selectOption('24');
    await expect(page.locator('#clock-format-status')).toContainText('saved in this browser');
    await page.locator('#clock-format').scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath('feedback-clock-settings.png'), animations: 'disabled' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('[data-tab="tab-timeline"]').click();
    await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page.locator('[data-event-id="camera-midnight"] time')).toHaveText('00:00:09');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.evaluate(() => window.scrollTo(0, 0));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath('feedback-timeline-zoom.png'), animations: 'disabled' });
    await page.emulateMedia({ forcedColors: 'active' });
    expect(await page.locator('#terrarium-logo-name').evaluate(el => getComputedStyle(el).webkitTextFillColor)).not.toBe('rgba(0, 0, 0, 0)');
    expect(errors).toEqual([]);
  });
}

test('Notes rapid toggles never reload or flash editor status; clock noon and midnight retain raw semantics', async ({ page }) => {
  const { requests, errors } = await fixture(page);
  await page.goto('/?tab=tab-timeline&date=2026-11-01');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('[data-event-id="camera-midnight"] time')).toHaveText('12:00:09 AM');
  await expect(page.locator('[data-event-id="camera-noon"] time')).toHaveText('12:00:09 PM');
  await expect(page.locator('[data-event-id="camera-noon"] time')).toHaveAttribute('datetime', '2026-11-01T12:00:09');
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Saved note');
  await page.locator('#txt-caretaker-note').fill('Draft retained');
  await page.keyboard.press('Escape');
  const reads = requests.filter(item => item.path === '/api/caretaker-note').length;
  await page.evaluate(() => {
    window.noteFlashes = 0;
    const status = document.querySelector('#tab-timeline > [data-caretaker-note-status]');
    new MutationObserver(() => { if (!status.hidden) window.noteFlashes++; }).observe(status, { attributes: true });
  });
  for (let index = 0; index < 6; index++) await page.locator('[data-timeline-type="note"]').click();
  await expect(page.locator('[data-timeline-type="note"]')).toBeFocused();
  expect(requests.filter(item => item.path === '/api/caretaker-note').length).toBe(reads);
  expect(await page.evaluate(() => window.noteFlashes)).toBe(0);
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Draft retained');
  expect(errors).toEqual([]);
});

test('feedback selected enclosure themes shell and header without recoloring peer cards', async ({ page }) => {
  await fixture(page);
  await page.goto('/');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  const shellColors = [];
  for (const theme of themes) {
    await page.locator('#terrarium-picker-trigger').click();
    await page.locator(`[data-terrarium-id="example-${theme}"]`).click();
    await expect(page.locator('body')).toHaveClass(new RegExp(`theme-${theme}`));
    await expect(page.locator('#terrarium-logo-name')).toHaveText(`Example ${theme}`);
    shellColors.push(await page.locator('body').evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim()));
    await expect(page.locator('.overview-card.theme-wetlands')).toBeVisible();
    expect(await page.locator('.overview-card.theme-wetlands').evaluate(el => getComputedStyle(el).getPropertyValue('--forest-light').trim())).toBe('#3fbf9a');
    expect(await page.locator('.logo-emoji').evaluate(el => getComputedStyle(el).webkitTextFillColor)).not.toBe('rgba(0, 0, 0, 0)');
  }
  expect(new Set(shellColors).size).toBe(4);
});

test('idle actual reload only on return removes only date and does not loop', async ({ page }) => {
  await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01&terrarium=example-treebark&types=camera&keep=a%20b#photo');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.evaluate(() => { window.beforeIdleDocument = true; });
  await page.clock.fastForward(12 * 60 * 60 * 1000 + 1);
  expect(await page.evaluate(() => window.beforeIdleDocument)).toBe(true);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const navigation = page.waitForEvent('load');
  await page.clock.runFor(1500);
  await navigation;
  expect(page.url()).toContain('?tab=tab-timeline&terrarium=example-treebark&types=camera&keep=a%20b#photo');
  expect(await page.evaluate(() => window.beforeIdleDocument)).toBeUndefined();
  await page.clock.runFor(2500);
  await page.evaluate(() => { window.afterIdleDocument = true; window.dispatchEvent(new Event('focus')); });
  await page.clock.runFor(2500);
  expect(await page.evaluate(() => window.afterIdleDocument)).toBe(true);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
});

test('idle counts real interaction, not background fetches or synthetic input', async ({ page }) => {
  await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.clock.fastForward(3 * 60 * 60 * 1000);
  await page.locator('[data-timeline-type="note"]').click();
  await page.clock.fastForward(2 * 60 * 60 * 1000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  expect(new URL(page.url()).searchParams.has('date')).toBe(true);
  await page.evaluate(async () => { await fetch('/api/status'); document.dispatchEvent(new Event('input')); });
  // The earlier 2h idle plus this 10h is >12h since the last real click; fetch and synthetic input do not reset it.
  await page.clock.fastForward(10 * 60 * 60 * 1000 + 1);
  const navigation = page.waitForEvent('load');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  await navigation;
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
});

test('idle silently keeps a dirty historical note and dialog until explicit successful save completes', async ({ page }) => {
  const { requests } = await fixture(page);
  const mutations = () => requests.filter(request => !['GET', 'HEAD'].includes(request.method));
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01&keep=yes#note');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-caretaker-toggle').click();
  await page.locator('#txt-caretaker-note').fill('Historical draft');
  expect(mutations()).toEqual([]);
  await page.clock.fastForward(12 * 60 * 60 * 1000 + 1);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Historical draft');
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');
  expect(mutations()).toEqual([]);
  await page.keyboard.press('Escape');
  await page.clock.runFor(1500);
  expect(new URL(page.url()).searchParams.has('date')).toBe(true);
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
  expect(mutations()).toEqual([]);
  await page.locator('#btn-caretaker-toggle').click();
  await expect(page.locator('#txt-caretaker-note')).toHaveValue('Historical draft');
  expect(mutations()).toEqual([]);
  await page.locator('#btn-save-note').click();
  await expect(page.locator('#system-dialog-confirm')).toBeVisible();
  await expect(page.locator('#system-dialog-confirm')).toHaveText('Overwrite note');
  expect(mutations()).toEqual([]);
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/caretaker-note' && request.method() === 'POST');
  await page.locator('#system-dialog-confirm').click();
  expect((await saved).postDataJSON()).toEqual({ date: '2026-11-01', note: 'Historical draft' });
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  expect(mutations()).toEqual([{ path: '/api/caretaker-note', method: 'POST' }]);
  // Escape, reopen, and save were trusted activity during the deferred reload; clearing the draft alone must not revive it.
  await page.clock.runFor(2000);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');
  expect(page.url()).toContain('keep=yes#note');
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
});
