const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');

const publicRoot = path.join(__dirname, '../../public');
const settingsModulePath = require.resolve('../../public/app/features/settings/state.js');
const settingsModuleUrl = `/${path.relative(publicRoot, settingsModulePath).split(path.sep).join('/')}`;
const keeperSource = fs.readFileSync(path.join(publicRoot, 'html/10-tab-settings-system-engine-oracle.html'), 'utf8');
const supportSource = fs.readFileSync(path.join(publicRoot, 'html/14-tab-settings-data-protection-support-manage.html'), 'utf8');

async function openAccordions(page, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
  // Use the served stylesheet and real Settings initializer without widening the style-guide auth bypass.
  await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(publicRoot, new URL(route.request().url()).pathname)) }));
  await page.route('**/components.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(publicRoot, 'components.js')) }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async ({ keeperSource, supportSource, settingsModuleUrl }) => {
    const source = new DOMParser().parseFromString(supportSource, 'text/html');
    const container = document.createElement('main');
    container.className = 'settings-container';
    container.id = 'keeper-accordion-comparison';
    container.append(source.getElementById('support-diagnostics-section'), source.getElementById('account-management-section'));
    container.insertAdjacentHTML('beforeend', keeperSource);
    document.body.replaceChildren(container);
    const { setupSettingsCollapsibles } = await import(settingsModuleUrl);
    setupSettingsCollapsibles();
    document.getElementById('keeper-settings-controls').hidden = false;
    await document.fonts.load('16px Phosphor');
    await document.fonts.ready;
  }, { keeperSource, supportSource, settingsModuleUrl });
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
}

async function geometry(locator) {
  return locator.evaluate(section => {
    const box = element => {
      const rect = element.getBoundingClientRect(), root = section.getBoundingClientRect();
      return { x: rect.x - root.x, y: rect.y - root.y, width: rect.width, height: rect.height };
    };
    const toggle = section.querySelector('.settings-section-toggle');
    return { card: box(section), toggle: box(toggle), title: box(toggle.querySelector('.settings-section-title')), caret: box(toggle.lastElementChild) };
  });
}

for (const width of [320, 390, 1280]) {
  test(`Keeper collapsed Settings card matches peers and retains its 44px hit area at ${width}px`, async ({ page }) => {
    await openAccordions(page, width);
    const keeper = page.locator('#keeper-ai-settings-section');
    const toggle = keeper.getByRole('button', { name: 'Keeper AI', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(keeper.locator('.settings-section-content')).toBeHidden();
    const actual = await geometry(keeper);
    for (const id of ['support-diagnostics-section', 'account-management-section']) {
      const peer = await geometry(page.locator(`#${id}`));
      expect(actual.card.height).toBe(peer.card.height);
      expect(actual.title.x).toBe(peer.title.x);
      expect(actual.title.y).toBe(peer.title.y);
      expect(actual.caret).toEqual(peer.caret);
    }
    expect(actual.card.height).toBe(68);
    // Test the actual clickable region, not merely a CSS minimum or a larger noninteractive card.
    const center = await toggle.boundingBox();
    expect(center.width).toBeGreaterThanOrEqual(44);
    expect(await toggle.evaluate(element => getComputedStyle(element, '::after').height)).toBe('44px');
    for (const offset of [-21.5, 21.5]) {
      await page.mouse.click(center.x + center.width / 2, center.y + center.height / 2 + offset);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    }
    await page.keyboard.press('Tab');
    await toggle.focus();
    await expect(toggle).toBeFocused();
    const outline = await toggle.evaluate(element => getComputedStyle(element).outlineStyle);
    expect(outline).not.toBe('none');
    await expectVisualComparison(page.locator('#keeper-accordion-comparison'), 'visual:keeper-settings-accordion:collapsed', `keeper-settings-collapsed-${width}.png`, { animations: 'disabled' });
  });

  test(`Keeper expanded Settings content is unchanged at ${width}px`, async ({ page }) => {
    await openAccordions(page, width);
    const keeper = page.locator('#keeper-ai-settings-section');
    const toggle = keeper.getByRole('button', { name: 'Keeper AI', exact: true });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(keeper.locator('.settings-section-content')).toBeVisible();
    await expect(keeper.locator('#keeper-settings-controls')).toBeVisible();
    const original = await geometry(keeper);
    expect(original.toggle.height).toBe(44);
    expect(original.toggle.x).toBe(25);
    expect(original.toggle.y).toBe(25);
    await expectVisualComparison(keeper, 'visual:keeper-settings-accordion:expanded', `keeper-settings-expanded-${width}.png`, { animations: 'disabled' });
    await toggle.click();
    await toggle.click();
    expect(await geometry(keeper)).toEqual(original);
    expect(await keeper.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  });
}
