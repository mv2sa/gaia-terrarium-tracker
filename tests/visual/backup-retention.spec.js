const { test, expect } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');
const { withLargeRetentionOrigin } = require('../helpers/retention-capture-origin');
const { withOwner, fillCard } = require('../smoke/helpers/retention');

for (const [width, height] of [[1280, 900], [768, 900], [390, 844], [320, 760]]) {
  test(`retention review and evidence at ${width}`, async ({ browser }) => {
    test.setTimeout(90000);
    await withOwner(browser, async (page, state) => {
      await page.setViewportSize({ width, height });
      await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' });
      const root = page.locator('#backup-retention');
      const card = page.locator('#retention-backup');
      // Health coverage can change height as its independent requests settle.
      // Keep it out of the capture origin without changing the retention grid.
      await page.addStyleTag({ content: '#backup-health { display: none !important; }' });
      const capture = async (locator, name) => {
        await page.evaluate(() => document.activeElement?.blur());
        await page.mouse.move(0, 0);
        const modal = name.includes('confirm');
        // The settings pane scrolls independently underneath sticky navigation.
        // Isolate it at its real width for a full-height component comparison.
        if (!modal) {
          const bounds = await locator.boundingBox();
          await page.setViewportSize({ width, height: Math.ceil(bounds.height) + 500 });
          await locator.evaluate(el => el.scrollIntoView({ block: 'center' }));
        }
        expect(await locator.evaluate(el => [el, ...el.querySelectorAll('button, code, .system-dialog-message')]
          .every(node => node.scrollWidth <= node.clientWidth + 1 || node.tagName === 'CODE'))).toBe(true);
        const compare = () => expectVisualComparison(locator, 'visual:application:backup-retention', `retention-${name}-${width}.png`, { animations: 'disabled' });
        if (width === 390 && (name === 'large' || name === 'partial')) await withLargeRetentionOrigin(locator, name, compare);
        else await compare();
        if (!modal) await page.setViewportSize({ width, height });
      };
      await capture(root, 'initial');
      await fillCard(page, true);
      await page.locator('#retention-sensor .retention-result summary').first().click();
      await page.locator('#retention-sensor .retention-result summary').last().click();
      state.blocked = true;
      await fillCard(page);
      await capture(card, 'blocked');
      state.blocked = false;
      await fillCard(page);
      await card.locator('.retention-result summary').first().click();
      await capture(root, 'review');
      await card.locator('.danger').click();
      const dialog = page.locator('.system-dialog-card');
      await capture(dialog, 'confirm');
      await page.keyboard.press('Escape');
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
      await capture(root, 'large');
      await card.locator('.danger').click();
      await capture(dialog, 'large-confirm');
      state.partial = true;
      await page.locator('#system-dialog-acknowledge-input').check();
      await page.locator('#system-dialog-confirm').click();
      await expect(card.locator('.retention-audit')).toContainText('Partial changes');
      await capture(card, 'partial');
    });
  });
}
