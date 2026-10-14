const fs = require('fs');
const { expect, test } = require('./smoke-server-fixture');

const enclosure = { id: 'example-enclosure', name: 'Example enclosure', theme: 'treebark', has_sensors: false, has_camera: false };
const secondEnclosure = { ...enclosure, id: 'second-example-enclosure', name: 'Second enclosure' };
const reference = { id: 'example-room', name: 'Example room', role: 'reference', has_sensors: true, has_camera: false };
const sectionNames = ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'];
const labels = ['Targets', 'Schedules', 'Residents', 'Care profiles', 'Notes', 'Weights', 'Resident lengths', 'Sensors', 'Plants', 'Cleanup crew', 'Substrate'];
const markdown = '# Synthetic report\n\nEvery returned record stays in this exact download.\n';

function report(scope) {
  const residentSections = new Set(['residents', 'profiles', 'weights', 'lengths']);
  return {
    contract_version: 'keeper-report-v1', scope: { id: scope.id, name: scope.name, kind: scope.role === 'reference' ? 'reference' : 'enclosure' },
    period: { startDate: '2026-06-11', endDate: '2026-07-10', timezone: 'Etc/UTC', instantIso: '2026-07-10T12:00:00Z', finalDatePartial: true }, temperature_unit: 'c', markdown,
    sections: sectionNames.map((key, index) => ({ key, label: labels[index], state: scope.role === 'reference' && residentSections.has(key) ? 'not_applicable' : ['notes', 'targets'].includes(key) ? 'included' : key === 'sensors' ? 'partial' : 'empty', reason: null,
      records: key === 'targets' ? [{ temperature_day: { min_c: 22, max_c: 26 }, humidity_day: { min_pct: 50, max_pct: 75 }, temperature_basking: { min_c: 30, max_c: 32 } }] : key === 'notes' ? Array.from({ length: 35 }, (_, n) => ({ date: `record-${n}`, note: `Complete keeper record ${n}` })) : key === 'sensors' ? [{ series_id: 'room-air', name: 'Room air', recorded_label: 'room-air', purpose: null }] : [], markdown: '' })),
    changes: { climate: { status: 'available', reason: null, comparisons: [{ series_id: 'room-air', name: 'Air probe', metric: 'temp_c', unit: 'C', delta_unit: 'C', status: 'available', reason: null, continuity: 'continuous', comparable_complete_dates: 2, expected_complete_dates: 29,
      from: { date: '2026-06-11', value: 24, n: 10, supported_ms: 43200000, duration_ms: 86400000, coverage_pct: 50 }, to: { date: '2026-07-09', value: 24.04, n: 12, supported_ms: 64800000, duration_ms: 86400000, coverage_pct: 75 }, delta: 0.04 }] },
      reference: { status: 'unavailable', reason: 'not_configured', source_id: null, source_name: null, comparisons: [] },
      configuration: { status: 'available', reason: null, events: [{ timestamp: '2026-07-01T12:00:00Z', category: 'schedules', field: 'fans.schedule', action: 'update', old_value: null, new_value: 'Saved fan schedule', old_value_available: true, new_value_available: true }], provenance: { source: 'enclosure_change_log', retention_limit: 100, retained_count: 100, invalid_timestamp_count: 0, historic_completeness: 'unknown' } } },
    telemetry: { summary: { as_of: '2026-07-10T12:00:00Z', timezone: 'Etc/UTC', selected_days: 30, history_status: 'partial', latest_status: 'unavailable', probe_count: 1,
      windows: [{ window: { id: 'selected_30d', label: 'Selected 30-date window', available: true, start_at: '2026-06-11T00:00:00Z', end_at: '2026-07-10T12:00:00Z' }, schedule: { available: false, reason: 'no_saved_schedules' },
        probes: [{ series_id: 'room-air', name: 'Room air', recorded_label: 'room-air', purpose: null,
          metrics: { temp_c: { sample_count: 12, sample_stats: { min: 20.1, max: 28.2, mean: 24, median: 24, iqr: 2, count: 12 }, cadence: { available: true, cadence_ms: 172800000 }, duration: { available: true, coverage_pct: 75, known_duration_ms: 1911600000 } },
            humidity_pct: { sample_count: 0, sample_stats: { min: null, max: null, mean: null, median: null, iqr: null, count: 0 }, cadence: { available: false, reason: 'no_samples' }, duration: { available: false, reason: 'no_samples' } } } }] }] },
      details: { history: { status: 'partial' }, evidence: { windows: [{ window: { id: 'selected_30d' }, gaps: [{ reason: 'source_declared', count: 3 }] }] }, event_response: { states: ['report_truncated'], exclusions: { unfamiliar_code: 2 }, n: 4 } } }
  };
}

