const fs = require('fs');
const path = require('path');
const { bundleCss } = require('../../scripts/build-css');
const { expect, test } = require('./smoke-server-fixture');

const LONG_NAME = 'North Conservatory Cloud Forest Habitat With An Exceptionally Long Enclosure Name';
const UNBROKEN_NAME = 'NorthConservatoryCloudForestHabitatWithAnExceptionallyLongUnbrokenEnclosureName';
const NAMES = [LONG_NAME, UNBROKEN_NAME, 'Fern Cloud Forest', 'Meadow'];
const ENCLOSURES = [
  { id: 'header-cloud-forest', name: LONG_NAME, icon: '🌿', has_camera: false, has_sensors: false },
  { id: 'header-meadow', name: 'Meadow', icon: '🌱', has_camera: false, has_sensors: false }
];
const VIEWPORTS = [
  { width: 320, height: 692 },
  { width: 390, height: 844 },
  { width: 700, height: 900 },
  { width: 768, height: 900 },
  { width: 769, height: 900 },
  { width: 1024, height: 900 },
  { width: 1025, height: 900 },
  { width: 1280, height: 900 },
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
  { width: 700, height: 320 }
];

// Exercise the complete canonical minified cascade without writing generated files.
// The integration owner rebuilds the committed bundle separately; a late injected
// header partial would miss the responsive overrides that caused this regression.
function sourceStylesheet() {
  let bytes;
  bundleCss({
    rootDir: path.resolve(__dirname, '../..'),
    fsImpl: {
      ...fs,
      existsSync: () => false,
      mkdirSync: () => {},
      writeFileSync: (_file, value) => { bytes = value; },
      renameSync: () => {}
    }
  });
  return bytes;
}

async function openHeader(page, { single = false } = {}) {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: Buffer.alloc(0) }));
  const stylesheet = sourceStylesheet();
  await page.route('**/index.css', route => route.fulfill({ contentType: 'text/css', body: stylesheet }));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    const json = value => route.fulfill({ json: value });
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: ENCLOSURES[0].id, terrariums: single ? ENCLOSURES.slice(0, 1) : ENCLOSURES, needs_setup: false });
    if (url.pathname === '/api/overview') return json({ scope: 'installation', items: [], next_cursor: null });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/caretaker-note') return json({ note: '' });
    return json({});
  });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#terrarium-logo-name')).toHaveText(LONG_NAME);
  return errors;
}

async function settleHeader(page, scale = 1, date = false, name) {
  await page.evaluate(({ scale, date, name }) => {
    document.documentElement.style.fontSize = `${scale * 100}%`;
    document.querySelector('.date-picker-container').hidden = !date;
    document.querySelector('.terrarium-switcher-label').textContent = date ? 'Current enclosure' : 'Timeline & Settings enclosure';
    if (name) document.querySelector('#terrarium-logo-name').textContent = name;
    window.scrollTo(0, 0);
    window.dispatchEvent(new Event('resize'));
  }, { scale, date, name });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
    .map(animation => animation.finished.catch(() => {}))));
}

