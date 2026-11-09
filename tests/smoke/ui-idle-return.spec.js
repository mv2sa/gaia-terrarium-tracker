const { expect, test, fixture } = require('./feedback-fixture');

const DOCUMENT_RELOAD_IDLE_MS = 12 * 60 * 60 * 1000;

async function openTimeline(page) {
  await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-timeline&date=2026-11-01&keep=yes#photo');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();
}

async function documentReloads(page) {
  let count = 0;
  page.on('load', () => { count++; });
  return () => count;
}

async function readPageClockAndScope(page) {
  return page.evaluate(() => {
    const params = new URLSearchParams(location.search);
    const tab = params.get('tab');
    const date = params.get('date');
    return {
      nowMs: Date.now(),
      tab: tab === null ? null : tab === 'tab-timeline' ? tab : 'other',
      date: date === null ? null : date === '2026-11-01' ? date : 'other'
    };
  });
}

async function pauseAtBrowserTime(page, targetMs) {
  await page.clock.pauseAt(targetMs);
  return page.evaluate(() => Date.now());
}

async function dispatchFocusAtBrowserTime(page) {
  return page.evaluate(() => {
    const scope = () => {
      const params = new URLSearchParams(location.search);
      const tab = params.get('tab');
      const date = params.get('date');
      return {
        nowMs: Date.now(),
        tab: tab === null ? null : tab === 'tab-timeline' ? tab : 'other',
        date: date === null ? null : date === '2026-11-01' ? date : 'other'
      };
    };
    const before = scope();
    window.dispatchEvent(new Event('focus'));
    const after = scope();
    return {
      beforeNowMs: before.nowMs,
      afterNowMs: after.nowMs,
      beforeTab: before.tab,
      afterTab: after.tab,
      beforeDate: before.date,
      afterDate: after.date
    };
  });
}

async function attachIdleDiagnostic(testInfo, sample) {
  const diagnostic = {
    schemaVersion: 1,
    kind: 'idle-clock-boundary',
    diagnosticOnly: true,
    qualification: 'not-a-runtime-verdict',
    availability: sample.availability || 'unavailable',
    clock: 'browser Date.now under paused page clock',
    ...sample
  };
  try {
    await testInfo.attach('boot-state-diagnostic', { body: JSON.stringify(diagnostic), contentType: 'application/json' });
  } catch {}
}

async function readTrustedTab(page) {
  return page.evaluate(() => {
    const recorded = window.__idleTrustedKeyAt;
    const atMs = Number.isFinite(recorded) ? recorded
      : recorded && typeof recorded === 'object' && Number.isFinite(recorded.atMs) ? recorded.atMs : null;
    const trusted = window.__idleTrustedTabKey === true || Boolean(recorded && typeof recorded === 'object' && recorded.trusted === true);
    const params = new URLSearchParams(location.search);
    const tab = params.get('tab');
    const date = params.get('date');
    return {
      trusted,
      atMs,
      nowMs: Date.now(),
      tab: tab === null ? null : tab === 'tab-timeline' ? tab : 'other',
      date: date === null ? null : date === '2026-11-01' ? date : 'other'
    };
  });
}

