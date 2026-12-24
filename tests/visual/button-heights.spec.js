const fs = require('node:fs');
const path = require('node:path');
const { expect, test } = require('@playwright/test');

const publicRoot = path.join(__dirname, '../../public');
const settingsHtml = fs.readFileSync(path.join(publicRoot, 'html/12-tab-settings-residents-hardware-camera-soil.html'), 'utf8');
const keeperHtml = fs.readFileSync(path.join(publicRoot, 'html/10-tab-settings-system-engine-oracle.html'), 'utf8');
const headerHtml = fs.readFileSync(path.join(publicRoot, 'html/03-ambient-header.html'), 'utf8');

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

async function mountSettingsTouchFixture(page, { theme = 'tropical', keeper = false } = {}) {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
  await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(publicRoot, new URL(route.request().url()).pathname)) }));
  await page.route('**/components.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(publicRoot, 'components.js')) }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async ({ settingsHtml, theme }) => {
    const parsed = new DOMParser().parseFromString(settingsHtml, 'text/html');
    const container = document.createElement('main');
    container.id = 'ms20-settings-fixture';
    container.className = 'settings-container';
    const hardware = parsed.getElementById('settings-hardware-section');
    const camera = parsed.getElementById('settings-camera-setup-section');
    hardware.dataset.defaultExpanded = 'true';
    camera.dataset.defaultExpanded = 'false';
    const extras = document.createElement('section');
    extras.className = 'settings-section glass-card';
    extras.id = 'ms20-compact-controls';
    extras.dataset.collapsible = 'false';
    extras.innerHTML = `
      <h3>Compact controls</h3>
      <div class="form-stack">
        <div class="form-field"><label class="form-label" for="ms20-form-control">Prefix</label><input id="ms20-form-control" type="text" class="form-control"></div>
        <div class="form-field-sm"><label class="form-label-sm" for="ms20-form-control-sm">Compact field</label><input id="ms20-form-control-sm" type="text" class="form-control-sm"></div>
        <div class="form-field-sm"><label class="form-label-sm" for="ms20-select-sm">Compact select</label><select id="ms20-select-sm" class="custom-select form-control-sm"><option>Option A</option></select></div>
        <label class="settings-check-row" id="ms20-check-row"><input type="checkbox"><span>Confirmed detail</span></label>
      </div>`;
    container.append(hardware, camera);
    const keeperCard = parsed.getElementById('keeper-ai-settings-section');
    if (keeperCard) {
      // Mount the real heading and controls with only the disclosure listener.
      keeperCard.hidden = false;
      keeperCard.dataset.defaultExpanded = 'false';
      keeperCard.querySelector('#keeper-settings-controls').hidden = false;
      container.append(keeperCard);
    }
    container.append(extras);
    document.body.replaceChildren(container);
    document.body.classList.remove('theme-tropical', 'theme-savannah', 'theme-treebark', 'theme-wetlands');
    document.body.classList.add(`theme-${theme}`);
    const { setupSettingsCollapsibles } = await import('/app/features/settings/state.js');
    setupSettingsCollapsibles();
    await document.fonts.ready;
  }, { settingsHtml: keeper ? keeperHtml + settingsHtml : settingsHtml, theme });
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; }' });
}

