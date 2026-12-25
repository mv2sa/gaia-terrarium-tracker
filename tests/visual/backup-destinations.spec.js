const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { stabilizeStyleGuideCaptureOrigin } = require('../helpers/style-guide-capture-origin');

// Fractional document origins measured from live base 9504f403 (in 1/64 px).
const viewports = [
  ['desktop', 1280, 900, 19],
  ['tablet', 768, 900, 10],
  ['390', 390, 844, 6],
  ['320', 320, 760, 49]
];

for (const [name, width, height, phase] of viewports) {
  test(`manual verified destinations fit and scroll at ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    const destinationRequests = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/backup/destinations')) destinationRequests.push(request.url());
    });
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });

    const example = page.getByRole('region', { name: 'Manual destination copy', exact: true });
    await expect(example).toContainText('Readback and your acknowledgement do not prove an independent fault domain.');
    const ready = example.locator('[data-style-guide-destination="ready"]');
    await expect(ready).toBeVisible();
    await expect(ready.locator('#sg-backup-destination-select option')).toHaveCount(2);
    await expect(ready.locator('.backup-destination-source-status')).toContainText('Ready to copy');
    await expect(ready.locator('.backup-destination-attempt')).toHaveCount(0);
    const sourceDetails = ready.locator('.backup-destination-source-details');
    const stateGuide = example.locator('.backup-destination-state-guide');
    await expect(sourceDetails).toBeVisible();
    await expect(stateGuide.locator('summary')).toHaveText('See all 12 delivery states');
    expect(await sourceDetails.evaluate(node => node.open)).toBe(false);
    expect(await stateGuide.evaluate(node => node.open)).toBe(false);
    expect(destinationRequests).toEqual([]);
    expect(await example.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await example.scrollIntoViewIfNeeded();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.mouse.move(Math.floor(width / 2), Math.floor(height / 2));
    await page.mouse.wheel(0, 200);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore);
    const scrollAfter = await page.evaluate(() => window.scrollY);
    await page.mouse.wheel(0, -200);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(scrollAfter);
    await example.scrollIntoViewIfNeeded();

    const acknowledgement = example.getByRole('checkbox', { name: /I acknowledge this exact copy's filesystem relationship/ });
    const copy = example.getByRole('button', { name: 'Copy this archive', exact: true });
    await expect(acknowledgement).not.toBeChecked();
    await expect(copy).toBeDisabled();
    await acknowledgement.press('Space');
    await expect(copy).toBeEnabled();
    const destination = ready.locator('#sg-backup-destination-select');
    await expect(destination).toHaveAccessibleDescription(/Different filesystem observed/);
    await destination.selectOption({ index: 0 });
    await expect(destination).toHaveAccessibleDescription(/^Choose a destination/);
    await expect(acknowledgement).toBeDisabled();
    await expect(acknowledgement).not.toBeChecked();
    await expect(copy).toBeDisabled();
    await destination.selectOption({ index: 1 });
    await expect(copy).toBeDisabled();
    await acknowledgement.press('Space');
    await expect(acknowledgement).toBeChecked();
    await expect(copy).toBeEnabled();
    await acknowledgement.focus();
    await expect(acknowledgement).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(copy).toBeFocused();
    const actionBounds = await copy.boundingBox();
    expect(actionBounds.y).toBeGreaterThanOrEqual(0);
    expect(actionBounds.y + actionBounds.height).toBeLessThanOrEqual(height);

    const sourceSummary = sourceDetails.locator('summary');
    await sourceSummary.focus();
    await expect(sourceSummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => sourceDetails.evaluate(node => node.open)).toBe(true);
    await expect(sourceDetails.locator('.backup-destination-source-facts code').first())
      .toHaveText('10000000-0000-4000-8000-000000000009');
    await expect(sourceDetails.locator('.backup-destination-source-facts dd').nth(1))
      .toHaveText('1,572,864 bytes (1.5 MiB)');
    await expect(sourceDetails.locator('.backup-destination-source-facts code').last()).toHaveText('a'.repeat(64));
    await page.keyboard.press('Enter');
    await expect.poll(() => sourceDetails.evaluate(node => node.open)).toBe(false);

    const stateSummary = stateGuide.locator('summary');
    await stateSummary.focus();
    await expect(stateSummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => stateGuide.evaluate(node => node.open)).toBe(true);
    await expect(stateGuide.locator('.backup-destination-state-grid [role="listitem"]')).toHaveCount(12);
    await expect(stateGuide.locator('.backup-destination-state-grid')).toContainText('Completion uncertain');
    await expect(stateGuide.locator('.backup-destination-state-grid')).toContainText('Reconciliation required');
    await expect(stateGuide.locator('.backup-destination-state-grid')).toContainText('Do not start another copy');
    await page.keyboard.press('Enter');
    await expect.poll(() => stateGuide.evaluate(node => node.open)).toBe(false);

    await page.evaluate(() => document.activeElement?.blur());
    await example.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    expect(await example.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const reviewPath = info.outputPath(`backup-destinations-rendered-${name}.png`);
    await example.screenshot({ path: reviewPath, animations: 'disabled' });
    await info.attach(`backup-destinations-rendered-${name}`, { path: reviewPath, contentType: 'image/png' });
    const capture = await stabilizeStyleGuideCaptureOrigin(example, phase / 64);
    try {
      await expectVisualComparison(example, 'visual:style-guide:backup-destinations', `backup-destinations-${name}.png`, {
        animations: 'disabled', maxDiffPixelRatio: 0.005
      });
    } finally {
      await capture.restore();
      const restored = await example.evaluate(node => ({
        style: node.previousElementSibling.getAttribute('style'), y: node.getBoundingClientRect().y + scrollY
      }));
      await info.attach(`backup-destinations-origin-${name}`, { body: JSON.stringify({ ...capture.evidence, restored }), contentType: 'application/json' });
      expect(restored.style).toBe(capture.evidence.originalStyle);
      expect(Math.abs(restored.y - capture.evidence.beforeY)).toBeLessThanOrEqual(1 / 64);
    }
  });
}
