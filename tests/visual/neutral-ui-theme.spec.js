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

async function measureContrast(locator, property = 'color', includeSurface = true, pseudo = null, backdrop = null) {
  return locator.evaluate(async (node, { property, includeSurface, pseudo, backdrop }) => {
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
    const foreground = getComputedStyle(node, pseudo)[property];
    if (backdrop) {
      // The experimental rows overlay translucent glass and a gradient. Sample
      // the actual pixels behind the text, excluding the glyphs themselves.
      const ink = rgba(foreground);
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(backdrop), c => c.charCodeAt(0))]));
      const box = node.getBoundingClientRect();
      const x = Math.ceil(box.left), y = Math.ceil(box.top);
      const w = Math.floor(box.right) - x, h = Math.floor(box.bottom) - y;
      if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > image.width || y + h > image.height) {
        throw new Error('Expected a nonempty, fully visible contrast sample.');
      }
      ctx.canvas.width = w;
      ctx.canvas.height = h;
      ctx.drawImage(image, -x, -y);
      image.close();
      const pixels = ctx.getImageData(0, 0, w, h).data;
      let minimum = Infinity;
      for (let i = 0; i < pixels.length; i += 4) {
        const bg = [pixels[i], pixels[i + 1], pixels[i + 2]];
        minimum = Math.min(minimum, ratio(over(ink, bg), bg));
      }
      return { foreground, minimum };
    }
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
    const backgrounds = candidates.map(base => ancestors.reduce((bg, fg) => over(fg, bg), base));
    return { foreground, minimum: Math.min(...backgrounds.map(bg => ratio(over(rgba(foreground), bg), bg))) };
  }, { property, includeSurface, pseudo, backdrop });
}

