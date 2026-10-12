const { expect, test } = require('./smoke-server-fixture');

test.describe('tooltip and contextual help smoke tests', () => {
  test('hover shows tooltip with correct text and mouse-out hides it', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const trigger = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Default tooltip' });
    await trigger.scrollIntoViewIfNeeded();

    const expectedText = await trigger.getAttribute('data-tooltip');
    expect(expectedText).toBeTruthy();

    await trigger.hover();
    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator('.tooltip__text')).toHaveText(expectedText);

    // Mouse-out to background
    await page.mouse.move(0, 0);
    await expect(tooltip).toBeHidden();
  });

  test('keyboard Tab focus shows tooltip and blur hides it', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const trigger = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Default tooltip' });
    await trigger.scrollIntoViewIfNeeded();

    const tooltip = page.locator('.tooltip');
    await trigger.focus();
    await expect(page.locator('.tooltip[data-visible="true"]')).toBeVisible();
    await expect(trigger).toHaveAttribute('aria-describedby', await tooltip.getAttribute('id'));

    await trigger.blur();
    await expect(page.locator('.tooltip[data-visible="true"]')).toBeHidden();
    await expect(trigger).not.toHaveAttribute('aria-describedby');
  });

  test('Escape dismisses open tooltip', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const trigger = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Default tooltip' });
    await trigger.scrollIntoViewIfNeeded();

    await trigger.hover();
    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
  });

  test('clicking outside dismisses open tooltip', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const trigger = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Default tooltip' });
    await trigger.scrollIntoViewIfNeeded();

    await trigger.hover();
    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();

    // Click outside trigger and tooltip
    await page.locator('#sg-tooltip-title').click();
    await expect(tooltip).toBeHidden();
  });

  test('no horizontal overflow at 320x900 with a long-copy tooltip', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto('/style-guide', { waitUntil: 'networkidle' });

    const longTrigger = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Long-copy boundary' });
    await longTrigger.scrollIntoViewIfNeeded();
    await longTrigger.hover();

    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();

    const overflowCheck = await page.evaluate(() => {
      const docEl = document.documentElement;
      const tooltipEl = document.querySelector('.tooltip[data-visible="true"]');
      const tooltipBox = tooltipEl ? tooltipEl.getBoundingClientRect() : null;
      return {
        hasPageHorizontalOverflow: docEl.scrollWidth > docEl.clientWidth,
        tooltipLeft: tooltipBox ? tooltipBox.left : null,
        tooltipRight: tooltipBox ? tooltipBox.right : null,
        viewportWidth: window.innerWidth
      };
    });

    expect(overflowCheck.hasPageHorizontalOverflow).toBe(false);
    expect(overflowCheck.tooltipLeft).toBeGreaterThanOrEqual(0);
    expect(overflowCheck.tooltipRight).toBeLessThanOrEqual(320);
  });

  test('no duplicate tooltips exist and no trigger has a title attribute', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });

    // Show a tooltip
    const trigger1 = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Default tooltip' });
    await trigger1.scrollIntoViewIfNeeded();
    await trigger1.hover();
    await expect(page.locator('.tooltip[data-visible="true"]')).toBeVisible();

    // Hover a second trigger
    const trigger2 = page.locator('[aria-labelledby="sg-tooltip-title"] button', { hasText: 'Pinned to bottom' });
    await trigger2.hover();
    await expect(page.locator('.tooltip[data-visible="true"]')).toBeVisible();

    // Exactly one .tooltip element must exist in the entire DOM
    const tooltipCount = await page.locator('.tooltip').count();
    expect(tooltipCount).toBe(1);

    // No [data-tooltip] element in the style guide has a title attribute
    const titleTriggers = await page.locator('[data-tooltip][title]').count();
    expect(titleTriggers).toBe(0);
  });
});