async function headerMetrics(page) {
  return page.evaluate(() => {
    const element = selector => document.querySelector(selector);
    const rect = selector => element(selector).getBoundingClientRect().toJSON();
    const visible = selector => element(selector).getClientRects().length > 0;
    const copyRect = selector => {
      const range = document.createRange();
      range.selectNodeContents(element(selector));
      return range.getBoundingClientRect().toJSON();
    };
    const centerX = box => (box.left + box.right) / 2;
    const header = rect('.app-header');
    const mark = rect('.app-header-brand-mark');
    const logoContainer = rect('.logo-container');
    const contextBlock = rect('.header-enclosure-row');
    const label = visible('.terrarium-switcher-label') ? rect('.terrarium-switcher-label') : null;
    const name = rect('#terrarium-logo-name');
    const emoji = rect('.logo-emoji');
    const subtitle = rect('.logo-text p');
    const chevron = visible('.terrarium-picker-chevron') ? rect('.terrarium-picker-chevron') : null;
    const datePicker = visible('.date-picker-container') ? rect('.date-picker-container') : null;
    const dateField = visible('#date-select') ? rect('#date-select') : null;
    // The name's clipped box is its visible extent, unlike a Range that includes
    // the hidden suffix. Include the caret, never the absolute trigger's padding.
    const heading = [emoji, name, chevron].filter(Boolean);
    const headingCenter = (Math.min(...heading.map(box => box.left)) + Math.max(...heading.map(box => box.right))) / 2;
    const headerStyle = getComputedStyle(element('.app-header'));
    const rootStyle = getComputedStyle(document.documentElement);
    const nameStyle = getComputedStyle(element('#terrarium-logo-name'));
    const contents = ['.app-header-brand-mark', '#terrarium-logo-name', '.logo-emoji', '.terrarium-picker-chevron', '.logo-text p', '.terrarium-switcher-label', '#date-select']
      .filter(visible).map(selector => ({ selector, ...rect(selector) }));
    const nav = rect('.sidebar-nav');
    return {
      header, nav, mark, logoContainer, contextBlock, name, emoji, label, subtitle, contents, datePicker, dateField,
      brandLink: rect('#gaia-overview-link'),
      trigger: rect('#terrarium-picker-trigger'),
      headingCenterOffset: headingCenter - window.innerWidth / 2,
      labelCenterOffset: label ? centerX(copyRect('.terrarium-switcher-label')) - window.innerWidth / 2 : null,
      subtitleCenterOffset: centerX(copyRect('.logo-text p')) - window.innerWidth / 2,
      headerPosition: headerStyle.position,
      headerPaddingLeft: parseFloat(headerStyle.paddingLeft),
      headerPaddingRight: parseFloat(headerStyle.paddingRight),
      headerPaddingBottom: parseFloat(headerStyle.paddingBottom),
      headerBorderBottom: parseFloat(headerStyle.borderBottomWidth),
      hiddenDateTrailingSpace: header.bottom - parseFloat(headerStyle.paddingBottom)
        - parseFloat(headerStyle.borderBottomWidth) - Math.max(mark.bottom, logoContainer.bottom),
      stickyTop: parseFloat(getComputedStyle(element('.control-panel')).top),
      measuredHeight: parseFloat(rootStyle.getPropertyValue('--app-header-height')),
      space2: parseFloat(rootStyle.getPropertyValue('--space-2')),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      nameOverflow: element('#terrarium-logo-name').scrollWidth > element('#terrarium-logo-name').clientWidth,
      nameFontSize: parseFloat(nameStyle.fontSize),
      nameEllipsis: nameStyle.textOverflow,
      nameWhiteSpace: nameStyle.whiteSpace,
      nameClipping: nameStyle.overflow,
      nameTextAlign: nameStyle.textAlign,
      contextTransform: getComputedStyle(element('.header-enclosure-context')).transform,
      titleTransform: getComputedStyle(element('.terrarium-logo-title')).transform,
      contentHitTesting: contents.every(box => {
        const x = (box.left + box.right) / 2;
        const y = (box.top + box.bottom) / 2;
        if (y < 0 || y >= window.innerHeight) return true;
        const hit = document.elementFromPoint(x, y);
        return element('.app-header').contains(hit);
      })
    };
  });
}

function intersects(first, second) {
  return first.left < second.right && second.left < first.right
    && first.top < second.bottom && second.top < first.bottom;
}

