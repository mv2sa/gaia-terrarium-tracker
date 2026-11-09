const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');
const {
  enclosure,
  secondEnclosure,
  markdown,
  expectReadableReportsLayout,
  fixture
} = require('./helpers/reports-fixture');

for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 320, height: 740 }]]) {
  test(`Reports concise summary, keyboard disclosures and complete exact download at ${name}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    const { requests, errors } = await fixture(page);
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}&date=2026-07-10`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#date-select')).toBeHidden();
    await expect(page.locator('#date-select')).toHaveValue('2026-07-10');
    expect(new URL(page.url()).searchParams.get('date')).toBe('2026-07-10');
    await expect(page.locator('#reports-enclosure-name')).toHaveText(enclosure.name);
    await expect(page.locator('#reports-scope')).toHaveCount(0);
    expect(requests).toHaveLength(0);
    await expect(page.locator('.sidebar-nav .nav-label')).toHaveText(['Overview', 'Timeline', 'Trends', 'Reports', 'Settings']);
    expect(new URL(page.url()).searchParams.get('terrarium')).toBe(enclosure.id);
    expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
    await page.locator('#btn-generate-report').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#reports-result')).toBeVisible();
    expect(requests).toHaveLength(1);
    await expect(page.locator('#reports-summary')).toContainText('20.1 °C');
    await expect(page.locator('#reports-summary')).toContainText('75%');
    await expect(page.locator('#reports-summary')).toContainText('What changed');
    await expect(page.locator('#reports-summary')).toContainText('+<0.1 °C');
    await expect(page.locator('#reports-summary')).toContainText('50% coverage');
    await expect(page.locator('#reports-summary')).toContainText('2026-07-09');
    await expect(page.locator('#reports-summary')).not.toContainText('Schedule-aligned evidence');
    await expect(page.locator('[data-report-target]')).toHaveCount(3);
    await expect(page.locator('[data-report-target="night"]')).toContainText('Not configured');
    await expect(page.locator('[data-report-target="basking"]')).not.toContainText('Relative humidity');
    await expect(page.locator('.reports-targets table')).toHaveCount(0);
    await expect(page.locator('#reports-metadata')).toContainText(enclosure.name);
    await expect(page.locator('.reports-safety')).toHaveText('Monitoring support, not veterinary advice.');
    await page.locator('.reports-targets .reports-info > summary').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.reports-targets .reports-info')).toHaveAttribute('open', '');
    expect(await page.locator('.reports-targets').evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath(`reports-summary-${name}.png`), fullPage: true, animations: 'disabled' });
    await expect(page.locator('#reports-details, #reports-details-content, #reports-markdown, .reports-section-inventory, .reports-saved-change')).toHaveCount(0);
    await expect(page.locator('#reports-summary')).not.toContainText('Saved configuration changes');
    await expect(page.locator('#reports-metadata')).toContainText('Saved snapshot');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const downloadEvent = page.waitForEvent('download');
    await page.locator('#btn-download-report').click();
    const download = await downloadEvent;
    expect(fs.readFileSync(await download.path(), 'utf8')).toBe(markdown);
    expect(requests).toHaveLength(1);
    await page.locator('#reports-timeframe').selectOption('7');
    await expect(page.locator('#reports-result')).toBeVisible();
    await expect(page.locator('#reports-status')).toContainText('snapshot shown has not changed');
    await expect(page.locator('#reports-metadata')).toContainText('2026-06-11 – 2026-07-10');
    expect(requests).toHaveLength(1);
    expect(errors).toEqual([]);
  });
}

