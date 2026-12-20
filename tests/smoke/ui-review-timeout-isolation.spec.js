'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { expect, test } = require('@playwright/test');
const {
  executeTargetViewportPlan,
  hasFreshScreenshot,
  primaryScreenshotName,
  validateUiReviewReport
} = require('../arcadia-browser/ui-review-report');
const { finalizeUiReviewRun } = require('../arcadia-browser/ui-review-cli');
const {
  closeSafely,
  configurePageTimeouts,
  installShellReadinessListeners,
  navigateAndWaitForShellReady,
  runBoundedCaptureStep,
  settleOutstandingWait,
  waitForFunctionBounded,
  waitForShellReady,
  waitForStableFrames
} = require('../arcadia-browser/ui-review-wait');

const READY_EVENT = 'synthetic-ui-review-shell-ready';
const FAILED_EVENT = 'synthetic-ui-review-shell-failed';

function syntheticPageHtml({ title, bodyHtml = '', script = '' }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body style="margin:0;padding:16px;background:#101914;color:#e7f3ea;font-family:sans-serif;">
  <main>${bodyHtml}</main>
  <script>${script}</script>
</body>
</html>`;
}

function createSyntheticReviewServer() {
  const routes = new Map([
    ['/never-ready', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Never Ready Target',
        bodyHtml: '<section id="stalled-surface"><h1>Loading…</h1></section>'
      }));
    }],
    ['/shell-failed', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Shell Failed Target',
        bodyHtml: '<section id="failed-surface"><h1>Failed</h1></section>',
        script: `window.dispatchEvent(new CustomEvent(${JSON.stringify(FAILED_EVENT)}, { detail: { message: 'Synthetic registry scope mismatch' } }));`
      }));
    }],
    ['/redirect-login', (_req, res) => {
      res.writeHead(302, { Location: '/login' });
      res.end();
    }],
    ['/login', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Sign in',
        bodyHtml: '<h1>Sign in</h1><form id="auth-form"></form>'
      }));
    }],
    ['/abort-nav', (req, res) => {
      req.socket.destroy();
      res.destroy();
    }],
    ['/stalled-chart', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Stalled Chart Target',
        bodyHtml: '<section id="sensor-trends-card" aria-busy="false"><canvas id="chart-sensor-temp"></canvas></section>',
        script: `window.Chart = { getChart: () => null }; window.dispatchEvent(new CustomEvent(${JSON.stringify(READY_EVENT)}));`
      }));
    }],
    ['/stalled-live-frame', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Stalled Live Frame Target',
        bodyHtml: '<div id="overview-grid"><article class="overview-card"><img data-overview-live-image hidden alt="live"></article></div>',
        script: `window.dispatchEvent(new CustomEvent(${JSON.stringify(READY_EVENT)}));`
      }));
    }],
    ['/ready-reports', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Reports Ready',
        bodyHtml: '<section id="tab-reports" class="active"><h2 id="tab-reports-heading">Reports</h2><form id="reports-form" aria-busy="false"><button id="btn-generate-report" type="submit">Generate report</button></form></section>',
        script: `window.dispatchEvent(new CustomEvent(${JSON.stringify(READY_EVENT)}));`
      }));
    }],
    ['/ready-data-support', (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(syntheticPageHtml({
        title: 'Data & Support Ready',
        bodyHtml: '<section id="tab-settings" class="active"><div id="settings-subpage-data-support"><div id="support-diagnostics-section"><h3>Support &amp; Diagnostics</h3></div></div></section>',
        script: `window.dispatchEvent(new CustomEvent(${JSON.stringify(READY_EVENT)}));`
      }));
    }]
  ]);

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    const handler = routes.get(pathname);
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        baseURL: `http://127.0.0.1:${address.port}`,
        close: () => new Promise(done => server.close(() => done()))
      });
    });
  });
}

function createSilentLogger() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: message => logs.push(String(message)),
    error: message => errors.push(String(message))
  };
}

