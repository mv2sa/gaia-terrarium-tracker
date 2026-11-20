const { expect, test } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { stabilizeStyleGuideCaptureOrigin } = require('../helpers/style-guide-capture-origin');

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
    const card = section.locator('.overview-card');
    await expect(card.locator('.overview-card-body > section').first()).toHaveClass('overview-camera');
    const play = card.getByRole('button', { name: 'Play live view for Example savannah' });
    await expect(play.locator('.ph-play')).toBeVisible();
    await expect(card.locator('.evidence-image-button button')).toHaveCount(0);
    expect((await play.boundingBox()).height).toBeGreaterThanOrEqual(44);
    const liveExample = page.locator('[aria-labelledby="sg-live-camera-title"]');
    await expect(liveExample.locator('.overview-camera-media .overview-live-toggle')).toHaveCount(0);
    const stop = liveExample.getByRole('button', { name: 'Stop live view for Example live enclosure' });
    await expect(stop).toHaveText('Stop');
    await expect(stop.locator('.icon')).toHaveCount(0);
    await expect(liveExample.locator('.overview-camera-heading .overview-live-stop')).toHaveCount(1);
    await expect(liveExample.locator('.overview-live-controls')).toHaveCount(0);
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
    // The preceding split Settings examples change the mobile fractional document origin, not the evidence subject.
    const capture = name === 'mobile' ? await stabilizeStyleGuideCaptureOrigin(section, 14 / 64) : null;
    try {
      if (capture) {
        await test.info().attach('ex03-evidence-mobile-origin', {
          body: JSON.stringify(capture.evidence),
          contentType: 'application/json'
        });
      }
      await expectVisualComparison(section, 'visual:ex03-evidence:section', `ex03-evidence-${name}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.005 });
    } finally {
      if (capture) await capture.restore();
    }
    // Overview has no routine metadata disclosure; the original-photo action retains provenance.
    await expect(card.locator('.overview-camera details')).toHaveCount(0);
    const photo = card.getByRole('button', { name: /Open example camera photo/ });
    await expect(photo).toHaveAccessibleName(/File modified · 10 Jul 2026, 11:42 AM UTC/);
    await expect(photo).toHaveAttribute('data-caption', /File modified/);
    await expect(section.getByText('Older source time', { exact: true })).toBeVisible();
    expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const means = page.locator('[data-style-guide-overview-mean]');
    await expect(means.locator('.overview-summary-detail')).toHaveCount(5);
    await expect(means.locator('.overview-summary-detail > summary')).toHaveText(['Sources & timing', 'Temperature details', 'Humidity details', 'Methodology', 'Probe coverage & exclusions']);
    for (const detail of await means.locator('.overview-summary-detail').all()) await expect(detail).not.toHaveAttribute('open');
    await expect(means.locator('[data-summary-metric="temperature"]')).toContainText('Partial history');
    await expect(means.locator('[data-summary-metric="humidity"] dd')).toHaveText('Unavailable');
    const history = means.locator('[data-overview-detail="history"]');
    const historySummary = history.locator(':scope > summary');
    await expect(history).not.toHaveAttribute('open');
    await expect(historySummary).toHaveText('History summary');
    await historySummary.focus();
    await expect(historySummary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(history).toHaveAttribute('open');
    await expect(historySummary).toBeFocused();
    for (const key of ['sources', 'temperature', 'humidity', 'methodology', 'coverage']) {
      const detail = means.locator(`[data-overview-detail="${key}"]`);
      await detail.locator('summary').focus(); await page.keyboard.press('Enter');
      await expect(detail).toHaveAttribute('open');
    }
    await expect(means.locator('[data-overview-detail="sources"]')).toContainText('24 elapsed hours');
    const methodology = means.locator('[data-overview-detail="methodology"]');
    await expect(methodology).toContainText('equal weight');
    await expect(methodology.locator('ul')).toHaveCount(0);
    await expect(means.locator('[data-overview-detail="coverage"]')).toContainText('Probe coverage & exclusions');
    expect(await means.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}
