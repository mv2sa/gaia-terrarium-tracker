const { expect, test, themes, fixture } = require('./feedback-fixture');

for (const viewport of [{ width: 320, height: 720 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 1440, height: 900 }]) {
  test(`feedback mean selection shared Settings, missing probes and fleet unavailable checklist ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const theme = themes[[320, 390, 768, 844, 1440].indexOf(viewport.width) % themes.length];
    const controls = await fixture(page, theme);
    await page.route('**/api/onboarding-checklist?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ scope: 'fleet', summary: { total: 1, complete: 0, status: 'in_progress' }, items: [{ id: 'sensors', label: 'Example sensors', complete: false, status: 'needs_review', check_state: 'unavailable', review_state: 'unavailable', review_label: 'Check unavailable', action: 'Retry the sensor check.' }] }) }));
    await page.goto('/?tab=tab-settings&section=dashboard-config-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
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
    await page.route('**/api/overview?**', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ timezone: 'UTC', items: [{ terrarium: { id: 'example-treebark', name: 'Example treebark', theme: 'treebark' }, sensors: { status: 'available', probes: [{ recorded_label: 'upper', label: 'Upper ledge', temperature_c: 28, humidity_pct: 60 }, { recorded_label: 'lower', label: 'Lower shelter', temperature_c: 20 }], overview: { mode: 'mean', status: 'partial', mean: { temperature_c: 24, humidity_pct: 60, temperature: { count: 2, expected: 2, min: 20, max: 28, min_probe: { terrarium: 'example-treebark', label: 'lower' }, max_probe: { terrarium: 'example-treebark', label: 'upper' }, status: 'available' }, humidity: { count: 1, expected: 2, min: 60, max: 60, min_probe: { label: 'upper' }, max_probe: { label: 'upper' }, status: 'partial' }, excluded: [{ label: 'lower', metric: 'humidity', reason: 'missing' }] } } }, camera: { status: 'not_configured' } }] }) }));
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#system-dialog-modal')).toBeHidden();
    await expect(page.locator('.overview-mean-metric').first()).toContainText('24°C');
    await expect(page.locator('.overview-mean-metric').first()).toContainText('20°C (lower) – 28°C (upper)');
    await expect(page.locator('.overview-mean-metric').nth(1)).toContainText('1 of 2');
    await expect(page.locator('#onboarding-checklist-context')).toHaveText('Setup tasks across enclosures');
    await expect(page.locator('#onboarding-checklist-summary')).toHaveText('0/1 complete · 1 check unavailable');
    await expect(page.locator('.onboarding-checklist-item .setup-check-badge')).toHaveClass(/info/);
    await page.locator('.overview-probe-disclosure summary').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.overview-probe-disclosure')).toContainText('Lower shelter');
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
  test(`feedback themed photo details and clock controls ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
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
      await expect(card.locator('.photo-details p').first()).toBeHidden();
    }
    expect(new Set(colors).size).toBe(4);
    await expect(page.locator('.overview-card.theme-savannah .overview-camera > .evidence-meta')).toHaveText('Older source time');
    const details = page.locator('.overview-card').first().locator('.photo-details summary');
    await details.focus(); await page.keyboard.press('Enter');
    await expect(details).toBeFocused();
    await expect(page.locator('.overview-card').first().locator('.photo-details')).toContainText('File modified, not capture time');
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
  await page.clock.fastForward(14400001);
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
  await page.clock.fastForward(2 * 60 * 60 * 1000 + 1);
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
  await page.clock.fastForward(14400001);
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
  expect(mutations()).toEqual([]);
  const saved = page.waitForRequest(request => new URL(request.url()).pathname === '/api/caretaker-note' && request.method() === 'POST');
  await page.locator('#system-dialog-confirm').click();
  expect((await saved).postDataJSON()).toEqual({ date: '2026-11-01', note: 'Historical draft' });
  await expect(page.locator('#caretaker-modal')).toBeHidden();
  expect(mutations()).toEqual([{ path: '/api/caretaker-note', method: 'POST' }]);
  const navigation = page.waitForEvent('load');
  await page.clock.runFor(2000);
  await navigation;
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
  expect(page.url()).toContain('keep=yes#note');
  await expect(page.locator('#idle-refresh-status')).toHaveCount(0);
});