test('a trusted first interaction after twelve hours resets document idle before reload eligibility', async ({ page }, testInfo) => {
  await openTimeline(page);
  const loadCount = await documentReloads(page);
  await page.evaluate(() => {
    window.__idleTrustedTabKey = false;
    window.__idleTrustedKeyAt = null;
    document.addEventListener('keydown', event => {
      if (event.key === 'Tab') {
        window.__idleTrustedTabKey = event.isTrusted;
        window.__idleTrustedKeyAt = Date.now();
      }
    }, true);
  });

  const diagnostic = {
    scenario: 'trusted-first-interaction',
    availability: 'partial',
    bootNowMs: null,
    initialPauseTargetMs: null,
    initialPauseActualMs: null,
    firstTabTrusted: null,
    firstActivityAtMs: null,
    firstActivityNowMs: null,
    firstActivityTab: null,
    firstActivityDate: null,
    equalityTargetMs: null,
    equalityFocusBeforeMs: null,
    equalityFocusAfterMs: null,
    equalityDateBefore: null,
    equalityDateAfter: null,
    equalityTabBefore: null,
    equalityTabAfter: null,
    equalityDrainAtMs: null,
    renewedTabTrusted: null,
    renewedActivityAtMs: null,
    renewedActivityNowMs: null,
    positiveBoundaryTargetMs: null,
    positiveBoundaryPauseActualMs: null,
    oneMsOverAtMs: null,
    loadCountAfterReload: null,
    finalTab: null,
    finalDate: null
  };
  try {
    diagnostic.bootNowMs = await page.evaluate(() => Date.now());
    diagnostic.initialPauseTargetMs = diagnostic.bootNowMs + DOCUMENT_RELOAD_IDLE_MS + 1;
    diagnostic.initialPauseActualMs = await pauseAtBrowserTime(page, diagnostic.initialPauseTargetMs);
    expect(diagnostic.initialPauseActualMs).toBe(diagnostic.initialPauseTargetMs);

    await page.keyboard.press('Tab');
    const firstActivity = await readTrustedTab(page);
    diagnostic.firstTabTrusted = firstActivity.trusted;
    diagnostic.firstActivityAtMs = firstActivity.atMs;
    diagnostic.firstActivityNowMs = firstActivity.nowMs;
    diagnostic.firstActivityTab = firstActivity.tab;
    diagnostic.firstActivityDate = firstActivity.date;
    expect(firstActivity.trusted).toBe(true);
    expect(firstActivity.atMs).toBe(diagnostic.initialPauseTargetMs);
    expect(firstActivity.nowMs).toBe(diagnostic.initialPauseTargetMs);
    expect(loadCount()).toBe(0);
    expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

    diagnostic.equalityTargetMs = firstActivity.atMs + DOCUMENT_RELOAD_IDLE_MS;
    const equalityPauseActualMs = await pauseAtBrowserTime(page, diagnostic.equalityTargetMs);
    expect(equalityPauseActualMs).toBe(diagnostic.equalityTargetMs);
    const equalityFocus = await dispatchFocusAtBrowserTime(page);
    diagnostic.equalityFocusBeforeMs = equalityFocus.beforeNowMs;
    diagnostic.equalityFocusAfterMs = equalityFocus.afterNowMs;
    diagnostic.equalityDateBefore = equalityFocus.beforeDate;
    diagnostic.equalityDateAfter = equalityFocus.afterDate;
    diagnostic.equalityTabBefore = equalityFocus.beforeTab;
    diagnostic.equalityTabAfter = equalityFocus.afterTab;
    expect(equalityFocus.beforeNowMs).toBe(diagnostic.equalityTargetMs);
    expect(equalityFocus.afterNowMs).toBe(diagnostic.equalityTargetMs);
    expect(equalityFocus.beforeDate).toBe('2026-11-01');
    expect(equalityFocus.afterDate).toBe('2026-11-01');
    expect(equalityFocus.beforeTab).toBe('tab-timeline');
    expect(equalityFocus.afterTab).toBe('tab-timeline');
    await page.clock.runFor(1000);
    diagnostic.equalityDrainAtMs = await page.evaluate(() => Date.now());
    expect(diagnostic.equalityDrainAtMs).toBe(diagnostic.equalityTargetMs + 1000);
    expect(loadCount()).toBe(0);
    expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

    await page.evaluate(() => {
      window.__idleTrustedTabKey = false;
      window.__idleTrustedKeyAt = null;
    });
    await page.keyboard.press('Tab');
    const renewedActivity = await readTrustedTab(page);
    diagnostic.renewedTabTrusted = renewedActivity.trusted;
    diagnostic.renewedActivityAtMs = renewedActivity.atMs;
    diagnostic.renewedActivityNowMs = renewedActivity.nowMs;
    expect(renewedActivity.trusted).toBe(true);
    expect(renewedActivity.atMs).toBe(diagnostic.equalityDrainAtMs);
    expect(renewedActivity.nowMs).toBe(diagnostic.equalityDrainAtMs);

    diagnostic.positiveBoundaryTargetMs = renewedActivity.atMs + DOCUMENT_RELOAD_IDLE_MS;
    diagnostic.positiveBoundaryPauseActualMs = await pauseAtBrowserTime(page, diagnostic.positiveBoundaryTargetMs);
    expect(diagnostic.positiveBoundaryPauseActualMs).toBe(diagnostic.positiveBoundaryTargetMs);
    await page.clock.fastForward(1);
    diagnostic.oneMsOverAtMs = await page.evaluate(() => Date.now());
    expect(diagnostic.oneMsOverAtMs).toBe(diagnostic.positiveBoundaryTargetMs + 1);
    const navigation = page.waitForEvent('load');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(1000);
    await navigation;

    diagnostic.loadCountAfterReload = loadCount();
    expect(loadCount()).toBe(1);
    expect(page.url()).toContain('?tab=tab-timeline&keep=yes#photo');
    await page.clock.runFor(2000);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(1000);
    expect(loadCount()).toBe(1);
  } finally {
    diagnostic.availability = [
      diagnostic.firstActivityAtMs,
      diagnostic.equalityFocusBeforeMs,
      diagnostic.equalityFocusAfterMs,
      diagnostic.renewedActivityAtMs,
      diagnostic.oneMsOverAtMs
    ].every(Number.isFinite) ? 'captured' : 'partial';
    try {
      const finalState = await readPageClockAndScope(page);
      diagnostic.finalTab = finalState.tab;
      diagnostic.finalDate = finalState.date;
    } catch {}
    await attachIdleDiagnostic(testInfo, diagnostic);
  }
});