function expectAlignment(metrics, viewport, label, stacked = false) {
  expect(metrics.overflow, `${label}: page overflow`).toBe(false);
  if (viewport.width === 320) {
    expect(metrics.header.height, `${label}: at least half the viewport remains for navigation/content`).toBeLessThanOrEqual(viewport.height / 2);
  }
  expect(Math.abs(metrics.header.left - metrics.nav.left), `${label}: left shell edge`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(metrics.header.right - metrics.nav.right), `${label}: right shell edge`).toBeLessThanOrEqual(0.5);
  expect(Math.abs(metrics.header.left + metrics.header.right - viewport.width), `${label}: centered header`).toBeLessThanOrEqual(0.5);
  expect(metrics.header.width, `${label}: header no wider than visible navigation`).toBeLessThanOrEqual(metrics.nav.width + 0.5);
  expect(Math.abs(metrics.headingCenterOffset), `${label}: visible emoji/name/chevron centered on viewport`).toBeLessThanOrEqual(1);
  if (metrics.label) {
    expect(Math.abs(metrics.labelCenterOffset), `${label}: actual label copy centered on viewport`).toBeLessThanOrEqual(1);
  }
  expect(Math.abs(metrics.subtitleCenterOffset), `${label}: actual subtitle copy centered on viewport`).toBeLessThanOrEqual(1);
  if (viewport.width <= 1024) {
    if (stacked) {
      expect(metrics.contextBlock.top, `${label}: cramped enlarged text gets a row below the logo`).toBeGreaterThanOrEqual(metrics.mark.bottom);
      expect(metrics.contextBlock.left, `${label}: enlarged copy starts at the full content edge`).toBeCloseTo(metrics.header.left + metrics.headerPaddingLeft, 1);
      expect(metrics.contextBlock.right, `${label}: enlarged copy spans the full content row`).toBeCloseTo(metrics.header.right - metrics.headerPaddingRight, 1);
      expect(metrics.mark.left + metrics.mark.right, `${label}: stacked logo centers on the page`).toBeCloseTo(viewport.width, 1);
    } else {
      expect(metrics.logoContainer.left, `${label}: text column beside the left logo`).toBeGreaterThanOrEqual(metrics.mark.right);
      expect(metrics.contextBlock.left, `${label}: complete text block beside the left logo`).toBeGreaterThanOrEqual(metrics.mark.right);
      expect(metrics.contextBlock.top, `${label}: complete text block shares the logo row vertically`).toBeLessThan(metrics.mark.bottom);
      expect(metrics.contextBlock.bottom, `${label}: complete text block shares the logo row vertically`).toBeGreaterThan(metrics.mark.top);
      expect(Math.abs(metrics.mark.top + metrics.mark.bottom - metrics.contextBlock.top - metrics.contextBlock.bottom),
        `${label}: smaller logo stays vertically centered beside the complete text row`).toBeLessThanOrEqual(1);
    }
    expect(metrics.subtitle.top, `${label}: subtitle stays in the shared text row`).toBeGreaterThanOrEqual(metrics.contextBlock.top);
    expect(metrics.subtitle.bottom, `${label}: subtitle stays in the shared text row`).toBeLessThanOrEqual(metrics.contextBlock.bottom);
    if (metrics.datePicker) {
      const contentLeft = metrics.header.left + metrics.headerPaddingLeft;
      const contentRight = metrics.header.right - metrics.headerPaddingRight;
      expect(metrics.datePicker.top, `${label}: date field below the complete logo/text row`).toBeGreaterThanOrEqual(Math.max(metrics.mark.bottom, metrics.contextBlock.bottom));
      expect(Math.abs(metrics.datePicker.left - contentLeft), `${label}: date container starts at the header content edge`).toBeLessThanOrEqual(1);
      expect(Math.abs(metrics.datePicker.right - contentRight), `${label}: date container spans header content width`).toBeLessThanOrEqual(1);
      expect(Math.abs(metrics.dateField.left - contentLeft), `${label}: date field starts at the header content edge`).toBeLessThanOrEqual(1);
      expect(Math.abs(metrics.dateField.right - contentRight), `${label}: date field spans header content width`).toBeLessThanOrEqual(1);
    } else {
      expect(metrics.hiddenDateTrailingSpace, `${label}: hidden picker leaves no empty status row`).toBeLessThanOrEqual(1);
    }
  }
  expect(metrics.contextTransform).toBe('none');
  expect(metrics.titleTransform).toBe('none');
  expect(metrics.mark.width).toBeGreaterThanOrEqual(44);
  expect(metrics.mark.width).toBeLessThanOrEqual(88);
  expect(metrics.mark.height).toBe(metrics.mark.width);
  expect(metrics.brandLink.width).toBeGreaterThanOrEqual(44);
  expect(metrics.brandLink.height).toBeGreaterThanOrEqual(44);
  if (viewport.width >= 700) {
    expect(metrics.mark.width, `${label}: unchanged logo outside constrained widths`).toBeCloseTo(Math.min(88, Math.max(72, viewport.width * 0.08)), 1);
  }
  expect(metrics.trigger.height).toBeGreaterThanOrEqual(44);
  expect(metrics.trigger.width).toBeGreaterThanOrEqual(44);
  expect(intersects(metrics.trigger, metrics.mark), `${label}: separate logo and enclosure targets`).toBe(false);
  expect(metrics.contentHitTesting, `${label}: copy not occluded`).toBe(true);
  expect(metrics.nav.top, `${label}: navigation below header`).toBeGreaterThanOrEqual(metrics.header.bottom);
  expect(Math.abs(metrics.measuredHeight - metrics.header.height), `${label}: measured sticky header height`).toBeLessThanOrEqual(0.5);
  expect(metrics.name.width, `${label}: useful visible name prefix`).toBeGreaterThanOrEqual(2 * metrics.nameFontSize);
  expect(metrics.nameEllipsis).toBe('ellipsis');
  expect(metrics.nameWhiteSpace).toBe('nowrap');
  expect(metrics.nameClipping).toBe('hidden');
  expect(metrics.nameTextAlign, `${label}: truncation retains the name prefix`).toBe('start');
  for (const [index, box] of metrics.contents.entries()) {
    expect(box.left, `${label}: ${box.selector} left`).toBeGreaterThanOrEqual(metrics.header.left);
    expect(box.right, `${label}: ${box.selector} right`).toBeLessThanOrEqual(metrics.header.right);
    expect(box.top, `${label}: ${box.selector} top`).toBeGreaterThanOrEqual(metrics.header.top);
    expect(box.bottom, `${label}: ${box.selector} bottom`).toBeLessThanOrEqual(metrics.header.bottom);
    for (const next of metrics.contents.slice(index + 1)) {
      expect(intersects(box, next), `${label}: ${box.selector} does not overlap ${next.selector}`).toBe(false);
    }
  }
  if (viewport.width <= 768 && !stacked) expect(metrics.mark.left, `${label}: unchanged mobile content inset`).toBe(20);
  if (viewport.height <= 500) expect(metrics.headerPosition).toBe('static');
  if (viewport.width >= 1025 && metrics.headerPosition === 'sticky') {
    expect(Math.abs(metrics.stickyTop - metrics.header.height - metrics.space2), `${label}: nav follows measured header`).toBeLessThanOrEqual(0.5);
  }
}

