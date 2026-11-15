'use strict';

const {
  test,
  expect,
  setupGhostEditsFixture,
  auditRuntimeGuards,
  tryNavigateTab,
  tryReloadWithDialogCheck,
  expectShellReadyWithDiagnostics,
  syntheticV8MapPadded,
  ensureSectionExpanded,
  createDeferredQueue
} = require('./ghost-edits-fixture');

const VIEWPORTS = [
  { name: 'desktop', size: { width: 1280, height: 720 } },
  { name: 'mobile', size: { width: 390, height: 844 } }
];

test.describe('Issue #969 Ghost Edits Browser Regressions', () => {

  for (const { name: vpName, size: vpSize } of VIEWPORTS) {
    test.describe(`Viewport: ${vpName} (${vpSize.width}x${vpSize.height})`, () => {

      test('(1) anonymous saved lighting schedule focus and blur creates NO dirty/internal navigation warning/native reload; changed time still warns', async ({ page }) => {
        await page.setViewportSize(vpSize);
        const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

        await page.goto('/?tab=tab-settings&settings=environmental-setup&section=settings-lighting-section');
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        await ensureSectionExpanded(page, 'settings-lighting-section');

        const table = page.locator('#table-main-lights');
        await expect(table).toBeVisible();

        const startInput = table.locator('tbody tr .input-start').first();
        await expect(startInput).toBeVisible();
        await expect(startInput).toHaveValue('08:00');

        // Focus and blur the anonymous schedule input without typing
        await startInput.focus();
        await startInput.blur();

        // Audit guards: must remain completely clean
        const cleanAudit = await auditRuntimeGuards(page);
        expect(cleanAudit.anySettingsFormDirty).toBe(false);
        expect(cleanAudit.dirtyForms.enclosureBaseline).toBe(false);
        expect(cleanAudit.hasUnsavedDrafts).toBe(false);
        expect(cleanAudit.blockingReasons).not.toContain('settings-unsaved');
        expect(cleanAudit.isBlocked).toBe(false);

        // Internal navigation to Overview must be clean
        const navOverview = await tryNavigateTab(page, 'tab-overview', { expectBlocked: false, fromTab: 'tab-settings' });
        expect(navOverview.navigated).toBe(true);

        // Return to Settings
        const navSettings = await tryNavigateTab(page, 'tab-settings', { expectBlocked: false, fromTab: 'tab-overview' });
        expect(navSettings.navigated).toBe(true);
        await ensureSectionExpanded(page, 'settings-lighting-section');

        // Native reload must not show beforeunload warning
        const reloadResult = await tryReloadWithDialogCheck(page, { expectBlocked: false });
        expect(reloadResult.blocked).toBe(false);

        // POSITIVE CONTROL: Actually change the schedule time with keyboard/input
        const positiveTable = page.locator('#table-main-lights');
        await expect(positiveTable).toBeVisible();
        const editStartInput = positiveTable.locator('tbody tr .input-start').first();
        await editStartInput.focus();
        await editStartInput.fill('09:15');
        await editStartInput.dispatchEvent('input');
        await editStartInput.dispatchEvent('change');
        await editStartInput.blur();

        // Audit guards: must be dirty
        const dirtyAudit = await auditRuntimeGuards(page);
        expect(dirtyAudit.anySettingsFormDirty).toBe(true);
        expect(dirtyAudit.dirtyForms.enclosureBaseline).toBe(true);
        expect(dirtyAudit.isBlocked).toBe(true);

        // Internal navigation must be blocked by system dialog and remain on Settings
        const blockedNav = await tryNavigateTab(page, 'tab-overview', { expectBlocked: true, fromTab: 'tab-settings' });
        expect(blockedNav.navigated).toBe(false);
        expect(blockedNav.dialogBlocked).toBe(true);

        // Native reload with trusted user activation must trigger beforeunload dialog
        const blockedReload = await tryReloadWithDialogCheck(page, { expectBlocked: true });
        expect(blockedReload.blocked).toBe(true);

        // Verify zero writes during viewing
        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });

      test('(2) V8 saved padded ordinary sensor label focus/blur normalization no phantom warning, preserving recorded authority identity with unrelated connection edit', async ({ page }) => {
        await page.setViewportSize(vpSize);
        const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page, {
          v8Map: syntheticV8MapPadded()
        });

        await page.goto('/?tab=tab-settings&settings=setup-hardware&section=sensor-assignment-section');
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        const sensorSection = page.locator('#sensor-assignment-section');
        await expect(sensorSection).toBeVisible();

        const labelInput = page.locator('[data-assignment-field="label"]').first();
        await expect(labelInput).toBeVisible();

        // Focus and blur the padded label input -> normalization triggers
        await labelInput.focus();
        await labelInput.blur();

        // Audit guards: focusout normalization must NOT produce phantom dirty state
        const guardAudit = await auditRuntimeGuards(page);
        expect(guardAudit.anySettingsFormDirty).toBe(false);
        expect(guardAudit.dirtyForms.sensorAssignment).toBe(false);
        expect(guardAudit.blockingReasons).not.toContain('settings-unsaved');
        expect(guardAudit.blockingReasons).not.toContain('sensor-operation');

        // Internal navigation to Timeline must be clean
        const navTimeline = await tryNavigateTab(page, 'tab-timeline', { expectBlocked: false, fromTab: 'tab-settings' });
        expect(navTimeline.navigated).toBe(true);

        // Return to Settings -> Sensor Assignment
        const navSettings = await tryNavigateTab(page, 'tab-settings', { expectBlocked: false, fromTab: 'tab-timeline' });
        expect(navSettings.navigated).toBe(true);
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        // Unrelated connection edit: change channel on the probe
        const channelSelect = page.locator('[data-assignment-field="channel"]').first();
        await expect(channelSelect).toBeVisible();
        await channelSelect.selectOption('3');
        await channelSelect.dispatchEvent('change');

        // Now sensorAssignment must be recognized as dirty for the real connection edit
        const connectionDirtyAudit = await auditRuntimeGuards(page);
        expect(connectionDirtyAudit.anySettingsFormDirty).toBe(true);
        expect(connectionDirtyAudit.dirtyForms.sensorAssignment).toBe(true);

        // Authority identity preservation: original recorded label bytes must remain untouched
        const row = page.locator('.sensor-assignment-editor-row').first();
        const originalLabelAttr = await row.getAttribute('data-original-label');
        expect(originalLabelAttr).toBe('  Upper Canopy  ');

        // Review step must retain the exact recorded authority label
        const reviewBtn = page.locator('[data-assignment-action="review-save"]');
        await expect(reviewBtn).toBeVisible();
        await reviewBtn.click();

        // Inside review modal/flow, recorded authority identity must be preserved verbatim
        const reviewText = await page.locator('#sensor-assignment-body').innerText();
        expect(reviewText).toContain('Upper Canopy');

        // Cancel review to return to editor
        const cancelReview = page.locator('[data-assignment-action="cancel-review"], [data-assignment-action="cancel"]').first();
        if (await cancelReview.isVisible()) {
          await cancelReview.click();
        }

        // Viewing, focus/blur and opening review must have issued ZERO write requests
        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });

      test('(3) V10 Manage->Rename no typing->navigate/reload clean; pre-review edit dirty, whitespace equivalence revert clean, internal/NBSP change dirty; Purpose/Assign/Reassign clean', async ({ page }) => {
        await page.setViewportSize(vpSize);
        const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page, {
          v10Mode: true
        });

        await page.goto('/?tab=tab-settings&settings=setup-hardware&section=sensor-assignment-section');
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        const body = page.locator('#sensor-assignment-body');
        await expect(body).toBeVisible();

        // 1. Untouched Rename: open Manage -> Rename
        const manageTrigger = page.locator('.sensor-manage-trigger').first();
        await expect(manageTrigger).toBeVisible();
        await manageTrigger.click();

        const renameItem = page.locator('[data-assignment-action="rename"]').first();
        await expect(renameItem).toBeVisible();
        await renameItem.click();

        const nameField = page.locator('#sensor-logical-name');
        await expect(nameField).toBeVisible();
        await expect(nameField).toHaveValue('Upper Canopy');

        // Without typing: audit guards must be completely clean
        const untouchedAudit = await auditRuntimeGuards(page);
        expect(untouchedAudit.anySettingsFormDirty).toBe(false);
        expect(untouchedAudit.dirtyForms.sensorAssignment).toBe(false);
        expect(untouchedAudit.blockingReasons).not.toContain('settings-unsaved');

        // Internal navigation must be clean
        const navOverview = await tryNavigateTab(page, 'tab-overview', { expectBlocked: false, fromTab: 'tab-settings' });
        expect(navOverview.navigated).toBe(true);

        // Return to Settings and reopen Rename
        await tryNavigateTab(page, 'tab-settings', { expectBlocked: false, fromTab: 'tab-overview' });
        await ensureSectionExpanded(page, 'sensor-assignment-section');
        await expect(page.locator('.sensor-manage-trigger').first()).toBeVisible();
        await page.locator('.sensor-manage-trigger').first().click();
        await page.locator('[data-assignment-action="rename"]').first().click();
        await expect(page.locator('#sensor-logical-name')).toBeVisible();

        // Untouched Rename native reload must be unblocked
        const untouchedReload = await tryReloadWithDialogCheck(page, { expectBlocked: false });
        expect(untouchedReload.blocked).toBe(false);
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        // Reopen Rename for live edit testing
        await page.locator('.sensor-manage-trigger').first().click();
        await page.locator('[data-assignment-action="rename"]').first().click();
        await expect(page.locator('#sensor-logical-name')).toBeVisible();

        // 2. Actual name edit BEFORE Review
        await page.locator('#sensor-logical-name').fill('Upper Canopy North');
        await page.locator('#sensor-logical-name').dispatchEvent('input');

        // Must now be dirty
        const editedAudit = await auditRuntimeGuards(page);
        expect(editedAudit.anySettingsFormDirty).toBe(true);
        expect(editedAudit.dirtyForms.sensorAssignment).toBe(true);

        // Internal navigation must prompt discard confirmation
        const blockedNav = await tryNavigateTab(page, 'tab-overview', { expectBlocked: true, fromTab: 'tab-settings' });
        expect(blockedNav.navigated).toBe(false);

        // Genuine beforeReview native reload must be blocked with dialog
        const blockedReload = await tryReloadWithDialogCheck(page, { expectBlocked: true });
        expect(blockedReload.blocked).toBe(true);

        // 3. Revert with semantic ASCII whitespace equivalence ('Upper Canopy ')
        await page.locator('#sensor-logical-name').fill('Upper Canopy ');
        await page.locator('#sensor-logical-name').dispatchEvent('input');
        await page.locator('#sensor-logical-name').blur();

        const revertedAudit = await auditRuntimeGuards(page);
        expect(revertedAudit.anySettingsFormDirty).toBe(false);
        expect(revertedAudit.dirtyForms.sensorAssignment).toBe(false);

        // 4. Internal whitespace / NBSP edit MUST remain guarded
        await page.locator('#sensor-logical-name').fill('Upper  Canopy');
        await page.locator('#sensor-logical-name').dispatchEvent('input');

        const internalSpaceAudit = await auditRuntimeGuards(page);
        expect(internalSpaceAudit.anySettingsFormDirty).toBe(true);
        expect(internalSpaceAudit.dirtyForms.sensorAssignment).toBe(true);

        // NBSP edit ('Upper\u00a0Canopy') must remain guarded
        await page.locator('#sensor-logical-name').fill('Upper\u00a0Canopy');
        await page.locator('#sensor-logical-name').dispatchEvent('input');

        const nbspAudit = await auditRuntimeGuards(page);
        expect(nbspAudit.anySettingsFormDirty).toBe(true);
        expect(nbspAudit.dirtyForms.sensorAssignment).toBe(true);

        // Restore clean name
        await page.locator('#sensor-logical-name').fill('Upper Canopy');
        await page.locator('#sensor-logical-name').dispatchEvent('input');
        expect((await auditRuntimeGuards(page)).anySettingsFormDirty).toBe(false);

        // Back button returns to editor view cleanly
        const backBtn = page.locator('[data-assignment-action="logical-back"]');
        await expect(backBtn).toBeVisible();
        await backBtn.click();
        await expect(page.locator('.sensor-manage-trigger').first()).toBeVisible();

        // 5. Untouched Purpose: open, verify clean, cancel cleanly
        await page.locator('.sensor-manage-trigger').first().click();
        const purposeItem = page.locator('[data-assignment-action="edit-purpose"]').first();
        await expect(purposeItem).toBeVisible();
        await purposeItem.click();

        const purposeField = page.locator('#sensor-purpose-value');
        await expect(purposeField).toBeVisible();
        await expect(purposeField).toHaveValue('Canopy temperature and humidity');

        const purposeAudit = await auditRuntimeGuards(page);
        expect(purposeAudit.anySettingsFormDirty).toBe(false);
        expect(purposeAudit.dirtyForms.sensorAssignment).toBe(false);

        const purposeCancel = page.locator('[data-assignment-action="purpose-cancel"]').first();
        await expect(purposeCancel).toBeVisible();
        await purposeCancel.click();
        await expect(page.locator('.sensor-manage-trigger').first()).toBeVisible();

        // 6. Untouched Reassign: open, verify defaults, back cleanly
        await page.locator('.sensor-manage-trigger').first().click();
        const reassignItem = page.locator('[data-assignment-action="reassign"]').first();
        await expect(reassignItem).toBeVisible();
        await reassignItem.click();

        await expect(page.locator('.sensor-logical-flow h4')).toContainText('Reassign');
        const reassignChannel = page.locator('[data-assignment-role="logical-channel"]');
        await expect(reassignChannel).toBeVisible();
        await expect(reassignChannel).toHaveValue('0');
        const reassignName = page.locator('[data-assignment-role="logical-name"]');
        await expect(reassignName).toHaveValue('');

        const reassignAudit = await auditRuntimeGuards(page);
        expect(reassignAudit.anySettingsFormDirty).toBe(false);
        expect(reassignAudit.dirtyForms.sensorAssignment).toBe(false);

        const reassignBackBtn = page.locator('.sensor-logical-flow [data-assignment-action="logical-back"]');
        await expect(reassignBackBtn).toBeVisible();
        await reassignBackBtn.dispatchEvent('click');
        await expect(page.locator('.sensor-manage-trigger').first()).toBeVisible();

        // 7. Untouched Assign: open, verify clean, back cleanly
        const assignProbeBtn = page.locator('[data-assignment-action="assign-probe"]').first();
        await expect(assignProbeBtn).toBeVisible();
        await assignProbeBtn.click();

        await expect(page.locator('.sensor-logical-flow h4')).toContainText('Assign');
        const assignAudit = await auditRuntimeGuards(page);
        expect(assignAudit.anySettingsFormDirty).toBe(false);
        expect(assignAudit.dirtyForms.sensorAssignment).toBe(false);

        const assignBackBtn = page.locator('.sensor-logical-flow [data-assignment-action="logical-back"]');
        await expect(assignBackBtn).toBeVisible();
        await assignBackBtn.dispatchEvent('click');
        await expect(page.locator('.sensor-manage-trigger').first()).toBeVisible();

        // Entire viewing and opening must issue zero mutations
        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });

      test('(4) selecting EXISTING timelapse by actual focus/keyboard (not only selectOption without focus) -> Timeline then browser reload no native beforeunload; real timelapse output/mode/range draft still protected', async ({ page }) => {
        await page.setViewportSize(vpSize);
        const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page);

        await page.goto('/?tab=tab-settings&settings=timelapse-capture');
        await expectShellReadyWithDiagnostics(page, { errors, consoleErrors }, 'initial timelapse settings load');

        const select = page.locator('#timelapse-video-select');
        await expect(select).toBeVisible();

        // Requirement 1: User interacts with actual trusted keyboard selection
        await select.focus();
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');

        // Explicitly assert expected option was selected
        await expect(select).toHaveValue('timelapse_2026-10-01.mp4');
        await select.blur();

        // Audit guards: selecting saved video must not create an unsaved field draft
        const videoAudit = await auditRuntimeGuards(page);
        expect(videoAudit.hasUnsavedDrafts).toBe(false);
        expect(videoAudit.blockingReasons).not.toContain('unsaved-field-draft');

        // Actual navigation to Timeline
        const navTimeline = await tryNavigateTab(page, 'tab-timeline', { expectBlocked: false, fromTab: 'tab-settings' });
        expect(navTimeline.navigated).toBe(true);

        // Browser reload on Timeline: NO native beforeunload dialog
        const reloadResult = await tryReloadWithDialogCheck(page, { expectBlocked: false });
        expect(reloadResult.blocked).toBe(false);

        // POSITIVE CONTROL: Genuine timelapse output/mode/range edit remains protected
        await page.goto('/?tab=tab-settings&settings=timelapse-capture');
        await expectShellReadyWithDiagnostics(page, { errors, consoleErrors }, 'positive-control timelapse settings reload');

        const modeSelect = page.locator('#timelapse-mode');
        await expect(modeSelect).toBeVisible();
        await modeSelect.focus();
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await modeSelect.blur();
        await expect(modeSelect).not.toHaveValue('daily-best');

        const modeAudit = await auditRuntimeGuards(page);
        expect(modeAudit.hasUnsavedDrafts || modeAudit.anySettingsFormDirty || modeAudit.isBlocked).toBe(true);
        expect(modeAudit.blockingReasons).toContain('unsaved-field-draft');

        // Reload with activation must be blocked
        const blockedReload = await tryReloadWithDialogCheck(page, { expectBlocked: true });
        expect(blockedReload.blocked).toBe(true);

        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });

      test('(5) second Settings load with deferred map/scan while previously loaded clean remains clean, internal nav/reload unblocked; genuine draft not discarded by late read', async ({ page }) => {
        await page.setViewportSize(vpSize);
        const mapQueue = createDeferredQueue();
        let mapRequestCount = 0;

        const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page, {
          onMapRequest: async (_route, _url, method, fulfillJson) => {
            if (method !== 'GET') return fulfillJson({ result: 'saved' });
            mapRequestCount += 1;
            if (mapRequestCount === 1) {
              return fulfillJson(syntheticV8MapPadded(), 200, { 'X-Sensor-Logical-Series': 'unavailable' });
            }
            // Defer all subsequent requests deterministically
            const result = await mapQueue.defer();
            return fulfillJson(result.payload, result.status || 200, result.headers || { 'X-Sensor-Logical-Series': 'unavailable' });
          }
        });

        // 1. Initial clean load
        await page.goto('/?tab=tab-settings&settings=setup-hardware&section=sensor-assignment-section');
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        const sensorSection = page.locator('#sensor-assignment-section');
        await expect(sensorSection).toBeVisible();
        await expect(page.locator('[data-assignment-field="label"]').first()).toBeVisible();

        const firstAudit = await auditRuntimeGuards(page);
        expect(firstAudit.anySettingsFormDirty).toBe(false);
        expect(firstAudit.dirtyForms.sensorAssignment).toBe(false);

        // 2. Trigger second load with deferred map request in flight
        await page.evaluate(async paths => {
          const sensorsUrl = new URL(paths.sensors, location.href);
          const { loadSensorAssignment } = await import(sensorsUrl.href);
          loadSensorAssignment();
        }, {
          sensors: '/app/features/settings/sensors.js'
        });

        // Loading message is displayed
        await expect(page.locator('#sensor-assignment-body')).toContainText('Loading sensor probes');

        // WHILE the second load is in flight: clean baseline remains clean
        const loadingAudit = await auditRuntimeGuards(page);
        expect(loadingAudit.anySettingsFormDirty).toBe(false);
        expect(loadingAudit.dirtyForms.sensorAssignment).toBe(false);

        // Internal navigation must NOT be blocked during loading spinner
        const navOverview = await tryNavigateTab(page, 'tab-overview', { expectBlocked: false, fromTab: 'tab-settings' });
        expect(navOverview.navigated).toBe(true);

        // Return to Settings
        await tryNavigateTab(page, 'tab-settings', { expectBlocked: false, fromTab: 'tab-overview' });
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        // Reload during clean loading is not blocked
        const cleanReload = await tryReloadWithDialogCheck(page, { expectBlocked: false });
        expect(cleanReload.blocked).toBe(false);
        await ensureSectionExpanded(page, 'sensor-assignment-section');

        // Resolve deferred map request clean
        mapQueue.resolveAll({ payload: syntheticV8MapPadded() });
        await expect(page.locator('[data-assignment-field="label"]').first()).toBeVisible();

        // 3. Dirty-reload admission regression:
        // User makes a genuine draft edit on channel
        const channelSelect = page.locator('[data-assignment-field="channel"]').first();
        await channelSelect.selectOption('4');
        await channelSelect.dispatchEvent('change');

        const draftAudit = await auditRuntimeGuards(page);
        expect(draftAudit.dirtyForms.sensorAssignment).toBe(true);
        expect(draftAudit.anySettingsFormDirty).toBe(true);

        // Attempt second reload while dirty:
        // Trigger loadSensorAssignment; genuine draft must be preserved and NOT wiped by un-admitted reload
        await page.evaluate(async paths => {
          const sensorsUrl = new URL(paths.sensors, location.href);
          const { loadSensorAssignment } = await import(sensorsUrl.href);
          loadSensorAssignment();
        }, {
          sensors: '/app/features/settings/sensors.js'
        });

        // Draft channel value '4' must be retained and dirty state remains true
        await expect(channelSelect).toHaveValue('4');
        const retainedAudit = await auditRuntimeGuards(page);
        expect(retainedAudit.dirtyForms.sensorAssignment).toBe(true);
        expect(retainedAudit.anySettingsFormDirty).toBe(true);

        // All hydration requests above are settled; dirty admission must leave no new request.
        expect(mapQueue.pendingCount()).toBe(0);
        await expect(channelSelect).toHaveValue('4');
        expect((await auditRuntimeGuards(page)).dirtyForms.sensorAssignment).toBe(true);

        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });

      test('(6) an older live map response arrives after a newer rendered draft and cannot overwrite it', async ({ page }) => {
        await page.setViewportSize(vpSize);
        const queue = createDeferredQueue();
        let reads = 0;
        const { mutations, errors, consoleErrors } = await setupGhostEditsFixture(page, {
          onMapRequest: async (_route, _url, _method, fulfillJson) => {
            reads++;
            if (reads === 1) return fulfillJson(syntheticV8MapPadded(), 200, { 'X-Sensor-Logical-Series': 'unavailable' });
            const result = await queue.defer();
            return fulfillJson(result.payload, 200, { 'X-Sensor-Logical-Series': 'unavailable' });
          }
        });
        await page.goto('/?tab=tab-settings&settings=setup-hardware&section=sensor-assignment-section');
        await expect(page.locator('#app-loading-splash')).toBeHidden();
        await ensureSectionExpanded(page, 'sensor-assignment-section');
        await expect(page.locator('[data-assignment-field="channel"]').first()).toBeVisible();
        const startLoad = async name => page.evaluate(async ({ path, name }) => {
          const module = await import(new URL(path, location.href).href);
          window[name] = module.loadSensorAssignment();
        }, { path: '/app/features/settings/sensors.js', name });
        await startLoad('ghostOlderRead');
        await expect.poll(() => queue.pendingCount()).toBe(1);
        await startLoad('ghostNewerRead');
        await expect.poll(() => queue.pendingCount()).toBe(2);
        const current = syntheticV8MapPadded();
        current[0].probes[0].channel = 2;
        queue.resolveLatest({ payload: current });
        await page.evaluate(async () => { await window.ghostNewerRead; });
        const channel = page.locator('[data-assignment-field="channel"]').first();
        await expect(channel).toHaveValue('2');
        await channel.focus();
        await channel.selectOption('4');
        expect((await auditRuntimeGuards(page)).dirtyForms.sensorAssignment).toBe(true);
        expect(queue.pendingCount()).toBe(1); // The older request is still genuinely pending.
        queue.resolveNext({ payload: syntheticV8MapPadded() });
        await page.evaluate(async () => { await window.ghostOlderRead; });
        await expect(channel).toHaveValue('4');
        expect((await auditRuntimeGuards(page)).dirtyForms.sensorAssignment).toBe(true);
        expect(reads).toBe(3);
        expect(queue.pendingCount()).toBe(0);
        expect(mutations).toEqual([]);
        expect(errors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      });

    });
  }

  test('shell readiness failure diagnostics are bounded and preserve the original assertion', async ({ page }) => {
    // Controlled failed markup exercises the diagnostic only; it does not explain the intermittent app startup.
    await page.setContent('<div id="app-loading-splash" data-state="failed">Synthetic startup failure</div>');
    await expect(page.locator('#app-loading-splash')).toBeVisible();
    const errors = Array.from({ length: 7 }, (_, index) => `synthetic-page-error-${index}`);
    const consoleErrors = Array.from({ length: 8 }, (_, index) => `synthetic-console-error-${index}`);
    errors[1] = 'synthetic-page-error-1\ninjected-line';
    errors[6] = 'P'.repeat(500);
    consoleErrors[7] = 'C'.repeat(500);
    let failure;

    try {
      await expectShellReadyWithDiagnostics(page, { errors, consoleErrors }, 'controlled failed shell startup');
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).toMatch(/^Application shell readiness failed: /);
    expect(failure.message.length).toBeLessThan(5000);
    expect(failure.cause).toBeInstanceOf(Error);
    expect(failure.cause.message).toMatch(/toBeHidden/);

    const diagnostics = JSON.parse(failure.message.slice('Application shell readiness failed: '.length));
    expect(diagnostics.phase).toBe('controlled failed shell startup');
    expect(diagnostics.shell.splashDataState).toBe('failed');
    expect(diagnostics.shell.documentReadyState).toBe('complete');
    expect(Number.isFinite(diagnostics.shell.performanceNowMs)).toBe(true);
    expect(Number.isInteger(diagnostics.shell.performanceNowMs)).toBe(true);
    expect(diagnostics.pageErrors).toMatchObject({ totalCount: 7, includedCount: 6, omittedCount: 1, truncatedItemCount: 1 });
    expect(diagnostics.pageErrors.items).not.toContain('synthetic-page-error-0');
    expect(diagnostics.pageErrors.items).toContain('synthetic-page-error-1\\u000ainjected-line');
    expect(diagnostics.pageErrors.items).toContain('P'.repeat(300));
    expect(diagnostics.pageErrors.items.every(item => item.length <= 300)).toBe(true);
    expect(diagnostics.consoleErrors).toMatchObject({ totalCount: 8, includedCount: 6, omittedCount: 2, truncatedItemCount: 1 });
    expect(diagnostics.consoleErrors.items).not.toContain('synthetic-console-error-0');
    expect(diagnostics.consoleErrors.items).toContain('synthetic-console-error-2');
    expect(diagnostics.consoleErrors.items).toContain('C'.repeat(300));
    expect(diagnostics.consoleErrors.items.every(item => item.length <= 300)).toBe(true);
  });

  test('shell readiness diagnostics bound a pending snapshot probe without masking the assertion', async ({ page }) => {
    test.setTimeout(15000);
    await page.setContent('<div id="app-loading-splash" data-state="failed">Synthetic startup failure</div>');
    await expect(page.locator('#app-loading-splash')).toBeVisible();

    let rejectPendingProbe;
    let probeStartedAt;
    const pendingProbe = new Promise((_resolve, reject) => { rejectPendingProbe = reject; });
    const pageWithPendingProbe = {
      locator: page.locator.bind(page),
      evaluate: () => {
        probeStartedAt = process.hrtime.bigint();
        return pendingProbe;
      }
    };
    let failure;
    try {
      await expectShellReadyWithDiagnostics(pageWithPendingProbe,
        { errors: ['synthetic page error'], consoleErrors: ['synthetic console error'] }, 'pending probe control');
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(failure.cause).toBeInstanceOf(Error);
    expect(failure.cause.message).toMatch(/toBeHidden/);
    expect(probeStartedAt).toBeDefined();
    expect(Number(process.hrtime.bigint() - probeStartedAt) / 1e6).toBeLessThan(2500);
    expect(JSON.parse(failure.message.slice('Application shell readiness failed: '.length))).toMatchObject({
      phase: 'pending probe control',
      shell: { splashDataState: null, documentReadyState: null, performanceNowMs: null }
    });

    rejectPendingProbe(new Error('late synthetic probe rejection'));
  });

  test('shell readiness diagnostics fall back when a snapshot probe rejects', async ({ page }) => {
    test.setTimeout(15000);
    await page.setContent('<div id="app-loading-splash" data-state="failed">Synthetic startup failure</div>');
    await expect(page.locator('#app-loading-splash')).toBeVisible();
    let probeCalls = 0;
    const pageWithRejectedProbe = {
      locator: page.locator.bind(page),
      evaluate: () => {
        probeCalls++;
        return Promise.reject(new Error('synthetic snapshot probe failure'));
      }
    };
    let failure;
    try {
      await expectShellReadyWithDiagnostics(pageWithRejectedProbe,
        { errors: ['synthetic page error'], consoleErrors: ['synthetic console error'] }, 'rejected probe control');
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect(failure.cause).toBeInstanceOf(Error);
    expect(failure.cause.message).toMatch(/toBeHidden/);
    expect(probeCalls).toBe(1);
    expect(JSON.parse(failure.message.slice('Application shell readiness failed: '.length))).toMatchObject({
      phase: 'rejected probe control',
      shell: { splashDataState: null, documentReadyState: null, performanceNowMs: null }
    });
  });

});