test.describe('Settings disclosures and form controls maintain >= 44px effective hit areas (MS-20)', () => {
  for (const [width, scale, touch] of [[390, 100, true], [320, 200, true], [1280, 100, false]]) {
    test(`Keeper AI compact disclosure includes card edges at ${width}px`, async ({ browser }, info) => {
      const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: touch });
      const page = await context.newPage();
      try {
        await mountSettingsTouchFixture(page, { keeper: true });
        await page.evaluate(s => { document.documentElement.style.fontSize = `${s}%`; }, scale);
        const card = page.locator('#keeper-ai-settings-section');
        const toggle = card.locator('.settings-section-toggle');
        const pointer = (x, y) => touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
        for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands']) {
          await page.evaluate(t => { document.body.className = `theme-${t}`; }, theme);
          for (const side of ['left', 'right', 'top', 'bottom']) {
            await card.evaluate(el => el.scrollIntoView({ block: 'center' }));
            const box = await card.boundingBox();
            if (scale === 100) expect(Math.round(box.height)).toBe(68);
            else expect(box.height).toBeGreaterThan(68);
            const x = box.x + (side === 'left' ? 6 : side === 'right' ? box.width - 6 : box.width / 2);
            const y = box.y + (side === 'top' ? 6 : side === 'bottom' ? box.height - 6 : box.height / 2);
            const hit = await toggle.evaluate((el, point) => el.contains(document.elementFromPoint(...point)), [x, y]);
            await pointer(x, y);
            if (side === 'left' && theme === 'tropical') await page.screenshot({ path: info.outputPath('edge.png') });
            expect(hit, `${theme} ${side}`).toBe(true);
            await expect(toggle).toHaveAttribute('aria-expanded', 'true');
            // A touch can still own :active after its click. Wait for release
            // so it cannot cancel Space between keydown and keyup.
            await expect.poll(() => toggle.evaluate(el => el.matches(':active'))).toBe(false);
            await expect(toggle).toBeFocused();
            await page.keyboard.press('Space');
            await expect(toggle).toHaveAttribute('aria-expanded', 'false');
            await expect(toggle).toBeFocused();
          }
          await page.keyboard.press('Enter');
          await expect(toggle).toHaveAttribute('aria-expanded', 'true');
          await page.keyboard.press('Tab');
          await expect(page.locator('#keeper-provider')).toBeFocused();
          await page.keyboard.press('Shift+Tab'); await page.keyboard.press('Space');
          await expect(toggle).toHaveAttribute('aria-expanded', 'false');
          const adjacent = page.locator('#ms20-form-control');
          await adjacent.scrollIntoViewIfNeeded();
          const box = await adjacent.boundingBox();
          await pointer(box.x + 8, box.y + 6);
          await expect(adjacent).toBeFocused();
          await expect(toggle).toHaveAttribute('aria-expanded', 'false');
          await expect(page.locator('#settings-camera-setup-section .settings-section-toggle')).toHaveAttribute('aria-expanded', 'false');
        }
      } finally { await context.close(); }
    });
  }
  test('fine desktop keeps compact fields and focus across disclosure retries', async ({ page }) => {
    await page.setViewportSize(FINE_VIEWPORT);
    await mountSettingsTouchFixture(page);
    expect(await page.evaluate(() => matchMedia('(pointer: fine)').matches)).toBe(true);
    const camera = page.locator('#settings-camera-setup-section');
    const toggle = camera.locator('.settings-section-toggle');
    const door = page.locator('#enc-door');
    await door.fill('Sliding');
    for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands']) {
      await page.evaluate(name => { document.body.className = `theme-${name}`; }, theme);
      expect((await door.boundingBox()).height).toBeLessThan(44);
      expect(Math.round((await page.locator('#settings-hardware-section .settings-section-toggle').boundingBox()).height)).toBe(29);
      const box = await camera.boundingBox();
      expect(Math.round(box.height)).toBe(68);
      await page.mouse.click(box.x + 6, box.y + box.height / 2);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await toggle.press('Space');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toBeFocused();
      await expect(toggle).toHaveCSS('outline-style', 'solid');
      await expect(door).toHaveValue('Sliding');
    }
  });

  test('coarse-pointer 390px hits row edges across all four themes without inflating collapsed cards', async ({ browser }) => {
    const context = await browser.newContext({ viewport: TOUCH_VIEWPORT, hasTouch: true });
    const page = await context.newPage();
    try {
      await mountSettingsTouchFixture(page, { theme: 'tropical' });
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'coarse pointer emulation active').toBe(true);

      for (const theme of ['tropical', 'savannah', 'treebark', 'wetlands']) {
        await page.evaluate(nextTheme => {
          document.body.classList.remove('theme-tropical', 'theme-savannah', 'theme-treebark', 'theme-wetlands');
          document.body.classList.add(`theme-${nextTheme}`);
        }, theme);

        const cameraCard = page.locator('#settings-camera-setup-section');
        const cameraToggle = cameraCard.locator('.settings-section-toggle');
        const hardwareCard = page.locator('#settings-hardware-section');
        const hardwareToggle = hardwareCard.locator('.settings-section-toggle');
        await expect(cameraToggle).toHaveAttribute('aria-expanded', 'false');
        await expect(hardwareToggle).toHaveAttribute('aria-expanded', 'true');

        // Rebalanced padding keeps collapsed cards compact (68px) while making the full row tappable.
        const collapsedMetrics = await cameraCard.evaluate(card => {
          const toggle = card.querySelector('.settings-section-toggle');
          return {
            cardHeight: Math.round(card.getBoundingClientRect().height),
            afterHeight: parseFloat(getComputedStyle(toggle, '::after').height),
            overflow: card.scrollWidth > card.clientWidth
          };
        });
        expect(collapsedMetrics.cardHeight, `${theme}: collapsed card stays compact`).toBe(68);
        expect(collapsedMetrics.afterHeight, `${theme}: collapsed disclosure hit area >= 44px`).toBeGreaterThanOrEqual(44);
        expect(collapsedMetrics.overflow, `${theme}: collapsed card does not overflow`).toBe(false);

        // Actual hit-testing and real clicks near top, bottom, left and right row edges toggle the collapsed disclosure.
        await cameraCard.scrollIntoViewIfNeeded();
        const camBox = await cameraCard.boundingBox();
        const edgePoints = [
          ['top edge', camBox.x + camBox.width / 2, camBox.y + 6],
          ['bottom edge', camBox.x + camBox.width / 2, camBox.y + camBox.height - 6],
          ['left edge', camBox.x + 6, camBox.y + camBox.height / 2],
          ['right edge', camBox.x + camBox.width - 6, camBox.y + camBox.height / 2]
        ];
        for (const [edgeName, x, y] of edgePoints) {
          const hitsToggle = await page.evaluate(({ x, y }) => {
            const toggle = document.querySelector('#settings-camera-setup-section .settings-section-toggle');
            const hit = document.elementFromPoint(x, y);
            return Boolean(hit && (hit === toggle || toggle.contains(hit)));
          }, { x, y });
          expect(hitsToggle, `${theme} collapsed Camera Setup ${edgeName} hits toggle`).toBe(true);
          await page.touchscreen.tap(x, y);
          await expect(cameraToggle).toHaveAttribute('aria-expanded', 'true');
          await cameraToggle.click();
          await expect(cameraToggle).toHaveAttribute('aria-expanded', 'false');
        }

        // Expanded Enclosure disclosure has a >= 44px box + edge hit surface and never occludes the first input.
        await hardwareCard.scrollIntoViewIfNeeded();
        const hwMetrics = await hardwareCard.evaluate(card => {
          const toggle = card.querySelector('.settings-section-toggle');
          const firstField = card.querySelector('#enc-dim');
          const tRect = toggle.getBoundingClientRect();
          const cRect = card.getBoundingClientRect();
          const fRect = firstField.getBoundingClientRect();
          const leftHit = document.elementFromPoint(cRect.left + 6, tRect.top + tRect.height / 2);
          const rightHit = document.elementFromPoint(cRect.right - 6, tRect.top + tRect.height / 2);
          const fieldHit = document.elementFromPoint(fRect.left + fRect.width / 2, fRect.top + fRect.height / 2);
          return {
            toggleHeight: Math.round(tRect.height),
            leftHitsToggle: Boolean(leftHit && (leftHit === toggle || toggle.contains(leftHit))),
            rightHitsToggle: Boolean(rightHit && (rightHit === toggle || toggle.contains(rightHit))),
            fieldHitsInput: fieldHit === firstField
          };
        });
        expect(hwMetrics.toggleHeight, `${theme}: expanded Enclosure toggle height`).toBeGreaterThanOrEqual(44);
        expect(hwMetrics.leftHitsToggle, `${theme}: expanded left edge hits toggle`).toBe(true);
        expect(hwMetrics.rightHitsToggle, `${theme}: expanded right edge hits toggle`).toBe(true);
        expect(hwMetrics.fieldHitsInput, `${theme}: expanded toggle never blocks first input`).toBe(true);

        // Expand Camera Setup so all form controls are visible and check every control >= 44px.
        await cameraToggle.click();
        await expect(cameraToggle).toHaveAttribute('aria-expanded', 'true');
        const controlHeights = await page.evaluate(() => {
          const selectors = ['#enc-dim', '#enc-door', '#enc-camera', '#enc-camera-location', '#ms20-form-control', '#ms20-form-control-sm', '#ms20-select-sm', '#ms20-check-row'];
          return selectors.map(selector => {
            const el = document.querySelector(selector);
            return { selector, height: Math.round(el.getBoundingClientRect().height) };
          });
        });
        for (const item of controlHeights) {
          expect(item.height, `${theme} ${item.selector} height >= 44px`).toBeGreaterThanOrEqual(44);
        }

        // Tapping Door Style near its top/bottom edges and via its associated label focuses #enc-door.
        const door = page.locator('#enc-door');
        await door.scrollIntoViewIfNeeded();
        const doorBox = await door.boundingBox();
        for (const yOffset of [4, doorBox.height - 4]) {
          await page.mouse.click(doorBox.x + 8, doorBox.y + yOffset);
          await expect(door).toBeFocused();
          await page.locator('#enc-dim').focus();
        }
        await page.locator('label[for="enc-door"]').click();
        await expect(door).toBeFocused();

        // Keyboard focus ring remains visible on both disclosures and inputs.
        await page.keyboard.press('Tab');
        await cameraToggle.focus();
        await expect(cameraToggle).toHaveCSS('outline-style', 'solid');
        await door.focus();
        await expect(door).toHaveCSS('outline-style', 'solid');

        // Restore Camera Setup collapsed for the next theme iteration.
        await cameraToggle.click();
        await expect(cameraToggle).toHaveAttribute('aria-expanded', 'false');
      }
    } finally {
      await context.close();
    }
  });

  test('wrapped disclosure titles at 320px and 200% text keep full-row hit areas without overflow', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 320, height: 844 }, hasTouch: true });
    const page = await context.newPage();
    try {
      await mountSettingsTouchFixture(page, { theme: 'savannah' });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
        const title = document.querySelector('#settings-camera-setup-section .settings-section-title');
        title.textContent = 'Camera Setup And Enclosure Glass Mount Calibration Details';
      });
      const card = page.locator('#settings-camera-setup-section');
      const toggle = card.locator('.settings-section-toggle');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      const wrapped = await card.evaluate(section => {
        const btn = section.querySelector('.settings-section-toggle');
        const title = btn.querySelector('.settings-section-title');
        const range = document.createRange();
        range.selectNodeContents(title);
        return {
          lines: range.getClientRects().length,
          cardOverflow: section.scrollWidth > section.clientWidth,
          docOverflow: document.documentElement.scrollWidth > window.innerWidth,
          afterHeight: parseFloat(getComputedStyle(btn, '::after').height),
          cardHeight: Math.round(section.getBoundingClientRect().height)
        };
      });
      expect(wrapped.lines, 'long disclosure label wraps at 320px / 200% text').toBeGreaterThanOrEqual(2);
      expect(wrapped.cardOverflow, 'wrapped disclosure card stays within width').toBe(false);
      expect(wrapped.docOverflow, 'document does not overflow horizontally').toBe(false);
      expect(wrapped.afterHeight, 'wrapped hit area covers the full card padding').toBeGreaterThanOrEqual(44);
      expect(wrapped.afterHeight, 'hit area stays inside card height').toBeLessThanOrEqual(wrapped.cardHeight);

      await card.scrollIntoViewIfNeeded();
      const box = await card.boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height - 6);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    } finally {
      await context.close();
    }
  });
});

