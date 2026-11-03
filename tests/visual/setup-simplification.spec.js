const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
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
    await expectVisualComparison(locator, 'visual:setup-simplification:card', name);
  } finally {
    await locator.evaluate((node, original) => {
      node.style.position = original.position;
      node.style.top = original.top;
    }, original);
  }
}

for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands']) {
  for (const width of [320, 1280]) {
    test(`EX05 ${theme} ${width}px native setup and inventory controls`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
      await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
      // Match the existing style-guide harness: its auth bypass is document-only, not brand assets.
      for (const file of ['assets/brand/gaia-full.svg', 'assets/brand/gaia-compact.svg', 'assets/brand/gaia-micro.svg', 'favicon.svg', 'favicon.ico', 'favicon-16x16.png', 'favicon-32x32.png']) {
        await page.route(`**/${file}`, route => route.fulfill({ body: fs.readFileSync(path.join(__dirname, '../../public', file)), contentType: file.endsWith('.svg') ? 'image/svg+xml' : 'image/png' }));
      }
      await page.goto('/style-guide', { waitUntil: 'networkidle' });
      await page.evaluate(theme => { document.body.classList.remove('theme-tropical', 'theme-savannah', 'theme-treebark', 'theme-wetlands'); document.body.classList.add(`theme-${theme}`); }, theme);
      await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
      const setup = page.locator('[data-style-guide-setup]');
      const bioactive = page.locator('[data-style-guide-bioactive]');
      const privacy = page.locator('[data-style-guide-privacy]');
      await expectAlignedScreenshot(setup, `setup-${theme}-${width}.png`);
      await expectAlignedScreenshot(bioactive, `bioactive-off-${theme}-${width}.png`);
      const toggle = bioactive.getByRole('switch', { name: 'Bioactive', exact: true });
      await toggle.focus();
      await page.keyboard.press('Space');
      await expect(bioactive.getByLabel('Leaf Litter Layer')).toBeVisible();
      await expect(bioactive.locator('[data-bioactive-inventory]')).toHaveCount(3);
      await expect(bioactive.locator('fieldset, legend')).toHaveCount(0);
      await expect(bioactive.locator('input[type="text"], textarea')).toHaveCount(9);
      const targets = await bioactive.locator('.form-check, .settings-section-toggle, input[type="text"], textarea, .btn').evaluateAll(nodes => nodes.map(node => ({
        label: node.textContent.trim() || node.labels?.[0]?.textContent,
        height: node.getBoundingClientRect().height,
        width: node.getBoundingClientRect().width
      })));
      expect(targets.every(target => target.height >= 44 && target.width >= 44), JSON.stringify(targets)).toBe(true);
      await test.info().attach('bioactive-target-measurements', { body: JSON.stringify(targets, null, 2), contentType: 'application/json' });
      fs.writeFileSync(test.info().outputPath(`bioactive-targets-${theme}-${width}.json`), JSON.stringify(targets, null, 2));
      await expectAlignedScreenshot(bioactive, `bioactive-on-${theme}-${width}.png`);
      const crew = bioactive.getByRole('button', { name: 'Clean Up Crew', exact: true });
      await crew.focus();
      await page.keyboard.press('Enter');
      await expect(bioactive.getByLabel('Springtails (one per line)', { exact: true })).toBeHidden();
      await page.keyboard.press('Enter');
      await expect(bioactive.getByLabel('Springtails (one per line)', { exact: true })).toBeVisible();
      await expectAlignedScreenshot(privacy, `privacy-${theme}-${width}.png`);
      const summary = setup.getByText('Passed checks (1)', { exact: true });
      await summary.focus();
      await page.keyboard.press('Enter');
      await expect(setup.getByText('Public storage writable')).toBeVisible();
      expect(await summary.evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      expect(await bioactive.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await setup.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    });
  }
}
