const { expect, test } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { expectVisualComparison } = require('../visual-comparison-helper');

for (const [name, width] of [['mobile', 390], ['tablet', 820], ['desktop', 1280]]) {
  test(`EX03 evidence components ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    // The visual server's guide-only auth bypass does not expose the production asset routes.
    await page.route('**/assets/brand/gaia-full.svg', route => route.fulfill({
      contentType: 'image/svg+xml', body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'assets', 'brand', 'gaia-full.svg'))
    }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const section = page.locator('[aria-labelledby="sg-evidence-title"]');
    await section.scrollIntoViewIfNeeded();
    await expect(section.getByRole('heading', { name: 'Overview & Timeline' })).toBeVisible();
    await expect(section).toContainText('28.2°C');
    await expect(section).toContainText('67%');
    await expect(section).toContainText('Earlier revision');
    await expect(section).toContainText('not capture time');
    const loadingMark = section.locator('.evidence-loading-mark');
    await expect(loadingMark).toHaveAttribute('src', '/assets/brand/gaia-full.svg');
    await expect(loadingMark).toHaveCSS('width', '128px');
    await expect(loadingMark).toHaveCSS('height', '128px');
    await loadingMark.evaluate(image => image.decode());
    await expect(section.locator('.timeline-source-filters button[aria-pressed]')).toHaveCount(3);
    await expect(section.locator('.timeline-source-filters input')).toHaveCount(0);
    for (const control of await section.locator('.timeline-refresh-controls .btn, .timeline-source-filters button, .lightbox-recovery .btn').all()) {
      expect((await control.boundingBox()).height).toBeGreaterThanOrEqual(44);
    }
    expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expectVisualComparison(section, 'visual:ex03-evidence:section', `ex03-evidence-${name}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.005 });
    // The approved baseline is the quiet collapsed state. Prove the temporal truth
    // is still reachable by keyboard without introducing another screenshot baseline.
    const details = section.locator('.photo-details');
    await expect(details.locator('p').first()).toBeHidden();
    await expect(section.getByText('Older source time', { exact: true })).toBeVisible();
    await details.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(details.locator('summary')).toBeFocused();
    await expect(details.locator('p').first()).toBeVisible();
    await expect(details).toContainText('File modified, not capture time');
    await expect(details).toContainText('Checked · 10 Jul 2026, 12:00 PM UTC');
    expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}
