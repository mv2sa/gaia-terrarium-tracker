const { expect, test } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { preserveCaptureOrigin, captureOriginEvidence } = require('./style-guide-capture');
const { expectVisualComparison } = require('../visual-comparison-helper');

const VIEWPORTS = [
  ['desktop', { width: 1280, height: 900 }, 15 / 64],
  ['tablet', { width: 700, height: 900 }, 21 / 64],
  ['mobile', { width: 390, height: 844 }, 60 / 64],
  ['narrow', { width: 320, height: 900 }, 8 / 64]
];

test.describe('touch help', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  test('the trailing edge of a named hint toggles help without activating another action', async ({ page }) => {
    await page.route('https://**', route => route.abort());
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const hint = page.getByRole('button', { name: 'About Remove assignment', exact: true }).first();
    await hint.evaluate(el => el.scrollIntoView({ block: 'center' }));
    const { x, y, height } = await hint.boundingBox();
    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await page.touchscreen.tap(x + 42, y + height / 2);
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveCSS('animation-name', 'none');
    await expect(hint).toHaveAccessibleDescription(/Recorded history stays available/);
    await page.touchscreen.tap(x + 42, y + height / 2);
    await expect(tooltip).toHaveCount(0);
  });
});

for (const [name, viewport, phase] of VIEWPORTS) {
  test(`tooltip help style-guide section and open tooltip on ${name}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
    for (const file of [
      'assets/brand/gaia-full.svg',
      'assets/brand/gaia-compact.svg',
      'assets/brand/gaia-micro.svg',
      'favicon.svg',
      'favicon.ico',
      'favicon-16x16.png',
      'favicon-32x32.png'
    ]) {
      await page.route(`**/${file}`, route => route.fulfill({
        body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', file)),
        contentType: file.endsWith('.svg') ? 'image/svg+xml' : 'image/png'
      }));
    }
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.addStyleTag({
      content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }'
    });

    const section = page.locator('[aria-labelledby="sg-tooltip-title"]');
    // Preserve the baseline's capture phase (390px: 867ab98e). Shift natural flow
    // at Notes so every visible peer keeps its spacing in the open-tooltip viewport.
    const notes = page.locator('[aria-labelledby="sg-notes-title"]');
    const dayNotes = page.locator('[aria-labelledby="sg-day-notes-title"]');
    const capture = await preserveCaptureOrigin(section, phase, { flowStart: notes, peers: [notes, section, dayNotes] });
    await section.scrollIntoViewIfNeeded();
    await expect(section).toBeVisible();

    await expectVisualComparison(section, 'visual:tooltip-help:section', `tooltip-help-section-${name}.png`, {
      animations: 'disabled',
      maxDiffPixelRatio: 0.005
    });
    await captureOriginEvidence(section, `tooltip-help-section-${name}`, info, capture.geometry);

    const trigger = section.getByRole('button', { name: 'Default tooltip' });
    await trigger.hover();
    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();
    // Capture the scrolled viewport so the baseline proves the body-hosted tooltip's placement
    // relative to its trigger and that it is neither clipped nor hidden behind content.
    await expectVisualComparison(page, 'visual:tooltip-help:open', `tooltip-help-open-${name}.png`, {
      fullPage: false,
      animations: 'disabled',
      maxDiffPixelRatio: 0.005
    });
    await page.screenshot({ path: info.outputPath(`tooltip-help-open-${name}-actual.png`), fullPage: false, animations: 'disabled' });

    await page.mouse.move(0, 0);
    const hint = section.getByRole('button', { name: 'About Remove assignment' });
    await section.getByRole('button', { name: 'Keyboard-focus state' }).focus();
    await page.keyboard.press('Tab');
    await expect(hint).toBeFocused();
    await expect(hint).toHaveCSS('outline-style', 'solid');
    await expect(tooltip).toHaveText('Removes this series from the enclosure. Recorded history stays available.');
    await expect(hint).toHaveAccessibleDescription(await tooltip.textContent());
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);
    await expect(hint).toBeFocused();
    await hint.evaluate(el => el.scrollIntoView({ block: 'center' }));
    expect(await hint.evaluate(el => {
      const { left, top, height } = el.getBoundingClientRect();
      const center = top + height / 2;
      return [[1, 0], [43, 0], [22, -21], [22, 21]].every(([x, y]) =>
        document.elementFromPoint(left + x, center + y)?.closest('button') === el);
    })).toBe(true);
  });
}
