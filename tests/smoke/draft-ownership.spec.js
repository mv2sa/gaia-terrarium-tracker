'use strict';

const {
  test,
  expect,
  setupGhostEditsFixture,
  auditRuntimeGuards,
  tryNavigateTab,
  tryReloadWithDialogCheck,
  ensureSectionExpanded
} = require('./ghost-edits-fixture');

const IDLE_ADVANCE_MS = 4 * 60 * 60 * 1000 + 60 * 1000; // 4 hours 1 minute (> 4h threshold)

async function installClockShim(page) {
  await page.addInitScript(() => {
    let offsetMs = 0;
    const realDateNow = Date.now.bind(Date);
    Date.now = () => realDateNow() + offsetMs;
    window.__advanceClock = ms => {
      offsetMs += ms;
    };
    window.__getClockOffset = () => offsetMs;
  });
}

test.describe('Issue #969 Real-App Trends Draft Ownership and Idle-Return Browser Acceptance', () => {

  test('Trends viewing controls (comparison and target overlay) persist preferences, create no generic draft or unload blocker, allow clean navigation/reload, and perform clean idle-return reload', async ({ page }) => {
    await installClockShim(page);
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

    // 1. Open real Trends page
    await page.goto('/?tab=tab-trends');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-trends')).toBeVisible();

    // 2. Change comparison with actual trusted browser interactions
    const comparisonSelect = page.locator('#trend-comparison-select');
    await expect(comparisonSelect).toBeVisible();
    await comparisonSelect.focus();
    await comparisonSelect.selectOption('previous_day');
    await comparisonSelect.blur();
    await expect(comparisonSelect).toHaveValue('previous_day');

    // 3. Toggle target overlay with actual trusted browser interaction
    const targetsSwitch = page.locator('#trend-overlay-targets');
    await expect(targetsSwitch).toBeVisible();
    await expect(targetsSwitch).toBeChecked();
    await targetsSwitch.click();
    await expect(targetsSwitch).not.toBeChecked();

    // Confirm persisted preference in localStorage
    const storedPrefsJson = await page.evaluate(() => localStorage.getItem('terrarium_trend_overlays_v1'));
    expect(storedPrefsJson).toBeTruthy();
    const storedPrefs = JSON.parse(storedPrefsJson);
    expect(storedPrefs.targets).toBe(false);

    // 4. Confirm no generic draft or native unload blocker
    const auditClean = await auditRuntimeGuards(page);
    expect(auditClean.hasUnsavedDrafts).toBe(false);
    expect(auditClean.blockingReasons).toEqual([]);
    expect(auditClean.isBlocked).toBe(false);
    expect(auditClean.anySettingsFormDirty).toBe(false);

    // 5. Navigate to another tab cleanly
    const navOverview = await tryNavigateTab(page, 'tab-overview', { expectBlocked: false, fromTab: 'tab-trends' });
    expect(navOverview.navigated).toBe(true);
    expect(navOverview.dialogBlocked).toBe(false);

    // 6. Reload with no beforeunload dialog
    const reloadResult = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(reloadResult.blocked).toBe(false);

    // 7. Cover actual idle-return: advance Date.now via init-script clock shim by > 4h
    await page.evaluate(ms => {
      window.__advanceClock(ms);
    }, IDLE_ADVANCE_MS);

    // Set a reload canary on the window object
    await page.evaluate(() => {
      window.__idleCanary = true;
    });

    // Bounded dialog check: ensure NO beforeunload dialog fires during clean idle reload
    let unexpectedDialog = null;
    const dialogListener = async dialog => {
      unexpectedDialog = dialog.type();
      await dialog.dismiss().catch(() => {});
    };
    page.on('dialog', dialogListener);

    // Observe clean programmatic reload triggered by idle return
    const idleReloadPromise = page.waitForNavigation({ waitUntil: 'domcontentloaded' });

    // Dispatch focus/return to trigger refocus / returned(true)
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await idleReloadPromise;

    // Verify bounded dialog check passed
    expect(unexpectedDialog).toBeNull();
    page.off('dialog', dialogListener);

    await expect(page.locator('#app-loading-splash')).toBeHidden();

    // Verify window reloaded cleanly (canary removed by fresh navigation)
    const canaryAfterReload = await page.evaluate(() => window.__idleCanary);
    expect(canaryAfterReload).toBeUndefined();

    // Verify no unexpected errors during the entire flow
    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Positive control: genuine unrelated text draft creates unsaved draft, blocks native reload with beforeunload dialog, and blocks idle reload', async ({ page, browserName }) => {
    await installClockShim(page);
    await setupGhostEditsFixture(page);

    // Navigate to Settings -> Data & Support
    await page.goto('/?tab=tab-settings&settings=data-support&section=support-diagnostics-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await ensureSectionExpanded(page, 'support-diagnostics-section');

    const feedbackTextarea = page.locator('#diagnostics-feedback-note');
    await expect(feedbackTextarea).toBeVisible();

    // Trusted user typing in an unrelated text draft
    await feedbackTextarea.focus();
    await feedbackTextarea.pressSequentially('Unsaved positive control diagnostic note draft', { delay: 10 });
    await feedbackTextarea.dispatchEvent('input');
    await feedbackTextarea.dispatchEvent('change');
    await feedbackTextarea.blur();

    // Verify runtime guards report unsaved draft and unload blocker
    const draftAudit = await auditRuntimeGuards(page);
    expect(draftAudit.hasUnsavedDrafts).toBe(true);
    expect(draftAudit.blockingReasons).toContain('unsaved-field-draft');
    expect(draftAudit.isBlocked).toBe(true);

    // 1. Verify native reload is blocked by beforeunload dialog
    if (browserName === 'chromium') {
      const blockedReload = await tryReloadWithDialogCheck(page, { expectBlocked: true });
      expect(blockedReload.blocked).toBe(true);
      expect(blockedReload.dialogType).toBe('beforeunload');
    } else {
      // In Firefox CDP/bidi, page.reload() bypasses beforeunload prompts; window.location.reload() exercises the native dialog
      const firefoxDialogPromise = page.waitForEvent('dialog', { timeout: 5_000 });
      const reloadPromise = page.evaluate(() => {
        window.location.reload();
      }).catch(() => null);
      const firefoxDialog = await firefoxDialogPromise;
      expect(firefoxDialog.type()).toBe('beforeunload');
      await firefoxDialog.dismiss();
      await reloadPromise;
    }

    // Ensure the draft was preserved after reload was aborted by dialog
    expect(await feedbackTextarea.inputValue()).toBe('Unsaved positive control diagnostic note draft');

    // 2. Verify idle reload is blocked by the active draft
    await page.evaluate(() => {
      window.__draftBlockCanary = true;
    });

    // Advance clock past 4h idle threshold
    await page.evaluate(ms => {
      window.__advanceClock(ms);
    }, IDLE_ADVANCE_MS);

    // Dispatch focus/return and wait for a forbidden native reload prompt rather than sleeping.
    const idleDialogPromise = page.waitForEvent('dialog', { timeout: 2_000 })
      .then(async dialog => {
        const type = dialog.type();
        await dialog.dismiss().catch(() => {});
        return type;
      })
      .catch(error => {
        if (error.name === 'TimeoutError') return null;
        throw error;
      });
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });

    // The clean implementation schedules its idle check, sees the retained draft and never begins
    // native reload; a regression is observable as a beforeunload dialog or a fresh-page canary.
    expect(await idleDialogPromise).toBeNull();

    // Confirm canary is still present (page did NOT reload)
    const draftCanaryStillPresent = await page.evaluate(() => window.__draftBlockCanary);
    expect(draftCanaryStillPresent).toBe(true);

    // Confirm draft content was protected
    expect(await feedbackTextarea.inputValue()).toBe('Unsaved positive control diagnostic note draft');

    // Confirm guards remain blocked
    const auditStillBlocked = await auditRuntimeGuards(page);
    expect(auditStillBlocked.hasUnsavedDrafts).toBe(true);
    expect(auditStillBlocked.isBlocked).toBe(true);
  });

});
