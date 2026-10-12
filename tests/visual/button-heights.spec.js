const { expect, test } = require('@playwright/test');

// PB-02a foundation guard: the style-guide Buttons section renders exactly two size tiers.
// Every default-tier button shares one height (44px on every viewport), and the small tier is
// never taller than default — 36px on a fine pointer, 44px on a touch-class viewport. The
// canonical small classes (.btn.small, .btn.danger.small, .btn.tertiary.small) must also
// resolve to the small tier.
const FINE_VIEWPORT = { width: 1280, height: 900 };
const TOUCH_VIEWPORT = { width: 390, height: 844 };

const CANONICAL_SELECTORS = {
  '.btn.small': '#button-canonical-fixture .btn.secondary.small',
  '.btn.danger.small': '#button-canonical-fixture .btn.danger.small',
  '.btn.tertiary.small': '#button-canonical-fixture .btn.tertiary.small'
};

async function openButtonsSection(page, viewport) {
  await page.setViewportSize(viewport);
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async () => {
    if (document.fonts?.load) {
      await Promise.allSettled([
        ...[300, 400, 500, 600, 700].map(weight => document.fonts.load(`${weight} 16px Inter`)),
        ...[400, 500, 600, 700, 800].map(weight => document.fonts.load(`${weight} 16px Outfit`))
      ]);
    }
    if (document.fonts?.ready) await document.fonts.ready;
  });
  const section = page.locator('[data-style-guide-buttons]');
  await expect(section).toBeVisible();
  return section;
}

// Inject one fixture that carries every canonical small variant so the classes are always exercised against
// real rendered DOM, independent of the rendered Buttons section's markup.
async function injectCanonicalFixture(page) {
  await page.evaluate(() => {
    const fixture = document.createElement('section');
    fixture.id = 'button-canonical-fixture';
    fixture.style.display = 'flex';
    fixture.style.flexWrap = 'wrap';
    fixture.style.gap = '12px';
    fixture.innerHTML = `
      <button type="button" class="btn secondary small">Canonical small</button>
      <button type="button" class="btn danger small">Canonical danger small</button>
      <button type="button" class="btn tertiary small">Canonical tertiary small</button>`;
    document.body.appendChild(fixture);
  });
}

function roundedHeights(locator) {
  return locator.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().height)));
}

function canonicalHeights(page) {
  return page.evaluate(selectors => {
    const result = {};
    for (const [name, selector] of Object.entries(selectors)) {
      const element = document.querySelector(selector);
      result[name] = element ? Math.round(element.getBoundingClientRect().height) : null;
    }
    return result;
  }, CANONICAL_SELECTORS);
}

function expectCanonicalResolveToSmallTier(heights, smallHeight, defaultHeight) {
  for (const [name, height] of Object.entries(heights)) {
    expect(height, `${name} should be present`).not.toBeNull();
    expect(height, `${name} resolves to the small tier`).toBe(smallHeight);
    expect(height, `${name} never taller than default`).toBeLessThanOrEqual(defaultHeight);
  }
}

test.describe('button size tiers', () => {
  test('default tier shares one height and the small tier is shorter on a fine pointer', async ({ page }) => {
    const section = await openButtonsSection(page, FINE_VIEWPORT);
    const defaults = await roundedHeights(section.locator('[data-button-tier="default"] .btn'));
    const smalls = await roundedHeights(section.locator('[data-button-tier="small"] .btn'));

    expect(defaults.length).toBeGreaterThanOrEqual(4);
    expect(smalls.length).toBeGreaterThanOrEqual(4);
    expect(new Set(defaults).size).toBe(1);
    expect(defaults[0]).toBe(44);
    expect(new Set(smalls).size).toBe(1);
    expect(smalls[0]).toBe(36);
    expect(smalls[0]).toBeLessThanOrEqual(defaults[0]);

    await injectCanonicalFixture(page);
    expectCanonicalResolveToSmallTier(await canonicalHeights(page), smalls[0], defaults[0]);
  });

  test('small tier never exceeds default on a touch-class viewport', async ({ page }) => {
    const section = await openButtonsSection(page, TOUCH_VIEWPORT);
    const defaults = await roundedHeights(section.locator('[data-button-tier="default"] .btn'));
    const smalls = await roundedHeights(section.locator('[data-button-tier="small"] .btn'));

    expect(new Set(defaults).size).toBe(1);
    expect(defaults[0]).toBe(44);
    expect(new Set(smalls).size).toBe(1);
    expect(smalls[0]).toBeLessThanOrEqual(defaults[0]);
    expect(smalls[0]).toBe(44);

    await injectCanonicalFixture(page);
    expectCanonicalResolveToSmallTier(await canonicalHeights(page), smalls[0], defaults[0]);
  });
});
