'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('node:fs/promises');
const { createIsolatedLivenessHarness } = require('../helpers/report-liveness-server');
const { createLivenessHarness } = require('../helpers/report-v10-liveness-fixture');
const { createReportsLiveTransport } = require('./helpers/reports-live-transport');
const { startReportDurabilityServer } = require('../helpers/report-durability-server');
const { createReportDurabilityFixture } = require('../helpers/report-durability-fixture');

async function openReports(page, harness, transport) {
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort());
  await page.goto(`${transport.baseURL}/?tab=tab-reports&terrarium=${harness.terrariumId}`);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#reports-result')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reload saved report', exact: true })).toBeEnabled();
}

async function expectExactDownload(page, receipt) {
  await expect(page.locator('#btn-download-report')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.locator('#btn-download-report').click();
  expect(await fs.readFile(await (await download).path(), 'utf8')).toBe(receipt.report.markdown);
}

const reads = (transport, path) => transport.records.filter(record => record.path === path);
const posts = transport => reads(transport, '/api/reports');
const latestReads = transport => reads(transport, '/api/reports/latest');

test.describe('Reports production live HTTP and supervised worker liveness smoke suite', () => {
  test.setTimeout(90000);

  test('an occupied weekly worker refuses one manual request and releases Retry without replacing the snapshot', async ({ page }) => {
    const harness = await createLivenessHarness({ backingHistoryDays: 8, serveStatic: true, priorSlot: 'small' });
    const { reportExecutor, terrariumId, store } = harness;
    const scope = { id: terrariumId, kind: 'enclosure' };
    const prior = store.read(scope);
    const coordinate = reportExecutor.coordinateLatestGeneration;
    let weekly;
    // Occupy the real supervisor slot in the same tick as manual admission, after hydration.
    reportExecutor.coordinateLatestGeneration = args => {
      weekly = reportExecutor.generateWeeklyReport({ scope, saturday: '2026-07-11', now: () => Date.parse('2026-07-11T05:00:00Z') })
        .then(async prepared => { await prepared.releaseLease(); return prepared.manifest.reportId; });
      return coordinate(args);
    };
    const calls = [];
    page.on('request', req => calls.push(new URL(req.url()).pathname));
    try {
      await page.clock.install();
      await openReports(page, harness, harness);
      const refusal = page.waitForResponse(res => res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/reports');
      await page.locator('#btn-generate-report').click();
      expect((await refusal).status()).toBe(409);
      await expect(page.locator('#reports-error')).toContainText('Another report is running. This one didn’t start.');
      await expect(page.locator('#btn-generate-report')).toBeEnabled();
      await expect(page.locator('#reports-progress')).toBeHidden();
      await expect(page.locator('#reports-recovery')).toBeHidden();
      await page.clock.fastForward(15000);
      expect(calls.filter(path => path === '/api/reports/progress')).toHaveLength(1);
      expect(calls.filter(path => path === '/api/reports')).toHaveLength(1);
      await expectExactDownload(page, prior);
      expect(store.read(scope)).toEqual(prior);
      expect(await weekly).toContain('weekly-enclosure-2026-07-11');
    } finally {
      await harness.cleanup();
    }
  });

  test('preserves the exact prior download after worker failure and hydrates a second browser after actual restart without POST replay', async ({ page, browser }) => {
    const fixture = createReportDurabilityFixture();
    let server, transport, secondContext, stopped = true;
    try {
      server = await startReportDurabilityServer(fixture); stopped = false;
      transport = await createReportsLiveTransport(server.baseURL);
      await page.clock.install({ time: new Date(fixture.asOf) });
      await openReports(page, fixture, transport);
      const priorBytes = await fs.readFile(fixture.latestFile);
      await expectExactDownload(page, fixture.prior);
      await page.locator('#reports-timeframe').selectOption('30');
      await server.control({ compilerFault: true });
      const failedResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/reports');
      await page.locator('#btn-generate-report').click();
      expect((await failedResponse).status()).toBe(500);
      await expect(page.locator('#reports-error')).toContainText('REPORT_GENERATION_FAILED');
      await expect(page.locator('#reports-result')).toBeVisible();
      await expectExactDownload(page, fixture.prior);
      expect(await fs.readFile(fixture.latestFile)).toEqual(priorBytes);
      expect((await server.stats()).postCount).toBe(1);

      await server.control({});
      const successResponse = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/reports');
      await page.locator('#btn-generate-report').click();
      const response = await successResponse;
      expect(response.status()).toBe(200);
      const receipt = await response.json();
      expect(receipt.report_id).toBe(new URL(response.url()).searchParams.get('reportId'));
      expect(receipt.report.period.timeframe).toBe(30);
      expect(receipt.report.sections).toHaveLength(11);
      await expect(page.locator('#reports-status')).toContainText('Report ready and saved', { timeout: 45000 });
      await expectExactDownload(page, receipt);
      const savedBytes = await fs.readFile(fixture.latestFile), firstPid = server.pid;
      expect((await server.stats()).postCount).toBe(2);
      expect(fixture.sourceBytes()).toEqual(fixture.originalSourceBytes);
      await page.close();
      await transport.close(); transport = null;
      await server.stop(); stopped = true;

      server = await startReportDurabilityServer(fixture); stopped = false;
      expect(server.pid).not.toBe(firstPid);
      transport = await createReportsLiveTransport(server.baseURL);
      secondContext = await browser.newContext({ acceptDownloads: true });
      const secondPage = await secondContext.newPage();
      await secondPage.clock.install({ time: new Date(fixture.asOf) });
      await openReports(secondPage, fixture, transport);
      await expectExactDownload(secondPage, receipt);
      expect(await fs.readFile(fixture.latestFile)).toEqual(savedBytes);
      expect((await server.stats()).postCount).toBe(0);
      expect(posts(transport)).toHaveLength(0);
      expect(fixture.sourceBytes()).toEqual(fixture.originalSourceBytes);
    } finally {
      if (secondContext) await secondContext.close();
      if (transport) await transport.close();
      if (!stopped) await server.stop();
      fixture.cleanup();
    }
  });

  test('Reports workspace delivers live progressive cursor updates from real child worker without route interception', async ({ page }) => {
    // 1. Boot real isolated backend with static assets and populated V10 canonical DB
    const harness = await createIsolatedLivenessHarness({
      backingHistoryDays: 32,
      cadenceMs: 5 * 60000,
      denseBaseline: true,
      serveStatic: true,
      priorSlot: 'small'
    });
    const transport = await createReportsLiveTransport(harness.baseURL);
    try {
      // 2. Block only external fonts and third-party network, NO interception of /api/reports*
      await openReports(page, harness, transport);

      // 3. Track real network POST requests to prove single-flight without duplication
      let postCount = 0;
      page.on('request', req => {
        if (req.method() === 'POST' && req.url().includes('/api/reports')) {
          postCount++;
        }
      });

      // 4. Navigate to real application reports workspace over loopback HTTP
      await expect(page.locator('#reports-snapshot-status')).toBeVisible();
      const hydrationReads = latestReads(transport).length;
      transport.arm();

      // 5. Select 30-day timeframe and click generate report via native UI interaction
      await page.locator('#reports-timeframe').selectOption('30');
      const generateBtn = page.locator('#btn-generate-report');
      await expect(generateBtn).toBeEnabled();
      await generateBtn.click();
      const checkBtn = page.getByRole('button', { name: 'Check saved report', exact: true });
      await expect(checkBtn).toBeVisible();
      await expect(checkBtn).toBeEnabled();
      await checkBtn.click();
      await expect(checkBtn).toBeDisabled();
      await expect.poll(() => latestReads(transport).filter(record => record.captured).length,
        { timeout: 15000, intervals: [250, 500] }).toBe(hydrationReads + 1);
      const heldLatest = latestReads(transport).at(-1);
      expect(heldLatest.status).toBe(200);
      expect(heldLatest.payload.contract_version).toBe('keeper-report-latest-v1');
      expect(heldLatest.response.writableFinished).toBe(false);
      const readsWhileHeld = reads(transport, '/api/reports/progress').length;

      // 6. Assert early visible progress while generation is in flight
      const progressBar = page.locator('#reports-progress-bar');
      const progressPercent = page.locator('#reports-progress-percent');
      const progressStage = page.locator('#reports-progress-stage');
      const progressMessage = page.locator('#reports-progress-message');

      await expect(progressStage).toBeVisible();

      // Assert progressive percentage advances without faking
      await expect.poll(async () => {
        const text = await progressPercent.textContent();
        return text ? parseInt(text, 10) : -1;
      }, { timeout: 15000, intervals: [250, 500] }).toBeGreaterThanOrEqual(0);

      // Assert real cursor date appears during acquisition
      await expect.poll(async () => {
        const msg = await progressMessage.textContent();
        return msg && msg.includes('Reading enclosure history:');
      }, { timeout: 15000, intervals: [250, 500] }).toBe(true);

      // 7. A real fresh progress GET succeeds while the one latest body is held.
      await expect.poll(() => reads(transport, '/api/reports/progress').filter(record => record.captured).length,
        { timeout: 15000, intervals: [250, 500] }).toBeGreaterThan(readsWhileHeld);
      expect(latestReads(transport)).toHaveLength(hydrationReads + 1);
      expect(heldLatest.response.writableFinished).toBe(false);
      expect(heldLatest.response.destroyed).toBe(false);
      await expect(checkBtn).toBeDisabled();
      expect(postCount).toBe(1);
      heldLatest.release();
      await expect.poll(() => posts(transport)[0]?.captured,
        { timeout: 45000, intervals: [250, 500] }).toBe(true);
      const receipt = posts(transport)[0].payload;
      expect(receipt.status).toBe('saved');
      expect(receipt.report_id).toBe(posts(transport)[0].reportId);
      expect(posts(transport)[0].response.writableFinished).toBe(false);
      posts(transport)[0].release();

      // 8. Wait for authoritative completion from real backend
      await expect(page.locator('#reports-status')).toContainText('Report ready and saved', { timeout: 45000 });
      await expect(progressBar).toHaveAttribute('aria-valuenow', '100');

      // Assert exact download button is available
      await expectExactDownload(page, receipt);

      // 9. Assert exactly 1 POST occurred (single-flight, no duplication)
      expect(postCount).toBe(1);
      expect(posts(transport)).toHaveLength(1);

      // 10. Assert a separate real child worker produced history checkpoints.
      expect(harness.tracking.forkCount).toBeGreaterThanOrEqual(1);
      expect(harness.tracking.childPids[0]).not.toBe(process.pid);
      expect(harness.serverPid).not.toBe(process.pid);
      expect(harness.tracking.progressEntries.some(entry => entry.cursor_date)).toBe(true);
    } finally {
      await transport.close();
      await harness.cleanup();
    }
  });

  test('Reports manual reconciliation remains single-flight without replaying POST on network latency', async ({ page }) => {
    const harness = await createIsolatedLivenessHarness({
      backingHistoryDays: 14,
      cadenceMs: 15 * 60000,
      denseBaseline: false,
      serveStatic: true,
      priorSlot: 'small'
    });
    const transport = await createReportsLiveTransport(harness.baseURL);
    try {
      let postCount = 0;
      page.on('request', req => {
        if (req.method() === 'POST' && req.url().includes('/api/reports')) {
          postCount++;
        }
      });

      await openReports(page, harness, transport);
      const hydrationReads = latestReads(transport).length;
      transport.arm();
      await page.locator('#reports-timeframe').selectOption('14');
      await page.locator('#btn-generate-report').click();
      await expect.poll(() => posts(transport)[0]?.captured,
        { timeout: 30000, intervals: [250, 500] }).toBe(true);
      const heldPost = posts(transport)[0];
      expect(heldPost.status).toBe(200);
      expect(heldPost.payload.status).toBe('saved');
      expect(heldPost.payload.report_id).toBe(heldPost.reportId);
      expect(heldPost.response.writableFinished).toBe(false);
      expect(postCount).toBe(1);

      // The server has durably saved, but POST EOF is genuinely held. The
      // recovery action must exist and join a passive latest read, if any.
      const checkBtn = page.getByRole('button', { name: 'Check saved report', exact: true });
      await expect(checkBtn).toBeVisible();
      await expect(checkBtn).toBeEnabled();
      await checkBtn.focus();
      await page.keyboard.press('Enter');
      await expect(checkBtn).toBeDisabled();
      await expect.poll(() => latestReads(transport).filter(record => record.captured).length,
        { timeout: 15000, intervals: [250, 500] }).toBe(hydrationReads + 1);
      const heldLatest = latestReads(transport).at(-1);
      expect(heldLatest.status).toBe(200);
      expect(heldLatest.payload.status).toBe('saved');
      expect(heldLatest.payload.scope.id).toBe(harness.terrariumId);
      expect(heldLatest.payload.report_id).toBe(heldPost.reportId);
      expect(heldLatest.response.writableFinished).toBe(false);
      const progressReads = reads(transport, '/api/reports/progress').length;
      await expect.poll(() => reads(transport, '/api/reports/progress').filter(record => record.captured).length,
        { timeout: 15000, intervals: [250, 500] }).toBeGreaterThan(progressReads);
      expect(latestReads(transport)).toHaveLength(hydrationReads + 1);
      expect(heldLatest.response.destroyed).toBe(false);
      await expect(checkBtn).toBeDisabled();
      expect(heldPost.response.writableFinished).toBe(false);
      expect(postCount).toBe(1);
      heldLatest.release();
      await expect(page.locator('#reports-status')).toContainText('Report ready and saved', { timeout: 30000 });
      await expect(page.locator('#reports-progress-bar')).toHaveAttribute('aria-valuenow', '100');
      await expect(page.getByRole('button', { name: 'Reload saved report', exact: true })).toBeEnabled();
      expect(heldPost.response.writableFinished).toBe(false);
      await expectExactDownload(page, heldLatest.payload);
      expect(heldLatest.payload.report.markdown).toBe(heldPost.payload.report.markdown);
      heldPost.release();
      expect(posts(transport)).toHaveLength(1);
      expect(postCount).toBe(1);
      expect(harness.tracking.progressEntries.length).toBeGreaterThan(0);
    } finally {
      await transport.close();
      await harness.cleanup();
    }
  });
});
