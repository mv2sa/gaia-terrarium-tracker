const { expect, test } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');

async function expectAlignedScreenshot(locator, name) {
  // Earlier style-guide examples can shift this card by a fraction of a pixel.
  // Align only its capture origin, not its size or children, to keep crops stable.
  const original = await locator.evaluate(node => {
    const original = { position: node.style.position, top: node.style.top };
    const documentTop = node.getBoundingClientRect().top + window.scrollY;
    node.style.position = 'relative';
    node.style.top = `${Math.round(documentTop) - documentTop}px`;
    node.scrollIntoView({ block: 'start' });
    return original;
  });
  try {
    await expectVisualComparison(locator, 'visual:backup-selective:card', name, { animations: 'disabled', maxDiffPixelRatio: 0.005 });
  } finally {
    await locator.evaluate((node, original) => {
      node.style.position = original.position;
      node.style.top = original.top;
    }, original);
  }
}

// Focused new baselines only. The examples contain synthetic metadata, never live care records.
for (const [name, width, height] of [['desktop', 1280, 900], ['390', 390, 844], ['320', 320, 760]]) {
  test(`selective backup normal, unavailable, empty and limit states at ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
    for (const state of ['normal', 'error', 'empty', 'limit']) {
      const example = page.locator(`[data-style-guide-backup="${state}"]`);
      await example.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
      expect(await example.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expectAlignedScreenshot(example, `backup-selective-${state}-${name}.png`);
    }
    const normal = page.locator('[data-style-guide-backup="normal"]');
    await expect(normal).toContainText('Unavailable in this version');
    await expect(normal.locator('label:has(input:checked:disabled)')).toContainText('resident reference photos, even if uploads are off');
    await expect(normal.locator('input:checked:disabled')).toHaveCount(1);
    await expect(page.locator('[data-style-guide-backup="empty"] button')).toBeDisabled();
    for (const state of ['ready', 'awaiting-ack', 'recovery-required']) {
      const workflow = page.locator(`[data-style-guide-backup-key="${state}"]`);
      await workflow.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
      expect(await workflow.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expectAlignedScreenshot(workflow, `backup-key-${state}-${name}.png`);
      await workflow.screenshot({ path: info.outputPath(`backup-key-rendered-${state}-${name}.png`), animations: 'disabled' });
    }
    const dataProtection = page.getByRole('region', { name: 'Data Protection', exact: true });
    await expect(dataProtection).toContainText('Overwrite can remove records added after this backup.');
    await expect(dataProtection).toContainText('Fern enclosure · Settings · enclosure_baseline.json');
    const conflict = dataProtection.getByRole('region', { name: 'Example blocked restore' });
    await expect(conflict).toContainText('Extra local entries after the backup · blocked');
    await expect(conflict).toContainText('2026-05-04-observations.jsonl');
    await expect(conflict.getByRole('button', { name: 'Apply Restore' })).toBeDisabled();
    await expect(dataProtection.getByRole('status').filter({ hasText: 'Settings editing is paused' })).toContainText('Refresh restore status');
    await dataProtection.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
    expect(await dataProtection.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expectAlignedScreenshot(dataProtection, `backup-data-protection-${name}.png`);
    await dataProtection.screenshot({ path: info.outputPath(`backup-data-protection-rendered-${name}.png`), animations: 'disabled' });
  });
}

test('managed backup-key state examples fit a 768px tablet viewport', async ({ page }, info) => {
  await page.setViewportSize({ width: 768, height: 900 });
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
  for (const state of ['ready', 'awaiting-ack', 'recovery-required']) {
    const workflow = page.locator(`[data-style-guide-backup-key="${state}"]`);
    await workflow.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
    expect(await workflow.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expectAlignedScreenshot(workflow, `backup-key-${state}-768.png`);
    await workflow.screenshot({ path: info.outputPath(`backup-key-rendered-${state}-768.png`), animations: 'disabled' });
  }
  const dataProtection = page.getByRole('region', { name: 'Data Protection', exact: true });
  await dataProtection.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
  expect(await dataProtection.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expectAlignedScreenshot(dataProtection, 'backup-data-protection-768.png');
  await dataProtection.screenshot({ path: info.outputPath('backup-data-protection-rendered-768.png'), animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
