const { test, expect } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { preserveCaptureOrigin } = require('./style-guide-capture');

// Fractional document origins measured from live base ed8dc74b (in 1/64 px).
const viewports = [
  ['desktop', 1280, 900, 19],
  ['phone', 390, 844, 35]
];

for (const [viewport, width, height, phase] of viewports) {
  test(`monitoring incident evidence at ${viewport} width`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const section = page.getByRole('region', { name: 'Monitoring incidents Experimental' });
    await expect(section.getByRole('heading', { name: 'Recovered before review · 1' })).toBeVisible();
    await expect(section.getByText('Second check timed out.')).toBeVisible();
    const disclosures = section.locator('.buzz-disclosure');
    await expect(disclosures).toHaveCount(3);
    for (const summary of await disclosures.locator(':scope > summary').all()) {
      expect((await summary.boundingBox()).height, 'Buzz disclosure summaries retain 44px touch targets').toBeGreaterThanOrEqual(44);
    }
    const delivery = disclosures.last();
    const body = await delivery.locator('.buzz-disclosure-body').boundingBox();
    const copy = await delivery.locator('.buzz-disclosure-copy').boundingBox();
    const toggle = await delivery.getByRole('button', { name: 'Disable on this browser' }).boundingBox();
    const preview = await delivery.locator('.buzz-preview').boundingBox();
    const eyebrow = await delivery.locator('.buzz-preview .evidence-eyebrow').boundingBox();
    const previewTitle = await delivery.locator('.buzz-preview strong').boundingBox();
    const previewBody = await delivery.locator('.buzz-preview p:not(.evidence-eyebrow)').boundingBox();
    expect(toggle.y - (copy.y + copy.height), 'Explanation and button keep visible spacing without double gap').toBeGreaterThanOrEqual(10);
    expect(toggle.y - (copy.y + copy.height)).toBeLessThanOrEqual(16);
    expect(preview.y - (toggle.y + toggle.height), 'Button and notification preview keep visible spacing').toBeGreaterThanOrEqual(10);
    expect(previewTitle.y, 'Preview title sits below eyebrow').toBeGreaterThan(eyebrow.y + eyebrow.height);
    expect(previewBody.y, 'Preview body sits below title').toBeGreaterThan(previewTitle.y + previewTitle.height);
    if (viewport === 'desktop') expect(toggle.width).toBeLessThan(body.width * 0.75);
    else expect(Math.abs(toggle.width - body.width)).toBeLessThanOrEqual(2);
    const capture = await preserveCaptureOrigin(section, phase / 64, { flowStart: section.locator('..') });
    try {
      await expectVisualComparison(section, 'visual:monitoring-incidents:queue', `buzz-${viewport}.png`, { animations: 'disabled' });
    } finally {
      await capture.restore();
    }
  });
}