test.describe('shared dark-compatible scalable date controls (MS-22)', () => {
  test('header, report, measurement and note dates use dark scheme, scale with root text, render bright icons and activate by keyboard', async ({ page }) => {
    await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
    await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ body: '' }));
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await page.evaluate(markup => {
      const parsed = new DOMParser().parseFromString(markup, 'text/html');
      const header = parsed.querySelector('.app-header');
      header.querySelector('.date-picker-container').hidden = false;
      header.querySelector('#date-select').value = '2026-07-10';
      document.body.prepend(header);
    }, headerHtml);

    const dateSelectors = [
      { selector: '#date-select', label: 'Select date', minScale100: 14 },
      { selector: '#sg-report-start-date', label: 'Start date', minScale100: 12 },
      { selector: '#sg-report-end-date', label: 'End date', minScale100: 12 },
      { selector: '#sg-weight-date', label: 'Measurement date', minScale100: 12 },
      { selector: '#sg-notes-date', label: 'Note date', minScale100: 12 },
      { selector: '#sg-notes-filter-date', label: 'On date', minScale100: 12 }
    ];

    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
      const at100 = await page.evaluate(items => items.map(item => {
        const el = document.querySelector(item.selector);
        const cs = getComputedStyle(el);
        return { selector: item.selector, colorScheme: cs.colorScheme, fontSize: parseFloat(cs.fontSize), height: Math.round(el.getBoundingClientRect().height) };
      }), dateSelectors);

      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      const at200 = await page.evaluate(items => items.map(item => {
        const el = document.querySelector(item.selector);
        const cs = getComputedStyle(el);
        return { selector: item.selector, colorScheme: cs.colorScheme, fontSize: parseFloat(cs.fontSize), height: Math.round(el.getBoundingClientRect().height) };
      }), dateSelectors);

      for (let i = 0; i < dateSelectors.length; i += 1) {
        const spec = dateSelectors[i];
        await expect(page.locator(spec.selector)).toHaveAccessibleName(spec.label);
        expect(at100[i].colorScheme, `${width}px ${spec.selector} 100% dark color-scheme`).toBe('dark');
        expect(at200[i].colorScheme, `${width}px ${spec.selector} 200% dark color-scheme`).toBe('dark');
        expect(at100[i].fontSize, `${width}px ${spec.selector} uses token/inherited size`).toBeGreaterThanOrEqual(spec.minScale100);
        expect(at200[i].fontSize, `${width}px ${spec.selector} doubles at 200% root text`).toBeCloseTo(at100[i].fontSize * 2, 1);
        expect(at100[i].height, `${width}px ${spec.selector} 100% touch target`).toBeGreaterThanOrEqual(44);
        expect(at200[i].height, `${width}px ${spec.selector} 200% touch target`).toBeGreaterThanOrEqual(44);
      }

      // Header date fits its container at both widths and 200% text with zero horizontal overflow.
      const headerFit = await page.evaluate(() => {
        const header = document.querySelector('.app-header').getBoundingClientRect();
        const date = document.querySelector('#date-select').getBoundingClientRect();
        return { insideRight: date.right <= header.right + 1, insideLeft: date.left >= header.left - 1 };
      });
      expect(headerFit, `${width}px 200% header date stays within header bounds`).toEqual({ insideRight: true, insideLeft: true });
    }

    // Verify rendered calendar glyph pixels inside #date-select are visibly bright on dark background.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '100%'; });
    const headerDate = page.locator('#date-select');
    await headerDate.scrollIntoViewIfNeeded();
    const pngBase64 = (await headerDate.screenshot({ animations: 'disabled' })).toString('base64');
    const indicatorLuminance = await page.evaluate(async base64 => {
      const response = await fetch(`data:image/png;base64,${base64}`);
      const bitmap = await createImageBitmap(await response.blob());
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      // Sample the trailing 44px strip where Chromium renders ::-webkit-calendar-picker-indicator.
      const x0 = Math.max(0, bitmap.width - 44);
      const data = ctx.getImageData(x0, 4, bitmap.width - x0 - 4, Math.max(1, bitmap.height - 8)).data;
      let brightPixels = 0;
      let maxChannel = 0;
      for (let i = 0; i < data.length; i += 4) {
        const peak = Math.max(data[i], data[i + 1], data[i + 2]);
        if (peak > maxChannel) maxChannel = peak;
        if (peak >= 160) brightPixels += 1;
      }
      return { brightPixels, maxChannel };
    }, pngBase64);
    expect(indicatorLuminance.maxChannel, 'calendar indicator renders bright light pixels, not near-black').toBeGreaterThanOrEqual(180);
    expect(indicatorLuminance.brightPixels, 'calendar glyph has visible bright stroke pixels').toBeGreaterThanOrEqual(20);

    // Keyboard activation preserves native date stepping and visible focus.
    await page.keyboard.press('Tab');
    await headerDate.focus();
    await expect(headerDate).toBeFocused();
    await expect(headerDate).toHaveCSS('outline-style', 'solid');
    const beforeValue = await headerDate.inputValue();
    await page.keyboard.press('ArrowUp');
    const afterValue = await headerDate.inputValue();
    expect(afterValue, 'native keyboard ArrowUp updates the date value').not.toBe(beforeValue);

    // At 1025px desktop with 200% text, the header date reflows cleanly without overflowing right.
    await page.setViewportSize({ width: 1025, height: 900 });
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const desktopFit = await page.evaluate(() => {
      const header = document.querySelector('.app-header').getBoundingClientRect();
      const date = document.querySelector('#date-select').getBoundingClientRect();
      return { insideRight: date.right <= header.right + 1, insideLeft: date.left >= header.left - 1 };
    });
    expect(desktopFit, '1025px 200% header date stays within header bounds').toEqual({ insideRight: true, insideLeft: true });
  });
});
