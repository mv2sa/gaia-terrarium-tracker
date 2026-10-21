const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { migrateLegacyOccupancy } = require('../../lib/occupancy-authority');

const enclosure = { id: 'example-enclosure', name: 'Example enclosure', theme: 'treebark', has_sensors: false, has_camera: false };
const secondEnclosure = { ...enclosure, id: 'second-example-enclosure', name: 'Second enclosure' };
const reference = { id: 'example-room', name: 'Example room', role: 'reference', has_sensors: true, has_camera: false };
const sectionNames = ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'];
const labels = ['Targets', 'Schedules', 'Residents', 'Care profiles', 'Notes', 'Weights', 'Resident lengths', 'Sensors', 'Plants', 'Cleanup crew', 'Substrate'];
const markdown = '# Synthetic report\n\nEvery returned record stays in this exact download.\n\n'
  + sectionNames.map(key => `## ${key}\n`).join('\n')
  + Array.from({ length: 35 }, (_, n) => `Complete keeper record ${n}\n`).join('')
  + '\nSaved fan schedule\nUnfamiliar code: 2\n';

const snapshot = (data, reportId) => ({ contract_version: 'keeper-report-latest-v1', scope: { id: data.scope.id, kind: data.scope.kind },
  status: 'saved', saved_at: '2026-07-10T12:00:01Z', report: data, ...(reportId ? { report_id: reportId } : {}) });
const absent = id => ({ contract_version: 'keeper-report-latest-v1', scope: { id, kind: 'enclosure' }, status: 'absent', saved_at: null, report: null });

async function expectReadableReportsLayout(page) {
  const layout = await page.evaluate(() => {
    const choicesWithinCells = [...document.querySelectorAll('.reports-section-choices .form-check')].every(label => {
      const bounds = label.getBoundingClientRect();
      const texts = document.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      for (let text = texts.nextNode(); text; text = texts.nextNode()) {
        if (!text.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        if ([...range.getClientRects()].some(rect => rect.left < bounds.left - 1 || rect.right > bounds.right + 1)) return false;
      }
      return true;
    });
    const configuredWordsWhole = [...document.querySelectorAll('.reports-summary-values dd')]
      .filter(value => value.textContent === 'Not configured').every(value => {
        const range = document.createRange();
        range.setStart(value.firstChild, 4);
        range.setEnd(value.firstChild, value.textContent.length);
        return range.getClientRects().length === 1;
      });
    return { choicesWithinCells, configuredWordsWhole, noPageOverflow: document.documentElement.scrollWidth <= innerWidth };
  });
  expect(layout).toEqual({ choicesWithinCells: true, configuredWordsWhole: true, noPageOverflow: true });
}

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

async function fixture(page, { failure = false, delayed = false, saved = false, failureCode = 'REPORT_SAVE_FAILED',
  failureStatus = 503, progressAction = 'Reading retained telemetry…', progressPct = 10, transportDrop, holdAfterUncertain = false, holdProgress = false } = {}) {
  const requests = [];
  const latestRequests = [];
  const progressRequests = [];
  const latestResponses = [];
  const snapshots = new Map(saved ? [[enclosure.id, snapshot(report(enclosure))]] : []);
  const attempts = new Map();
  const errors = [];
  let release;
  let latestFailure = false;
  let holdArmed = false;
  let holdStarted = false;
  let releaseHold = null;
  let releaseProgress;
  const progressGate = holdProgress ? new Promise(resolve => { releaseProgress = resolve; }) : null;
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
    if (url.pathname === '/api/reports/latest') {
      latestRequests.push(url);
      if (holdAfterUncertain && holdArmed) {
        holdArmed = false;
        holdStarted = true;
        await new Promise(resolve => { releaseHold = resolve; });
      }
      if (latestFailure) {
        const response = await json({ error: '/private/saved-report', code: 'REPORT_LATEST_UNAVAILABLE' }, 503);
        latestResponses.push({ status: 503, failed: true });
        return response;
      }
      const id = url.searchParams.get('terrarium');
      const response = await json(snapshots.get(id) || absent(id));
      latestResponses.push({ status: 200, failed: false });
      return response;
    }
    if (url.pathname === '/api/reports/progress') {
      progressRequests.push(url);
      if (progressGate) await progressGate;
      const id = url.searchParams.get('reportId');
      const attempt = attempts.get(id);
      const scopeId = url.searchParams.get('terrarium');
      return json({ contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' }, report_id: id,
        status: 'unknown', ...(attempt?.scopeId === scopeId ? attempt : {}), pct: progressPct, stage: 'acquisition',
        completed_units: 25, total_units: 100, unit: 'history_rows', action: progressAction });
    }
    if (url.pathname === '/api/reports') {
      requests.push(url);
      expect(route.request().method()).toBe('POST');
      const id = url.searchParams.get('reportId');
      const attempt = { status: 'generating', scopeId: url.searchParams.get('terrarium') };
      attempts.set(id, attempt);
      await pending;
      if (failure && requests.length === 1) {
        attempt.status = failureCode === 'FUTURE_REPORT_FAILURE' ? 'uncertain' : 'failed';
        attempt.code = failureCode;
        if (attempt.status === 'uncertain') holdArmed = holdAfterUncertain;
        return json({ error: 'Private source path must not be shown', code: failureCode }, failureStatus);
      }
      if (transportDrop === 'before-save') { attempt.status = 'unknown'; return route.abort('connectionreset'); }
      const scope = [enclosure, secondEnclosure, reference].find(item => item.id === url.searchParams.get('terrarium'));
      if (!scope) return json({ code: 'SCOPE_UNAVAILABLE' }, 404);
      const generated = snapshot(report(scope), id);
      snapshots.set(scope.id, generated);
      attempt.status = 'saved';
      if (transportDrop === 'after-save') return route.abort('connectionreset');
      return json(generated);
    }
    return json({});
  });
  const completed = failed => latestResponses.filter(entry => entry.failed === failed).length;
  return { requests, latestRequests, progressRequests, latestResponses, errors, release, releaseProgress, snapshots,
    setLatestFailure: value => { latestFailure = value; },
    completedLatestSuccess: () => completed(false),
    completedLatestFailure: () => completed(true),
    holdStarted: () => holdStarted,
    releaseLatestHold: () => { releaseHold?.(); releaseHold = null; } };
}

