'use strict';

const DEFAULT_CAPTURE_BUDGETS = Object.freeze({
  apiRequestTimeoutMs: 10_000,
  actionTimeoutMs: 8_000,
  navigationTimeoutMs: 10_000,
  shellReadyTimeoutMs: 10_000,
  waitReadyTimeoutMs: 8_000,
  chartReadyTimeoutMs: 8_000,
  liveFrameTimeoutMs: 8_000,
  monitorWallTimeoutMs: 12_000,
  screenshotTimeoutMs: 10_000,
  stepSettleTimeoutMs: 1_000,
  stepTimeouts: Object.freeze({
    primary: 25_000,
    'overview-live': 30_000,
    'overview-monitor': 30_000,
    'settings-live-camera': 45_000,
    'settings-data-support-backup-single': 20_000
  })
});

function pairStepBudgetMs(targetId, budgets = DEFAULT_CAPTURE_BUDGETS) {
  const steps = budgets.stepTimeouts || DEFAULT_CAPTURE_BUDGETS.stepTimeouts;
  let total = steps.primary || DEFAULT_CAPTURE_BUDGETS.stepTimeouts.primary;
  if (targetId === 'overview') {
    total += (steps['overview-live'] || DEFAULT_CAPTURE_BUDGETS.stepTimeouts['overview-live'])
      + (steps['overview-monitor'] || DEFAULT_CAPTURE_BUDGETS.stepTimeouts['overview-monitor']);
  } else if (targetId === 'settings/setup-hardware') {
    total += steps['settings-live-camera'] || DEFAULT_CAPTURE_BUDGETS.stepTimeouts['settings-live-camera'];
  } else if (targetId === 'settings/data-support') {
    // Two pages, one flag read, optional reset, enable and final restoration.
    total += 2 * steps['settings-data-support-backup-single'] + 4 * budgets.apiRequestTimeoutMs;
  }
  // At most three page steps and four feature operations, including their
  // independent timeout cleanup windows for Data & Support.
  return total + 7 * budgets.stepSettleTimeoutMs;
}

function computeAggregateTestTimeoutMs(targetIds = [], viewports = [], budgets = DEFAULT_CAPTURE_BUDGETS) {
  // Owner status/setup (2), Demo login/reset/status (3), and the live fixture
  // including both registry checks and the final Demo cross-check (6).
  const fixtureOverheadMs = 30_000 + 11 * budgets.apiRequestTimeoutMs;
  const perPairOverheadMs = 5_000;
  const viewportCount = Math.max(1, Array.isArray(viewports) ? viewports.length : 1);
  let totalMs = fixtureOverheadMs;
  for (const targetId of Array.isArray(targetIds) ? targetIds : []) {
    totalMs += (pairStepBudgetMs(targetId, budgets) + perPairOverheadMs) * viewportCount;
  }
  return Math.max(90_000, totalMs);
}

function configurePageTimeouts(page, budgets = DEFAULT_CAPTURE_BUDGETS) {
  if (!page) return;
  if (typeof page.setDefaultTimeout === 'function') {
    page.setDefaultTimeout(budgets.actionTimeoutMs || DEFAULT_CAPTURE_BUDGETS.actionTimeoutMs);
  }
  if (typeof page.setDefaultNavigationTimeout === 'function') {
    page.setDefaultNavigationTimeout(budgets.navigationTimeoutMs || DEFAULT_CAPTURE_BUDGETS.navigationTimeoutMs);
  }
}

async function closeSafely(resource, timeoutMs = DEFAULT_CAPTURE_BUDGETS.stepSettleTimeoutMs) {
  if (!resource || typeof resource.close !== 'function') return null;
  // A wedged browser can leave close pending even after the page deadline.
  // Observe eventual rejections but do not hold the partial report hostage.
  return awaitSettledBounded(Promise.resolve().then(() => resource.close()), timeoutMs);
}

async function closeReviewContexts(plan, contexts, timeoutMs) {
  const outcomes = await Promise.all(contexts.map(resource => closeSafely(resource, timeoutMs)));
  for (const issue of outcomes.filter(Boolean)) {
    plan.outcome = 'failed';
    plan.failures.push(`Browser context cleanup ${issue}.`);
  }
}

async function installShellReadinessListeners(page, { readyEvent, failedEvent }) {
  if (!readyEvent || !failedEvent) {
    throw new Error('Shell readiness listeners require both readyEvent and failedEvent names.');
  }
  await page.addInitScript(({ readyName, failedName }) => {
    window.__uiReviewShellEvents = [];
    window.__uiReviewShellFailure = null;
    window.addEventListener(readyName, () => {
      window.__uiReviewShellEvents.push('ready');
    }, { once: true });
    window.addEventListener(failedName, event => {
      const detailMessage = event && event.detail && typeof event.detail.message === 'string'
        ? event.detail.message
        : '';
      window.__uiReviewShellFailure = detailMessage || 'App shell initialization failed.';
      window.__uiReviewShellEvents.push('failed');
    }, { once: true });
  }, { readyName: readyEvent, failedName: failedEvent });
}

function isTimeoutError(error) {
  if (!error) return false;
  return error.name === 'TimeoutError' || /timeout \d+ms exceeded/i.test(String(error.message || ''));
}

