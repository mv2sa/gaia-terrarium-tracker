const { test, expect } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');

for (const [viewport, width, height] of [['desktop', 1280, 900], ['phone', 390, 844]]) {
  test(`monitoring incident evidence at ${viewport} width`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const section = page.getByRole('region', { name: 'Monitoring incidents Experimental' });
    await expect(section.getByRole('heading', { name: 'Recovered before review · 1' })).toBeVisible();
    await expect(section.getByText('Second check timed out.')).toBeVisible();
    await expectVisualComparison(section, 'visual:monitoring-incidents:queue', `buzz-${viewport}.png`, { animations: 'disabled' });
  });
}
