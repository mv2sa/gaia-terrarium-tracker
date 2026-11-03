const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { stabilizeStyleGuideCaptureOrigin } = require('../helpers/style-guide-capture-origin');
const { expectVisualComparison } = require('../visual-comparison-helper');

async function openTheme(page, theme) {
  await page.setViewportSize({ width: 900, height: 1100 });
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
  for (const file of ['assets/brand/gaia-full.svg', 'assets/brand/gaia-compact.svg', 'assets/brand/gaia-micro.svg', 'favicon.svg', 'favicon.ico', 'favicon-16x16.png', 'favicon-32x32.png']) {
    await page.route(`**/${file}`, route => route.fulfill({ body: fs.readFileSync(path.join(__dirname, '../../public', file)), contentType: file.endsWith('.svg') ? 'image/svg+xml' : 'image/png' }));
  }
  // Serve the real theme applicators and their imports without widening the document-only auth bypass.
  await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async ({ theme, previewUrl }) => {
    const { applyThemePreview } = await import(previewUrl);
    applyThemePreview(theme);
  }, { theme, previewUrl: '/app/features/onboarding/index.js' });
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
}

async function measureContrast(locator, property = 'color', includeSurface = true) {
  return locator.evaluate((node, { property, includeSurface }) => {
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.canvas.width = ctx.canvas.height = 1;
    const rgba = color => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].map((value, index) => index === 3 ? value / 255 : value);
    };
    const over = (fg, bg) => [...fg.slice(0, 3).map((value, i) => value * fg[3] + bg[i] * (1 - fg[3])), 1];
    const lum = color => color.slice(0, 3).map(value => {
      const c = value / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
    // Check every gradient stop, with and without the strongest ambient overlay. This is
    // conservative for glass/blur, rather than measuring against an assumed opaque black.
    const ambient = document.querySelector('.glass-bg');
    const stops = getComputedStyle(ambient).backgroundImage.match(/rgba?\([^)]+\)/g) || [];
    const bases = [getComputedStyle(document.body).backgroundColor, ...stops].map(rgba);
    const glow = getComputedStyle(ambient, '::after').backgroundImage.match(/rgba?\([^)]+\)/)?.[0];
    const candidates = glow ? [...bases, ...bases.map(base => over(rgba(glow), base))] : bases;
    const ancestors = [];
    for (let el = includeSurface ? node : node.parentElement; el && el !== document.body; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.backgroundImage !== 'none') throw new Error('Add explicit gradient sampling for this surface.');
      ancestors.unshift(rgba(style.backgroundColor));
    }
    const foreground = getComputedStyle(node)[property];
    const backgrounds = candidates.map(base => ancestors.reduce((bg, fg) => over(fg, bg), base));
    return { foreground, minimum: Math.min(...backgrounds.map(bg => ratio(over(rgba(foreground), bg), bg))) };
  }, { property, includeSurface });
}

async function expectToken(locator, property, token) {
  const colors = await locator.evaluate((node, { property, token }) => {
    const probe = document.createElement('span');
    probe.style.color = getComputedStyle(node).getPropertyValue(token).trim();
    document.body.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return { actual: getComputedStyle(node)[property], expected };
  }, { property, token });
  expect(colors.actual).toBe(colors.expected);
}

