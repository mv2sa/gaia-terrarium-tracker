const { expect, test, fixture } = require('./feedback-fixture');

async function auditRuntimeGuards(page) {
  return page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const idleUrl = new URL('/app/core/idle-return.js', location.href);
    const unloadUrl = new URL('/app/core/unload-guard.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    const { reloadBlocked, hasUnsavedDrafts, isAppIdle } = await import(idleUrl.href);
    const { blockingReasons } = await import(unloadUrl.href);

    let low = 0;
    let high = Date.now() + 10000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (isAppIdle(mid, 0)) high = mid;
      else low = mid + 1;
    }
    const initialActivity = low - 1;
    const state = ctx.state;

    return {
      initialActivity,
      clockNow: Date.now(),
      guards: {
        isBlocked: reloadBlocked(ctx, document, window),
        blockingReasons: blockingReasons(),
        hasUnsavedDrafts: hasUnsavedDrafts(),
        anySettingsFormDirty: Boolean(ctx.deps.anySettingsFormDirty?.()),
        caretakerDraftsSize: state.caretakerDrafts?.size ?? 0,
        pendingSettingsWritesSize: state.pendingSettingsWrites?.size ?? 0,
        dataProtectionBusy: Boolean(state.dataProtectionBusy),
        pendingBrowserWrites: Boolean(state.pendingBrowserWrites),
        modalLocksSize: state.modalLocks?.size ?? 0,
        customReloadBlockersCount: [...(state.reloadBlockers || [])].filter(b => b()).length,
        hasDirtyNote: Boolean(document.querySelector('[data-note-dirty="true"]')),
        visibleDialogs: [...document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')]
          .filter(el => !el.closest('[hidden]') && window.getComputedStyle(el).display !== 'none')
          .map(el => el.id || el.tagName),
      }
    };
  });
}

const CLEAN_GUARDS = {
  isBlocked: false,
  blockingReasons: [],
  hasUnsavedDrafts: false,
  anySettingsFormDirty: false,
  caretakerDraftsSize: 0,
  pendingSettingsWritesSize: 0,
  dataProtectionBusy: false,
  pendingBrowserWrites: false,
  modalLocksSize: 0,
  customReloadBlockersCount: 0,
  hasDirtyNote: false,
  visibleDialogs: [],
};

async function verifyIdleReturnLifecycle(page, { expectedUrlPattern = null } = {}) {
  const currentNow = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(currentNow + 50);

  const runtimeAudit = await auditRuntimeGuards(page);
  expect(runtimeAudit.guards).toEqual(CLEAN_GUARDS);

  let documentLoads = 0;
  page.on('load', () => { documentLoads++; });

  await page.evaluate(() => { window.overviewBeforeIdleDocument = true; });
  const exactly4h = 4 * 60 * 60 * 1000;
  const remainingTo4h = (runtimeAudit.initialActivity + exactly4h) - (currentNow + 50);
  await page.clock.fastForward(remainingTo4h);

  // Return at exactly 4h from captured initial activity: no reload
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(documentLoads).toBe(0);
  expect(await page.evaluate(() => window.overviewBeforeIdleDocument)).toBe(true);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

  // Advance by 1ms to >4h (exact boundary + 1ms)
  await page.clock.fastForward(1);

  // Observer registered before triggering focus to avoid known race
  const navigation = page.waitForEvent('load');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  await navigation;

  expect(documentLoads).toBe(1);
  if (expectedUrlPattern) expect(page.url()).toMatch(expectedUrlPattern);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
  expect(await page.evaluate(() => window.overviewBeforeIdleDocument)).toBeUndefined();

  // Subsequent return events do not loop
  await page.clock.runFor(2500);
  await page.evaluate(() => {
    window.overviewAfterIdleDocument = true;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(2500);
  expect(documentLoads).toBe(1);
  expect(await page.evaluate(() => window.overviewAfterIdleDocument)).toBe(true);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
}

test('idle actual reload on Overview returns cleanly removing date and preserving params/hash without loop', async ({ page }) => {
  const { errors } = await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

const overviewSettingsVariants = [
  {
    name: 'saved named selectedProbe',
    selection: { mode: 'named', selectedProbe: { terrarium: 'example-treebark', label: 'upper' }, meanProbes: [] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('named');
      await expect(page.locator('#overview-reading-probe option:checked')).toContainText('Upper ledge');
    }
  },
  {
    name: 'saved mean 2 known probes',
    selection: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'example-treebark', label: 'upper' }, { terrarium: 'example-treebark', label: 'lower' }] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('mean');
      await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(2);
    }
  },
  {
    name: 'saved mean missing probe',
    selection: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'example-treebark', label: 'missing' }] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('mean');
      await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
      await expect(page.locator('[data-reading-cohort]')).toContainText('Unavailable (saved selection)');
    }
  },
  {
    name: 'default no selection',
    selection: { mode: 'named', selectedProbe: null, meanProbes: [] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('named');
    }
  }
];