test('Reports scoped Overview shortcut, recoverable failure and unknown deep link', async ({ page }) => {
  const { requests, errors } = await fixture(page, { failure: true });
  await page.goto('/?tab=tab-overview');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator(`[data-scoped-view="tab-reports"][data-terrarium="${secondEnclosure.id}"]`).click();
  await expect(page.locator('#tab-reports-heading')).toBeFocused();
  await expect(page.locator('#date-select')).toBeHidden();
  expect(requests).toHaveLength(0);
  await expect(page.locator('#reports-enclosure-name')).toHaveText(secondEnclosure.name);
  expect(new URL(page.url()).searchParams.get('terrarium')).toBe(secondEnclosure.id);
  expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-error')).toBeVisible();
  await expect(page.locator('#reports-error')).not.toContainText('Private source path');
  await page.getByRole('button', { name: 'Retry report', exact: true }).click();
  await expect(page.locator('#reports-result')).toBeVisible();
  expect(requests).toHaveLength(2);
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}&reportScope=unknown-explicit`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-scope-blocked')).toBeVisible();
  await expect(page.locator('#reports-scope-message')).toContainText('unknown-explicit');
  await expect(page.locator('#date-select')).toBeHidden();
  await expect(page.locator('#btn-generate-report')).toBeDisabled();
  expect(requests).toHaveLength(2);
  await page.locator('#btn-resolve-report-scope').click();
  await expect(page.locator('#btn-generate-report')).toBeEnabled();
  await expect(page.locator('#reports-scope-blocked')).toBeHidden();
  expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
  expect(requests).toHaveLength(2);
  expect(errors).toEqual([]);
});

test('Saved Reports restore across refresh, keep draft controls separate and survive failed regeneration', async ({ page }) => {
  const { requests, latestRequests, errors } = await fixture(page, { saved: true, failure: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-result')).toBeVisible();
  expect(requests).toHaveLength(0);
  await expect(page.locator('#reports-metadata')).toContainText('Saved snapshot · 2026-07-10T12:00:01Z. Not live data.');
  await page.locator('#reports-timeframe').selectOption('7');
  await expect(page.locator('#reports-metadata')).toContainText('2026-06-11 – 2026-07-10');
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-error')).toContainText('This attempt did not replace the saved report');
  await expect(page.locator('#reports-error')).not.toContainText('Private source path');
  await expect(page.locator('#reports-result')).toBeVisible();
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#btn-download-report').click();
  expect(fs.readFileSync(await (await downloadEvent).path(), 'utf8')).toBe(markdown);
  expect(requests).toHaveLength(1);
  await page.reload();
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-result')).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(latestRequests.length).toBeGreaterThanOrEqual(2);
  await page.locator('#btn-reload-report').click();
  await expect(page.locator('#reports-snapshot-status')).toContainText('Latest saved snapshot loaded');
  expect(requests).toHaveLength(1);
  expect(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('# Synthetic report')))).toBe(false);
  expect(errors).toEqual([]);
});

test('Reports at 320px with 200% text retain all selections, keyboard download and no page overflow', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const { requests, errors } = await fixture(page, { saved: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-result')).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
   await expect(page.locator('#reports-sections input[type="checkbox"]')).toHaveCount(11);
   await expect(page.locator('#reports-sections-disclosure')).not.toHaveAttribute('open');
   await page.locator('#reports-sections-disclosure > summary').focus();
   await page.keyboard.press('Enter');
   await expect(page.locator('#reports-sections-disclosure')).toHaveAttribute('open', '');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectReadableReportsLayout(page);
  await page.locator('#btn-download-report').focus();
  const downloadEvent = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  expect(fs.readFileSync(await (await downloadEvent).path(), 'utf8')).toBe(markdown);
  expect(requests).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('Header switching cancels stale Reports and Back/Forward restores enclosure context without generation', async ({ page }) => {
  const { requests, errors, release } = await fixture(page, { delayed: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}&date=2026-07-10`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-progress')).toBeVisible();
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator(`[data-terrarium-id="${secondEnclosure.id}"]`).click();
  await expect(page.locator('#reports-enclosure-name')).toHaveText(secondEnclosure.name);
  await expect(page.locator('#reports-progress')).toBeHidden();
  release();
  await expect(page.locator('#reports-result')).toBeHidden();
  await expect(page.locator('#reports-error')).toBeHidden();
  await page.goBack();
  await expect(page.locator('#reports-enclosure-name')).toHaveText(enclosure.name);
  await page.goForward();
  await expect(page.locator('#reports-enclosure-name')).toHaveText(secondEnclosure.name);
  expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
  expect(requests).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('Integrated Reports POST saves once and real latest restores the exact download across browser refresh', async ({ page }, info) => {
  // Canonical synthetic occupancy in the worker's private sandbox, matching dashboard-smoke.
  // Every report/latest response below comes from the real server; none is fulfilled or replaced.
  const scope = { id: 'reports-browser-habitat', name: 'Synthetic report habitat', species: 'Synthetic species',
    resident: 'Example resident', theme: 'wetlands', has_camera: false, has_sensors: false };
  const notesDir = getSmokeNotesDir();
  const registryFile = path.join(notesDir, 'terrariums.json');
  const registry = fs.existsSync(registryFile) ? JSON.parse(fs.readFileSync(registryFile, 'utf8')) : { terrariums: [] };
  fs.mkdirSync(path.join(notesDir, scope.id, 'observations'), { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify({ ...registry, default_terrarium: registry.default_terrarium || scope.id,
    terrariums: [...registry.terrariums.filter(item => item.id !== scope.id), scope] }));
  const resident = { id: 'report-example-resident', name: scope.resident, species: scope.species,
    gender: 'unknown_unsexed', gender_confirmed: false, active: true };
  const authority = migrateLegacyOccupancy({ baseline: { resident, residents: [resident], primary_resident_id: resident.id,
    care_profiles: [], care_sheet: '', general_instructions: '',
    enclosure: { dimensions: '', door: '', camera: '', camera_location: 'unknown' },
    soil: { leaf_litter: '', deep_soil: '', drainage: '' },
    environment_targets: { temperature_day: { min_c: 22, max_c: 26 }, humidity_day: { min_pct: 50, max_pct: 75 } },
    schedules: { main_lights: [], uvb_lights: { bulb: '', last_changed_date: '', timer: [] }, fogger: [], mist_king: [], ventilation: { fans: '', airflow: '', timer: [] } },
    cleanup_crew: { springtails: [], isopods: [], other: [] }, plants: { background: [], cork_mounted: [], ground: [] }
  }, installationTimezone: 'Etc/UTC', migrationInstant: '2020-01-01T00:00:00.000Z' });
  fs.writeFileSync(path.join(notesDir, scope.id, 'enclosure_baseline.json'), JSON.stringify(authority));
  const baseline = await page.request.get(`/api/baseline?terrarium=${scope.id}`);
  expect(baseline.ok(), await baseline.text()).toBe(true);
  expect(await baseline.json()).toMatchObject({ outcome: 'active' });
  const today = new Date().toISOString().slice(0, 10);
  const note = 'Synthetic keeper note retained in the complete Markdown download.';
  const savedNote = await page.request.post(`/api/caretaker-note?terrarium=${scope.id}`, { data: { date: today, note } });
  expect(savedNote.ok(), await savedNote.text()).toBe(true);
  const browserErrors = [];
  const generations = [];
  page.on('pageerror', error => browserErrors.push(error.message));
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/reports' && request.method() === 'POST') generations.push(request.url());
  });
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-snapshot-status')).toContainText('No saved report');
  expect(generations).toHaveLength(0);
  await page.locator('#reports-timeframe').selectOption('3');
  const generationResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/reports' && response.request().method() === 'POST');
  await page.locator('#btn-generate-report').click();
  const response = await generationResponse;
  const generatedUrl = new URL(response.url());
  expect(response.status(), `${response.request().method()} ${generatedUrl.pathname}${generatedUrl.search}`).toBe(200);
  const receipt = await response.json();
  expect(receipt.report_id, 'The real POST must return the admitted request identity before the browser can confirm success')
    .toBe(generatedUrl.searchParams.get('reportId'));
  await expect(page.locator('#reports-result')).toBeVisible();
  const persisted = await page.request.get(`/api/reports/latest?terrarium=${scope.id}`);
  expect(persisted.ok(), await persisted.text()).toBe(true);
  const completed = await persisted.json();
  expect(completed).toMatchObject({ contract_version: 'keeper-report-latest-v1', status: 'saved',
    scope: { id: scope.id, kind: 'enclosure' }, report: { contract_version: 'keeper-report-v1', scope: { name: scope.name } } });
  expect(completed.report.sections).toHaveLength(11);
  expect(completed.report.markdown).toContain(note);
  await expect(page.locator('#reports-result')).toBeVisible();
  await expect(page.locator('#reports-error')).toBeHidden();
  await expect(page.locator('#reports-metadata')).toContainText(completed.saved_at);
  await expect(page.locator('#reports-details, #reports-markdown, .reports-section-inventory, .reports-saved-change')).toHaveCount(0);
  const firstDownload = page.waitForEvent('download');
  await page.locator('#btn-download-report').click();
  expect(fs.readFileSync(await (await firstDownload).path(), 'utf8')).toBe(completed.report.markdown);
  const latest = await page.request.get(`/api/reports/latest?terrarium=${scope.id}`);
  expect(latest.ok(), await latest.text()).toBe(true);
  expect(await latest.json()).toEqual(completed);
  await page.reload();
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-snapshot-status')).toContainText('Latest saved snapshot loaded');
  await expect(page.locator('#reports-result')).toBeVisible();
  await expect(page.locator('#reports-metadata')).toContainText(completed.report.period.instantIso);
  expect(generations).toHaveLength(1);
  await page.locator('#reports-timeframe').selectOption('7');
  await expect(page.locator('#reports-status')).toContainText('snapshot shown has not changed');
  const secondDownload = page.waitForEvent('download');
  await page.locator('#btn-download-report').focus();
  await page.keyboard.press('Enter');
  expect(fs.readFileSync(await (await secondDownload).path(), 'utf8')).toBe(completed.report.markdown);
  for (const [name, width, textSize] of [['desktop', 1280, '100%'], ['mobile', 320, '100%'], ['mobile-200', 320, '200%']]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, textSize);
    await page.emulateMedia({ reducedMotion: 'reduce' });
     await expect(page.locator('#reports-sections input')).toHaveCount(11);
     if (!await page.locator('#reports-sections-disclosure').evaluate(details => details.open)) await page.locator('#reports-sections-disclosure > summary').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expectReadableReportsLayout(page);
    await page.mouse.move(0, 0);
    await page.evaluate(async () => {
      document.activeElement?.blur();
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.screenshot({ path: info.outputPath(`reports-integrated-${name}.png`), fullPage: true, animations: 'disabled' });
  }
  expect(generations).toHaveLength(1);
  expect(browserErrors).toEqual([]);
});
