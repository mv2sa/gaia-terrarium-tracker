const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { stabilizeStyleGuideCaptureOrigin } = require('../helpers/style-guide-capture-origin');

// Fractional document origins measured from live base 9504f403 (in 1/64 px).
for (const [name, viewport, phase] of [['desktop', { width: 1280, height: 900 }, 39], ['mobile', { width: 320, height: 844 }, 56], ['tablet', { width: 700, height: 900 }, 42]]) {
  test(`keeper care static review, consent and recovery example on ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const providerRequests = [];
    page.on('request', request => { if (/\/api\/keeper-ai/.test(request.url())) providerRequests.push(request.url()); });
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
    await page.evaluate(() => document.fonts.ready);
    const region = page.getByRole('region', { name: 'Care research · keeper review first', exact: true });
    await region.scrollIntoViewIfNeeded();
    await expect(region).toContainText('Static synthetic examples only');
    await expect(region).toContainText('HIGH reasoning');
    await expect(region).toContainText('up to 2 requests');
    expect(await region.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    // Settle locator screenshot positioning before measuring the origin to restore.
    await region.screenshot({ animations: 'disabled' });
    const capture = await stabilizeStyleGuideCaptureOrigin(region, phase / 64);
    try {
      await expectVisualComparison(region, 'visual:style-guide:keeper-care', `keeper-care-${name}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.005 });
    } finally {
      await capture.restore();
      const restored = await region.evaluate(node => ({
        style: node.previousElementSibling.getAttribute('style'), y: node.getBoundingClientRect().y + scrollY
      }));
      await test.info().attach(`keeper-care-origin-${name}`, { body: JSON.stringify({ ...capture.evidence, restored }), contentType: 'application/json' });
      expect(restored.style).toBe(capture.evidence.originalStyle);
      expect(Math.abs(restored.y - capture.evidence.beforeY)).toBeLessThanOrEqual(1 / 64);
    }
    const consent = region.getByText('Request consent · example only', { exact: true });
    await consent.focus(); await page.keyboard.press('Enter');
    const checkbox = region.getByRole('checkbox', { name: /I understand this request/ });
    await checkbox.focus(); await page.keyboard.press('Space'); await expect(checkbox).toBeChecked();
    await region.getByText('Draft and source review · synthetic example', { exact: true }).click();
    await expect(region.getByRole('region', { name: 'Synthetic grounded text with inline citations, read only' })).toBeVisible();
    await region.getByText('Recovery and separate care test · examples', { exact: true }).click();
    await expect(region).toContainText('Stopping a local request does not guarantee the provider stopped processing');
    await page.addStyleTag({ content: 'html { font-size: 200%; }' });
    await page.waitForFunction(() => getComputedStyle(document.documentElement).fontSize === '32px');
    expect(await region.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const targets = await region.locator('.keeper-care-button, summary').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
    expect(targets.every(height => height >= 44)).toBe(true);
    expect(providerRequests).toEqual([]);
    await test.info().attach(`keeper-care-expanded-${name}`, { body: await region.screenshot({ animations: 'disabled' }), contentType: 'image/png' });
  });
}
