const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');
const { TARGET_DEFINITIONS } = require('./ui-review-targets');
const {
  executeTargetViewportPlan,
  primaryScreenshotName,
  redactUiReviewText
} = require('./ui-review-report');
const {
  assertActiveSettingsShell,
  captureOverviewLiveStates,
  captureOverviewMonitorMode,
  captureSettingsDataSupportBackupStates,
  captureSettingsLiveCameraStates,
  createIsolatedLiveFixture,
  ensureSectionExpanded
} = require('./ui-review-live-captures');
const {
  DEFAULT_CAPTURE_BUDGETS,
  closeSafely,
  computeAggregateTestTimeoutMs,
  configurePageTimeouts,
  installShellReadinessListeners,
  navigateAndWaitForShellReady,
  runBoundedCaptureStep,
  waitForFunctionBounded,
  waitForShellReady,
  waitForStableFrames
} = require('./ui-review-wait');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const ANCHOR_DATE = '2026-07-17';
const STABLE_ARTIFACT_ROOT = path.join(__dirname, '..', '.tmp', 'ui-review', 'evidence');
const ARTIFACT_ROOT = process.env.UI_REVIEW_RUN_ROOT
  ? path.join(process.env.UI_REVIEW_RUN_ROOT, 'evidence')
  : STABLE_ARTIFACT_ROOT;
const SETUP_TOKEN = process.env.UI_REVIEW_SETUP_TOKEN;
const SYNTHETIC_CREDENTIALS = Object.freeze({
  username: 'UiReviewFixture',
  email: 'ui-review@example.invalid',
  password: 'synthetic-ui-review-password'
});
const VIEWPORTS = Object.freeze({
  desktop: { width: 1440, height: 1000 },
  mobile: { width: 390, height: 844 }
});
const TARGETS = new Map(TARGET_DEFINITIONS.map(target => [target.id, target]));
const LIVE_CAPTURE_TARGETS = new Set(['overview', 'settings/setup-hardware', 'settings/data-support']);

function reviewOptions() {
  if (!process.env.UI_REVIEW_OPTIONS) {
    throw new Error('UI_REVIEW_OPTIONS is missing. Run this spec through npm run test:ui:review.');
  }
  const options = JSON.parse(process.env.UI_REVIEW_OPTIONS);
  if (!Array.isArray(options.targetIds) || !options.targetIds.length) {
    throw new Error('Targeted UI review resolved no targets.');
  }
  if (!Array.isArray(options.viewports) || !options.viewports.length) {
    throw new Error('Targeted UI review resolved no viewports.');
  }
  if (options.targetIds.some(id => !TARGETS.has(id))) {
    throw new Error('Targeted UI review received an unknown canonical target ID.');
  }
  return options;
}

function redact(value) {
  return redactUiReviewText(value, {
    setupToken: SETUP_TOKEN,
    username: SYNTHETIC_CREDENTIALS.username,
    email: SYNTHETIC_CREDENTIALS.email,
    password: SYNTHETIC_CREDENTIALS.password
  });
}