async function checkEnabledStatus(page, theme, readings) {
  await page.setViewportSize({ width: 390, height: 844 });
  const source = fs.readFileSync(path.join(__dirname, '../../public/html/09-tab-settings-shell-setup-dashboard.html'), 'utf8');
  const messages = {
    'keeper-ai': 'Shows Keeper AI setup, Reports review and care research where available.',
    'blue-whale': 'Shows Backup & Restore, including protected export and recovery tools.'
  };
  await page.evaluate(({ source, messages }) => {
    const card = new DOMParser().parseFromString(source, 'text/html').getElementById('experimental-features-section');
    card.hidden = false;
    document.body.prepend(card);
    for (const [id, message] of Object.entries(messages)) {
      const input = card.querySelector(`#experimental-${id}-enabled`);
      input.disabled = false;
      input.checked = true;
      const status = card.querySelector(`#experimental-${id}-status`);
      status.dataset.state = 'on';
      status.textContent = message;
    }
  }, { source, messages });
  const backdrop = (await page.screenshot({ scale: 'css', style:
    '#experimental-features-section :is(.experimental-features-status, .switch-state) { visibility: hidden !important; }'
  })).toString('base64');
  for (const [id, message] of Object.entries(messages)) {
    const row = page.locator(`#experimental-features-section .experimental-features-control:has(#experimental-${id}-enabled)`);
    const field = row.getByRole('switch');
    await expect(field).toBeEnabled();
    await expect(field).toBeChecked();
    await expect(field).toHaveAccessibleDescription(message);
    const status = row.getByRole('status');
    await expect(status).toHaveText(message);
    await expect(status).toHaveAttribute('data-state', 'on');
    const caption = row.locator('.switch-state');
    expect(await caption.evaluate(el => getComputedStyle(el, '::after').content)).toBe('"On"');
    for (const [name, text] of Object.entries({ status, caption })) {
      await expect(text).toBeVisible();
      await expect(text).toBeInViewport({ ratio: 1 });
      const key = `${id} ${name}`;
      readings[key] = await measureContrast(text, 'color', true, null, backdrop);
      expect.soft(readings[key].minimum, `${theme} ${key}`).toBeGreaterThanOrEqual(4.5);
    }
  }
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
  test(`${theme} checked marks, switch captions and status pills stay legible`, async ({ page }, info) => {
    await openTheme(page, theme);
    await page.evaluate(() => {
      const card = document.createElement('div');
      card.className = 'glass-card';
      card.id = 'shared-controls';
      card.innerHTML = `<label><input type="checkbox" checked> Acknowledged</label>
        <label class="switch-control"><input type="checkbox" role="switch" class="switch-input" checked aria-label="Option"><span class="switch-state" aria-hidden="true"></span></label>
        <span class="fleet-review-pill fleet-review-pill-danger">Needs attention</span>
        <span class="troubleshooter-pill troubleshooter-pill-danger">Needs attention</span>
        <span class="troubleshooter-pill troubleshooter-pill-ok">Available</span>
        <div class="data-report-progress-container"><div class="data-report-progress-bar"></div><span class="data-report-progress-pct">40%</span></div>`;
      document.body.prepend(card);
    });
    const card = page.locator('#shared-controls');
    const readings = {};
    for (const [selector, property] of [['input:not(.switch-input)', 'borderTopColor'], ['.switch-input', 'backgroundColor'],
      ['.switch-state'], ['.fleet-review-pill-danger'], ['.troubleshooter-pill-danger'], ['.troubleshooter-pill-ok'], ['.data-report-progress-pct']]) {
      const reading = await measureContrast(card.locator(selector), property, true, property ? '::after' : null);
      readings[selector] = reading;
      expect.soft(reading.minimum, `${theme} ${selector}`).toBeGreaterThanOrEqual(property ? 3 : 4.5);
    }
    await checkEnabledStatus(page, theme, readings);
    await info.attach('Shared control contrast', { body: JSON.stringify(readings), contentType: 'application/json' });
    await expectToken(card.locator('.data-report-progress-container'), 'backgroundColor', '--glass-bg');
    await expectToken(card.locator('.data-report-progress-container'), 'borderTopColor', '--glass-border');
    await expect(card.locator('.data-report-progress-bar')).not.toHaveCSS('border-radius', '0px');
  });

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

async function measureSolidContrast(locator) {
  return locator.evaluate(node => {
    const style = getComputedStyle(node);
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.canvas.width = ctx.canvas.height = 1;
    const rgba = color => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data].map((value, index) => index === 3 ? value / 255 : value);
    };
    const lum = color => color.slice(0, 3).map(value => {
      const c = value / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
    const fg = rgba(style.color);
    const bg = rgba(style.backgroundColor);
    const ratio = (Math.max(lum(fg), lum(bg)) + 0.05) / (Math.min(lum(fg), lum(bg)) + 0.05);
    return { color: style.color, backgroundColor: style.backgroundColor, boxShadow: style.boxShadow, ratio };
  });
}

async function waitForButtonTransitions(locator) {
  await locator.evaluate(node => Promise.all(
    node.getAnimations()
      .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
      .map(animation => animation.finished.catch(() => {}))
  ));
}

async function openThemeWithTransitions(page, theme) {
  await page.setViewportSize({ width: 900, height: 1100 });
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
  for (const file of ['assets/brand/gaia-full.svg', 'assets/brand/gaia-compact.svg', 'assets/brand/gaia-micro.svg', 'favicon.svg', 'favicon.ico', 'favicon-16x16.png', 'favicon-32x32.png']) {
    await page.route(`**/${file}`, route => route.fulfill({ body: fs.readFileSync(path.join(__dirname, '../../public', file)), contentType: file.endsWith('.svg') ? 'image/svg+xml' : 'image/png' }));
  }
  await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, '../../public', new URL(route.request().url()).pathname)) }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async ({ theme, previewUrl }) => {
    const { applyThemePreview } = await import(previewUrl);
    applyThemePreview(theme);
  }, { theme, previewUrl: '/app/features/onboarding/index.js' });
}

