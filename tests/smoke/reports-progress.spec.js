const fs = require('fs');
const { expect, test } = require('./smoke-server-fixture');
const {
  enclosure,
  markdown,
  snapshot,
  expectReadableReportsLayout,
  report,
  fixture,
  waitForCompletedLatest
} = require('./helpers/reports-fixture');

async function expectNoGenerationEstimate(page) {
  await expect(page.locator('#reports-generation-help')).toHaveCount(0);
  await expect(page.locator('#btn-generate-report')).not.toHaveAttribute('aria-describedby');
}

test('Reports keeps factual elapsed time and three phases without estimates or early completion', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const state = await fixture(page, { delayed: true, progressPct: 0 });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.clock.install({ time: new Date('2026-10-21T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-10-21T12:00:01Z'));
  await page.locator('#reports-timeframe').selectOption('14');
  await expectNoGenerationEstimate(page);
  await page.locator('#reports-timeframe').selectOption('90');
  await expectNoGenerationEstimate(page);
  await page.locator('#reports-timeframe').selectOption('custom');
  await page.locator('#reports-start-date').fill('2026-03-01');
  await page.locator('#reports-end-date').fill('2026-03-14');
  await expectNoGenerationEstimate(page);
  await page.locator('#btn-generate-report').focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#reports-progress-stage')).toHaveText('Preparing report…');
  await expect(page.locator('#reports-progress-elapsed')).toHaveText('0s elapsed');
  await expectNoGenerationEstimate(page);
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-percent')).toHaveText('0%');
  await page.clock.runFor(4000);
  await expect(page.locator('#reports-progress-elapsed')).toHaveText('5s elapsed');
  await page.clock.runFor(10000);
  await expect(page.locator('#reports-progress-elapsed')).toHaveText('15s elapsed');
  await expect(page.locator('#reports-progress-percent')).toHaveText('0%');
  await expect(page.locator('#reports-progress-date')).toBeEmpty();
  const floor = Number(await page.locator('#reports-progress-bar').getAttribute('aria-valuenow'));
  state.setProgress({ pct: 40, cursor_date: '2026-03-07' });
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-message')).toContainText('Reading enclosure history: Mar 7, 2026');
  await expect(page.locator('#reports-progress-elapsed')).toHaveText('16s elapsed');
  await expect(page.locator('#reports-progress-percent')).toHaveText('40%');
  expect(Number(await page.locator('#reports-progress-bar').getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(floor);
  const check = page.getByRole('button', { name: 'Check saved report', exact: true });
  await check.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#reports-snapshot-status')).toHaveText('Preparing report…');
  await expect(check).toBeEnabled();
  state.setProgress({ stage: 'calculation', pct: 84 });
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-stage')).toHaveText('Calculating report…');
  state.setProgress({ stage: 'assembly', pct: 100 });
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-stage')).toHaveText('Preparing and saving report…');
  await expect(page.locator('#reports-progress-percent')).toHaveText('99%');
  await page.clock.runFor(30000);
  await expect(page.locator('#reports-progress-elapsed')).toHaveText('48s elapsed');
  await expect(page.locator('#reports-progress-stage')).toHaveText('Preparing and saving report…');
  await expect(page.locator('#reports-progress-notice')).toHaveCount(0);
  await expectNoGenerationEstimate(page);
  await expect(page.locator('#reports-progress')).not.toContainText(/About|left|remaining|Still working|ETA/);
  await expect(page.locator('#reports-progress')).not.toContainText(/Stage \d|rows|work items|coverage/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  state.release();
  await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
  await expect(page.locator('#reports-progress-bar')).toHaveAttribute('aria-valuenow', '100');
  await expect(page.locator('#reports-progress')).toBeVisible();
  await expect(page.locator('#reports-progress-fill')).toHaveCSS('transition-duration', '0.3s');
  await expect.poll(() => page.locator('#reports-progress-fill').evaluate(fill =>
    fill.getBoundingClientRect().width / fill.parentElement.getBoundingClientRect().width)).toBeGreaterThan(0.999);
  await page.clock.runFor(399);
  await expect(page.locator('#reports-progress')).toBeVisible();
  await page.clock.runFor(1);
  await expect(page.locator('#reports-progress')).toBeHidden();
  await expectNoGenerationEstimate(page);
  expect(state.requests).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

test('Reports silently preserves a good phase and percent through passive outages but explains failed manual checks', async ({ page }) => {
  const state = await fixture(page, { delayed: true, progressStage: 'calculation', progressPct: 84 });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.clock.install({ time: new Date('2026-10-21T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-10-21T12:00:01Z'));
  await page.locator('#btn-generate-report').click();
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-stage')).toHaveText('Calculating report…');
  state.setProgressFailure(true);
  await page.clock.runFor(14999);
  await expect(page.locator('#reports-progress-notice')).toHaveCount(0);
  await page.clock.runFor(1);
  await expect(page.locator('#reports-progress-notice')).toHaveCount(0);
  await expect(page.locator('#reports-progress-elapsed')).toHaveText('16s elapsed');
  await expect(page.locator('#reports-progress')).not.toContainText(/unavailable|About|left|remaining|Still working|ETA/);
  await expect(page.locator('#reports-progress-percent')).toHaveText('84%');
  await expect(page.locator('#reports-progress-stage')).toHaveText('Calculating report…');
  const check = page.getByRole('button', { name: 'Check saved report', exact: true });
  await expect(check).toBeEnabled();
  await check.focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#reports-snapshot-status')).toHaveText('Could not check the saved report. Try again.');
  state.setProgressFailure(false);
  state.setProgress({ status: 'unknown' });
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-notice')).toHaveCount(0);
  state.setProgress({ status: 'generating' });
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-notice')).toHaveCount(0);
  await expect(page.locator('#reports-progress-bar')).toHaveAttribute('aria-live', 'off');
  await expect(page.locator('#reports-progress')).not.toContainText('PRIVATE_PROGRESS_SENTINEL');
  state.release();
  await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
  expect(state.requests).toHaveLength(1);
  expect(state.errors).toEqual([]);
});

test('Reports delayed progress stays inside the card through blur, hidden state and background completion', async ({ page }) => {
  const { requests, errors, release } = await fixture(page, { delayed: true });
  await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-progress')).toBeVisible();
  await page.setViewportSize({ width: 320, height: 900 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(page.locator('#reports-progress-units')).toBeHidden();
  await expect(page.locator('#reports-progress-date')).toBeEmpty();
  await expect(page.locator('#reports-progress-stage')).toHaveText('Querying 30 days of sensor history…');
  await expect(page.locator('#reports-progress-percent')).toHaveText('10%');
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

for (const days of [90, 180]) {
  test(`Reports ${days}-day delayed acquisition shows80 then88 without rescaling and keeps keyboard checks single-flight`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: days === 90 ? 1280 : 320, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const state = await fixture(page, { delayed: true, holdProgress: true, progressPct: 80 });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#btn-reload-report')).toBeEnabled();
    const clockTime = new Date('2026-10-21T12:00:00Z');
    await page.clock.install({ time: clockTime });
    await page.clock.pauseAt(new Date(clockTime.getTime() + 1000));
    if (days === 90) await page.locator('#reports-timeframe').selectOption('90');
    else {
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await page.locator('#reports-timeframe').selectOption('custom');
      await page.locator('#reports-start-date').fill('2026-01-01');
      await page.locator('#reports-end-date').fill('2026-06-29');
    }
    await page.locator('#btn-generate-report').focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#reports-progress-stage')).toHaveText('Preparing report…');
    await expect(page.locator('#reports-progress-percent')).toHaveText('—');
    await page.clock.runFor(65000);
    const bar = page.locator('#reports-progress-bar');
    await expect(bar).not.toHaveAttribute('aria-valuenow');
    await expect(page.locator('#reports-progress-percent')).toHaveText('—');
    await expect(page.locator('#reports-progress-elapsed')).toHaveText('1m 5s elapsed');
    await expect(page.locator('#reports-progress-fill')).toHaveCSS('transition-duration', '0s');
    await expect(page.locator('#reports-progress-help')).toHaveCount(0);
    await expect(page.locator('#reports-progress-units')).toBeHidden();
    await expect(page.locator('#reports-progress')).not.toContainText(/ETA|Estimated workflow|bounded waiting|confirmed only/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator('#reports-progress').screenshot({ path: testInfo.outputPath(`reports-waiting-${days}-days.png`), animations: 'disabled' });
    const check = page.locator('#btn-reload-report');
    const progressReads = state.progressRequests.length;
    await expect(check).toBeEnabled();
    await check.focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#reports-snapshot-status')).toHaveText('Checking saved report…');
    expect(state.progressRequests.length).toBe(progressReads);
    state.releaseProgress();
    await expect(bar).toHaveAttribute('aria-valuenow', '80');
    await expect(page.locator('#reports-progress-percent')).toHaveText('80%');
    await expect(page.locator('#reports-progress-units')).toBeHidden();
    await expect(check).toBeEnabled();
    await page.route('**/api/reports/progress?**', route => {
      const url = new URL(route.request().url());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ contract_version: 'keeper-report-progress-v2',
        scope: { id: enclosure.id, kind: 'enclosure' }, report_id: url.searchParams.get('reportId'), status: 'generating',
        stage: 'calculation', pct: 88, step: 2, total_steps: 3 }) });
    });
    await check.focus(); await page.keyboard.press('Enter');
    await expect(bar).toHaveAttribute('aria-valuenow', '88');
    await expect(page.locator('#reports-progress-percent')).toHaveText('88%');
    await expect(page.locator('#reports-progress-units')).toBeHidden();
    await expect(page.locator('#reports-progress-stage')).toHaveText('Calculating report…');
    expect(state.requests).toHaveLength(1);
    state.release();
    await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
    await expect(bar).toHaveAttribute('aria-valuenow', '100');
    await expect(page.locator('#reports-progress')).toBeVisible();
    await expect(page.locator('.reports-progress-check')).toBeVisible();
    await expect(page.locator('#reports-progress .chart-state-spinner')).toBeHidden();
    await expect(page.locator('#reports-progress-fill')).toHaveCSS('transition-duration', '0s');
    await page.locator('#reports-progress').screenshot({ path: testInfo.outputPath(`reports-completed-${days}-days.png`), animations: 'disabled' });
    await page.clock.runFor(400);
    await expect(page.locator('#reports-progress')).toBeHidden();
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  });
}

for (const [name, width, textSize] of [['desktop', 1280, '100%'], ['mobile large text', 320, '200%']]) {
  test(`Reports keeps24→58→86 fresh while a manual latest read is held at ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const state = await fixture(page, { delayed: true, progressPct: 24,
      progressAction: 'Reading enclosure history…', progressCursor: '2026-06-20' });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#btn-reload-report')).toBeEnabled();
    const hydrationReads = state.latestRequests.length;
    await page.evaluate(size => { document.documentElement.style.fontSize = size; }, textSize);
    await page.clock.install({ time: new Date('2026-10-21T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-10-21T12:00:01Z'));
    await page.locator('#reports-timeframe').selectOption('custom');
    await page.locator('#reports-start-date').fill('2026-06-11');
    await page.locator('#reports-end-date').fill('2026-07-10');
    await page.locator('#btn-generate-report').click();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(page.locator('#reports-progress-percent')).toHaveText('24%');
    expect(state.latestRequests).toHaveLength(hydrationReads);
    const check = page.getByRole('button', { name: 'Check saved report', exact: true });
    await expect(check).toBeEnabled();
    let releaseLatest, latestReads = 0, latestSettled = false;
    const latestGate = new Promise(resolve => { releaseLatest = resolve; });
    // Browser interaction/layout proof complements reports-recovery-http's
    // native HTTP partial-body/EOF regression; this route holds the read.
    await page.route('**/api/reports/latest?**', async route => {
      latestReads++;
      await latestGate;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(
        snapshot(report(enclosure), state.requests[0].searchParams.get('reportId'))) });
      latestSettled = true;
    });
    await check.focus(); await page.keyboard.press('Enter');
    await expect.poll(() => latestReads).toBe(1);
    await expect(check).toBeDisabled();
    state.setProgress({ pct: 58, cursor_date: '2026-07-01' });
    await page.clock.runFor(1000);
    await expect(page.locator('#reports-progress-percent')).toHaveText('58%');
    await expect(page.locator('#reports-progress-message')).toContainText('Reading enclosure history: Jul 1, 2026');
    state.setProgress({ stage: 'calculation', pct: 86 });
    await page.clock.runFor(1000);
    await expect(page.locator('#reports-progress-percent')).toHaveText('86%');
    await expect(page.locator('#reports-progress-stage')).toHaveText('Calculating report…');
    await expect(page.locator('#reports-progress-date')).toBeEmpty();
    expect(latestReads).toBe(1);
    expect(latestSettled).toBe(false);
    expect(state.requests).toHaveLength(1);
    await expect(page.locator('#reports-status')).toBeHidden();
    await expectReadableReportsLayout(page);
    releaseLatest();
    await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
    await expect(page.locator('#reports-progress-bar')).toHaveAttribute('aria-valuenow', '100');
    await expect(page.getByRole('button', { name: 'Reload saved report', exact: true })).toBeEnabled();
    const progressReads = state.progressRequests.length;
    state.release();
    await page.clock.runFor(10400);
    await expect(page.locator('#reports-progress')).toBeHidden();
    expect(state.progressRequests).toHaveLength(progressReads);
    expect(latestReads).toBe(1);
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  });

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
    await expect(page.locator('#reports-progress-percent')).toHaveText('64%');
    await expect(page.locator('#reports-progress-stage')).toHaveText('Reading enclosure history');
    state.release();
    await expect(page.locator('#reports-error')).toContainText('could not be confirmed');
    await expect(page.locator('#reports-error')).toContainText('may have been saved');
    await expect(page.locator('#reports-error')).not.toContainText(/Private|FUTURE_REPORT_FAILURE|not replace|Reference acquisition/);
    await expect(page.locator('#reports-status')).toBeHidden();
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    const sectionsDisclosure = page.locator('#reports-sections-disclosure');
    const sectionsSummary = sectionsDisclosure.locator('summary');
    await expect(sectionsDisclosure).not.toHaveAttribute('open');
    await expect(sectionsSummary).toBeVisible();
    await expect(sectionsSummary).toContainText('Include sections');
    await sectionsSummary.click();
    await expect(sectionsDisclosure).toHaveAttribute('open', '');
    await expect(page.locator('#chk-report-notes')).toBeVisible();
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
    await expect(page.locator('#reports-snapshot-status')).toContainText('still unconfirmed');
    state.setLatestFailure(true);
    // With the background loop settled, the control stays enabled and focused for a real Enter.
    await expect(check).toBeEnabled();
    await check.focus();
    await expect(check).toBeFocused();
    const latestArrivalsBeforeFailure = state.latestRequests.length;
    const failedCompletionsBeforeCheck = state.completedLatestFailure();
    await page.keyboard.press('Enter');
    await expect(page.locator('#reports-snapshot-status')).toHaveText('Could not check the saved report. Try again.');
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
    await expect(page.locator('#reports-snapshot-status')).toContainText('still unconfirmed');
    const latestArrivalsBeforeManual = state.latestRequests.length;
    const successCompletionsBeforeManual = state.completedLatestSuccess();
    await check.focus();
    await expect(check).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#reports-snapshot-status')).toContainText('still unconfirmed');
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
  await page.clock.install({ time: new Date('2026-10-21T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-10-21T12:00:01Z'));
  await page.locator('#reports-timeframe').selectOption('90');
  await page.locator('#btn-generate-report').click();
  await page.clock.runFor(1000);
  await expect(page.locator('#reports-progress-percent')).toHaveText('64%');
  const check = page.getByRole('button', { name: 'Check saved report', exact: true });
  await check.focus();
  await expect(check).toBeFocused();
  state.release();
  await expect(page.locator('#reports-error')).toContainText('could not be confirmed');
  await page.clock.runFor(1000);

  await expect.poll(() => state.holdStarted()).toBe(true);
  // Background observation must not disable or blur an action the keeper has focused.
  await expect(check).toBeEnabled();
  await expect(check).toBeFocused();
  expect(state.completedLatestSuccess()).toBe(baseline);
  const arrivalsBeforeCheck = state.latestRequests.length;
  const progressBeforeCheck = state.progressRequests.length;
  const successesBeforeCheck = state.completedLatestSuccess();
  await page.keyboard.press('Enter');
  await expect(page.locator('#reports-snapshot-status')).toHaveText('Checking saved report…');
  await expect(check).toBeDisabled();
  expect(state.latestRequests.length).toBe(arrivalsBeforeCheck);
  expect(state.progressRequests.length).toBe(progressBeforeCheck);
  // The explicit activation joins latest without duplicating either GET. A
  // later scheduled small read is now allowed while the same latest is held.
  await page.clock.runFor(1000);
  await expect.poll(() => state.progressRequests.length).toBe(progressBeforeCheck + 1);
  expect(state.latestRequests.length).toBe(arrivalsBeforeCheck);
  await expect(page.locator('#reports-snapshot-status')).toHaveText('Checking saved report…');
  state.releaseLatestHold();
  await waitForCompletedLatest(state, 'success', successesBeforeCheck);
  await expect(check).toBeEnabled();
  expect(state.latestRequests.length).toBe(arrivalsBeforeCheck);
  expect(state.progressRequests.length).toBe(progressBeforeCheck + 1);
  await expect(page.locator('#reports-snapshot-status')).toContainText('still unconfirmed');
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
    await expect(page.locator('#reports-snapshot-status')).toHaveText('Checking saved report…');
    await expect(check).toBeDisabled();
    expect(state.progressRequests).toHaveLength(observationReads);
    expect(state.latestRequests).toHaveLength(hydrationReads);
    state.releaseProgress();
    await expect(page.locator('#reports-snapshot-status')).toHaveText('Preparing report…');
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
    let armed = false, failedReads = 0, faultFlights = 0;
    const latestFault = fault.endsWith('latest');
    await page.route('**/api/reports/progress?**', async route => {
      if (!armed) return route.fallback();
      faultFlights++;
      try {
        if (!latestFault) {
          if (fault.startsWith('failed')) await route.abort('failed');
          else await route.fulfill({ contentType: 'application/json', body: '{"private":"RAW_PRIVATE_SENTINEL"}' });
          failedReads++;
          return;
        }
        const url = new URL(route.request().url());
        await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ contract_version: 'keeper-report-progress-v2',
          scope: { id: enclosure.id, kind: 'enclosure' }, report_id: url.searchParams.get('reportId'), status: 'saved' }) });
      } finally {
        faultFlights--;
      }
    });
    if (latestFault) await page.route('**/api/reports/latest?**', async route => {
      if (!armed) return route.fallback();
      faultFlights++;
      try {
        await new Promise(resolve => setTimeout(resolve, 300));
        if (fault.startsWith('failed')) await route.abort('failed');
        else await route.fulfill({ contentType: 'application/json', body: '{"private":"RAW_PRIVATE_SENTINEL"}' });
        failedReads++;
      } finally {
        faultFlights--;
      }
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
    await expect(status).toHaveText('This request is still unconfirmed. Check saved report before generating another report.');
    await expect(status).toHaveAttribute('aria-live', 'polite');
    await expect(status).not.toContainText(/Checking saved report|Could not check|generation failed|RAW_PRIVATE_SENTINEL/);
    await expect(page.locator('#reports-progress')).toBeHidden();
    await expect(page.locator('#btn-generate-report')).toBeDisabled();
    await expect(page.locator('#reports-recovery')).toBeHidden();
    await expect(check).toBeEnabled();
    await expect(page.locator('#btn-download-report')).toBeEnabled();
    await expect.poll(() => failedReads).toBeGreaterThanOrEqual(3);
    await expect(status).toBeVisible();
    const writes = await page.evaluate(() => window.reportOutageWrites);
    expect(writes.text).toHaveLength(1);
    expect(writes.text[0]).toBe('This request is still unconfirmed. Check saved report before generating another report.');
    expect(writes.hidden).toEqual([false]);
    expect(state.requests).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const manualCheckClock = new Date('2026-10-21T12:00:00Z');
    await page.clock.install({ time: manualCheckClock });
    await page.clock.pauseAt(new Date(manualCheckClock.getTime() + 1000));
    await expect.poll(() => faultFlights).toBe(0);
    const generate = page.locator('#btn-generate-report');
    state.holdNextLatest();
    armed = false;
    try {
      // Hold the explicit identity read so success cannot race the manual keyboard action.
      await expect(generate).toBeDisabled();
      await check.focus(); await page.keyboard.press('Enter');
      await expect.poll(() => state.holdStarted()).toBe(true);
      await expect(status).toHaveText('Checking saved report…');
      await expect(generate).toBeDisabled();
      // Publish the exact matching saved result only after the manual check is visibly pending.
      state.snapshots.set(enclosure.id, snapshot(report(enclosure), state.requests[0].searchParams.get('reportId')));
      state.releaseLatestHold();
      await expect(page.locator('#reports-status')).toContainText('Report ready and saved');
      await expect(status).toBeHidden();
      await expect(generate).toBeEnabled();
    } finally {
      state.releaseLatestHold();
      state.release();
    }
    expect(state.requests).toHaveLength(1);
    expect(state.errors).toEqual([]);
  });
}

test('Reports final validation failure is the same after different progress labels above 50 percent', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const messages = [];
  for (const progressAction of ['Reference acquisition through 2026-07-09', 'Calculating climate evidence']) {
    const progressStage = progressAction.startsWith('Calculating') ? 'calculation' : 'acquisition';
    const state = await fixture(page, { saved: true, delayed: true, failure: true,
      failureCode: 'REPORT_VALIDATION_FAILED', failureStatus: 500, progressPct: 64, progressAction, progressStage });
    await page.goto(`/?tab=tab-reports&terrarium=${enclosure.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#reports-result')).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.locator('#reports-timeframe').selectOption('90');
    await page.locator('#btn-generate-report').click();
    await expect(page.locator('#reports-progress-percent')).toHaveText('64%');
    await expect(page.locator('#reports-progress-stage')).toHaveText(progressStage === 'calculation' ? 'Calculating report…' : 'Reading enclosure history');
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
    await expect(page.locator('#reports-progress-percent')).toHaveText(/^\d+%$/);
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