async function waitForShellReady(page, { timeoutMs = DEFAULT_CAPTURE_BUDGETS.shellReadyTimeoutMs } = {}) {
  let handle;
  try {
    handle = await page.waitForFunction(() => {
      const events = window.__uiReviewShellEvents;
      if (!Array.isArray(events)) return null;
      if (events.includes('failed')) {
        return {
          state: 'failed',
          message: typeof window.__uiReviewShellFailure === 'string' && window.__uiReviewShellFailure
            ? window.__uiReviewShellFailure
            : 'App shell initialization failed.'
        };
      }
      if (events.includes('ready')) {
        return { state: 'ready', message: null };
      }
      return null;
    }, undefined, { timeout: timeoutMs });
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(`App shell did not report ready within ${timeoutMs}ms.`);
    }
    throw error;
  }

  let outcome = null;
  try {
    outcome = typeof handle?.jsonValue === 'function' ? await handle.jsonValue() : handle;
  } finally {
    if (typeof handle?.dispose === 'function') {
      await awaitSettledBounded(Promise.resolve().then(() => handle.dispose()), DEFAULT_CAPTURE_BUDGETS.stepSettleTimeoutMs);
    }
  }

  if (outcome && outcome.state === 'failed') {
    throw new Error(`App shell initialization failed: ${outcome.message || 'Unknown initialization error'}`);
  }
  if (!outcome || outcome.state !== 'ready') {
    throw new Error('App shell readiness resolved without a ready signal.');
  }
  return outcome;
}

async function awaitSettledBounded(promise, timeoutMs) {
  let timer = null;
  try {
    return await Promise.race([
      promise.then(() => null, () => 'failed'),
      new Promise(resolve => {
        timer = setTimeout(() => resolve('timed out'), Math.max(0, timeoutMs));
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function settleOutstandingWait(waitPromise, actionFn, { settleTimeoutMs = DEFAULT_CAPTURE_BUDGETS.stepSettleTimeoutMs } = {}) {
  const safeWait = Promise.resolve(waitPromise);
  // Always observe rejection on safeWait so an error in actionFn never creates an unhandledRejection.
  safeWait.catch(() => {});
  let actionResult;
  try {
    actionResult = await actionFn();
  } catch (actionError) {
    await awaitSettledBounded(safeWait, settleTimeoutMs);
    throw actionError;
  }
  await safeWait;
  return actionResult;
}

async function navigateAndWaitForShellReady(page, url, {
  navigationTimeoutMs = DEFAULT_CAPTURE_BUDGETS.navigationTimeoutMs,
  shellReadyTimeoutMs = DEFAULT_CAPTURE_BUDGETS.shellReadyTimeoutMs,
  rejectLoginRedirect = true,
  waitForShellReadyImpl = waitForShellReady
} = {}) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navigationTimeoutMs });
  if (rejectLoginRedirect) {
    const pathname = new URL(page.url()).pathname;
    if (pathname === '/login') {
      throw new Error('A protected target must not redirect to /login.');
    }
  }
  await waitForShellReadyImpl(page, { timeoutMs: shellReadyTimeoutMs });
}

async function waitForFunctionBounded(page, pageFunction, {
  arg = undefined,
  timeoutMs = DEFAULT_CAPTURE_BUDGETS.waitReadyTimeoutMs,
  label = 'page condition'
} = {}) {
  try {
    return await page.waitForFunction(pageFunction, arg, { timeout: timeoutMs });
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms.`);
    }
    throw error;
  }
}

async function runBoundedCaptureStep({
  label,
  timeoutMs,
  run,
  onTimeout,
  settleTimeoutMs = DEFAULT_CAPTURE_BUDGETS.stepSettleTimeoutMs
}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return run();
  }

  let timer = null;
  let timedOut = false;
  let runPromise = null;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Capture step "${label}" exceeded its ${timeoutMs}ms deadline.`));
    }, timeoutMs);
  });

  try {
    runPromise = Promise.resolve().then(() => run());
    runPromise.catch(() => {});
    return await Promise.race([runPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    if (timedOut) {
      const cleanup = typeof onTimeout === 'function' ? Promise.resolve().then(onTimeout) : null;
      await awaitSettledBounded(Promise.allSettled([cleanup, runPromise]), settleTimeoutMs);
    }
  }
}

// One owner closes each step's pages on every exit. Store completed captures
// before cleanup, so a wedged close changes the verdict without losing them.
async function runIsolatedStep(label, fn, captures, failures, budgets = DEFAULT_CAPTURE_BUDGETS, timeoutMs = budgets.stepTimeouts[label]) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`Missing deadline for ${label}.`);
  const resources = new Set();
  let closing;
  const release = () => {
    closing ??= Promise.all([...resources].map(resource => closeSafely(resource, budgets.stepSettleTimeoutMs)));
    return closing;
  };
  const track = resource => {
    if (closing) {
      void closeSafely(resource, budgets.stepSettleTimeoutMs);
      throw new Error('Capture step expired before resource creation.');
    }
    resources.add(resource);
  };
  try {
    const result = await runBoundedCaptureStep({
      label, timeoutMs, run: () => fn(track), onTimeout: release, settleTimeoutMs: budgets.stepSettleTimeoutMs
    });
    if (result?.capture) captures.push(result.capture);
    if (result?.captures) captures.push(...result.captures);
    for (const failure of result?.failures || []) failures.push(`[${label}] ${failure}`);
  } catch (error) {
    failures.push(`[${label}] ${error?.message || String(error)}`);
  } finally {
    for (const issue of (await release()).filter(Boolean)) failures.push(`[${label}] Browser cleanup ${issue}.`);
  }
}

async function waitForStableFrames(page, { timeoutMs = DEFAULT_CAPTURE_BUDGETS.waitReadyTimeoutMs } = {}) {
  await page.mouse.move(0, 0);
  await runBoundedCaptureStep({
    label: 'stable-frames',
    timeoutMs,
    run: () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  });
}

module.exports = {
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
  waitForShellReady,
  waitForStableFrames
};
