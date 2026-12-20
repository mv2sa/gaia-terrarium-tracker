'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { crc32 } = require('node:zlib');
const {
  TARGET_DEFINITIONS,
  TARGET_IDS,
  classifyChangedFile,
  parseUiReviewArgs,
  resolveUiReviewTargets
} = require('./arcadia-browser/ui-review-targets');
const {
  executeTargetViewportPlan,
  hasFreshScreenshot,
  primaryScreenshotName,
  readAndValidateUiReviewReport,
  redactUiReviewText,
  validateUiReviewReport
} = require('./arcadia-browser/ui-review-report');
const {
  finalizeUiReviewRun,
  run
} = require('./arcadia-browser/ui-review-cli');
const {
  LIVE_REVIEW_ENCLOSURE
} = require('./arcadia-browser/ui-review-live-captures');
const {
  DEFAULT_CAPTURE_BUDGETS,
  closeSafely,
  closeReviewContexts,
  computeAggregateTestTimeoutMs,
  configurePageTimeouts,
  installShellReadinessListeners,
  navigateAndWaitForShellReady,
  pairStepBudgetMs,
  runBoundedCaptureStep,
  runIsolatedStep,
  settleOutstandingWait,
  waitForFunctionBounded,
  waitForShellReady
} = require('./arcadia-browser/ui-review-wait');

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function makeScratchDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function writeFakePng(dir, fileName) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, TINY_PNG);
  return filePath;
}

function silentLogger() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: message => logs.push(String(message)),
    error: message => errors.push(String(message))
  };
}