for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands']) {
  test(`${theme} primary action keeps >= 4.5:1 contrast across enabled, hover, active and keyboard focus (MS-21)`, async ({ page }) => {
    await openThemeWithTransitions(page, theme);
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.id = 'ms21-save-fixture';
      host.className = 'settings-actions';
      host.innerHTML = '<button type="button" id="btn-save-baseline" class="btn primary">Save Settings</button>';
      document.body.prepend(host);
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    try {
      for (const selector of ['#btn-save-baseline', '[data-style-guide-buttons] [data-button-tier="default"] .btn.primary']) {
        const button = page.locator(selector).first();
        await button.scrollIntoViewIfNeeded();
        await page.mouse.move(0, 0);
        await waitForButtonTransitions(button);
        const idle = await measureSolidContrast(button);
        expect(idle.ratio, `${theme} ${selector} enabled contrast`).toBeGreaterThanOrEqual(4.5);

        await button.hover();
        await waitForButtonTransitions(button);
        const hovered = await measureSolidContrast(button);
        expect(hovered.backgroundColor, `${theme} ${selector} hover changes background`).not.toBe(idle.backgroundColor);
        expect(hovered.ratio, `${theme} ${selector} hover contrast after transition`).toBeGreaterThanOrEqual(4.5);
        await expectPrimitiveMix(button, 'backgroundColor', 'color-mix(in srgb, var(--forest-light) 20%, var(--forest-primary))');
        const expectedGlow = await page.evaluate(() => {
          const probe = document.createElement('span');
          probe.style.boxShadow = '0 0 15px color-mix(in srgb, var(--forest-light) 40%, transparent)';
          document.body.append(probe);
          const shadow = getComputedStyle(probe).boxShadow;
          probe.remove();
          return shadow;
        });
        expect(hovered.boxShadow, `${theme} ${selector} hover glow follows active theme`).toBe(expectedGlow);

        await page.mouse.move(0, 0);
        await waitForButtonTransitions(button);
        const { root } = await cdp.send('DOM.getDocument');
        const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
        await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['active'] });
        await waitForButtonTransitions(button);
        const active = await measureSolidContrast(button);
        expect(active.backgroundColor, `${theme} ${selector} pressed fill without hover`).toBe(hovered.backgroundColor);
        expect(active.ratio, `${theme} ${selector} active contrast`).toBeGreaterThanOrEqual(4.5);
        await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });

        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await button.focus();
        await waitForButtonTransitions(button);
        const focused = await measureSolidContrast(button);
        expect(focused.ratio, `${theme} ${selector} keyboard-focus contrast`).toBeGreaterThanOrEqual(4.5);
        await expect(button).toHaveCSS('outline-style', 'solid');
        expect((await measureContrast(button, 'outlineColor', false)).minimum, `${theme} ${selector} focus ring contrast`).toBeGreaterThanOrEqual(3);
      }
      // Alert and chart-series tokens remain distinct and untouched.
      const semantics = await page.evaluate(() => {
        const css = getComputedStyle(document.body);
        return {
          warning: css.getPropertyValue('--accent-warning').trim(),
          danger: css.getPropertyValue('--accent-danger').trim(),
          info: css.getPropertyValue('--accent-info').trim(),
          temp: css.getPropertyValue('--chart-temperature').trim(),
          humidity: css.getPropertyValue('--chart-humidity').trim()
        };
      });
      expect(semantics).toEqual({
        warning: '#ffb300',
        danger: '#ff1744',
        info: '#8ab4f8',
        temp: '#ffb74d',
        humidity: '#4fc3f7'
      });
    } finally {
      await cdp.detach();
      await page.locator('#ms21-save-fixture').evaluate(node => node.remove());
    }
  });
}

