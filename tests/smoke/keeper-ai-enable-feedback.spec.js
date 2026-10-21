const fs = require('fs');
const {
  expect,
  test,
  expected422Console,
  scope,
  fixture,
  openKeeperSettings,
  expectKeeperOutcomeInViewport
} = require('./helpers/keeper-ai-smoke-fixture');

test('Keeper rejected enable explains the required model test beside the canonical off switch at 320px/200%', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const f = await fixture(page);
  f.config.enabled = false;
  await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
  await openKeeperSettings(page);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  let writes = 0;
  await page.route('**/api/keeper-ai/settings', route => {
    if (route.request().method() !== 'PUT') return route.fallback();
    writes++;
    f.config.validated = false;
    return route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'MODEL_NOT_VALIDATED', message: 'RAW_PRIVATE_SENTINEL' }) });
  });
  await page.locator('#keeper-enabled').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#keeper-enable-error')).toHaveText('Keeper AI could not be enabled. Test the saved model first.');
  await expect(page.locator('#keeper-enable-error')).toHaveAttribute('role', 'alert');
  await expect(page.locator('#keeper-enable-error details')).toHaveCount(0);
  await expect(page.locator('#keeper-enable-help')).toHaveText('Test the saved model before enabling Keeper AI.');
  await expect(page.locator('#keeper-enabled')).not.toBeChecked();
  await expect(page.locator('#keeper-enabled')).toBeDisabled();
  await expect(page.locator('#keeper-enable-status')).toBeHidden();
  await expect(page.locator('#keeper-ai-settings-section')).not.toContainText('RAW_PRIVATE_SENTINEL');
  expect(writes).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('#keeper-enable-error').screenshot({ path: testInfo.outputPath('keeper-enable-clear-error-mobile-200.png'), animations: 'disabled' });
  expect(f.errors).toHaveLength(1); // The deliberate HTTP rejection remains visible to the console guard.
});

