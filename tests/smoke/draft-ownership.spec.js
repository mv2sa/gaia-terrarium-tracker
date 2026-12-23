'use strict';

const {
  test,
  expect,
  setupGhostEditsFixture,
  auditRuntimeGuards,
  tryNavigateTab,
  tryReloadWithDialogCheck,
  ensureSectionExpanded,
  simulateTabBackground,
  simulateTabResume,
  auditDraftPolicy,
  auditTemplateDraftPolicy
} = require('./ghost-edits-fixture');

const IDLE_ADVANCE_MS = 12 * 60 * 60 * 1000 + 60 * 1000; // 12 hours 1 minute (> 12h threshold)
const MODULE_IDLE_RETURN = '/app/core/idle-return.js';
const MODULE_FIELD_DRAFTS = '/app/core/field-drafts.js';
const MODULE_ACCOUNT_PASSWORD_FIELD = '/app/features/settings/account-password-field.js';
const MODULE_ACCOUNT_PROMOTION = '/app/features/settings/account-promotion.js';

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

test.describe('Issue #969 Real-App Draft Ownership and Idle-Return Browser Acceptance', () => {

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

    // 6. Reload with no beforeunload dialog via native browser location reload
    const reloadResult = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(reloadResult.blocked).toBe(false);

    // 7. Cover actual idle-return: advance Date.now via init-script clock shim by > 12h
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

  test('Untouched browsing across Overview, Timeline, Trends, and Settings creates zero drafts or mutations, allows clean navigation and native location reload', async ({ page }) => {
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

    // Start at Overview
    await page.goto('/?tab=tab-overview');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-overview')).toBeVisible();

    let audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);
    expect(audit.blockingReasons).toEqual([]);

    // Navigate to Timeline
    const navTimeline = await tryNavigateTab(page, 'tab-timeline', { expectBlocked: false, fromTab: 'tab-overview' });
    expect(navTimeline.navigated).toBe(true);
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);

    // Navigate to Trends
    const navTrends = await tryNavigateTab(page, 'tab-trends', { expectBlocked: false, fromTab: 'tab-timeline' });
    expect(navTrends.navigated).toBe(true);
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);

    // Navigate to Settings
    const navSettings = await tryNavigateTab(page, 'tab-settings', { expectBlocked: false, fromTab: 'tab-trends' });
    expect(navSettings.navigated).toBe(true);
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);

    // Native location reload on Settings
    const reloadResult = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(reloadResult.blocked).toBe(false);

    // Zero mutations and errors throughout untouched navigation
    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Synthetic browser-like event injection targeting 4 hidden onboarding and 4 account label inputs while viewing Overview creates no drafts and permits clean native reload', async ({ page }) => {
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

    await page.goto('/?tab=tab-overview');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-overview')).toBeVisible();

    // Verify overlays/modals containing target controls are dormant and hidden initially
    await expect(page.locator('#onboarding-overlay')).toBeHidden();
    await expect(page.locator('#account-promotion-modal')).toBeHidden();
    await expect(page.locator('#account-owner-action-modal')).toBeHidden();

    // Explicitly assert all 4 hidden onboarding text controls exist in DOM
    const onboardingSelectors = [
      '#ob-name',
      '#ob-species',
      '#ob-resident',
      '#ob-origin'
    ];
    for (const selector of onboardingSelectors) {
      await expect(page.locator(selector)).toBeAttached();
    }

    // Explicitly assert all 4 account label text controls exist in DOM
    const accountLabelSelectors = [
      '#account-promotion-actor-label',
      '#account-promotion-subject-label',
      '#account-owner-action-actor-label',
      '#account-owner-action-subject-label'
    ];
    for (const selector of accountLabelSelectors) {
      await expect(page.locator(selector)).toBeAttached();
    }

    // Separately assert absent password count in live initial DOM is 0
    const livePasswordCount = await page.locator(
      '#account-promotion-password, #account-owner-action-password, #account-reenable-password'
    ).count();
    expect(livePasswordCount).toBe(0);

    const targetSelectors = [...onboardingSelectors, ...accountLabelSelectors];
    expect(targetSelectors.length).toBe(8);

    // Synthetic browser-like event injection targeting dormant hidden onboarding and account controls
    // (e.g. browser autofill / password managers / extensions); explicitly NOT claiming reproduced real Gecko autofill.
    await page.evaluate(({ selectors }) => {
      const dispatchAutofillSequence = (el, text) => {
        if (!el) throw new Error(`Target missing for autofill injection: ${el}`);
        el.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        const beforeinput = new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          data: text,
          inputType: 'insertText'
        });
        el.dispatchEvent(beforeinput);
        el.value = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };

      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) throw new Error(`Expected dormant element not found: ${sel}`);
        dispatchAutofillSequence(el, 'synthetic-browser-autofill');
      }
    }, { selectors: targetSelectors });

    // Verify runtime guards: dormant hidden controls must not register as active drafts
    const audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);
    expect(audit.blockingReasons).toEqual([]);

    // Native location reload remains unblocked with zero beforeunload prompt
    const reloadResult = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(reloadResult.blocked).toBe(false);

    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Background and resume lifecycle simulation preserves clean state and enables clean idle-return reload', async ({ page }) => {
    await installClockShim(page);
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

    await page.goto('/?tab=tab-trends');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-trends')).toBeVisible();

    // Background simulation: document hidden, visibilitychange, window blur
    await simulateTabBackground(page);
    let audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);

    // Resume simulation: document visible, visibilitychange, window focus, pageshow
    await simulateTabResume(page);
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);

    // Idle-advance clock > 12h
    await page.evaluate(ms => {
      window.__advanceClock(ms);
    }, IDLE_ADVANCE_MS);

    await page.evaluate(() => {
      window.__idleCanary = true;
    });

    let unexpectedDialog = null;
    const dialogListener = async dialog => {
      unexpectedDialog = dialog.type();
      await dialog.dismiss().catch(() => {});
    };
    page.on('dialog', dialogListener);

    const idleReloadPromise = page.waitForNavigation({ waitUntil: 'domcontentloaded' });

    // Background and resume tab
    await simulateTabBackground(page);
    await simulateTabResume(page);

    await idleReloadPromise;
    expect(unexpectedDialog).toBeNull();
    page.off('dialog', dialogListener);

    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const canaryAfterReload = await page.evaluate(() => window.__idleCanary);
    expect(canaryAfterReload).toBeUndefined();

    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Positive control: visible diagnostic textarea typing blocks native unload and backgrounded unload; revert and scoped release clear blocker while unrelated draft is retained', async ({ page }) => {
    await installClockShim(page);
    await setupGhostEditsFixture(page, { blueWhale: true });

    // 1. Include Overview -> Trends repeated native reload and resume path
    await page.goto('/?tab=tab-overview');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-overview')).toBeVisible();

    const overviewReload = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(overviewReload.blocked).toBe(false);

    const navTrends = await tryNavigateTab(page, 'tab-trends', { expectBlocked: false, fromTab: 'tab-overview' });
    expect(navTrends.navigated).toBe(true);

    await simulateTabBackground(page);
    await simulateTabResume(page);

    const trendsReload = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(trendsReload.blocked).toBe(false);

    // 2. Navigate to Settings -> Data & Support
    await page.goto('/?tab=tab-settings&settings=data-support&section=support-diagnostics-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await ensureSectionExpanded(page, 'support-diagnostics-section');
    await ensureSectionExpanded(page, 'data-protection-section');

    const feedbackTextarea = page.locator('#diagnostics-feedback-note');
    await expect(feedbackTextarea).toBeVisible();

    // 3. Add ACTUAL two separately owned visible drafts:
    // Primary visible draft: feedbackTextarea (owner: 'settings', surface: 'diagnostics')
    await feedbackTextarea.focus();
    await feedbackTextarea.pressSequentially('Unsaved primary diagnostic note draft', { delay: 10 });
    await feedbackTextarea.dispatchEvent('input');
    await feedbackTextarea.dispatchEvent('change');
    await feedbackTextarea.blur();

    // Secondary visible draft: explicitly-classified secondary field (owner: 'backup-restore', surface: 'backup-restore')
    await page.evaluate(({ containerId, secondaryId }) => {
      const container = document.getElementById(containerId);
      if (!container) throw new Error(`Container missing: ${containerId}`);
      let secondary = document.getElementById(secondaryId);
      if (!secondary) {
        secondary = document.createElement('input');
        secondary.type = 'text';
        secondary.id = secondaryId;
        secondary.dataset.draftPolicy = 'fields';
        secondary.dataset.draftOwner = 'backup-restore';
        secondary.dataset.draftSurface = 'backup-restore';
        container.appendChild(secondary);
      }
    }, {
      containerId: 'data-protection-section',
      secondaryId: 'synthetic-secondary-field'
    });

    const secondaryField = page.locator('#synthetic-secondary-field');
    await expect(secondaryField).toBeVisible();
    await secondaryField.focus();
    await secondaryField.pressSequentially('Unsaved secondary backup draft', { delay: 10 });
    await secondaryField.dispatchEvent('input');
    await secondaryField.dispatchEvent('change');
    await secondaryField.blur();

    // Both drafts are active
    let draftAudit = await auditRuntimeGuards(page);
    expect(draftAudit.hasUnsavedDrafts).toBe(true);
    expect(draftAudit.blockingReasons).toContain('unsaved-field-draft');
    expect(draftAudit.isBlocked).toBe(true);

    // 4. Hide actual diagnostic TAB (switch to Overview tab, hiding Settings tab)
    await page.locator('.tab-btn[data-tab="tab-overview"]').click();
    await expect(page.locator('.tab-btn[data-tab="tab-overview"]')).toHaveClass(/active/);
    await expect(page.locator('#tab-settings')).toBeHidden();

    // Simulate tab background while diagnostic drafts remain dirty
    await simulateTabBackground(page);
    draftAudit = await auditRuntimeGuards(page);
    expect(draftAudit.hasUnsavedDrafts).toBe(true);
    expect(draftAudit.isBlocked).toBe(true);

    // Native reload attempt while backgrounded is blocked by beforeunload dialog
    const blockedReload = await tryReloadWithDialogCheck(page, { expectBlocked: true });
    expect(blockedReload.blocked).toBe(true);
    expect(blockedReload.dialogType).toBe('beforeunload');

    // Return to Settings tab and resume tab
    await page.locator('.tab-btn[data-tab="tab-settings"]').click();
    await expect(page.locator('.tab-btn[data-tab="tab-settings"]')).toHaveClass(/active/);
    await simulateTabResume(page);
    expect(await feedbackTextarea.inputValue()).toBe('Unsaved primary diagnostic note draft');
    expect(await secondaryField.inputValue()).toBe('Unsaved secondary backup draft');

    // 5. Revert primary draft via actual fill/typing back to original empty string
    await feedbackTextarea.fill('');
    await feedbackTextarea.dispatchEvent('input');
    await feedbackTextarea.dispatchEvent('change');

    // Show other (secondary) draft is retained
    draftAudit = await auditRuntimeGuards(page);
    expect(draftAudit.hasUnsavedDrafts).toBe(true);
    expect(draftAudit.isBlocked).toBe(true);

    // 6. Owner-scoped release mismatch is a no-op
    await page.evaluate(async ({ moduleUrl, containerId }) => {
      const { releaseFieldDrafts } = await import(new URL(moduleUrl, location.href).href);
      const container = document.getElementById(containerId);
      if (container) {
        releaseFieldDrafts(container, { owner: 'settings' }); // Mismatch: container's draft has owner 'backup-restore'
      }
    }, { moduleUrl: MODULE_IDLE_RETURN, containerId: 'data-protection-section' });

    // Secondary draft still retained after mismatched owner release
    draftAudit = await auditRuntimeGuards(page);
    expect(draftAudit.hasUnsavedDrafts).toBe(true);
    expect(draftAudit.isBlocked).toBe(true);

    // Matching owner release clears the secondary draft
    await page.evaluate(async ({ moduleUrl, containerId }) => {
      const { releaseFieldDrafts } = await import(new URL(moduleUrl, location.href).href);
      const container = document.getElementById(containerId);
      if (container) {
        releaseFieldDrafts(container, { owner: 'backup-restore' }); // Matching owner
      }
    }, { moduleUrl: MODULE_IDLE_RETURN, containerId: 'data-protection-section' });

    // Both drafts are now cleared
    draftAudit = await auditRuntimeGuards(page);
    expect(draftAudit.hasUnsavedDrafts).toBe(false);
    expect(draftAudit.isBlocked).toBe(false);

    // 7. End with clean native location reload
    const cleanReload = await tryReloadWithDialogCheck(page, { expectBlocked: false });
    expect(cleanReload.blocked).toBe(false);
  });

  test('Account current-password controls are removed from initial live DOM, templates carry explicit ignore policy, and mounted reauth fields remain excluded credentials', async ({ page }) => {
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page, {
      authStatus: { enabled: true, configured: true, authenticated: true, user: { id: 'owner-01', role: 'owner' } },
      accountRoster: {
        authority_revision: 1,
        accounts: [
          { id: 'owner-01', username: 'active-owner', role: 'owner', disabled: false, removed: false, revocation_pending: false },
          { id: 'keeper-01', username: 'eligible-keeper', role: 'keeper', disabled: false, removed: false, revocation_pending: false }
        ]
      }
    });
    await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));

    await page.goto('/?tab=tab-settings&settings=data-support&section=data-protection-section');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-settings')).toBeVisible();

    // 1. Initial live password count is zero
    const livePasswordCount = await page.locator(
      '#account-promotion-password, #account-owner-action-password, #account-reenable-password'
    ).count();
    expect(livePasswordCount).toBe(0);

    // 2. Validate all 3 template password controls carry explicit ignore policy
    const promotionPolicy = await auditTemplateDraftPolicy(
      page,
      'account-promotion-password-template',
      '#account-promotion-password',
      MODULE_FIELD_DRAFTS
    );
    expect(promotionPolicy).not.toBeNull();
    expect(promotionPolicy.policy).toBe('ignore');

    const ownerActionPolicy = await auditTemplateDraftPolicy(
      page,
      'account-owner-action-password-template',
      '#account-owner-action-password',
      MODULE_FIELD_DRAFTS
    );
    expect(ownerActionPolicy).not.toBeNull();
    expect(ownerActionPolicy.policy).toBe('ignore');

    const reenablePolicy = await auditTemplateDraftPolicy(
      page,
      'account-reenable-password-template',
      '#account-reenable-password',
      MODULE_FIELD_DRAFTS
    );
    expect(reenablePolicy).not.toBeNull();
    expect(reenablePolicy.policy).toBe('ignore');

    // 3. Exercise actual visible account controller lifecycle via exported openAccountPromotionModal
    await page.evaluate(async ({ moduleUrl }) => {
      const { openAccountPromotionModal } = await import(new URL(moduleUrl, location.href).href);
      await openAccountPromotionModal({
        account: {
          id: 'keeper-01',
          username: 'eligible-keeper',
          role: 'keeper',
          disabled: false,
          removed: false,
          revocation_pending: false
        }
      });
    }, { moduleUrl: MODULE_ACCOUNT_PROMOTION });

    const modal = page.locator('#account-promotion-modal');
    await expect(modal).toBeVisible();

    // Step 1: Labels step is active, password field is NOT mounted
    await expect(page.locator('#account-promotion-step-labels')).toBeVisible();
    await expect(page.locator('#account-promotion-password')).toHaveCount(0);

    // Fill continuity labels to satisfy validation before continuing to reauth step
    await page.locator('#account-promotion-actor-label').fill('Current Owner');
    await page.locator('#account-promotion-subject-label').fill('Promoted Keeper');

    // Proceed to Step 2 (reauth)
    await page.locator('#btn-account-promotion-continue').click();
    await expect(page.locator('#account-promotion-step-reauth')).toBeVisible();

    // Step 2: Password field is mounted dynamically into DOM
    const mountedPasswordField = page.locator('#account-promotion-password');
    await expect(mountedPasswordField).toHaveCount(1);
    await expect(mountedPasswordField).toBeVisible();

    // Mounted field policy is ignore (ephemeral credential)
    const mountedPolicy = await auditDraftPolicy(page, '#account-promotion-password', MODULE_FIELD_DRAFTS);
    expect(mountedPolicy.policy).toBe('ignore');

    // Clear label drafts so only password input is isolated and evaluated
    await page.evaluate(async ({ moduleUrl }) => {
      const { releaseFieldDrafts } = await import(new URL(moduleUrl, location.href).href);
      const modal = document.getElementById('account-promotion-modal');
      if (modal) releaseFieldDrafts(modal, { owner: 'settings' });
    }, { moduleUrl: MODULE_IDLE_RETURN });

    const auditBeforePassword = await auditRuntimeGuards(page);
    expect(auditBeforePassword.hasUnsavedDrafts).toBe(false);

    // Type credential into mounted field
    await mountedPasswordField.fill('ephemeral-reauth-password-456');
    await mountedPasswordField.dispatchEvent('input');
    await mountedPasswordField.dispatchEvent('change');

    // Verify typing credential creates NO unsaved drafts (ephemeral credential excluded)
    const auditAfterPassword = await auditRuntimeGuards(page);
    expect(auditAfterPassword.hasUnsavedDrafts).toBe(false);
    expect(auditAfterPassword.blockingReasons).not.toContain('unsaved-field-draft');

    // Cancel modal: password field is unmounted and removed from live DOM
    await page.locator('#btn-account-promotion-cancel').click();
    await expect(modal).toBeHidden();
    await expect(page.locator('#account-promotion-password')).toHaveCount(0);

    // Modal closed: all guards are completely unblocked
    const auditAfterClose = await auditRuntimeGuards(page);
    expect(auditAfterClose.hasUnsavedDrafts).toBe(false);
    expect(auditAfterClose.isBlocked).toBe(false);
    expect(auditAfterClose.blockingReasons).toEqual([]);

    // Controller reopen evidence: re-opening the controller re-initializes step 1 without password
    await page.evaluate(async ({ moduleUrl }) => {
      const { openAccountPromotionModal } = await import(new URL(moduleUrl, location.href).href);
      await openAccountPromotionModal({
        account: {
          id: 'keeper-01',
          username: 'eligible-keeper',
          role: 'keeper',
          disabled: false,
          removed: false,
          revocation_pending: false
        }
      });
    }, { moduleUrl: MODULE_ACCOUNT_PROMOTION });

    await expect(modal).toBeVisible();
    await expect(page.locator('#account-promotion-step-labels')).toBeVisible();
    await expect(page.locator('#account-promotion-password')).toHaveCount(0);
    await page.locator('#btn-account-promotion-cancel').click();
    await expect(modal).toBeHidden();

    // 4. Component synthetic helper verification: test syncAccountPasswordField directly on visible container
    await page.evaluate(async ({ moduleUrl }) => {
      const { syncAccountPasswordField } = await import(new URL(moduleUrl, location.href).href);
      const testModal = document.getElementById('account-promotion-modal');
      const testStepReauth = document.getElementById('account-promotion-step-reauth');

      // Synthetic component setup: explicitly show modal and reauth step
      testModal.hidden = false;
      testStepReauth.hidden = false;

      // Mount helper
      syncAccountPasswordField(testModal, testStepReauth, 'account-promotion-password', true);
    }, { moduleUrl: MODULE_ACCOUNT_PASSWORD_FIELD });

    await expect(page.locator('#account-promotion-password')).toHaveCount(1);

    // Unmount helper
    await page.evaluate(async ({ moduleUrl }) => {
      const { syncAccountPasswordField } = await import(new URL(moduleUrl, location.href).href);
      const testModal = document.getElementById('account-promotion-modal');
      const testStepReauth = document.getElementById('account-promotion-step-reauth');

      syncAccountPasswordField(testModal, testStepReauth, 'account-promotion-password', false);
      testModal.hidden = true;
      testStepReauth.hidden = true;
    }, { moduleUrl: MODULE_ACCOUNT_PASSWORD_FIELD });

    await expect(page.locator('#account-promotion-password')).toHaveCount(0);

    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('Trusted label-mediated checkbox toggle under synthetic explicit fields policy container correctly manages draft state and preserves default-action ordering', async ({ page }) => {
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

    await page.goto('/?tab=tab-settings');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-settings')).toBeVisible();

    // 1. Create isolated synthetic container with explicit fields policy and visible native checkbox + label
    await page.evaluate(({ containerId, labelId, checkboxId }) => {
      let container = document.getElementById(containerId);
      if (!container) {
        container = document.createElement('div');
        container.id = containerId;
        container.dataset.draftPolicy = 'fields';
        container.dataset.draftOwner = 'settings';
        container.dataset.draftSurface = 'settings';
        container.style.padding = '8px';

        const label = document.createElement('label');
        label.id = labelId;
        label.htmlFor = checkboxId;
        label.textContent = 'Label Mediated Option';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.id = checkboxId;
        checkbox.style.marginLeft = '8px';

        container.appendChild(label);
        container.appendChild(checkbox);
        document.body.appendChild(container);
      }
    }, {
      containerId: 'test-label-toggle-container',
      labelId: 'test-checkbox-label',
      checkboxId: 'test-checkbox-toggle'
    });

    const label = page.locator('#test-checkbox-label');
    const checkbox = page.locator('#test-checkbox-toggle');
    await expect(label).toBeVisible();
    await expect(checkbox).toBeVisible();
    await expect(checkbox).not.toBeChecked();

    // Initial state is clean
    let audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);

    // 2. Click label toggles checked and hasUnsavedDrafts === true (ensures focus recapture doesn't mask browser default-action ordering)
    await label.click();
    await expect(checkbox).toBeChecked();
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);
    expect(audit.isBlocked).toBe(true);

    // 3. Click label second time returns to original clean state
    await label.click();
    await expect(checkbox).not.toBeChecked();
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);
    expect(audit.isBlocked).toBe(false);

    // 4. Actual keyboard Space also dirties and reverts
    await checkbox.focus();
    await page.keyboard.press('Space');
    await expect(checkbox).toBeChecked();
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);

    await page.keyboard.press('Space');
    await expect(checkbox).not.toBeChecked();
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);

    // Teardown synthetic container
    await page.evaluate(({ containerId }) => {
      const container = document.getElementById(containerId);
      if (container) {
        container.remove();
      }
    }, { containerId: 'test-label-toggle-container' });

    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('CSS-hidden/restored input cycle without blur retains clean state on pointer/focus re-entry, dirty twin draft survives hide/show, commit updates baseline with uncommitted edit retained, and diagnostic details expose no values', async ({ page }) => {
    const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

    await page.goto('/?tab=tab-settings');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#tab-settings')).toBeVisible();

    // 1. Create isolated synthetic container with two text controls under explicit fields policy
    await page.evaluate(({ containerId, inputAId, inputBId }) => {
      let container = document.getElementById(containerId);
      if (!container) {
        container = document.createElement('div');
        container.id = containerId;
        container.dataset.draftPolicy = 'fields';
        container.dataset.draftOwner = 'settings';
        container.dataset.draftSurface = 'settings';
        container.style.padding = '8px';

        const inputA = document.createElement('input');
        inputA.type = 'text';
        inputA.id = inputAId;
        inputA.placeholder = 'Input A';

        const inputB = document.createElement('input');
        inputB.type = 'text';
        inputB.id = inputBId;
        inputB.placeholder = 'Input B';

        container.appendChild(inputA);
        container.appendChild(inputB);
        document.body.appendChild(container);
      }
    }, {
      containerId: 'test-blurless-cycle-container',
      inputAId: 'test-blurless-input-a',
      inputBId: 'test-blurless-input-b'
    });

    const inputA = page.locator('#test-blurless-input-a');
    const inputB = page.locator('#test-blurless-input-b');
    await expect(inputA).toBeVisible();
    await expect(inputB).toBeVisible();

    // 2. Input B is typed into to create dirty twin draft
    await inputB.focus();
    await inputB.fill('dirty twin draft');
    await inputB.dispatchEvent('input');
    await inputB.dispatchEvent('change');
    await inputB.blur();

    let audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);

    // 3. Dirty twin survives CSS hide/show cycle
    await page.evaluate(({ inputBId }) => {
      const el = document.getElementById(inputBId);
      el.style.display = 'none';
    }, { inputBId: 'test-blurless-input-b' });

    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);

    await page.evaluate(({ inputBId }) => {
      const el = document.getElementById(inputBId);
      el.style.display = '';
    }, { inputBId: 'test-blurless-input-b' });

    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);

    // Revert Input B to clean baseline
    await inputB.fill('');
    await inputB.dispatchEvent('input');
    await inputB.dispatchEvent('change');
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);

    // 4. Focus Input A (clean)
    await inputA.focus();

    // Synthetic CSS-hidden/restored cycle without delivered blur (simulates mobile keyboard / view repositioning / tab style change);
    // explicitly NOT claiming Android GeckoView reproduction.
    await page.evaluate(({ inputAId }) => {
      const el = document.getElementById(inputAId);
      el.style.display = 'none';
      // Intentionally do NOT deliver blur/focusout
      el.style.display = '';
    }, { inputAId: 'test-blurless-input-a' });

    // Genuine new pointer/focus interaction: no-op input remains clean
    await inputA.click();
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);

    // Later actual typing creates genuine draft
    await inputA.fill('genuine draft edit');
    await inputA.dispatchEvent('input');
    await inputA.dispatchEvent('change');
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);

    // 5. prepareFieldDraftCommit updates successful submitted baseline even if current newer edit differs, retaining dirty current
    await page.evaluate(async ({ moduleUrl, containerId, inputAId }) => {
      const { prepareFieldDraftCommit } = await import(new URL(moduleUrl, location.href).href);
      const container = document.getElementById(containerId);
      const input = document.getElementById(inputAId);

      // Snapshot commit baseline for current value ('genuine draft edit')
      const commit = prepareFieldDraftCommit(container, { owner: 'settings' });

      // In-flight modification before commit resolves:
      input.value = 'newer uncommitted edit';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));

      // Commit resolves submitted baseline to 'genuine draft edit'
      commit();
    }, {
      moduleUrl: MODULE_FIELD_DRAFTS,
      containerId: 'test-blurless-cycle-container',
      inputAId: 'test-blurless-input-a'
    });

    // Newer uncommitted edit is still dirty vs the newly committed baseline
    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(true);

    // 6. Advanced source diagnostic inspection: finite owner/session attrs, NO values exposed
    const details = await page.evaluate(async ({ moduleUrl }) => {
      const { draftDetails } = await import(new URL(moduleUrl, location.href).href);
      return draftDetails();
    }, { moduleUrl: MODULE_FIELD_DRAFTS });

    expect(details).not.toBeNull();
    expect(details.owner).toBe('settings');
    expect(details.surface).toBe('settings');
    expect(details.reason).toBe('draft-present');
    expect(details.fieldRole).toBe('text');
    expect(details.lifecycle).toBe('edit');
    expect(typeof details.connected).toBe('boolean');
    expect(typeof details.visible).toBe('boolean');

    // Strict privacy guarantee: no values, text, or baseline content exposed in diagnostic payload
    expect(details).not.toHaveProperty('value');
    expect(details).not.toHaveProperty('text');
    expect(details).not.toHaveProperty('current');
    expect(details).not.toHaveProperty('baseline');

    // Teardown synthetic container and release drafts
    await page.evaluate(async ({ containerId, moduleUrl }) => {
      const { releaseFieldDrafts } = await import(new URL(moduleUrl, location.href).href);
      const container = document.getElementById(containerId);
      if (container) {
        releaseFieldDrafts(container, { owner: 'settings' });
        container.remove();
      }
    }, { containerId: 'test-blurless-cycle-container', moduleUrl: MODULE_IDLE_RETURN });

    audit = await auditRuntimeGuards(page);
    expect(audit.hasUnsavedDrafts).toBe(false);

    expect(mutations).toEqual([]);
    expect(errors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

});