test.describe('touch tap toggle on help trigger', () => {
  test.use({ hasTouch: true });

  test('the help-trigger toggles on tap without any other action', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    const helpTrigger = page.locator('[aria-labelledby="sg-tooltip-title"] .help-trigger');
    await helpTrigger.scrollIntoViewIfNeeded();

    // Verify help trigger properties: type="button", dedicated aria-label, and a small inline
    // visual that still exposes the documented 44x44 effective hit area via its ::after overlay.
    await expect(helpTrigger).toHaveAttribute('type', 'button');
    await expect(helpTrigger).toHaveAttribute('aria-label', /About Remove assignment/);
    const glyph = await helpTrigger.boundingBox();
    expect(glyph.width).toBeLessThan(44);
    expect(glyph.height).toBeLessThan(44);
    const hitArea = await helpTrigger.evaluate(el => {
      const style = getComputedStyle(el, '::after');
      return { width: parseFloat(style.width), height: parseFloat(style.height) };
    });
    expect(hitArea.width).toBeGreaterThanOrEqual(44);
    expect(hitArea.height).toBeGreaterThanOrEqual(44);
    expect(await helpTrigger.evaluate(el => {
      const rect = el.getBoundingClientRect();
      // Probe the far edge of the 44px hit area (not the glyph) so a clipped overlay fails.
      const point = document.elementFromPoint(rect.left + 43, rect.top + rect.height / 2);
      return point === el || el.contains(point);
    })).toBe(true);
    const boundaryX = glyph.x + 43;
    const boundaryY = glyph.y + glyph.height / 2;

    const tooltip = page.locator('.tooltip');
    await expect(tooltip).toBeHidden();

    // Record URL and state before tap to prove no navigation occurs
    const initialUrl = page.url();

    // First tap near the far edge of the hit area (not the glyph) opens the tooltip
    await page.touchscreen.tap(boundaryX, boundaryY);
    await expect(page.locator('.tooltip[data-visible="true"]')).toBeVisible();
    await expect(tooltip.locator('.tooltip__text')).toHaveText('Removes this series from the enclosure. Recorded history stays available.');
    expect(page.url()).toBe(initialUrl);

    // Second boundary tap toggles closed
    await page.touchscreen.tap(boundaryX, boundaryY);
    await expect(page.locator('.tooltip[data-visible="true"]')).toBeHidden();
    expect(page.url()).toBe(initialUrl);
  });
});

test.describe('tooltip inside the style-guide modal', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('help trigger inside the modal hosts the tooltip on document.body, unclipped and in-viewport', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Open reusable modal' }).click();
    const dialog = page.locator('#style-guide-modal [role="dialog"]');
    await expect(dialog).toBeVisible();

    const helpTrigger = page.locator('#style-guide-modal .help-trigger[aria-label="About this dialog"]');
    await expect(helpTrigger).toBeVisible();
    await helpTrigger.tap();

    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip.locator('.tooltip__text')).toHaveText('Explains how this dialog behaves. Closing it saves nothing by itself.');

    // Body hosting: the modal card's filter/transform containing block and overflow clip cannot apply.
    expect(await tooltip.evaluate(el => el.parentElement === document.body)).toBe(true);

    const box = await tooltip.boundingBox();
    const viewport = page.viewportSize();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
    // The tooltip must be fully painted, not clipped to the modal card's bounds.
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
  });

  test('Escape hides the open tooltip without reaching the enclosing dialog handler', async ({ page }) => {
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    // Represent the enclosing dialog's own Escape handler, registered after tooltip init.
    await page.evaluate(() => {
      window.__dialogEscapeCount = 0;
      document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        window.__dialogEscapeCount += 1;
        document.getElementById('style-guide-modal').hidden = true;
      }, true);
    });

    await page.getByRole('button', { name: 'Open reusable modal' }).click();
    await expect(page.locator('#style-guide-modal [role="dialog"]')).toBeVisible();

    const helpTrigger = page.locator('#style-guide-modal .help-trigger[aria-label="About this dialog"]');
    await helpTrigger.tap();
    const tooltip = page.locator('.tooltip[data-visible="true"]');
    await expect(tooltip).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(tooltip).toBeHidden();
    // The dialog handler must not run: the tooltip consumed the Escape.
    await expect(page.locator('#style-guide-modal [role="dialog"]')).toBeVisible();
    expect(await page.evaluate(() => window.__dialogEscapeCount)).toBe(0);
  });
});
