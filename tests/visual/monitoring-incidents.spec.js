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
    const alertSwitch = delivery.getByRole('switch', { name: 'Browser notifications', exact: true });
    const pushSwitch = delivery.getByRole('switch', { name: 'Closed-tab Web Push', exact: true });
    await expect(alertSwitch).toBeChecked();
    await expect(pushSwitch).toBeChecked();
    const alertLabel = await alertSwitch.locator('xpath=ancestor::label').boundingBox();
    const copy = await delivery.locator('.buzz-disclosure-copy').boundingBox();
    const preview = await delivery.locator('.buzz-preview').boundingBox();
    const pushBox = await delivery.locator('.buzz-push-subsection').boundingBox();
    const pushLabel = await pushSwitch.locator('xpath=ancestor::label').boundingBox();
    const eyebrow = await delivery.locator('.buzz-preview .evidence-eyebrow').boundingBox();
    const previewTitle = await delivery.locator('.buzz-preview strong').boundingBox();
    const previewBody = await delivery.locator('.buzz-preview p:not(.evidence-eyebrow)').boundingBox();
    expect(alertLabel.height, 'Browser notifications switch retains 44px touch target').toBeGreaterThanOrEqual(44);
    expect(copy.y - (alertLabel.y + alertLabel.height), 'Switch and explanation keep clean spacing').toBeGreaterThanOrEqual(8);
    expect(preview.y - (copy.y + copy.height), 'Explanation and notification preview keep visible spacing').toBeGreaterThanOrEqual(10);
    expect(pushBox.y - (preview.y + preview.height), 'Closed-tab push subsection sits cleanly below preview').toBeGreaterThanOrEqual(10);
    expect(pushLabel.height, 'Closed-tab push switch retains 44px touch target').toBeGreaterThanOrEqual(44);
    expect(previewTitle.y, 'Preview title sits below eyebrow').toBeGreaterThan(eyebrow.y + eyebrow.height);
    expect(previewBody.y, 'Preview body sits below title').toBeGreaterThan(previewTitle.y + previewTitle.height);
    await expect(section.locator('.buzz-settings-example')).toBeVisible();
    await expect(section.locator('.buzz-settings-example').getByRole('switch', { name: 'Closed-tab Web Push', exact: true })).toBeChecked();
    const capture = await preserveCaptureOrigin(section, phase / 64, { flowStart: section.locator('..') });
    try {
      await expectVisualComparison(section, 'visual:monitoring-incidents:queue', `buzz-${viewport}.png`, { animations: 'disabled' });
    } finally {
      await capture.restore();
    }
  });
}