for (const viewport of VIEWPORTS) {
  test(`header shell and visible copy align at ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const errors = await openHeader(page);
    const logo = page.getByRole('link', { name: 'Gaia — Overview' });
    const destination = new URL(await logo.getAttribute('href'), page.url());
    expect(destination.pathname).toBe('/');
    expect(destination.searchParams.get('tab')).toBe('tab-overview');
    expect(destination.searchParams.get('terrarium')).toBe(ENCLOSURES[0].id);
    expect(destination.searchParams.get('date')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await expect(logo.locator('img')).toHaveAttribute('alt', '');
    await expect(page.locator('#terrarium-picker-trigger')).toHaveAccessibleName(`Timeline & Settings enclosure ${LONG_NAME}`);
    for (const name of NAMES) {
      for (const scale of [1, 2]) {
        for (const date of [false, true]) {
          await settleHeader(page, scale, date, name);
          const metrics = await headerMetrics(page);
          expectAlignment(metrics, viewport, `${viewport.width}px, ${scale * 100}% text, date=${date}, name=${name}`,
            viewport.width < 488 && scale === 2);
          await expect(page.locator('#terrarium-picker-trigger')).toHaveAccessibleName(`${date ? 'Current enclosure' : 'Timeline & Settings enclosure'} ${name}`);
          expect(![LONG_NAME, UNBROKEN_NAME].includes(name) || viewport.width > 1280 || metrics.nameOverflow,
            'at widths up to 1280px long names are ellipsized without losing their accessible identity').toBe(true);
          if (name === LONG_NAME && [320, 390, 1280, 2560].includes(viewport.width) && date) {
            await page.locator('.app-header').screenshot({ path: info.outputPath(`header-${viewport.width}-${scale * 100}.png`), animations: 'disabled' });
          }
        }
      }
    }
    expect(errors).toEqual([]);
  });
}

test('header-owned picker remains below all content and keyboard reachable at mobile, ultrawide and short landscape', async ({ page }) => {
  const errors = await openHeader(page);
  for (const viewport of [VIEWPORTS[0], VIEWPORTS[1], VIEWPORTS[9], VIEWPORTS[10]]) {
    await page.setViewportSize(viewport);
    await settleHeader(page, viewport.width === 320 ? 2 : 1, true);
    const trigger = page.locator('#terrarium-picker-trigger');
    const panel = page.locator('#terrarium-picker-panel');
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('option')).toHaveCount(2);
    const geometry = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      const panel = document.querySelector('#terrarium-picker-panel');
      return {
        panel: rect('#terrarium-picker-panel'),
        contentBottom: Math.max(rect('.app-header-brand-mark').bottom, rect('.logo-container').bottom, rect('.header-status').bottom),
        position: getComputedStyle(panel).position,
        reflow: document.querySelector('.app-header').classList.contains('picker-reflow'),
        width: window.innerWidth,
        scrollTop: window.scrollY,
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
      };
    });
    expect(geometry.panel.top).toBeGreaterThan(geometry.contentBottom);
    expect(geometry.panel.left).toBeGreaterThanOrEqual(0);
    expect(geometry.panel.right).toBeLessThanOrEqual(geometry.width);
    expect(geometry.scrollTop, 'opening does not force document scrolling').toBe(0);
    expect(geometry.overflow).toBe(false);
    expect(viewport.height > 500 || geometry.reflow, 'short landscape uses picker reflow').toBe(true);
    expect(viewport.height > 500 || geometry.position === 'static', 'short landscape uses static picker placement').toBe(true);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.locator('#date-select')).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('option', { selected: true })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(panel.getByRole('option').nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page.locator('#terrarium-switcher')).toHaveValue(ENCLOSURES[1].id);
    await expect(page.locator('#terrarium-logo-name')).toHaveText(ENCLOSURES[1].name);
    await settleHeader(page, viewport.width === 320 ? 2 : 1, true);
    expectAlignment(await headerMetrics(page), viewport, `${viewport.width}px keyboard-selected enclosure`, viewport.width === 320);
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('option', { selected: true })).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(page.locator('#terrarium-switcher')).toHaveValue(ENCLOSURES[1].id);
    await expect(page.locator('#terrarium-logo-name')).toHaveText(ENCLOSURES[1].name);
    await expect(panel.getByRole('option', { includeHidden: true }).nth(1)).toHaveAttribute('aria-selected', 'true');
    expect(new URL(page.url()).searchParams.get('terrarium')).toBe(ENCLOSURES[1].id);
    // Restore the starting selection for the next viewport through native keys.
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
    await expect(page.locator('#terrarium-switcher')).toHaveValue(ENCLOSURES[0].id);
  }
  expect(errors).toEqual([]);
});

test('tab navigation shows the date picker only on Timeline, Trends and Settings', async ({ page }) => {
  const errors = await openHeader(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const datePicker = page.locator('.date-picker-container');
  await expect(datePicker).toBeHidden();
  expectAlignment(await headerMetrics(page), { width: 390, height: 844 }, 'Overview tab with hidden date picker');

  for (const [tab, visible] of [
    ['tab-timeline', true],
    ['tab-trends', true],
    ['tab-settings', true],
    ['tab-reports', false],
    ['tab-overview', false]
  ]) {
    await page.locator(`.tab-btn[data-tab="${tab}"]`).click();
    if (visible) await expect(datePicker).toBeVisible();
    else await expect(datePicker).toBeHidden();
    expectAlignment(await headerMetrics(page), { width: 390, height: 844 }, `${tab} tab date visibility`);
  }
  expect(errors).toEqual([]);
});

test('single enclosure keeps its name balanced and exposes no switch action', async ({ page }) => {
  const errors = await openHeader(page, { single: true });
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    for (const scale of [1, 2]) {
      for (const date of [false, true]) {
        await settleHeader(page, scale, date);
        await expect(page.locator('#terrarium-picker-trigger')).toBeDisabled();
        await expect(page.locator('.terrarium-switcher-label')).toBeHidden();
        await expect(page.locator('.terrarium-picker-chevron')).toBeHidden();
        await expect(page.locator('#terrarium-picker-panel')).toBeHidden();
        expectAlignment(await headerMetrics(page), viewport, `${viewport.width}px single enclosure, ${scale * 100}% text, date=${date}`,
          viewport.width < 488 && scale === 2);
      }
    }
  }
  expect(errors).toEqual([]);
});

test('logo shrinks only where width and text scale require it, without moving the text axis', async ({ page }, info) => {
  const errors = await openHeader(page);
  // Independent expected sizes bracket the 424px/100% and 662px/200% cutoffs.
  // The remaining widths exercise the existing 480px and 768px spacing changes.
  const cases = [
    { width: 320, sizes: [44, 72] },
    { width: 359, sizes: [44, 72] },
    { width: 360, sizes: [44, 72] },
    { width: 361, sizes: [44, 72] },
    { width: 390, sizes: [55, 72] },
    { width: 423, sizes: [71.5, 72] },
    { width: 424, sizes: [72, 72] },
    { width: 425, sizes: [72, 72] },
    { width: 480, sizes: [72, 72] },
    { width: 481, sizes: [72, 72] },
    { width: 487, sizes: [72, 72] },
    { width: 488, sizes: [72, 44] },
    { width: 489, sizes: [72, 44] },
    { width: 661, sizes: [72, 71.5] },
    { width: 662, sizes: [72, 72] },
    { width: 663, sizes: [72, 72] },
    { width: 700, sizes: [72, 72] },
    { width: 768, sizes: [72, 72] },
    { width: 769, sizes: [72, 72] },
    { width: 1280, sizes: [88, 88] }
  ];
  for (const { width, sizes } of cases) {
    const viewport = { width, height: 900 };
    await page.setViewportSize(viewport);
    for (const scale of [1, 2]) {
      await settleHeader(page, scale, false, 'Fern Cloud Forest');
      const metrics = await headerMetrics(page);
      expectAlignment(metrics, viewport, `${width}px responsive logo, ${scale * 100}% text`, width < 488 && scale === 2);
      expect(metrics.mark.width, `${width}px logo, ${scale * 100}% text`).toBeCloseTo(sizes[scale - 1], 1);
      expect(metrics.name.width, `${width}px: retain a meaningful phone name prefix without shrinking text`).toBeGreaterThanOrEqual(3 * metrics.nameFontSize);
      if ([320, 390, 700, 1280].includes(width)) {
        await page.screenshot({
          path: info.outputPath(`centered-header-${width}-${scale * 100}.png`),
          clip: { x: 0, y: 0, width, height: Math.ceil(metrics.nav.bottom + 8) },
          animations: 'disabled'
        });
      }
    }
  }
  expect(errors).toEqual([]);
});