async function fixture(page, { failure = false, delayed = false } = {}) {
  const requests = [];
  const errors = [];
  let release;
  const pending = delayed ? new Promise(resolve => { release = resolve; }) : Promise.resolve();
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure.id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure.id, terrariums: [enclosure, secondEnclosure, reference] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/overview') return json({ scope: 'installation', checked_at: '2026-07-10T12:00:00Z', timezone: 'Etc/UTC', items: [enclosure, secondEnclosure].map(terrarium => ({ terrarium, sensors: { status: 'not_configured', probes: [] }, camera: { status: 'not_configured' }, targets: { status: 'empty' } })), next_cursor: null });
    if (url.pathname === '/api/reports/progress') return json({ status: 'generating', stage: 'acquisition', completed_units: 25, total_units: 100, unit: 'history_rows', action: 'Reading retained telemetry…' });
    if (url.pathname === '/api/reports') {
      requests.push(url);
      if (failure && requests.length === 1) return json({ error: 'Private source path must not be shown' }, 503);
      await pending;
      const scope = [enclosure, secondEnclosure, reference].find(item => item.id === url.searchParams.get('terrarium'));
      return scope ? json(report(scope)) : json({ code: 'SCOPE_UNAVAILABLE' }, 404);
    }
    return json({});
  });
  return { requests, errors, release };
}

for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 320, height: 740 }]]) {
  test(`Reports complete evidence, keyboard details and exact download at ${name}`, async ({ page }, testInfo) => {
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
    await expect(page.locator('#reports-details')).not.toHaveAttribute('open', '');
    await page.locator('#reports-details > summary').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-report-section="notes"] tbody tr')).toHaveCount(35);
    await expect(page.locator('[data-report-section="notes"]')).toContainText('Complete keeper record 34');
    await page.locator('#reports-details').evaluate(root => root.querySelectorAll('details').forEach(item => { item.open = true; }));
    await expect(page.locator('#reports-details-content')).toContainText('Unfamiliar code');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const downloadEvent = page.waitForEvent('download');
    await page.locator('#btn-download-report').click();
    const download = await downloadEvent;
    expect(fs.readFileSync(await download.path(), 'utf8')).toBe(markdown);
    expect(requests).toHaveLength(1);
    await page.locator('#reports-timeframe').selectOption('7');
    await expect(page.locator('#reports-result')).toBeHidden();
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

test('Reports delayed progress stays inside the card through blur, hidden state and background completion', async ({ page }) => {
  const { requests, errors, release } = await fixture(page, { delayed: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-progress')).toBeVisible();
  await expect(page.locator('#reports-progress-units')).toContainText('25 of 100 history rows');
  await expect(page.locator('#reports-status')).toBeHidden();
  expect(await page.locator('#reports-progress').evaluate(root => root.closest('#reports-form') !== null)).toBe(true);
  await page.evaluate(() => {
    window.dispatchEvent(new Event('blur'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(page.locator('#reports-error')).toBeHidden();
  release();
  await expect(page.locator('#reports-result')).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.locator('#reports-error')).toBeHidden();
  await expect(page.locator('#reports-progress')).toBeHidden();
  expect(requests).toHaveLength(1);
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