test('trusted activity cancels a deferred blocker retry until a fresh twelve-hour idle window', async ({ page }, testInfo) => {
  await openTimeline(page);
  const loadCount = await documentReloads(page);
  await page.evaluate(async () => {
    const { appContext } = await import(new URL('/app/runtime-context.js', location.href).href);
    window.__idleTestBlocked = true;
    window.__idleTrustedKeyAt = null;
    document.addEventListener('keydown', event => {
      if (event.key === 'Tab') window.__idleTrustedKeyAt = { atMs: Date.now(), trusted: event.isTrusted };
    }, true);
    appContext.state.reloadBlockers ||= new Set();
    appContext.state.reloadBlockers.add(() => window.__idleTestBlocked);
  });

  const diagnostic = {
    scenario: 'blocked-retry-cancellation',
    availability: 'partial',
    bootNowMs: null,
    initialBlockedTargetMs: null,
    initialBlockedPauseActualMs: null,
    blockedFocusBeforeMs: null,
    blockedFocusAfterMs: null,
    blockedDateBefore: null,
    blockedDateAfter: null,
    blockedDrainAtMs: null,
    cancellationTabTrusted: null,
    cancellationActivityAtMs: null,
    cancellationActivityNowMs: null,
    cancellationDrainAtMs: null,
    equalityTargetMs: null,
    equalityPauseActualMs: null,
    equalityFocusBeforeMs: null,
    equalityFocusAfterMs: null,
    equalityDateBefore: null,
    equalityDateAfter: null,
    equalityDrainAtMs: null,
    renewedTabTrusted: null,
    renewedActivityAtMs: null,
    renewedActivityNowMs: null,
    positiveBoundaryTargetMs: null,
    positiveBoundaryPauseActualMs: null,
    oneMsOverAtMs: null,
    loadCountAfterReload: null,
    finalTab: null,
    finalDate: null
  };
  try {
    diagnostic.bootNowMs = await page.evaluate(() => Date.now());
    diagnostic.initialBlockedTargetMs = diagnostic.bootNowMs + DOCUMENT_RELOAD_IDLE_MS + 1;
    diagnostic.initialBlockedPauseActualMs = await pauseAtBrowserTime(page, diagnostic.initialBlockedTargetMs);
    expect(diagnostic.initialBlockedPauseActualMs).toBe(diagnostic.initialBlockedTargetMs);
    const blockedFocus = await dispatchFocusAtBrowserTime(page);
    diagnostic.blockedFocusBeforeMs = blockedFocus.beforeNowMs;
    diagnostic.blockedFocusAfterMs = blockedFocus.afterNowMs;
    diagnostic.blockedDateBefore = blockedFocus.beforeDate;
    diagnostic.blockedDateAfter = blockedFocus.afterDate;
    expect(blockedFocus.beforeNowMs).toBe(diagnostic.initialBlockedTargetMs);
    expect(blockedFocus.afterNowMs).toBe(diagnostic.initialBlockedTargetMs);
    expect(blockedFocus.beforeDate).toBe('2026-11-01');
    expect(blockedFocus.afterDate).toBe('2026-11-01');
    await page.clock.runFor(1000);
    diagnostic.blockedDrainAtMs = await page.evaluate(() => Date.now());
    expect(diagnostic.blockedDrainAtMs).toBe(diagnostic.initialBlockedTargetMs + 1000);
    expect(loadCount()).toBe(0);

    await page.keyboard.press('Tab');
    const cancellationActivity = await readTrustedTab(page);
    diagnostic.cancellationTabTrusted = cancellationActivity.trusted;
    diagnostic.cancellationActivityAtMs = cancellationActivity.atMs;
    diagnostic.cancellationActivityNowMs = cancellationActivity.nowMs;
    expect(cancellationActivity.trusted).toBe(true);
    expect(cancellationActivity.atMs).toBe(diagnostic.blockedDrainAtMs);
    expect(cancellationActivity.nowMs).toBe(diagnostic.blockedDrainAtMs);
    await page.evaluate(() => { window.__idleTestBlocked = false; });
    await page.clock.runFor(1500);
    diagnostic.cancellationDrainAtMs = await page.evaluate(() => Date.now());
    expect(diagnostic.cancellationDrainAtMs).toBe(diagnostic.cancellationActivityAtMs + 1500);
    expect(loadCount()).toBe(0);
    expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

    diagnostic.equalityTargetMs = cancellationActivity.atMs + DOCUMENT_RELOAD_IDLE_MS;
    diagnostic.equalityPauseActualMs = await pauseAtBrowserTime(page, diagnostic.equalityTargetMs);
    expect(diagnostic.equalityPauseActualMs).toBe(diagnostic.equalityTargetMs);
    const equalityFocus = await dispatchFocusAtBrowserTime(page);
    diagnostic.equalityFocusBeforeMs = equalityFocus.beforeNowMs;
    diagnostic.equalityFocusAfterMs = equalityFocus.afterNowMs;
    diagnostic.equalityDateBefore = equalityFocus.beforeDate;
    diagnostic.equalityDateAfter = equalityFocus.afterDate;
    expect(equalityFocus.beforeNowMs).toBe(diagnostic.equalityTargetMs);
    expect(equalityFocus.afterNowMs).toBe(diagnostic.equalityTargetMs);
    expect(equalityFocus.beforeDate).toBe('2026-11-01');
    expect(equalityFocus.afterDate).toBe('2026-11-01');
    await page.clock.runFor(1000);
    diagnostic.equalityDrainAtMs = await page.evaluate(() => Date.now());
    expect(diagnostic.equalityDrainAtMs).toBe(diagnostic.equalityTargetMs + 1000);
    expect(loadCount()).toBe(0);
    expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

    await page.evaluate(() => { window.__idleTrustedKeyAt = null; });
    await page.keyboard.press('Tab');
    const renewedActivity = await readTrustedTab(page);
    diagnostic.renewedTabTrusted = renewedActivity.trusted;
    diagnostic.renewedActivityAtMs = renewedActivity.atMs;
    diagnostic.renewedActivityNowMs = renewedActivity.nowMs;
    expect(renewedActivity.trusted).toBe(true);
    expect(renewedActivity.atMs).toBe(diagnostic.equalityDrainAtMs);
    expect(renewedActivity.nowMs).toBe(diagnostic.equalityDrainAtMs);

    diagnostic.positiveBoundaryTargetMs = renewedActivity.atMs + DOCUMENT_RELOAD_IDLE_MS;
    diagnostic.positiveBoundaryPauseActualMs = await pauseAtBrowserTime(page, diagnostic.positiveBoundaryTargetMs);
    expect(diagnostic.positiveBoundaryPauseActualMs).toBe(diagnostic.positiveBoundaryTargetMs);
    await page.clock.fastForward(1);
    diagnostic.oneMsOverAtMs = await page.evaluate(() => Date.now());
    expect(diagnostic.oneMsOverAtMs).toBe(diagnostic.positiveBoundaryTargetMs + 1);
    const navigation = page.waitForEvent('load');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.clock.runFor(1000);
    await navigation;

    diagnostic.loadCountAfterReload = loadCount();
    expect(loadCount()).toBe(1);
    expect(new URL(page.url()).searchParams.has('date')).toBe(false);
  } finally {
    diagnostic.availability = [
      diagnostic.blockedFocusBeforeMs,
      diagnostic.blockedFocusAfterMs,
      diagnostic.cancellationActivityAtMs,
      diagnostic.equalityFocusBeforeMs,
      diagnostic.equalityFocusAfterMs,
      diagnostic.renewedActivityAtMs,
      diagnostic.oneMsOverAtMs
    ].every(Number.isFinite) ? 'captured' : 'partial';
    try {
      const finalState = await readPageClockAndScope(page);
      diagnostic.finalTab = finalState.tab;
      diagnostic.finalDate = finalState.date;
    } catch {}
    await attachIdleDiagnostic(testInfo, diagnostic);
  }
});