for (const variant of overviewSettingsVariants) {
  test(`idle Overview returns cleanly after visiting Settings Dashboard Configuration with ${variant.name}`, async ({ page }) => {
    const controls = await fixture(page);
    controls.setSelection(variant.selection);
    await page.clock.install();
    await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
    await page.clock.runFor(2000);
    await expect(page.locator('#app-loading-splash')).toBeHidden();

    // Navigate Overview -> Settings Dashboard Configuration without editing
    await page.locator('[data-tab="tab-settings"]').click();
    const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();

    await expect(page.locator('#overview-reading-mode')).toBeEnabled();
    await variant.assertLiveFields(page);

    // Return to Overview without editing
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('#system-dialog-modal')).toBeHidden();

    await verifyIdleReturnLifecycle(page, {
      expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active/
    });
    expect(controls.errors).toEqual([]);
  });
}

test('idle Overview clean state after cancelling Overview Data Report modal across dismissal paths', async ({ page }) => {
  const { errors } = await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const reportBtn = page.locator('[data-overview-report]').first();
  const modal = page.locator('#overview-data-report-modal');

  // 1. Cancel button dismissal
  await reportBtn.click();
  await expect(modal).toBeVisible();
  await page.locator('#overview-report-timeframe').selectOption('7');
  await page.locator('#chk-overview-report-targets').uncheck();
  await page.locator('#overview-data-report-cancel').click();
  await expect(modal).toBeHidden();
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);

  // 2. Close x button dismissal
  await reportBtn.click();
  await expect(modal).toBeVisible();
  await page.locator('#overview-report-timeframe').selectOption('90');
  await page.locator('#overview-data-report-close').click();
  await expect(modal).toBeHidden();
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);

  // 3. Escape key dismissal
  await reportBtn.click();
  await expect(modal).toBeVisible();
  await page.locator('#overview-report-timeframe').selectOption('7');
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);

  // 4. Backdrop click dismissal
  await reportBtn.click();
  await expect(modal).toBeVisible();
  await page.locator('#overview-report-timeframe').selectOption('90');
  await modal.click({ position: { x: 5, y: 5 } });
  await expect(modal).toBeHidden();
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('idle Overview edited still-open modal download auto-closes and releases drafts', async ({ page }) => {
  const { errors } = await fixture(page);
  let resolveDump;
  const dumpPromise = new Promise(resolve => { resolveDump = resolve; });
  await page.route('**/api/context-dump**', async route => {
    await dumpPromise;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ markdown: '# Data Report' }) });
  });
  await page.route('**/api/data-report/progress**', route => {
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'generating', pct: 50, action: 'Processing…' }) });
  });

  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  await page.locator('[data-overview-report]').first().click();
  await expect(page.locator('#overview-data-report-modal')).toBeVisible();

  await page.locator('#overview-report-timeframe').selectOption('7');
  await page.locator('#chk-overview-report-targets').uncheck();
  await page.locator('#btn-download-overview-report').click();

  // Operation is active while modal remains open
  const inProgressGuards = await auditRuntimeGuards(page);
  expect(inProgressGuards.guards.blockingReasons).toContain('data-report');
  expect(inProgressGuards.guards.isBlocked).toBe(true);

  // Complete download: auto-closes modal and releases scoped field drafts
  resolveDump();
  await page.clock.runFor(1000);
  await expect(page.locator('#overview-data-report-modal')).toBeHidden();

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('idle Overview Data Report download dismissed while pending blocks reload until complete', async ({ page }) => {
  const { errors } = await fixture(page);
  let resolveDump;
  const dumpPromise = new Promise(resolve => { resolveDump = resolve; });
  await page.route('**/api/context-dump**', async route => {
    await dumpPromise;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ markdown: '# Data Report' }) });
  });
  await page.route('**/api/data-report/progress**', route => {
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'generating', pct: 50, action: 'Processing…' }) });
  });

  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  await page.locator('[data-overview-report]').first().click();
  await expect(page.locator('#overview-data-report-modal')).toBeVisible();

  await page.locator('#overview-report-timeframe').selectOption('7');
  await page.locator('#btn-download-overview-report').click();

  // Dismiss modal while generation is pending: pending report after dismissal still reloadBlocked
  await page.locator('#overview-data-report-close').click();
  await expect(page.locator('#overview-data-report-modal')).toBeHidden();

  const dismissedGuards = await auditRuntimeGuards(page);
  expect(dismissedGuards.guards.blockingReasons).toContain('data-report');
  expect(dismissedGuards.guards.isBlocked).toBe(true);

  // Complete download cleanup: operation guard releases
  resolveDump();
  await page.clock.runFor(1000);

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('idle Overview Data Report background download does not auto-close reopened same or other enclosure modal', async ({ page }) => {
  const { errors } = await fixture(page);
  let resolveDumpA;
  const dumpPromiseA = new Promise(resolve => { resolveDumpA = resolve; });
  let resolveDumpB;
  const dumpPromiseB = new Promise(resolve => { resolveDumpB = resolve; });
  let dumpCallCount = 0;

  await page.route('**/api/context-dump**', async route => {
    dumpCallCount++;
    if (dumpCallCount === 1) {
      await dumpPromiseA;
    } else {
      await dumpPromiseB;
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ markdown: '# Data Report' }) });
  });
  await page.route('**/api/data-report/progress**', route => {
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'generating', pct: 50, action: 'Processing…' }) });
  });

  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const modal = page.locator('#overview-data-report-modal');

  // 1. Same-enclosure reopened modal: Start report A, dismiss while pending, reopen same enclosure, edit option
  await page.locator('[data-overview-report]').first().click();
  await expect(modal).toBeVisible();
  await page.locator('#btn-download-overview-report').click();
  await page.locator('#overview-data-report-close').click();
  await expect(modal).toBeHidden();

  // Reopen same enclosure
  await page.locator('[data-overview-report]').first().click();
  await expect(modal).toBeVisible();
  await page.locator('#overview-report-timeframe').selectOption('7');

  // Background report A finishes
  resolveDumpA();
  await page.clock.runFor(1000);

  // Must remain open with unsaved-field-draft because object identity changed
  await expect(modal).toBeVisible();
  const sameReopenedGuards = await auditRuntimeGuards(page);
  expect(sameReopenedGuards.guards.blockingReasons).toContain('unsaved-field-draft');
  expect(sameReopenedGuards.guards.blockingReasons).not.toContain('data-report');

  // Dismissing the new session releases its draft
  await page.locator('#overview-data-report-cancel').click();
  await expect(modal).toBeHidden();
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);

  // 2. Other-enclosure reopened modal: Start report B on first enclosure, dismiss, reopen second enclosure
  await page.locator('[data-overview-report]').first().click();
  await expect(modal).toBeVisible();
  await page.locator('#btn-download-overview-report').click();
  await page.locator('#overview-data-report-close').click();
  await expect(modal).toBeHidden();

  // Reopen second enclosure (example-savannah)
  await page.locator('[data-overview-report]').nth(1).click();
  await expect(modal).toBeVisible();
  await page.locator('#overview-report-timeframe').selectOption('90');

  // Background report B finishes
  resolveDumpB();
  await page.clock.runFor(1000);

  // Must remain open for second enclosure with unsaved-field-draft
  await expect(modal).toBeVisible();
  const otherReopenedGuards = await auditRuntimeGuards(page);
  expect(otherReopenedGuards.guards.blockingReasons).toContain('unsaved-field-draft');
  expect(otherReopenedGuards.guards.blockingReasons).not.toContain('data-report');

  // Dismissing second enclosure session releases its draft
  await page.locator('#overview-data-report-cancel').click();
  await expect(modal).toBeHidden();

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('idle Overview clean state after saving Settings live monitor mode', async ({ page }) => {
  const controls = await fixture(page);
  let shouldFailPut = false;
  let liveMonitorEnabled = false;
  await page.route('**/api/live-monitor-mode', route => {
    if (route.request().method() === 'PUT') {
      if (shouldFailPut) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Server save failed' }) });
      }
      const data = route.request().postDataJSON();
      liveMonitorEnabled = Boolean(data?.enabled);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: liveMonitorEnabled }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: liveMonitorEnabled }) });
  });

  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  // Navigate to Settings -> Dashboard Configuration
  await page.locator('[data-tab="tab-settings"]').click();
  const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();

  await expect(page.locator('#live-monitor-mode-form')).toBeVisible();
  const switchInput = page.locator('#live-monitor-mode-toggle');
  await expect(switchInput).not.toBeChecked();

  // 1. Unsaved safety: toggle switch without saving -> settings-unsaved blocks reload
  await switchInput.check();
  const unsavedGuards = await auditRuntimeGuards(page);
  expect(unsavedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(unsavedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(unsavedGuards.guards.isBlocked).toBe(true);

  // 2. Failed-save safety: failed save keeps settings-unsaved guard active
  shouldFailPut = true;
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('Live monitor mode could not be saved.');
  const failedGuards = await auditRuntimeGuards(page);
  expect(failedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(failedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(failedGuards.guards.isBlocked).toBe(true);

  // 3. Successful save clears settings dirty tracking
  shouldFailPut = false;
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('On');

  // Return to Overview
  await page.locator('[data-tab="tab-overview"]').click();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  await expect(page.locator('#system-dialog-modal')).toBeHidden();

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active/
  });
  expect(controls.errors).toEqual([]);
});