function writeReport(report) {
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true, mode: 0o700 });
  const reportPath = path.join(ARTIFACT_ROOT, 'report.json');
  const temporaryPath = `${reportPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryPath, reportPath);
  return reportPath;
}

async function installReviewGuards(page) {
  await installShellReadinessListeners(page, {
    readyEvent: 'terrarium-app-shell-ready',
    failedEvent: 'terrarium-app-shell-failed'
  });
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

function recordBrowserFailures(page, failures) {
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const source = (typeof message.location === 'function' ? message.location()?.url : '') || '';
    if (/\/api\/cameras\/[^/]+\/live/.test(source)) return;
    // Chromium also reports a failed request as a bare console error without a location URL;
    // suppress only the deliberate live-fallback statuses the IR-03 capture exercises.
    if (!source && /Failed to load resource.*status of (424|502|503|504)/.test(message.text())) return;
    failures.push(`console: ${message.text()}`);
  });
  page.on('pageerror', error => failures.push(`page: ${error.message}`));
  page.on('response', response => {
    const url = new URL(response.url());
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) return;
    if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.pathname.startsWith('/api/') && response.status() >= 400) {
      failures.push(`api: ${response.request().method()} ${url.pathname} ${response.status()}`);
    }
  });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) return;
    if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.pathname.startsWith('/api/')) {
      failures.push(`api-network: ${request.method()} ${url.pathname} ${request.failure()?.errorText || 'failed'}`);
    }
  });
}

async function ensureOwnerAccountConfigured(request, budgets = DEFAULT_CAPTURE_BUDGETS) {
  if (!SETUP_TOKEN) throw new Error('The isolated Local Auth setup token was not provided by the Playwright config.');
  const timeout = budgets.apiRequestTimeoutMs;
  const status = await request.get('/api/auth/status', { timeout });
  expect(status.ok(), 'Local Auth status must use the real protected endpoint.').toBeTruthy();
  const authStatus = await status.json();
  if (!authStatus.configured) {
    const setup = await request.post('/api/auth/setup', {
      data: {
        setupToken: SETUP_TOKEN,
        username: SYNTHETIC_CREDENTIALS.username,
        email: SYNTHETIC_CREDENTIALS.email,
        password: SYNTHETIC_CREDENTIALS.password,
        confirmPassword: SYNTHETIC_CREDENTIALS.password
      },
      timeout
    });
    expect(setup.ok(), 'The isolated Local Auth setup request must succeed.').toBeTruthy();
  }
}

async function createIsolatedDemoFixture({ browser, baseURL, budgets = DEFAULT_CAPTURE_BUDGETS }) {
  const timeout = budgets.apiRequestTimeoutMs;
  const demoContext = await browser.newContext({
    baseURL,
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles'
  });
  try {
    const login = await demoContext.request.post('/api/auth/login', {
      data: {
        email: SYNTHETIC_CREDENTIALS.email,
        password: SYNTHETIC_CREDENTIALS.password
      },
      timeout
    });
    expect(login.ok(), 'The isolated Local Auth HTTP login must succeed for Demo fixture.').toBeTruthy();

    const provision = await demoContext.request.post('/api/demo/reset', {
      data: { anchorDate: ANCHOR_DATE },
      timeout
    });
    expect(provision.ok(), 'The deterministic Arcadia fixture must provision through the real API.').toBeTruthy();
    expect((await provision.json()).anchorDate).toBe(ANCHOR_DATE);

    const demoStatus = await (await demoContext.request.get('/api/demo/status', { timeout })).json();
    expect(demoStatus.provisioned, 'Demo fixture session must be actively provisioned.').toBe(true);
    expect(demoStatus.terrariumId).toBe('demo-arcadia');
    return demoContext;
  } catch (error) {
    await closeSafely(demoContext);
    throw error;
  }
}

function targetUrl(target) {
  if (!target.protected) return '/login';
  const params = new URLSearchParams({
    terrarium: 'demo-arcadia',
    date: ANCHOR_DATE,
    tab: target.tab
  });
  if (target.settings) params.set('settings', target.settings);
  return `/?${params.toString()}`;
}

async function assertNoHorizontalOverflow(page, targetId, viewportName) {
  const overflow = await page.evaluate(() => ({
    body: document.body.scrollWidth,
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth
  }));
  expect(
    Math.max(overflow.body, overflow.document),
    `${targetId} has horizontal overflow at ${viewportName}.`
  ).toBeLessThanOrEqual(overflow.viewport + 1);
}

async function waitForProtectedTarget(page, target, budgets = DEFAULT_CAPTURE_BUDGETS) {
  await navigateAndWaitForShellReady(page, targetUrl(target), {
    navigationTimeoutMs: budgets.navigationTimeoutMs,
    shellReadyTimeoutMs: budgets.shellReadyTimeoutMs,
    rejectLoginRedirect: true
  });
  await expect(page.locator('#demo-mode-ribbon')).toBeVisible();
  await expect(page.locator(`#${target.tab}`)).toHaveClass(/active/);
  if (target.settings) {
    await assertActiveSettingsShell(page, target.settings, target.panel, expect);
  }
  await expect(page.locator(target.ready).first()).toBeVisible();

  if (target.id === 'overview') {
    await expect(page.locator('#overview-grid .overview-card')).toContainText('Arcadia');
  } else if (target.id === 'timeline') {
    await expect(page.locator('#timeline-list .timeline-entry-camera, #timeline-list .timeline-entry-upload, #timeline-list .timeline-entry-note').first()).toBeVisible();
  } else if (target.id === 'trends') {
    await expect(page.locator('#sensor-trends-meta')).toContainText('usable rows');
    await waitForFunctionBounded(page, () => ['chart-sensor-temp', 'chart-sensor-humidity', 'chart-sensor-gradient'].every(id => {
      const canvas = document.getElementById(id);
      const chart = window.Chart?.getChart?.(canvas);
      return chart && !chart.destroyed && chart.width > 0 && chart.height > 0;
    }), { timeoutMs: budgets.chartReadyTimeoutMs, label: 'Trends chart render' });
  } else if (target.id === 'reports') {
    await expect(page.locator('#tab-reports-heading')).toBeVisible();
    await expect(page.locator('#reports-form')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('#btn-generate-report')).toBeVisible();
    await expect(page.locator('#btn-generate-report')).toBeEnabled();
    await expect(page.locator('#btn-reload-report')).toBeVisible();
    await expect(page.locator('#btn-reload-report')).toBeEnabled();
    await expect(page.locator('#reports-scope-blocked')).toBeHidden();
    await expect(page.locator('#reports-error')).toBeHidden();
    await expect(page.locator('#fleet-review-queue')).toBeVisible();
    await expect(page.locator('#btn-fleet-review-refresh')).toBeEnabled();
    await expect(page.locator('#fleet-review-error')).toBeHidden();
    await expect(page.locator('#fleet-review-active')).not.toBeEmpty();
  } else if (target.id === 'settings/data-support') {
    await expect(page.locator('#data-protection-section')).toBeHidden();
    await ensureSectionExpanded(page, '#support-diagnostics-section', expect);
    await expect(page.locator('#support-diagnostics-demo-unavailable')).toBeVisible();
    await expect(page.locator('#support-diagnostics-live-controls')).toBeHidden();
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function waitForLoginTarget(page, budgets = DEFAULT_CAPTURE_BUDGETS) {
  await page.goto('/login', { waitUntil: 'domcontentloaded', timeout: budgets.navigationTimeoutMs });
  await waitForFunctionBounded(page, () => window.__ttAuthStatusReady !== undefined, {
    timeoutMs: budgets.waitReadyTimeoutMs,
    label: 'Login auth status readiness'
  });
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.locator('#auth-form')).toBeVisible();
  await expect(page.locator('#setup-token-field')).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function capturePrimaryTarget({
  browser,
  demoContext,
  baseURL,
  target,
  viewportName,
  artifactRoot,
  budgets = DEFAULT_CAPTURE_BUDGETS,
  trackResource
}) {
  const viewport = VIEWPORTS[viewportName];
  expect(viewport, `Unsupported UI-review viewport: ${viewportName}`).toBeTruthy();

  const failures = [];
  let loginContext = null;
  let reviewPage = null;

  try {
    if (target.protected) {
      reviewPage = await demoContext.newPage();
      if (typeof trackResource === 'function') trackResource(reviewPage);
      configurePageTimeouts(reviewPage, budgets);
      await reviewPage.setViewportSize(viewport);
    } else {
      loginContext = await browser.newContext({
        baseURL,
        locale: 'en-US',
        timezoneId: 'America/Los_Angeles',
        viewport
      });
      if (typeof trackResource === 'function') trackResource(loginContext);
      reviewPage = await loginContext.newPage();
      if (typeof trackResource === 'function') trackResource(reviewPage);
      configurePageTimeouts(reviewPage, budgets);
    }

    await installReviewGuards(reviewPage);
    recordBrowserFailures(reviewPage, failures);

    if (target.protected) await waitForProtectedTarget(reviewPage, target, budgets);
    else await waitForLoginTarget(reviewPage, budgets);

    await waitForStableFrames(reviewPage, { timeoutMs: budgets.waitReadyTimeoutMs });
    await assertNoHorizontalOverflow(reviewPage, target.id, viewportName);

    const screenshotName = primaryScreenshotName(target.id, viewportName);
    const screenshotPath = path.join(artifactRoot, screenshotName);
    await reviewPage.screenshot({
      path: screenshotPath,
      animations: 'disabled',
      caret: 'hide',
      timeout: budgets.screenshotTimeoutMs
    });

    return {
      capture: {
        target: target.id,
        viewport: viewportName,
        route: target.protected ? '/' : '/login',
        state: target.protected
          ? { tab: target.tab, settings: target.settings || null, fixture: 'demo' }
          : { fixture: 'unauthenticated' },
        screenshot: path.relative(REPO_ROOT, path.join(STABLE_ARTIFACT_ROOT, screenshotName))
      },
      failures
    };
  } finally {
    if (loginContext) await closeSafely(loginContext);
    else if (reviewPage) await closeSafely(reviewPage);
  }
}

async function runIsolatedStep(label, fn, captures, failures, budgets = DEFAULT_CAPTURE_BUDGETS) {
  const trackedResources = new Set();
  const trackResource = resource => {
    if (resource) trackedResources.add(resource);
  };
  const timeoutMs = budgets.stepTimeouts?.[label] || DEFAULT_CAPTURE_BUDGETS.stepTimeouts.primary;

  try {
    const result = await runBoundedCaptureStep({
      label,
      timeoutMs,
      run: () => fn(trackResource),
      onTimeout: async () => {
        await Promise.all([...trackedResources].map(resource => closeSafely(resource)));
      }
    });
    if (result?.capture) captures.push(result.capture);
    if (Array.isArray(result?.captures)) captures.push(...result.captures);
    if (Array.isArray(result?.failures)) {
      for (const failure of result.failures) {
        failures.push(`[${label}] ${failure}`);
      }
    }
  } catch (error) {
    failures.push(`[${label}] ${error && error.message ? error.message : String(error)}`);
  }
}

async function executeSinglePair({ browser, demoContext, liveContext, liveSetupError, baseURL, targetId, viewportName, budgets = DEFAULT_CAPTURE_BUDGETS }) {
  const target = TARGETS.get(targetId);
  const viewport = VIEWPORTS[viewportName];
  const captures = [];
  const failures = [];

  await runIsolatedStep('primary', trackResource => capturePrimaryTarget({
    browser,
    demoContext,
    baseURL,
    target,
    viewportName,
    artifactRoot: ARTIFACT_ROOT,
    budgets,
    trackResource
  }), captures, failures, budgets);

  // A secondary hardware fixture failure must not erase unrelated page results or prevent
  // the primary Demo capture for this pair.
  if (liveSetupError && LIVE_CAPTURE_TARGETS.has(targetId)) {
    failures.push(liveSetupError);
    return { captures, failures };
  }

  const sharedLiveArgs = {
    liveContext,
    viewport,
    viewportName,
    anchorDate: ANCHOR_DATE,
    artifactRoot: ARTIFACT_ROOT,
    stableArtifactRoot: STABLE_ARTIFACT_ROOT,
    installReviewGuards,
    recordBrowserFailures,
    waitForShellReady,
    waitForStableFrames,
    assertNoHorizontalOverflow,
    expect,
    budgets
  };

  if (targetId === 'overview') {
    await runIsolatedStep('overview-live', trackResource => captureOverviewLiveStates({ ...sharedLiveArgs, trackResource }), captures, failures, budgets);
    await runIsolatedStep('overview-monitor', trackResource => captureOverviewMonitorMode({ ...sharedLiveArgs, trackResource }), captures, failures, budgets);
  }
  if (targetId === 'settings/setup-hardware') {
    await runIsolatedStep('settings-live-camera', trackResource => captureSettingsLiveCameraStates({ ...sharedLiveArgs, trackResource }), captures, failures, budgets);
  }
  if (targetId === 'settings/data-support') {
    await runIsolatedStep('settings-data-support-backup', trackResource => captureSettingsDataSupportBackupStates({ ...sharedLiveArgs, trackResource }), captures, failures, budgets);
  }

  return { captures, failures };
}

function buildSetupFailureResults(options, message) {
  const results = [];
  const failures = [];
  const cleanMessage = redact(message);
  for (const targetId of options.targetIds) {
    for (const viewportName of options.viewports) {
      results.push({
        target: targetId,
        viewport: viewportName,
        status: 'failed',
        captures: [],
        failures: [cleanMessage]
      });
      failures.push(redact(`${targetId} [${viewportName}]: ${cleanMessage}`));
    }
  }
  return {
    outcome: 'failed',
    results,
    captures: [],
    failures,
    failureMessage: cleanMessage
  };
}

test('targeted authenticated UI review captures only resolved surfaces', async ({ browser, page }) => {
  const options = reviewOptions();
  const budgets = DEFAULT_CAPTURE_BUDGETS;
  test.setTimeout(computeAggregateTestTimeoutMs(options.targetIds, options.viewports, budgets));
  const baseURL = new URL(test.info().project.use.baseURL).origin;
  const needsDemo = options.targetIds.some(id => TARGETS.get(id)?.protected);
  const needsLive = options.targetIds.some(id => LIVE_CAPTURE_TARGETS.has(id));

  let demoContext = null;
  let liveContext = null;
  let liveSetupError = null;
  let planResult = null;

  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true, mode: 0o700 });

  try {
    await ensureOwnerAccountConfigured(page.request, budgets);
    if (needsDemo) {
      demoContext = await createIsolatedDemoFixture({ browser, baseURL, budgets });
    }
    if (needsLive) {
      try {
        liveContext = await createIsolatedLiveFixture({
          browser,
          baseURL,
          credentials: SYNTHETIC_CREDENTIALS,
          demoContext,
          expect,
          budgets
        });
      } catch (error) {
        liveSetupError = `[non-demo fixture] ${redact(error.message || 'Setup failed')}`;
      }
    }

    planResult = await executeTargetViewportPlan({
      targetIds: options.targetIds,
      viewports: options.viewports,
      evidenceRoot: ARTIFACT_ROOT,
      redact,
      runPair: ({ targetId, viewportName }) => executeSinglePair({
        browser,
        demoContext,
        liveContext,
        liveSetupError,
        baseURL,
        targetId,
        viewportName,
        budgets
      })
    });
  } catch (error) {
    planResult = buildSetupFailureResults(options, error && error.message ? error.message : String(error));
  } finally {
    await Promise.all([closeSafely(liveContext), closeSafely(demoContext)]);

    const finalPlan = planResult || buildSetupFailureResults(options, 'Targeted UI review exited without completing.');
    const reportPath = writeReport({
      schema_version: 1,
      run_id: process.env.UI_REVIEW_RUN_ID || null,
      generated_at: new Date().toISOString(),
      redacted: true,
      fixture: needsDemo && needsLive ? 'isolated-arcadia+live' : needsDemo ? 'isolated-arcadia' : 'isolated-auth',
      outcome: finalPlan.outcome,
      mode: options.mode,
      note: options.note,
      targets: options.targetIds,
      viewports: options.viewports,
      changed_files: options.changedFiles || [],
      changed_mappings: options.mappings || [],
      results: finalPlan.results,
      captures: finalPlan.captures,
      failures: finalPlan.failures,
      failure_message: finalPlan.failureMessage
    });
    console.log(`UI_REVIEW_REPORT ${path.relative(REPO_ROOT, reportPath)}`);
  }

  expect(
    planResult.outcome,
    planResult.failureMessage || planResult.failures.join('\n') || 'Targeted UI review failed.'
  ).toBe('passed');
});
