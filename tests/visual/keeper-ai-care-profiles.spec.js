const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');

for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 320, height: 844 }], ['tablet', { width: 700, height: 900 }]]) {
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
    await expectVisualComparison(region, 'visual:style-guide:keeper-care', `keeper-care-${name}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.005 });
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