test('idle Overview Settings live monitor mode switch enclosure lifecycle and dirty discard safety', async ({ page }) => {
  const controls = await fixture(page, 'treebark');
  let monitorEnabled = false;
  let failSave = false;

  await page.route('**/api/live-monitor-mode', async route => {
    if (route.request().method() === 'PUT') {
      if (failSave) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Server save failed' }) });
      }
      const data = route.request().postDataJSON();
      monitorEnabled = Boolean(data?.enabled);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: monitorEnabled }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: monitorEnabled }) });
  });

  await page.goto('/?tab=tab-settings&section=dashboard-config-section&terrarium=example-treebark');
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();

  const switchInput = page.locator('#live-monitor-mode-toggle');
  await expect(switchInput).toBeVisible();
  await expect(switchInput).not.toBeChecked();

  // 1. Clean switch via real picker while in Settings
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-tropical"]').click();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example tropical');

  // Wait authoritative monitor reload after switch
  await expect(switchInput).toBeVisible();

  // 2. Edit monitor mode
  await switchInput.check();

  // Assert settings-unsaved and no generic unsaved-field-draft
  const editedGuards = await auditRuntimeGuards(page);
  expect(editedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(editedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(editedGuards.guards.blockingReasons).not.toContain('unsaved-field-draft');
  expect(editedGuards.guards.hasUnsavedDrafts).toBe(false);

  // 3. Failed save keeps guard active
  failSave = true;
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('Live monitor mode could not be saved.');
  const failedGuards = await auditRuntimeGuards(page);
  expect(failedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(failedGuards.guards.blockingReasons).toContain('settings-unsaved');
  failSave = false;

  // 4. Cancel discard preserves draft
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-savannah"]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();

  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(switchInput).toBeChecked();

  const cancelGuards = await auditRuntimeGuards(page);
  expect(cancelGuards.guards.anySettingsFormDirty).toBe(true);
  expect(cancelGuards.guards.blockingReasons).toContain('settings-unsaved');

  // 5. Confirmed discard / switch resets dirty UI
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-savannah"]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();

  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example savannah');

  // UI readiness reset from canonical GET
  await expect(switchInput).toBeVisible();
  await expect(switchInput).not.toBeChecked();

  // Edit again and verify protected
  await switchInput.check();
  const reEditedGuards = await auditRuntimeGuards(page);
  expect(reEditedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(reEditedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(reEditedGuards.guards.hasUnsavedDrafts).toBe(false);

  // Save successfully
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('On');

  const cleanGuards = await auditRuntimeGuards(page);
  expect(cleanGuards.guards.anySettingsFormDirty).toBe(false);
  expect(cleanGuards.guards.blockingReasons).not.toContain('settings-unsaved');
  expect(controls.errors).toEqual([]);
});