async function runSyntheticCaptureStep({
  context,
  url,
  targetId,
  viewportName,
  evidenceRoot,
  budgets,
  extraWait
}) {
  const trackedPages = new Set();
  const captures = [];
  const failures = [];

  try {
    const result = await runBoundedCaptureStep({
      label: 'primary',
      timeoutMs: budgets.stepTimeoutMs,
      run: async () => {
        const page = await context.newPage();
        trackedPages.add(page);
        try {
          configurePageTimeouts(page, budgets);
          await page.setViewportSize({ width: 1280, height: 800 });
          await installShellReadinessListeners(page, {
            readyEvent: READY_EVENT,
            failedEvent: FAILED_EVENT
          });
          await navigateAndWaitForShellReady(page, url, {
            navigationTimeoutMs: budgets.navigationTimeoutMs,
            shellReadyTimeoutMs: budgets.shellReadyTimeoutMs,
            rejectLoginRedirect: true
          });
          if (typeof extraWait === 'function') {
            await extraWait(page);
          }
          await waitForStableFrames(page, { timeoutMs: budgets.waitReadyTimeoutMs });
          const screenshotName = primaryScreenshotName(targetId, viewportName);
          await page.screenshot({
            path: path.join(evidenceRoot, screenshotName),
            animations: 'disabled',
            caret: 'hide',
            timeout: budgets.screenshotTimeoutMs
          });
          return {
            capture: {
              target: targetId,
              viewport: viewportName,
              route: url,
              screenshot: `tests/.tmp/ui-review/evidence/${screenshotName}`
            }
          };
        } finally {
          await closeSafely(page);
        }
      },
      onTimeout: async () => {
        for (const page of trackedPages) await closeSafely(page);
      }
    });
    if (result?.capture) captures.push(result.capture);
  } catch (error) {
    failures.push(`[primary] ${error && error.message ? error.message : String(error)}`);
  }

  return { captures, failures };
}

