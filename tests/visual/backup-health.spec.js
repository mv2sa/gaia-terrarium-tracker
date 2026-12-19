const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { stabilizeStyleGuideCaptureOrigin } = require('../helpers/style-guide-capture-origin');

const viewports = [
  ['desktop', 1280, 900],
  ['tablet', 768, 900],
  ['390', 390, 844],
  ['320', 320, 760]
];

for (const [name, width, height] of viewports) {
  test(`backup health and storage dashboard fits and interacts at ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    const healthRequests = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/backup/')) healthRequests.push(request.url());
    });
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });

    const example = page.getByRole('region', { name: 'Backup health and storage', exact: true });
    await expect(example).toBeVisible();
    const panel = example.locator('[data-style-guide-backup-health-panel="ready"]');
    await expect(panel).toBeVisible();
    await expect(panel.locator('.btn.primary')).toHaveCount(0);
    await expect(panel).toContainText('3h 15m ago');
    await expect(panel).toContainText('Source logical bytes');
    await expect(panel).toContainText('Free space is per pool, not a total, quota or guarantee of completion.');
    await expect(panel).toContainText('Camera media only. This is not a complete Gaia backup.');
    await expect(panel.locator('.backup-health-storage-row')).toHaveCount(5);
    await expect(panel.locator('.backup-health-pool-card')).toHaveCount(2);

    const cycleDetails = panel.locator('.backup-health-details');
    const stateGuide = example.locator('[data-style-guide-backup-health="states"]');
    expect(await cycleDetails.evaluate(node => node.open)).toBe(false);
    expect(await stateGuide.evaluate(node => node.open)).toBe(false);
    expect(healthRequests).toEqual([]);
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

    const cycleSummary = cycleDetails.locator('summary');
    await cycleSummary.focus();
    await expect(cycleSummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => cycleDetails.evaluate(node => node.open)).toBe(true);
    await expect(cycleDetails).toContainText('canopy-reserve');
    await page.keyboard.press('Enter');
    await expect.poll(() => cycleDetails.evaluate(node => node.open)).toBe(false);

    const stateSummary = stateGuide.locator('summary');
    await stateSummary.focus();
    await expect(stateSummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect.poll(() => stateGuide.evaluate(node => node.open)).toBe(true);
    await expect(stateGuide.locator('.backup-health-state-grid [role="listitem"]')).toHaveCount(5);
    await expect(stateGuide).toContainText('Managed key recovery required');
    await expect(stateGuide).toContainText('History not inspected');
    await expect(stateGuide).toContainText('Older evidence');
    await page.keyboard.press('Enter');
    await expect.poll(() => stateGuide.evaluate(node => node.open)).toBe(false);

    await page.evaluate(() => document.activeElement?.blur());
    await example.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    expect(await example.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const reviewPath = info.outputPath(`backup-health-rendered-${name}.png`);
    await example.screenshot({ path: reviewPath, animations: 'disabled' });
    await info.attach(`backup-health-rendered-${name}`, { path: reviewPath, contentType: 'image/png' });

    const capture = await stabilizeStyleGuideCaptureOrigin(example, 0);
    try {
      await expectVisualComparison(example, 'visual:style-guide:backup-health', `backup-health-${name}.png`, {
        animations: 'disabled', maxDiffPixelRatio: 0.005
      });
    } finally {
      await capture.restore();
    }
  });
}

for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844]]) {
  test(`backup health dashboard reflows cleanly at 200% text size on ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; } html { font-size: 200% !important; }' });

    const example = page.getByRole('region', { name: 'Backup health and storage', exact: true });
    await example.scrollIntoViewIfNeeded();
    expect(await example.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const reviewPath = info.outputPath(`backup-health-200pct-${name}.png`);
    await example.screenshot({ path: reviewPath, animations: 'disabled' });
    await info.attach(`backup-health-200pct-${name}`, { path: reviewPath, contentType: 'image/png' });
  });
}