test('theme switching eliminates stray tropical chrome across navigation, picker, forms and mixed-theme fleet cards (MS-23)', async ({ page }) => {
  await openTheme(page, 'tropical');
  const navigationCount = await page.evaluate(() => performance.getEntriesByType('navigation').length);
  await page.evaluate(async stateUrl => {
    const { appState } = await import(stateUrl);
    appState.terrariumsRegistry = ['tropical', 'savannah', 'treebark', 'wetlands'].map(theme => ({
      id: `ms23-${theme}`, name: `Synthetic ${theme}`, theme, has_camera: true, has_sensors: true
    }));
    const host = document.createElement('div');
    host.id = 'ms23-chrome-fixture';
    host.innerHTML = `
      <header class="app-header" id="ms23-header">
        <span class="logo-emoji" id="ms23-emoji">🌿</span>
        <input type="date" id="ms23-date" class="custom-date-input" aria-label="Fixture date" value="2026-07-10">
      </header>
      <aside class="control-panel" id="ms23-control-panel">
        <nav class="sidebar-nav">
          <button type="button" class="tab-btn active" id="ms23-active-tab">Settings</button>
          <button type="button" class="tab-btn" id="ms23-idle-tab">Overview</button>
        </nav>
      </aside>
      <div class="add-terrarium-panel" id="ms23-add-panel"><h4>Add Terrarium</h4></div>
      <div class="glass-card" id="ms23-glass-card">Synthetic glass card</div>
      <div class="terrarium-picker-panel glass-card" id="ms23-picker">
        <div class="terrarium-picker-list">
          <button type="button" class="terrarium-picker-option active" id="ms23-picker-option">
            <span class="terrarium-picker-option-icon" id="ms23-picker-icon">🌿</span>
            <span class="terrarium-picker-option-copy"><span class="terrarium-picker-option-name">Synthetic</span></span>
          </button>
        </div>
      </div>
      <div class="overview-grid" id="ms23-fleet">
        <article class="glass-card overview-card theme-tropical" data-fleet-theme="tropical"><button type="button" class="btn primary">Tropical action</button></article>
        <article class="glass-card overview-card theme-savannah" data-fleet-theme="savannah"><button type="button" class="btn primary">Savannah action</button></article>
        <article class="glass-card overview-card theme-treebark" data-fleet-theme="treebark"><button type="button" class="btn primary">Treebark action</button></article>
        <article class="glass-card overview-card theme-wetlands" data-fleet-theme="wetlands"><button type="button" class="btn primary">Wetlands action</button></article>
      </div>`;
    document.body.prepend(host);
  }, '/app/app-state.js');

  const expectedForest = { tropical: '#4caf50', savannah: '#d87d27', treebark: '#a9743f', wetlands: '#3fbf9a' };
  const expectedPickerBg = {
    tropical: 'rgba(16, 25, 20, 0.94)',
    savannah: 'rgba(34, 21, 10, 0.94)',
    treebark: 'rgba(36, 25, 16, 0.94)',
    wetlands: 'rgba(8, 28, 24, 0.94)'
  };
  const expectedCyan = { tropical: '#00f3ff', savannah: '#ff7300', treebark: '#8a9a5b', wetlands: '#19c3d6' };

  try {
    for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands', 'tropical', 'savannah', 'tropical']) {
      await page.evaluate(async ({ theme, stateUrl, managerUrl }) => {
        const { appState } = await import(stateUrl);
        const { applyTerrariumSettings } = await import(managerUrl);
        appState.activeTerrarium = `ms23-${theme}`;
        applyTerrariumSettings();
      }, { theme, stateUrl: '/app/app-state.js', managerUrl: '/app/features/terrarium-manager/index.js' });

      const activeTab = page.locator('#ms23-active-tab');
      await expectPrimitiveMix(activeTab, 'backgroundColor', 'color-mix(in srgb, var(--forest-light) 15%, transparent)');
      await expectPrimitiveMix(activeTab, 'borderTopColor', 'color-mix(in srgb, var(--accent-neon) 34%, transparent)');

      const addPanel = page.locator('#ms23-add-panel');
      await expectPrimitiveMix(addPanel, 'borderTopColor', 'color-mix(in srgb, var(--forest-light) 22%, transparent)');
      await expectPrimitiveMix(addPanel, 'backgroundColor', 'color-mix(in srgb, var(--forest-light) 5%, transparent)');

      const controlPanel = page.locator('#ms23-control-panel');
      await expectPrimitiveMix(controlPanel, 'borderBottomColor', 'color-mix(in srgb, var(--forest-light) 28%, transparent)');
      const panelShadow = await controlPanel.evaluate(node => {
        const probe = document.createElement('div');
        probe.style.boxShadow = '0 12px 28px -28px color-mix(in srgb, var(--accent-neon) 60%, transparent)';
        document.body.append(probe);
        const expected = getComputedStyle(probe).boxShadow;
        probe.remove();
        return { actual: getComputedStyle(node).boxShadow, expected };
      });
      expect(panelShadow.actual, `${theme} control-panel shadow derives from theme neon`).toBe(panelShadow.expected);

      const dateInput = page.locator('#ms23-date');
      await dateInput.focus();
      await expectToken(dateInput, 'borderTopColor', '--control-focus-color');
      const dateGlow = await dateInput.evaluate(node => {
        const probe = document.createElement('div');
        probe.style.boxShadow = '0 0 8px color-mix(in srgb, var(--control-focus-color) 30%, transparent)';
        document.body.append(probe);
        const expected = getComputedStyle(probe).boxShadow;
        probe.remove();
        return { actual: getComputedStyle(node).boxShadow, expected };
      });
      expect(dateGlow.actual, `${theme} date focus glow derives from active theme`).toBe(dateGlow.expected);

      const picker = page.locator('#ms23-picker');
      await expect(picker).toHaveCSS('background-color', expectedPickerBg[theme]);
      await expectPrimitiveMix(picker, 'borderTopColor', 'color-mix(in srgb, var(--section-heading-color) 28%, transparent)');
      await expectPrimitiveMix(page.locator('#ms23-picker-option'), 'borderTopColor', 'color-mix(in srgb, var(--section-heading-color) 38%, transparent)');
      await expectPrimitiveMix(page.locator('#ms23-picker-icon'), 'backgroundColor', 'color-mix(in srgb, var(--section-heading-color) 14%, transparent)');

      // --glass-border and --glass-bg follow the active theme (no stale tropical root alias).
      await expectToken(page.locator('#ms23-glass-card'), 'borderTopColor', '--glass-border');
      const glassTokens = await page.evaluate(() => {
        const css = getComputedStyle(document.body);
        return {
          cardBg: css.getPropertyValue('--card-bg').trim(),
          glassBg: css.getPropertyValue('--glass-bg').trim(),
          cardBorder: css.getPropertyValue('--card-border').trim(),
          glassBorder: css.getPropertyValue('--glass-border').trim(),
          accentCyan: css.getPropertyValue('--accent-cyan').trim(),
          accentDanger: css.getPropertyValue('--accent-danger').trim(),
          accentWarning: css.getPropertyValue('--accent-warning').trim()
        };
      });
      expect(glassTokens.glassBg).toBe(glassTokens.cardBg);
      expect(glassTokens.glassBorder).toBe(glassTokens.cardBorder);
      expect(glassTokens.accentCyan).toBe(expectedCyan[theme]);
      expect(glassTokens.accentDanger).toBe('#ff1744');
      expect(glassTokens.accentWarning).toBe('#ffb300');

      // Every fleet card owns its own theme tokens independently of the active body theme.
      const fleet = await page.locator('#ms23-fleet .overview-card').evaluateAll(cards => cards.map(card => {
        const css = getComputedStyle(card);
        return {
          theme: card.dataset.fleetTheme,
          forest: css.getPropertyValue('--forest-light').trim(),
          focus: css.getPropertyValue('--control-focus-color').trim(),
          glassBorder: css.getPropertyValue('--glass-border').trim(),
          cardBorder: css.getPropertyValue('--card-border').trim(),
          hoverBg: css.getPropertyValue('--btn-primary-hover-bg').trim()
        };
      }));
      for (const card of fleet) {
        expect(card.forest, `body=${theme} card=${card.theme} forest`).toBe(expectedForest[card.theme]);
        expect(card.focus, `body=${theme} card=${card.theme} focus`).toBe(expectedForest[card.theme]);
        expect(card.glassBorder, `body=${theme} card=${card.theme} glass-border`).toBe(card.cardBorder);
      }
      expect(new Set(fleet.map(card => card.hoverBg)).size, 'all four fleet cards compute distinct hover fills').toBe(4);
    }
    expect(await page.evaluate(() => performance.getEntriesByType('navigation').length)).toBe(navigationCount);
  } finally {
    await page.locator('#ms23-chrome-fixture').evaluate(node => node.remove());
  }
});