test('first target that never becomes ready fails within its bounded deadline while later targets succeed in a verified nonzero partial-failure report', async ({ browser }) => {
  const server = await createSyntheticReviewServer();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-review-browser-stall-'));
  const runId = 'synthetic-stall-run';
  const runRoot = path.join(scratch, 'runs', runId);
  const evidenceRoot = path.join(runRoot, 'evidence');
  const stableEvidenceRoot = path.join(scratch, 'stable', 'evidence');
  fs.mkdirSync(path.join(runRoot, 'workspace'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });

  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const context = await browser.newContext({ baseURL: server.baseURL });
  const targetUrls = {
    overview: '/never-ready',
    reports: '/ready-reports',
    'settings/data-support': '/ready-data-support'
  };
  const tightBudgets = {
    actionTimeoutMs: 1_500,
    navigationTimeoutMs: 2_000,
    shellReadyTimeoutMs: 400,
    waitReadyTimeoutMs: 1_500,
    screenshotTimeoutMs: 3_000,
    stepTimeoutMs: 4_000
  };

  try {
    const startedAt = Date.now();
    const plan = await executeTargetViewportPlan({
      targetIds: ['overview', 'reports', 'settings/data-support'],
      viewports: ['desktop'],
      evidenceRoot,
      runPair: ({ targetId, viewportName }) => runSyntheticCaptureStep({
        context,
        url: targetUrls[targetId],
        targetId,
        viewportName,
        evidenceRoot,
        budgets: tightBudgets
      })
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(15_000);
    expect(plan.outcome).toBe('failed');
    expect(plan.results.map(entry => [entry.target, entry.status])).toEqual([
      ['overview', 'failed'],
      ['reports', 'passed'],
      ['settings/data-support', 'passed']
    ]);
    expect(plan.results[0].failures[0]).toMatch(/App shell did not report ready within 400ms/);
    expect(hasFreshScreenshot(evidenceRoot, 'reports-desktop.png')).toBe(true);
    expect(hasFreshScreenshot(evidenceRoot, 'settings--data-support-desktop.png')).toBe(true);

    const report = {
      schema_version: 1,
      run_id: runId,
      outcome: plan.outcome,
      targets: ['overview', 'reports', 'settings/data-support'],
      viewports: ['desktop'],
      results: plan.results,
      captures: plan.captures,
      failures: plan.failures,
      failure_message: plan.failureMessage
    };
    fs.writeFileSync(path.join(evidenceRoot, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

    const validation = validateUiReviewReport(report, {
      targetIds: ['overview', 'reports', 'settings/data-support'],
      viewports: ['desktop'],
      runId,
      evidenceRoot
    });
    expect(validation).toEqual({
      ok: true,
      errors: [],
      passedCount: 2,
      failedCount: 1,
      totalCount: 3
    });

    const logger = createSilentLogger();
    const exitCode = finalizeUiReviewRun({
      childStatus: 1,
      runRoot,
      targetIds: ['overview', 'reports', 'settings/data-support'],
      viewports: ['desktop'],
      stableEvidenceRoot,
      logger
    });

    expect(exitCode).toBe(1);
    expect(hasFreshScreenshot(stableEvidenceRoot, 'reports-desktop.png')).toBe(true);
    expect(hasFreshScreenshot(stableEvidenceRoot, 'settings--data-support-desktop.png')).toBe(true);
    expect(fs.existsSync(path.join(stableEvidenceRoot, 'report.json'))).toBe(true);
    expect(fs.existsSync(path.join(runRoot, 'workspace'))).toBe(true);
    expect(logger.logs).toContain('UI_REVIEW_SUMMARY passed=2 failed=1 total=3');
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await closeSafely(context);
    await server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('explicit shell failure fails immediately without waiting for timeout and preserves later captures', async ({ browser }) => {
  const server = await createSyntheticReviewServer();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-review-browser-shell-fail-'));
  const runId = 'synthetic-shell-fail-run';
  const runRoot = path.join(scratch, 'runs', runId);
  const evidenceRoot = path.join(runRoot, 'evidence');
  const stableEvidenceRoot = path.join(scratch, 'stable', 'evidence');
  fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });

  const context = await browser.newContext({ baseURL: server.baseURL });
  const targetUrls = {
    timeline: '/shell-failed',
    reports: '/ready-reports'
  };
  const longShellBudget = {
    actionTimeoutMs: 2_000,
    navigationTimeoutMs: 3_000,
    shellReadyTimeoutMs: 10_000,
    waitReadyTimeoutMs: 2_000,
    screenshotTimeoutMs: 3_000,
    stepTimeoutMs: 15_000
  };

  try {
    const startedAt = Date.now();
    const plan = await executeTargetViewportPlan({
      targetIds: ['timeline', 'reports'],
      viewports: ['desktop'],
      evidenceRoot,
      runPair: ({ targetId, viewportName }) => runSyntheticCaptureStep({
        context,
        url: targetUrls[targetId],
        targetId,
        viewportName,
        evidenceRoot,
        budgets: longShellBudget
      })
    });
    const elapsedMs = Date.now() - startedAt;

    // Must fail promptly on the shell-failed event rather than burning the 10s readiness timeout.
    expect(elapsedMs).toBeLessThan(6_000);
    expect(plan.outcome).toBe('failed');
    expect(plan.results[0]).toMatchObject({ target: 'timeline', viewport: 'desktop', status: 'failed' });
    expect(plan.results[0].failures[0]).toContain('App shell initialization failed: Synthetic registry scope mismatch');
    expect(plan.results[1]).toMatchObject({ target: 'reports', viewport: 'desktop', status: 'passed' });
    expect(hasFreshScreenshot(evidenceRoot, 'reports-desktop.png')).toBe(true);

    fs.writeFileSync(path.join(evidenceRoot, 'report.json'), `${JSON.stringify({ run_id: runId, ...plan })}\n`);
    const exitCode = finalizeUiReviewRun({
      childStatus: 1,
      runRoot,
      targetIds: ['timeline', 'reports'],
      viewports: ['desktop'],
      stableEvidenceRoot,
      logger: createSilentLogger()
    });
    expect(exitCode).toBe(1);
    expect(hasFreshScreenshot(stableEvidenceRoot, 'reports-desktop.png')).toBe(true);
  } finally {
    await closeSafely(context);
    await server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('navigation failure, login redirect, and stalled sibling waitForFunction paths settle cleanly and preserve later captures', async ({ browser }) => {
  const server = await createSyntheticReviewServer();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-review-browser-siblings-'));
  const runId = 'synthetic-siblings-run';
  const runRoot = path.join(scratch, 'runs', runId);
  const evidenceRoot = path.join(runRoot, 'evidence');
  const stableEvidenceRoot = path.join(scratch, 'stable', 'evidence');
  fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });

  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const context = await browser.newContext({ baseURL: server.baseURL });
  const budgets = {
    actionTimeoutMs: 1_500,
    navigationTimeoutMs: 2_000,
    shellReadyTimeoutMs: 1_500,
    waitReadyTimeoutMs: 1_500,
    chartReadyTimeoutMs: 350,
    liveFrameTimeoutMs: 350,
    screenshotTimeoutMs: 3_000,
    stepTimeoutMs: 5_000
  };

  try {
    // Also prove settleOutstandingWait handles a pre-registered page wait when navigation aborts.
    const navPage = await context.newPage();
    try {
      configurePageTimeouts(navPage, budgets);
      await installShellReadinessListeners(navPage, {
        readyEvent: READY_EVENT,
        failedEvent: FAILED_EVENT
      });
      const preWait = waitForShellReady(navPage, { timeoutMs: 2_000 });
      await expect(settleOutstandingWait(
        preWait,
        () => navPage.goto('/abort-nav', { waitUntil: 'domcontentloaded', timeout: 2_000 }),
        { settleTimeoutMs: 300 }
      )).rejects.toThrow();
    } finally {
      await closeSafely(navPage);
    }

    const plan = await executeTargetViewportPlan({
      targetIds: ['overview', 'timeline', 'trends', 'reports'],
      viewports: ['desktop'],
      evidenceRoot,
      runPair: ({ targetId, viewportName }) => {
        if (targetId === 'overview') {
          return runSyntheticCaptureStep({
            context,
            url: '/stalled-live-frame',
            targetId,
            viewportName,
            evidenceRoot,
            budgets,
            extraWait: page => waitForFunctionBounded(page, () => {
              const image = document.querySelector('#overview-grid .overview-card [data-overview-live-image]');
              return Boolean(image && !image.hidden && image.complete && image.naturalWidth > 0);
            }, { timeoutMs: budgets.liveFrameTimeoutMs, label: 'Overview live camera frame decode' })
          });
        }
        if (targetId === 'timeline') {
          return runSyntheticCaptureStep({
            context,
            url: '/redirect-login',
            targetId,
            viewportName,
            evidenceRoot,
            budgets
          });
        }
        if (targetId === 'trends') {
          return runSyntheticCaptureStep({
            context,
            url: '/stalled-chart',
            targetId,
            viewportName,
            evidenceRoot,
            budgets,
            extraWait: page => waitForFunctionBounded(page, () => {
              const canvas = document.getElementById('chart-sensor-temp');
              const chart = window.Chart?.getChart?.(canvas);
              return Boolean(chart && !chart.destroyed && chart.width > 0 && chart.height > 0);
            }, { timeoutMs: budgets.chartReadyTimeoutMs, label: 'Trends chart render' })
          });
        }
        return runSyntheticCaptureStep({
          context,
          url: '/ready-reports',
          targetId,
          viewportName,
          evidenceRoot,
          budgets
        });
      }
    });

    expect(plan.outcome).toBe('failed');
    expect(plan.results.map(entry => [entry.target, entry.status])).toEqual([
      ['overview', 'failed'],
      ['timeline', 'failed'],
      ['trends', 'failed'],
      ['reports', 'passed']
    ]);
    expect(plan.results[0].failures[0]).toContain('Timed out waiting for Overview live camera frame decode after 350ms.');
    expect(plan.results[1].failures[0]).toMatch(/redirect to \/login/i);
    expect(plan.results[2].failures[0]).toContain('Timed out waiting for Trends chart render after 350ms.');
    expect(hasFreshScreenshot(evidenceRoot, 'reports-desktop.png')).toBe(true);

    fs.writeFileSync(path.join(evidenceRoot, 'report.json'), `${JSON.stringify({ run_id: runId, ...plan })}\n`);
    const logger = createSilentLogger();
    const exitCode = finalizeUiReviewRun({
      childStatus: 1,
      runRoot,
      targetIds: ['overview', 'timeline', 'trends', 'reports'],
      viewports: ['desktop'],
      stableEvidenceRoot,
      logger
    });

    expect(exitCode).toBe(1);
    expect(hasFreshScreenshot(stableEvidenceRoot, 'reports-desktop.png')).toBe(true);
    expect(logger.logs).toContain('UI_REVIEW_SUMMARY passed=1 failed=3 total=4');
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await closeSafely(context);
    await server.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