async function expectIndependentThemeTokens(page) {
  const palette = await page.evaluate(() => {
    const css = getComputedStyle(document.body);
    const probe = document.createElement('span');
    document.body.append(probe);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.canvas.width = ctx.canvas.height = 1;
    const readColor = token => {
      probe.style.color = css.getPropertyValue(token).trim();
      ctx.fillStyle = getComputedStyle(probe).color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const result = { forest: readColor('--forest-light'), primary: readColor('--text-primary'), heading: readColor('--section-heading-color'), focus: readColor('--control-focus-color') };
    probe.remove();
    return result;
  });
  // Independent numeric sRGB blend, not a comparison of two uses of the same alias.
  const expectedHeading = palette.forest.map((channel, index) => Math.round(channel * 0.8 + palette.primary[index] * 0.2));
  palette.heading.forEach((channel, index) => expect(Math.abs(channel - expectedHeading[index]), 'Heading follows the current theme primitives').toBeLessThanOrEqual(1));
  expect(palette.focus, 'Focus resolves to the current theme forest primitive, not an inherited tropical alias').toEqual(palette.forest);
}

async function expectPrimitiveMix(locator, property, expression) {
  const colors = await locator.evaluate((node, { property, expression }) => {
    const primitives = getComputedStyle(document.body);
    const probe = document.createElement('span');
    probe.style.color = expression.replace(/var\((--[\w-]+)\)/g, (_, token) => primitives.getPropertyValue(token).trim());
    document.body.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return { actual: getComputedStyle(node)[property], expected };
  }, { property, expression });
  expect(colors.actual).toBe(colors.expected);
}

async function expectAdditionalInteractionChrome(page) {
  await page.evaluate(() => {
    const fixture = document.createElement('div');
    fixture.id = 'accent-audit-fixture';
    fixture.className = 'style-guide-shell glass-card';
    fixture.innerHTML = '<div class="onboarding-body"><div class="form-group"><label for="accent-onboarding-name">Synthetic onboarding name</label><input id="accent-onboarding-name" type="text"></div></div><table class="schedule-table"><tbody><tr><td><input type="time" aria-label="Synthetic schedule time"></td></tr></tbody></table>';
    document.body.append(fixture);
  });
  try {
    for (const control of [page.locator('#accent-onboarding-name'), page.getByLabel('Synthetic schedule time')]) {
      await control.focus();
      await expectToken(control, 'borderTopColor', '--forest-light');
      await expect(control).toHaveCSS('outline-style', 'solid');
      expect((await measureContrast(control, 'outlineColor', false)).minimum).toBeGreaterThanOrEqual(3);
    }
  } finally { await page.locator('#accent-audit-fixture').evaluate(node => node.remove()); }
  const row = page.locator('#sg-sensor-manage-rows .sensor-series-row').first();
  const trigger = row.locator('.sensor-manage-trigger');
  await expectPrimitiveMix(row, 'borderTopColor', 'color-mix(in srgb, var(--forest-light) 34%, var(--glass-border))');
  await expectPrimitiveMix(row, 'backgroundColor', 'color-mix(in srgb, var(--glass-bg) 82%, color-mix(in srgb, var(--forest-light) 2.5%, transparent))');
  await expectPrimitiveMix(trigger, 'borderTopColor', 'color-mix(in srgb, var(--forest-light) 32%, var(--glass-border))');
  await expectPrimitiveMix(trigger, 'backgroundColor', 'color-mix(in srgb, var(--forest-light) 8%, rgba(255, 255, 255, 0.05))');
  await expectPrimitiveMix(row.locator('.sensor-manage-tray'), 'borderTopColor', 'color-mix(in srgb, var(--forest-light) 22%, var(--glass-border))');
  await expectToken(page.locator('.sensor-logical-kicker').first(), 'color', '--section-heading-color');
  expect((await measureContrast(page.locator('.sensor-logical-kicker').first())).minimum).toBeGreaterThanOrEqual(4.5);
  await trigger.focus();
  expect((await measureContrast(trigger, 'outlineColor', false)).minimum).toBeGreaterThanOrEqual(3);
  await expect(row.locator('.setup-check-badge.warning')).toHaveCSS('color', 'rgb(255, 179, 0)');
}

for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands']) {
  test(`${theme} neutral UI preserves readable headings, source edges and keyboard focus`, async ({ page }, info) => {
    await openTheme(page, theme);
    await expectIndependentThemeTokens(page);
    await expectAdditionalInteractionChrome(page);
    const preview = page.locator('[data-style-guide-neutral-chrome]');
    const select = preview.locator('select');
    await select.focus();
    await expect(select).toBeFocused();
    await expectToken(select, 'borderTopColor', '--control-focus-color');
    const measurements = {};
    measurements.formText = await measureContrast(select);
    measurements.focusBorder = await measureContrast(select, 'borderTopColor');
    measurements.focusRing = await measureContrast(select, 'outlineColor', false);
    await expect(select).toHaveCSS('outline-style', 'solid');
    await expect(select).toHaveCSS('outline-width', '2px');
    const heading = preview.locator('[data-neutral-settings] > h3').first();
    const toggle = preview.locator('.settings-section-toggle');
    const specialized = page.locator('#keeper-ai-settings-section > h3');
    for (const [name, control] of [['heading', heading], ['disclosure', toggle], ['specializedHeading', specialized]]) {
      await expectToken(control, 'color', '--section-heading-color');
      measurements[name] = await measureContrast(control);
      expect(measurements[name].minimum, `${theme} ${name} text contrast`).toBeGreaterThanOrEqual(4.5);
    }
    const nestedStates = await preview.locator('[data-neutral-settings]').evaluate(section => {
      const host = document.createElement('div');
      host.innerHTML = '<div class="empty-state"><h3>No records</h3></div><div class="error-state"><h3>Records unavailable</h3></div>';
      section.append(host);
      const colors = [...host.querySelectorAll('h3')].map(node => getComputedStyle(node).color);
      host.remove();
      return { colors, primary: getComputedStyle(section).color };
    });
    expect(nestedStates.colors).toEqual([nestedStates.primary, nestedStates.primary]);
    const edge = preview.locator('[data-neutral-timeline]');
    await expectToken(edge, 'borderInlineStartColor', '--forest-light');
    measurements.sourceEdge = await measureContrast(edge, 'borderInlineStartColor');
    measurements.sourceEdgeOutside = await measureContrast(edge, 'borderInlineStartColor', false);
    for (const name of ['focusBorder', 'focusRing', 'sourceEdge', 'sourceEdgeOutside']) expect(measurements[name].minimum, `${theme} ${name} nontext contrast`).toBeGreaterThanOrEqual(3);
    expect(measurements.formText.minimum).toBeGreaterThanOrEqual(4.5);
    await expect(page.locator('[data-style-guide-setup] .setup-check-badge.warning')).toHaveCSS('color', 'rgb(255, 179, 0)');
    await expect(page.locator('[data-style-guide-setup] .setup-check-badge.error')).toHaveCSS('color', 'rgb(255, 23, 68)');
    await expect(page.locator('[data-style-guide-setup] .setup-check-badge.info')).toHaveCSS('color', 'rgb(138, 180, 248)');
    await expectToken(page.locator('.timeline-entry-note').first(), 'borderInlineStartColor', '--accent-info');
    const invalid = page.locator('#sg-invalid-input');
    await invalid.focus();
    await expectToken(invalid, 'borderTopColor', '--accent-danger');
    await expectToken(invalid, 'outlineColor', '--accent-danger');
    const series = await page.evaluate(() => {
      const css = getComputedStyle(document.body);
      return ['--accent-cyan', '--chart-fog', '--chart-resident-activity'].map(token => css.getPropertyValue(token).trim());
    });
    expect(series).toEqual(Array(3).fill({ tropical: '#00f3ff', savannah: '#ff7300', treebark: '#8a9a5b', wetlands: '#19c3d6' }[theme]));
    await expect(preview.locator('[data-neutral-empty-meta] .sensor-trends-meta')).toBeHidden();
    await expect(preview.locator('[data-neutral-populated-meta] .sensor-trends-meta')).toBeVisible();
    await toggle.focus();
    await expect(toggle).toHaveCSS('outline-style', 'solid');
    await expect(toggle).toHaveCSS('outline-width', '2px');
    measurements.disclosureFocus = await measureContrast(toggle, 'outlineColor', false);
    expect(measurements.disclosureFocus.minimum).toBeGreaterThanOrEqual(3);
    await select.focus();
    // HEAD's approved preview starts at 17/64 px. Unrelated guide copy changes can shift
    // this phase and rerasterize Settings text despite identical content and geometry.
    // The shared helper changes only the preceding sibling's spacing and verifies that
    // the entire subject's markup, computed styles, dimensions and relative layout stay intact.
    const captureOrigin = await stabilizeStyleGuideCaptureOrigin(preview, 17 / 64);
    const capturePath = info.outputPath(`approved-${theme}.png`);
    try {
      await preview.scrollIntoViewIfNeeded();
      await expect(select).toBeFocused();
      await expectVisualComparison(preview, 'visual:neutral-ui-theme:preview', `neutral-ui-${theme}.png`, { animations: 'disabled' });
      await preview.screenshot({ path: capturePath, animations: 'disabled' });
    } finally { await captureOrigin.restore(); }
    await info.attach('approved palette preview', { path: capturePath, contentType: 'image/png' });
    await info.attach('capture origin evidence', { body: JSON.stringify(captureOrigin.evidence, null, 2), contentType: 'application/json' });
    await info.attach('theme contrast measurements', { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' });
    if (process.env.UI_REVIEW_OUTPUT_DIR) {
      fs.mkdirSync(process.env.UI_REVIEW_OUTPUT_DIR, { recursive: true });
      fs.copyFileSync(capturePath, path.join(process.env.UI_REVIEW_OUTPUT_DIR, `issue-971-${theme}-approved.png`));
      fs.writeFileSync(path.join(process.env.UI_REVIEW_OUTPUT_DIR, `issue-971-${theme}-contrast.json`), JSON.stringify(measurements, null, 2));
    }
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#sg-neutral-settings-content')).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(page.locator('#sg-neutral-settings-content')).toBeVisible();
    await page.setViewportSize({ width: 320, height: 844 });
    expect(await preview.evaluate(node => node.scrollWidth <= node.clientWidth), 'The themed examples fit a narrow phone').toBe(true);
  });
}

test('production enclosure theme application updates existing controls on repeated switches', async ({ page }) => {
  await openTheme(page, 'tropical');
  const navigationCount = await page.evaluate(() => performance.getEntriesByType('navigation').length);
  const select = page.locator('#sg-neutral-timeframe');
  await page.evaluate(async stateUrl => {
    const { appState } = await import(stateUrl);
    appState.terrariumsRegistry = ['tropical', 'savannah', 'treebark', 'wetlands'].map(theme => ({ id: `accent-${theme}`, name: `Synthetic ${theme}`, theme, has_camera: true, has_sensors: true }));
  }, '/app/app-state.js');
  for (const theme of ['savannah', 'treebark', 'wetlands', 'tropical', 'wetlands', 'treebark', 'savannah', 'tropical']) {
    await page.evaluate(async ({ theme, stateUrl, managerUrl }) => {
      const { appState } = await import(stateUrl);
      const { applyTerrariumSettings } = await import(managerUrl);
      appState.activeTerrarium = `accent-${theme}`;
      applyTerrariumSettings();
    }, { theme, stateUrl: '/app/app-state.js', managerUrl: '/app/features/terrarium-manager/index.js' });
    expect(await page.locator('body').evaluate(node => [...node.classList].filter(name => name.startsWith('theme-')))).toEqual([`theme-${theme}`]);
    await expectIndependentThemeTokens(page);
    await select.focus();
    await expectToken(select, 'borderTopColor', '--forest-light');
    await expectToken(page.locator('[data-neutral-settings] > h3').first(), 'color', '--section-heading-color');
    expect((await measureContrast(select, 'outlineColor', false)).minimum).toBeGreaterThanOrEqual(3);
  }
  expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(navigationCount);
});
