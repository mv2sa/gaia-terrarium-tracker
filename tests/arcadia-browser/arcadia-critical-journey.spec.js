const { expect, test } = require('@playwright/test');

async function authenticate(page) {
  const status = await page.request.get('/api/auth/status');
  expect(status.ok()).toBeTruthy();
  if (!(await status.json()).configured) {
  const setup = await page.request.post('/api/auth/setup', {
    data: {
      setupToken: 'arcadia-browser-token',
      username: 'ArcadiaEvaluator',
      email: 'arcadia@example.com',
      password: 'long-enough-password',
      confirmPassword: 'long-enough-password'
    }
  });
  expect(setup.ok()).toBeTruthy();
  }
  const login = await page.request.post('/api/auth/login', {
    data: { email: 'arcadia@example.com', password: 'long-enough-password' }
  });
  expect(login.ok()).toBeTruthy();
}

async function openTab(page, tabId) {
  const button = page.locator(`.tab-btn[data-tab="${tabId}"]`);
  await button.click();
  await expect(page.locator(`#${tabId}`)).toHaveClass(/active/);
}

async function openSettingsSection(page, id) {
  const toggle = page.locator(`#${id} .settings-section-toggle`);
  await expect(toggle).toHaveAttribute('aria-expanded', /^(true|false)$/);
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

test('Arcadia provides a populated, writable, resettable dashboard without outbound dependencies', async ({ page }) => {
  const browserErrors = [];
  const experimentalRequests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/experimental-features') experimentalRequests.push(request.method());
  });
  page.on('console', message => {
    if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`);
  });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));
  page.on('response', async response => {
    if (response.status() >= 400) browserErrors.push(`response: ${response.status()} ${response.url()} ${await response.text().catch(() => '')}`);
  });
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));

  await authenticate(page);
  const provision = await page.request.post('/api/demo/provision');
  expect(provision.status()).toBe(201);
  const workspace = await provision.json();
  expect(workspace).toMatchObject({
    terrariumId: 'demo-arcadia',
    anchorDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
  });
  const registry = await page.request.get('/api/terrariums');
  expect(registry.ok()).toBeTruthy();
  expect((await registry.json()).terrariums).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'demo-arcadia', name: 'Arcadia' })
  ]));
  const baseline = await page.request.get('/api/baseline?terrarium=demo-arcadia');
  expect(baseline.ok()).toBeTruthy();
  expect(await baseline.json()).toMatchObject({
    outcome: 'active',
    // EV-01B: pre-serve activation canonically migrates every baseline to occupancy schema v2
    // (lifecycle history/namespace fields), never v1, even for a freshly demo-provisioned Arcadia.
    data: { schema_version: 2, primary_resident_id: expect.any(String) },
    context: { context_epoch: expect.stringMatching(/^[a-f0-9]{64}$/) }
  });

  await page.goto(`/?terrarium=demo-arcadia&date=${workspace.anchorDate}`, { waitUntil: 'networkidle' });
  await expect(page.locator('#demo-mode-ribbon')).toBeVisible();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Arcadia');
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  await expect(page.locator('#overview-grid .overview-card')).toContainText('Arcadia');
  await expect(page.locator('#date-select')).toBeHidden();
  await expect(page.locator('#report-content, #vision-review-panel')).toHaveCount(0);

  const reportRequests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/reports' && request.method() === 'POST') reportRequests.push(request.url());
  });
  const scopedReportsLink = page.locator('#overview-grid a[data-scoped-view="tab-reports"][data-terrarium="demo-arcadia"]').first();
  await expect(scopedReportsLink).toBeVisible();
  await scopedReportsLink.click();
  await expect(page.locator('#tab-reports')).toHaveClass(/active/);
  await expect(page.locator('#reports-form')).toBeVisible();
  await expect.poll(() => page.evaluate(() => new URLSearchParams(location.search).get('terrarium'))).toBe('demo-arcadia');
  await expect.poll(() => page.evaluate(() => new URLSearchParams(location.search).has('reportScope'))).toBe(false);
  expect(reportRequests).toEqual([]);
  await page.goBack();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  await expect.poll(() => page.evaluate(() => new URLSearchParams(location.search).has('reportScope'))).toBe(false);

  await openTab(page, 'tab-timeline');
  await expect(page.locator('#timeline-list .timeline-entry-camera').first()).toBeVisible();
  const demoImage = page.locator('#timeline-list .timeline-entry-camera img').first();
  await expect(demoImage).toBeVisible();
  await expect.poll(() => demoImage.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);

  const cameraFilter = page.locator('[data-timeline-type="camera"]');
  const noteFilter = page.locator('[data-timeline-type="note"]');
  const uploadFilter = page.locator('[data-timeline-type="upload"]');
  await expect(cameraFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(noteFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(uploadFilter).toHaveAttribute('aria-pressed', 'true');
  await cameraFilter.click();
  await expect(cameraFilter).toHaveAttribute('aria-pressed', 'false');
  await expect(noteFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(uploadFilter).toHaveAttribute('aria-pressed', 'true');
  await noteFilter.click();
  await expect(noteFilter).toHaveAttribute('aria-pressed', 'false');
  await expect(cameraFilter).toHaveAttribute('aria-pressed', 'false');
  await expect(uploadFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#timeline-list .timeline-entry-upload').first()).toBeVisible();
  await expect(page.locator('#timeline-list .timeline-entry-camera, #timeline-list .timeline-entry-note')).toHaveCount(0);

  await openTab(page, 'tab-trends');
  await expect(page.locator('#sensor-trends-card')).toBeVisible();
  expect(await page.locator('#chart-sensor-temp').evaluate(canvas => canvas.width)).toBeGreaterThan(0);
  await expect(page.locator('#diagnostics-card, #observation-trends-group')).toHaveCount(0);
  await page.locator('#trend-export-format').selectOption('json');
  const exportEvent = page.waitForEvent('download');
  await page.locator('#trend-download').click();
  const exported = await exportEvent;
  const trends = JSON.parse(require('fs').readFileSync(await exported.path(), 'utf8'));
  expect(trends).toMatchObject({ terrarium_id: workspace.terrariumId, schema: 'gaia-sensor-trends', version: 1,
    telemetry: { metadata: { source_policy: 'demo_session_cache', ambient_available: false } } });
  expect(trends.telemetry.metadata.usable_rows).toBeGreaterThan(0);

  await openTab(page, 'tab-settings');
  await page.locator('#settings-subpage-chip-residents-care').click();
  await expect(page.locator('#resident-roster [data-resident-field="name"]')).toHaveValue('Godofredo');
  await expect(page.locator('#resident-roster [data-resident-field="species"]')).toHaveValue('Abronia graminea');
  await page.locator('#settings-subpage-chip-data-support').click();
  await expect(page.locator('#data-protection-section')).toBeHidden();
  await openSettingsSection(page, 'support-diagnostics-section');
  await expect(page.locator('#data-protection-demo-unavailable')).toBeHidden();
  await expect(page.locator('#support-diagnostics-demo-unavailable')).toBeVisible();
  await expect(page.locator('#data-protection-live-controls')).toBeHidden();
  await page.locator('#settings-subpage-chip-setup-hardware').click();
  await expect(page.locator('#experimental-features-section')).toBeHidden();
  await expect(page.locator('#experimental-keeper-ai-enabled')).not.toBeChecked();
  await expect(page.locator('#experimental-blue-whale-enabled')).not.toBeChecked();
  await openSettingsSection(page, 'manage-terrariums-section');
  await expect(page.locator('#manage-terrariums-demo-unavailable')).toBeVisible();
  await expect(page.locator('#manage-terrariums-live-controls')).toBeHidden();

  const mutation = await page.request.post(`/api/caretaker-note?terrarium=demo-arcadia`, {
    data: { date: workspace.anchorDate, note: 'Arcadia browser reset marker.' }
  });
  expect(mutation.ok()).toBeTruthy();
  const mutated = await page.request.get(`/api/observations?terrarium=demo-arcadia&date=${workspace.anchorDate}`);
  expect((await mutated.json()).some(entry => entry.note === 'Arcadia browser reset marker.')).toBeTruthy();

  await page.locator('#btn-reset-demo-mode').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#btn-reset-demo-mode')).toHaveText('Reset Demo');
  const reset = await page.request.get(`/api/observations?terrarium=demo-arcadia&date=${workspace.anchorDate}`);
  expect((await reset.json()).some(entry => entry.note === 'Arcadia browser reset marker.')).toBeFalsy();
  expect(experimentalRequests).toEqual([]);
  expect(browserErrors).toEqual([]);
});