for (const [name, width, enlarged] of [['desktop', 1280, false], ['320px with 200% text', 320, true]]) {
  test(`Keeper Settings action-local test rejection, stable focus and independent limit feedback at ${name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page, { testState: 'rejected', holdTest: true });
    await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
    await openKeeperSettings(page);
    const normalRootFont = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    if (enlarged) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(await page.evaluate(() => ({ width: innerWidth, rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize) })))
      .toEqual({ width, rootFont: normalRootFont * (enlarged ? 2 : 1) });
    await expect(page.locator('#keeper-key-entry')).toBeHidden();
    await expect(page.locator('#keeper-remove-key')).toBeVisible();
    await page.locator('#keeper-data-use > summary').click();
    await expect(page.locator('#keeper-data-use')).toContainText('human reviewers');
    await expect(page.locator('#keeper-data-use a').first()).toBeVisible();
    await page.locator('#keeper-data-use > summary').click();
    await page.locator('#keeper-refresh-models').click();
    await expect(page.locator('#keeper-model-status')).toContainText('Model candidates loaded');
    await page.locator('#keeper-model').selectOption('gemini-other');
    await page.locator('#keeper-save-model').click();
    await expect(page.locator('#keeper-model-status')).toContainText('Model saved');
    const button = page.locator('#keeper-test-model');
    await button.scrollIntoViewIfNeeded();
    await button.focus();
    // Model the real narrow-screen case: the keeper reaches Test near the bottom of the viewport.
    await button.evaluate(el => {
      scrollBy({ top: el.getBoundingClientRect().bottom - (innerHeight - 24), behavior: 'instant' });
      el.focus({ preventScroll: true });
    });
    const actionStartedAt = await page.evaluate(() => scrollY);
    await page.keyboard.press('Enter');
    await expect(page.locator('#keeper-model-status')).toContainText('Testing the saved key');
    await expect(page.locator('#keeper-model-error')).toBeHidden();
    await expect(page.locator('#keeper-settings-status')).toBeHidden();
    await expect(button).toBeDisabled();
    const testUrl = new URL('/api/keeper-ai/test', page.url()).href;
    const rejected = page.waitForResponse(response => response.url() === testUrl && response.status() === 422);
    const rejectionConsole = page.waitForEvent('console', message => expected422Console(message, testUrl));
    f.releaseTest();
    expect((await rejected).status()).toBe(422); await rejectionConsole;
    await expect(page.locator('#keeper-model-error')).toContainText('synthetic response failed validation');
    await expect(page.locator('#keeper-model-error')).toContainText('does not mean the saved key is invalid');
    await expect(page.locator('#keeper-model-error')).toContainText('Reference: quantity/UNSUPPORTED_QUANTITY');
    await expect(page.locator('#keeper-model-error')).not.toContainText('AI is off');
    await expect(page.locator('#keeper-model-error')).not.toContainText('remains off');
    await expect(page.locator('#keeper-model-status')).toBeHidden();
    await expect(page.locator('#keeper-settings-error')).toBeHidden();
    await expect(page.locator('#keeper-ai-settings-section')).not.toContainText('RAW_SENTINEL');
    await expect(button).toBeFocused();
    await expectKeeperOutcomeInViewport(page, '#keeper-model-error');
    await expect(page.locator('#keeper-model-error [data-keeper-outcome]')).toHaveText('Response validation failed.');
    await expect(page.locator('#keeper-model-error details')).not.toHaveJSProperty('open', true);
    await expect(page.locator('#keeper-enabled')).not.toBeChecked();
    await expect(page.locator('#keeper-enabled')).toBeDisabled();
    await expect(page.locator('#toast-container .toast.success')).toHaveCount(0);
    expect(f.requests.filter(request => request.path.endsWith('/test'))).toHaveLength(1);
    fs.mkdirSync('/tmp/opencode/keeper-settings-feedback', { recursive: true });
    await page.screenshot({ path: `/tmp/opencode/keeper-settings-feedback/test-rejection-viewport-${width}.png`, animations: 'disabled' });
    fs.writeFileSync(`/tmp/opencode/keeper-settings-feedback/test-rejection-layout-${width}.json`, JSON.stringify(await page.evaluate(() => ({ width: innerWidth, height: innerHeight,
      rootFontSize: getComputedStyle(document.documentElement).fontSize, focus: document.activeElement.id,
      outcome: document.querySelector('#keeper-model-error [data-keeper-outcome]').getBoundingClientRect().toJSON(),
      header: document.querySelector('.app-header').getBoundingClientRect().toJSON() })), null, 2));
    fs.writeFileSync(`/tmp/opencode/keeper-settings-feedback/test-rejection-reveal-${width}.json`, JSON.stringify({ actionStartedAt, completedAt: await page.evaluate(() => scrollY) }, null, 2));
    const modelStep = page.locator('[aria-labelledby="keeper-model-heading"]');
    await modelStep.screenshot({ path: testInfo.outputPath(`keeper-test-rejection-${width}.png`), animations: 'disabled' });
    fs.copyFileSync(testInfo.outputPath(`keeper-test-rejection-${width}.png`), `/tmp/opencode/keeper-settings-feedback/test-rejection-${width}.png`);
    const details = page.locator('#keeper-model-error details');
    await details.locator('summary').focus(); await page.keyboard.press('Enter');
    await expect(details).toHaveJSProperty('open', true);
    await expect(details.locator('p')).toContainText('Reference: quantity/UNSUPPORTED_QUANTITY');
    await expect(details.locator('p')).toContainText('does not mean the saved key is invalid');
    await page.keyboard.press('Enter');
    await expect(details).toHaveJSProperty('open', false);
    await page.locator('#keeper-daily-limit').fill('25');
    await page.locator('#keeper-save-limit').click();
    await expect(page.locator('#keeper-limit-status')).toHaveText('Daily provider request limit saved.');
    await expect(page.locator('#keeper-model-error')).toBeVisible();
    await expect(page.locator('#keeper-enable-status')).toBeHidden();
    await expect(page.locator('#keeper-settings-status')).toBeHidden();
    const limitStep = page.locator('[aria-labelledby="keeper-enable-heading"]');
    await limitStep.screenshot({ path: `/tmp/opencode/keeper-settings-feedback/limit-feedback-${width}.png`, animations: 'disabled' });
    f.setTest('ready');
    await button.click();
    await expect(page.locator('#keeper-model-status')).toHaveText('Test passed. Enable AI when ready.');
    await expect(button).toBeFocused();
    await expectKeeperOutcomeInViewport(page, '#keeper-model-status');
    await expect(page.locator('#keeper-model-error')).toBeHidden();
    await expect(page.locator('#keeper-limit-status')).toHaveText('Daily provider request limit saved.');
    await expect(page.locator('#toast-container .toast.success')).toContainText('Key and model test passed.');
    await expect(page.locator('#keeper-enabled')).not.toBeChecked();
    await page.screenshot({ path: `/tmp/opencode/keeper-settings-feedback/test-success-viewport-${width}.png`, animations: 'disabled' });
    expect(f.errors).toHaveLength(1); // The deliberate setup rejection is recorded, not whitelisted.
    expect(f.errors[0]).toMatch(/status of 422\b/);
    expect(f.rejectionAudit()).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const movement of ['scroll', 'focus']) {
  test(`Keeper Settings does not pull the user back to a completed test after ${movement} moves away`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const f = await fixture(page, { holdTest: true });
    await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
    await openKeeperSettings(page);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(await page.evaluate(() => ({ width: innerWidth, font: getComputedStyle(document.documentElement).fontSize }))).toEqual({ width: 320, font: '32px' });
    await page.locator('#keeper-refresh-models').click();
    await page.locator('#keeper-model').selectOption('gemini-other');
    await page.locator('#keeper-save-model').click();
    const button = page.locator('#keeper-test-model');
    await expect(button).toBeEnabled();
    await button.click();
    await expect(page.locator('#keeper-model-status')).toContainText('Testing the saved key');
    const outside = page.locator('#gaia-overview-link');
    if (movement === 'focus') await outside.focus();
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    f.releaseTest();
    await expect(page.locator('#keeper-model-status')).toHaveText('Test passed. Enable AI when ready.');
    await expect(button).toBeEnabled();
    if (movement === 'focus') await expect(outside).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBe(0);
    expect(f.requests.filter(request => request.path.endsWith('/test'))).toHaveLength(1);
    expect(f.errors).toEqual([]);
  });
}