async function waitForCompletedLatest(state, kind, previous) {
  const completed = kind === 'success' ? state.completedLatestSuccess : state.completedLatestFailure;
  await expect.poll(() => completed()).toBeGreaterThan(previous);
}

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
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expectReadableReportsLayout(page);
  await page.locator('#btn-download-report').focus();
  const downloadEvent = page.waitForEvent('download');
  await page.keyboard.press('Enter');
  expect(fs.readFileSync(await (await downloadEvent).path(), 'utf8')).toBe(markdown);
  expect(requests).toHaveLength(0);
  expect(errors).toEqual([]);
});

test('Reports delayed progress stays inside the card through blur, hidden state and background completion', async ({ page }) => {
  const { requests, errors, release } = await fixture(page, { delayed: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-progress')).toBeVisible();
  await page.setViewportSize({ width: 320, height: 900 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(page.locator('#reports-progress-units')).toContainText('25 of 100 history rows');
  await expect(page.locator('#reports-progress-percent')).toHaveText('Estimated 10%');
  await expect(page.locator('#reports-progress-bar')).toHaveAttribute('aria-valuenow', '10');
  await expect(page.locator('#reports-status')).toBeHidden();
  expect(await page.locator('#reports-progress').evaluate(root => root.closest('#reports-form') !== null)).toBe(true);
  const labelWidth = (await page.locator('#reports-progress-message').boundingBox()).width;
  expect(labelWidth / (await page.locator('#reports-progress-bar').boundingBox()).width).toBeGreaterThan(0.6);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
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

for (const [name, width, textSize] of [['desktop', 1280, '100%'], ['mobile large text', 320, '200%']]) {
  test(`Reports unknown result requires a saved-report check and preserves the exact download at ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const state = await fixture(page, { saved: true, delayed: true, failure: true, failureCode: 'FUTURE_REPORT_FAILURE',
      progressPct: 64, progressAction: 'Reference acquisition through 2026-07-09' });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#reports-result')).toBeVisible();
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, textSize);
    const metadata = await page.locator('#reports-metadata').textContent();
    // Hydration completed its latest read; record the successful baseline before generation.
    const latestSuccessBaseline = state.completedLatestSuccess();
    expect(latestSuccessBaseline).toBeGreaterThan(0);
    await page.locator('#reports-timeframe').selectOption('90');
    await page.locator('#btn-generate-report').click();
    await expect(page.locator('#reports-progress-percent')).toHaveText('Estimated 64%');
    await expect(page.locator('#reports-progress-stage')).toHaveText('Reference acquisition through 2026-07-09');
    state.release();
    await expect(page.locator('#reports-error')).toContainText('could not be confirmed');
    await expect(page.locator('#reports-error')).toContainText('may have been saved');
    await expect(page.locator('#reports-error')).not.toContainText(/Private|FUTURE_REPORT_FAILURE|not replace|Reference acquisition/);
    await expect(page.locator('#reports-status')).toBeHidden();
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    await page.locator('#chk-report-notes').uncheck();
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    expect(await page.locator('#reports-metadata').textContent()).toBe(metadata);
    const downloadEvent = page.waitForEvent('download');
    await page.locator('#btn-download-report').click();
    expect(fs.readFileSync(await (await downloadEvent).path(), 'utf8')).toBe(markdown);
    expect(state.requests).toHaveLength(1);
    const check = page.getByRole('button', { name: 'Check saved report', exact: true });
    // The uncertain POST leaves a bounded background GET loop. Wait for a completed successful
    // latest read (recorded after fulfillment) so reconcile returns false and the loop stops.
    await waitForCompletedLatest(state, 'success', latestSuccessBaseline);
    await expect(check).toBeEnabled();
    await expect(page.locator('#reports-snapshot-status')).toContainText('earlier request is still unconfirmed');
    state.setLatestFailure(true);
    // With the background loop settled, the control stays enabled and focused for a real Enter.
    await expect(check).toBeEnabled();
    await check.focus();
    await expect(check).toBeFocused();
    const latestArrivalsBeforeFailure = state.latestRequests.length;
    const failedCompletionsBeforeCheck = state.completedLatestFailure();
    await page.keyboard.press('Enter');
    await expect(page.locator('#reports-snapshot-status')).toContainText('earlier request is still unconfirmed');
    await waitForCompletedLatest(state, 'failure', failedCompletionsBeforeCheck);
    expect(state.latestResponses.at(-1)).toEqual({ status: 503, failed: true });
    expect(state.latestRequests.length).toBe(latestArrivalsBeforeFailure + 1);
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    await expect(check).toBeEnabled();
    expect(state.requests).toHaveLength(1);
    await expectReadableReportsLayout(page);
    // Let the observation loop settle on a NEW successful background read before the second check.
    const successBeforeFlagChange = state.completedLatestSuccess();
    state.setLatestFailure(false);
    await waitForCompletedLatest(state, 'success', successBeforeFlagChange);
    await expect(check).toBeEnabled();
    await expect(page.locator('#reports-snapshot-status')).toContainText('earlier request is still unconfirmed');
    const latestArrivalsBeforeManual = state.latestRequests.length;
    const successCompletionsBeforeManual = state.completedLatestSuccess();
    await check.focus();
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#reports-snapshot-status')).toContainText('earlier request is still unconfirmed');
    await waitForCompletedLatest(state, 'success', successCompletionsBeforeManual);
    expect(state.latestRequests.length).toBe(latestArrivalsBeforeManual + 1);
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    await page.locator('#reports-recovery-ack').check();
    await expect(page.locator('#btn-generate-report')).toHaveText('Generate another report…');
    await expect(page.locator('#btn-generate-report')).toBeEnabled();
    expect(state.requests).toHaveLength(1);
    expect(await page.locator('#reports-metadata').textContent()).toBe(metadata);
    await page.locator('#btn-generate-report').click();
    await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
    expect(state.requests).toHaveLength(2);
    expect(state.errors).toEqual([]);
  });
}

test('Reports keeps keyboard activation when a timer starts a held background read between focus and Enter', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state = await fixture(page, { saved: true, delayed: true, failure: true, failureCode: 'FUTURE_REPORT_FAILURE',
    progressPct: 64, progressAction: 'Reference acquisition through 2026-07-09', holdAfterUncertain: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-result')).toBeVisible();
  const baseline = state.completedLatestSuccess();
  expect(baseline).toBeGreaterThan(0);
  await page.locator('#reports-timeframe').selectOption('90');
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-progress-percent')).toHaveText('Estimated 64%');
  const check = page.getByRole('button', { name: 'Check saved report', exact: true });
  await check.focus();
  await expect(check).toBeFocused();
  state.release();
  await expect(page.locator('#reports-error')).toContainText('could not be confirmed');

  await expect.poll(() => state.holdStarted()).toBe(true);
  // Background observation must not disable or blur an action the keeper has focused.
  await expect(check).toBeEnabled();
  await expect(check).toBeFocused();
  expect(state.completedLatestSuccess()).toBe(baseline);
  const arrivalsBeforeCheck = state.latestRequests.length;
  const progressBeforeCheck = state.progressRequests.length;
  const successesBeforeCheck = state.completedLatestSuccess();
  await page.keyboard.press('Enter');
  await expect(page.locator('#reports-snapshot-status')).toHaveText('Checking this report request and the saved report…');
  await expect(check).toBeDisabled();
  expect(state.latestRequests.length).toBe(arrivalsBeforeCheck);
  expect(state.progressRequests.length).toBe(progressBeforeCheck);
  state.releaseLatestHold();
  await waitForCompletedLatest(state, 'success', successesBeforeCheck);
  await expect(check).toBeEnabled();
  expect(state.latestRequests.length).toBe(arrivalsBeforeCheck);
  expect(state.progressRequests.length).toBe(progressBeforeCheck);
  await expect(page.locator('#reports-snapshot-status')).toContainText('earlier request is still unconfirmed');
  expect(state.requests).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

for (const trigger of ['entry', 'foreground']) {
  test(`Reports ${trigger} background binding leaves a held read available for a real keyboard check`, async ({ page }) => {
    const state = await fixture(page, { saved: true, delayed: true, holdProgress: true });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#reports-result')).toBeVisible();
    const hydrationReads = state.latestRequests.length;
    await page.locator('#btn-generate-report').click();
    const check = page.getByRole('button', { name: 'Check saved report', exact: true });
    if (trigger === 'entry') {
      await page.locator('[data-tab="tab-overview"]').click();
      await page.getByRole('dialog', { name: 'Report generation in progress' }).getByRole('button', { name: 'Continue', exact: true }).click();
      await expect(page.locator('[data-tab="tab-overview"]')).toHaveAttribute('aria-current', 'page');
      await page.locator('[data-tab="tab-reports"]').click();
    } else await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await check.focus();
    await expect.poll(() => state.progressRequests.length).toBeGreaterThan(0);
    const observationReads = state.progressRequests.length;
    await expect(check).toBeEnabled();
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#reports-snapshot-status')).toHaveText('Checking this report request and the saved report…');
    await expect(check).toBeDisabled();
    expect(state.progressRequests).toHaveLength(observationReads);
    expect(state.latestRequests).toHaveLength(hydrationReads);
    state.releaseProgress();
    await expect(page.locator('#reports-snapshot-status')).toContainText('still in progress');
    await expect(check).toBeEnabled();
    expect(state.progressRequests).toHaveLength(observationReads);
    expect(state.latestRequests).toHaveLength(hydrationReads + 1);
    expect(state.requests).toHaveLength(1);
    state.release();
    await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  });
}

for (const fault of ['failed-progress', 'malformed-progress', 'failed-latest', 'malformed-latest']) {
  test(`Reports re-entry exposes honest passive ${fault} feedback and keeps keyboard recovery available`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const state = await fixture(page, { saved: true, delayed: true });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#reports-result')).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    let armed = false, failedReads = 0;
    const latestFault = fault.endsWith('latest');
    await page.route('**/api/reports/progress?**', async route => {
      if (!armed) return route.fallback();
      if (!latestFault) {
        if (fault.startsWith('failed')) await route.abort('failed');
        else await route.fulfill({ contentType: 'application/json', body: '{"private":"RAW_PRIVATE_SENTINEL"}' });
        failedReads++;
        return;
      }
      const url = new URL(route.request().url());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ contract_version: 'keeper-report-progress-v2',
        scope: { id: enclosure.id, kind: 'enclosure' }, report_id: url.searchParams.get('reportId'), status: 'saved' }) });
    });
    if (latestFault) await page.route('**/api/reports/latest?**', async route => {
      if (!armed) return route.fallback();
      await new Promise(resolve => setTimeout(resolve, 300));
      if (fault.startsWith('failed')) await route.abort('failed');
      else await route.fulfill({ contentType: 'application/json', body: '{"private":"RAW_PRIVATE_SENTINEL"}' });
      failedReads++;
    });
    await page.locator('#btn-generate-report').click();
    await page.locator('[data-tab="tab-overview"]').click();
    await page.getByRole('dialog', { name: 'Report generation in progress' }).getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.locator('[data-tab="tab-overview"]')).toHaveAttribute('aria-current', 'page');
    await page.evaluate(() => {
      const status = document.getElementById('reports-snapshot-status');
      const text = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
      const hidden = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hidden');
      const writes = { text: [], hidden: [] };
      window.reportOutageWrites = writes;
      Object.defineProperty(status, 'textContent', { configurable: true, get() { return text.get.call(this); },
        set(value) { writes.text.push(value); text.set.call(this, value); } });
      Object.defineProperty(status, 'hidden', { configurable: true, get() { return hidden.get.call(this); },
        set(value) { writes.hidden.push(value); hidden.set.call(this, value); } });
    });
    armed = true;
    await page.locator('[data-tab="tab-reports"]').click();
    const status = page.locator('#reports-snapshot-status');
    const check = page.getByRole('button', { name: 'Check saved report', exact: true });
    await expect(status).toBeVisible();
    await expect(status).toContainText('Report updates are unavailable. The earlier request is still unconfirmed.');
    await expect(status).toContainText('Use Check saved report to try again without starting another report.');
    await expect(status).not.toContainText(/Checking this|could not be checked|generation failed|RAW_PRIVATE_SENTINEL/);
    await expect(page.locator('#reports-progress')).toBeHidden();
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    await expect(page.locator('#reports-recovery')).toBeHidden();
    await expect(check).toBeEnabled();
    await expect(page.locator('#btn-download-report')).toBeEnabled();
    await expect.poll(() => failedReads).toBeGreaterThanOrEqual(3);
    await expect(status).toBeVisible();
    const writes = await page.evaluate(() => window.reportOutageWrites);
    expect(writes.text).toHaveLength(1);
    expect(writes.text[0]).toContain('Report updates are unavailable.');
    expect(writes.hidden).toEqual([false]);
    expect(state.requests).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    armed = false;
    // Model a saved result whose original transport is still pending. Keyboard
    // recovery must confirm its exact identity, never replay the POST.
    state.snapshots.set(enclosure.id, snapshot(report(enclosure), state.requests[0].searchParams.get('reportId')));
    await check.focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
    await expect(status).toBeHidden();
    await expect(page.locator('#btn-generate-report')).toBeEnabled();
    state.release();
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  });
}

test('Reports final validation failure is the same after different progress labels above 50 percent', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const messages = [];
  for (const progressAction of ['Reference acquisition through 2026-07-09', 'Calculating climate evidence']) {
    const state = await fixture(page, { saved: true, delayed: true, failure: true,
      failureCode: 'REPORT_VALIDATION_FAILED', failureStatus: 500, progressPct: 64, progressAction });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#reports-result')).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.locator('#reports-timeframe').selectOption('90');
    await page.locator('#btn-generate-report').click();
    await expect(page.locator('#reports-progress-percent')).toHaveText('Estimated 64%');
    await expect(page.locator('#reports-progress-stage')).toHaveText(progressAction);
    state.release();
    await expect(page.locator('#reports-error')).toContainText('format checks and was not saved');
    await expect(page.locator('#reports-error')).toContainText('Error code: REPORT_VALIDATION_FAILED');
    await expect(page.locator('#reports-error')).not.toContainText(/Private|Reference acquisition|Calculating climate|shorter date range/);
    await expect(page.locator('#btn-generate-report')).toBeEnabled();
    await expect(page.locator('#btn-generate-report')).toHaveText('Retry report');
    await expectReadableReportsLayout(page);
    messages.push(await page.locator('#reports-error').textContent());
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  }
  expect(messages[1]).toBe(messages[0]);
});

for (const transportDrop of ['before-save', 'after-save']) {
  test(`Reports foreground recovery after ${transportDrop} transport loss never replays POST`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const state = await fixture(page, { saved: true, delayed: true, transportDrop });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.locator('#btn-generate-report').click();
    await expect(page.locator('#reports-progress-percent')).toContainText('Estimated');
    await expect(page.locator('#btn-reload-report')).toBeEnabled();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('blur'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    state.release();
    await expect(page.locator('#reports-error')).toContainText('could not be confirmed');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
    });
    if (transportDrop === 'after-save') {
      await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
      await expect(page.locator('#reports-progress-bar')).toHaveAttribute('aria-valuenow', '100');
      await expect(page.locator('#reports-error')).toBeHidden();
    } else {
      await expect(page.locator('#reports-recovery')).toBeVisible();
      await expect(page.locator('#btn-generate-report')).toBeDisabled();
      await expect(page.locator('#reports-progress-bar')).not.toHaveAttribute('aria-valuenow', '100');
      await page.locator('#reports-recovery-ack').focus();
      await page.keyboard.press('Space');
      await expect(page.locator('#btn-generate-report')).toHaveText('Generate another report…');
    }
    await expectReadableReportsLayout(page);
    const download = page.waitForEvent('download');
    await page.locator('#btn-download-report').click();
    expect(fs.readFileSync(await (await download).path(), 'utf8')).toBe(markdown);
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  });
}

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