test('canonical targets include reports and use active Settings shell + stable Data & Support readiness', () => {
  const byId = new Map(TARGET_DEFINITIONS.map(target => [target.id, target]));

  expect(TARGET_IDS).toContain('reports');
  expect(byId.get('reports')).toEqual({
    id: 'reports',
    kind: 'page',
    protected: true,
    tab: 'tab-reports',
    ready: '#reports-form'
  });

  const dataSupport = byId.get('settings/data-support');
  expect(dataSupport).toEqual({
    id: 'settings/data-support',
    kind: 'page',
    protected: true,
    tab: 'tab-settings',
    settings: 'data-support',
    panel: '#settings-subpage-data-support',
    ready: '#support-diagnostics-section'
  });
  expect(dataSupport.ready).not.toBe('#data-protection-section');

  const settingsTargets = TARGET_DEFINITIONS.filter(target => target.id.startsWith('settings/'));
  expect(settingsTargets).toHaveLength(6);
  for (const target of settingsTargets) {
    expect(target.panel).toMatch(/^#settings-subpage-/);
    expect(target.ready).toBeTruthy();
  }

  const parsed = parseUiReviewArgs(['--page', 'overview,reports,settings/data-support', '--viewport', 'desktop,mobile']);
  expect(parsed.errors).toEqual([]);
  expect(resolveUiReviewTargets(parsed).targets.map(target => target.id)).toEqual([
    'overview',
    'reports',
    'settings/data-support'
  ]);
});

test('changed-file rules conservatively map Reports, Fleet Review, Troubleshooter, Keeper AI, Backup, and Experimental switches', () => {
  expect(classifyChangedFile('public/app/features/reports/index.js').targetIds).toEqual(['reports']);
  expect(classifyChangedFile('public/app/features/fleet-review/render.js').targetIds).toEqual(['overview', 'reports']);
  expect(classifyChangedFile('public/app/features/troubleshooter/index.js').targetIds).toEqual(['reports', 'settings/data-support']);
  expect(classifyChangedFile('public/app/features/keeper-ai/review.js').targetIds).toEqual(['overview', 'reports', 'settings/data-support']);
  expect(classifyChangedFile('public/app/features/backup-restore/selective-export.js').targetIds).toEqual(['settings/data-support']);
  expect(classifyChangedFile('public/app/features/data-protection.js').targetIds).toEqual(['settings/data-support']);
  expect(classifyChangedFile('public/app/features/experimental-features.js').targetIds).toEqual([
    'reports',
    'settings/setup-hardware',
    'settings/timelapse-capture',
    'settings/residents-care',
    'settings/environmental-setup',
    'settings/bioactive-inventory',
    'settings/data-support'
  ]);

  const htmlResolved = resolveUiReviewTargets({
    ...parseUiReviewArgs(['--changed']),
    changedFiles: ['public/html/06-tab-report.html']
  });
  expect(htmlResolved.targets.map(target => target.id)).toContain('reports');
  expect(htmlResolved.targets.map(target => target.id)).not.toContain('login');
});

test('live fixture enclosure stays non-demo and harness drops obsolete Go live expectation and Demo status spoofing', () => {
  expect(LIVE_REVIEW_ENCLOSURE.id).not.toMatch(/^demo-/);
  expect(LIVE_REVIEW_ENCLOSURE.has_live_camera).toBe(true);
  expect(LIVE_REVIEW_ENCLOSURE.has_camera).toBe(false);

  const specSource = fs.readFileSync(path.join(__dirname, 'arcadia-browser', 'ui-review.spec.js'), 'utf8');
  const liveSource = fs.readFileSync(path.join(__dirname, 'arcadia-browser', 'ui-review-live-captures.js'), 'utf8');
  const combined = `${specSource}\n${liveSource}`;

  expect(combined).not.toMatch(/toHaveText\(['"]Go live['"]\)/);
  expect(combined).not.toMatch(/route\(['"`]\*\*\/api\/demo\/status/);
});

test('executeTargetViewportPlan preserves all other requested target × viewport captures when one fails', async () => {
  const scratch = makeScratchDir('ui-review-plan');
  const evidenceRoot = path.join(scratch, 'evidence');
  const visited = [];

  try {
    const plan = await executeTargetViewportPlan({
      targetIds: ['overview', 'reports', 'settings/data-support'],
      viewports: ['desktop', 'mobile'],
      evidenceRoot,
      redact: value => redactUiReviewText(value, {
        setupToken: 'secret-setup-token',
        email: 'owner@example.invalid'
      }),
      runPair: async ({ targetId, viewportName }) => {
        visited.push(`${targetId}:${viewportName}`);
        if (targetId === 'overview' && viewportName === 'desktop') {
          throw new Error('\u001B[31mFailure with secret-setup-token for owner@example.invalid at http://127.0.0.1:4444/api/test?token=abc\u001B[0m');
        }
        const fileName = primaryScreenshotName(targetId, viewportName);
        writeFakePng(evidenceRoot, fileName);
        return {
          captures: [{
            target: targetId,
            viewport: viewportName,
            route: '/',
            screenshot: `tests/.tmp/ui-review/evidence/${fileName}`
          }],
          failures: []
        };
      }
    });

    expect(visited).toEqual([
      'overview:desktop',
      'overview:mobile',
      'reports:desktop',
      'reports:mobile',
      'settings/data-support:desktop',
      'settings/data-support:mobile'
    ]);
    expect(plan.outcome).toBe('failed');
    expect(plan.results).toHaveLength(6);
    expect(plan.results[0]).toMatchObject({
      target: 'overview',
      viewport: 'desktop',
      status: 'failed',
      captures: []
    });
    expect(plan.results[0].failures[0]).not.toContain('secret-setup-token');
    expect(plan.results[0].failures[0]).not.toContain('owner@example.invalid');
    expect(plan.results[0].failures[0]).not.toContain('?token=abc');
    expect(plan.results[0].failures[0]).toContain('[redacted-token]');
    expect(plan.results[0].failures[0]).toContain('[redacted-email]');

    const passedEntries = plan.results.slice(1);
    expect(passedEntries.map(entry => entry.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
    expect(plan.captures).toHaveLength(5);
    expect(plan.failureMessage).toContain('1 of 6 target × viewport capture(s) failed');
    expect(plan.failureMessage).toContain('overview (desktop)');

    const validation = validateUiReviewReport(plan, {
      targetIds: ['overview', 'reports', 'settings/data-support'],
      viewports: ['desktop', 'mobile'],
      evidenceRoot
    });
    expect(validation).toEqual({
      ok: true,
      errors: [],
      passedCount: 5,
      failedCount: 1,
      totalCount: 6
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('Windows references pass both checks, but corrupt image data cannot replace good evidence', async () => {
  const root = makeScratchDir('ui-review-png');
  try {
    const runRoot = path.join(root, 'current'), evidenceRoot = path.join(runRoot, 'evidence');
    const stableEvidenceRoot = path.join(root, 'stable');
    const file = writeFakePng(evidenceRoot, 'reports-desktop.png');
    const old = writeFakePng(stableEvidenceRoot, 'old.png');
    const options = { targetIds: ['reports'], viewports: ['desktop'], evidenceRoot };
    const shot = { target: 'reports', viewport: 'desktop', screenshot: 'tests\\.tmp\\ui-review\\evidence\\reports-desktop.png' };
    const plan = await executeTargetViewportPlan({ ...options, runPair: async () => ({ captures: [shot] }) });
    expect(plan.outcome).toBe('passed');
    expect(validateUiReviewReport(plan, options).ok).toBe(true);
    fs.writeFileSync(path.join(evidenceRoot, 'report.json'), JSON.stringify({ ...plan, run_id: 'current' }));
    const broken = Buffer.from(TINY_PNG);
    broken[41] ^= 1;
    const updatedCrc = Buffer.from(broken);
    updatedCrc.writeUInt32BE(crc32(updatedCrc.subarray(37, 52)), 52);
    for (const bytes of [Buffer.concat([TINY_PNG.subarray(0, 43), TINY_PNG.subarray(44)]), broken, updatedCrc]) {
      fs.writeFileSync(file, bytes);
      expect(hasFreshScreenshot(evidenceRoot, shot.screenshot)).toBe(false);
      expect(finalizeUiReviewRun({ ...options, runRoot, stableEvidenceRoot, childStatus: 0, logger: silentLogger() })).toBe(1);
      expect(fs.readFileSync(old)).toEqual(TINY_PNG);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a wrong viewport, a truncated PNG and an older report cannot stand in for fresh evidence', () => {
  const evidenceRoot = makeScratchDir('ui-review-freshness');
  try {
    const name = 'reports-desktop.png';
    const file = writeFakePng(evidenceRoot, name);
    const options = { targetIds: ['reports'], viewports: ['desktop'], evidenceRoot };
    const capture = { target: 'reports', viewport: 'mobile', screenshot: name };
    const report = { run_id: 'old', outcome: 'passed', results: [
      { target: 'reports', viewport: 'desktop', status: 'passed', captures: [capture], failures: [] }
    ] };
    expect(validateUiReviewReport(report, options).ok).toBe(false);
    capture.viewport = 'desktop';
    expect(validateUiReviewReport(report, options).ok).toBe(true);
    expect(validateUiReviewReport(report, { ...options, runId: 'current' }).ok).toBe(false);
    expect(hasFreshScreenshot(evidenceRoot, `some-other-run/${name}`)).toBe(false);
    fs.truncateSync(file, TINY_PNG.length - 1);
    expect(validateUiReviewReport(report, options).ok).toBe(false);
  } finally { fs.rmSync(evidenceRoot, { recursive: true, force: true }); }
});

test('executeTargetViewportPlan and validateUiReviewReport reject missing screenshots, silent omissions, and path traversal', async () => {
  const scratch = makeScratchDir('ui-review-validate');
  const evidenceRoot = path.join(scratch, 'evidence');
  fs.mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });

  try {
    expect(hasFreshScreenshot(evidenceRoot, '../escape.png')).toBe(false);

    const silentPlan = await executeTargetViewportPlan({
      targetIds: ['reports'],
      viewports: ['desktop', 'mobile'],
      evidenceRoot,
      runPair: async ({ viewportName }) => {
        if (viewportName === 'desktop') {
          return {
            captures: [{ target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }],
            failures: []
          };
        }
        return { captures: [], failures: [] };
      }
    });

    expect(silentPlan.outcome).toBe('failed');
    expect(silentPlan.results[0].status).toBe('failed');
    expect(silentPlan.results[0].failures[0]).toMatch(/Fresh screenshot missing or empty/);
    expect(silentPlan.results[1].status).toBe('failed');
    expect(silentPlan.results[1].failures[0]).toMatch(/Missing fresh primary screenshot/);

    const badReport = validateUiReviewReport({
      outcome: 'passed',
      results: [
        {
          target: 'reports',
          viewport: 'desktop',
          status: 'passed',
          captures: [{ target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }],
          failures: []
        },
        {
          target: 'reports',
          viewport: 'mobile',
          status: 'failed',
          captures: [],
          failures: []
        }
      ],
      failures: []
    }, {
      targetIds: ['reports', 'overview'],
      viewports: ['desktop', 'mobile'],
      evidenceRoot
    });

    expect(badReport.ok).toBe(false);
    expect(badReport.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('lacks its fresh primary screenshot (reports-desktop.png)'),
      expect.stringContaining('Failed entry for reports (mobile) is missing a specific failure message'),
      expect.stringContaining('Missing result for requested overview (desktop)'),
      expect.stringContaining('Report outcome is "passed"')
    ]));

    const missingReport = readAndValidateUiReviewReport(evidenceRoot, {
      targetIds: ['reports'],
      viewports: ['desktop']
    });
    expect(missingReport.exists).toBe(false);
    expect(missingReport.validation.ok).toBe(false);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('CLI finalizeUiReviewRun publishes preserved evidence and exits non-zero on partial failure or invalid zero-exit run', () => {
  const scratch = makeScratchDir('ui-review-finalize');
  try {
    const runRoot = path.join(scratch, 'runs', 'partial-run');
    const runEvidence = path.join(runRoot, 'evidence');
    const stableEvidence = path.join(scratch, 'stable', 'evidence');
    fs.mkdirSync(path.join(runRoot, 'workspace'), { recursive: true });
    writeFakePng(runEvidence, 'reports-desktop.png');
    fs.writeFileSync(path.join(runEvidence, 'report.json'), JSON.stringify({
      run_id: 'partial-run',
      outcome: 'failed',
      results: [
        {
          target: 'reports',
          viewport: 'desktop',
          status: 'passed',
          captures: [{ target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }],
          failures: []
        },
        {
          target: 'overview',
          viewport: 'desktop',
          status: 'failed',
          captures: [],
          failures: ['[overview-live] expected live badge']
        }
      ],
      captures: [{ target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }],
      failures: ['overview [desktop]: [overview-live] expected live badge']
    }));

    const partialLogger = silentLogger();
    const partialExit = finalizeUiReviewRun({
      childStatus: 1,
      runRoot,
      targetIds: ['reports', 'overview'],
      viewports: ['desktop'],
      stableEvidenceRoot: stableEvidence,
      logger: partialLogger
    });

    expect(partialExit).toBe(1);
    expect(fs.existsSync(path.join(stableEvidence, 'reports-desktop.png'))).toBe(true);
    expect(fs.existsSync(path.join(stableEvidence, 'report.json'))).toBe(true);
    expect(fs.existsSync(path.join(runRoot, 'workspace'))).toBe(true);
    expect(partialLogger.logs).toEqual(expect.arrayContaining(['UI_REVIEW_SUMMARY passed=1 failed=1 total=2']));
    expect(partialLogger.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('overview (desktop): [overview-live] expected live badge')
    ]));

    const silentZeroRoot = path.join(scratch, 'runs', 'incomplete-zero');
    const silentZeroEvidence = path.join(silentZeroRoot, 'evidence');
    fs.mkdirSync(silentZeroEvidence, { recursive: true });
    fs.writeFileSync(path.join(silentZeroEvidence, 'report.json'), JSON.stringify({
      run_id: 'incomplete-zero',
      outcome: 'passed',
      results: [],
      captures: [],
      failures: []
    }));

    const zeroLogger = silentLogger();
    const zeroExit = finalizeUiReviewRun({
      childStatus: 0,
      runRoot: silentZeroRoot,
      targetIds: ['reports'],
      viewports: ['desktop'],
      stableEvidenceRoot: path.join(scratch, 'stable-zero', 'evidence'),
      logger: zeroLogger
    });

    expect(zeroExit).toBe(1);
    expect(zeroLogger.errors).toEqual(expect.arrayContaining([
      expect.stringContaining('Missing result for requested reports (desktop)')
    ]));
    expect(fs.existsSync(silentZeroRoot)).toBe(true);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('CLI run() enforces end-to-end target resolution, clean pass workspace removal, and meaningful failure exit', async () => {
  const scratch = makeScratchDir('ui-review-cli');
  const registryDir = path.join(scratch, 'active');
  const runsRoot = path.join(scratch, 'runs');
  const stableEvidenceRoot = path.join(scratch, 'stable', 'evidence');

  try {
    const passLogger = silentLogger();
    let capturedOptions = null;
    const passCode = await run(['--page', 'reports,settings/data-support', '--viewport', 'desktop'], {
      runId: 'run-pass',
      registryDir,
      runsRoot,
      stableEvidenceRoot,
      settleMs: 0,
      portImpl: async () => 41234,
      logger: passLogger,
      spawnImpl: (_cmd, _args, opts) => {
        capturedOptions = JSON.parse(opts.env.UI_REVIEW_OPTIONS);
        const evidenceDir = path.join(opts.env.UI_REVIEW_RUN_ROOT, 'evidence');
        writeFakePng(evidenceDir, 'reports-desktop.png');
        writeFakePng(evidenceDir, 'settings--data-support-desktop.png');
        fs.writeFileSync(path.join(evidenceDir, 'report.json'), JSON.stringify({
          run_id: opts.env.UI_REVIEW_RUN_ID,
          outcome: 'passed',
          results: [
            {
              target: 'reports',
              viewport: 'desktop',
              status: 'passed',
              captures: [{ target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }],
              failures: []
            },
            {
              target: 'settings/data-support',
              viewport: 'desktop',
              status: 'passed',
              captures: [{ target: 'settings/data-support', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/settings--data-support-desktop.png' }],
              failures: []
            }
          ],
          captures: [
            { target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' },
            { target: 'settings/data-support', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/settings--data-support-desktop.png' }
          ],
          failures: []
        }));
        return { status: 0 };
      }
    });

    expect(passCode).toBe(0);
    expect(capturedOptions.targetIds).toEqual(['reports', 'settings/data-support']);
    expect(capturedOptions.viewports).toEqual(['desktop']);
    expect(fs.existsSync(path.join(stableEvidenceRoot, 'reports-desktop.png'))).toBe(true);
    expect(fs.existsSync(path.join(stableEvidenceRoot, 'settings--data-support-desktop.png'))).toBe(true);
    expect(fs.existsSync(path.join(runsRoot, 'run-pass'))).toBe(false);
    expect(fs.readdirSync(registryDir)).toEqual([]);

    const failLogger = silentLogger();
    const failCode = await run(['--page', 'overview,reports', '--viewport', 'desktop'], {
      runId: 'run-partial-fail',
      registryDir,
      runsRoot,
      stableEvidenceRoot,
      settleMs: 0,
      portImpl: async () => 41235,
      logger: failLogger,
      spawnImpl: (_cmd, _args, opts) => {
        const evidenceDir = path.join(opts.env.UI_REVIEW_RUN_ROOT, 'evidence');
        fs.mkdirSync(path.join(opts.env.UI_REVIEW_RUN_ROOT, 'workspace'), { recursive: true });
        writeFakePng(evidenceDir, 'reports-desktop.png');
        fs.writeFileSync(path.join(evidenceDir, 'report.json'), JSON.stringify({
          run_id: opts.env.UI_REVIEW_RUN_ID,
          outcome: 'failed',
          results: [
            {
              target: 'overview',
              viewport: 'desktop',
              status: 'failed',
              captures: [],
              failures: ['[primary] overview card did not load']
            },
            {
              target: 'reports',
              viewport: 'desktop',
              status: 'passed',
              captures: [{ target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }],
              failures: []
            }
          ],
          captures: [
            { target: 'reports', viewport: 'desktop', screenshot: 'tests/.tmp/ui-review/evidence/reports-desktop.png' }
          ],
          failures: ['overview [desktop]: [primary] overview card did not load']
        }));
        return { status: 1 };
      }
    });

    expect(failCode).toBe(1);
    expect(fs.existsSync(path.join(stableEvidenceRoot, 'reports-desktop.png'))).toBe(true);
    expect(fs.existsSync(path.join(runsRoot, 'run-partial-fail', 'workspace'))).toBe(true);
    expect(fs.readdirSync(registryDir)).toEqual([]);
    expect(failLogger.logs).toEqual(expect.arrayContaining(['UI_REVIEW_SUMMARY passed=1 failed=1 total=2']));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('capture step and wait budgets stay strictly below the aggregate test timeout for all targets', () => {
  const budgets = DEFAULT_CAPTURE_BUDGETS;
  const pages = ['overview', 'reports', 'settings/data-support'];
  const backup = 2 * budgets.stepTimeouts['settings-data-support-backup-single'] + 4 * budgets.apiRequestTimeoutMs;
  expect(pairStepBudgetMs('settings/data-support')).toBeGreaterThanOrEqual(budgets.stepTimeouts.primary + backup);
  expect(computeAggregateTestTimeoutMs(pages, ['desktop'])).toBeGreaterThanOrEqual(
    11 * budgets.apiRequestTimeoutMs + 30000 + pages.reduce((sum, id) => sum + pairStepBudgetMs(id), 0));
  for (const targetId of TARGET_IDS) {
    const pairBudget = pairStepBudgetMs(targetId, DEFAULT_CAPTURE_BUDGETS);
    const singleAggregate = computeAggregateTestTimeoutMs([targetId], ['desktop'], DEFAULT_CAPTURE_BUDGETS);
    const multiAggregate = computeAggregateTestTimeoutMs([targetId, 'reports'], ['desktop', 'mobile'], DEFAULT_CAPTURE_BUDGETS);

    expect(DEFAULT_CAPTURE_BUDGETS.shellReadyTimeoutMs).toBeLessThan(DEFAULT_CAPTURE_BUDGETS.stepTimeouts.primary);
    expect(DEFAULT_CAPTURE_BUDGETS.chartReadyTimeoutMs).toBeLessThan(DEFAULT_CAPTURE_BUDGETS.stepTimeouts.primary);
    expect(DEFAULT_CAPTURE_BUDGETS.liveFrameTimeoutMs).toBeLessThan(DEFAULT_CAPTURE_BUDGETS.stepTimeouts['overview-live']);
    expect(DEFAULT_CAPTURE_BUDGETS.monitorWallTimeoutMs).toBeLessThan(DEFAULT_CAPTURE_BUDGETS.stepTimeouts['overview-monitor']);
    expect(pairBudget).toBeLessThan(singleAggregate);
    expect(pairBudget).toBeLessThan(multiAggregate);
  }

  const specSource = fs.readFileSync(path.join(__dirname, 'arcadia-browser', 'ui-review.spec.js'), 'utf8');
  const liveSource = fs.readFileSync(path.join(__dirname, 'arcadia-browser', 'ui-review-live-captures.js'), 'utf8');
  const combined = `${specSource}\n${liveSource}`;
  expect(combined).not.toMatch(/\bpage\.waitForFunction\s*\(/);
  expect(combined).not.toMatch(/\breviewPage\.waitForFunction\s*\(/);
});

test('waitForShellReady fails explicitly on shell failure, enforces independent deadline, and disposes handle', async () => {
  let disposed = false;
  let receivedTimeout = null;
  const failingPage = {
    waitForFunction: async (_fn, _arg, options) => {
      receivedTimeout = options?.timeout;
      return {
        jsonValue: async () => ({ state: 'failed', message: 'Registry scope mismatch' }),
        dispose: async () => { disposed = true; }
      };
    }
  };

  await expect(waitForShellReady(failingPage, { timeoutMs: 1234 }))
    .rejects.toThrow('App shell initialization failed: Registry scope mismatch');
  expect(receivedTimeout).toBe(1234);
  expect(disposed).toBe(true);

  const stalledPage = {
    waitForFunction: async (_fn, _arg, options) => {
      const error = new Error(`page.waitForFunction: Timeout ${options.timeout}ms exceeded.`);
      error.name = 'TimeoutError';
      throw error;
    }
  };
  await expect(waitForShellReady(stalledPage, { timeoutMs: 550 }))
    .rejects.toThrow('App shell did not report ready within 550ms.');

  const chartTimeoutPage = {
    waitForFunction: async (_fn, _arg, options) => {
      const error = new Error(`page.waitForFunction: Timeout ${options.timeout}ms exceeded.`);
      error.name = 'TimeoutError';
      throw error;
    }
  };
  await expect(waitForFunctionBounded(chartTimeoutPage, () => false, { timeoutMs: 650, label: 'Trends chart render' }))
    .rejects.toThrow('Timed out waiting for Trends chart render after 650ms.');
});

test('navigateAndWaitForShellReady and settleOutstandingWait settle cleanly on navigation failure or login redirect', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    let shellWaitCalled = false;
    const failingNavPage = {
      goto: async () => { throw new Error('net::ERR_CONNECTION_REFUSED'); },
      url: () => 'about:blank'
    };
    await expect(navigateAndWaitForShellReady(failingNavPage, '/?tab=tab-overview', {
      navigationTimeoutMs: 500,
      shellReadyTimeoutMs: 500,
      waitForShellReadyImpl: async () => { shellWaitCalled = true; }
    })).rejects.toThrow('net::ERR_CONNECTION_REFUSED');
    expect(shellWaitCalled).toBe(false);

    const redirectedPage = {
      goto: async () => {},
      url: () => 'http://127.0.0.1:4444/login'
    };
    await expect(navigateAndWaitForShellReady(redirectedPage, '/?tab=tab-overview', {
      navigationTimeoutMs: 500,
      shellReadyTimeoutMs: 500,
      rejectLoginRedirect: true,
      waitForShellReadyImpl: async () => { shellWaitCalled = true; }
    })).rejects.toThrow(/redirect to \/login/i);
    expect(shellWaitCalled).toBe(false);

    let rejectPendingWait;
    const pendingWait = new Promise((_resolve, reject) => { rejectPendingWait = reject; });
    await expect(settleOutstandingWait(pendingWait, async () => {
      rejectPendingWait(new Error('Target page closed during navigation'));
      throw new Error('Navigation aborted');
    }, { settleTimeoutMs: 200 })).rejects.toThrow('Navigation aborted');

    const timeoutsRecorded = {};
    configurePageTimeouts({
      setDefaultTimeout: value => { timeoutsRecorded.action = value; },
      setDefaultNavigationTimeout: value => { timeoutsRecorded.navigation = value; }
    }, DEFAULT_CAPTURE_BUDGETS);
    expect(timeoutsRecorded).toEqual({
      action: DEFAULT_CAPTURE_BUDGETS.actionTimeoutMs,
      navigation: DEFAULT_CAPTURE_BUDGETS.navigationTimeoutMs
    });

    await expect(installShellReadinessListeners({ addInitScript: async () => {} }, { readyEvent: '', failedEvent: '' }))
      .rejects.toThrow(/require both readyEvent and failedEvent/);
    await closeSafely({ close: async () => { throw new Error('already closed'); } });

    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test.each(['timeout', 'reject'])('cleanup alone fails the report and keeps successful captures: %s', async mode => {
  const runRoot = makeScratchDir('ui-review-close'), evidenceRoot = path.join(runRoot, 'evidence');
  try {
    const close = mode === 'timeout' ? () => new Promise(() => {}) : () => { throw new Error('private detail'); };
    const options = { targetIds: ['overview', 'reports'], viewports: ['desktop'], evidenceRoot };
    const plan = await executeTargetViewportPlan({ ...options, runPair: async ({ targetId, viewportName }) => {
      const captures = [], failures = [], screenshot = primaryScreenshotName(targetId, viewportName);
      await runIsolatedStep('primary', async track => {
        track({ close: targetId === 'overview' ? close : async () => {} });
        writeFakePng(evidenceRoot, screenshot);
        return { capture: { target: targetId, viewport: viewportName, screenshot } };
      }, captures, failures, { ...DEFAULT_CAPTURE_BUDGETS, stepSettleTimeoutMs: 20 });
      return { captures, failures };
    } });
    expect(plan.results.map(r => r.status)).toEqual(['failed', 'passed']);
    expect(plan.captures).toHaveLength(2);
    expect(plan.failures[0]).toMatch(/cleanup/);
    const final = { ...plan, outcome: 'passed', failures: [], failureMessage: null, results: plan.results.slice(1) };
    await closeReviewContexts(final, [{ close }, null], 20);
    expect(final.outcome).toBe('failed'); expect(final.failures[0]).toMatch(/cleanup/);
    expect(JSON.stringify(final)).not.toContain('private detail');
    fs.writeFileSync(path.join(evidenceRoot, 'report.json'), JSON.stringify({ ...final, run_id: path.basename(runRoot) }));
    const stableEvidenceRoot = path.join(runRoot, 'published'), logger = silentLogger();
    expect(finalizeUiReviewRun({ ...options, targetIds: ['reports'], runRoot, stableEvidenceRoot, childStatus: 0, logger })).toBe(1);
    expect(logger.errors).toContainEqual(expect.stringContaining('overall UI review failed'));
    expect(fs.readFileSync(path.join(stableEvidenceRoot, 'reports-desktop.png'))).toEqual(TINY_PNG);
  } finally { fs.rmSync(runRoot, { recursive: true, force: true }); }
});

test('capture and cleanup can both stall without losing later captures or the nonzero report', async () => {
  const scratch = makeScratchDir('ui-review-step-deadline');
  const runRoot = path.join(scratch, 'runs', 'bounded-run');
  const evidenceRoot = path.join(runRoot, 'evidence');
  const stableEvidenceRoot = path.join(scratch, 'stable', 'evidence');
  fs.mkdirSync(path.join(runRoot, 'workspace'), { recursive: true });
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  let cleanupCalled = false;
  let rejectStalledStep = null;

  try {
    const plan = await executeTargetViewportPlan({
      targetIds: ['overview', 'reports'],
      viewports: ['desktop'],
      evidenceRoot,
      runPair: async ({ targetId, viewportName }) => {
        if (targetId === 'overview') {
          const captures = [];
          const failures = [];
          try {
            await runBoundedCaptureStep({
              label: 'primary',
              timeoutMs: 40,
              settleTimeoutMs: 200,
              run: () => new Promise((_resolve, reject) => { rejectStalledStep = reject; }),
              onTimeout: async () => {
                cleanupCalled = true;
                if (rejectStalledStep) rejectStalledStep(new Error('Page closed on step timeout'));
                await new Promise(() => {});
              }
            });
          } catch (error) {
            failures.push(`[primary] ${error.message}`);
          }
          return { captures, failures };
        }
        const fileName = primaryScreenshotName(targetId, viewportName);
        writeFakePng(evidenceRoot, fileName);
        return {
          captures: [{
            target: targetId,
            viewport: viewportName,
            route: '/',
            screenshot: `tests/.tmp/ui-review/evidence/${fileName}`
          }],
          failures: []
        };
      }
    });

    expect(cleanupCalled).toBe(true);
    expect(plan.outcome).toBe('failed');
    expect(plan.results[0]).toMatchObject({ target: 'overview', viewport: 'desktop', status: 'failed' });
    expect(plan.results[0].failures[0]).toMatch(/exceeded its 40ms deadline/);
    expect(plan.results[1]).toMatchObject({ target: 'reports', viewport: 'desktop', status: 'passed' });

    let rejectClose;
    await closeSafely({ close: () => new Promise((_, reject) => { rejectClose = reject; }) }, 30);
    rejectClose(new Error('late close failure'));
    fs.writeFileSync(path.join(evidenceRoot, 'report.json'), JSON.stringify({
      run_id: 'bounded-run',
      ...plan
    }));

    const logger = silentLogger();
    const exitCode = finalizeUiReviewRun({
      childStatus: 1,
      runRoot,
      targetIds: ['overview', 'reports'],
      viewports: ['desktop'],
      stableEvidenceRoot,
      logger
    });

    expect(exitCode).toBe(1);
    expect(fs.existsSync(path.join(stableEvidenceRoot, 'reports-desktop.png'))).toBe(true);
    expect(fs.existsSync(path.join(stableEvidenceRoot, 'report.json'))).toBe(true);
    expect(logger.logs).toEqual(expect.arrayContaining(['UI_REVIEW_SUMMARY passed=1 failed=1 total=2']));

    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
